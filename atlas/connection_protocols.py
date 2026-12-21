"""Map advertised capabilities to built-in transports. Probing never runs a model."""

import asyncio
import json
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit

import httpx

from . import cli_setup, io_wait
from .network_routes import cli_proxy_env, proxy_for
from .store import AtlasError, data_path, require


def api_base(value):
    require(isinstance(value, str) and 0 < len(value) <= 4096 and
            not re.search(r"[\x00-\x20\\?#]", value), "请填写 HTTPS API 地址或本机 HTTP 地址")
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError as exc:
        raise AtlasError("请填写 HTTPS API 地址或本机 HTTP 地址") from exc
    require(parts.hostname and "@" not in parts.netloc and port != 0 and (
        parts.scheme == "https" or
        (parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1", "::1"))
    ), "请填写 HTTPS API 地址或本机 HTTP 地址")
    return value.rstrip("/")


# Only paths on the user's host can be proposed. Never follow a schema's servers,
# $ref or OAuth URLs, nor interpolate a remote path into a command.
API_ROUTES = {
    "responses": r"/responses", "openai": r"/chat/completions",
    "anthropic": r"/messages", "ollama": r"/api/chat",
    "google": r"/(?:models/)?\{[\w.-]+\}:generateContent",
}


def parse_api(schema, base, origin):
    if origin == "https://generativelanguage.googleapis.com" and isinstance(schema, dict):
        try:
            method = schema["resources"]["models"]["methods"]["generateContent"]
            path = method["path"]
            if method["httpMethod"] == "POST" and isinstance(path, str):
                match = re.fullmatch(r"/?(v\d+(?:alpha|beta)?\d*)/(?:models/)?\{\+?model\}:generateContent", path)
                if match:
                    yield "google", origin + "/" + match[1]
        except (TypeError, KeyError):
            pass
    paths = schema.get("paths") if isinstance(schema, dict) else None
    if not isinstance(paths, dict):
        return
    for path, operations in paths.items():
        if not isinstance(operations, dict) or not isinstance(operations.get("post"), dict):
            continue
        if not isinstance(path, str) or len(path) > 240:
            continue
        for protocol, suffix in API_ROUTES.items():
            match = re.fullmatch(r"((?:/[\w.-]+)*?)" + suffix, path)
            if match and not set(match[1].split("/")).intersection({".", ".."}):
                prefix = match[1]
                url = origin + prefix if prefix else base
                yield protocol, url


async def api_protocols(base):
    base = api_base(base)
    origin = urlsplit(base)._replace(path="").geturl()
    if base == "https://api.openai.com/v1":
        docs = [("https://raw.githubusercontent.com/openai/openai-openapi/main/openapi.json", base)]
    elif origin == "https://generativelanguage.googleapis.com":
        version = base.removeprefix(origin + "/").split("/")[0]
        if not re.fullmatch(r"v\d+(?:alpha|beta)?\d*", version):
            version = "v1beta"
        docs = [(origin + "/$discovery/rest?version=" + version +
                 "&fields=resources(models(methods(generateContent(httpMethod,path))))", base)]
    else:
        docs = [(url + "/openapi.json", url) for url in dict.fromkeys((base, origin))]
    async with httpx.AsyncClient(timeout=6, proxy=proxy_for(docs[0][0]), follow_redirects=False, trust_env=False) as client:
        async def read(address, prefix):
            try:
                async with client.stream("GET", address,
                                         headers={"Accept": "application/json"}) as res:
                    if not res.is_success:
                        return []
                    content = bytearray()
                    async for block in res.aiter_bytes():
                        content.extend(block)
                        if len(content) > 12_000_000:
                            return []
                return await asyncio.to_thread(lambda: list(parse_api(json.loads(content), prefix, origin)))
            except (httpx.HTTPError, OSError, ValueError, RecursionError):
                return []

        sources = await asyncio.gather(*(read(*doc) for doc in docs))
    results = dict.fromkeys(pair for source in sources for pair in source)
    return [{"protocol": p, "url": url} for p, url in list(results)[:48]]


def help_text(path, *command):
    folder = data_path("runtime/protocol-check")
    folder.mkdir(parents=True, exist_ok=True)
    env = {"PATH": str(Path(path).parent) + os.pathsep + os.environ.get("PATH", os.defpath),
           "HOME": str(folder), "TMPDIR": str(folder), "NO_COLOR": "1", "LANG": "C",
           "AGY_CLI_DISABLE_AUTO_UPDATE": "true", "DISABLE_AUTOUPDATER": "1"}
    try:
        result = subprocess.run([path, *command, "--help"], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=6)
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise AtlasError("无法读取 CLI 帮助，请检查程序路径或手动选择协议", 424) from exc
    return result.stdout[:256000].decode(errors="replace") if result.returncode == 0 else ""


def supports_exec(text):
    return all(re.search(r"(?<![\w-])" + flag + r"(?![\w-])", text)
               for flag in ("--json", "--ephemeral", "--sandbox", "--skip-git-repo-check"))


def cli_protocols(command):
    path, _ = cli_setup.executable(command)
    name = Path(path).name
    text = help_text(path)
    found = []
    if re.search(r"(?m)^\s*app-server\b", text):
        found.append("codex")
    if "codex" in found and re.search(r"(?m)^\s*exec\b", text) and supports_exec(help_text(path, "exec")):
        found.append("codex-exec")
    # agy also advertises stream-json, but does not speak Claude's control protocol.
    if (name == "claude" or ("--strict-mcp-config" in text and "--include-partial-messages" in text)) and all(
        flag in text for flag in ("--output-format", "--input-format", "stream-json")
    ):
        found.append("claude-cli")
    if re.search(r"(?m)^\s*acp\b", text):
        found.append(name if name in ("agy", "opencode") else "acp-command")
    if re.search(r"(?<!\S)--acp\b", text):
        found.append({"gemini": "gemini-cli", "qwen": "qwen"}.get(name, "acp-flag"))
    if "--experimental-acp" in text and "--acp" not in text:
        found.append("acp-legacy")
    return [{"protocol": item} for item in found]


def check_exec(path):
    text = help_text(path, "exec")
    require(supports_exec(text),
            "此版本不支持所需的 Codex Exec JSONL 参数，请更新 CLI 或使用 App Server", 424)


def claude_status(command):
    """A model list alone is not proof of a logged-in Claude account."""
    folder = data_path("runtime/protocol-check")
    folder.mkdir(parents=True, exist_ok=True)
    try:
        status = subprocess.run([command, "auth", "status"], cwd=folder,
            env={**os.environ, **cli_proxy_env(), "PATH": str(Path(command).parent) + os.pathsep + os.environ.get("PATH", os.defpath)},
            stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=6)
        record = json.loads(status.stdout)
    except (ValueError, OSError, subprocess.TimeoutExpired):
        # Older versions only support the stream-json handshake.
        return
    if isinstance(record, dict) and (record.get("loggedIn") is False or record.get("authMethod") == "none"):
        raise AtlasError("请先登录 Claude Code", 424, {"sign_in": True, "vendor": "anthropic"})


def login(target, check):
    """Start a provider-owned browser flow only after a separate sign-in click."""
    protocol = target["protocol"]
    require(protocol in ("codex", "codex-exec", "claude-cli"), "不支持此 CLI")
    args = ["auth", "login"] if protocol == "claude-cli" else ["login"]
    command = target["cli_path"]
    folder = data_path("runtime/protocol-check")
    folder.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, **cli_proxy_env(), "PATH": str(Path(command).parent) + os.pathsep + os.environ.get("PATH", os.defpath)}

    async def sign_in():
        proc = await asyncio.create_subprocess_exec(command, *args, cwd=folder, env=env,
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        try:
            require(await proc.wait() == 0, "登录未完成，请在终端登录后再测试", 424)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()

    io_wait.wait_for_io(sign_in, check)


def cli_models(conn, check=None):
    from . import assistant, chat_models, model_connections

    if conn["protocol"] == "codex-exec":
        # Exec has no model/list. Verify its command line, then ask this same
        # installation's app-server for its account-visible catalog.
        check_exec(conn["cli_path"])
    elif conn["protocol"] != "codex":
        from . import provider_cli

        if conn["protocol"] == "claude-cli":
            command = model_connections.cli_program(conn)
            require(command, "请先安装并登录此 CLI", 424)
            claude_status(command)
        return provider_cli.discover(conn, check) if check else provider_cli.discover(conn)
    check = check or (lambda: None)
    base = data_path("runtime/model-list")
    base.mkdir(parents=True, exist_ok=True)
    rpc = assistant.RPC(base, "model-list", cli_path=conn.get("cli_path", ""))
    try:
        rpc.init(check)
        login = rpc.request("account/read", {"refreshToken": False}, check)
        if not login.get("account") and login.get("requiresOpenaiAuth") is not False:
            raise AtlasError("请先在本机登录 Codex，再重新连接", 424, {"sign_in": True, "vendor": "openai"})
        return chat_models.discover(rpc, check)
    finally:
        rpc.close()
