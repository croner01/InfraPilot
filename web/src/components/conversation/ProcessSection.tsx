import { useEffect, useRef, useState } from 'react'
import { Markdown } from '../ui/Markdown.js'
import { copyText } from '../../lib/clipboard.js'
import { intentForTitle, toolNameFromTitle } from '../../lib/tool-intent.js'
import { splitArgFields, type ToolResultBlock } from '../../lib/tool-output.js'
import { CodeBlock } from './CodeBlock.js'
import type { ThinkKind } from './thinking.js'
import './process-section.css'
import './process-digest.css'

export type ProcessItem = {
  key: string
  icon: 'tool' | 'result' | 'evidence' | 'plan' | 'status' | 'think'
  status?: 'ok' | 'fail' | 'running'
  title: string
  detail?: string
  time?: string
  /** 工具调用 ID，用于合并 start/result 事件 */
  toolCallId?: string
  /** 工具入参（展开查看） */
  args?: Record<string, unknown>
  /** 工具输出（展开查看：数据/stdout/错误） */
  resultText?: string
  /** 工具输出分层（输出 / 返回数据 / 错误），有它就优先于 resultText 渲染 */
  resultBlocks?: ToolResultBlock[]
  /** 工具输出摘要（L1，始终显示一行；原始返回折叠在 L2） */
  resultSummary?: string
  /** 本次真实执行过的 shell 命令（没有执行 shell 时为 undefined，界面不出现该块） */
  commands?: string[]
  /** 风险等级（readonly / low / medium / high / critical） */
  riskLevel?: string
  /** 耗时（毫秒） */
  durationMs?: number
  /** 思考段：是否为当前流式段 */
  thinkLive?: boolean
  /** 思考段类型：过程推理 / 最终答复 */
  thinkKind?: ThinkKind
}

/** 批量采集组：连续只读工具调用合并为一张可展开的组卡（Cortex 原型合并） */
export type ProcessGroup = {
  key: string
  isGroup: true
  label: string
  items: ProcessItem[]
}

export type ProcessEntry = ProcessItem | ProcessGroup

export type DigestEvidence = { id: string; label: string }

export function isProcessGroup(entry: ProcessEntry): entry is ProcessGroup {
  return (entry as ProcessGroup).isGroup === true
}

/**
 * 思考过程卡：紫色强调。
 * - 流式段（live）与最终答复（kind=answer）默认展开
 * - 过程推理（reasoning）完成后默认折叠，可手动展开（受控模式由父级决定）
 * - 折叠/展开使用 grid-template-rows 过渡；未打开过的段不渲染 Markdown，避免长会话开销
 */
