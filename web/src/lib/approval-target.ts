import type { AgentSession } from './types.js'

/**
 * 顶栏「待审批」应该打开哪条会话：
 * - 当前会话本身就在待审批之列 → 原地不动，不打断用户正在看的内容；
 * - 否则打开最近更新的那条待审批会话；
 * - 没有待审批会话 → null。
 * 其余待审批会话靠会话清单里的「等待审批」状态区分。
 */
export function pickApprovalTarget(sessions: AgentSession[], currentId: string | null): AgentSession | null {
  const pending = sessions.filter((s) => (s.pendingToolCalls?.length ?? 0) > 0)
  if (pending.length === 0) return null
  if (currentId) {
    const current = pending.find((s) => s.id === currentId)
    if (current) return current
  }
  return pending.reduce((latest, s) => (s.updatedAt > latest.updatedAt ? s : latest))
}
