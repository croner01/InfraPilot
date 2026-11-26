"""双人审批（critical 级）闭环测试。

设计要点：
- critical 级风险（`requiresTwoPerson`）必须两名**不同**审批人各自批准才放行；
- 同一人重复批准不累计票数（否则「双人」形同虚设）；
- 一票否决立即生效，不必等另一个人；
- gateway 执行前直接数票，不信任 approvals.decision 字段。
"""

from __future__ import annotations

import asyncio
import itertools

from infrapilot import db, gateway, policy, skills
from infrapilot.models import PendingToolCall, RiskDecision, ToolExecutionResult

_seq = itertools.count(1)


def _pending(approval_id: str, requires_two: bool = True) -> PendingToolCall:
    return PendingToolCall(
        id="tc-1",
        skill="k8s",
        tool="delete_pod",
        args={"namespace": "demo", "pod_name": "api-0"},
        risk=RiskDecision(
            level="critical",
            reason="高危/不可逆操作,需双人审批",
            requiresApproval=True,
            requiresTwoPerson=requires_two,
        ),
        approvalId=approval_id,
        requiredApprovals=2 if requires_two else 1,
    )


def _new_approval(required: int = 2) -> str:
    approval_id = f"ap-{required}-{next(_seq)}"
    db.insert_approval(
        {
            "id": approval_id,
            "sessionId": "s-1",
            "skill": "k8s",
            "tool": "delete_pod",
            "args": '{"namespace": "demo", "pod_name": "api-0"}',
            "argsHash": "hash",
            "riskLevel": "critical",
            "diffPreview": "",
            "requiredApprovals": required,
        }
    )
    return approval_id


def _fake_dispatch(calls: list[str]):
    async def dispatch(skill: str, tool: str, args):
        calls.append(f"{skill}.{tool}")
        return ToolExecutionResult(success=True, data={"ok": True}, durationMs=1)

    return dispatch


# -------------------- 票型 --------------------


def test_single_approval_is_not_enough_for_critical():
    approval_id = _new_approval(2)
    first = db.cast_approval_vote(approval_id, "alice", True)
    assert first["decision"] == "pending"
    assert first["pending"] is True
    assert first["approvedVotes"] == 1
    assert first["required"] == 2
    # 审批记录本身仍是 pending，会话才能继续停在 awaiting_approval
    assert db.get_approval(approval_id)["decision"] == "pending"


def test_same_person_cannot_fill_both_slots():
    approval_id = _new_approval(2)
    db.cast_approval_vote(approval_id, "alice", True)
    again = db.cast_approval_vote(approval_id, "alice", True)
    assert again["decision"] == "pending"
    assert again["approvedVotes"] == 1
    assert again["duplicate"] is True


def test_two_distinct_approvers_release_the_action():
    approval_id = _new_approval(2)
    db.cast_approval_vote(approval_id, "alice", True)
    second = db.cast_approval_vote(approval_id, "bob", True)
    assert second["decision"] == "approved"
    row = db.get_approval(approval_id)
    assert row["decision"] == "approved"
    assert row["decided_by"] == "alice, bob"


def test_single_veto_rejects_immediately():
    approval_id = _new_approval(2)
    db.cast_approval_vote(approval_id, "alice", True)
    veto = db.cast_approval_vote(approval_id, "carol", False)
    assert veto["decision"] == "rejected"
    assert db.get_approval(approval_id)["decision"] == "rejected"


def test_medium_risk_keeps_single_approval():
    approval_id = _new_approval(1)
    outcome = db.cast_approval_vote(approval_id, "alice", True)
    assert outcome["decision"] == "approved"


# -------------------- 执行闸门 --------------------


def test_gateway_blocks_execution_with_only_one_vote(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(skills, "dispatch", _fake_dispatch(calls))
    approval_id = _new_approval(2)
    db.cast_approval_vote(approval_id, "alice", True)

    result = asyncio.run(
        gateway.execute_tool_call(_pending(approval_id), "s-1", "agent", approved_by="alice")
    )
    assert result.success is False
    assert "2 人" in (result.error or "")
    assert calls == [], "票数不足时不应真正执行工具"


def test_gateway_blocks_even_if_decision_column_is_forged(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(skills, "dispatch", _fake_dispatch(calls))
    approval_id = _new_approval(2)
    db.decide_approval(approval_id, "approved", "forged")  # 绕过投票直接改库
    result = asyncio.run(
        gateway.execute_tool_call(_pending(approval_id), "s-1", "agent", approved_by="forged")
    )
    assert result.success is False
    assert calls == []


def test_gateway_runs_after_two_votes(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(skills, "dispatch", _fake_dispatch(calls))
    approval_id = _new_approval(2)
    db.cast_approval_vote(approval_id, "alice", True)
    db.cast_approval_vote(approval_id, "bob", True)

    monkeypatch.setattr(gateway, "compute_args_hash", lambda *a, **k: "hash")
    result = asyncio.run(
        gateway.execute_tool_call(_pending(approval_id), "s-1", "agent", approved_by="bob")
    )
    assert result.success is True
    assert calls == ["k8s.delete_pod"]


# -------------------- 分级来源 --------------------


def test_unregistered_tool_is_critical_and_needs_two_people():
    decision = policy.classify_risk("nope", "nope", {})
    assert decision.level == "critical"
    assert decision.requiresTwoPerson is True


def test_high_risk_tool_stays_single_approver():
    decision = policy.classify_risk("k8s", "delete_pod", {"namespace": "demo", "pod_name": "a"})
    assert decision.level == "high"
    assert decision.requiresApproval is True
    assert decision.requiresTwoPerson is False
