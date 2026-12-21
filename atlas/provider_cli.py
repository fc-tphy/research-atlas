"""Headless Claude Code and ACP sessions using the selected CLI's own account."""

import asyncio
from contextlib import aclosing
import json
import os
from pathlib import Path

import httpx

from . import chat_read_tools, io_wait, model_connections, provider_stream
from .network_routes import cli_proxy_env
from .provider_api import anthropic_usage, effort_options, efforts
from .store import AtlasError, atomic, data_path, dump, require


def _options(option):
    values = []
    for value in option.get("options", []):
        if "value" in value:
            values.append(value)
        else:
            values.extend(value.get("options", []))
    return values


def is_agy(conn):
    return (conn.get("protocol") == "acp" and conn.get("cli_args") == ["acp"]
            and Path(conn.get("cli_path") or "").name == "agy")


def _profile_args(command, folder, env):
    """Only the selected executable may use its paired OAuth store, never Atlas."""
    profile = model_connections.agy_profile(command)
    require(profile, "未找到此程序随附的登录配置，请改用本机登录", 424)
    # Do not accidentally charge a shell API key or ADC account for a personal login.
    for key in list(env):
        if key.upper().startswith(("AGY_", "ANTIGRAVITY_", "GEMINI_", "GOOGLE_", "GCLOUD_", "CLOUDSDK_", "XDG_")):
            del env[key]
    env.update(AGY_CLI_FORCE_FILE_TOKEN_STORAGE="true", AGY_CLI_DISABLE_AUTO_UPDATE="true")
    for name in ("CACHE", "CONFIG", "DATA", "STATE"):
        env["XDG_" + name + "_HOME"] = str(folder / name.lower())
    return ["--gemini-dir", str(profile), "--app-data-dir", "antigravity-cli",
            "--include-default-customizations=false", "--disable-telemetry", "--sandbox"]


def _display(conn, prompt):
    stream = provider_stream.current.get() if prompt is not None else None
    return provider_stream.Display(*stream[1:]) if stream and stream[0] == conn["protocol"] else None


