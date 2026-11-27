import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ExecutionTrackPanel } from './ExecutionTrackPanel.js'
import type { AgentSession, TimelineEvent } from '../../lib/types.js'

const ev = (id: string, type: string, payload: Record<string, unknown>, ts = '2026-11-26T06:00:00Z'): TimelineEvent => ({
  id,
  sessionId: 's1',
  type,
  timestamp: ts,
  payload,
})

const session: AgentSession = {
  id: 's1',
  title: 'ceph 节点写满排查',
  status: 'concluded',
  createdAt: '2026-11-26T06:00:00Z',
  updatedAt: '2026-11-26T06:02:41Z',
  subject: 'ceph-mgr/node-3',
  plan: ['确认节点磁盘水位', '核对 ceph 健康状态', '给出清理方案'],
  evidence: [
    {
      id: 'ev-1',
      sourceSkill: 'linux',
      type: 'disk',
      content: {},
      confidence: 0.9,
      collectedAt: '2026-11-26T06:00:30Z',
      summary: '/var/lib/dump 占满根分区 97%',
    },
    {
      id: 'ev-2',
      sourceSkill: 'ceph',
      type: 'health',
      content: {},
      confidence: 0.6,
      collectedAt: '2026-11-26T06:01:00Z',
      summary: 'mgr 处于 error 状态',
    },
  ],
  pendingToolCalls: [],
  executedToolCalls: [],
  iteration: 4,
  maxIterations: 12,
  hypotheses: [
    { id: 'h1', statement: 'dump 目录增长耗尽根分区', status: 'confirmed', evidenceIds: ['ev-1'], toolCallIds: [], updatedAt: '' },
    { id: 'h2', statement: '节点内存压力导致 OOM', status: 'ruled_out', evidenceIds: ['ev-2'], toolCallIds: [], updatedAt: '' },
  ],
  rootCause: {
    summary: 'ceph-mgr 所在节点 /var/lib/dump 写满根分区，导致 mgr 无法写日志退出。',
    confidence: 0.92,
    evidenceChain: [
      { evidenceId: 'ev-1', role: 'primary' },
      { evidenceId: 'ev-2', role: 'supporting' },
    ],
    alternativeHypotheses: ['节点内存压力'],
  },
}

const events: TimelineEvent[] = [
  ev('e1', 'user_message', { message: 'ceph 节点报警' }, '2026-11-26T06:00:00Z'),
  ev('e2', 'tool_call_start', { toolCallId: 'c1', skill: 'linux', tool: 'get_disk_usage', risk: { level: 'readonly' } }, '2026-11-26T06:00:20Z'),
  ev('e3', 'tool_call_result', { toolCallId: 'c1', skill: 'linux', tool: 'get_disk_usage', result: { success: true, durationMs: 420 } }, '2026-11-26T06:00:21Z'),
  ev('e4', 'evidence_added', { id: 'ev-1', summary: '/var/lib/dump 占满根分区 97%' }, '2026-11-26T06:00:22Z'),
  ev('e5', 'tool_call_start', { toolCallId: 'c2', skill: 'k8s', tool: 'top_pods', risk: { level: 'readonly' } }, '2026-11-26T06:00:30Z'),
  ev('e6', 'tool_call_result', { toolCallId: 'c2', skill: 'k8s', tool: 'top_pods', result: { success: false, durationMs: 3400, error: '节点 NotReady' } }, '2026-11-26T06:00:34Z'),
  ev('e7', 'tool_call_start', { toolCallId: 'c3', skill: 'k8s', tool: 'list_pods', risk: { level: 'readonly' } }, '2026-11-26T06:00:40Z'),
  ev('e8', 'tool_call_result', { toolCallId: 'c3', skill: 'k8s', tool: 'list_pods', result: { success: true, durationMs: 210 } }, '2026-11-26T06:00:41Z'),
  ev('e9', 'tool_call_start', { toolCallId: 'c4', skill: 'k8s', tool: 'delete_pod', risk: { level: 'high' } }, '2026-11-26T06:01:00Z'),
  ev('e10', 'tool_call_result', { toolCallId: 'c4', skill: 'k8s', tool: 'delete_pod', result: { success: true, durationMs: 180 } }, '2026-11-26T06:01:01Z'),
  ev('e11', 'assistant_message', { content: '【根因分析结论】dump 目录写满根分区' }, '2026-11-26T06:02:00Z'),
  ev('e12', 'rca_conclusion', { summary: 'dump 目录写满根分区' }, '2026-11-26T06:02:41Z'),
]

