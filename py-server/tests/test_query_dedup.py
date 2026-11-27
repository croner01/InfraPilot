"""同一只读查询被重复执行的原因治理：会话级缓存 + 同批去重 + 重复提交幂等。

背景：审计里 `prom.instant_query` 会在同一秒成对出现多次，成因有三类——
并行 tool_calls 里重复、压缩/追问后模型忘记查过、同一消息被提交了两轮。
这里逐条锁住对应的防线。
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from infrapilot import db, gateway, llm, sessions, skills, tool_cache
from infrapilot.main import app
from infrapilot.models import ExecutedToolCall, PendingToolCall, ToolExecutionResult
from infrapilot.policy import classify_risk


@pytest.fixture(autouse=True)
def _clean_cache():
    tool_cache.reset()
    yield
    tool_cache.reset()


@pytest.fixture()
def client():
    with TestClient(app) as c:
        yield c


def _pending(skill: str, tool: str, args: dict, call_id: str = "tc-1") -> PendingToolCall:
    return PendingToolCall(id=call_id, skill=skill, tool=tool, args=args, risk=classify_risk(skill, tool, args))


def _multi_tool_response(calls: list[tuple[str, str, str]]):
    """一轮返回多个 tool_calls（对应 parallel_tool_calls）。"""
    tool_calls = [
        SimpleNamespace(id=call_id, function=SimpleNamespace(name=name, arguments=args))
        for call_id, name, args in calls
    ]
    message = SimpleNamespace(content=None, tool_calls=tool_calls)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _text_response(content: str):
    message = SimpleNamespace(content=content, tool_calls=None)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


class _Recorder:
    def __init__(self, responses):
        self._responses = responses

    def client(self):
        recorder = self

        class _Completions:
            async def create(self, **kwargs):
                if not recorder._responses:
                    raise AssertionError("fake LLM 没有更多预设响应")
                return recorder._responses.pop(0)

        return SimpleNamespace(chat=SimpleNamespace(completions=_Completions()))


# ---------------------------------------------------------------- 会话级缓存


def test_repeated_readonly_query_hits_cache(monkeypatch):
    """同会话同参数第二次调用不再打后端，且审计仍留痕（cache_hit=1）。"""
    dispatched: list[str] = []

    async def fake_dispatch(skill, tool, args):
        dispatched.append(f"{skill}.{tool}")
        return ToolExecutionResult(success=True, data={"text": "up = 1"}, durationMs=7)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    sid = sessions.create_session("缓存命中").id
    pending = _pending("prom", "instant_query", {"query": "up"})

    first = asyncio.run(gateway.execute_tool_call(pending, sid, "prom-skill"))
    second = asyncio.run(gateway.execute_tool_call(pending, sid, "prom-skill"))

    assert dispatched == ["prom.instant_query"]
    assert not first.cached
    assert second.cached is True
    assert second.durationMs == 0
    # 返回值仍完整可用，不是空壳
    assert second.data == {"text": "up = 1"}

    rows = db.list_audit_by_session(sid)
    assert [row["cache_hit"] for row in rows] == [0, 1]
    assert rows[1]["tool"] == "instant_query"
    assert "up" in rows[1]["args"]


def test_cache_key_ignores_arg_order(monkeypatch):
    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(success=True, data={"ok": True}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    sid = sessions.create_session("参数顺序").id
    asyncio.run(gateway.execute_tool_call(_pending("k8s", "list_pods", {"a": 1, "b": 2}), sid, "k8s-skill"))
    hit = asyncio.run(gateway.execute_tool_call(_pending("k8s", "list_pods", {"b": 2, "a": 1}), sid, "k8s-skill"))
    assert hit.cached is True


def test_cache_is_per_session(monkeypatch):
    """不跨会话复用：A 会话的现场结论不能塞给 B 会话。"""
    dispatched: list[str] = []

    async def fake_dispatch(skill, tool, args):
        dispatched.append(skill)
        return ToolExecutionResult(success=True, data={"ok": True}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    session_id = sessions.create_session("A").id
    other = sessions.create_session("B").id
    asyncio.run(gateway.execute_tool_call(_pending("prom", "instant_query", {"query": "up"}), session_id, "prom-skill"))
    asyncio.run(gateway.execute_tool_call(_pending("prom", "instant_query", {"query": "up"}), other, "prom-skill"))
    assert len(dispatched) == 2


def test_mutation_invalidates_session_cache(monkeypatch):
    """变更类执行后现场已变，旧的只读结果不能再被复用。"""
    dispatched: list[str] = []

    async def fake_dispatch(skill, tool, args):
        dispatched.append(tool)
        return ToolExecutionResult(success=True, data={"ok": True}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    sid = sessions.create_session("变更清缓存").id
    query = _pending("prom", "instant_query", {"query": "up"})
    asyncio.run(gateway.execute_tool_call(query, sid, "prom-skill"))
    # drawio.export_diagram 是 low 风险：不缓存，但会清掉本会话只读缓存
    asyncio.run(gateway.execute_tool_call(_pending("drawio", "export_diagram", {"format": "png"}), sid, "drawio-skill"))
    again = asyncio.run(gateway.execute_tool_call(query, sid, "prom-skill"))

    assert dispatched == ["instant_query", "export_diagram", "instant_query"]
    assert not again.cached


def test_failed_query_is_not_cached(monkeypatch):
    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(success=False, error="Prometheus 查询失败", durationMs=2)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    sid = sessions.create_session("失败不缓存").id
    pending = _pending("prom", "instant_query", {"query": "bad{"})
    asyncio.run(gateway.execute_tool_call(pending, sid, "prom-skill"))
    retry = asyncio.run(gateway.execute_tool_call(pending, sid, "prom-skill"))
    assert retry.success is False
    assert not retry.cached


def test_cache_ttl_zero_disables(monkeypatch):
    monkeypatch.setenv("INFRAPILOT_TOOL_CACHE_TTL", "0")
    dispatched: list[str] = []

    async def fake_dispatch(skill, tool, args):
        dispatched.append(tool)
        return ToolExecutionResult(success=True, data={"ok": True}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    sid = sessions.create_session("关闭缓存").id
    pending = _pending("prom", "instant_query", {"query": "up"})
    asyncio.run(gateway.execute_tool_call(pending, sid, "prom-skill"))
    asyncio.run(gateway.execute_tool_call(pending, sid, "prom-skill"))
    assert len(dispatched) == 2


# ---------------------------------------------------------------- 同批去重


def test_duplicate_tool_calls_in_one_batch_run_once(monkeypatch):
    """模型一次并行发出两条相同查询：只真正执行一次，两条轨迹各自留痕。"""
    from infrapilot import runner

    dispatched: list[str] = []

    async def fake_dispatch(skill, tool, args):
        dispatched.append(args.get("query"))
        return ToolExecutionResult(success=True, data={"text": "value = 3"}, durationMs=4)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    monkeypatch.setattr(
        llm,
        "get_client",
        _Recorder(
            [
                _multi_tool_response(
                    [
                        ("c1", "prom__instant_query", '{"query": "up"}'),
                        ("c2", "prom__instant_query", '{"query": "up"}'),
                    ]
                ),
                _text_response("【根因分析结论】\n指标正常，置信度 0.95"),
                _text_response("【根因分析结论】\n指标正常，置信度 0.95"),
            ]
        ).client,
    )

    session = sessions.create_session("同批重复")
    checkpoint = asyncio.run(runner.create_initial_checkpoint(session.id, "看下 up 指标"))
    asyncio.run(runner.run_agent_step(session.id, checkpoint))

    current = sessions.get_session(session.id)
    calls = [c for c in current.executedToolCalls if c.tool == "instant_query"]
    assert [c.id for c in calls] == ["c1", "c2"]
    assert len(dispatched) == 1
    assert calls[0].result.cached is None or calls[0].result.cached is False
    assert calls[1].result.cached is True


def test_distinct_arguments_are_not_collapsed(monkeypatch):
    """参数不同就是不同查询，不能被去重掉。"""
    from infrapilot import runner

    dispatched: list[str] = []

    async def fake_dispatch(skill, tool, args):
        dispatched.append(args.get("query"))
        return ToolExecutionResult(success=True, data={"text": "x"}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    monkeypatch.setattr(
        llm,
        "get_client",
        _Recorder(
            [
                _multi_tool_response(
                    [
                        ("c1", "prom__instant_query", '{"query": "up"}'),
                        ("c2", "prom__instant_query", '{"query": "up{job=\\"api\\"}"}'),
                    ]
                ),
                _text_response("【根因分析结论】\n两条都查了，置信度 0.95"),
                _text_response("【根因分析结论】\n两条都查了，置信度 0.95"),
            ]
        ).client,
    )

    session = sessions.create_session("不同参数")
    checkpoint = asyncio.run(runner.create_initial_checkpoint(session.id, "对比两个查询"))
    asyncio.run(runner.run_agent_step(session.id, checkpoint))

    assert len(dispatched) == 2


# ---------------------------------------------------------------- 重复提交幂等


def test_duplicate_post_within_window_is_idempotent(client):
    sid = client.post("/api/sessions", json={"title": "重复提交"}).json()["id"]
    first = client.post(f"/api/sessions/{sid}/messages", json={"message": "查一下 order-api 延迟"})
    second = client.post(f"/api/sessions/{sid}/messages", json={"message": "查一下 order-api 延迟"})
    assert first.status_code == 200
    assert first.json().get("duplicate") is not True
    assert second.json().get("duplicate") is True
    events = client.get(f"/api/sessions/{sid}/events").json()
    assert [e["type"] for e in events].count("user_message") == 1


def test_different_message_is_not_deduped(client):
    sid = client.post("/api/sessions", json={"title": "不同消息"}).json()["id"]
    client.post(f"/api/sessions/{sid}/messages", json={"message": "看下 CPU"})
    second = client.post(f"/api/sessions/{sid}/messages", json={"message": "看下内存"})
    assert second.json().get("duplicate") is not True


# ---------------------------------------------------------------- 提示词侧


def test_executed_query_digest_carries_arguments():
    """「已查清单」必须带参数，否则模型只知道工具名，还会再查一遍。"""
    from infrapilot.runner import executed_query_digest

    session = sessions.create_session("已查清单")
    sessions.update_session(
        session.id,
        lambda s: setattr(
            s,
            "executedToolCalls",
            [
                ExecutedToolCall(
                    id="c1",
                    skill="prom",
                    tool="instant_query",
                    args={"query": "rate(http_requests_total[5m])"},
                    risk=classify_risk("prom", "instant_query", {"query": "x"}),
                    result=ToolExecutionResult(success=True),
                    startedAt="2026-01-01T00:00:00.000Z",
                    finishedAt="2026-01-01T00:00:00.000Z",
                ),
                ExecutedToolCall(
                    id="c2",
                    skill="k8s",
                    tool="list_pods",
                    args={"namespace": "openstack"},
                    risk=classify_risk("k8s", "list_pods", {"namespace": "openstack"}),
                    result=ToolExecutionResult(success=True),
                    startedAt="2026-01-01T00:00:00.000Z",
                    finishedAt="2026-01-01T00:00:00.000Z",
                ),
            ],
        ),
    )
    digest = executed_query_digest(sessions.get_session(session.id))
    assert "prom.instant_query(query=rate(http_requests_total[5m]))" in digest
    assert "k8s.list_pods(namespace=openstack)" in digest


def test_compression_summary_keeps_executed_queries():
    from infrapilot.compression import _executed_queries

    messages = [
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "c1",
                    "type": "function",
                    "function": {"name": "prom__instant_query", "arguments": '{"query": "up{job=\\"api\\"}"}'},
                }
            ],
        }
    ]
    assert _executed_queries(messages) == ['prom__instant_query(query=up{job="api"})']
