import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentSession, Evidence, TimelineEvent } from '../../lib/types.js'
import {
  resolveTrackMode,
  trackSteps,
  type InvestigationProgress,
  type TrackStepKey,
} from '../../lib/progress.js'
import { Markdown } from '../ui/Markdown.js'
import { buildThinkingSegments, type ThinkingSegment } from './thinking.js'
import './execution-track.css'

/**
 * 执行跟踪面板（右栏「追踪」）。
 *
 * 信息结构按「结论 → 假设 → 轨迹 → 过程」四层排布，而不是把所有事件铺成一根流水：
 * - 状态条：会话状态 + 进展 + 用时；运行中额外给「上次活动 Xs 前」，卡住与在跑不再长得一样；
 * - 结论：有根因时置顶，先给判断再给过程；
 * - 假设：已证实 / 已排除 / 待验证分组，点开看支撑证据（后端 hypotheses 早有数据，此前未渲染）；
 * - 轨迹：默认只留关键项（失败 / 变更 / 产出证据），其余只读调用折叠成一行计数；
 * - 思考记录：运行中展开实时那段，结束后整体折叠成一行，需要时再展开。
 */

interface TraceItem {
  toolCallId: string
  skill: string
  tool: string
  name: string
  status: 'running' | 'ok' | 'fail'
  durationMs?: number
  risk?: string
  /** 该调用产出的证据 id（按事件顺序就近归属） */
  evidenceIds: string[]
  /** 失败时的错误摘要 */
  error?: string
  time: string
  args?: Record<string, unknown>
  eventIndex: number
}

interface Milestone {
  key: TrackStepKey
  label: string
  time?: string
  status: 'done' | 'active' | 'pending'
  note?: string
}

const RISK_LABEL: Record<string, string> = {
  readonly: '只读',
  low: '低',
  medium: '中',
  high: '高',
  critical: '严重',
}

const STATUS_LABEL: Record<string, string> = {
  intake: '待开始',
  planning: '规划中',
  executing: '执行中',
  awaiting_approval: '等待审批',
  remediating: '变更执行中',
  reflecting: '结论校验中',
  concluded: '已给出结论',
  completed: '已完成',
  closed: '已归档',
}

const STATUS_TONE: Record<string, 'idle' | 'run' | 'warn' | 'ok'> = {
  intake: 'idle',
  planning: 'run',
  executing: 'run',
  awaiting_approval: 'warn',
  remediating: 'warn',
  reflecting: 'run',
  concluded: 'ok',
  completed: 'ok',
  closed: 'ok',
}

/** 超过这个时长没有新事件，就认为可能卡住（给出中止入口） */
const STALL_THRESHOLD_MS = 45_000

type TraceFilter = 'key' | 'fail' | 'write' | 'evidence' | 'all'

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false })
}

