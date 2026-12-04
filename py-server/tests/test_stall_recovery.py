"""僵尸会话（状态停在「执行中」但轮次早已结束）的成因与治理。

线上事故：子 Agent 6 轮迭代用尽 → 兜底结论请求被 DeepSeek 以
`400 This response_format type is unavailable now` 拒绝 → 异常被吞，
既不产出结论也不写终态 → 会话永久显示「执行中」，用户看不出卡在哪。

这里锁住四道防线：
1. 结论请求逐级降级（json_schema → json_object → 纯文本）；
2. 结论彻底失败时也要留下原因并收敛终态；
3. 轮次正常返回后兜底收敛（等待审批除外）；
4. 停滞看门狗回收「状态在跑、任务已无」的会话。
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from infrapilot import db, liveness, llm, orchestrator, runner, scheduler, sessions, skills
from infrapilot.main import app
from infrapilot.models import AgentCheckpoint, ToolExecutionResult


@pytest.fixture()
def client():
    with TestClient(app) as c:
        yield c


def _tool_call_response(name: str, arguments: str, call_id: str = "tc-1"):
    fn = SimpleNamespace(name=name, arguments=arguments)
    tool_call = SimpleNamespace(id=call_id, function=fn)
    message = SimpleNamespace(content=None, tool_calls=[tool_call])
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _text_response(content: str):
    message = SimpleNamespace(content=content, tool_calls=None)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _events(session_id: str) -> list[tuple[str, dict]]:
    rows = db.list_timeline_events(session_id)
    return [(r["type"], json.loads(r["payload"] or "{}")) for r in rows]


def _status_event(session_id: str, status: str) -> dict:
    """max_iterations_reached / stalled 都是 `status` 事件里的 payload 值。"""
    matches = [
        payload
        for kind, payload in _events(session_id)
        if kind == "status" and payload.get("status") == status
    ]
    assert matches, f"缺少 status={status} 的事件"
    return matches[-1]


class _DegradingClient:
    """结论请求：带 response_format 一律 400，只有纯文本能通过。"""

    def __init__(self):
        self.calls: list[dict] = []

    def factory(self):
        owner = self

        class _Completions:
            async def create(self, **kwargs):
                owner.calls.append(kwargs)
                fmt = (kwargs.get("response_format") or {}).get("type")
                if fmt in ("json_schema", "json_object"):
                    raise RuntimeError("Error code: 400 - This response_format type is unavailable now")
                return _text_response("【根因分析结论】\n磁盘写满导致 kubelet 驱逐。置信度 0.82。")

        return SimpleNamespace(chat=SimpleNamespace(completions=_Completions()))


class _AgentThenFailClient:
    """第一轮正常返回 tool_calls，后续结论请求全部失败。"""

    def __init__(self, agent_responses):
        self._agent = list(agent_responses)
        self.conclusion_calls = 0

    def factory(self):
        owner = self

        class _Completions:
            async def create(self, **kwargs):
                # 结论调用固定带 tools=[]，据此区分「Agent 轮次」与「收尾结论」
                if kwargs.get("tools") == []:
                    owner.conclusion_calls += 1
                    raise RuntimeError("Error code: 400 - This response_format type is unavailable now")
                if not owner._agent:
                    raise AssertionError("fake LLM 没有更多预设响应")
                return owner._agent.pop(0)

        return SimpleNamespace(chat=SimpleNamespace(completions=_Completions()))


# ---------------------------------------------------------------- 结论降级


def test_conclusion_degrades_when_gateway_rejects_response_format(monkeypatch):
    client = _DegradingClient()
    monkeypatch.setattr(llm, "get_client", client.factory)

    session = sessions.create_session("兜底结论")
    checkpoint = AgentCheckpoint(
        sessionId=session.id,
        history=[{"role": "user", "content": "openstack-api 起不来"}],
        iteration=6,
        status="executing",
    )
    asyncio.run(runner._conclude_from_existing_evidence(session.id, session, checkpoint))

    # 三次尝试：json_schema → json_object → 纯文本
    formats = [(c.get("response_format") or {}).get("type") for c in client.calls]
    assert formats == ["json_schema", "json_object", None]

    current = sessions.get_session(session.id)
    assert current is not None
    assert current.status == "concluded"
    assert current.rootCause is not None and "磁盘" in current.rootCause.summary
    assert current.lastError is None


# ---------------------------------------------------------------- 迭代用尽但结论失败


def test_max_iterations_without_conclusion_still_closes_session(monkeypatch):
    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(success=True, data={"pods": []}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)
    fake = _AgentThenFailClient([_tool_call_response("k8s__list_pods", '{"namespace": "openstack"}')])
    monkeypatch.setattr(llm, "get_client", fake.factory)

    session = sessions.create_session("迭代用尽")
    sessions.update_session(session.id, lambda s: setattr(s, "maxIterations", 1))
    checkpoint = asyncio.run(runner.create_initial_checkpoint(session.id, "看看 openstack 的 pod"))

    asyncio.run(runner.run_agent_step(session.id, checkpoint))

    current = sessions.get_session(session.id)
    assert current is not None
    # 关键：不能停在 executing，否则前端永远显示「执行中」
    assert current.status == "closed"
    assert current.lastError and "response_format" in current.lastError

    kinds = [kind for kind, _ in _events(session.id)]
    assert "conclusion_failed" in kinds
    assert "done" in kinds
    summary = _status_event(session.id, "max_iterations_reached")
    assert summary["hasConclusion"] is False
    assert "无结论" in summary["message"]


# ---------------------------------------------------------------- 轮次正常返回的兜底


def test_finalize_closes_leftover_executing_session():
    session = sessions.create_session("残留执行中")
    sessions.update_session(session.id, lambda s: setattr(s, "status", "executing"))

    orchestrator._finalize_if_running(session.id)

    assert sessions.get_session(session.id).status == "closed"


def test_finalize_keeps_awaiting_approval():
    session = sessions.create_session("等审批")
    sessions.update_session(session.id, lambda s: setattr(s, "status", "awaiting_approval"))

    orchestrator._finalize_if_running(session.id)

    # 阻塞在人是合法暂停，不能被收尾逻辑关掉
    assert sessions.get_session(session.id).status == "awaiting_approval"


# ---------------------------------------------------------------- 停滞看门狗


def test_watchdog_closes_stale_session(monkeypatch):
    monkeypatch.setattr(liveness, "stall_seconds", lambda: 0)
    session = sessions.create_session("僵尸")
    # 真僵尸的前提是「开过轮次又断了」：先有 user_message，状态才可能代表有活儿在跑
    sessions.emit_event(session.id, "user_message", {"message": "openstack-api 起不来", "role": "user"})
    sessions.update_session(session.id, lambda s: setattr(s, "status", "executing"))

    closed = asyncio.run(scheduler.sweep_stalled_sessions())

    assert session.id in closed
    assert sessions.get_session(session.id).status == "closed"
    assert _status_event(session.id, "stalled")["message"].startswith("任务已停止响应")


def test_watchdog_keeps_session_that_never_started(monkeypatch):
    """新建后会话状态就是 intake，但用户还在想、还没发第一句。

    这种「闲置」和「停止响应」是两回事：超时静默不能把会话收掉，
    否则用户打开页面几分钟，先看到的就是「本轮异常结束 / 无活动轮次」。
    """
    monkeypatch.setattr(liveness, "stall_seconds", lambda: 0)
    session = sessions.create_session("还没开始")
    db.execute(
        "UPDATE sessions SET updated_at = ? WHERE id = ?",
        ("2020-01-01T00:00:00+00:00", session.id),
    )

    closed = asyncio.run(scheduler.sweep_stalled_sessions())

    current = sessions.get_session(session.id)
    assert session.id not in closed
    assert current is not None
    assert current.status == "intake"
    assert current.lastError is None
    assert db.has_user_message(session.id) is False


def test_liveness_ignores_silence_before_first_turn(monkeypatch):
    monkeypatch.setattr(liveness, "stall_seconds", lambda: 0)
    idle = sessions.create_session("空会话")
    started = sessions.create_session("跑过一轮")
    sessions.emit_event(started.id, "user_message", {"message": "看下 ceph", "role": "user"})
    for session in (idle, started):
        sessions.update_session(session.id, lambda s: setattr(s, "status", "executing"))
        db.execute(
            "UPDATE sessions SET updated_at = ? WHERE id = ?",
            ("2020-01-01T00:00:00+00:00", session.id),
        )

    idle_info = liveness.describe(
        session_id=idle.id,
        status="executing",
        updated_at="2020-01-01T00:00:00+00:00",
    )
    started_info = liveness.describe(
        session_id=started.id,
        status="executing",
        updated_at="2020-01-01T00:00:00+00:00",
    )

    assert idle_info["stalled"] is False
    assert started_info["stalled"] is True


def test_watchdog_skips_awaiting_approval_and_live_turn(monkeypatch):
    monkeypatch.setattr(liveness, "stall_seconds", lambda: 0)
    paused = sessions.create_session("等审批")
    sessions.update_session(paused.id, lambda s: setattr(s, "status", "awaiting_approval"))
    live = sessions.create_session("在跑")
    sessions.update_session(live.id, lambda s: setattr(s, "status", "executing"))

    async def run():
        sessions.begin_turn(live.id)
        try:
            return await scheduler.sweep_stalled_sessions()
        finally:
            sessions.end_turn(live.id)

    closed = asyncio.run(run())

    assert paused.id not in closed
    assert live.id not in closed
    assert sessions.get_session(paused.id).status == "awaiting_approval"
    assert sessions.get_session(live.id).status == "executing"


# ---------------------------------------------------------------- 接口暴露活体信息


def test_session_detail_exposes_liveness(client):
    sid = client.post("/api/sessions", json={"title": "活体信息"}).json()["id"]

    data = client.get(f"/api/sessions/{sid}").json()
    for key in ("live", "lastEventAt", "lastEventType", "idleSeconds", "stalled"):
        assert key in data
    assert data["live"] is False
    assert data["stalled"] is False

    listed = next(row for row in client.get("/api/sessions").json() if row["id"] == sid)
    assert "live" in listed and "lastEventType" in listed


def test_session_list_carries_last_error(client):
    """收尾之后原因仍要在：列表也带 lastError，前端「已关闭」的横幅才解释得清。"""
    sid = client.post("/api/sessions", json={"title": "列表原因"}).json()["id"]
    sessions.update_session(sid, lambda s: setattr(s, "lastError", "结论生成失败：boom"))

    listed = next(row for row in client.get("/api/sessions").json() if row["id"] == sid)
    assert listed["lastError"] == "结论生成失败：boom"
