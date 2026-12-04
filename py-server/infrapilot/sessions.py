"""Session Store — 会话状态管理 + 时间线事件广播。

对应 `server/src/agent/sessionStore.ts`。
"""

from __future__ import annotations

import asyncio
from typing import Callable, Optional

from . import db
from .bus import bus
from .checkpoint import abandon_pending_tool_call
from .models import AgentSession, TimelineEvent
from .util import new_id, now_iso

_sessions: dict[str, AgentSession] = {}


_session_user_ids: dict[str, str] = {}

# 仍在执行中的会话状态（用于判断「停止」是否有实际作用）
RUNNING_STATUSES = frozenset(
    {"intake", "planning", "executing", "awaiting_approval", "reflecting", "remediating"}
)

# 终态：会话不会再自己往下跑，任何「待审批」都没有意义
# completed = 通用任务正常交付（写文档/方案/代码），与 concluded（出了根因）一样是「走完了」
TERMINAL_STATUSES = frozenset({"concluded", "completed", "closed"})


class SessionCancelled(Exception):
    """会话执行被中断（用户点击「停止」或 A2A `tasks/cancel`）。"""


# session_id -> 正在执行的 asyncio 任务集合；把中断信号即时送进 LLM 流式请求等 await 点。
# 用集合而非单值：同一会话可能有并发轮次（用户在任务执行中输入引导语）。
_active_turns: dict[str, set[asyncio.Task]] = {}
# session_id -> 本轮已请求中断（协作式检查用；用户主动发起新任务时清除）
_cancel_requested: set[str] = set()


# session_id -> 轮次互斥锁：并发跑两份 checkpoint 会把同一批工具调用执行两次，
# 并且互相覆盖状态/证据。后到的轮次（引导语、重复提交、审批恢复）排队，前一轮结束后再跑。
_turn_locks: dict[str, asyncio.Lock] = {}


def turn_lock(session_id: str) -> asyncio.Lock:
    lock = _turn_locks.get(session_id)
    if lock is None:
        lock = asyncio.Lock()
        _turn_locks[session_id] = lock
    return lock


def has_active_turn(session_id: str) -> bool:
    return bool(_active_turns.get(session_id))


def has_active_turn(session_id: str) -> bool:
    """历史上是否真有 asyncio 任务在跑。

    `status` 是业务状态，可能因为收尾逻辑漏写而停在 executing；判断「是否卡住」
    必须看这里 —— 没有活动任务 + 长时间无事件，才是真正的僵尸。
    """
    return any(not t.done() for t in _active_turns.get(session_id, ()))


def begin_turn(session_id: str) -> None:
    """登记当前 asyncio 任务为本会话的活动轮次。"""
    task = asyncio.current_task()
    if task is not None:
        _active_turns.setdefault(session_id, set()).add(task)


def end_turn(session_id: str) -> None:
    """轮次结束（含被中断）时注销任务，并清掉本轮的中断标记。

    清除是安全的：中断后的会话状态已是 `closed`，`resume_agent_turn` 与审批恢复
    都会被状态校验拦住；用户再次发消息时会重新开始一轮。
    """
    task = asyncio.current_task()
    tasks = _active_turns.get(session_id)
    if tasks is not None:
        if task is not None:
            tasks.discard(task)
        if not tasks:
            _active_turns.pop(session_id, None)
    _cancel_requested.discard(session_id)


def clear_cancel(session_id: str) -> None:
    """用户主动发起新任务：清除上一轮遗留的中断标记。"""
    _cancel_requested.discard(session_id)


def is_turn_active(session_id: str) -> bool:
    return any(not t.done() for t in _active_turns.get(session_id, ()))


def is_cancel_requested(session_id: str) -> bool:
    return session_id in _cancel_requested


def request_cancel(session_id: str) -> bool:
    """请求中断会话执行：置位协作标记，并立即取消进行中的 asyncio 任务。

    返回 True 表示当时确有正在运行的轮次被 `task.cancel()` 打断；
    False 表示没有活动轮次（例如停在等待审批，此时只需收尾状态）。
    即使没有活动轮次也会置位标记，覆盖「任务已创建但尚未登记」的极窄窗口。
    """
    _cancel_requested.add(session_id)
    tasks = [t for t in _active_turns.get(session_id, ()) if not t.done()]
    for task in tasks:
        task.cancel()
    return bool(tasks)


