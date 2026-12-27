"""Wait for external I/O until completion or the owning job is stopped."""

import asyncio
import subprocess
from contextvars import ContextVar, copy_context

import httpx

from .network_routes import model_proxy_for as proxy_for

job_check = ContextVar("atlas_job_check", default=lambda: None)


def wait_for_io(operation, check=None, *, runner=None):
    check = check or job_check.get()

    async def wait():
        task = asyncio.create_task(operation())
        try:
            while not task.done():
                check()
                await asyncio.wait({task}, timeout=0.3)
            return await task
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    if runner is not None:
        return runner.run(wait(), context=copy_context())
    return asyncio.run(wait())


def post_json(url, data, check=None, headers=None):
    async def request():
        async with httpx.AsyncClient(proxy=proxy_for(url), trust_env=False, timeout=None) as client:
            from . import provider_stream
            stream = provider_stream.current.get()
            if stream:
                return await provider_stream.send(client, url, data, headers, *stream)
            return await client.post(url, json=data, headers=headers)

    return wait_for_io(request, check)


def run_process(command, env, check):
    with subprocess.Popen(
        command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    ) as proc:
        try:
            while True:
                check()
                try:
                    stdout, stderr = proc.communicate(timeout=0.3)
                    return subprocess.CompletedProcess(
                        command, proc.returncode, stdout, stderr
                    )
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
