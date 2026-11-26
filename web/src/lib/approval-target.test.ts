import { describe, it, expect } from 'vitest'
import { pickApprovalTarget } from './approval-target.js'
import type { AgentSession } from './types.js'

function session(id: string, pending: number, updatedAt: string): AgentSession {
  return {
    id,
    title: id,
    status: 'awaiting_approval',
    createdAt: updatedAt,
    updatedAt,
    plan: [],
    evidence: [],
    pendingToolCalls: new Array(pending),
    executedToolCalls: [],
    iteration: 0,
    maxIterations: 20,
  }
}

describe('pickApprovalTarget', () => {
  const older = session('older', 1, '2026-11-20T10:00:00Z')
  const newer = session('newer', 2, '2026-11-26T09:00:00Z')
  const idle = session('idle', 0, '2026-11-26T12:00:00Z')

  it('returns null when nothing is pending', () => {
    expect(pickApprovalTarget([idle], 'idle')).toBeNull()
    expect(pickApprovalTarget([], null)).toBeNull()
  })

  it('stays on the current session when it is itself awaiting approval', () => {
    expect(pickApprovalTarget([newer, older], 'older')?.id).toBe('older')
  })

  it('jumps to the most recently updated pending session otherwise', () => {
    expect(pickApprovalTarget([older, newer, idle], 'idle')?.id).toBe('newer')
    expect(pickApprovalTarget([older, newer, idle], null)?.id).toBe('newer')
  })

  it('never picks a session without pending calls even if it is the newest', () => {
    expect(pickApprovalTarget([older, idle], null)?.id).toBe('older')
  })
})
