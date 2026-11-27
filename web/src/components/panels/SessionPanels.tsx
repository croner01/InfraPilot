import { useEffect, useState } from 'react'
import {
  artifactDownloadUrl,
  deleteArtifact,
  fetchSessionAudit,
  fetchSessionUsage,
  listArtifacts,
  type Artifact,
  type SessionUsage,
} from '../../lib/api.js'
import type { AgentSession, Remediation, TimelineEvent } from '../../lib/types.js'
import { compactCost, compactDuration, compactNumber, exactCost, exactNumber } from '../../lib/format.js'
import { HypothesisTree } from './HypothesisTree.js'
import { AuditCallList } from '../conversation/ExecutionTrackPanel.js'
import './session-panels.css'

/**
 * 右栏扩展面板：诊断计划（含假设） / 修复方案 / 审计 / 会话产物。
 * 原「会话页 Tab 行」下线后，这些内容统一收进右栏，随 Tab 激活时才挂载请求数据。
 */

/** 风险等级由低到高，用于取「最高风险」 */
const RISK_ORDER = ['readonly', 'low', 'medium', 'high', 'critical']

function Empty({ icon, message }: { icon: string; message: string }) {
  return (
    <div className="ui-panel-empty">
      <span className="ui-panel-empty__icon">{icon}</span>
      <span className="ui-panel-empty__text">{message}</span>
    </div>
  )
}

