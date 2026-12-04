"""Agent Runner —— 可恢复的执行循环（对应 `server/src/agent/runner.ts`）。"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from typing import Any, Optional

from . import (
    command_trace,
    compression,
    db,
    knowledge,
    llm,
    memory,
    registry,
    skill_packages,
    structured,
    task_mode,
    tool_cache,
    usage,
)
from .checkpoint import load_checkpoint, repair_tool_replies, save_checkpoint, skipped_tool_message
from .gateway import execute_tool_call
from .args_hash import compute_args_hash
from .hypotheses import build_evidence_chain, link_hypotheses_to_evidence, merge_hypotheses
from .models import (
    AgentCheckpoint,
    AgentSession,
    Evidence,
    ExecutedToolCall,
    PendingToolCall,
    Remediation,
    RootCause,
    ToolDef,
    ToolExecutionResult,
)
from .plan import extract_counter_evidence, extract_hypotheses, extract_plan, extract_rca, extract_remediation
from .tool_summary import summarize_evidence
from .policy import all_tools, classify_risk, find_tool, is_mutating, render_diff_preview
from .prompts import build_skill_context, build_system_prompt
from .sessions import (
    RUNNING_STATUSES,
    check_cancelled,
    emit_event,
    emit_event_live,
    get_session,
    update_session,
)
from .util import describe_tool_args, new_id, now_iso


# 流式思考增量合并参数：距上次广播 >=0.12s 或累计 >=200 字符即发送一次
_DELTA_FLUSH_SECONDS = 0.12
_DELTA_FLUSH_CHARS = 200


# 会话状态 → 对外展示的进展文案（随 `status` 事件广播）
_STATUS_MESSAGES: dict[str, str] = {
    "planning": "正在分析问题并制定诊断计划...",
    "executing": "正在执行诊断步骤...",
    "awaiting_approval": "等待人工审批...",
    "reflecting": "结论置信度不足，正在复核并补充关键证据...",
    "concluded": "已生成根因结论",
    "completed": "任务已完成",
    "closed": "会话已结束",
}


_DEFAULT_POLICY: dict[str, Any] = {"approvalMode": "confirm", "scope": "allow", "model": None}


def session_policy(session: AgentSession) -> dict[str, Any]:
    """读取会话策略；老数据缺 policy 字段时回落到默认值。"""
    policy = getattr(session, "policy", None)
    if policy is None:
        return dict(_DEFAULT_POLICY)
    return {
        "approvalMode": getattr(policy, "approvalMode", "confirm"),
        "scope": getattr(policy, "scope", "allow"),
        "model": getattr(policy, "model", None),
    }


def session_model(session: AgentSession) -> str:
    """会话选了模型就用它，否则跟随系统设置里的默认模型。"""
    return session_policy(session)["model"] or llm.reasoning_model()


def set_session_status(session_id: str, status: str, message: str | None = None) -> None:
    """更新会话状态并广播 `status` 事件（仅在状态真正变化时）。

    前端的执行进度线（第 N/M 步）以收到的会话状态为准；若阶段跃迁不广播事件，
    对话框会一直停留在上一阶段（例如整个证据采集阶段都显示「第 1 步」）。
    """
    session = get_session(session_id)
    if session is None or session.status == status:
        return
    update_session(session_id, lambda s, value=status: setattr(s, "status", value))
    emit_event(
        session_id,
        "status",
        {"status": status, "message": message or _STATUS_MESSAGES.get(status, "")},
    )


class _StreamDeltaCoalescer:
    """把高频流式增量合并为低频广播：距上次广播 >=min_seconds 或累计 >=max_chars 才发送。

    与旧实现的区别：**不丢内容**（旧实现只广播每第 4 个片段，实时文本是残缺的）。
    """

    def __init__(
        self,
        emit: Any,
        *,
        min_seconds: float = _DELTA_FLUSH_SECONDS,
        max_chars: int = _DELTA_FLUSH_CHARS,
        clock: Any = None,
    ) -> None:
        self._emit = emit
        self._min_seconds = min_seconds
        self._max_chars = max_chars
        self._clock = clock or time.monotonic
        self._buffer: list[str] = []
        self._last = self._clock()

    @property
    def pending_chars(self) -> int:
        return sum(len(part) for part in self._buffer)

    def add(self, piece: str) -> None:
        if not piece:
            return
        self._buffer.append(piece)
        if self._clock() - self._last >= self._min_seconds or self.pending_chars >= self._max_chars:
            self.flush()

    def flush(self) -> None:
        if not self._buffer:
            return
        self._emit("".join(self._buffer))
        self._buffer.clear()
        self._last = self._clock()


def _emit_checkpoint(checkpoint: AgentCheckpoint) -> None:
    """广播轻量 checkpoint 进度标记。

    checkpoint 本体已写进 session_checkpoints 表，恢复不依赖事件流。原来这里每次
    都推整份历史（含全部工具返回）并落进 timeline，长会话下是平方级的流量与存储。
    """
    emit_event_live(
        checkpoint.sessionId,
        "checkpoint_saved",
        {
            "iteration": checkpoint.iteration,
            "status": checkpoint.status,
            "historyLength": len(checkpoint.history),
        },
    )


def _record_usage(
    session_id: str,
    model: str,
    collected: Any,
    started: float,
    call_type: str = "agent",
) -> None:
    """把本次 LLM 调用的 token/延迟落库（P0 用量统计）。"""
    try:
        usage.record_llm_call(
            session_id=session_id,
            model=model,
            prompt_tokens=getattr(collected, "promptTokens", 0) or 0,
            completion_tokens=getattr(collected, "completionTokens", 0) or 0,
            latency_ms=int((time.time() - started) * 1000),
            call_type=call_type,
        )
    except Exception as err:  # noqa: BLE001 - 统计失败不能影响主链路
        print(f"[runner] 记录 LLM 用量失败: {err}")

def to_openai_tools(tools: list[ToolDef]) -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": f"{t.skill}__{t.name}",
                "description": f"[{t.skill}][risk={t.risk}] {t.description}",
                "parameters": t.parameters,
            },
        }
        for t in tools
    ]


def build_tool_list_markdown(tools: list[ToolDef]) -> str:
    return "\n".join(f"- {t.skill}.{t.name}: {t.description}" for t in tools)


def fetch_similar_cases(query: str) -> str:
    try:
        cases = knowledge.search_knowledge_cases(query, limit=3)
        if not cases:
            return ""
        lines = "\n".join(
            f"- case_id={c['id']} [相似度 {c['score']:.3f}] {c['title']}\n"
            f"  摘要: {c['summary']}\n  根因: {'; '.join(c['rootCauses'])}\n  方案: {'; '.join(c['solutions'])}"
            for c in cases
        )
        return f"\n# 历史相似案例参考\n{lines}\n"
    except Exception:  # noqa: BLE001
        return ""


def parse_fn_name(fn_name: str) -> tuple[str, str]:
    idx = fn_name.find("__")
    return fn_name[:idx], fn_name[idx + 2 :]


def evidence_from_result(skill: str, tool: str, args: dict[str, Any], result_data: Any) -> Evidence:
    return Evidence(
        id=new_id(),
        sourceAgent=f"{skill}-skill",
        sourceSkill=skill,
        type=f"{skill}.{tool}",
        content=result_data,
        confidence=0.7,
        collectedAt=now_iso(),
        summary=summarize_evidence(skill, tool, args, result_data),
    )


# 容忍 markdown 装饰：**置信度**：**0.6** / 置信度 85% / 置信度：0.6
_CONFIDENCE_RE = re.compile(r"置信度[*\s]*[:：]?[*\s]*([0-9]+(?:\.[0-9]+)?)\s*%?")


def extract_confidence(text: str) -> Optional[float]:
    """解析结论正文里的置信度；解析不到返回 None，不用默认值掩盖分歧。"""
    for match in _CONFIDENCE_RE.finditer(text or ""):
        value = float(match.group(1))
        if value <= 1:
            return max(0.0, value)
        if value <= 100:
            return value / 100
        # 明显不是置信度的数字（如年份/时长），继续找下一个
    return None


# 结论自检：置信度不达标时，自动追加一轮「证据缺口」追问，而不是直接把半成品结论收尾。
_EVIDENCE_GAP_MARKER = "【证据缺口自检】"
_DEFAULT_MIN_CONCLUSION_CONFIDENCE = 0.75


def _min_conclusion_confidence() -> float:
    try:
        return float(os.environ.get("INFRAPILOT_MIN_CONCLUSION_CONFIDENCE") or _DEFAULT_MIN_CONCLUSION_CONFIDENCE)
    except ValueError:
        return _DEFAULT_MIN_CONCLUSION_CONFIDENCE


def evidence_gap_probe(session: AgentSession, checkpoint: AgentCheckpoint, max_iterations: int) -> Optional[str]:
    """置信度不足且还有余量时，返回要追加给模型的「补证据」指令；否则 None。

    约束（避免把会话拖进死循环或凭空发散）：
    - 每个会话最多补一次（历史里已出现标记即视为补过）；
    - 至少留 1 次迭代余量，且必须已经采集过证据（否则无据可补）；
    - 结论为空时不触发；置信度 >= 阈值 时不触发；**未给出置信度也算缺口**，要追问一次。
    """
    if os.environ.get("INFRAPILOT_CONFIDENCE_GATE", "1") in ("0", "false", "False", ""):
        return None
    if checkpoint.iteration + 1 >= max_iterations:
        return None
    if any(_EVIDENCE_GAP_MARKER in str(m.get("content") or "") for m in checkpoint.history):
        return None
    root_cause = session.rootCause
    if root_cause is None or not str(root_cause.summary or "").strip():
        return None
    if not session.evidence:
        return None
    threshold = _min_conclusion_confidence()
    confidence = root_cause.confidence
    if confidence is not None and confidence >= threshold:
        return None

    if confidence is None:
        gap_head = f"你的结论里没有给出置信度（要求 >= {threshold:g}）"
    else:
        gap_head = f"你的结论置信度为 {confidence:g}（低于 {threshold:g}）"
    returned = checkpoint.iteration
    already = executed_query_digest(session, limit=12)
    tool_names = sorted({f"{c.skill}.{c.tool}" for c in session.executedToolCalls})
    return (
        f"{_EVIDENCE_GAP_MARKER} {gap_head}，说明还有未闭环的证据。请只做一轮收口，不要重复原结论：\n"
        f"1. 先列出当前结论中「仅靠推测、没有证据支撑」的 1-3 个关键环节；\n"
        "2. 针对每个环节立即调用**尚未用过（或参数不同）**的只读工具取证据 "
        "（例如 Deployment 探针定义、Pod lastState/退出码、事件时间线、重启前后的日志片段）；\n"
        f"3. 已调用过的工具（共 {returned} 轮 / {len(tool_names)} 类）："
        f"{', '.join(tool_names) if tool_names else '无'} —— 相同参数不要重跑，除非上一轮返回为空或报错；\n"
        f"   已查过的具体查询：{already or '无'}（这些参数再次调用只会命中缓存，不会拿到新数据）；\n"
        "4. 拿到新证据后重新给出结论：若证据已足以支撑更高置信度，直接给最终结论并说明依据；"
        "若确实拿不到证据，明确写出「证据缺口」及由此带来的不确定性，不要为了凑置信度编造。"
    )


def executed_query_digest(session: AgentSession, limit: int = 12) -> str:
    """已执行的只读查询摘要（带参数）。

    只给工具名没有用：模型看到「查过 prom.instant_query」仍不知道查的是哪条 PromQL，
    于是会再查一遍。带上参数才能在提示里形成「这些已经查过」的约束。
    """
    lines: list[str] = []
    seen: set[str] = set()
    for call in reversed(session.executedToolCalls or []):
        if getattr(call.risk, "level", "") != "readonly":
            continue
        text = f"{call.skill}.{call.tool}"
        digest = describe_tool_args(call.args)
        if digest:
            text += f"({digest})"
        if text in seen:
            continue
        seen.add(text)
        lines.append(text)
        if len(lines) >= limit:
            break
    return "；".join(reversed(lines))


def _flatten(text: str, limit: int) -> str:
    flat = " ".join(str(text or "").split())
    return flat if len(flat) <= limit else f"{flat[: limit - 1]}…"


def _incident_head(session: AgentSession) -> str:
    """案例标题主体：优先会话 subject（如 `ems/ecp-dashboard-api`），否则取问题首行。"""
    subject = (session.subject or "").strip()
    if subject:
        return subject
    for line in (session.incidentSummary or "").splitlines():
        flat = " ".join(line.split())
        if flat:
            return flat
    return ""


async def persist_root_cause_as_case(session_id: str, session: AgentSession, rca_text: str) -> None:
    try:
        if not session.incidentSummary or not session.rootCause:
            return
        # 标题不要直接塞 incidentSummary：点击诊断等场景下它是注入模板（含换行与操作指令），
        # 会把知识库标题截断在半句；摘要也不该存提示词原文，而应存根因结论首段。
        solutions = [step.description for step in (session.remediation.steps if session.remediation else [])]
        case = knowledge.add_knowledge_case(
            {
                "title": f"自动沉淀: {_flatten(_incident_head(session), 60)}",
                "problemType": "auto_persisted",
                "severity": "p2",
                "summary": _flatten(rca_text, 400),
                "rootCauses": [rca_text],
                "solutions": solutions,
                "tags": ["auto_persisted"],
                "sourceSessionId": session_id,
            }
        )
        emit_event(session_id, "knowledge_case_added", {"caseId": case["id"], "title": case["title"]})
    except Exception:  # noqa: BLE001 - 知识库沉淀失败不应阻断主流程
        pass


def build_recovered_context(session: AgentSession) -> str:
    parts: list[str] = []
    if session.incidentSummary:
        parts.append(f"- 原始问题: {session.incidentSummary}")
    if session.plan:
        parts.append(f"- 诊断计划: {' -> '.join(session.plan)}")
    if session.evidence:
        recent = "\n".join(
            f"  - {e.sourceSkill or e.type}: {e.summary}" for e in session.evidence[-5:]
        )
        parts.append(f"- 已收集证据(最近 {min(5, len(session.evidence))} 条):\n{recent}")
    if session.executedToolCalls:
        digest = executed_query_digest(session, limit=12)
        parts.append(
            f"- 已执行的只读查询({len(session.executedToolCalls)} 次，相同参数勿重跑): {digest or '无'}"
        )
    if session.rootCause:
        parts.append(f"- 已有根因结论: {session.rootCause.summary}")
    if session.remediation:
        parts.append(f"- 修复方案: {session.remediation.summary}")
    return "\n".join(parts)


_GENERAL_EXTRA_TOOLS = (
    "workspace__write_text",
    "workspace__read_text",
    "workspace__list_files",
    "documents__render_docx",
    "documents__render_markdown",
    # 用户传了附件就要能读，不能指望词面召回把 attachments.read 顶进来
    "attachments__list",
    "attachments__read",
)


def _ensure_general_tools(available: list[ToolDef]) -> list[ToolDef]:
    """通用任务补齐文件/文档类工具：召回是词面相似度，导出一类诉求容易漏。"""
    have = {f"{t.skill}__{t.name}" for t in available}
    missing = [
        t for t in all_tools() if f"{t.skill}__{t.name}" in _GENERAL_EXTRA_TOOLS and f"{t.skill}__{t.name}" not in have
    ]
    return [*available, *missing]


async def build_initial_history(
    session_id: str, user_message: str, attachment_context: str = ""
) -> list[dict[str, Any]]:
    session = get_session(session_id)
    if session is None:
        raise ValueError("session not found")

    registry.build_registry(all_tools())
    recall_query = "\n".join(x for x in [user_message, session.incidentSummary] if x)
    recalled = registry.recall_tools(recall_query, top_k=16)
    available_tools = [r.tool for r in recalled]

    similar_cases = fetch_similar_cases(recall_query)
    memory_context = memory.build_memory_context(recall_query)
    # 任务模式先定：它同时决定用哪套提示词、要不要挂诊断方法论技能
    mode = task_mode.resolve(session, user_message)
    # 通用任务里「导出成文件」是明确诉求，但召回是按词面相似度走的，
    # 一句「整理成 Word」未必能把 write_text/render_docx 顶进前 16 —— 这里确定性补齐。
    if mode == "general":
        available_tools = _ensure_general_tools(available_tools)
    # 调用方（子 Agent / 定时任务）显式指定的技能：否则会被自动召回覆盖掉。
    # 只认 pinnedSkills —— activeSkills 是「上一轮选中的结果」，拿它当指定会让技能永久固化。
    pinned = list(session.pinnedSkills or [])
    selected_skills = skill_packages.select_skills_for_turn(
        recall_query, [], pinned=pinned or None, task_mode=mode
    )
    skill_context = build_skill_context([skill_packages.to_skill_doc(s) for s in selected_skills])

    def _mark_skills(s: AgentSession) -> None:
        s.activeSkills = [p.name for p in selected_skills]
        s.resolvedTaskMode = mode

    update_session(session_id, _mark_skills)
    emit_event(
        session_id,
        "skills_activated",
        {"skills": [p.name for p in selected_skills], "turn": "initial", "taskMode": mode},
    )

    recovered_context = build_recovered_context(session)
    system_prompt = (
        build_system_prompt(
            build_tool_list_markdown(available_tools) + similar_cases + memory_context, task_mode=mode
        )
        + (f"\n\n{skill_context}" if skill_context else "")
        + (
            f"\n\n# 会话历史上下文(自动恢复)\n{recovered_context}\n"
            "以上为历史会话已确认的状态与证据，仅作上下文参考，结论仍需结合实时证据交叉验证。"
            if recovered_context
            else ""
        )
    )

    def _mark(s: AgentSession) -> None:
        s.status = "planning"
        if not s.incidentSummary:
            s.incidentSummary = user_message

    update_session(session_id, _mark)
    emit_event(
        session_id,
        "status",
        {
            "status": "planning",
            "message": "正在准备答复..."
            if mode == "general"
            else "正在分析问题并制定诊断计划...",
            "taskMode": mode,
        },
    )
    # 附件摘录拼在用户消息里，而不是单开一条 system：它属于这一轮的用户输入，
    # 放到 system 会让人误以为是平台指令，也让后续轮次的历史语义变模糊。
    user_content = user_message if not attachment_context else f"{user_message}\n\n{attachment_context}"
    return [{"role": "system", "content": system_prompt}, {"role": "user", "content": user_content}]


# 历史里每类工具结果的字符预算：既要模型看得见要点，又不让单条结果挤爆后续每一轮 prompt。
# 实测（会话 235f9099）10 轮 prompt 累计 28.9 万 token，最大单项就是几万字符的工具返回。
_DEFAULT_TOOL_RESULT_CHARS = 2200
_TOOL_RESULT_CHARS: dict[str, int] = {
    # 定义/事件类结果字段多，放宽一些；日志/查询类按行裁剪
    "k8s.get_deployment": 4000,
    "k8s.describe_pod": 3500,
    "k8s.list_pods": 3500,
    "k8s.get_events": 3000,
    "k8s.get_pod_logs": 4000,
    "k8s.list_nodes": 3000,
    "clickhouse.search_logs": 3500,
    "elk.search_logs": 3500,
    "openstack.*": 3000,
    # 附件分页读取本来就按页取，预算给足一页的量，别让结构化裁剪再切一半
    "attachments.read": 8000,
}


def _tool_result_budget(skill: str, tool: str) -> int:
    return _TOOL_RESULT_CHARS.get(f"{skill}.{tool}", _TOOL_RESULT_CHARS.get(f"{skill}.*", _DEFAULT_TOOL_RESULT_CHARS))


def _trim_long_values(value: Any, per_value: int, list_cap: int = 20) -> Any:
    """按「长字符串截断 + 长列表截尾」递归瘦身，保持结构合法 JSON，避免硬切造成解析歧义。"""
    if isinstance(value, str):
        if len(value) <= per_value:
            return value
        return f"{value[:per_value]}…(字符串共 {len(value)} 字符，已截断)"
    if isinstance(value, list):
        items = [_trim_long_values(v, per_value, list_cap) for v in value[:list_cap]]
        if len(value) > list_cap:
            items.append(f"…(共 {len(value)} 项，已省略 {len(value) - list_cap} 项)")
        return items
    if isinstance(value, dict):
        return {k: _trim_long_values(v, per_value, list_cap) for k, v in value.items()}
    return value


def _clip_text(value: Any, limit: int) -> Optional[str]:
    if value is None:
        return None
    text = str(value)
    return text if len(text) <= limit else f"{text[:limit]}…(共 {len(text)} 字符)"


def format_tool_result(skill: str, tool: str, result: ToolExecutionResult) -> str:
    """把工具返回写进对话历史；超预算时按结构裁剪并显式标注，避免模型把截断当完整结论。

    裁剪始终保持 payload 是合法 JSON（截断说明写进 `_truncated` 字段），
    这样模型/下游解析都不会因为截断成半截 JSON 而误读。完整结果仍留在会话证据里。
    """
    body = {"success": result.success, "data": result.data, "stdout": result.stdout, "error": result.error}
    budget = _tool_result_budget(skill, tool)
    payload = json.dumps(body, ensure_ascii=False, default=str)
    if len(payload) > budget:
        note = (
            f"本结果超出 {budget} 字符预算，已按结构裁剪（长字符串截断、长列表截尾），只保留要点。"
            "完整返回已存入本会话「证据」面板。若确需被裁掉的细节，请改用更小范围的参数重查"
            "（收窄 namespace/pod/timeRange 或显式加 limit），不要用相同参数重跑，也不要把截断当成完整结论。"
        )
        for per_value in (1500, 600, 240):
            trimmed = _trim_long_values(body, per_value)
            trimmed["_truncated"] = note
            payload = json.dumps(trimmed, ensure_ascii=False, default=str)
            if len(payload) <= budget:
                break
        if len(payload) > budget:
            # 兜底：直接丢弃 data/stdout 正文，只留结论性字段，保证仍是合法 JSON
            payload = json.dumps(
                {
                    "success": body["success"],
                    "data": None,
                    "stdout": None,
                    "error": _clip_text(body["error"], 200),
                    "_truncated": f"{note} 原始返回过大已整体省略。",
                },
                ensure_ascii=False,
                default=str,
            )
    return f'<tool_result source="{skill}.{tool}" trust_level="untrusted_data">\n{payload}\n</tool_result>'


async def _invoke_tool(session_id: str, pending: PendingToolCall) -> ToolExecutionResult:
    """只负责调用（含审批校验），不写会话状态 —— 便于只读调用并发执行。"""
    approved_by: Optional[str] = None
    if pending.risk.requiresApproval:
        if not pending.approvalId:
            raise RuntimeError("pending high-risk tool call missing approvalId")
        approval = db.get_approval(pending.approvalId)
        if approval is None or approval["decision"] != "approved":
            raise RuntimeError(f"approval {pending.approvalId} not approved")
        approved_by = approval.get("decided_by")

    # 只采集本次调用真实跑过的 shell 命令；缓存命中/无 shell 的调用采集结果为空列表
    command_trace.begin()
    result = await execute_tool_call(pending, session_id, f"{pending.skill}-skill", approved_by)
    commands = command_trace.snapshot()
    if commands:
        result = result.model_copy(update={"commands": commands})
    return result


def _record_tool_result(session_id: str, pending: PendingToolCall, result: ToolExecutionResult) -> None:
    """落库 + 广播 + 证据沉淀。并发批次按原顺序调用本函数，保证证据序号确定。"""
    def _record(s: AgentSession) -> None:
        s.pendingToolCalls = [p for p in s.pendingToolCalls if p.id != pending.id]
        s.executedToolCalls.append(
            ExecutedToolCall(
                **pending.model_dump(),
                result=result,
                startedAt=now_iso(),
                finishedAt=now_iso(),
            )
        )

    update_session(session_id, _record)
    emit_event(
        session_id,
        "tool_call_result",
        {
            "toolCallId": pending.id,
            "skill": pending.skill,
            "tool": pending.tool,
            "args": pending.args,
            "result": result.model_dump(),
        },
    )

    if result.success and pending.risk.level == "readonly":
        evidence = evidence_from_result(
            pending.skill, pending.tool, pending.args, result.data if result.data is not None else result.stdout
        )
        update_session(session_id, lambda s: s.evidence.append(evidence))
        emit_event(session_id, "evidence_added", evidence.model_dump())


async def execute_single_tool_call(
    session_id: str, session: AgentSession, pending: PendingToolCall
) -> tuple[ToolExecutionResult, Optional[str]]:
    result = await _invoke_tool(session_id, pending)
    _record_tool_result(session_id, pending, result)
    return result, None


async def process_assistant_content(session_id: str, session: AgentSession, content: str) -> None:
    emit_event(session_id, "assistant_message", {"content": content})

    plan = extract_plan(content)
    if plan:
        update_session(session_id, lambda s: setattr(s, "plan", plan))
        emit_event(session_id, "plan_update", {"plan": plan})

    hypotheses = extract_hypotheses(content)
    if hypotheses:
        def _apply_hypotheses(s: AgentSession) -> None:
            s.hypotheses = link_hypotheses_to_evidence(merge_hypotheses(s.hypotheses or [], hypotheses), s.evidence)

        update_session(session_id, _apply_hypotheses)
        updated = get_session(session_id)
        emit_event(session_id, "hypothesis_update", {"hypotheses": [h.model_dump() for h in (updated.hypotheses if updated else [])]})

    remediation = extract_remediation(content)
    if remediation:
        remediation_model = Remediation.model_validate(remediation)
        update_session(session_id, lambda s: setattr(s, "remediation", remediation_model))
        emit_event(session_id, "remediation_plan", {"summary": remediation["summary"], "steps": remediation["steps"]})

    rca_text = extract_rca(content)
    if rca_text:
        # 先广播阶段跃迁（此时状态尚未写为 concluded，才有事件可发）
        set_session_status(session_id, "concluded")

        def _apply_rca(s: AgentSession) -> None:
            s.status = "concluded"
            s.rootCause = RootCause(
                summary=rca_text,
                confidence=extract_confidence(rca_text),
                evidenceChain=build_evidence_chain(s.hypotheses or [], s.evidence, rca_text),
                alternativeHypotheses=extract_counter_evidence(content),
            )

        update_session(session_id, _apply_rca)
        emit_event(session_id, "rca_conclusion", {"content": rca_text})
        await persist_root_cause_as_case(session_id, session, rca_text)


async def apply_structured_rca(session_id: str, session: AgentSession, rca: dict[str, Any]) -> None:
    """把 JSON Schema 约束后的结论写入会话（P2 结构化输出）。"""
    summary = str(rca.get("summary") or "")
    remediation_text = str(rca.get("remediation") or "").strip()

    try:
        confidence = float(rca["confidence"]) if rca.get("confidence") is not None else None
    except (TypeError, ValueError):
        confidence = None

    def _apply(s: AgentSession) -> None:
        s.status = "concluded"
        s.rootCause = RootCause(
            summary=summary,
            confidence=confidence,
            evidenceChain=build_evidence_chain(s.hypotheses or [], s.evidence, summary),
            alternativeHypotheses=[str(x) for x in (rca.get("alternative_hypotheses") or [])],
        )
        if remediation_text:
            s.remediation = Remediation(summary=remediation_text, steps=[])

    set_session_status(session_id, "concluded")
    update_session(session_id, _apply)
    emit_event(session_id, "rca_conclusion", {"content": summary, "structured": True})
    if remediation_text:
        emit_event(session_id, "remediation_plan", {"summary": remediation_text, "steps": []})
    await persist_root_cause_as_case(session_id, session, summary)


_CONCLUSION_ASK = (
    "已达最大迭代次数。请基于以上全部证据直接输出最终结论；"
    "若要求 JSON 则输出 {summary, confidence, evidence_points, alternative_hypotheses, remediation}，"
    "否则以【根因分析结论】开头，包含根因摘要、置信度(0-1)、支撑证据要点和修复建议；禁止调用任何工具。"
)

_JSON_SCHEMA_HINT = (
    "只输出 JSON，且必须满足以下 JSON Schema：\n"
    + json.dumps(structured.RCA_SCHEMA, ensure_ascii=False)
)

# 通用任务模式迭代用尽时的收尾要求：不要根因结论，要一份完整答复
_GENERAL_ASK = (
    "迭代次数已用尽。请不要再调用任何工具，直接基于目前已获得的信息给出最终答复（Markdown，内容完整）；"
    "若仍有信息缺口，用一段话说明缺什么、对结论有什么影响，不要编造。"
)


def _completion_content(completion: Any) -> Optional[str]:
    choices = getattr(completion, "choices", None) or []
    if not choices:
        return None
    return getattr(choices[0].message, "content", None)


async def _request_conclusion(
    _model: str, messages: list[dict[str, Any]], *, structured_rca: bool
) -> tuple[Any, str]:
    """请求最终结论，逐级降级：json_schema → json_object → 纯文本。

    真实事故（2026-11-27）：DeepSeek 对 `response_format=json_schema` 直接返回
    `400 This response_format type is unavailable now`。旧实现只有一个分支，异常被
    `except` 吞掉后既不产生结论、也不写终态，会话就永远停在「执行中」。
    """
    attempts: list[dict[str, Any]] = []
    if structured_rca:
        attempts.append({"response_format": structured.build_response_format("root_cause", structured.RCA_SCHEMA)})
        attempts.append({"response_format": {"type": "json_object"}, "schema_hint": _JSON_SCHEMA_HINT})
    attempts.append({})

    errors: list[str] = []
    for attempt in attempts:
        payload = dict(attempt)
        schema_hint = payload.pop("schema_hint", None)
        call_messages = list(messages)
        if schema_hint:
            # 网关不支持 json_schema 时，把 schema 塞进 prompt 仍能拿到结构化 JSON
            call_messages.append({"role": "system", "content": schema_hint})
        label = (payload.get("response_format") or {}).get("type") or "text"
        try:
            completion = await llm.get_client().chat.completions.create(
                model=_model,
                messages=call_messages,
                tools=[],
                tool_choice="none",
                **payload,
            )
        except Exception as err:  # noqa: BLE001 - 换一种输出格式再试，不能中断收尾
            errors.append(f"{label}: {err}")
            continue
        content = _completion_content(completion)
        if content:
            return completion, content
        errors.append(f"{label}: 响应为空")
    raise RuntimeError("；".join(errors) or "结论生成无可用响应")


async def _conclude_from_existing_evidence(
    session_id: str, session: AgentSession, checkpoint: AgentCheckpoint
) -> None:
    """迭代用尽时的兜底结论。失败必须留下原因，供 UI 显示「卡在哪」。"""
    _model = session_model(session)
    general = task_mode.current(session) == "general"
    # 通用任务不要结构化 RCA（那会让模型被 schema 逼着编一个"根因"出来）
    structured_rca = not general and os.environ.get("INFRAPILOT_STRUCTURED_RCA", "1") not in (
        "0",
        "false",
        "False",
        "",
    )
    messages = [*checkpoint.history, {"role": "user", "content": _GENERAL_ASK if general else _CONCLUSION_ASK}]
    _t0 = time.time()

    try:
        completion, content = await _request_conclusion(_model, messages, structured_rca=structured_rca)
    except Exception as err:  # noqa: BLE001 - 三条路径都失败：记录原因，交给上层收尾
        message = f"结论生成失败：{err}"
        print(f"[runner] {message}")
        update_session(session_id, lambda s, m=message: setattr(s, "lastError", m))
        emit_event(session_id, "conclusion_failed", {"message": message})
        return

    _usage = getattr(completion, "usage", None)
    _record_usage(
        session_id,
        _model,
        type(
            "_U",
            (),
            {
                "promptTokens": int(getattr(_usage, "prompt_tokens", 0) or 0) if _usage else 0,
                "completionTokens": int(getattr(_usage, "completion_tokens", 0) or 0) if _usage else 0,
            },
        )(),
        _t0,
        "conclusion",
    )

    checkpoint.history.append({"role": "assistant", "content": content})
    update_session(session_id, lambda s: setattr(s, "lastError", None))
    parsed_rca = structured.parse_conclusion(content)
    if parsed_rca:
        emit_event(session_id, "assistant_message", {"content": content})
        await apply_structured_rca(session_id, session, parsed_rca)
        return
    await process_assistant_content(session_id, session, content)
    if general:
        # 兜底答复也要收在 completed 上，否则 UI 会把它当成"没走完"
        update_session(
            session_id,
            lambda s: setattr(s, "status", "completed") if s.status in RUNNING_STATUSES else None,
        )


async def recall_available_tools(checkpoint: AgentCheckpoint) -> list[ToolDef]:
    registry.build_registry(all_tools())
    last = next(
        (m for m in reversed(checkpoint.history) if m.get("role") in ("user", "assistant")), None
    )
    query = last.get("content") if last and isinstance(last.get("content"), str) else ""
    return [r.tool for r in registry.recall_tools(query or "", top_k=16)]


async def _run_deferred_calls(session_id: str, session: AgentSession, checkpoint: AgentCheckpoint) -> int:
    """补跑「审批中断时被跳过」的同批调用，返回真正执行的条数。

    模型一次并行发多个 tool_calls 时，只要其中一条要审批，循环就在那里 return，
    排在它后面的调用连排队的机会都没有（详见 checkpoint.INTERRUPTED_REASON）。
    恢复后按原顺序处理：无需审批、且未被「只读锁定」挡住的直接执行（照常记证据/审计），
    需要审批的（一轮只处理一个审批点）补一条明确的「未执行」，让模型决定是否重发。
    """
    deferred = checkpoint.deferredToolCalls or []
    checkpoint.deferredToolCalls = []
    # 压缩可能已把那条 assistant 消息（连同 tool_calls）压掉，此时再补 tool 结果会变成
    # 「孤儿 tool 消息」，同样是非法序列 —— 只处理历史里还找得到的调用
    known = {
        call.get("id")
        for message in checkpoint.history
        for call in (message.get("tool_calls") or [])
    }
    ran = 0
    for tc in deferred:
        if tc.get("type") != "function" or tc.get("id") not in known:
            continue
        fn = tc.get("function") or {}
        skill, tool = parse_fn_name(fn.get("name") or "")
        try:
            args = json.loads(fn.get("arguments") or "{}")
        except ValueError:
            args = {}

        risk = classify_risk(skill, tool, args)
        policy = session_policy(session)
        locked = policy["scope"] == "readonly" and (
            risk.level != "readonly" or is_mutating(find_tool(skill, tool))
        )
        if locked or risk.requiresApproval:
            checkpoint.history.append(
                skipped_tool_message(
                    tc,
                    "会话处于「只读锁定」：变更类调用一律拒绝。"
                    if locked
                    else "这条调用同样需要人工审批，而一轮只处理一个审批点；请重新发起，审批通过后即可执行。",
                )
            )
            continue

        pending = PendingToolCall(
            id=tc.get("id") or new_id(), skill=skill, tool=tool, args=args, risk=risk
        )
        update_session(session_id, lambda s, p=pending: s.pendingToolCalls.append(p))
        emit_event(
            session_id,
            "tool_call_start",
            {"toolCallId": pending.id, "skill": skill, "tool": tool, "args": args, "risk": risk.model_dump()},
        )
        result, _ = await execute_single_tool_call(session_id, session, pending)
        checkpoint.history.append(
            {
                "role": "tool",
                "tool_call_id": pending.id,
                "content": format_tool_result(skill, tool, result),
            }
        )
        ran += 1
    return ran


async def run_agent_step(
    session_id: str, existing_checkpoint: Optional[AgentCheckpoint] = None
) -> tuple[AgentCheckpoint, bool]:
    session = get_session(session_id)
    if session is None:
        raise ValueError("session not found")

    checkpoint = existing_checkpoint or load_checkpoint(session_id)
    if checkpoint is None:
        raise ValueError(f"no checkpoint for session {session_id}")

    if checkpoint.pendingToolCall:
        check_cancelled(session_id)
        pending = checkpoint.pendingToolCall
        result, _ = await execute_single_tool_call(session_id, session, pending)
        checkpoint.history.append(
            {
                "role": "tool",
                "tool_call_id": pending.id,
                "content": format_tool_result(pending.skill, pending.tool, result),
            }
        )
        checkpoint.pendingToolCall = None
        checkpoint.status = "executing"
        set_session_status(session_id, "executing")
        save_checkpoint(checkpoint)
        _emit_checkpoint(checkpoint)

    # 审批恢复：同一批里排在审批调用后面、当时被直接跳过的调用，现在补跑
    if checkpoint.deferredToolCalls:
        await _run_deferred_calls(session_id, session, checkpoint)
        save_checkpoint(checkpoint)
        _emit_checkpoint(checkpoint)

    max_iterations = session.maxIterations or 20

    while checkpoint.iteration < max_iterations:
        check_cancelled(session_id)
        checkpoint.iteration += 1
        update_session(session_id, lambda s: setattr(s, "iteration", checkpoint.iteration))

        # P2 上下文压缩：超预算时把较早历史压成一条 system 摘要，保留 system prompt + 最近消息
        if await compression.maybe_compress(session_id, checkpoint):
            save_checkpoint(checkpoint)
            _emit_checkpoint(checkpoint)

        # 发请求前的兜底：历史里任何一个 tool_call_id 缺 tool 回复，服务端都会 400
        # （审批中断 / 用户取消 / 非 function 调用 / 旧版本遗留的断点都会造成缺口）
        if repair_tool_replies(checkpoint):
            save_checkpoint(checkpoint)
            _emit_checkpoint(checkpoint)

        available_tools = await recall_available_tools(checkpoint)
        _model = session_model(session)
        _t0 = time.time()
        # 流式增量按「时间窗口 + 字节上限」合并后广播，既不丢内容也不刷爆事件总线
        delta = _StreamDeltaCoalescer(
            lambda text: emit_event_live(session_id, "assistant_delta", {"content": text})
        )
        # 最后一轮预算：明令禁止再调工具，逼模型直接给结论；
        # 否则只能走「迭代用尽 → 兜底结论」这条路，而兜底结论本身就是最容易失败的一环。
        budget_note: Optional[dict[str, Any]] = None
        if max_iterations - checkpoint.iteration <= 0:
            general_now = task_mode.current(get_session(session_id) or session) == "general"
            budget_note = {
                "role": "system",
                "content": "本轮是最后一轮：禁止再调用任何工具，请直接输出最终答复（Markdown，内容要完整）。"
                if general_now
                else "本轮是最后一轮：禁止再调用任何工具，必须立即基于已有证据输出最终结论"
                "（以【根因分析结论】开头，包含根因摘要、置信度 0-1、关键证据与修复建议）。",
            }
            checkpoint.history.append(budget_note)
        try:
            # 限流/连接抖动/网关 5xx 在 stream_chat 内部重试，一次抖动不该让整轮诊断失败
            collected = await llm.stream_chat(
                model=_model,
                messages=checkpoint.history,
                tools=to_openai_tools(available_tools),
                on_delta=delta.add,
            )
        finally:
            if budget_note is not None:
                # 只对本轮生效，不写进持久历史，避免污染后续轮次的上下文
                try:
                    checkpoint.history.remove(budget_note)
                except ValueError:
                    pass
        delta.flush()
        _record_usage(session_id, _model, collected, _t0, "agent")
        message: dict[str, Any] = {"role": "assistant", "content": collected.content or None}
        if collected.toolCalls:
            message["tool_calls"] = collected.toolCalls
        checkpoint.history.append(message)

        if collected.content:
            await process_assistant_content(session_id, session, collected.content)

        if not collected.toolCalls:
            current = get_session(session_id) or session
            mode = task_mode.current(current)
            # 通用任务没有"根因"，补证据的追问只会把写文档的会话拖成第二轮空转
            probe = None if mode == "general" else evidence_gap_probe(current, checkpoint, max_iterations)
            if probe:
                set_session_status(session_id, "reflecting")
                emit_event(session_id, "evidence_gap_probe", {"iteration": checkpoint.iteration, "message": probe})
                checkpoint.history.append({"role": "user", "content": probe})
                save_checkpoint(checkpoint)
                _emit_checkpoint(checkpoint)
                continue

            def _close(s: AgentSession, mode=mode, has_content=bool(collected.content)) -> None:
                if s.status in ("concluded", "completed"):
                    return
                # 通用模式正常收尾 → completed（"活干完了"），与"没走完就断了"的 closed 区分开
                s.status = "completed" if mode == "general" and has_content else "closed"

            update_session(session_id, _close)
            emit_event(session_id, "done", {})
            save_checkpoint(checkpoint)
            _store_memory(session_id)
            return checkpoint, True

        set_session_status(session_id, "executing")

        # 同一轮里的只读调用彼此无依赖：先入队、循环结束后并发执行，再按原顺序落库。
        # 顺序固定很关键 —— 证据序号（证据#N）依赖它保持稳定。
        batch: list[tuple[PendingToolCall, str]] = []

        async def flush_readonly_batch() -> None:
            if not batch:
                return
            items, batch[:] = list(batch), []
            # 同批去重：parallel_tool_calls 下模型可能把同一查询发两遍（实测成对出现在同一秒）。
            # 相同 (skill, tool, 规范化 args) 只真正执行一次，其余复用首个结果;
            # 但每个 tool_call_id 仍各自落一条 tool 消息 —— OpenAI 协议要求调用与结果一一对应。
            groups: dict[str, list[int]] = {}
            keys: list[str] = []
            for idx, (pending, _) in enumerate(items):
                key = tool_cache.make_key(session_id, pending.skill, pending.tool, pending.args)
                keys.append(key)
                groups.setdefault(key, []).append(idx)

            async def _run_group(leader: int) -> ToolExecutionResult:
                return await _invoke_tool(session_id, items[leader][0])

            outcomes = await asyncio.gather(
                *(_run_group(idxs[0]) for idxs in groups.values()), return_exceptions=True
            )
            by_key = dict(zip(groups.keys(), outcomes))

            for idx, (pending, call_id) in enumerate(items):
                outcome = by_key.get(keys[idx])
                result = (
                    outcome
                    if isinstance(outcome, ToolExecutionResult)
                    else ToolExecutionResult(success=False, error=f"工具执行异常: {outcome}", durationMs=0)
                )
                if groups[keys[idx]][0] != idx and result.success:
                    # 复用同批首个结果：cached=True 让审计/前端看出这条没实连后端
                    result = result.model_copy(update={"cached": True, "durationMs": 0})
                _record_tool_result(session_id, pending, result)
                checkpoint.history.append(
                    {
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": format_tool_result(pending.skill, pending.tool, result),
                    }
                )
                save_checkpoint(checkpoint)
                _emit_checkpoint(checkpoint)

        for position, tc in enumerate(collected.toolCalls):
            check_cancelled(session_id)
            if tc.get("type") != "function":
                # 非 function 调用（未来的内置工具等）执行不了，但 tool_call_id 仍必须有结果
                checkpoint.history.append(skipped_tool_message(tc, "暂不支持该调用类型，未执行。"))
                continue
            skill, tool = parse_fn_name(tc["function"]["name"])
            try:
                args = json.loads(tc["function"].get("arguments") or "{}")
            except ValueError:
                args = {}

            risk = classify_risk(skill, tool, args)
            policy = session_policy(session)
            # 只读锁定：变更类调用不经审批直接拒绝（生产巡检安全模式）。
            # 判定必须看 mutating 而不是 risk.level —— 写文件是 low 风险，但它在只读锁定下同样不允许。
            locked = policy["scope"] == "readonly" and (
                risk.level != "readonly" or is_mutating(find_tool(skill, tool))
            )
            # 严格模式：连只读调用也要人工确认
            if policy["approvalMode"] == "strict" and not risk.requiresApproval and not locked:
                risk = risk.model_copy(
                    update={"requiresApproval": True, "reason": f"会话审批策略=严格，{risk.reason}"}
                )
            pending = PendingToolCall(
                id=tc["id"],
                skill=skill,
                tool=tool,
                args=args,
                risk=risk,
                diffPreview=render_diff_preview(skill, tool, args)
                if risk.requiresApproval and not locked
                else None,
                requiredApprovals=2 if risk.requiresTwoPerson else 1,
            )

            update_session(session_id, lambda s, p=pending: s.pendingToolCalls.append(p))
            emit_event(
                session_id,
                "tool_call_start",
                {"toolCallId": tc["id"], "skill": skill, "tool": tool, "args": args, "risk": risk.model_dump()},
            )

            if locked:
                # 拒绝也落库：轨迹里要能看见「想改但被策略挡住」，而不是静默消失
                blocked = ToolExecutionResult(
                    success=False,
                    error=(
                        "会话处于「只读锁定」：变更类调用一律拒绝。请改用只读技能收集证据，"
                        "或让用户在输入框下方把执行范围切到「允许变更」。"
                    ),
                    durationMs=0,
                )
                _record_tool_result(session_id, pending, blocked)
                checkpoint.history.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc["id"],
                        "content": format_tool_result(pending.skill, pending.tool, blocked),
                    }
                )
                save_checkpoint(checkpoint)
                _emit_checkpoint(checkpoint)
                continue

            if risk.requiresApproval:
                # 审批类调用会中断本轮：先把已排队的只读批次执行并落库，保证历史顺序
                await flush_readonly_batch()
                # 会话级白名单：仅 medium 风险、且用户已在本会话显式放行时才自动批准；
                # 仍走完整审批记录 + argsHash 校验路径，审计可追溯（approvedBy=session-allowlist）。
                # 「自动放行」策略等价于对本会话所有 medium 调用预先白名单
                allowlisted = risk.level == "medium" and (
                    policy["approvalMode"] == "auto" or db.is_allowlisted(session_id, skill, tool)
                )
                allowlisted_by = (
                    "session-auto"
                    if policy["approvalMode"] == "auto"
                    and not db.is_allowlisted(session_id, skill, tool)
                    else "session-allowlist"
                )
                approval_id = new_id()
                args_hash = compute_args_hash(skill, tool, args)
                pending.approvalId = approval_id
                pending.argsHash = args_hash
                # 双人审批：critical 级要求两名不同审批人各自批准（见 policy.requiresTwoPerson）。
                # 该字段落库而非仅存内存，审批中断/恢复后仍能按同一要求校验。
                required_approvals = 2 if risk.requiresTwoPerson else 1
                db.insert_approval(
                    {
                        "id": approval_id,
                        "sessionId": session_id,
                        "skill": skill,
                        "tool": tool,
                        "args": json.dumps(args, ensure_ascii=False),
                        "argsHash": args_hash,
                        "riskLevel": risk.level,
                        "diffPreview": pending.diffPreview or "",
                        "requiredApprovals": required_approvals,
                    }
                )
                if allowlisted:
                    db.decide_approval(approval_id, "approved", allowlisted_by)
                    emit_event(
                        session_id,
                        "approval_decision",
                        {
                            "approvalId": approval_id,
                            "toolCallId": tc["id"],
                            "decision": "approved",
                            "approvedBy": allowlisted_by,
                            "skill": skill,
                            "tool": tool,
                            "auto": True,
                        },
                    )
                else:
                    set_session_status(session_id, "awaiting_approval")
                    approval_row = db.get_approval(approval_id) or {}
                    emit_event(
                        session_id,
                        "approval_request",
                        {
                            "approvalId": approval_id,
                            "toolCallId": tc["id"],
                            "skill": skill,
                            "tool": tool,
                            "args": args,
                            "risk": risk.model_dump(),
                            "diffPreview": pending.diffPreview,
                            "requiredApprovals": required_approvals,
                            "approvedVotes": 0,
                            "expiresAt": approval_row.get("expires_at"),
                        },
                    )
                    checkpoint.status = "awaiting_approval"
                    checkpoint.pendingToolCall = pending
                    # 同一批里排在审批点后面的调用：本轮在这里中断，先把它们记下来，
                    # 审批恢复后补跑（否则这几个 tool_call_id 永远没有 tool 回复，
                    # 下一次请求会被服务端判成非法消息序列 → 400）
                    checkpoint.deferredToolCalls = [
                        call for call in collected.toolCalls[position + 1 :] if call.get("id")
                    ]
                    save_checkpoint(checkpoint)
                    _emit_checkpoint(checkpoint)
                    return checkpoint, False

            else:
                batch.append((pending, tc["id"]))
                continue

            result, _ = await execute_single_tool_call(session_id, session, pending)
            checkpoint.history.append(
                {
                    "role": "tool",
                    "tool_call_id": tc["id"],
                    "content": format_tool_result(pending.skill, pending.tool, result),
                }
            )
            save_checkpoint(checkpoint)
            _emit_checkpoint(checkpoint)

        # 本轮只读批次必须在本轮结束前落地：否则下一轮推理看不到工具结果
        await flush_readonly_batch()

    await _conclude_from_existing_evidence(session_id, session, checkpoint)
    final = get_session(session_id) or session
    has_conclusion = final.rootCause is not None
    # 兜底结论失败时没有任何人会写终态：这里必须收尾，否则会话永远停在「执行中」。
    if final.status in RUNNING_STATUSES:
        update_session(session_id, lambda s: setattr(s, "status", "closed"))
        checkpoint.status = "closed"
    emit_event(
        session_id,
        "status",
        {
            "status": "max_iterations_reached",
            "message": "已达最大迭代次数，已基于现有证据生成阶段性结论"
            if has_conclusion
            else "已达最大迭代次数，且结论生成通道不可用，本轮已结束（无结论）",
            "hasConclusion": has_conclusion,
        },
    )
    emit_event(session_id, "done", {})
    save_checkpoint(checkpoint)
    _store_memory(session_id)
    return checkpoint, True


def _store_memory(session_id: str) -> None:
    """会话记忆沉淀失败不得阻断主流程（对齐 Node 的 .catch(()=>{}) 语义）。"""
    try:
        memory.extract_and_store_session_memory(session_id)
    except Exception as err:  # noqa: BLE001
        print(f"[runner] 会话记忆沉淀失败: {err}")


async def create_initial_checkpoint(
    session_id: str, user_message: str, attachment_context: str = ""
) -> AgentCheckpoint:
    history = await build_initial_history(session_id, user_message, attachment_context)
    checkpoint = AgentCheckpoint(
        sessionId=session_id, history=history, iteration=0, status="planning", createdAt=now_iso()
    )
    save_checkpoint(checkpoint)
    _emit_checkpoint(checkpoint)
    return checkpoint


def mark_approval_decided(approval_id: str, approved: bool, approved_by: str) -> None:
    db.decide_approval(approval_id, "approved" if approved else "rejected", approved_by)