async def _session(conn, prompt, model, effort, *, sign_in=False, owner=None):
    display = _display(conn, prompt)
    claude = conn["protocol"] == "claude-cli"
    command = model_connections.cli_program(conn)
    require(command, "请先安装并登录此 CLI", 424)
    folder = data_path("runtime/provider-cli/" + conn["id"])
    folder.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, **cli_proxy_env()}
    # Node-based CLI launchers use /usr/bin/env even when Atlas has an absolute path.
    env["PATH"] = str(Path(command).parent) + os.pathsep + env.get("PATH", os.defpath)
    agy = is_agy(conn)
    google_login = agy or conn["protocol"] == "gemini-cli"
    require(not sign_in or (google_login and prompt is None and not conn.get("cli_profile")), "不支持此 CLI")
    require(conn["protocol"] in ("claude-cli", "acp", "gemini-cli"), "不支持此 CLI")
    if claude:
        argv = [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--tools",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            '{"mcpServers":{}}',
            "--no-session-persistence",
        ]
        if display:
            argv.append("--include-partial-messages")
        if model:
            argv.extend(["--model", model])
        if effort:
            argv.extend(["--effort", effort])
    elif conn["protocol"] == "acp":
        from .cli_setup import ACP_ARGS

        argv = conn["cli_args"]
        require(tuple(argv) in ACP_ARGS, "仅支持程序路径或命令名和 ACP 启动参数")
        if conn.get("cli_profile"):
            require(agy and conn["cli_profile"] == "adjacent", "不支持此 CLI")
            argv = [*argv, *_profile_args(command, folder, env)]
        elif agy:
            env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true"
    else:
        argv = ["--acp"]
        config = folder / "settings.json"
        atomic(
            config,
            dump(
                {
                    "tools": {"core": ["__atlas_no_native_tools__"]},
                    "mcp": {"allowed": []},
                    "telemetry": {"enabled": False},
                }
            ).encode(),
        )
        env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"] = str(config)
    proc = await asyncio.create_subprocess_exec(
        command,
        *argv,
        cwd=folder,
        env=env,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=16 * 1024 * 1024,
    )

    if owner is not None:
        owner.proc = proc

    async def send(value):
        proc.stdin.write((dump(value) + "\n").encode())
        await proc.stdin.drain()

    async def receive():
        while line := await proc.stdout.readline():
            try:
                result = json.loads(line)
            except ValueError:
                continue
            if isinstance(result, dict):
                return result
        raise AtlasError("CLI 已退出，请检查协议、安装版本及登录状态", 424)

    parts = []
    sid = None
    denied = False

    async def rpc(method, params, seq):
        nonlocal denied
        await send({"jsonrpc": "2.0", "id": seq, "method": method, "params": params})
        while True:
            msg = await receive()
            if msg.get("method") == "session/update":
                if sid and msg["params"].get("sessionId", sid) != sid:
                    continue
                update = msg["params"]["update"]
                if method == "session/prompt" and display:
                    if update.get("sessionUpdate") == "agent_thought_chunk":
                        display.signal("thinking")
                    elif update.get("sessionUpdate") in ("tool_call", "tool_call_update"):
                        display.signal("tool")
                if (
                    method == "session/prompt"
                    and update.get("sessionUpdate") == "agent_message_chunk"
                    and update.get("content", {}).get("type") == "text"
                ):
                    text = update["content"].get("text") or ""
                    parts.append(text)
                    if display:
                        display.add(text)
            elif msg.get("method") and "id" in msg:
                if msg["method"] == "session/request_permission":
                    denied = True
                    await send(
                        {
                            "jsonrpc": "2.0",
                            "id": msg["id"],
                            "result": {"outcome": {"outcome": "cancelled"}},
                        }
                    )
                else:
                    await send(
                        {
                            "jsonrpc": "2.0",
                            "id": msg["id"],
                            "error": {
                                "code": -32601,
                                "message": "Unsupported client method",
                            },
                        }
                    )
            elif msg.get("id") == seq:
                if "error" in msg:
                    err = msg["error"]
                    if method == "authenticate":
                        raise AtlasError("Google 登录未完成，请重试", 424, {"sign_in": True})
                    if google_login and (err.get("code") == -32000 or str(err.get("message", "")).lower() == "authentication required"):
                        if conn.get("cli_profile"):
                            raise AtlasError("随附登录不可用，请在原程序中重新登录或改用本机登录", 424)
                        raise AtlasError(
                            "Antigravity CLI 已启动，但本机登录无效或已过期" if agy else "请先登录 Gemini CLI", 424,
                            {"sign_in": supports_login, "has_profile": agy and bool(model_connections.agy_profile(command))},
                        )
                    raise AtlasError(
                        str(msg["error"].get("message", "CLI request failed"))[:400],
                        424,
                    )
                return msg.get("result") or {}

    try:
        if claude:
            await send(
                {
                    "type": "control_request",
                    "request_id": "atlas-init",
                    "request": {"subtype": "initialize", "hooks": {}},
                }
            )
            while True:
                msg = await receive()
                response = msg.get("response") or {}
                if (
                    msg.get("type") == "control_response"
                    and response.get("request_id") == "atlas-init"
                ):
                    require(response.get("subtype") == "success", "CLI 初始化失败", 424)
                    break
            if prompt is None:
                rows = response.get("response", {}).get("models", [])
                yield [
                    {
                        "id": m["value"],
                        "label": m.get("displayName") or m["value"],
                        "efforts": efforts(m, conn, m["value"]),
                        "effort_labels": effort_options(m),
                        "default": bool(m.get("isDefault")),
                    }
                    for m in rows
                    if m.get("value")
                ]
                return
            await send(
                {
                    "type": "user",
                    "message": {"role": "user", "content": prompt},
                    "parent_tool_use_id": None,
                    "session_id": "",
                }
            )
            while True:
                msg = await receive()
                if display and msg.get("type") == "stream_event" and not msg.get("parent_tool_use_id"):
                    # The later assistant/result packets repeat these blocks in full.
                    evt = msg.get("event") or {}
                    if evt.get("type") == "content_block_delta":
                        delta = evt.get("delta") or {}
                        if delta.get("type") == "text_delta":
                            display.add(delta.get("text") or "")
                        elif delta.get("type") == "thinking_delta":
                            display.signal("thinking")
                        elif delta.get("type") == "input_json_delta":
                            display.signal("tool_input")
                    elif evt.get("type") == "content_block_start":
                        block = evt.get("content_block") or {}
                        if block.get("type") == "text":
                            display.add(block.get("text") or "")
                if msg.get("type") == "result":
                    require(
                        not msg.get("is_error"),
                        str(msg.get("result") or "Claude Code request failed")[:360],
                        502,
                    )
                    yield msg.get("result", ""), anthropic_usage(msg.get("usage")), {}
                    return
        supports_login = False
        init = rpc("initialize", {"protocolVersion": 1, "clientCapabilities": {}}, 1)
        handshake = await asyncio.wait_for(init, 20) if sign_in else await init
        if conn["protocol"] == "acp":
            require(handshake.get("protocolVersion") == 1, "CLI 未返回有效的 ACP 握手", 424)
        supports_login = any(isinstance(m, dict) and m.get("id") == "oauth-personal"
                             for m in handshake.get("authMethods") or [])
        if sign_in:
            require(supports_login, "当前 CLI 未提供个人 Google 登录，请先在终端登录", 424)
            await rpc("authenticate", {"methodId": "oauth-personal"}, 2)
            yield None
            return
        session = await rpc("session/new", {"cwd": str(folder), "mcpServers": []}, 2)
        sid = session.get("sessionId")
        require(isinstance(sid, str) and sid, "CLI 未能建立 ACP 会话", 424)
        opts = session.get("configOptions", [])
        model_opt = next((o for o in opts if o.get("category") == "model"), {})
        legacy = session.get("models") or {}
        options = _options(model_opt) or [
            {"value": m["modelId"], "name": m.get("name")}
            for m in legacy.get("availableModels", [])
        ]
        default = model_opt.get("currentValue") or legacy.get("currentModelId")

        async def choose(value, seq):
            if model_opt:
                result = await rpc(
                    "session/set_config_option",
                    {"sessionId": sid, "configId": model_opt["id"], "value": value},
                    seq,
                )
                return result.get("configOptions", [])
            await rpc("session/set_model", {"sessionId": sid, "modelId": value}, seq)
            return []

        def thinking(options):
            return next(
                (
                    o
                    for o in options
                    if o.get("category") == "thought_level"
                    or o.get("id") in ("thinking", "reasoning_effort")
                ),
                {},
            )

        if prompt is None:
            rows = []
            for i, m in enumerate(options):
                config = (
                    opts
                    if m["value"] == default or not model_opt or conn["protocol"] == "acp"
                    else await choose(m["value"], i + 4)
                )
                levels = effort_options({"supportedEffortLevels": _options(thinking(config))})
                if conn["protocol"] == "acp" and m["value"] != default:
                    levels = effort_options(m)
                rows.append(
                    {
                        "id": m["value"],
                        "label": m.get("name") or m["value"],
                        "efforts": list(levels),
                        "effort_labels": levels,
                        "default": m["value"] == default,
                    }
                )
            yield rows
            return
        if model and model != default:
            opts = await choose(model, 3)
        if effort:
            option = thinking(opts)
            require(
                effort in [v["value"] for v in _options(option)],
                "所选模型不支持此思考深度",
            )
            await rpc(
                "session/set_config_option",
                {"sessionId": sid, "configId": option["id"], "value": effort},
                4,
            )
        seq = 5
        while True:
            parts.clear()
            denied = False
            result = await rpc(
                "session/prompt",
                {"sessionId": sid, "prompt": [{"type": "text", "text": prompt}]},
                seq,
            )
            u = result.get("usage") or {}
            usage = {
                out: u[key]
                for key, out in (
                    ("inputTokens", "prompt_tokens"),
                    ("outputTokens", "completion_tokens"),
                    ("totalTokens", "total_tokens"),
                )
                if key in u
            }
            if display:
                display.add("", final=True)
                display = None
            prompt = yield "".join(parts), usage or None, {
                "cli_stop": result.get("stopReason") or "", "cli_denied": denied
            }
            seq += 1
            display = _display(conn, prompt)
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        try:
            if display:
                display.add("", final=True)
        finally:
            await proc.wait()


