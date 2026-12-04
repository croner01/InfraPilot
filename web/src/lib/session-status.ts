import type { SessionStatus } from './types.js'

/** 会话状态中文标签（侧边会话列表与会话顶栏共用） */
export const sessionStatusText: Record<SessionStatus, string> = {
  intake: '接收中',
  planning: '分析规划',
  executing: '执行中',
  awaiting_approval: '等待审批',
  reflecting: '反思中',
  concluded: '已得出结论',
  remediating: '修复中',
  completed: '已完成',
  closed: '已关闭',
}

/** 会话状态配色修饰类（配合 .ui-status / .session-bar__status 使用） */
export const sessionStatusClass: Record<SessionStatus, string> = {
  intake: 'status--intake',
  planning: 'status--planning',
  executing: 'status--executing',
  awaiting_approval: 'status--warning',
  reflecting: 'status--planning',
  concluded: 'status--success',
  remediating: 'status--executing',
  completed: 'status--success',
  closed: 'status--closed',
}

/** 执行中的会话状态（列表项显示脉冲圆点、顶栏显示呼吸点） */
export const RUNNING_SESSION_STATUSES = new Set<SessionStatus>([
  'intake',
  'planning',
  'executing',
  'awaiting_approval',
  'reflecting',
  'remediating',
])

/**
 * 展示用状态：僵尸会话（stalled）不要再说「执行中」。
 * 后端 `status` 是业务状态，可能因收尾漏写而停在 executing；`stalled` 才代表真的没在跑。
 */
export function sessionStateLabel(session: { status: SessionStatus; stalled?: boolean }): string {
  if (session.stalled && RUNNING_SESSION_STATUSES.has(session.status)) return '已停滞'
  return sessionStatusText[session.status] ?? session.status
}

export function sessionStateClass(session: { status: SessionStatus; stalled?: boolean }): string {
  if (session.stalled && RUNNING_SESSION_STATUSES.has(session.status)) return 'status--warning'
  return sessionStatusClass[session.status] ?? ''
}


/**
 * 会话 ID 的短标签：后端 ID 是完整 UUID（36 字符），顶栏空间有限，
 * 只展示前 8 位（足以在会话列表里区分），完整值由 title / aria-label 提供。
 */
export function sessionIdLabel(id: string | null | undefined, length = 8): string {
  const raw = (id ?? '').trim()
  if (!raw) return '#—'
  const size = Math.max(1, Math.trunc(length))
  return `#${raw.slice(0, size)}`
}

/** 会话清单的两个分组：真正在跑的、已经结束的 */
export type SessionGroup = 'active' | 'ended'

/**
 * 状态 → 分组。
 *
 * `concluded`（出了根因结论）和 `closed`（中断 / 异常 / 审批超时，没有结论）都是终态：
 * 对使用者来说它们都是「这条路已经走完了」，放进同一段按时间排，不必再切一刀。
 * 两者的差别由条目上的状态胶囊（已得出结论 / 已关闭）表达，段标题再补一句未出结论的条数。
 *
 * 注意 `concluded` 并非永久终态 —— 用户再追问时后端会把 status 置回 planning/executing，
 * 会话会自动回到「进行中」。
 */
export function sessionGroup(status: SessionStatus): SessionGroup {
  return status === 'concluded' || status === 'completed' || status === 'closed' ? 'ended' : 'active'
}

/** 终态里「没出结论就结束」的那部分：用于段标题提示，提醒这类会话没有可读的根因 */
export function isEndedWithoutConclusion(status: SessionStatus): boolean {
  // completed 是通用任务的正常终点（本来就不该有根因），不算「未出结论」
  return status === 'closed'
}

/**
 * 顶栏「待审批」计数。
 *
 * 只数真的还停在 `awaiting_approval` 的会话：已结论 / 已关闭的会话即使身上还挂着
 * `pendingToolCalls`（旧数据，或审批被拒后没清干净），也不该继续提示有待审批 ——
 * 那张审批卡就算点下去，后端也只会以「会话已结束」拒掉。
 */
export function countPendingApprovals(
  sessions: Array<{ status: SessionStatus; pendingToolCalls?: unknown[] | null }>,
): number {
  return sessions.reduce(
    (count, session) =>
      session.status === 'awaiting_approval' ? count + (session.pendingToolCalls?.length ?? 0) : count,
    0,
  )
}
