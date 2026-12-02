"""任务中断（「停止执行」）测试：确认进行中的轮次能被真正打断并收敛状态。"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from fastapi.testclient import TestClient

from infrapilot import a2a, db, llm, sessions, skills
from infrapilot.checkpoint import load_checkpoint
from infrapilot.main import app
from infrapilot.models import ToolExecutionResult
from infrapilot.orchestrator import start_agent_turn


def _tool_call_response(name: str, arguments: str, call_id: str = "tc-1"):
    fn = SimpleNamespace(name=name, arguments=arguments)
    tool_call = SimpleNamespace(id=call_id, function=fn)
    message = SimpleNamespace(content=None, tool_calls=[tool_call])
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _text_response(content: str):
    message = SimpleNamespace(content=content, tool_calls=None)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


class _FakeCompletions:
    def __init__(self, responses):
        self._responses = responses

    async def create(self, **kwargs):
        if not self._responses:
            raise AssertionError("fake LLM 没有更多预设响应")
        return self._responses.pop(0)


class _FakeClient:
    def __init__(self, responses):
        self.chat = SimpleNamespace(completions=_FakeCompletions(responses))


def _cancel_events(session_id: str) -> list[dict]:
    rows = db.list_timeline_events(session_id)
    return [
        {**r, "payload": db.parse_json(r["payload"], None)}
        for r in rows
        if r["type"] in ("status", "done")
    ]


def test_cancel_interrupts_running_turn(monkeypatch):
    """工具执行中被中断：轮次立即结束，会话收敛为 closed 并广播 done。"""
    started = asyncio.Event()
    release = asyncio.Event()

    fake_client = _FakeClient(
        [
            _tool_call_response("linux__get_disk_usage", '{"host": "local"}'),
            _text_response("不应该执行到这里"),
        ]
    )
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    async def blocking_dispatch(skill, tool, args):
        started.set()
        await release.wait()
        return ToolExecutionResult(success=True, data={}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", blocking_dispatch)

    session = sessions.create_session("中断测试")

    async def scenario():
        task = asyncio.create_task(start_agent_turn(session.id, "磁盘满了，帮我看看"))
        await asyncio.wait_for(started.wait(), timeout=5)
        assert sessions.is_turn_active(session.id) is True
        interrupted = sessions.request_cancel(session.id)
        assert interrupted is True
        await asyncio.wait_for(task, timeout=5)
        return task

    asyncio.run(scenario())

    assert sessions.is_turn_active(session.id) is False
    refreshed = sessions.get_session(session.id)
    assert refreshed is not None and refreshed.status == "closed"
    kinds = [e["type"] for e in _cancel_events(session.id)]
    assert "done" in kinds
    status_payloads = [
        e["payload"] for e in _cancel_events(session.id) if e["type"] == "status"
    ]
    assert any((p or {}).get("status") == "canceled" for p in status_payloads)


def test_cancel_endpoint_closes_session_and_invalidates_approval(monkeypatch):
    """停在等待审批的会话：停止后状态收敛，且审批卡不再能恢复执行。"""
    fake_client = _FakeClient(
        [
            _tool_call_response(
                "linux__restart_service", '{"host": "local", "service_name": "nginx"}'
            )
        ]
    )
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    session = sessions.create_session("审批中断测试")
    asyncio.run(start_agent_turn(session.id, "nginx 一直重启"))

    session = sessions.get_session(session.id)
    assert session is not None and session.status == "awaiting_approval"
    approval_id = session.pendingToolCalls[0].approvalId

    with TestClient(app) as client:
        res = client.post(f"/api/sessions/{session.id}/cancel").json()
        assert res["ok"] is True
        assert res["changed"] is True
        assert res["interrupted"] is False  # 没有活动轮次，只是收尾状态
        assert res["session"]["status"] == "closed"
        # 终态会话不该再挂着待审批，否则顶栏「N 待审批」永远掉不下来
        assert res["session"]["pendingToolCalls"] == []

        decided = client.post(
            f"/api/approvals/{approval_id}/decide", json={"approved": True, "approvedBy": "on-call"}
        ).json()
        assert decided["resumed"] is False

        # 幂等：重复停止不再改变状态
        again = client.post(f"/api/sessions/{session.id}/cancel").json()
        assert again["changed"] is False

    assert db.get_approval(approval_id)["decision"] == "rejected"
    refreshed = sessions.get_session(session.id)
    assert refreshed is not None and refreshed.pendingToolCalls == []
    # checkpoint 里那条挂起调用同样作废：留着会在下一轮开头被自动执行
    assert load_checkpoint(session.id).pendingToolCall is None


def test_reject_decision_settles_session_and_clears_pending(monkeypatch):
    """一票否决即收尾：会话退出「等待审批」，残留调用与挂起快照都清干净。"""
    fake_client = _FakeClient(
        [
            _tool_call_response(
                "linux__restart_service", '{"host": "local", "service_name": "nginx"}'
            ),
            _text_response("【根因分析结论】\n配置未生效，置信度 0.8"),
        ]
    )
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    session = sessions.create_session("审批拒绝测试")
    asyncio.run(start_agent_turn(session.id, "nginx 一直重启"))

    session = sessions.get_session(session.id)
    assert session is not None and session.status == "awaiting_approval"
    approval_id = session.pendingToolCalls[0].approvalId

    with TestClient(app) as client:
        res = client.post(
            f"/api/approvals/{approval_id}/decide", json={"approved": False, "approvedBy": "on-call"}
        ).json()

    assert res["decision"] == "rejected"
    assert res["resumed"] is False
    assert db.get_approval(approval_id)["decision"] == "rejected"

    refreshed = sessions.get_session(session.id)
    assert refreshed is not None
    # 否决后没有可恢复的轮次：会话必须离开 awaiting_approval，且不再有待审批调用
    assert refreshed.status in ("closed", "concluded")
    assert refreshed.pendingToolCalls == []
    assert load_checkpoint(session.id).pendingToolCall is None

    # 结论后再追问一轮仍能正常跑完（历史里补了「未执行」的 tool 回复，不会卡在挂起调用上）
    asyncio.run(start_agent_turn(session.id, "那先不动，继续排查其他方向"))
    assert sessions.get_session(session.id).status in ("concluded", "closed")


def test_repair_clears_pending_calls_on_terminal_sessions():
    """存量脏数据：终态会话仍挂着 pendingToolCalls，启动期修复要清掉。"""
    import json

    session = sessions.create_session("残留待审批修复测试")
    dirty = session.model_dump()
    dirty["status"] = "closed"
    dirty["pendingToolCalls"] = [
        {
            "id": "tc-legacy",
            "skill": "k8s",
            "tool": "delete_pod",
            "args": {"namespace": "demo", "pod_name": "api-0"},
            "risk": {
                "level": "high",
                "reason": "历史遗留数据",
                "requiresApproval": True,
                "requiresTwoPerson": False,
            },
            "approvalId": "ap-legacy",
        }
    ]
    # 绕过 sessions._persist 直接写库：模拟旧版本留下的脏快照
    db.update_session_state(session.id, "closed", json.dumps(dirty, ensure_ascii=False))
    sessions._sessions.pop(session.id, None)

    assert sessions.repair_stale_pending_calls() >= 1

    repaired = sessions.get_session(session.id)
    assert repaired is not None and repaired.pendingToolCalls == []
    stored = json.loads(db.get_session_row(session.id)["state_json"])
    assert stored["pendingToolCalls"] == []
    assert stored["status"] == "closed"


def test_cancel_unknown_session_returns_404():
    with TestClient(app) as client:
        res = client.post("/api/sessions/does-not-exist/cancel")
        assert res.status_code == 404


def test_a2a_cancel_requests_interrupt():
    session = sessions.create_session("A2A 取消测试")
    task = a2a.cancel_task({"id": session.id})
    assert task["status"]["state"] == "canceled"
    assert sessions.is_cancel_requested(session.id) is True
    refreshed = sessions.get_session(session.id)
    assert refreshed is not None and refreshed.status == "closed"


def test_new_turn_clears_stale_cancel_flag(monkeypatch):
    """中断后用户再次发消息：新一轮可正常执行（标记被清除）。"""
    fake_client = _FakeClient([_text_response("【根因分析结论】\n已恢复，置信度 0.9")])
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    session = sessions.create_session("中断后重启测试")
    sessions.request_cancel(session.id)
    assert sessions.is_cancel_requested(session.id) is True

    asyncio.run(start_agent_turn(session.id, "继续排查"))

    assert sessions.is_cancel_requested(session.id) is False
    refreshed = sessions.get_session(session.id)
    assert refreshed is not None and refreshed.status == "concluded"
