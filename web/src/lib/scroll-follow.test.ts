import { describe, expect, it } from 'vitest'
import {
  INITIAL_FOLLOW_STATE,
  distanceFromBottom,
  isNearBottom,
  jumpLabel,
  resolveActivityState,
  resolveScrollState,
} from './scroll-follow.js'

const metrics = (over: Partial<Parameters<typeof resolveScrollState>[1]> = {}) => ({
  scrollTop: 1000,
  prevScrollTop: 1000,
  distance: 0,
  activity: 0,
  baseActivity: 0,
  ...over,
})

describe('scroll-follow', () => {
  it('measures distance to bottom without going negative', () => {
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 400, clientHeight: 500 })).toBe(100)
    expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 500 })).toBe(0)
  })

  it('treats within-threshold as near bottom', () => {
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 400, clientHeight: 500 })).toBe(false)
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 460, clientHeight: 500 })).toBe(true)
  })

  it('keeps following while the viewport is at the bottom', () => {
    const next = resolveScrollState({ stuck: false, newCount: 4 }, metrics({ distance: 12 }))
    expect(next).toEqual({ stuck: true, newCount: 0 })
  })

  it('pauses following when the user really scrolls up', () => {
    const next = resolveScrollState(INITIAL_FOLLOW_STATE, metrics({ scrollTop: 900, prevScrollTop: 960, distance: 400 }))
    expect(next).toEqual({ stuck: false, newCount: 0 })
  })

  it('does not pause on tiny layout jitter', () => {
    const next = resolveScrollState(INITIAL_FOLLOW_STATE, metrics({ scrollTop: 995, prevScrollTop: 1000, distance: 300 }))
    expect(next).toBe(INITIAL_FOLLOW_STATE)
  })

  it('counts new content only while paused, from the pause baseline', () => {
    const paused = { stuck: false, newCount: 0 }
    expect(resolveActivityState(paused, { activity: 12, baseActivity: 10 })).toEqual({ stuck: false, newCount: 2 })
    // 贴底时永远清零，不累积
    expect(resolveActivityState({ stuck: true, newCount: 0 }, { activity: 99, baseActivity: 0 })).toEqual({
      stuck: true,
      newCount: 0,
    })
  })

  it('labels the jump button', () => {
    expect(jumpLabel(0)).toBe('回到最新')
    expect(jumpLabel(7)).toBe('回到最新 · 7 条新内容')
  })
})