async def _exchange(conn, prompt, model, effort, *, sign_in=False):
    async with aclosing(_session(conn, prompt, model, effort, sign_in=sign_in)) as channel:
        return await anext(channel)


class AcpTurn:
    """Keep one ACP process and session until this interactive turn exits."""

    def __init__(self):
        self.runner = asyncio.Runner()
        self.channel = self.proc = None
        self.sent = 0

    def close(self):
        try:
            if self.channel is not None:
                self.runner.run(self.channel.aclose())
        finally:
            self.runner.close()

    def resume(self):
        # Some third-party adapters exit after each prompt. Reinitialize only
        # before a new submission, never replay an interrupted operation.
        if self.proc and self.proc.returncode is not None:
            self.runner.run(self.channel.aclose())
            self.channel = self.proc = None
            self.sent = 0
        return self.sent

    def submit(self, conn, prompt, model, effort, check):
        async def exchange():
            if self.channel is None:
                self.channel = _session(conn, prompt, model, effort, owner=self)
                return await anext(self.channel)
            return await self.channel.asend(prompt)
        return io_wait.wait_for_io(exchange, check, runner=self.runner)


def discover(conn, check=None, *, sign_in=False):
    async def probe():
        try:
            if sign_in:
                # The user owns browser authentication. Only time out the machine handshakes.
                await _exchange(conn, None, "", "", sign_in=True)
            return await asyncio.wait_for(_exchange(conn, None, "", ""), timeout=20)
        except asyncio.TimeoutError:
            require(False, "CLI 未完成握手，请检查启动参数、登录状态或协议", 424)
    return io_wait.wait_for_io(probe, check)


