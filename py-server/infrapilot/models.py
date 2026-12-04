"""共享数据模型 — 与 `server/src/types.ts` 一一对应。

字段刻意使用 camelCase：这些对象会被直接序列化后推送给前端 / 写入
state_json，保持与 Node 版完全相同的线上格式，避免前端改造。
"""

from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

RiskLevel = Literal["readonly", "low", "medium", "high", "critical"]

SessionStatus = Literal[
    "intake",
    "planning",
    "executing",
    "awaiting_approval",
    "reflecting",
    "concluded",
    "remediating",
    # 通用任务（写文档/方案/代码等）正常产出后收尾：与 concluded（出了根因）区分开，
    # 否则侧栏会把「活干完了」和「没走完就断了」都算成「未出结论」。
    "completed",
    "closed",
]

HypothesisStatus = Literal["active", "confirmed", "ruled_out"]

TimelineEventType = Literal[
    "session_created",
    "user_message",
    "plan_update",
    "tool_call_start",
    "tool_call_result",
    "approval_request",
    "approval_decision",
    "evidence_added",
    "rca_conclusion",
    "remediation_plan",
    "assistant_message",
    "status",
    "error",
    "done",
    "knowledge_case_added",
    "checkpoint_saved",
    "runner_resumed",
    "skills_activated",
    "hypothesis_update",
    "assistant_delta",
    "context_compressed",
    "evidence_gap_probe",
    "policy_update",
]

AlertSeverity = Literal["p0", "p1", "p2"]
AlertStatus = Literal["firing", "resolved", "acknowledged", "diagnosing"]


class Base(BaseModel):
    model_config = ConfigDict(extra="allow", protected_namespaces=())


class ToolDef(Base):
    name: str
    skill: str
    description: str
    risk: RiskLevel
    # 是否会改变外部状态（写文件、发请求…）。未显式声明时按 risk 推导：medium 及以上视为变更类。
    # 之所以单独一个字段：写文件是 low 风险（不值得每次人工审批），但在「只读锁定」下必须拦住 ——
    # 只按 risk.level 判断会把 low 风险的写工具放行。
    mutating: Optional[bool] = None
    parameters: dict[str, Any] = Field(default_factory=lambda: {"type": "object", "properties": {}})


class ToolExecutionResult(Base):
    success: bool
    data: Any = None
    error: Optional[str] = None
    stdout: Optional[str] = None
    stderr: Optional[str] = None
    durationMs: int = 0
    dryRun: Optional[bool] = None
    redacted: Optional[bool] = None
    # True = 本次没有真正连后端，复用了本会话缓存/同批首个结果（前端与审计据此区分实查与复用）
    cached: Optional[bool] = None
    # 本次调用真实执行过的 shell 命令（已脱敏，远端带 `host $` 前缀）。
    # 只有真的拉起了子进程或向远端主机发了命令才会有值；K8s/Prometheus 这类无 shell 的调用恒为空，
    # 前端据此决定是否渲染命令块 —— 不猜、不合成等价命令。
    commands: list[str] = Field(default_factory=list)


class RiskDecision(Base):
    level: RiskLevel
    reason: str
    requiresApproval: bool
    requiresTwoPerson: bool
    blastRadius: Optional[str] = None


class PendingToolCall(Base):
    id: str
    skill: str
    tool: str
    args: dict[str, Any] = Field(default_factory=dict)
    risk: RiskDecision
    diffPreview: Optional[str] = None
    approvalId: Optional[str] = None
    approved: Optional[bool] = None
    rejected: Optional[bool] = None
    argsHash: Optional[str] = None
    # 双人审批：需要几名不同审批人批准（1=单人，2=critical 需双人）；approvedVotes 供前端显示 1/2
    requiredApprovals: int = 1
    approvedVotes: int = 0


class ExecutedToolCall(PendingToolCall):
    result: ToolExecutionResult
    startedAt: str
    finishedAt: str


class Evidence(Base):
    id: str
    sourceAgent: str
    sourceSkill: Optional[str] = None
    type: str
    content: Any = None
    confidence: float
    collectedAt: str
    summary: str


class EvidenceChainItem(Base):
    evidenceId: str
    role: Literal["primary", "supporting", "ruled_out"]
    # 这条证据「支撑/反驳了哪句话」：只给 ID 列表时读者无法验证，等于把证据链退化成索引
    claim: Optional[str] = None


class RootCause(Base):
    summary: str
    # 解析不出结论正文里的置信度时保持 None（宁可不显示，也不用默认值掩盖分歧）
    confidence: Optional[float] = None
    evidenceChain: list[EvidenceChainItem] = Field(default_factory=list)
    alternativeHypotheses: list[str] = Field(default_factory=list)


class RemediationStep(Base):
    description: str
    skill: Optional[str] = None
    tool: Optional[str] = None
    args: Optional[dict[str, Any]] = None
    risk: Optional[RiskLevel] = None
    rollback: Optional[str] = None