export function ThinkCard({
  text,
  live = false,
  kind = 'reasoning',
  time,
  open,
  defaultOpen,
  onToggle,
}: {
  text: string
  live?: boolean
  kind?: ThinkKind
  time?: string
  open?: boolean
  defaultOpen?: boolean
  onToggle?: () => void
}) {
  const controlled = open !== undefined
  const initial = controlled ? Boolean(open) : Boolean(defaultOpen ?? (live || kind === 'answer'))
  const [internalOpen, setInternalOpen] = useState(initial)
  const [mounted, setMounted] = useState(initial)
  const isOpen = controlled ? Boolean(open) : internalOpen

  useEffect(() => {
    if (isOpen) setMounted(true)
  }, [isOpen])

  if (!text.trim()) return null

  const label = live ? '思考中…' : kind === 'answer' ? '分析结论' : '思考过程'
  const toggle = () => {
    if (controlled) onToggle?.()
    else setInternalOpen((value) => !value)
  }

  return (
    <div
      className={`ui-think-card${isOpen ? ' ui-think-card--open' : ''}${kind === 'answer' ? ' ui-think-card--answer' : ''}${live ? ' ui-think-card--live' : ''}`}
    >
      <button
        type="button"
        className="ui-think-card__head"
        aria-expanded={isOpen}
        aria-label={label}
        onClick={toggle}
      >
        <span className="ui-think-card__icon" aria-hidden>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3a6 6 0 0 0-9 9 5 5 0 0 0 2 8h1a2 2 0 0 0 4 0 2 2 0 0 1 4 0 2 2 0 0 0 4 0h1a5 5 0 0 0 2-8 6 6 0 0 0-9-9z" />
          </svg>
        </span>
        <span className="ui-think-card__label">{label}</span>
        {kind === 'answer' && !live && <span className="ui-think-card__badge">结论</span>}
        {time && <span className="ui-think-card__time">{time}</span>}
        <span className="ui-think-card__hint">{live ? '实时' : isOpen ? '点击收起' : '点击展开'} ▾</span>
      </button>
      {mounted && (
        <div className={`ui-think-card__collapse${isOpen ? ' ui-think-card__collapse--open' : ''}`}>
          <div className="ui-think-card__collapse-inner">
            <div className="ui-think-card__body">
              <div className="ui-think-card__text">
                <Markdown>{text}</Markdown>
                {live && <span className="ui-think-card__cursor" />}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** Cortex 风格工具卡：意图文案 + 次级函数签名 + 风险徽章 + 耗时，入参与结果默认展开 */
export function ToolCallCard({ item }: { item: ProcessItem }) {
  // 默认收起：一次只读调用只留一行「意图 + 耗时 + 摘要」，失败才自动展开
  const [expanded, setExpanded] = useState(item.status === 'fail')
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(copyTimer.current), [])
  const argFields = splitArgFields(item.args)
  const hasArgs = argFields.code.length + argFields.plain.length > 0
  // 只有后端真的执行过 shell 才会带 commands；没有就整块不渲染（不拼「等价命令」）
  const commands = item.commands && item.commands.length > 0 ? item.commands : undefined
  // 分层失败时（老数据只有 resultText）退化成一整块输出，保证不丢内容
  const blocks: ToolResultBlock[] =
    item.resultBlocks && item.resultBlocks.length > 0
      ? item.resultBlocks
      : item.resultText
        ? [{ kind: 'text', label: '输出', text: item.resultText, language: 'text', defaultCollapsed: false }]
        : []
  const hasBody = Boolean(hasArgs || blocks.length > 0 || commands)
  const argsInline = summarizeArgs(item.args)
  const name = item.title.replace(/\(\)$/, '')
  const intent = intentForTitle(item.title)
  const copyCommands = async () => {
    if (!commands) return
    const ok = await copyText(commands.join('\n'))
    setCopyState(ok ? 'copied' : 'failed')
    window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 1600)
  }

  return (
    <div className={`ui-toolcard ui-toolcard--${item.status ?? 'running'}`}>
      <div
        className={`ui-toolcard__row${hasBody ? ' ui-toolcard__row--clickable' : ''}`}
        role={hasBody ? 'button' : undefined}
        tabIndex={hasBody ? 0 : undefined}
        aria-expanded={hasBody ? expanded : undefined}
        onClick={() => hasBody && setExpanded((value) => !value)}
        onKeyDown={(event) => {
          if (hasBody && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault()
            setExpanded((value) => !value)
          }
        }}
      >
        <span className={`ui-toolcard__status ui-toolcard__status--${item.status ?? 'running'}`}>
          <StatusIcon status={item.status} />
        </span>
        <span className="ui-toolcard__kind">{item.icon === 'evidence' ? '证据' : '技能调用'}</span>
        <span className={intent ? 'ui-toolcard__intent' : 'ui-toolcard__name'}>
          {intent ?? name}
          {!intent && argsInline && <span className="args">({argsInline})</span>}
        </span>
        {intent && (
          <span className="ui-toolcard__signature">
            {name}
            {argsInline && `(${argsInline})`}
          </span>
        )}
        <span className="ui-toolcard__meta">
          {commands && (
            <span className="ui-toolcard__shell" title="本次确实执行了 shell 命令，展开可查看">
              $
            </span>
          )}
          {item.riskLevel && <span className={`ui-toolcard__badge ui-toolcard__badge--${item.riskLevel}`}>{item.riskLevel}</span>}
          {item.durationMs != null && <span>{item.durationMs}ms</span>}
          {item.detail && <span>{item.detail}</span>}
          {hasBody && <span className="ui-toolcard__caret">{expanded ? '▾' : '▸'}</span>}
        </span>
      </div>
      {item.resultSummary && (
        <div className={`ui-toolcard__summary${item.status === 'fail' ? ' ui-toolcard__summary--fail' : ''}`}>
          {item.resultSummary}
        </div>
      )}
      {expanded && hasBody && (
        <div className="ui-toolcard__body">
          {commands && (
            <div className="ui-toolcard__section">
              <div className="ui-toolcard__section-label ui-toolcard__section-label--row">
                <span>实际命令（已脱敏）</span>
                <button
                  type="button"
                  className={`ui-toolcard__copy${copyState === 'failed' ? ' ui-toolcard__copy--fail' : ''}`}
                  onClick={copyCommands}
                  aria-label="复制实际命令"
                >
                  {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
                </button>
              </div>
              <pre className="ui-toolcard__code ui-toolcard__code--command">{commands.join('\n')}</pre>
            </div>
          )}
          {hasArgs && (
            <div className="ui-toolcard__section">
              <div className="ui-toolcard__section-label">入参</div>
              <div className="ui-toolcard__stack">
                {argFields.code.map((field) => (
                  <CodeBlock
                    key={field.key}
                    label={field.key}
                    text={field.text}
                    language={field.language}
                    defaultCollapsed={field.text.split('\n').length > 24}
                  />
                ))}
                {argFields.plain.length > 0 && (
                  <dl className="ui-toolcard__kv">
                    {argFields.plain.map((field) => (
                      <div className="ui-toolcard__kv-row" key={field.key}>
                        <dt>{field.key}</dt>
                        <dd>{field.text === '' ? '—' : field.text}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            </div>
          )}
          {blocks.length > 0 && (
            <div className="ui-toolcard__section">
              <div className="ui-toolcard__section-label">
                原始返回{item.status === 'fail' ? ' · 执行失败' : ''}
              </div>
              <div className="ui-toolcard__stack">
                {blocks.map((block, index) => (
                  <CodeBlock
                    key={`${block.label}-${index}`}
                    label={block.label}
                    text={block.text}
                    language={block.language}
                    tone={block.kind === 'error' ? 'error' : undefined}
                    defaultCollapsed={block.defaultCollapsed}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/** 批量采集组卡：连续只读调用合并，展开后组内每张卡可独立查看 */
export function ToolGroupCard({ group }: { group: ProcessGroup }) {
  // 组卡也不能默认平铺：默认收起，展开才看组内逐条调用
  const [open, setOpen] = useState(false)
  const totalMs = group.items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0)
  const allOk = group.items.every((item) => item.status === 'ok')
  const intents = [...new Set(group.items.map((item) => intentForTitle(item.title) ?? toolNameFromTitle(item.title)))]

  return (
    <div className={`ui-toolgroup${open ? ' ui-toolgroup--open' : ''}`}>
      <button
        type="button"
        className="ui-toolgroup__head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`ui-toolcard__status ui-toolcard__status--${allOk ? 'ok' : 'running'}`}>
          <StatusIcon status={allOk ? 'ok' : 'running'} />
        </span>
        <span className="ui-toolcard__kind">批量采集</span>
        <span className="ui-toolgroup__title">
          连续 <b>{group.items.length}</b> 次只读调用已合并 · {intents.join(' · ')}
          {totalMs > 0 && ` · 共 ${totalMs}ms`}
        </span>
        <span className="ui-toolcard__meta">
          <span className="ui-toolcard__badge">readonly</span>
          <span className="ui-toolcard__caret">{open ? '▾' : '▸'}</span>
        </span>
      </button>
      {open && (
        <div className="ui-toolgroup__body">
          {group.items.map((item) => (
            <ToolCallCard key={item.key} item={item} />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 过程摘要：一轮诊断里的常规只读调用与证据收成一条，展开才看逐条调用。
 * 失败 / 变更类调用不进来（由 Conversation 单独渲染并默认展开），避免把风险藏起来。
 */
export function ProcessDigest({
  items,
  evidence = [],
  onEvidenceClick,
}: {
  items: ProcessItem[]
  evidence?: DigestEvidence[]
  onEvidenceClick?: (evidenceId?: string) => void
}) {
  const [open, setOpen] = useState(false)
  const totalMs = items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0)
  const allOk = items.every((item) => item.status === 'ok')
  const intents = [...new Set(items.map((item) => intentForTitle(item.title) ?? toolNameFromTitle(item.title)))]

  if (items.length === 0 && evidence.length === 0) return null

  return (
    <div className={`ui-process-digest${open ? ' ui-process-digest--open' : ''}`}>
      <button
        type="button"
        className="ui-process-digest__head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`ui-toolcard__status ui-toolcard__status--${allOk ? 'ok' : 'running'}`}>
          <StatusIcon status={allOk ? 'ok' : 'running'} />
        </span>
        <span className="ui-toolcard__kind">过程</span>
        <span className="ui-process-digest__title">
          已完成 <b>{items.length}</b> 次调用
          {evidence.length > 0 && (
            <>
              <span className="ui-process-digest__sep">·</span>
              <b>{evidence.length}</b> 条证据
            </>
          )}
          {totalMs > 0 && (
            <>
              <span className="ui-process-digest__sep">·</span>
              {fmtDuration(totalMs)}
            </>
          )}
        </span>
        <span className="ui-process-digest__intents">{intents.slice(0, 3).join(' · ')}</span>
        <span className="ui-toolcard__caret">{open ? '▾' : '▸'}</span>
      </button>

      {evidence.length > 0 && (
        <div className="ui-process-digest__evidence">
          {evidence.map((item) => (
            <button
              key={item.id}
              type="button"
              className="ui-evidence-chip ui-evidence-chip--link"
              title={`查看证据：${item.label}`}
              onClick={() => onEvidenceClick?.(item.id)}
            >
              <span className="ui-evidence-chip__dot" aria-hidden />
              {item.label}
            </button>
          ))}
        </div>
      )}

      {open && items.length > 0 && (
        <div className="ui-process-digest__body">
          {items.map((item) => (
            <ToolCallCard key={item.key} item={item} />
          ))}
        </div>
      )}
    </div>
  )
}

/** 里程碑进度线：“第 N 步 · 执行中” + 渐变进度条 */
export function ProgressLine({ label, percent }: { label: string; percent: number }) {
  return (
    <div className="ui-progress-line">
      <span className="ui-progress-line__label">
        <span className="ui-pulse-dot" />
        {label}
      </span>
      <span className="ui-progress-line__track">
        <span className="ui-progress-line__fill" style={{ width: `${Math.max(4, Math.min(100, percent))}%` }} />
      </span>
    </div>
  )
}

/** 证据 chips 行 */
export function EvidenceChips({ items }: { items: DigestEvidence[] }) {
  if (items.length === 0) return null
  return (
    <div className="ui-evidence-row">
      <span className="ui-evidence-chip ui-evidence-chip--count">
        📎 证据 <b>{items.length}</b> 条已沉淀
      </span>
      {items.map((item) => (
        <span key={item.id} className="ui-evidence-chip">
          {item.label}
        </span>
      ))}
    </div>
  )
}

function StatusIcon({ status }: { status?: ProcessItem['status'] }) {
  if (status === 'ok') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 6 9 17l-5-5" />
      </svg>
    )
  }
  if (status === 'fail') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 6 6 18M6 6l12 12" />
      </svg>
    )
  }
  return <span className="ui-toolcard__spinner" />
}

function fmtDuration(ms: number): string {
  const value = Math.max(0, ms)
  if (value < 1000) return `${Math.round(value)}ms`
  const total = Math.round(value / 1000)
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}m${String(seconds).padStart(2, '0')}s`
}

function summarizeArgs(args?: Record<string, unknown>): string | null {
  if (!args || Object.keys(args).length === 0) return null
  return Object.entries(args)
    .map(([key, value]) => {
      if (value === null || value === undefined) return `${key}=null`
      if (typeof value === 'string') {
        // 多行入参（脚本 / 清单）在标题行只报行数，正文里另起代码块
        const lines = value.split('\n').length
        if (lines > 1) return `${key}=…(${lines} 行)`
        const text = value.length > 42 ? `${value.slice(0, 42)}…` : value
        return `${key}="${text}"`
      }
      if (typeof value === 'object') {
        const text = JSON.stringify(value)
        return `${key}=${text.length > 42 ? `${text.slice(0, 42)}…` : text}`
      }
      return `${key}=${String(value)}`
    })
    .join(', ')
}