def check_cancelled(session_id: str) -> None:
    """在 Agent 循环的关键节点调用；命中中断标记则抛出 `SessionCancelled`。"""
    if session_id in _cancel_requested:
        raise SessionCancelled(f"session {session_id} canceled")


DEFAULT_SESSION_TITLE = "新的故障排查会话"
# 视为「尚未命名」的占位标题：收到首个用户问题时会被真实问题替换
_PLACEHOLDER_TITLES = {DEFAULT_SESSION_TITLE, "新的诊断会话", ""}

# 侧边栏/顶栏标题长度上限（超出截断加省略号）
_TITLE_LIMIT = 36


def derive_session_title(message: str, limit: int = _TITLE_LIMIT) -> str:
    """从用户首条消息推导会话标题（对齐 A2A 用消息命名会话的做法）。

    只取第一行、压缩空白，超长截断；空消息回落到占位标题。
    """
    text = " ".join((message or "").split()).strip()
    if not text:
        return DEFAULT_SESSION_TITLE
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def maybe_auto_title(session_id: str, message: str) -> Optional[AgentSession]:
    """会话仍是占位标题时，用首条用户消息命名（用户已手动改名则不覆盖）。"""
    session = get_session(session_id)
    if session is None:
        return None
    if (session.title or "").strip() not in _PLACEHOLDER_TITLES:
        return None
    return update_session_title(session_id, derive_session_title(message))


def create_session(
    title: str, user_id: Optional[str] = None, subject: Optional[str] = None
) -> AgentSession:
    now = now_iso()
    session = AgentSession(
        id=new_id(), title=title, status="intake", createdAt=now, updatedAt=now, subject=subject
    )
    _sessions[session.id] = session
    if user_id:
        _session_user_ids[session.id] = user_id
    _persist(session)
    emit_event(session.id, "session_created", {"title": title})
    return session


def get_session(session_id: str) -> Optional[AgentSession]:
    if session_id in _sessions:
        return _sessions[session_id]
    row = db.get_session_row(session_id)
    if not row:
        return None
    session = AgentSession.model_validate_json(row["state_json"])
    _sessions[session_id] = session
    return session


def _skill_list(row: dict, column: str) -> list[str]:
    """把 json_extract 出来的 JSON 文本还原成字符串列表。

    老会话的 state_json 里可能没有这两个键（字段是后加的），
    或者历史数据被手工改坏过——一律降级成空列表，不让列表接口 500。
    """
    import json as _json

    raw = row.pop(column, None)
    if not raw:
        return []
    try:
        value = _json.loads(raw)
    except (TypeError, ValueError):
        return []
    return [str(item) for item in value] if isinstance(value, list) else []


def list_session_summaries() -> list[dict]:
    rows = db.list_sessions()
    for row in rows:
        row["activeSkills"] = _skill_list(row, "active_skills")
        row["pinnedSkills"] = _skill_list(row, "pinned_skills")
    return rows


def update_session(session_id: str, mutator: Callable[[AgentSession], None]) -> AgentSession:
    session = get_session(session_id)
    if session is None:
        raise ValueError(f"session {session_id} not found")
    mutator(session)
    session.updatedAt = now_iso()
    _persist(session)
    return session


def terminate_session(session_id: str) -> Optional[AgentSession]:
    """把会话收敛到「已关闭」终态。

    终态会话不可能再恢复执行，因此未决工具调用必须一起作废：
    留在 `pendingToolCalls` 里，顶栏会把这个已经结束的会话一直算成「待审批」，
    点进去那张审批卡也没有任何实际作用。
    """
    session = get_session(session_id)
    if session is None:
        return None
    session.status = "closed"
    session.pendingToolCalls = []
    session.updatedAt = now_iso()
    _persist(session)
    # 快照里的挂起调用也作废（没有就什么都不做）
    abandon_pending_tool_call(session_id, "会话已中断，审批未通过，操作未执行")
    return session


