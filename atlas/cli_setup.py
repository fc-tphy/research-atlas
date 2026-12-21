"""Test a user-selected CLI before saving it as a library connection."""

import os
import re
import secrets
import shlex
from collections import OrderedDict
from pathlib import Path
from threading import Lock

from . import model_connections as models
from .store import data_dir, dump, require, setting, sha

# Only protocol switches are accepted. Neither a scan nor a saved connection
# interprets a shell command, reads startup scripts, or installs a program.
ACP_ARGS = ((), ("acp",), ("--acp",), ("--acp", "--stdio"), ("--stdio",), ("--experimental-acp",))
ACP_LAUNCHERS = {
    "agy": ("acp",), "opencode": ("acp",), "qwen": ("--acp",),
    "acp-command": ("acp",), "acp-flag": ("--acp",), "acp-legacy": ("--experimental-acp",),
}
_checks = OrderedDict()
_lock = Lock()


def executable(command):
    require(isinstance(command, str) and 0 < len(command.strip()) <= 4096
            and not any(ch in command for ch in "\0\r\n"), "请输入 CLI 命令名或完整路径")
    command = command.strip()
    # Finder supplies literal paths. Resolve them before parsing quoted paths or ACP switches.
    path = os.path.expanduser(command)
    args = ()
    if os.path.isabs(path) and not os.path.isfile(path):
        for suffix in ACP_ARGS[1:]:
            program = path.removesuffix(" " + " ".join(suffix))
            if program != path and os.path.isfile(program):
                path, args = program, suffix
                break
    if not (os.path.isabs(path) and os.path.isfile(path)):
        try:
            parts = shlex.split(command)
        except ValueError:
            parts = []
        require(parts and parts[0], "请输入 CLI 命令名或完整路径")
        path = os.path.expanduser(parts[0])
        args = tuple(parts[1:])
        require(args in ACP_ARGS, "仅支持程序路径或命令名和 ACP 启动参数")
        if not os.path.isabs(path):
            require(re.fullmatch(r"[\w.][\w.+-]*", path), "请输入 CLI 命令名或完整路径")
            path = models.find_command(path)
    require(path and os.path.isfile(path), "找不到 CLI 程序，请选择可执行文件或输入完整路径", 424)
    require(os.access(path, os.X_OK), "此文件没有执行权限，请选择 CLI 可执行文件", 424)
    return os.path.abspath(path), args


def candidate(c, payload):
    path, args = executable(payload.get("command"))
    protocol = payload.get("protocol", "auto")
    name = Path(path).name
    require(isinstance(protocol, str), "不支持此 CLI")
    if protocol == "auto" and name in ("agy", "opencode", "qwen"):
        protocol = name
    if protocol in ACP_LAUNCHERS:
        require(not args or args == ACP_LAUNCHERS[protocol], "该协议不使用这些启动参数")
        args, protocol = ACP_LAUNCHERS[protocol], "acp"
    if protocol == "acp" and name == "agy" and not args:
        args = ("acp",)
    if protocol == "auto":
        protocol = next((key for key, binary in models.COMMANDS.items() if binary == name), "acp")
    require(isinstance(protocol, str) and protocol in models.CLI_PROTOCOLS, "不支持此 CLI")
    require(not args or protocol == "acp" or (protocol == "gemini-cli" and args == ("--acp",)),
            "该协议不使用这些启动参数")
    settings = {"protocol": protocol, "cli_path": path}
    if protocol == "acp":
        settings["cli_args"] = list(args)
    if payload.get("use_profile"):
        require(payload["use_profile"] is True and protocol == "acp" and args == ("acp",)
                and models.agy_profile(path), "未找到此程序随附的登录配置，请改用本机登录", 424)
        # This is a separate connection. Never silently change the account for existing jobs.
        settings["cli_profile"] = "adjacent"
    # Codex has one native login and one thread store. Other executables can coexist.
    ident = "conn_" + sha(dump(settings).encode())[:24]
    configs = setting(c, "model.connections", {})
    if ident not in configs and protocol in models.COMMANDS:
        native = models.definition(c, protocol)
        if protocol == "codex" or models.cli_program(native) == path:
            ident = protocol
    old = models.definition(c, ident) if ident in configs or ident in models.BUILTINS else None
    require(not old or old["protocol"] == protocol, "模型连接已更改，请重试", 409)
    label = old["label"] if old else "Codex Exec JSONL" if protocol == "codex-exec" else models.BUILTINS.get(protocol, (name,))[0]
    return old, {"id": ident, "label": label, "url": "", "model": "", **settings}


def fingerprint(target):
    try:
        info = os.stat(target["cli_path"])
    except OSError:
        require(False, "CLI 路径已变化，请重新检测", 409)
    stamp = (info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size, info.st_mode)
    if target.get("cli_profile"):
        profile = models.agy_profile(target["cli_path"])
        require(profile, "未找到此程序随附的登录配置，请改用本机登录", 424)
        stat = profile.stat()
        return (*stamp, stat.st_dev, stat.st_ino)
    return stamp


def remember(old, target, stamp, items):
    """Keep the successful handshake in memory, never accept a client-supplied catalog."""
    require(items or target["protocol"] == "acp", "此 CLI 未返回可用模型，请检查登录状态", 424)
    require(fingerprint(target) == stamp, "CLI 路径已变化，请重新检测", 409)
    token = secrets.token_urlsafe(24)
    with _lock:
        _checks[token] = (data_dir(), old, target, stamp, items)
        while len(_checks) > 16:
            _checks.popitem(last=False)
    return {"token": token, "label": target["label"], "protocol": target["protocol"],
            "path": target["cli_path"], "count": len(items),
            **({"cli_args": target["cli_args"]} if "cli_args" in target else {})}


def add(c, payload):
    token = payload.get("token")
    with _lock:
        checked = _checks.get(token) if isinstance(token, str) else None
    require(checked and checked[0] == data_dir(), "请先测试 CLI 连接", 409)
    _, old, target, stamp, items = checked
    require(fingerprint(target) == stamp, "CLI 路径已变化，请重新检测", 409)
    label = payload.get("label", "")
    require(isinstance(label, str) and len(label.strip()) <= 80, "连接名称过长")
    new = {**target, "label": label.strip() or target["label"][:80]}
    result = models.set_cli_connection(c, old, True, items, candidate=new)
    with _lock:
        _checks.pop(token, None)
    return result
