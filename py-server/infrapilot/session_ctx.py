"""当前工具调用所属的会话（ContextVar）。

工具执行器 `execute(tool, args)` 的签名里没有 session，但文件类工具必须落到「本会话」的工作区，
否则不同会话会互相覆盖产物。在网关派发前用 `set_session_id()` 打标，
`current_session_id()` 在工具内部取回；ContextVar 天然按 asyncio 任务隔离，
并发执行的只读调用不会串会话。
"""

from __future__ import annotations

from contextvars import ContextVar
from typing import Optional

_session_id: ContextVar[Optional[str]] = ContextVar("infrapilot_session_id", default=None)


def set_session_id(session_id: Optional[str]) -> None:
    _session_id.set(session_id)


def current_session_id() -> Optional[str]:
    return _session_id.get()
