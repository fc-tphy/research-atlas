"""Codex's non-interactive JSONL transport. No shell or direct project access."""

import asyncio
import fcntl
import json
from pathlib import Path

from . import assistant
from .provider_responses import usage
from .store import AtlasError, data_path, require


async def read_events(lines, display):
    last = None
    async for line in lines:
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except ValueError as exc:
            raise AtlasError("Codex Exec 未返回有效的 JSONL 事件", 502) from exc
        require(isinstance(event, dict), "Codex Exec 未返回有效的 JSONL 事件", 502)
        kind = event.get("type")
        item = event.get("item") or {}
        require(isinstance(item, dict), "Codex Exec 未返回有效的 JSONL 事件", 502)
        if kind == "turn.failed":
            error = event.get("error")
            reason = error.get("message") if isinstance(error, dict) else error
            raise AtlasError(str(reason or "Codex Exec failed")[:400], 502)
        if kind == "turn.completed":
            require(last, "CLI 未返回回答", 502)
            # Earlier messages are progress, not an extra copy of the final answer.
            return last, usage(event.get("usage")), {}
        if kind == "item.completed" and item.get("type") == "agent_message":
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                if display:
                    # Every message can be a new tool envelope, even after public progress.
                    from .provider_stream import Display
                    block = Display(display.emit, display.signal) if last else display
                    block.add(("\n\n" if last else "") + text, final=True)
                last = text
        elif display and item.get("type") == "reasoning":
            display.signal("thinking")
    raise AtlasError("模型返回的流式数据不完整，请从已保存的进度继续。", 502)


async def run(conn, prompt, model, effort, display):
    cli, env = assistant.cli_environment("exec-" + conn["id"], conn["cli_path"])
    root = Path(env["CODEX_HOME"])
    folder = data_path("runtime/provider-cli/" + conn["id"])
    folder.mkdir(parents=True, exist_ok=True)
    args = ["exec", "--json", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only",
            *assistant.CODEX_FLAGS, *assistant.codex_proxy_flags(), "--model", model]
    if effort:
        args.extend(["-c", "model_reasoning_effort=" + json.dumps(effort)])
    with (root / "atlas-process.lock").open("a") as lease, assistant.cli_login(root):
        fcntl.flock(lease, fcntl.LOCK_SH)
        proc = await asyncio.create_subprocess_exec(
            *assistant.cli_command(cli, env, [*args, "-"], folder),
            cwd=folder, env=env, limit=16 * 1024 * 1024, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            proc.stdin.write(prompt.encode())
            await proc.stdin.drain()
            proc.stdin.close()
            answer = await read_events(proc.stdout, display)
            # Drain the pipe even when the CLI sends a final accounting record.
            async for _ in proc.stdout:
                pass
            require(await proc.wait() == 0, "CLI 已退出，请检查协议、安装版本及登录状态", 424)
            return answer
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.communicate()
            if display:
                display.add("", final=True)