def settle_rejected_approval(
    session_id: str, approval_id: str, rejected_by: str, message: Optional[str] = None
) -> Optional[AgentSession]:
    """审批被否决后的会话收尾。

    一票否决意味着变更不会执行、也再没有可恢复的轮次：
    - 摘掉这条未决调用（其余并行待审批不受影响）；
    - 把会话从「等待审批」拉回终态（已有根因结论的回到「已得出结论」，否则「已关闭」），
      否则它会永远挂在进行中、顶栏一直提示「待审批」；
    - 作废 checkpoint 里的挂起调用，避免下一轮开头又把它自动执行一遍。
    """
    session = get_session(session_id)
    if session is None:
        return None
    session.pendingToolCalls = [
        p for p in session.pendingToolCalls if getattr(p, "approvalId", None) != approval_id
    ]
    session.status = "concluded" if session.rootCause else "closed"
    session.updatedAt = now_iso()
    _persist(session)
    abandon_pending_tool_call(
        session_id, message or f"审批被 {rejected_by} 拒绝，操作未执行", approval_id
    )
    emit_event(
        session_id,
        "status",
        {
            "status": session.status,
            "message": message or f"审批被 {rejected_by} 拒绝，变更未执行",
            "approvalId": approval_id,
        },
    )
    return session


def repair_stale_pending_calls() -> int:
    """启动期修复：清掉终态会话上残留的未决工具调用。

    旧版本在「中断会话 / 拒绝审批」时只改状态、忘了清 `pendingToolCalls`，
    结果顶栏的「N 待审批」再也掉不下来（审批卡点了也没用，因为会话已经结束）。
    这里按「终态会话不该有待审批」这一条不变量扫一遍存量数据，返回修好的会话数。
    """
    fixed = 0
    for row in db.list_all_session_states():
        try:
            session = AgentSession.model_validate_json(row["state_json"])
        except ValueError:
            continue
        if session.status not in TERMINAL_STATUSES or not session.pendingToolCalls:
            continue
        session.pendingToolCalls = []
        db.update_session_state(session.id, session.status, session.model_dump_json())
        _sessions[session.id] = session
        fixed += 1
    return fixed


def delete_session(session_id: str) -> bool:
    removed = db.delete_session(session_id)
    if removed:
        _sessions.pop(session_id, None)
    return removed


def update_session_title(session_id: str, title: str) -> Optional[AgentSession]:
    session = get_session(session_id)
    if session is None:
        return None
    session.title = title or session.title
    session.updatedAt = now_iso()
    _persist(session)
    return session


def _persist(session: AgentSession) -> None:
    # 不变量：终态会话不带着未决审批落库。
    # 写状态的路径太多（中断、异常收尾、拒绝审批、停滞清扫…），逐处清理漏一个就会
    # 让顶栏的「待审批」永远掉不下来；在唯一的落库口兜底才靠得住。
    if session.status not in RUNNING_STATUSES:
        session.pendingToolCalls = []
    db.upsert_session(
        session.id,
        session.title,
        session.status,
        session.model_dump_json(),
        _session_user_ids.get(session.id),
        session.lastError,
    )


def emit_event(session_id: str, event_type: str, payload: object) -> TimelineEvent:
    event = TimelineEvent(id=new_id(), sessionId=session_id, type=event_type, timestamp=now_iso(), payload=payload)
    try:
        db.insert_timeline_event(
            {
                "id": event.id,
                "session_id": session_id,
                "type": event_type,
                "payload": _payload_json(payload),
                "timestamp": event.timestamp,
            }
        )
    except Exception as err:  # noqa: BLE001 - 事件持久化失败不应阻断实时推送
        print(f"[emit_event] failed to persist timeline event: {err}")
    bus.publish(event.model_dump())
    return event


def emit_event_live(session_id: str, event_type: str, payload: object) -> TimelineEvent:
    """只广播不落库：用于 assistant_delta 这类高频流式事件。"""
    event = TimelineEvent(id=new_id(), sessionId=session_id, type=event_type, timestamp=now_iso(), payload=payload)
    bus.publish(event.model_dump())
    return event


def _payload_json(payload: object) -> str:
    import json

    if hasattr(payload, "model_dump"):
        return json.dumps(payload.model_dump(), ensure_ascii=False)  # type: ignore[union-attr]
    return json.dumps(payload, ensure_ascii=False, default=str)
