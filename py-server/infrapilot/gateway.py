"""Command Gateway —— 对应 `server/src/gateway/commandGateway.ts`。

唯一的工具执行入口：校验审批令牌 -> 校验 argsHash 防篡改 -> 执行 -> 写审计日志。
"""

from __future__ import annotations

import json
import time

from . import artifacts, db, policy, session_ctx, skills, tool_cache
from .redact import redact, redact_value
from .args_hash import compute_args_hash
from .models import PendingToolCall, ToolExecutionResult
from .util import new_id, now_iso


async def execute_tool_call(
    pending: PendingToolCall,
    session_id: str,
    caller_agent: str,
    approved_by: str | None = None,
) -> ToolExecutionResult:
    started_at = now_iso()
    start = time.time()

    if pending.risk.requiresApproval and not pending.approvalId:
        return _reject(pending, session_id, caller_agent, approved_by, started_at, start, "该操作需要审批但缺少审批令牌,已拒绝执行")

    if pending.risk.requiresApproval and pending.approvalId:
        approval = db.get_approval(pending.approvalId)
        if approval is None:
            return _reject(pending, session_id, caller_agent, approved_by, started_at, start, "审批记录不存在，已拒绝执行")
        # 执行前最后一道闸门：审批超时后即便 decision 仍是 pending 也不放行
        if (
            approval["decision"] == "pending"
            and approval.get("expires_at")
            and approval["expires_at"] <= started_at
        ):
            db.decide_approval(pending.approvalId, "expired", "system:timeout")
            return _reject(
                pending,
                session_id,
                caller_agent,
                approved_by,
                started_at,
                start,
                f"审批已超时（{approval['expires_at']} 到期），已自动拒绝执行",
            )
        if approval["decision"] != "approved":
            # 双人审批未凑齐票时 decision 仍是 pending，直接说清「还差几人」比回一句「状态为 pending」有用
            if pending.risk.requiresTwoPerson and approval["decision"] == "pending":
                required = int(approval.get("required_approvals") or 2)
                done = len(
                    {
                        vote["voter"]
                        for vote in db.get_approval_votes(pending.approvalId)
                        if vote["decision"] == "approved"
                    }
                )
                return _reject(
                    pending,
                    session_id,
                    caller_agent,
                    approved_by,
                    started_at,
                    start,
                    f"该操作需 {required} 人分别批准，当前仅 {done} 人批准，已拒绝执行",
                )
            return _reject(
                pending,
                session_id,
                caller_agent,
                approved_by,
                started_at,
                start,
                f"审批记录状态为 {approval['decision']}，已拒绝执行",
            )
        current_hash = compute_args_hash(pending.skill, pending.tool, pending.args)
        if approval["args_hash"] != current_hash:
            return _reject(
                pending,
                session_id,
                caller_agent,
                approved_by,
                started_at,
                start,
                "审批令牌与当前命令参数不匹配，可能存在篡改，已拒绝执行",
            )
        # 双人审批的二次校验：不信任 decision 字段，直接数票。
        # 审批表可能被历史数据/人工改库置成 approved，此处是执行前最后一道闸门。
        if pending.risk.requiresTwoPerson:
            required = int(approval.get("required_approvals") or 2)
            approvers = {
                vote["voter"]
                for vote in db.get_approval_votes(pending.approvalId)
                if vote["decision"] == "approved"
            }
            if len(approvers) < required:
                return _reject(
                    pending,
                    session_id,
                    caller_agent,
                    approved_by,
                    started_at,
                    start,
                    f"该操作需 {required} 人分别批准，当前仅 {len(approvers)} 人批准，已拒绝执行",
                )

    # 只读结果复用：同会话同参数在 TTL 内再来一次时不再打后端（Prometheus/K8s/ES）。
    # 仍写一条 audit（cache_hit=1），保证「查过什么、实查还是复用」都可追溯。
    # 变更类（含 low 风险的写文件）不走缓存：即便将来有人给低风险写工具开了缓存，也不会复用旧结果。
    if not pending.risk.requiresApproval and not policy.is_mutating(policy.find_tool(pending.skill, pending.tool)):
        reused = tool_cache.get(session_id, pending.skill, pending.tool, pending.args)
        if reused is not None:
            _write_audit(pending, session_id, caller_agent, approved_by, reused, started_at)
            return reused

    # 文件类工具要知道「自己是哪个会话的」才能落到对应工作区。
    # execute(tool, args) 的签名不带 session，用 ContextVar 传递；asyncio 任务间天然隔离。
    session_ctx.set_session_id(session_id)
    result = await skills.dispatch(pending.skill, pending.tool, pending.args)
    # 统一脱敏出口：skill 各自脱敏参差不齐，这里兜住全部下游（历史/审计/前端）
    result = _redact_result(result)
    if result.success and result.data is not None:
        # P3 Artifact：把工具产物（drawio 图 / 沙箱输出）登记到会话维度，失败不影响主链路
        artifacts.register_from_tool_result(session_id, pending.skill, pending.tool, result.data)
    if tool_cache.cacheable(pending.risk.level):
        tool_cache.put(session_id, pending.skill, pending.tool, pending.args, result)
    else:
        # 变更类执行后现场已变：同一会话里旧的指标/列表/日志都不该再被复用
        tool_cache.invalidate(session_id)
    _write_audit(pending, session_id, caller_agent, approved_by, result, started_at)
    return result


def _redact_result(result: ToolExecutionResult) -> ToolExecutionResult:
    """把工具返回里的凭据抹掉，再交给审计/历史/前端。"""
    if result.data is not None:
        result.data = redact_value(result.data)
    if result.stdout:
        result.stdout = redact(result.stdout)
    if result.stderr:
        result.stderr = redact(result.stderr)
    if result.error:
        result.error = redact(result.error)
    if result.redacted is None:
        result.redacted = True
    return result


def _reject(
    pending: PendingToolCall,
    session_id: str,
    caller_agent: str,
    approved_by: str | None,
    started_at: str,
    start: float,
    error: str,
) -> ToolExecutionResult:
    result = ToolExecutionResult(success=False, error=error, durationMs=int((time.time() - start) * 1000))
    _write_audit(pending, session_id, caller_agent, approved_by, result, started_at)
    return result


def _write_audit(
    pending: PendingToolCall,
    session_id: str,
    caller_agent: str,
    approved_by: str | None,
    result: ToolExecutionResult,
    started_at: str,
) -> None:
    db.insert_audit(
        {
            "id": new_id(),
            "sessionId": session_id,
            "callerAgent": caller_agent,
            "skill": pending.skill,
            "tool": pending.tool,
            "args": redact(json.dumps(pending.args, ensure_ascii=False)),
            "riskLevel": pending.risk.level,
            "approvalId": pending.approvalId,
            "approvedBy": approved_by,
            "success": result.success,
            "cacheHit": bool(result.cached),
            "resultSummary": json.dumps(result.model_dump(), ensure_ascii=False)[:2000],
            "startedAt": started_at,
            "finishedAt": now_iso(),
        }
    )
