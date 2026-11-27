import { describe, expect, it } from 'vitest'
import { sessionIdLabel, sessionStateClass, sessionStateLabel } from './session-status.js'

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
