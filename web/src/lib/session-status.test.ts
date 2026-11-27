import { describe, expect, it } from 'vitest'
import { sessionStateClass, sessionStateLabel } from './session-status.js'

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
})
