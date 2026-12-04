import { Fragment, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import type { SessionAttachment } from '../../lib/api.js'
import type { TimelineEvent } from '../../lib/types.js'
import { MessageUser } from './MessageUser.js'
import {
  ProcessDigest,
  ProgressLine,
  ThinkCard,
  ToolCallCard,
  type DigestEvidence,
  type ProcessItem,
} from './ProcessSection.js'
import { StreamStatusLine } from './StreamStatusLine.js'
import { classifyThinkKind, followupFlags } from './thinking.js'
import { summarizeToolResult } from '../../lib/tool-summary.js'
import './conversation.css'

const PROCESS_TYPES = new Set(['tool_call_start', 'tool_call_result', 'evidence_added', 'evidence_gap_probe'])
// 计划/状态等由右侧「执行跟踪」面板承载，不在对话流中重复展示
const SKIP_TYPES = new Set([
  'checkpoint_saved',
  'runner_resumed',
  'hypothesis_update',
  'plan_update',
  'status',
  'session_created',
  // 策略切换有自己的 pill，不在正文里再拉一条卡片
  'policy_update',
])

export interface ConversationProgress {
  step: number
  total: number
  label: string
  percent: number
}

interface ConversationProps {
  events: TimelineEvent[]
  /** 当前会话 id：附件下载要带 token 调接口 */
  sessionId?: string
  loading: boolean
  running?: boolean
  statusMessage?: string
  progress?: ConversationProgress | null
  /**
   * 结论卡：渲染在过程之后（分析结尾）—— 先看证据链、再看结论，符合排查时的阅读顺序。
   * 正文只在这一次给全文，过程与右栏都降级成摘要或跳转。
   */
  conclusion?: ReactNode
  renderSpecial: (event: TimelineEvent) => ReactNode
  chatEndRef: RefObject<HTMLDivElement | null>
  /** 唯一滚动容器的 ref（由 useStickToBottom 提供，跟随最新内容靠它） */
  scrollRef?: RefObject<HTMLDivElement | null>
  /** 内容容器 ref：高度变化（流式 token / 卡片展开）由 ResizeObserver 观察 */
  contentRef?: RefObject<HTMLDivElement | null>
  onScroll?: () => void
  /** 是否处于「跟随最新」状态：贴底时关闭浏览器原生滚动锚定，避免与程序滚动互拉 */
  followStuck?: boolean
  /** 点证据 → 右栏证据页签定位 */
  onEvidenceClick?: (evidenceId?: string) => void
}

type Entry =
  | { kind: 'process'; key: string; item: ProcessItem }
  | { kind: 'evidence'; key: string; label: string }
  | { kind: 'special'; key: string; node: ReactNode }
  /** 结论卡占位：渲染到「分析结论」正文原来的位置（而不是整块的末尾） */
  | { kind: 'conclusion'; key: string }

interface Block {
  key: string
  userMessage?: string
  userAttachments?: SessionAttachment[]
  userTs?: string
  agentTs?: string
  entries: Entry[]
  /** 已完成的思考段数量；下一个流式段的稳定 key 由它决定 */
  thinkCount: number
  /** 当前流式思考段的稳定 key（与完成后的 key 相同，便于复用 DOM） */
  liveThinkKey?: string
}

export function Conversation({
  events,
  sessionId,
  loading,
  running = false,
  statusMessage,
  progress,
  conclusion,
  renderSpecial,
  chatEndRef,
  scrollRef,
  contentRef,
  onScroll,
  followStuck,
  onEvidenceClick,
}: ConversationProps) {
  const { blocks, runningTool } = buildBlocks(events, renderSpecial)
  const statusText = runningTool ? `正在执行 ${runningTool}…` : (statusMessage ?? 'Agent 正在思考…')
  // 思考段展开态：默认「流式中 / 结论」展开，「过程推理」完成后折叠；用户手动操作优先并 pin 住
  const [thinkOverrides, setThinkOverrides] = useState<Record<string, boolean>>({})
  const isThinkOpen = (item: ProcessItem) =>
    thinkOverrides[item.key] ?? Boolean(item.thinkLive || item.thinkKind === 'answer')
  const toggleThink = (item: ProcessItem) =>
    setThinkOverrides((prev) => ({ ...prev, [item.key]: !isThinkOpen(item) }))
  const hasConclusion = Boolean(conclusion)
  const lastBlockKey = blocks.length > 0 ? blocks[blocks.length - 1].key : null

  return (
    <div
      className="ui-conversation"
      ref={scrollRef}
      onScroll={onScroll}
      data-follow={followStuck === undefined ? undefined : followStuck ? 'stick' : 'free'}
    >
      <div className="ui-conversation__inner" ref={contentRef}>
        {blocks.map((block) => {
          const showConclusion = hasConclusion && block.key === lastBlockKey
          if (block.entries.length === 0 && !showConclusion) return null
          return (
            <Fragment key={block.key}>
              {block.userMessage !== undefined && (
                <MessageUser
                  content={block.userMessage}
                  time={block.userTs ? formatClock(block.userTs) : undefined}
                  attachments={block.userAttachments}
                  sessionId={sessionId}
                />
              )}
              <div className="ui-agent-block">
                <div className="ui-agent-block__head">
                  <span className="ui-agent-avatar">IP</span>
                  <div>
                    <div className="ui-agent-block__name">InfraPilot Agent</div>
                    <div className="ui-agent-block__time">{blockTimeLabel(block, events)}</div>
                  </div>
                </div>
                {running && progress && (
                  <ProgressLine label={`第 ${progress.step} 步 · ${progress.label}`} percent={progress.percent} />
                )}
                {renderEntries(
                  block.entries,
                  isThinkOpen,
                  toggleThink,
                  hasConclusion,
                  onEvidenceClick,
                  showConclusion ? conclusion : null,
                )}
              </div>
            </Fragment>
          )
        })}
        {hasConclusion && !lastBlockKey && <div className="ui-agent-block__conclusion">{conclusion}</div>}
        {(loading || running) && <StreamStatusLine text={statusText} />}
        <div ref={chatEndRef} />
      </div>
    </div>
  )
}

/** 按事件顺序重建「用户消息 → Agent 输出块」的扁平结构（对齐 Cortex 原型） */
function buildBlocks(
  events: TimelineEvent[],
  renderSpecial: (event: TimelineEvent) => ReactNode,
): { blocks: Block[]; runningTool: string | null } {
  const blocks: Block[] = []
  const flags = followupFlags(events)
  let current: Block = { key: 'block-0', entries: [], thinkCount: 0 }
  const toolIndex = new Map<string, number>()
  let runningTool: string | null = null
  let blockSeq = 0

  const flush = () => {
    if (current.userMessage !== undefined || current.entries.length > 0) {
      blocks.push(current)
    }
  }

  const findThink = (key: string): Extract<Entry, { kind: 'process' }> | undefined => {
    for (const entry of current.entries) {
      if (entry.kind === 'process' && entry.item.key === key) return entry
    }
    return undefined
  }

  const mergeTool = (item: ProcessItem) => {
    const id = item.toolCallId
    const existing = id ? toolIndex.get(id) : undefined
    if (existing !== undefined) {
      const prev = current.entries[existing]
      if (prev && prev.kind === 'process') {
        const merged: ProcessItem = {
          ...prev.item,
          ...item,
          key: prev.item.key,
          title: prev.item.title,
          args: item.args ?? prev.item.args,
          riskLevel: item.riskLevel ?? prev.item.riskLevel,
        }
        current.entries[existing] = { kind: 'process', key: prev.key, item: merged }
        return
      }
    }
    if (id) toolIndex.set(id, current.entries.length)
    current.entries.push({ kind: 'process', key: item.key, item })
  }

  for (let idx = 0; idx < events.length; idx += 1) {
    const event = events[idx]
    if (SKIP_TYPES.has(event.type)) continue
    const p = event.payload || {}

    if (event.type === 'user_message') {
      flush()
      blockSeq += 1
      current = { key: `block-${blockSeq}-${event.id}`, entries: [], thinkCount: 0 }
      current.userMessage = String(p.message ?? p.content ?? '')
      current.userAttachments = Array.isArray(p.attachments) ? (p.attachments as SessionAttachment[]) : []
      current.userTs = event.timestamp
      toolIndex.clear()
      continue
    }

    if (current.agentTs === undefined) current.agentTs = event.timestamp

    if (event.type === 'assistant_delta') {
      // 同一段思考使用稳定 key：流式 → 完成时复用同一 DOM 节点，便于展开/折叠过渡
      const key = current.liveThinkKey ?? `think-${current.key}-${current.thinkCount}`
      current.liveThinkKey = key
      const piece = String(p.content ?? '')
      if (piece) {
        const entry = findThink(key)
        if (entry) {
          entry.item = { ...entry.item, detail: (entry.item.detail ?? '') + piece, thinkLive: true }
        } else {
          current.entries.push({
            kind: 'process',
            key,
            item: { key, icon: 'think', title: '思考过程', detail: piece, thinkLive: true },
          })
        }
      }
      continue
    }
    if (event.type === 'assistant_message') {
      const content = String(p.content ?? '')
      const key = current.liveThinkKey ?? `think-${current.key}-${current.thinkCount}`
      const entry = findThink(key)
      // assistant_message 是完整正文，优先于流式累积，避免丢帧造成残缺
      const text = (content.trim() || entry?.item.detail || '').trim()
      const kind = classifyThinkKind(text, flags[idx])
      if (entry) {
        entry.item = { ...entry.item, detail: text || entry.item.detail || '', thinkLive: false, thinkKind: kind }
      } else if (text) {
        current.entries.push({
          kind: 'process',
          key,
          item: { key, icon: 'think', title: '思考过程', detail: text, thinkKind: kind },
        })
      }
      current.thinkCount += 1
      current.liveThinkKey = undefined
      continue
    }
    if (PROCESS_TYPES.has(event.type)) {
      const item = toProcessItem(event)
      if (event.type === 'tool_call_start' || event.type === 'tool_call_result') {
        mergeTool(item)
        if (item.status === 'running') runningTool = item.title
      } else if (item.icon === 'evidence') {
        current.entries.push({ kind: 'evidence', key: event.id, label: String(p.summary ?? item.detail ?? '证据') })
      } else {
        current.entries.push({ kind: 'process', key: event.id, item })
      }
      continue
    }
    current.entries.push({ kind: 'special', key: event.id, node: <Fragment key={event.id}>{renderSpecial(event)}</Fragment> })
  }
  flush()
  return { blocks, runningTool }
}

/** 常规只读调用：完成且无风险升级，才允许收进过程摘要 */
function isRoutineCall(item: ProcessItem): boolean {
  return item.icon === 'tool' && item.status === 'ok' && (item.riskLevel ?? 'readonly') === 'readonly'
}

/**
 * 渲染块内条目。
 * 常规只读调用与证据先汇总成一条「过程摘要」，默认收起；失败 / 变更类调用单独渲染并默认展开。
 * 有根因结论卡时，最终的 assistant_message（同一份结论全文）不再重复展示，
 * 由结论卡占住它的位置：先读过程与证据，最后落到根因，而不是把结论甩在开头。
 */
function renderEntries(
  entries: Entry[],
  isThinkOpen: (item: ProcessItem) => boolean,
  onToggleThink: (item: ProcessItem) => void,
  hasConclusion: boolean,
  onEvidenceClick?: (evidenceId?: string) => void,
  conclusion?: ReactNode,
): ReactNode[] {
  const routine: ProcessItem[] = []
  const evidence: DigestEvidence[] = []
  const rest: Entry[] = []

  /** 结论卡落位：同一轮里多次出现「分析结论」时只保留最后一个，避免结论重复。 */
  const placeConclusion = (key: string) => {
    for (let i = rest.length - 1; i >= 0; i -= 1) {
      if (rest[i].kind === 'conclusion') rest.splice(i, 1)
    }
    rest.push({ kind: 'conclusion', key: `conclusion-${key}` })
  };

  for (const entry of entries) {
    if (entry.kind === 'evidence') {
      evidence.push({ id: entry.key, label: entry.label })
      continue
    }
    if (entry.kind === 'process') {
      const item = entry.item
      if (item.icon === 'think' && item.thinkKind === 'answer' && hasConclusion) {
        if (conclusion) placeConclusion(entry.key)
        continue
      }
      if (isRoutineCall(item)) {
        routine.push(item)
        continue
      }
    }
    rest.push(entry)
  }

  if (conclusion && !rest.some((entry) => entry.kind === 'conclusion')) {
    // 结构化结论没有对应的正文条目：落到块尾，但要排在「会话结束」这类终态标记之前
    let at = rest.length
    while (at > 0 && rest[at - 1].kind === 'special') at -= 1
    rest.splice(at, 0, { kind: 'conclusion', key: 'conclusion-end' })
  }

  const out: ReactNode[] = []
  if (routine.length > 0 || evidence.length > 0) {
    out.push(
      <ProcessDigest
        key="process-digest"
        items={routine}
        evidence={evidence}
        onEvidenceClick={onEvidenceClick}
      />,
    )
  }

  for (const entry of rest) {
    if (entry.kind === 'conclusion') {
      out.push(
        <div className="ui-agent-block__conclusion" key={entry.key}>
          {conclusion}
        </div>,
      )
      continue
    }
    if (entry.kind === 'special') {
      out.push(entry.node)
      continue
    }
    if (entry.kind === 'evidence') continue
    const item = entry.item
    if (item.icon === 'think') {
      out.push(
        <ThinkCard
          key={item.key}
          text={item.detail ?? ''}
          live={item.thinkLive}
          kind={item.thinkKind}
          open={isThinkOpen(item)}
          onToggle={() => onToggleThink(item)}
        />,
      )
      continue
    }
    if (item.icon === 'tool') {
      out.push(<ToolCallCard key={item.key} item={item} />)
    } else {
      out.push(<ProcessRow key={item.key} item={item} />)
    }
  }
  return out
}

function ProcessRow({ item }: { item: ProcessItem }) {
  return (
    <div className="ui-process-row">
      <span className="ui-process-row__icon">{item.icon === 'plan' ? '≡' : 'ⓘ'}</span>
      <span className="ui-process-row__title">{item.title}</span>
      {item.detail && <span className="ui-process-row__detail">{item.detail}</span>}
      {item.time && <span className="ui-process-row__time">{item.time}</span>}
    </div>
  )
}

function blockTimeLabel(block: Block, events: TimelineEvent[]): string {
  if (!block.agentTs) return ''
  const start = formatClock(block.agentTs)
  const last = events[events.length - 1]?.timestamp
  if (!last || last === block.agentTs) return start
  const elapsed = new Date(last).getTime() - new Date(block.agentTs).getTime()
  if (elapsed <= 0) return start
  return `${start} · 已运行 ${formatElapsed(elapsed)}`
}

function formatElapsed(ms: number): string {
  const total = Math.round(ms / 1000)
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes} 分 ${seconds} 秒`
}

/** 截断工具输出，避免超长结果撑爆卡片 */
function truncate(text: string, max = 2400): string {
  return text.length > max ? `${text.slice(0, max)}\n…（已截断，完整结果见证据链/审计）` : text
}

function resultToText(result: any): string | undefined {
  if (!result) return undefined
  const parts: string[] = []
  if (result.error) parts.push(`错误: ${result.error}`)
  if (result.stdout) parts.push(String(result.stdout))
  if (result.stderr) parts.push(`stderr: ${result.stderr}`)
  if (result.data !== undefined && result.data !== null) {
    try {
      parts.push(typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2))
    } catch {
      parts.push(String(result.data))
    }
  }
  if (parts.length === 0) parts.push(result.success ? '执行成功（无输出）' : '执行失败')
  return truncate(parts.join('\n'))
}

function toProcessItem(event: TimelineEvent): ProcessItem {
  const p = event.payload || {}
  switch (event.type) {
    case 'tool_call_start':
      return {
        key: event.id,
        icon: 'tool',
        status: 'running',
        toolCallId: String(p.toolCallId ?? event.id),
        title: `${p.skill}.${p.tool}()`,
        riskLevel: p.risk?.level,
        args: p.args,
        time: formatClock(event.timestamp),
      }
    case 'tool_call_result': {
      const ok = Boolean(p.result?.success)
      const summary = summarizeToolResult(p.result?.data ?? p.result?.stdout)
      return {
        key: event.id,
        icon: 'tool',
        status: ok ? 'ok' : 'fail',
        toolCallId: String(p.toolCallId ?? event.id),
        title: `${p.skill}.${p.tool}()`,
        durationMs: p.result?.durationMs != null ? Number(p.result.durationMs) : undefined,
        riskLevel: p.risk?.level,
        args: p.args,
        resultText: resultToText(p.result),
        resultSummary: summary?.headline,
        commands:
          Array.isArray(p.result?.commands) && p.result.commands.length > 0
            ? p.result.commands.map((line: unknown) => String(line))
            : undefined,
        time: formatClock(event.timestamp),
      }
    }
    case 'evidence_added':
      return {
        key: event.id,
        icon: 'evidence',
        title: '新增证据',
        detail: String(p.summary ?? ''),
        time: formatClock(event.timestamp),
      }
    case 'evidence_gap_probe':
      return {
        key: event.id,
        icon: 'status',
        title: '结论自检：置信度不足，追加一轮证据采集',
        detail: '将以新证据复核结论，不会重复已执行过的工具调用。',
        time: formatClock(event.timestamp),
      }
    case 'plan_update':
      return {
        key: event.id,
        icon: 'plan',
        title: '诊断计划更新',
        detail: Array.isArray(p.plan) ? p.plan.join(' → ') : undefined,
        time: formatClock(event.timestamp),
      }
    default:
      return {
        key: event.id,
        icon: 'status',
        title: '状态更新',
        detail: String(p.message ?? p.status ?? ''),
        time: formatClock(event.timestamp),
      }
  }
}

function formatClock(iso: string): string {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false })
}
