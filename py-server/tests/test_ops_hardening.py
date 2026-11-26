"""P0 运维加固：索引、回放瘦身、审批 TTL、网关统一脱敏、LLM 重试。

这些用例覆盖的是「随使用量变坏」的路径，而不是某次具体请求的返回内容。
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from infrapilot import db, llm
from infrapilot.gateway import execute_tool_call
from infrapilot.models import PendingToolCall, RiskDecision, ToolExecutionResult
from infrapilot.redact import redact, redact_value
from infrapilot.util import new_id, now_iso


# ---------------------------------------------------------------- 索引 / 回放


def test_indexes_exist_after_init():
    names = {row["name"] for row in db.query_all("SELECT name FROM sqlite_master WHERE type = 'index'")}
    for expected in (
        "idx_timeline_session_ts",
        "idx_audit_session",
        "idx_llm_calls_session",
        "idx_approvals_pending",
    ):
        assert expected in names, f"缺少索引 {expected}"


def test_timeline_replay_skips_checkpoint_snapshots():
    session_id = new_id()
    db.insert_timeline_event(
        {
            "id": new_id(),
            "session_id": session_id,
            "type": "assistant_message",
            "payload": "{}",
            "timestamp": now_iso(),
        }
    )
    db.insert_timeline_event(
        {
            "id": new_id(),
            "session_id": session_id,
            "type": "checkpoint_saved",
            "payload": '{"checkpoint": {"history": []}}',
            "timestamp": now_iso(),
        }
    )
    types = [row["type"] for row in db.list_timeline_events(session_id)]
    assert types == ["assistant_message"]


def test_timeline_limit_returns_latest_in_order():
    session_id = new_id()
    for idx in range(5):
        db.insert_timeline_event(
            {
                "id": new_id(),
                "session_id": session_id,
                "type": f"evt-{idx}",
                "payload": "{}",
                "timestamp": now_iso(),
            }
        )
    rows = db.list_timeline_events(session_id, limit=2)
    assert [row["type"] for row in rows] == ["evt-3", "evt-4"]


# ---------------------------------------------------------------- 审批 TTL


def _insert_approval(ttl_minutes=None, required=1):
    approval_id = new_id()
    row = {
        "id": approval_id,
        "sessionId": new_id(),
        "skill": "linux",
        "tool": "restart_service",
        "args": "{}",
        "argsHash": "hash",
        "riskLevel": "high",
        "requiredApprovals": required,
    }
    if ttl_minutes is not None:
        row["ttlMinutes"] = ttl_minutes
    db.insert_approval(row)
    return approval_id


def test_approval_gets_default_expiry():
    approval_id = _insert_approval()
    approval = db.get_approval(approval_id)
    assert approval["expires_at"], "审批未写入有效期"
    # 默认 30 分钟：ISO 字符串与请求时间同格式，可直接比较
    assert approval["expires_at"] > approval["requested_at"]


def test_vote_on_expired_approval_is_refused():
    approval_id = _insert_approval(ttl_minutes=-5)
    outcome = db.cast_approval_vote(approval_id, "alice", True)
    assert outcome["decision"] == "expired"
    assert db.get_approval(approval_id)["decision"] == "expired"


def test_sweep_expires_overdue_approvals():
    approval_id = _insert_approval(ttl_minutes=-1)
    swept = db.expire_overdue_approvals()
    assert approval_id in [item["id"] for item in swept]
    approval = db.get_approval(approval_id)
    assert approval["decision"] == "expired"
    assert approval["decided_by"] == "system:timeout"


def test_gateway_refuses_expired_approval(monkeypatch):
    approval_id = _insert_approval(ttl_minutes=-5)

    async def _never_called(skill, tool, args):  # pragma: no cover - 不应被执行
        raise AssertionError("超时审批不应触达工具执行")

    monkeypatch.setattr("infrapilot.skills.dispatch", _never_called)

    pending = PendingToolCall(
        id=new_id(),
        skill="linux",
        tool="restart_service",
        args={"service_name": "nginx"},
        risk=RiskDecision(level="high", reason="重启服务", requiresApproval=True, requiresTwoPerson=False),
        approvalId=approval_id,
    )
    result = asyncio.run(execute_tool_call(pending, new_id(), "agent", "alice"))
    assert result.success is False
    assert "超时" in (result.error or "")


# ---------------------------------------------------------------- 统一脱敏


def test_redact_value_handles_nested_structures():
    raw = {
        "pods": [{"env": [{"value": "password=hunter2"}], "note": "Bearer abc.def.ghi"}],
        "token": "token 0123456789abcdef",
        "count": 3,
    }
    cleaned = redact_value(raw)
    assert "hunter2" not in str(cleaned)
    assert "abc.def.ghi" not in str(cleaned)
    assert cleaned["count"] == 3


def test_gateway_redacts_tool_output_and_marks_it(monkeypatch):
    secret = "Bearer super-secret-token-value"

    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(
            success=True,
            stdout=f"Authorization: {secret}",
            data={"nested": {"conn": "password=hunter2"}},
            durationMs=1,
        )

    monkeypatch.setattr("infrapilot.skills.dispatch", fake_dispatch)
    pending = PendingToolCall(
        id=new_id(),
        skill="linux",
        tool="get_cpu_usage",
        args={"host": "local"},
        risk=RiskDecision(level="readonly", reason="只读", requiresApproval=False, requiresTwoPerson=False),
    )
    result = asyncio.run(execute_tool_call(pending, new_id(), "agent"))
    assert result.redacted is True
    assert "super-secret-token-value" not in (result.stdout or "")
    assert "hunter2" not in str(result.data)
    assert redact("token abc") != "token abc"


# ---------------------------------------------------------------- LLM 重试


def _chunk(text):
    return SimpleNamespace(
        choices=[SimpleNamespace(delta=SimpleNamespace(content=text, tool_calls=None))], usage=None
    )


class _Stream:
    def __init__(self, pieces):
        self._pieces = pieces

    async def _gen(self):
        for piece in self._pieces:
            yield _chunk(piece)

    def __aiter__(self):
        return self._gen()


class _PartialFailStream:
    def __init__(self, first_piece):
        self._first = first_piece

    async def _gen(self):
        yield _chunk(self._first)
        raise _conn_error()

    def __aiter__(self):
        return self._gen()


def _conn_error():
    import httpx
    from openai import APIConnectionError

    return APIConnectionError(request=httpx.Request("POST", "http://llm.local/v1"))


class _FakeCompletions:
    def __init__(self, outcomes):
        self._outcomes = list(outcomes)
        self.calls = 0

    async def create(self, **kwargs):
        self.calls += 1
        outcome = self._outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


def _fake_client(completions):
    return SimpleNamespace(chat=SimpleNamespace(completions=completions))


def test_stream_chat_retries_connection_error(monkeypatch):
    completions = _FakeCompletions([_conn_error(), _Stream(["诊断", "完成"])])
    monkeypatch.setattr(llm, "get_client", lambda: _fake_client(completions))

    seen: list[str] = []
    collected = asyncio.run(
        llm.stream_chat(model="m", messages=[], tools=[], on_delta=seen.append)
    )
    assert completions.calls == 2
    assert collected.content == "诊断完成"
    assert seen == ["诊断", "完成"]


def test_stream_chat_does_not_retry_after_partial_output(monkeypatch):
    completions = _FakeCompletions([_PartialFailStream("已经说了一半")])
    monkeypatch.setattr(llm, "get_client", lambda: _fake_client(completions))

    seen: list[str] = []
    with pytest.raises(Exception):
        asyncio.run(llm.stream_chat(model="m", messages=[], tools=[], on_delta=seen.append))
    # 已经吐字就不重试：否则同一段话会在界面上出现两遍
    assert completions.calls == 1
    assert seen == ["已经说了一半"]
