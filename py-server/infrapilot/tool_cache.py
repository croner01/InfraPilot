"""会话级只读工具结果缓存。

为什么需要它：同一轮诊断里 `prom.instant_query` 这类调用很容易重复——
模型一次并行发多个 tool_calls 时可能把同一个 PromQL 发两遍；上下文压缩后
看不到早期结果会再查一遍；证据缺口追问也会重跑「已确认」的查询。
每次重复都是真实打 Prometheus / K8s / ES，既慢又给被观测集群加压。

缓存边界（安全优先）：
- 只缓存 `readonly` 级别且 `success=True` 的结果；变更类调用永不缓存；
- 只按 `(session_id, skill.tool, 规范化 args)` 命中，不跨会话共享，
  避免把 A 会话的现场结论带进 B 会话；
- TTL 默认 90s：覆盖「同一轮重复」与「紧接着的重查」，
  又不至于让模型长时间看到过期指标。`INFRAPILOT_TOOL_CACHE_TTL=0` 可整体关闭。
"""

from __future__ import annotations

import hashlib
import json
import os
import time
from collections import OrderedDict
from typing import Any, Optional

from .models import ToolExecutionResult

# 缓存条数上限：诊断会话里只读调用通常几十条，512 足够；超出按 LRU 淘汰，防止长跑进程泄漏。
_MAX_ENTRIES = 512
_CACHEABLE_LEVELS = frozenset({"readonly"})
_DEFAULT_TTL_SECONDS = 90

# key -> (expires_at, payload)
_store: "OrderedDict[str, tuple[float, dict[str, Any]]]" = OrderedDict()
_hits = 0
_misses = 0


def ttl_seconds() -> int:
    raw = (os.environ.get("INFRAPILOT_TOOL_CACHE_TTL") or "").strip()
    if not raw:
        return _DEFAULT_TTL_SECONDS
    try:
        return max(0, int(float(raw)))
    except ValueError:
        return _DEFAULT_TTL_SECONDS


def enabled() -> bool:
    return ttl_seconds() > 0


def cacheable(risk_level: str) -> bool:
    return enabled() and risk_level in _CACHEABLE_LEVELS


def make_key(session_id: str, skill: str, tool: str, args: dict[str, Any]) -> str:
    """参数规范化后取哈希：dict 顺序、空白都不影响命中，语义相同的查询才复用。"""
    normalized = json.dumps(args or {}, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)
    digest = hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:24]
    return f"{session_id}|{skill}.{tool}|{digest}"


def get(session_id: str, skill: str, tool: str, args: dict[str, Any]) -> Optional[ToolExecutionResult]:
    global _hits, _misses
    if not enabled():
        return None
    key = make_key(session_id, skill, tool, args)
    entry = _store.get(key)
    if entry is None:
        _misses += 1
        return None
    expires_at, payload = entry
    if expires_at <= time.time():
        _store.pop(key, None)
        _misses += 1
        return None
    _store.move_to_end(key)
    _hits += 1
    result = ToolExecutionResult.model_validate(payload)
    # 命中不等于「这次真的查了」：耗时归零并打标记，前端/审计能区分实查与复用。
    return result.model_copy(update={"cached": True, "durationMs": 0})


def put(session_id: str, skill: str, tool: str, args: dict[str, Any], result: ToolExecutionResult) -> None:
    if not enabled() or not result.success:
        return
    if result.data is None and not result.stdout:
        return
    key = make_key(session_id, skill, tool, args)
    _store[key] = (time.time() + ttl_seconds(), result.model_dump())
    _store.move_to_end(key)
    while len(_store) > _MAX_ENTRIES:
        _store.popitem(last=False)


def invalidate(session_id: str) -> None:
    """会话删除 / 变更类调用执行后清空，避免拿旧现场做判断。"""
    prefix = f"{session_id}|"
    for key in [k for k in _store if k.startswith(prefix)]:
        _store.pop(key, None)


def stats() -> dict[str, Any]:
    return {"entries": len(_store), "hits": _hits, "misses": _misses, "ttlSeconds": ttl_seconds()}


def reset() -> None:
    """测试用：清空缓存与计数。"""
    global _hits, _misses
    _store.clear()
    _hits = 0
    _misses = 0
