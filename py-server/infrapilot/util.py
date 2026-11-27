"""小工具函数。"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any, Optional


def kill_quietly(proc: Optional[Any]) -> None:
    """尽力终止子进程；已退出/不存在的进程静默跳过。

    用于任务被中断（task.cancel）或超时的场景，避免命令在后台继续执行。
    """
    if proc is None or getattr(proc, "returncode", 0) is not None:
        return
    try:
        proc.kill()
    except (ProcessLookupError, RuntimeError, OSError):
        pass


_ARGS_PRIORITY = (
    "query",
    "promql",
    "q",
    "keyword",
    "namespace",
    "name",
    "pod_name",
    "deployment_name",
    "service",
    "host",
    "label",
    "index_prefix",
    "window",
    "since",
)


def describe_tool_args(args: Optional[dict[str, Any]], limit: int = 80) -> str:
    """把工具参数压成一行人读摘要：审计列表、"已查清单"、压缩摘要共用同一套口径。"""
    if not args or not isinstance(args, dict):
        return ""
    parts: list[str] = []
    for key in _ARGS_PRIORITY:
        value = args.get(key)
        if value in (None, "", [], {}):
            continue
        text = " ".join(str(value).split())
        if len(text) > limit:
            text = text[: limit - 1] + "…"
        parts.append(f"{key}={text}")
        if len(parts) >= 3:
            break
    if not parts:
        for key, value in list(args.items())[:2]:
            if isinstance(value, (str, int, float, bool)):
                parts.append(f"{key}={value}")
    return " ".join(parts)


def now_iso() -> str:
    """与 JS `new Date().toISOString()` 一致的 UTC 毫秒时间戳。"""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{datetime.now(timezone.utc).microsecond // 1000:03d}Z"


def new_id() -> str:
    return str(uuid.uuid4())
