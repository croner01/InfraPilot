"""Agent Checkpoint 持久化 —— 对应 `server/src/agent/checkpoint.ts`。"""

from __future__ import annotations

import json
from typing import Any, Optional

from . import db
from .models import AgentCheckpoint


# 同一批 tool_calls 里只要有一条要审批，循环就会在审批点 return，排在后面的调用
# 既没执行也没有 tool 回复。这些调用不会自己补上，恢复时补跑，补不了就明确回「未执行」。
INTERRUPTED_REASON = (
    "这条调用与一条需要人工审批的调用在同一批发起，审批打断了本轮，因此没有执行；"
    "如仍需要这项信息，请重新发起调用。"
)


def save_checkpoint(checkpoint: AgentCheckpoint) -> None:
    db.save_checkpoint_db(checkpoint.sessionId, checkpoint.model_dump_json())


def load_checkpoint(session_id: str) -> Optional[AgentCheckpoint]:
    row = db.load_checkpoint_db(session_id)
    if not row:
        return None
    try:
        return AgentCheckpoint.model_validate_json(row["checkpoint_json"])
    except ValueError:
        return None


def delete_checkpoint(session_id: str) -> None:
    db.delete_checkpoint_db(session_id)


def _split_fn_name(name: str) -> tuple[str, str]:
    index = name.find("__")
    if index < 0:
        return "agent", name or "unknown"
    return name[:index], name[index + 2 :]


def skipped_tool_message(tool_call: dict[str, Any], reason: str = INTERRUPTED_REASON) -> dict[str, Any]:
    """构造一条「这条调用没有执行」的 tool 结果消息。"""
    fn = tool_call.get("function") or {}
    skill, tool = _split_fn_name(fn.get("name") or "")
    payload = json.dumps({"success": False, "error": reason, "skipped": True}, ensure_ascii=False)
    return {
        "role": "tool",
        "tool_call_id": tool_call.get("id"),
        "content": f'<tool_result source="{skill}.{tool}" trust_level="untrusted_data">\n{payload}\n</tool_result>',
    }


def repair_tool_replies(checkpoint: AgentCheckpoint, reason: str = INTERRUPTED_REASON) -> int:
    """补齐历史里每个 `assistant(tool_calls)` 缺失的 tool 回复，返回补了几条。

    OpenAI 兼容接口对此零容忍：每个 `tool_call_id` 都必须有一条 tool 消息
    （vLLM 会直接 400 `insufficient tool messages following tool_calls message`）。
    缺口一旦落在历史中间（审批中断、用户取消、非 function 类型调用都会留下），
    之后**每一轮**请求都会被判非法，会话再也接不回去 —— 所以发请求前统一兜底。
    """
    history = checkpoint.history
    repaired = 0
    index = 0
    while index < len(history):
        message = history[index]
        calls = message.get("tool_calls") if message.get("role") == "assistant" else None
        if not calls:
            index += 1
            continue
        # 这一组 tool 回复止于第一条非 tool 消息；缺口只能补在组尾，否则会打断已有配对
        end = index + 1
        while end < len(history) and history[end].get("role") == "tool":
            end += 1
        answered = {history[i].get("tool_call_id") for i in range(index + 1, end)}
        for call in calls:
            call_id = call.get("id")
            if not call_id or call_id in answered:
                continue
            history.insert(end, skipped_tool_message(call, reason))
            answered.add(call_id)
            end += 1
            repaired += 1
        index = end
    return repaired


def abandon_pending_tool_call(session_id: str, reason: str, approval_id: Optional[str] = None) -> bool:
    """作废 checkpoint 里挂起的工具调用，并补一条「未执行」的工具结果。

    审批被拒或会话被中断后，这个调用永远不会执行。只清 `pendingToolCall` 是不够的：
    历史里那条 assistant(tool_calls) 没有对应的 tool 回复，下一轮请求会被模型服务端
    判成非法消息序列；而清得不干净又会在下一轮开头被自动执行（审批已拒时直接抛错）。
    所以这里一次做三件事：写一条明确的「未执行」结果 + 作废同批被跳过的调用 + 清空挂起字段。

    `approval_id` 给出时只作废对应那一条，避免误伤其他待审批调用。
    """
    checkpoint = load_checkpoint(session_id)
    if checkpoint is None or checkpoint.pendingToolCall is None:
        return False
    pending = checkpoint.pendingToolCall
    if approval_id and pending.approvalId and pending.approvalId != approval_id:
        return False
    checkpoint.history.append(
        skipped_tool_message({"id": pending.id, "function": {"name": f"{pending.skill}__{pending.tool}"}}, reason)
    )
    checkpoint.pendingToolCall = None
    # 同批里排在后面的调用同样作废：这里统一补「未执行」，别留无回复的 tool_call_id
    checkpoint.deferredToolCalls = []
    repair_tool_replies(checkpoint, reason)
    # 快照不再「等待审批」：这个调用已经被作废，轮次也接不回去了
    if checkpoint.status == "awaiting_approval":
        checkpoint.status = "closed"
    save_checkpoint(checkpoint)
    return True
