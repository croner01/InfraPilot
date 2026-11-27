import { describe, expect, it } from 'vitest'
import { compactCost, compactDuration, compactNumber, exactCost, exactNumber } from './format.js'

describe('compactNumber', () => {
  it('keeps small counts as-is', () => {
    expect(compactNumber(47)).toBe('47')
    expect(compactNumber(822)).toBe('822')
  })

  it('shortens thousands and millions so the kpi card never truncates', () => {
    expect(compactNumber(681_932)).toBe('681.9k')
    expect(compactNumber(1000)).toBe('1k')
    expect(compactNumber(1_234_567)).toBe('1.2M')
  })

  it('falls back for non-finite input', () => {
    expect(compactNumber(Number.NaN)).toBe('—')
  })
})

describe('compactCost', () => {
  it('drops to three decimals under one yuan', () => {
    expect(compactCost(0.7512)).toBe('¥0.751')
    expect(compactCost(0)).toBe('¥0')
  })

  it('keeps two decimals for normal amounts and flags dust', () => {
    expect(compactCost(12.345)).toBe('¥12.35')
    expect(compactCost(0.0032)).toBe('<¥0.01')
  })

  it('exposes the exact value for tooltips', () => {
    expect(exactCost(0.7512)).toBe('¥0.7512')
  })
})

describe('compactDuration', () => {
  it('switches units as the average grows', () => {
    expect(compactDuration(822)).toBe('822 ms')
    expect(compactDuration(12_500)).toBe('12.5 s')
    expect(compactDuration(186_000)).toBe('3.1 min')
  })
})

describe('exactNumber', () => {
  it('groups digits for the tooltip', () => {
    expect(exactNumber(681_932)).toBe('681,932')
    expect(exactNumber(Number.NaN)).toBe('—')
  })
})
