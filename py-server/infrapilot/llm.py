"""LLM 客户端与流式响应收集 —— 对应 `server/src/llm/client.ts` + `stream.ts`。"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional

import asyncio
import os
import random

from openai import (
    APIConnectionError,
    APITimeoutError,
    AsyncOpenAI,
    InternalServerError,
    RateLimitError,
)

from . import config_store
from .settings import LlmEnv


def _effective_config() -> tuple[str, str]:
    provider = config_store.get_default_llm_provider()
    if provider:
        api_key = (
            provider.get("apiKey")
            or __import__("os").environ.get(provider.get("apiKeyEnv") or "", "")
            or LlmEnv.api_key()
        )
        base_url = __import__("os").environ.get("OPENAI_BASE_URL") or provider.get("baseURL") or LlmEnv.base_url()
        return api_key, base_url
    return LlmEnv.api_key(), LlmEnv.base_url()


_CLIENT_CACHE: dict[tuple[str, str], AsyncOpenAI] = {}


def _request_timeout() -> float:
    """单次请求超时（秒）。流式输出可能很长，默认给到 300s；可用环境变量调整。"""
    try:
        return max(5.0, float(os.environ.get("LLM_TIMEOUT_S") or 300))
    except ValueError:
        return 300.0


def get_client() -> AsyncOpenAI:
    """按当前默认 Provider 复用客户端：同一 (key, base_url) 只建一次连接池。

    每步都 new 一个 AsyncOpenAI 会让每次迭代重做 TCP+TLS 握手；配置热更新
    通过缓存键（key + base_url）自然失效，不需要显式清理。
    """
    api_key, base_url = _effective_config()
    cache_key = (api_key or "", base_url or "")
    client = _CLIENT_CACHE.get(cache_key)
    if client is None:
        if len(_CLIENT_CACHE) >= 4:
            _CLIENT_CACHE.clear()
        # max_retries=0：重试策略收敛在 stream_chat，避免两层重试叠乘
        client = AsyncOpenAI(
            api_key=api_key, base_url=base_url, timeout=_request_timeout(), max_retries=0
        )
        _CLIENT_CACHE[cache_key] = client
    return client


def reasoning_model() -> str:
    provider = config_store.get_default_llm_provider()
    if provider and provider.get("recommendedModel"):
        return provider["recommendedModel"]
    return LlmEnv.reasoning_model()


def fast_model() -> str:
    provider = config_store.get_default_llm_provider()
    if provider and provider.get("recommendedModel"):
        return provider["recommendedModel"]
    return LlmEnv.fast_model()


@dataclass
class CollectedCompletion:
    content: str = ""
    toolCalls: list[dict[str, Any]] = field(default_factory=list)
    streamed: bool = False
    promptTokens: int = 0
    completionTokens: int = 0
    totalTokens: int = 0


async def collect_streamed_completion(
    completion: Any,
    on_delta: Optional[Callable[[str], None]] = None,
) -> CollectedCompletion:
    """把 OpenAI 兼容的 stream:true 响应聚合为完整 content 与 tool_calls。

    兼容非流式响应（测试/降级场景）直接透传。
    """
    if completion is None or not hasattr(completion, "__aiter__"):
        choices = getattr(completion, "choices", None) or []
        message = getattr(choices[0], "message", None) if choices else None
        usage = getattr(completion, "usage", None)
        return CollectedCompletion(
            content=(getattr(message, "content", None) or "") if message else "",
            toolCalls=[_dump_tool_call(tc) for tc in (getattr(message, "tool_calls", None) or [])] if message else [],
            streamed=False,
            promptTokens=int(getattr(usage, "prompt_tokens", 0) or 0) if usage else 0,
            completionTokens=int(getattr(usage, "completion_tokens", 0) or 0) if usage else 0,
            totalTokens=int(getattr(usage, "total_tokens", 0) or 0) if usage else 0,
        )

    content = ""
    acc: dict[int, dict[str, str]] = {}
    usage: Any = None
    async for chunk in completion:
        # 开启 stream_options.include_usage 后，最后一个 chunk 携带 usage 且 choices 为空
        if getattr(chunk, "usage", None):
            usage = chunk.usage
        choices = getattr(chunk, "choices", None) or []
        if not choices:
            continue
        delta = getattr(choices[0], "delta", None)
        if delta is None:
            continue
        piece = getattr(delta, "content", None)
        if piece:
            content += piece
            if on_delta:
                on_delta(piece)
        for tc in getattr(delta, "tool_calls", None) or []:
            index = getattr(tc, "index", 0) or 0
            entry = acc.setdefault(index, {"id": "", "name": "", "args": ""})
            if getattr(tc, "id", None):
                entry["id"] = tc.id
            fn = getattr(tc, "function", None)
            if fn is not None:
                if getattr(fn, "name", None):
                    entry["name"] = fn.name
                if getattr(fn, "arguments", None):
                    entry["args"] += fn.arguments

    tool_calls = [
        {"id": t["id"], "type": "function", "function": {"name": t["name"], "arguments": t["args"]}}
        for _, t in sorted(acc.items())
    ]
    return CollectedCompletion(
        content=content,
        toolCalls=tool_calls,
        streamed=True,
        promptTokens=int(getattr(usage, "prompt_tokens", 0) or 0) if usage else 0,
        completionTokens=int(getattr(usage, "completion_tokens", 0) or 0) if usage else 0,
        totalTokens=int(getattr(usage, "total_tokens", 0) or 0) if usage else 0,
    )


def _dump_tool_call(tc: Any) -> dict[str, Any]:
    fn = getattr(tc, "function", None)
    return {
        "id": getattr(tc, "id", ""),
        "type": "function",
        "function": {
            "name": getattr(fn, "name", "") if fn else "",
            "arguments": getattr(fn, "arguments", "") if fn else "",
        },
    }


# 仅这些错误值得重试：限流、连接抖动、网关 5xx。参数错误重试只会更慢。
_TRANSIENT_ERRORS: tuple[type[BaseException], ...] = (
    APIConnectionError,
    APITimeoutError,
    RateLimitError,
    InternalServerError,
    asyncio.TimeoutError,
)

_RETRY_BASE_DELAY = 0.8
_RETRY_MAX_DELAY = 6.0


async def stream_chat(
    *,
    model: str,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]],
    on_delta: Optional[Callable[[str], None]] = None,
    max_attempts: int = 3,
) -> CollectedCompletion:
    """带重试与超时的流式补全。

    只重试「还没吐出任何内容」的失败：一旦前端已经看到部分文字，重试会让同一段
    话出现两遍，此时宁可把错误抛给上层（会话带错误收尾，用户可继续追问）。
    """
    attempts = max(1, max_attempts)
    last_error: Optional[BaseException] = None
    for attempt in range(1, attempts + 1):
        emitted = False

        def _track(piece: str) -> None:
            nonlocal emitted
            emitted = True
            if on_delta:
                on_delta(piece)

        try:
            completion = await get_client().chat.completions.create(
                model=model,
                messages=messages,
                tools=tools,
                tool_choice="auto",
                parallel_tool_calls=True,
                stream=True,
                stream_options={"include_usage": True},
            )
            return await collect_streamed_completion(completion, _track)
        except _TRANSIENT_ERRORS as err:  # type: ignore[misc]
            last_error = err
            if emitted:
                raise
            if attempt >= attempts:
                break
            delay = min(_RETRY_BASE_DELAY * (2 ** (attempt - 1)), _RETRY_MAX_DELAY)
            delay += random.uniform(0, 0.3 * delay)
            print(f"[llm] 第 {attempt} 次调用失败({type(err).__name__}: {err})，{delay:.1f}s 后重试")
            await asyncio.sleep(delay)
    raise RuntimeError(f"LLM 调用失败（已重试 {attempts} 次）: {last_error}") from last_error