class Remediation(Base):
    summary: str
    steps: list[RemediationStep] = Field(default_factory=list)


class Hypothesis(Base):
    id: str
    statement: str
    status: HypothesisStatus = "active"
    evidenceIds: list[str] = Field(default_factory=list)
    toolCallIds: list[str] = Field(default_factory=list)
    updatedAt: str


ApprovalMode = Literal["confirm", "auto", "strict"]
ExecutionScope = Literal["allow", "readonly"]
# auto: 按消息自动判定；diagnosis/general: 用户手动锁定本会话的任务模式
TaskMode = Literal["auto", "diagnosis", "general"]


class SessionPolicy(Base):
    """会话级执行策略：底部三个 pill 的唯一数据源。

    默认值与既有行为一致：变更需人工确认、只读调用自动执行、跟随系统默认模型，
    因此老会话升级后行为不变。
    """

    # confirm: medium 及以上逐次确认；auto: medium 自动放行；strict: 连只读也要确认
    approvalMode: ApprovalMode = "confirm"
    # allow: 变更类走审批；readonly: 变更类一律拒绝（只读锁定）
    scope: ExecutionScope = "allow"
    # 空表示跟随系统设置的默认模型
    model: Optional[str] = None
    # auto: 按用户消息自动判定任务模式；diagnosis/general: 手动锁定（
    # 用户比规则更清楚自己要的是排查还是写东西，所以手动值优先于自动判定）
    taskMode: TaskMode = "auto"


class AgentSession(Base):
    id: str
    title: str
    status: SessionStatus
    createdAt: str
    updatedAt: str
    incidentSummary: Optional[str] = None
    # 被诊断的对象（告警服务名 / 拓扑 ns/name），右栏「对象」元信息行使用
    subject: Optional[str] = None
    plan: list[str] = Field(default_factory=list)
    evidence: list[Evidence] = Field(default_factory=list)
    pendingToolCalls: list[PendingToolCall] = Field(default_factory=list)
    executedToolCalls: list[ExecutedToolCall] = Field(default_factory=list)
    rootCause: Optional[RootCause] = None
    remediation: Optional[Remediation] = None
    iteration: int = 0
    maxIterations: int = 20
    activeSkills: list[str] = Field(default_factory=list)
    # 调用方显式指定的技能（子 Agent 的 skills 参数 / 定时任务的 skills 字段）。
    # 非空时独占本轮选择，不再叠加自动召回 —— 指定了却混进别的技能等于没指定。
    # 老会话的 state_json 没有该字段，默认空列表即「纯自动召回」，行为不变。
    pinnedSkills: list[str] = Field(default_factory=list)
    # 最近一次自动判定出的任务模式（粘性用：短追问「继续」不该把会话从通用切回诊断）。
    # 老会话的 state_json 没有该字段，None 表示「按 diagnosis 兜底」，与升级前行为一致。
    resolvedTaskMode: Optional[str] = None
    hypotheses: list[Hypothesis] = Field(default_factory=list)
    # 老会话的 state_json 没有该字段，默认值保证升级后行为不变
    policy: SessionPolicy = Field(default_factory=SessionPolicy)
    # 最近一次失败原因（结论生成失败 / 收尾异常）。前端据此显示「卡在哪」，
    # 不再只把错误打到容器 stdout —— 线上没人能看到容器日志。
    lastError: Optional[str] = None


class AgentCheckpoint(Base):
    sessionId: str
    history: list[dict[str, Any]] = Field(default_factory=list)
    iteration: int = 0
    status: SessionStatus = "planning"
    pendingToolCall: Optional[PendingToolCall] = None
    # 同一批 tool_calls 里因审批中断而没来得及处理的剩余调用（原始 OpenAI tool_call 结构，
    # 尚未解析成 PendingToolCall）。恢复时补跑或补一条「未执行」，不能直接丢。
    deferredToolCalls: list[dict[str, Any]] = Field(default_factory=list)
    lastToolResults: Optional[list[ExecutedToolCall]] = None
    createdAt: str = ""


class TimelineEvent(Base):
    id: str
    sessionId: str
    type: str
    timestamp: str
    payload: Any = None


class Alert(Base):
    id: str
    severity: AlertSeverity
    title: str
    source: str
    service: str
    status: AlertStatus
    startedAt: str
    sessionId: Optional[str] = None


class KnowledgeCaseInput(Base):
    title: str
    problemType: str = ""
    severity: Literal["p0", "p1", "p2", "p3"] = "p3"
    summary: str
    rootCauses: list[str] = Field(default_factory=list)
    solutions: list[str] = Field(default_factory=list)
    serviceName: Optional[str] = None
    tags: Optional[list[str]] = None
    sourceSessionId: Optional[str] = None


class KnowledgeCase(KnowledgeCaseInput):
    id: str
    createdAt: str
    resolved: bool = True