function fmtDuration(ms: number): string {
  const value = Math.max(0, ms)
  if (value < 1000) return `${Math.round(value)}ms`
  const total = Math.round(value / 1000)
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`
}

/** 每秒推进一次的时钟：只在运行中启用，避免结束态空转 */
function useTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return now
}

function resultError(result: Record<string, unknown> | undefined): string | undefined {
  if (!result) return undefined
  const error = result.error ?? result.stderr
  if (!error) return undefined
  const text = String(error).replace(/\s+/g, ' ').trim()
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

/** 把事件流折成「每次调用 + 它产出的证据」：证据按事件顺序归属到最近一次调用 */
function buildTrace(events: TimelineEvent[]): TraceItem[] {
  const trace: TraceItem[] = []
  const index = new Map<string, number>()
  let lastCallIndex = -1

  events.forEach((event, eventIndex) => {
    const p = event.payload || {}
    const id = String(p.toolCallId ?? event.id)

    if (event.type === 'tool_call_start') {
      index.set(id, trace.length)
      lastCallIndex = trace.length
      trace.push({
        toolCallId: id,
        skill: String(p.skill ?? ''),
        tool: String(p.tool ?? ''),
        name: `${p.skill ?? ''}.${p.tool ?? ''}`,
        status: 'running',
        risk: p.risk?.level,
        evidenceIds: [],
        time: clock(event.timestamp),
        args: p.args,
        eventIndex,
      })
      return
    }

    if (event.type === 'tool_call_result') {
      const ok = Boolean(p.result?.success)
      const known = index.get(id)
      const patch = {
        status: (ok ? 'ok' : 'fail') as TraceItem['status'],
        durationMs: p.result?.durationMs != null ? Number(p.result.durationMs) : undefined,
        error: ok ? undefined : resultError(p.result),
      }
      if (known !== undefined && trace[known]) {
        trace[known] = { ...trace[known], ...patch }
        lastCallIndex = known
      } else {
        lastCallIndex = trace.length
        trace.push({
          toolCallId: id,
          skill: String(p.skill ?? ''),
          tool: String(p.tool ?? ''),
          name: `${p.skill ?? ''}.${p.tool ?? ''}`,
          risk: p.risk?.level ?? 'readonly',
          evidenceIds: [],
          time: clock(event.timestamp),
          eventIndex,
          ...patch,
        })
      }
      return
    }

    if (event.type === 'evidence_added' && lastCallIndex >= 0) {
      const target = trace[lastCallIndex]
      const evidenceId = String(p.id ?? '')
      if (target && evidenceId && !target.evidenceIds.includes(evidenceId)) {
        trace[lastCallIndex] = { ...target, evidenceIds: [...target.evidenceIds, evidenceId] }
      }
    }
  })

  return trace
}

/** 关键项：失败 / 变更类 / 产出证据。其余只读调用折叠成计数（对齐 Datadog Trace Preview） */
function isKeyCall(item: TraceItem): boolean {
  if (item.status === 'fail') return true
  if ((item.risk ?? 'readonly') !== 'readonly') return true
  return item.evidenceIds.length > 0
}

/** 各阶段用于取时间戳/判定达成的事件类型 */
const STEP_EVENT_TYPES: Record<TrackStepKey, string> = {
  intake: 'user_message',
  collect: 'tool_call_result',
  remediate: 'approval_decision',
  archive: 'rca_conclusion',
}

function buildMilestones(
  events: TimelineEvent[],
  session: AgentSession | undefined,
  progress: InvestigationProgress | null | undefined,
): Milestone[] {
  // 步骤文案跟会话的任务模式走：通用任务不显示「修复执行」这类排障名词
  const steps = trackSteps(resolveTrackMode(session))
  const has = (type: string) => events.some((e) => e.type === type)
  const firstOf = (types: string[]) => events.find((e) => types.includes(e.type))
  const approved = events.some((e) => e.type === 'approval_decision' && e.payload?.decision === 'approved')

  const reached: Record<TrackStepKey, boolean> = {
    intake: has('user_message'),
    collect: has('tool_call_result'),
    remediate: approved || has('remediation_plan'),
    archive: has('rca_conclusion') || has('done') || session?.rootCause != null,
  }

  const activeIdx = progress
    ? steps.findIndex((s) => s.key === progress.key)
    : steps.findIndex((s) => !reached[s.key])
  const finished =
    session?.status === 'concluded' ||
    session?.status === 'completed' ||
    session?.status === 'closed'

  return steps.map((step, i) => {
    const evt =
      step.key === 'remediate'
        ? firstOf(['approval_decision', 'remediation_plan'])
        : firstOf([STEP_EVENT_TYPES[step.key]])
    let status: Milestone['status']
    if (finished || activeIdx < 0) {
      status = reached[step.key] ? 'done' : 'pending'
    } else if (i > activeIdx) {
      status = 'pending'
    } else if (i === activeIdx) {
      status = 'active'
    } else {
      status = 'done'
    }
    return {
      key: step.key,
      label: step.label,
      time: evt ? clock(evt.timestamp) : undefined,
      status,
      note: step.note,
    }
  })
}

function summarize(text: string, max = 46): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** 结论卡：根因 + 置信度 + 证据/反证计数 */
function VerdictSection({
  session,
  onOpenConclusion,
}: {
  session: AgentSession
  onOpenConclusion?: () => void
}) {
  const rootCause = session.rootCause
  if (!rootCause) return null
  const primary = rootCause.evidenceChain.filter((item) => item.role === 'primary').length
  const supporting = rootCause.evidenceChain.filter((item) => item.role === 'supporting').length
  const ruledOut = rootCause.alternativeHypotheses.length

  return (
    <section className="ui-track__verdict">
      <div className="ui-track__section-title ui-track__section-title--inline">
        关键结论
        {typeof rootCause.confidence === 'number' && (
          <span className={`ui-track__conf${rootCause.confidence >= 0.75 ? '' : ' ui-track__conf--low'}`}>
            {Math.round(rootCause.confidence * 100)}%
          </span>
        )}
      </div>
      <div className="ui-track__verdict-meta">
        <span>证据链 {primary + supporting} 条</span>
        {ruledOut > 0 && <span>已排除 {ruledOut} 条</span>}
        {onOpenConclusion && (
          <button type="button" className="ui-track__link" onClick={onOpenConclusion}>
            查看正文结论 →
          </button>
        )}
      </div>
      <div className="ui-track__hint">结论全文只在正文展示一次，这里保留入口与计数。</div>
    </section>
  )
}

/** 假设：分组计数 + 点开看支撑证据（已排除的置灰但不隐藏） */
function HypothesisSection({
  hypotheses,
  evidence,
  onCitationClick,
}: {
  hypotheses: AgentSession['hypotheses']
  evidence: Evidence[]
  onCitationClick?: (evidenceId: string) => void
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const list = hypotheses ?? []
  if (list.length === 0) return null

  const evidenceById = new Map(evidence.map((item) => [item.id, item]))
  const confirmed = list.filter((h) => h.status === 'confirmed').length
  const ruled = list.filter((h) => h.status === 'ruled_out').length
  const active = list.length - confirmed - ruled

  return (
    <section className="ui-track__hyp">
      <div className="ui-track__section-title ui-track__section-title--inline">
        假设（{list.length}）
        <span className="ui-track__hyp-counts">
          {confirmed > 0 && <span className="ui-track__hyp-count ui-track__hyp-count--ok">已证实 {confirmed}</span>}
          {active > 0 && <span className="ui-track__hyp-count ui-track__hyp-count--active">待验证 {active}</span>}
          {ruled > 0 && <span className="ui-track__hyp-count ui-track__hyp-count--ruled">已排除 {ruled}</span>}
        </span>
      </div>
      <ul className="ui-hyplist">
        {list.map((hypothesis, index) => {
          const expanded = Boolean(open[hypothesis.id])
          const tone =
            hypothesis.status === 'confirmed' ? 'ok' : hypothesis.status === 'ruled_out' ? 'ruled' : 'active'
          const statusText =
            hypothesis.status === 'confirmed' ? '已证实' : hypothesis.status === 'ruled_out' ? '已排除' : '待验证'
          const refs = hypothesis.evidenceIds
            .map((id) => evidenceById.get(id))
            .filter((item): item is Evidence => Boolean(item))
          return (
            <li key={hypothesis.id} className={`ui-hyp ui-hyp--${tone}`}>
              <button
                type="button"
                className="ui-hyp__head"
                aria-expanded={expanded}
                onClick={() => setOpen((prev) => ({ ...prev, [hypothesis.id]: !expanded }))}
              >
                <span className="ui-hyp__dot" aria-hidden />
                <span className="ui-hyp__text">{hypothesis.statement}</span>
                <span className={`ui-hyp__status ui-hyp__status--${tone}`}>{statusText}</span>
                <span className="ui-hyp__caret" aria-hidden>
                  {expanded ? '▾' : '▸'}
                </span>
              </button>
              {expanded && (
                <div className="ui-hyp__body">
                  <div className="ui-hyp__body-meta">
                    H{index + 1} · 支撑证据 {refs.length} 条
                  </div>
                  {refs.length === 0 ? (
                    <div className="ui-track__hint">还没有挂到该假设的证据</div>
                  ) : (
                    <ul className="ui-hyp__refs">
                      {refs.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="ui-hyp__ref"
                            onClick={() => onCitationClick?.(item.id)}
                            title={item.summary}
                          >
                            <span className="ui-hyp__ref-skill">{item.sourceSkill ?? item.type}</span>
                            <span className="ui-hyp__ref-summary">{summarize(item.summary, 60)}</span>
                            <span className="ui-hyp__ref-conf">{Math.round((item.confidence ?? 0) * 100)}%</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** 轨迹：关键项优先，其余折叠成一行计数；每项带相对耗时条 */
function TraceSection({
  trace,
  running,
}: {
  trace: TraceItem[]
  running: boolean
}) {
  const [filter, setFilter] = useState<TraceFilter>('key')
  const [expandRest, setExpandRest] = useState(false)

  const failCount = trace.filter((item) => item.status === 'fail').length
  const writeCount = trace.filter((item) => (item.risk ?? 'readonly') !== 'readonly').length
  const evidenceCount = trace.filter((item) => item.evidenceIds.length > 0).length

  const keyItems = trace.filter(isKeyCall)
  const rest = trace.filter((item) => !isKeyCall(item))

  // 「关键」筛选在纯只读会话里会是空的：自动回退「全部」，不把 9 次真实调用藏在空盒子后面
  const effectiveFilter: TraceFilter =
    filter === 'key' && keyItems.length === 0 && trace.length > 0 ? 'all' : filter

  const shown =
    effectiveFilter === 'key'
      ? keyItems
      : effectiveFilter === 'fail'
        ? trace.filter((item) => item.status === 'fail')
        : effectiveFilter === 'write'
          ? trace.filter((item) => (item.risk ?? 'readonly') !== 'readonly')
          : effectiveFilter === 'evidence'
            ? trace.filter((item) => item.evidenceIds.length > 0)
            : trace

  const maxDuration = Math.max(1, ...shown.map((item) => item.durationMs ?? 0))

  const chips: { key: TraceFilter; label: string; count?: number }[] = [
    { key: 'key', label: '关键' },
    { key: 'fail', label: '异常', count: failCount },
    { key: 'write', label: '变更', count: writeCount },
    { key: 'evidence', label: '产出证据', count: evidenceCount },
    { key: 'all', label: '全部' },
  ]

  return (
    <section className="ui-track__trace">
      <div className="ui-track__section-title ui-track__section-title--inline">
        执行轨迹（{trace.length}）
        {running && trace.some((item) => item.status === 'running') && (
          <span className="ui-track__live">进行中</span>
        )}
      </div>

      <div className="ui-tracefilter" role="tablist" aria-label="执行轨迹筛选">
        {chips.map((chip) => (
          <button
            key={chip.key}
            type="button"
            role="tab"
            aria-selected={effectiveFilter === chip.key}
            className={`ui-tracefilter__chip${effectiveFilter === chip.key ? ' ui-tracefilter__chip--active' : ''}`}
            onClick={() => setFilter(chip.key)}
            disabled={chip.count === 0 && chip.key !== 'key' && chip.key !== 'all'}
          >
            {chip.label}
            {typeof chip.count === 'number' && chip.count > 0 && (
              <span className="ui-tracefilter__count">{chip.count}</span>
            )}
          </button>
        ))}
      </div>

      {shown.length === 0 ? (
        <div className="ui-track__empty">{running ? '正在采集证据…' : '没有符合条件的调用'}</div>
      ) : (
        <ul className="ui-tracelist">
          {shown.map((item) => (
            <li key={item.toolCallId} className={`ui-tracelist__row ui-tracelist__row--${item.status}`}>
              <span className="ui-tracelist__status" aria-hidden>
                {item.status === 'ok' ? '✓' : item.status === 'fail' ? '✗' : '●'}
              </span>
              <div className="ui-tracelist__body">
                <div className="ui-tracelist__head">
                  <span className="ui-tracelist__name">{item.name}</span>
                  {item.risk && item.risk !== 'readonly' && (
                    <span className={`risk-badge risk-badge--${item.risk}`}>{RISK_LABEL[item.risk] ?? item.risk}</span>
                  )}
                  <span className="ui-tracelist__duration">{item.durationMs != null ? fmtDuration(item.durationMs) : '—'}</span>
                </div>
                {item.status !== 'running' && (
                  <span className="ui-tracelist__bar" aria-hidden>
                    <span
                      className={`ui-tracelist__bar-fill ui-tracelist__bar-fill--${item.status}`}
                      style={{ width: `${Math.max(4, ((item.durationMs ?? 0) / maxDuration) * 100)}%` }}
                    />
                  </span>
                )}
                {(item.error || item.evidenceIds.length > 0) && (
                  <div className="ui-tracelist__notes">
                    {item.error && <span className="ui-tracelist__error">{item.error}</span>}
                    {item.evidenceIds.map((id) => (
                      <span key={id} className="ui-tracelist__evidence">
                        证据 {id}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {effectiveFilter === 'key' && rest.length > 0 && (
        <div className="ui-tracerest">
          <button type="button" className="ui-tracerest__toggle" onClick={() => setExpandRest((v) => !v)}>
            {expandRest ? '▾' : '▸'} 另有 {rest.length} 次只读调用（全部成功）
          </button>
          {expandRest && (
            <ul className="ui-tracelist ui-tracelist--compact">
              {rest.map((item) => (
                <li key={item.toolCallId} className="ui-tracelist__row ui-tracelist__row--ok">
                  <span className="ui-tracelist__status" aria-hidden>
                    ✓
                  </span>
                  <div className="ui-tracelist__body">
                    <div className="ui-tracelist__head">
                      <span className="ui-tracelist__name">{item.name}</span>
                      <span className="ui-tracelist__duration">
                        {item.durationMs != null ? fmtDuration(item.durationMs) : '—'}
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}

export function ExecutionTrackPanel({
  events,
  running,
  session,
  progress,
  onOpenConclusion,
  onAbort,
  aborting,
  onCitationClick,
}: {
  events: TimelineEvent[]
  running: boolean
  session?: AgentSession
  /** 调查阶段进度（会话状态推导），拼进顶部状态条 */
  progress?: InvestigationProgress | null
  /** 打开正文底部的完整结论 */
  onOpenConclusion?: () => void
  /** 中止执行（停滞提示里的动作） */
  onAbort?: () => void
  aborting?: boolean
  /** 点击证据 → 右栏证据 Tab 定位 */
  onCitationClick?: (evidenceId: string) => void
}) {
  const trace = useMemo(() => buildTrace(events), [events])
  const milestones = useMemo(() => buildMilestones(events, session, progress), [events, session, progress])
  const thinkingLog = useMemo(() => buildThinkingSegments(events, 'track-think'), [events])
  const hypotheses = session?.hypotheses ?? []
  const plan = session?.plan ?? []

  const now = useTick(running)
  const status = session?.status
  const startedAt = events[0]?.timestamp ? new Date(events[0].timestamp).getTime() : undefined
  const lastAt = events[events.length - 1]?.timestamp
    ? new Date(events[events.length - 1].timestamp).getTime()
    : undefined
  const elapsedMs = startedAt ? now - startedAt : 0
  const idleMs = lastAt ? now - lastAt : 0
  // 等待人工审批时没有新事件是正常的（阻塞在人而不是卡死），不要误判为停滞
  const waitingHuman = status === 'awaiting_approval'
  const stalled = running && !waitingHuman && idleMs > STALL_THRESHOLD_MS
  const activeAfterStart = elapsedMs - idleMs > 1500

  // 停滞时状态条也不能说「执行中」——顶部横幅说已停滞、右栏说执行中，用户只会更懵
  const statusLabel = stalled && status ? '已停滞' : (status && STATUS_LABEL[status]) ?? '未知状态'
  const tone = stalled ? 'warn' : (status && STATUS_TONE[status]) ?? 'idle'
  const finished = status === 'concluded' || status === 'completed' || status === 'closed'
  const writeCount = trace.filter((item) => (item.risk ?? 'readonly') !== 'readonly').length
  const failCount = trace.filter((item) => item.status === 'fail').length

  // 思考记录：运行中展开实时那段，结束后折叠成一行；用户手动操作优先
  const [showThinking, setShowThinking] = useState<boolean | null>(null)
  const thinkingVisible = showThinking ?? running
  const [thinkOverrides, setThinkOverrides] = useState<Record<string, boolean>>({})
  const thinkOpen = (entry: ThinkingSegment) => thinkOverrides[entry.id] ?? entry.live
  const toggleThink = (entry: ThinkingSegment) =>
    setThinkOverrides((prev) => ({ ...prev, [entry.id]: !thinkOpen(entry) }))

  // 实时条目正文自动跟随最新一行
  const liveBodyRef = useRef<HTMLDivElement | null>(null)
  const liveText = thinkingLog.find((entry) => entry.live)?.text
  useEffect(() => {
    const el = liveBodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [liveText])

  const thinkingChars = thinkingLog.reduce((sum, entry) => sum + entry.text.length, 0)

  return (
    <div className="ui-track">
      <div className="ui-track__body">
        <div className="ui-track__status">
          <span className={`ui-track__state ui-track__state--${tone}`}>
            {tone === 'run' && <span className="ui-pulse-dot" />}
            {statusLabel}
          </span>
          {progress && (
            <span className="ui-track__status-step">
              第 {progress.step}/{progress.total} 步 · {progress.label}
            </span>
          )}
          {trace.length > 0 && (
            <span className="ui-track__status-calls">
              {trace.length} 次调用
              <span className="ui-track__status-sep">·</span>只读 {trace.length - writeCount}
              {writeCount > 0 && (
                <>
                  <span className="ui-track__status-sep">·</span>变更 {writeCount}
                </>
              )}
              {failCount > 0 && (
                <>
                  <span className="ui-track__status-sep">·</span>
                  <span className="ui-track__status-fail">失败 {failCount}</span>
                </>
              )}
            </span>
          )}
        </div>

        {/* 说话的不是「在跑」而是「在等人」：审批等待单独给文案，别混进停滞判定 */}
        {running && waitingHuman && (
          <div className="ui-track__liveness">
            <span className="ui-track__liveness-text">
              等待人工审批
              <span className="ui-track__status-sep">·</span>已等待 {fmtDuration(idleMs)}
            </span>
          </div>
        )}

        {/* 会话在跑时给「还活着」的证据：已运行多久、上次输出多久前；超过阈值转为停滞提示 */}
        {running && !waitingHuman && (
          <div className={`ui-track__liveness${stalled ? ' ui-track__liveness--stall' : ''}`}>
            <span className="ui-track__liveness-text">
              已运行 {fmtDuration(elapsedMs)}
              <span className="ui-track__status-sep">·</span>
              {stalled
                ? `已 ${fmtDuration(idleMs)} 无新输出`
                : activeAfterStart
                  ? `上次输出 ${fmtDuration(idleMs)} 前`
                  : '等待首个输出'}
            </span>
            {stalled && onAbort && (
              <button type="button" className="ui-track__abort" onClick={onAbort} disabled={aborting}>
                {aborting ? '正在结束…' : '结束会话'}
              </button>
            )}
          </div>
        )}

        {/* 光有「多久没输出」还是不知道卡在哪：补上后端是否有活动轮次、最后事件与失败原因 */}
        {running && !waitingHuman && stalled && session && (
          <div className="ui-track__stall-hint">
            {session.live === false ? '后端已无活动轮次' : '后端仍在执行'}
            {session.lastEventType ? ` · 最后事件 ${session.lastEventType}` : ''}
            {session.idleSeconds != null && session.idleSeconds >= 60
              ? `（${Math.floor(session.idleSeconds / 60)} 分钟前）`
              : ''}
            {session.lastError ? ` · ${session.lastError}` : ''}
          </div>
        )}

        {running && progress && (
          <span className="ui-track__progress-track">
            <span
              className="ui-track__progress-fill"
              style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
            />
          </span>
        )}

        {session && <VerdictSection session={session} onOpenConclusion={onOpenConclusion} />}

        <HypothesisSection hypotheses={hypotheses} evidence={session?.evidence ?? []} onCitationClick={onCitationClick} />

        {plan.length > 0 ? (
          <section className="ui-track__plan">
            <div className="ui-track__section-title ui-track__section-title--inline">
              Agent 待办（{plan.length}）
              {finished && <span className="ui-track__plan-done">已完成</span>}
            </div>
            <ol className="ui-todolist">
              {plan.map((item, index) => (
                <li key={`${index}-${item.slice(0, 12)}`} className={`ui-todo${finished ? ' ui-todo--done' : ''}`}>
                  <span className="ui-todo__box" aria-hidden>
                    {finished ? '✓' : ''}
                  </span>
                  <span className="ui-todo__text">{item}</span>
                </li>
              ))}
            </ol>
            {!finished && <div className="ui-track__hint">清单由 Agent 在每轮规划中重写；勾选状态以会话收尾为准。</div>}
          </section>
        ) : (
          <>
            <div className="ui-track__section-title">执行里程碑</div>
            <ol className="ui-track__steps">
              {milestones.map((m, i) => (
                <li key={m.key} className={`ui-track__step ui-track__step--${m.status}`}>
                  <span className="ui-track__step-dot">{m.status === 'done' ? '✓' : i + 1}</span>
                  <div className="ui-track__step-body">
                    <div className="ui-track__step-head">
                      <span className="ui-track__step-label">
                        第 {i + 1} 步 · {m.label}
                      </span>
                      {m.time && <span className="ui-track__step-time">{m.time}</span>}
                    </div>
                    <div className="ui-track__step-note">{m.note}</div>
                  </div>
                </li>
              ))}
            </ol>
          </>
        )}

        <TraceSection trace={trace} running={running} />

        <section className="ui-track__thinking">
          <button
            type="button"
            className="ui-track__section-title ui-track__section-title--button"
            aria-expanded={thinkingVisible}
            onClick={() => setShowThinking(!thinkingVisible)}
          >
            思考记录（{thinkingLog.length}）
            <span className="ui-track__thinking-meta">
              {thinkingChars > 0 ? `${(thinkingChars / 1000).toFixed(1)}k 字` : ''}
            </span>
            <span className="ui-track__caret" aria-hidden>
              {thinkingVisible ? '▾' : '▸'}
            </span>
          </button>
          {thinkingVisible &&
            (thinkingLog.length === 0 ? (
              <div className="ui-track__empty">{running ? 'Agent 正在思考…' : '暂无思考记录'}</div>
            ) : (
              <ul className="ui-thinklog">
                {thinkingLog.map((entry, index) => {
                  const open = thinkOpen(entry)
                  return (
                    <li
                      key={entry.id}
                      className={`ui-thinklog__item${open ? ' ui-thinklog__item--open' : ''}${entry.live ? ' ui-thinklog__item--live' : ''}`}
                    >
                      <button
                        type="button"
                        className="ui-thinklog__head"
                        aria-expanded={open}
                        onClick={() => toggleThink(entry)}
                      >
                        <span className="ui-thinklog__idx">{index + 1}</span>
                        <span className="ui-thinklog__time">{entry.timestamp ? clock(entry.timestamp) : '实时'}</span>
                        <span className="ui-thinklog__summary">{summarize(entry.text)}</span>
                        {entry.kind === 'answer' && <span className="ui-thinklog__badge">结论</span>}
                        <span className="ui-thinklog__caret">{open ? '▾' : '▸'}</span>
                      </button>
                      {open && (
                        <div className="ui-thinklog__body" ref={entry.live ? liveBodyRef : undefined}>
                          <Markdown>{entry.text}</Markdown>
                          {entry.live && <span className="ui-track__cursor" />}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            ))}
        </section>
      </div>
    </div>
  )
}

/** 审计 Tab：逐次技能调用的时间 / 风险 / 参数（由右栏「审计」承载） */
export function AuditCallList({ events, session }: { events: TimelineEvent[]; session?: AgentSession }) {
  const toolCalls = useMemo(() => buildTrace(events), [events])
  const failCount = toolCalls.filter((c) => c.status === 'fail').length

  return (
    <div className="ui-track">
      <div className="ui-track__body">
        <div className="ui-track__section-title">审计记录（{toolCalls.length}）</div>
        {toolCalls.length === 0 ? (
          <div className="ui-track__empty">暂无审计记录</div>
        ) : (
          <ul className="ui-track__calls">
            {toolCalls.map((c) => (
              <li key={c.toolCallId} className={`ui-track__call ui-track__call--${c.status}`}>
                <span className="ui-track__call-status">
                  {c.status === 'ok' ? '✓' : c.status === 'fail' ? '✗' : '●'}
                </span>
                <div className="ui-track__audit-body">
                  <div className="ui-track__call-name">{c.name}</div>
                  <div className="ui-track__audit-meta">
                    <span>{c.time}</span>
                    <span>风险: {RISK_LABEL[c.risk ?? 'readonly'] ?? c.risk ?? '只读'}</span>
                    {c.args && <span>参数 {Object.keys(c.args).length} 项</span>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="ui-track__summary">
          <span>共 {toolCalls.length} 次调用</span>
          <span>{failCount > 0 ? `失败 ${failCount} 次` : '全部成功'}</span>
          <span>证据 {session?.evidence.length ?? 0} 条</span>
        </div>
        <div className="ui-track__hint">
          完整审计（含审批哈希与脱敏输出）见「诊断计划 / 审计日志」Tab 与 server 审计表。
        </div>
      </div>
    </div>
  )
}
