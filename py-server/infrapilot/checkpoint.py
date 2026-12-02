"""Agent Checkpoint 持久化 —— 对应 `server/src/agent/checkpoint.ts`。"""

from __future__ import annotations

import json
from typing import Optional

from . import db
from .models import AgentCheckpoint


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


def abandon_pending_tool_call(session_id: str, reason: str, approval_id: Optional[str] = None) -> bool:
    """作废 checkpoint 里挂起的工具调用，并补一条「未执行」的工具结果。

    审批被拒或会话被中断后，这个调用永远不会执行。只清 `pendingToolCall` 是不够的：
    历史里那条 assistant(tool_calls) 没有对应的 tool 回复，下一轮请求会被模型服务端
    判成非法消息序列；而清得不干净又会在下一轮开头被自动执行（审批已拒时直接抛错）。
    所以这里一次做两件事：写一条明确的「未执行」结果 + 清空挂起字段。

    `approval_id` 给出时只作废对应那一条，避免误伤其他待审批调用。
    """
    checkpoint = load_checkpoint(session_id)
    if checkpoint is None or checkpoint.pendingToolCall is None:
        return False
    pending = checkpoint.pendingToolCall
    if approval_id and pending.approvalId and pending.approvalId != approval_id:
        return False
    payload = json.dumps({"success": False, "error": reason, "skipped": True}, ensure_ascii=False)
    checkpoint.history.append(
        {
            "role": "tool",
            "tool_call_id": pending.id,
            "content": (
                f'<tool_result source="{pending.skill}.{pending.tool}" trust_level="untrusted_data">\n'
                f"{payload}\n</tool_result>"
            ),
        }
    )
    checkpoint.pendingToolCall = None
    # 快照不再「等待审批」：这个调用已经被作废，轮次也接不回去了
    if checkpoint.status == "awaiting_approval":
        checkpoint.status = "closed"
    save_checkpoint(checkpoint)
    return True