describe('ExecutionTrackPanel', () => {
  it('leads with the conclusion and keeps the status strip factual', () => {
    render(
      <ExecutionTrackPanel events={events} running={false} session={session} onOpenConclusion={() => {}} />,
    )
    expect(screen.getByText('关键结论')).toBeInTheDocument()
    // 结论全文只在正文出现一次，右栏只留入口与计数
    expect(screen.queryByText(/dump 写满根分区/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /查看正文结论/ })).toBeInTheDocument()
    expect(screen.getByText('92%')).toBeInTheDocument()
    // 已结束会话显示归档态，而不是暗示仍在进行的「执行中」
    expect(screen.getByText('已给出结论')).toBeInTheDocument()
    expect(screen.queryByText('执行中')).not.toBeInTheDocument()
  })

  it('renders hypotheses with status and expands their evidence', async () => {
    const user = userEvent.setup()
    render(<ExecutionTrackPanel events={events} running={false} session={session} />)
    expect(screen.getByText('假设（2）')).toBeInTheDocument()
    expect(screen.getByText('dump 目录增长耗尽根分区')).toBeInTheDocument()
    expect(screen.getByText('节点内存压力导致 OOM')).toBeInTheDocument()
    await user.click(screen.getByText('dump 目录增长耗尽根分区'))
    expect(screen.getByText('/var/lib/dump 占满根分区 97%')).toBeInTheDocument()
  })

  it('only shows key trace items by default and collapses the rest', async () => {
    const user = userEvent.setup()
    render(<ExecutionTrackPanel events={events} running={false} session={session} />)
    // 失败、变更、产出证据的调用默认可见
    expect(screen.getByText('k8s.top_pods')).toBeInTheDocument()
    expect(screen.getByText('k8s.delete_pod')).toBeInTheDocument()
    expect(screen.getByText('linux.get_disk_usage')).toBeInTheDocument()
    // 纯只读且无证据的调用收进计数行
    expect(screen.queryByText('k8s.list_pods')).not.toBeInTheDocument()
    expect(screen.getByText(/另有 1 次只读调用/)).toBeInTheDocument()
    await user.click(screen.getByText(/另有 1 次只读调用/))
    expect(screen.getByText('k8s.list_pods')).toBeInTheDocument()
  })

  it('filters the trace to failures only', async () => {
    const user = userEvent.setup()
    render(<ExecutionTrackPanel events={events} running={false} session={session} />)
    await user.click(screen.getByRole('tab', { name: /异常/ }))
    expect(screen.getByText('k8s.top_pods')).toBeInTheDocument()
    expect(screen.queryByText('linux.get_disk_usage')).not.toBeInTheDocument()
    expect(screen.getByText('节点 NotReady')).toBeInTheDocument()
  })

  it('collapses the thinking log once the run is over', async () => {
    const user = userEvent.setup()
    render(<ExecutionTrackPanel events={events} running={false} session={session} />)
    // 结束后默认折叠：正文不可见，但入口仍在
    expect(screen.queryByText('【根因分析结论】dump 目录写满根分区')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /思考记录/ }))
    expect(screen.getByText('【根因分析结论】dump 目录写满根分区')).toBeInTheDocument()
  })

  it('shows a liveness line with an abort entry when the run looks stalled', () => {
    const stale = [ev('s1', 'user_message', { message: '排查' }, new Date(Date.now() - 120_000).toISOString())]
    let aborted = false
    render(
      <ExecutionTrackPanel
        events={stale}
        running
        session={{ ...session, status: 'executing', rootCause: undefined }}
        onAbort={() => {
          aborted = true
        }}
      />,
    )
    expect(screen.getByText(/无新输出/)).toBeInTheDocument()
    screen.getByRole('button', { name: '结束会话' }).click()
    expect(aborted).toBe(true)
  })

  it('explains why the run stalled (no live turn + last event + failure)', () => {
    const stale = [ev('s1', 'user_message', { message: '排查' }, new Date(Date.now() - 2_400_000).toISOString())]
    render(
      <ExecutionTrackPanel
        events={stale}
        running
        session={{
          ...session,
          status: 'executing',
          rootCause: undefined,
          live: false,
          idleSeconds: 2380,
          lastEventType: 'tool_call_result',
          lastError: '结论生成失败：response_format 不可用',
        }}
      />,
    )
    expect(screen.getByText(/后端已无活动轮次/)).toBeInTheDocument()
    expect(screen.getByText(/tool_call_result/)).toBeInTheDocument()
    expect(screen.getByText(/结论生成失败/)).toBeInTheDocument()
  })

  it('does not claim a stall when the backend still has a live turn', () => {
    const stale = [ev('s1', 'user_message', { message: '排查' }, new Date(Date.now() - 120_000).toISOString())]
    render(
      <ExecutionTrackPanel
        events={stale}
        running
        session={{ ...session, status: 'executing', rootCause: undefined, live: true, lastEventType: 'tool_call_start' }}
      />,
    )
    expect(screen.getByText(/后端仍在执行/)).toBeInTheDocument()
  })

  it('lists the agent plan as a todo list when present', () => {
    render(<ExecutionTrackPanel events={events} running={false} session={session} />)
    expect(screen.getByText('Agent 待办（3）')).toBeInTheDocument()
    expect(screen.getByText('核对 ceph 健康状态')).toBeInTheDocument()
    // 有 plan 时不再重复渲染固定 4 步里程碑
    expect(screen.queryByText('执行里程碑')).not.toBeInTheDocument()
  })

  it('treats a long approval wait as waiting for a human, not as stalled', () => {
    const stale = [ev('s1', 'user_message', { message: '排查' }, new Date(Date.now() - 300_000).toISOString())]
    render(
      <ExecutionTrackPanel
        events={stale}
        running
        session={{ ...session, status: 'awaiting_approval', rootCause: undefined }}
        onAbort={() => {
          throw new Error('等待审批时不该出现中止入口')
        }}
      />,
    )
    expect(screen.getByText(/等待人工审批/)).toBeInTheDocument()
    expect(screen.queryByText(/无新输出/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '结束会话' })).not.toBeInTheDocument()
  })
})
