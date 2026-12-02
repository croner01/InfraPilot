"""记录工具调用期间**真实执行过**的 shell 命令 —— 只记录，不合成。

只有真正落到执行的地方才会 `record()`：

- `skills/linux.run()`：子进程创建成功（本地执行）；
- `skills/linux.execute_on_host()`：远端 `ssh_execute` 返回 `cmdLine`（说明命令确实发出去了）。

K8s Python client、Prometheus/ES 的 HTTP 查询没有 shell，不会产生任何记录，前端也就不会渲染
命令块 —— 展示的永远是「确实跑过什么」，而不是「大概等价于什么」。

并发说明：采集桶放在 `ContextVar` 里，`asyncio.gather` 的每个子任务各自持有一份副本，
因此只读批次的并发调用不会互相串命令。

用法（见 `runner._invoke_tool`）：

    command_trace.begin()
    result = await execute_tool_call(...)
    commands = command_trace.snapshot()
"""

from __future__ import annotations

import contextvars
import shlex

from .redact import redact

# 单条命令与条数上限：够看清在干什么，又不至于把过程区变成日志墙
MAX_ITEMS = 6
MAX_CHARS = 300

_current: contextvars.ContextVar[list[dict[str, str]] | None] = contextvars.ContextVar(
    "infrapilot_command_trace", default=None
)


def begin() -> None:
    """开始采集一次工具调用（每次调用前重置，避免上一条的命令串到这一条）。"""
    _current.set([])


def _bucket() -> list[dict[str, str]]:
    bucket = _current.get()
    if bucket is None:
        bucket = []
        _current.set(bucket)
    return bucket


def record_line(cmd_line: str, host: str = "local") -> None:
    """记录一条已经拼好的命令行（远端场景直接用 ssh 端返回的 cmdLine）。"""
    line = " ".join(str(cmd_line or "").split())
    if not line:
        return
    _bucket().append({"host": host or "local", "line": redact(line)})


def record(command: str, args: tuple[str, ...] | list[str] = (), host: str = "local") -> None:
    """记录「命令 + 参数」形式的实际执行（本地子进程）。"""
    if not command:
        return
    record_line(shlex.join([str(command), *[str(a) for a in args]]), host)


def snapshot(limit: int = MAX_ITEMS, max_chars: int = MAX_CHARS) -> list[str]:
    """渲染成给人看的命令行列表；没有真实执行过命令时返回空列表。"""
    rendered: list[str] = []
    for item in _current.get() or []:
        line = item["line"]
        if item["host"] != "local":
            line = f"{item['host']} $ {line}"
        if len(line) > max_chars:
            line = f"{line[:max_chars]}…"
        if line not in rendered:
            rendered.append(line)
    hidden = max(0, len(rendered) - limit)
    shown = rendered[:limit]
    if hidden:
        shown.append(f"…（另有 {hidden} 条命令未显示）")
    return shown
