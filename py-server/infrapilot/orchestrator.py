"""Agent Orchestrator —— 核心推理循环入口（对应 `server/src/agent/orchestrator.ts`）。"""

from __future__ import annotations

import asyncio

from .checkpoint import load_checkpoint, save_checkpoint
from .prompts import build_skill_context
from .runner import create_initial_checkpoint, run_agent_step
from .sessions import (
    RUNNING_STATUSES,
    SessionCancelled,
    begin_turn,
    check_cancelled,
    clear_cancel,
    emit_event,
    end_turn,
    get_session,
    terminate_session,
    turn_lock,
    update_session,
)
from .skill_packages import select_skills_for_turn, to_skill_doc
from .task_mode import resolve as resolve_task_mode

# 会话中途换任务模式时，system prompt（第一条消息）已经写死在历史里，换不掉；
# 因此补一条模式切换说明，明确本轮按哪套契约回答 —— 否则模型会继续输出诊断报告段落。
_MODE_SWITCH_NOTES = {
    "general": (
        "# 本轮任务模式：通用任务\n"
        "用户本轮的诉求是产出内容或成品（文档 / 报告 / 方案 / 代码 / 分析），不是排查线上故障。\n"
        "- 直接给结果，用 Markdown 组织；**不要**输出「【诊断计划】」「【假设列表】」「【反证检查】」「【根因分析结论】」这类诊断段落。\n"
        "- 需要素材时可以调用只读工具取证；变更类工具仍走人工审批，不得声称已经生效。\n"
        "- 若上一轮是诊断，就以会话里已有的证据与结论为素材，不要重新排查一遍。"
    ),
    "diagnosis": (
        "# 本轮任务模式：故障诊断\n"
        "用户本轮在处理线上问题，请回到诊断协议：先输出【诊断计划】，调用只读工具收集证据，"
        "形成并验证假设，最后输出【根因分析结论】（含置信度与证据要点）。"
    ),
}


def _finalize_cancel(session_id: str, message: str) -> None:
    """中断收尾：状态置为已关闭并补一条 `done`，让前端停止「思考中」并刷新会话。

    走 `terminate_session` 而不是只改 status：中断后这个会话不会再恢复，
    未决工具调用（以及 checkpoint 里的挂起调用）必须一起作废，
    否则顶栏会把它一直算成「待审批」。
    """
    terminate_session(session_id)
    emit_event(session_id, "status", {"status": "canceled", "message": message})
    emit_event(session_id, "done", {})


def _finalize_if_running(session_id: str, message: str = "本轮已结束") -> None:
    """轮次正常返回后兜底收敛：状态仍算「执行中」就置为 closed。

    等待审批是合法的暂停（阻塞在人），不能在这里被关掉。
    """
    session = get_session(session_id)
    if session is None or session.status not in RUNNING_STATUSES:
        return
    if session.status == "awaiting_approval":
        return
    update_session(session_id, lambda s: setattr(s, "status", "closed"))
    emit_event(session_id, "status", {"status": "closed", "message": message})


async def _run_turn(session_id: str, checkpoint) -> None:
    """统一的轮次执行包装：登记活动任务，任何中断/异常都保证状态收敛。"""
    begin_turn(session_id)
    try:
        # 覆盖「任务已创建但尚未登记为活动轮次」的时间窗：此时的中断请求也能生效
        check_cancelled(session_id)
        await run_agent_step(session_id, checkpoint)
        # 正常返回不代表状态收敛了（历史上就是这里漏写，留下了永久「执行中」的僵尸）
        _finalize_if_running(session_id)
    except SessionCancelled:
        _finalize_cancel(session_id, "任务已被用户中断")
    except asyncio.CancelledError:
        # task.cancel() 直接打在 LLM 流式/工具等待上；这里吞掉并收尾，避免会话卡在「执行中」
        _finalize_cancel(session_id, "任务已被用户中断")
    except Exception as err:  # noqa: BLE001 - 致命错误需收尾会话，避免永久卡在执行中
        terminate_session(session_id)
        emit_event(session_id, "error", {"message": str(err)})
        emit_event(session_id, "done", {})
        raise
    finally:
        end_turn(session_id)


async def start_agent_turn(session_id: str, user_message: str, attachment_context: str = "") -> None:
    session = get_session(session_id)
    if session is None:
        raise ValueError("session not found")

    # 串行化：锁必须在 load_checkpoint 之前拿 —— 否则两个轮次各持一份旧快照，
    # 后一轮会用过期 history 覆盖前一轮，且把同样的查询再跑一遍。
    lock = turn_lock(session_id)
    if lock.locked():
        emit_event(session_id, "turn_queued", {"message": "上一轮仍在执行，本条消息已排队，将在当前轮结束后处理"})
    async with lock:
        await _start_agent_turn_locked(session_id, user_message, attachment_context)


async def _start_agent_turn_locked(
    session_id: str, user_message: str, attachment_context: str = ""
) -> None:
    session = get_session(session_id)
    if session is None:
        raise ValueError("session not found")

    # 用户主动发起的新任务：清除上一轮遗留的中断标记
    clear_cancel(session_id)

    checkpoint = load_checkpoint(session_id)
    if checkpoint is not None:
        mode = resolve_task_mode(session, user_message)
        previous_mode = session.resolvedTaskMode
        selected = select_skills_for_turn(
            user_message,
            session.activeSkills or [],
            pinned=session.pinnedSkills or None,
            task_mode=mode,
        )
        skill_context = build_skill_context([to_skill_doc(p) for p in selected])
        if skill_context:
            checkpoint.history.append(
                {
                    "role": "system",
                    "content": f"# 本轮技能更新（本轮技能选择如下；未列出的技能本轮不强制生效）\n\n{skill_context}",
                }
            )
        # 模式变了就补一条切换说明：system prompt 换不掉，只能在历史里显式声明本轮契约
        if previous_mode and previous_mode != mode:
            checkpoint.history.append({"role": "system", "content": _MODE_SWITCH_NOTES[mode]})
            emit_event(session_id, "status", {"status": session.status, "taskMode": mode})

        def _apply_skills(s) -> None:
            s.activeSkills = [p.name for p in selected]
            s.resolvedTaskMode = mode

        update_session(session_id, _apply_skills)
        emit_event(
            session_id,
            "skills_activated",
            {
                "skills": [p.name for p in selected],
                "previous": session.activeSkills or [],
                "taskMode": mode,
            },
        )
        follow_up = user_message if not attachment_context else f"{user_message}\n\n{attachment_context}"
        checkpoint.history.append({"role": "user", "content": follow_up})
        checkpoint.iteration = 0
        checkpoint.status = "planning"
        save_checkpoint(checkpoint)

        def _planning(s) -> None:
            s.status = "planning"
            s.iteration = 0
            if not s.incidentSummary:
                s.incidentSummary = user_message

        update_session(session_id, _planning)
    else:
        checkpoint = await create_initial_checkpoint(session_id, user_message, attachment_context)

    await _run_turn(session_id, checkpoint)


async def resume_agent_turn(session_id: str, approval_id: str | None = None) -> None:
    session = get_session(session_id)
    if session is None:
        raise ValueError("session not found")
    async with turn_lock(session_id):
        checkpoint = load_checkpoint(session_id)
        if checkpoint is None:
            return
        await _run_turn(session_id, checkpoint)


async def run_agent_turn(session_id: str, user_message: str) -> None:
    """向后兼容别名。"""
    return await start_agent_turn(session_id, user_message)
