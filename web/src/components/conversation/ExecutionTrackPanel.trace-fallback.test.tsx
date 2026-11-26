import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ExecutionTrackPanel } from './ExecutionTrackPanel.js'
import type { AgentSession, TimelineEvent } from '../../lib/types.js'

const ev = (id: string, type: string, payload: Record<string, unknown>, ts = '2026-11-26T06:00:00Z'): TimelineEvent => ({
  id,
  sessionId: 's1',
  type,
  timestamp: ts,
  payload,
})

const readonlySession: AgentSession = {
  id: 's1',
  title: '只读巡检',
  status: 'closed',
  createdAt: '2026-11-26T06:00:00Z',
  updatedAt: '2026-11-26T06:00:05Z',
  plan: [],
  evidence: [],
  pendingToolCalls: [],
  executedToolCalls: [],
  iteration: 2,
  maxIterations: 12,
  hypotheses: [],
}

const readonlyEvents: TimelineEvent[] = [
  ev('e1', 'user_message', { message: '巡检一下' }),
  ev('e2', 'tool_call_start', { toolCallId: 'c1', skill: 'k8s', tool: 'list_pods', risk: { level: 'readonly' } }),
  ev('e3', 'tool_call_result', { toolCallId: 'c1', skill: 'k8s', tool: 'list_pods', result: { success: true, durationMs: 120 } }),
  ev('e4', 'tool_call_start', { toolCallId: 'c2', skill: 'k8s', tool: 'list_nodes', risk: { level: 'readonly' } }),
  ev('e5', 'tool_call_result', { toolCallId: 'c2', skill: 'k8s', tool: 'list_nodes', result: { success: true, durationMs: 180 } }),
]

describe('ExecutionTrackPanel trace fallback', () => {
  it('falls back to 全部 when a read-only session has no key calls', () => {
    render(<ExecutionTrackPanel events={readonlyEvents} running={false} session={readonlySession} />)

    expect(screen.getByText('k8s.list_pods')).toBeInTheDocument()
    expect(screen.getByText('k8s.list_nodes')).toBeInTheDocument()
    expect(screen.queryByText('没有符合条件的调用')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '全部' })).toHaveAttribute('aria-selected', 'true')
  })
})
