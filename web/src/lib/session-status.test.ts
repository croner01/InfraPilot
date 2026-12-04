import { describe, expect, it } from 'vitest'
import {
  RUNNING_SESSION_STATUSES,
  countPendingApprovals,
  isEndedWithoutConclusion,
  sessionGroup,
  sessionIdLabel,
  sessionStateClass,
  sessionStateLabel,
} from './session-status.js'

describe('session state label', () => {
  it('keeps the normal wording for a healthy running session', () => {
    expect(sessionStateLabel({ status: 'executing', stalled: false })).toBe('执行中')
    expect(sessionStateClass({ status: 'executing', stalled: false })).toBe('status--executing')
  })

  it('says 已停滞 when the backend has no live turn (zombie session)', () => {
    expect(sessionStateLabel({ status: 'executing', stalled: true })).toBe('已停滞')
    expect(sessionStateClass({ status: 'executing', stalled: true })).toBe('status--warning')
  })

  it('never relabels a finished session as stalled', () => {
    expect(sessionStateLabel({ status: 'concluded', stalled: true })).toBe('已得出结论')
    expect(sessionStateLabel({ status: 'closed' })).toBe('已关闭')
  })

  it('labels a delivered general task as 已完成, not as a closed session', () => {
    // 通用任务（写文档/方案）正常结束时是 completed：有产出、但没有根因可读
    expect(sessionStateLabel({ status: 'completed' })).toBe('已完成')
    expect(sessionStateClass({ status: 'completed' })).toBe('status--success')
  })
})

describe('sessionIdLabel', () => {
  it('shows the first 8 chars of a uuid with a hash prefix', () => {
    expect(sessionIdLabel('3f2b9c81-1d4a-4f2e-9f00-6a7c8e5b1234')).toBe('#3f2b9c81')
  })

  it('keeps short ids intact instead of padding', () => {
    expect(sessionIdLabel('abc123')).toBe('#abc123')
  })

  it('honours a custom length and never exceeds the id', () => {
    expect(sessionIdLabel('abcdefghijkl', 4)).toBe('#abcd')
    expect(sessionIdLabel('ab', 8)).toBe('#ab')
  })

  it('falls back to a placeholder when the id is missing', () => {
    expect(sessionIdLabel(undefined)).toBe('#—')
    expect(sessionIdLabel('   ')).toBe('#—')
  })

  it('trims surrounding whitespace copied from logs', () => {
    expect(sessionIdLabel('  3f2b9c81-1d4a  ')).toBe('#3f2b9c81')
  })
})

describe('sessionGroup', () => {
  it('merges a concluded session into the ended group', () => {
    expect(sessionGroup('concluded')).toBe('ended')
  })

  it('merges an interrupted session into the same ended group', () => {
    expect(sessionGroup('closed')).toBe('ended')
  })

  it('merges a delivered general task into the same ended group', () => {
    expect(sessionGroup('completed')).toBe('ended')
  })

  it('keeps every in-flight status in the running group', () => {
    for (const status of RUNNING_SESSION_STATUSES) {
      expect(sessionGroup(status)).toBe('active')
    }
  })

  it('treats an unknown status as running rather than hiding it', () => {
    expect(sessionGroup('mystery' as never)).toBe('active')
  })
})

describe('isEndedWithoutConclusion', () => {
  it('flags closed sessions only — a concluded one has a root cause to read', () => {
    expect(isEndedWithoutConclusion('closed')).toBe(true)
    expect(isEndedWithoutConclusion('concluded')).toBe(false)
  })

  it('does not count a completed general task as "未出结论"', () => {
    // 写文档的会话本来就没有根因，不该被统计成"没走完"
    expect(isEndedWithoutConclusion('completed')).toBe(false)
  })
})

describe('countPendingApprovals', () => {
  it('counts pending calls of sessions still awaiting approval', () => {
    expect(
      countPendingApprovals([
        { status: 'awaiting_approval', pendingToolCalls: [{}, {}] },
        // 执行中的会话只是在把调用排进队列，还没到等人审批这一步，不该闪一个「1 待审批」
        { status: 'executing', pendingToolCalls: [{}] },
      ]),
    ).toBe(2)
  })

  it('ignores pending calls left on a concluded or closed session', () => {
    // 拒绝审批后会话已收敛，旧数据里残留的待审批不能再算进顶栏
    expect(
      countPendingApprovals([
        { status: 'closed', pendingToolCalls: [{}] },
        { status: 'concluded', pendingToolCalls: [{}] },
      ]),
    ).toBe(0)
  })

  it('tolerates sessions without a pendingToolCalls field', () => {
    expect(countPendingApprovals([{ status: 'awaiting_approval' }])).toBe(0)
  })
})