def complete(conn, args, effort, check, *, turn=None):
    messages = args["messages"]
    require(
        all(
            isinstance(m.get("content"), str) or m.get("content") is None
            for m in messages
        ),
        "此 CLI 接口支持文字附件",
        422,
    )
    sent = turn.resume() if turn else 0
    if sent:
        # The agent already owns its prior answer. Supply only Atlas receipts
        # and new user input, including any steering received during execution.
        instructions = "Continue the same request with the new Atlas results and user updates below."
        payload = {"messages": [m for m in messages[sent:] if m["role"] != "assistant"]}
    else:
        instructions = "Answer the last user request. The messages and tools below come from Research Atlas."
        payload = {"messages": messages, "tools": args.get("tools", [])}
    if args.get("tools"):
        stream = provider_stream.current.get()
        if sent:
            instructions += " Keep using the same Atlas JSON format. No native tools."
        else:
            instructions += " " + chat_read_tools.TEXT_TOOL_INSTRUCTION
            if stream and stream[1]:
                instructions += chat_read_tools.PROGRESS_INSTRUCTION
    prompt = instructions + "\n" + dump(payload)
    if conn["protocol"] == "codex-exec":
        from . import codex_exec
        answer, usage, metadata = io_wait.wait_for_io(
            lambda: codex_exec.run(conn, prompt, args["model"], effort, _display(conn, prompt)), check
        )
    elif turn:
        answer, usage, metadata = turn.submit(conn, prompt, args["model"], effort, check)
        turn.sent = len(messages)
    else:
        answer, usage, metadata = io_wait.wait_for_io(
            lambda: _exchange(conn, prompt, args["model"], effort), check
        )
    calls = chat_read_tools.text_calls(answer, len(messages)) if args.get("tools") else []
    return httpx.Response(
        200,
        json={
            "model": args["model"],
            "usage": usage,
            **metadata,
            "choices": [
                {"message": {"content": chat_read_tools.tool_progress(answer) if calls else answer, "tool_calls": calls}}
            ],
        },
    )