/** 诊断计划 + 假设树 */
export function PlanPanel({ session, onCitationClick }: { session: AgentSession; onCitationClick?: (evidenceId: string) => void }) {
  const hypotheses = session.hypotheses ?? []
  return (
    <div className="ui-panel">
      <div className="ui-panel__section-title">诊断计划（{session.plan.length}）</div>
      {session.plan.length === 0 ? (
        <Empty icon="📋" message="诊断计划尚未生成" />
      ) : (
        <ol className="ui-plan-list">
          {session.plan.map((step, idx) => (
            <li key={idx} className="ui-plan-item">
              <span className="ui-plan-item__idx">{idx + 1}</span>
              <span className="ui-plan-item__text">{step}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="ui-panel__section-title">假设（{hypotheses.length}）</div>
      <HypothesisTree hypotheses={hypotheses} onCitationClick={onCitationClick ?? (() => {})} />
    </div>
  )
}

/** 修复方案 */
export function RemediationPanel({ remediation, status }: { remediation?: Remediation; status?: string }) {
  if (!remediation || remediation.steps.length === 0) {
    return (
      <div className="ui-panel">
        <div className="ui-panel__section-title">修复方案</div>
        <Empty icon="🛠️" message="暂无修复方案" />
      </div>
    )
  }
  const pending = status === 'awaiting_approval'
  return (
    <div className="ui-panel">
      <div className="ui-panel__section-title">
        修复方案（{remediation.steps.length}）
        {pending && <span className="ui-panel__flag">待审批</span>}
      </div>
      {remediation.summary && <div className="ui-remediation__summary">{remediation.summary}</div>}
      <div className="ui-remediation__steps">
        {remediation.steps.map((step, idx) => (
          <div key={idx} className="ui-remediation__step">
            <div className="ui-remediation__head">
              <span className="ui-remediation__idx">{idx + 1}</span>
              <span className="ui-remediation__title">{step.description}</span>
              {step.risk && <span className={`risk-badge risk-badge--${step.risk}`}>{step.risk}</span>}
            </div>
            {step.skill && step.tool && <code className="ui-remediation__tool">{step.skill}.{step.tool}()</code>}
            {step.args && Object.keys(step.args).length > 0 && (
              <pre className="ui-remediation__args">{JSON.stringify(step.args, null, 2)}</pre>
            )}
            {step.rollback && <div className="ui-remediation__rollback">回滚：{step.rollback}</div>}
          </div>
        ))}
      </div>
    </div>
  )
}

/** 审计：优先服务端审计表（含审批人/哈希），为空时回退到事件流调用记录 */
/**
 * 审计参数摘要。
 *
 * 之前审计只显示 `prom.instant_query`，看不出那一串相同名字背后是不是同一条 PromQL，
 * 于是「模型重复查同一个指标」和「模型查了 6 个不同维度」在界面上长得一模一样。
 */
export function auditArgsDigest(raw: unknown, limit = 42): string {
  let args: any = raw
  if (typeof args === "string") {
    try {
      args = JSON.parse(args)
    } catch {
      return ""
    }
  }
  if (!args || typeof args !== "object") return ""
  const priority = [
    "query",
    "promql",
    "keyword",
    "name",
    "namespace",
    "pod_name",
    "deployment_name",
    "service",
    "host",
    "label",
    "index_prefix",
  ]
  const parts: string[] = []
  for (const key of priority) {
    const value = (args as Record<string, unknown>)[key]
    if (value === undefined || value === null || value === "") continue
    const text = String(value).replace(/\s+/g, " ").trim()
    parts.push(`${key}=${text.length > limit ? `${text.slice(0, limit - 1)}…` : text}`)
    if (parts.length >= 2) break
  }
  if (!parts.length) {
    for (const [key, value] of Object.entries(args).slice(0, 2)) {
      if (["string", "number", "boolean"].includes(typeof value)) parts.push(`${key}=${value}`)
    }
  }
  return parts.join(" ")
}

export function AuditPanel({ session, events }: { session: AgentSession; events: TimelineEvent[] }) {
  const [rows, setRows] = useState<any[] | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)
    fetchSessionAudit(session.id)
      .then((data) => {
        if (active) setRows(data ?? [])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [session.id])

  if (loading) return <div className="ui-panel"><div className="ui-panel__loading">加载审计记录…</div></div>

  if (!rows || rows.length === 0) {
    return (
      <div className="ui-panel">
        <div className="ui-panel__section-title">事件流调用记录</div>
        <AuditCallList events={events} session={session} />
      </div>
    )
  }

  return (
    <div className="ui-panel">
      <div className="ui-panel__section-title">审计记录（{rows.length}）</div>
      <ul className="ui-audit">
        {rows.map((row: any, idx: number) => {
          const ok = Number(row.success) === 1 || row.success === true
          const digest = auditArgsDigest(row.args)
          // 悬浮看完整参数：右栏窄，列表里只能放前几十个字符
          const digestTitle = auditArgsDigest(row.args, 240)
          const cacheHit = Number(row.cache_hit) === 1 || row.cacheHit === true
          return (
            <li key={idx} className="ui-audit__row">
              <span className={`ui-audit__dot${ok ? ' ui-audit__dot--ok' : ' ui-audit__dot--fail'}`} />
              <div className="ui-audit__body">
                <div className="ui-audit__name">{row.skill}.{row.tool}</div>
                <div className="ui-audit__meta">
                  <span>{new Date(row.started_at ?? row.startedAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                  <span className={`risk-badge risk-badge--${row.risk_level ?? 'readonly'}`}>{row.risk_level ?? 'readonly'}</span>
                  <span>{ok ? '成功' : '失败'}</span>
                  {row.approved_by && <span>审批 {row.approved_by}</span>}
                  {cacheHit && (
                    <span className="ui-audit__cache" title="命中本会话只读缓存，未真实请求数据源">
                      缓存
                    </span>
                  )}
                </div>
                {digest && (
                  <div className="ui-audit__args" title={digestTitle}>
                    {digest}
                  </div>
                )}
              </div>
            </li>
          )
        })}
      </ul>
      <div className="ui-panel__hint">
        审计表由 Command Gateway 落库，含审批哈希与脱敏输出。「缓存」表示该次未真实请求数据源，复用了本会话同参数的只读结果。
      </div>
    </div>
  )
}

/** 会话产物 */
export function ArtifactsPanel({ sessionId }: { sessionId: string }) {
  const [artifacts, setArtifacts] = useState<Artifact[] | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)
    listArtifacts(sessionId)
      .then((res) => {
        if (active) setArtifacts(res?.artifacts ?? [])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [sessionId])

  const handleDelete = async (id: string) => {
    await deleteArtifact(id)
    setArtifacts((prev) => (prev ? prev.filter((a) => a.id !== id) : prev))
  }

  if (loading) return <div className="ui-panel"><div className="ui-panel__loading">加载会话产物…</div></div>
  const items = artifacts ?? []
  if (items.length === 0) {
    return (
      <div className="ui-panel">
        <div className="ui-panel__section-title">会话产物</div>
        <Empty icon="📦" message="暂无产物，技能执行生成的文件会出现在这里" />
      </div>
    )
  }

  return (
    <div className="ui-panel">
      <div className="ui-panel__section-title">会话产物（{items.length}）</div>
      <ul className="ui-artifacts">
        {items.map((a) => (
          <li key={a.id} className="ui-artifacts__item">
            <span className="ui-artifacts__icon">{a.kind === 'diagram' ? '📐' : '📄'}</span>
            <span className="ui-artifacts__name" title={a.name}>{a.name}</span>
            <span className="ui-artifacts__meta">{new Date(a.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
            <a className="ui-artifacts__action" href={artifactDownloadUrl(a.id)} target="_blank" rel="noreferrer" title="下载">
              下载
            </a>
            <button type="button" className="ui-artifacts__action ui-artifacts__action--danger" onClick={() => void handleDelete(a.id)} title="删除">
              删除
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

export type MetricKpi = {
  label: string
  /** 卡片里显示的紧凑值，保证默认不被截断 */
  value: string
  /** 悬浮 / 聚焦时给出的完整值 */
  title: string
}

/** 指标卡数据（纯计算，便于单测）：紧凑值 + 完整值成对给出。 */
export function buildMetricKpis(session: AgentSession, usage: SessionUsage | null): MetricKpi[] {
  const calls = session.executedToolCalls ?? []
  const failed = calls.filter((c) => c.result && c.result.success === false).length
  const avgMs = calls.length
    ? Math.round(calls.reduce((sum, c) => sum + (c.result?.durationMs ?? 0), 0) / calls.length)
    : 0

  return [
    {
      label: '推理迭代',
      value: `${session.iteration}/${session.maxIterations}`,
      title: `${session.iteration} / ${session.maxIterations} 轮`,
    },
    { label: '工具调用', value: String(calls.length), title: `${calls.length} 次工具调用` },
    {
      label: '总 token',
      value: usage ? compactNumber(usage.totalTokens) : '—',
      title: usage ? `${exactNumber(usage.totalTokens)} tokens` : '暂无用量数据',
    },
    {
      label: '估算费用',
      value: usage ? compactCost(usage.cost) : '—',
      title: usage ? `${exactCost(usage.cost)}（按配置单价估算）` : '暂无用量数据',
    },
    {
      label: '平均耗时',
      value: compactDuration(avgMs),
      title: calls.length ? `${avgMs} ms（${calls.length} 次调用的平均值）` : '尚无工具调用',
    },
    { label: '失败调用', value: String(failed), title: `${failed} 次失败` },
  ]
}

/** 会话指标：token/费用/耗时 + 工具调用风险分布（数据来自 /usage 与审计上下文，不编造） */
export function MetricsPanel({ session }: { session: AgentSession }) {
  const [usage, setUsage] = useState<SessionUsage | null>(null)

  useEffect(() => {
    let active = true
    fetchSessionUsage(session.id).then((res) => {
      if (active && res) setUsage(res)
    })
    return () => {
      active = false
    }
  }, [session.id])

  const calls = session.executedToolCalls ?? []
  const byRisk = calls.reduce<Record<string, number>>((acc, call) => {
    const level = ((call as any).risk?.level as string) ?? 'readonly'
    acc[level] = (acc[level] ?? 0) + 1
    return acc
  }, {})
  const total = calls.length || 1
  const kpis = buildMetricKpis(session, usage)

  // 「对象 / 技能 / 最高风险」原在追踪面板底部，改造后迁到这里：
  // 它们是汇总统计，不该占用追踪面板的黄金位置。
  const skills = Array.from(new Set(calls.map((call) => call.skill).filter(Boolean)))
  const highestRisk = calls.reduce((acc, call) => {
    const level = ((call as any).risk?.level as string) ?? 'readonly'
    return Math.max(acc, RISK_ORDER.indexOf(level))
  }, 0)

  return (
    <div className="ui-panel">
      <div className="ui-panel__section-title">会话画像</div>
      <div className="ui-panel__facts">
        <div className="ui-panel__fact">
          <span>对象</span>
          <b>{session.subject ?? '—'}</b>
        </div>
        <div className="ui-panel__fact">
          <span>技能</span>
          <b>{skills.length > 0 ? skills.join(' / ') : '—'}</b>
        </div>
        <div className="ui-panel__fact">
          <span>最高风险</span>
          <b>{highestRisk > 0 ? RISK_ORDER[highestRisk] : '只读'}</b>
        </div>
      </div>

      <div className="ui-panel__section-title">会话指标</div>
      <div className="ui-metrics">
        {kpis.map((kpi) => (
          <div
            key={kpi.label}
            className="ui-metrics__kpi"
            title={`${kpi.label}：${kpi.title}`}
            aria-label={`${kpi.label}：${kpi.title}`}
            tabIndex={0}
          >
            <span className={`ui-metrics__value${kpi.value.length > 6 ? ' ui-metrics__value--long' : ''}`}>
              {kpi.value}
            </span>
            <span className="ui-metrics__label">{kpi.label}</span>
          </div>
        ))}
      </div>

      <div className="ui-panel__section-title">工具调用风险分布</div>
      {calls.length === 0 ? (
        <Empty icon="📊" message="尚未产生工具调用" />
      ) : (
        <ul className="ui-metrics__bars">
          {['readonly', 'low', 'medium', 'high', 'critical'].map((level) => {
            const count = byRisk[level] ?? 0
            if (count === 0) return null
            return (
              <li key={level} className="ui-metrics__bar-row">
                <span className={`risk-badge risk-badge--${level}`}>{level}</span>
                <span className="ui-metrics__bar">
                  <span className={`ui-metrics__bar-fill ui-metrics__bar-fill--${level}`} style={{ width: `${(count / total) * 100}%` }} />
                </span>
                <span className="ui-metrics__bar-count">{count}</span>
              </li>
            )
          })}
        </ul>
      )}
      <div className="ui-panel__hint">token 与费用来自 llm_calls 落库记录；风险分布取自 Command Gateway 的执行上下文。</div>
    </div>
  )
}

/** 能力面板：本会话激活的技能、已用工具、审批与白名单状态 */
export function CapabilitiesPanel({ session, allowlist }: { session: AgentSession; allowlist?: Set<string> }) {
  const calls = session.executedToolCalls ?? []
  const skillUsage = calls.reduce<Record<string, number>>((acc, call) => {
    acc[call.skill] = (acc[call.skill] ?? 0) + 1
    return acc
  }, {})
  const active = session.activeSkills ?? []

  return (
    <div className="ui-panel">
      <div className="ui-panel__section-title">本轮激活技能（{active.length}）</div>
      {active.length === 0 ? (
        <div className="ui-panel__hint">尚未匹配到 SKILL.md 知识包；技能按 query 相关性自动激活。</div>
      ) : (
        <div className="ui-chips">
          {active.map((name) => (
            <span key={name} className="ui-chip">
              {name}
            </span>
          ))}
        </div>
      )}

      <div className="ui-panel__section-title">已调用技能</div>
      {Object.keys(skillUsage).length === 0 ? (
        <Empty icon="🧩" message="本次会话尚未调用工具" />
      ) : (
        <ul className="ui-caps">
          {Object.entries(skillUsage)
            .sort((a, b) => b[1] - a[1])
            .map(([skill, count]) => (
              <li key={skill} className="ui-caps__row">
                <code className="ui-caps__name">{skill}</code>
                <span className="ui-caps__count">{count} 次</span>
              </li>
            ))}
        </ul>
      )}

      <div className="ui-panel__section-title">会话白名单（{allowlist?.size ?? 0}）</div>
      {!allowlist || allowlist.size === 0 ? (
        <div className="ui-panel__hint">仅 medium 风险工具可加入白名单；critical 变更始终需要审批。</div>
      ) : (
        <div className="ui-chips">
          {[...allowlist].map((key) => (
            <span key={key} className="ui-chip ui-chip--success">
              {key}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
