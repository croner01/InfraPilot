/**
 * 「正文跟随最新」的状态机（纯函数，便于单测）。
 *
 * 设计约束（见 docs/ux-review-scroll-and-trace.md §1.3）：
 * - 只有一个滚动容器，禁止嵌套；
 * - 跟随用瞬时 scrollTop，不用 smooth（高频事件会把动画不断打断，停在半路）；
 * - 「用户上滑」必须由 scrollTop 真的变小来判定，内容变高不算；
 * - 暂停期间累计新内容条数，回到贴底即清零。
 */

/** 距底多少像素内算「贴底」 */
export const NEAR_BOTTOM_PX = 64
/** scrollTop 回退超过这个值才算用户主动上滑（过滤布局抖动） */
export const SCROLL_UP_INTENT_PX = 8

export interface FollowState {
  /** 是否跟随最新内容 */
  stuck: boolean
  /** 暂停期间累计的新内容条数 */
  newCount: number
}

export interface ScrollMetrics {
  scrollTop: number
  prevScrollTop: number
  /** scrollHeight - scrollTop - clientHeight */
  distance: number
  /** 当前新内容计数（会话内事件数/块数等单调递增量） */
  activity: number
  /** 暂停时的计数基线 */
  baseActivity: number
}

export const INITIAL_FOLLOW_STATE: FollowState = { stuck: true, newCount: 0 }

/** 距离底部还剩多少像素 */
export function distanceFromBottom(el: {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
}

export function isNearBottom(
  el: { scrollHeight: number; scrollTop: number; clientHeight: number },
  threshold = NEAR_BOTTOM_PX,
): boolean {
  return distanceFromBottom(el) <= threshold
}

/**
 * 处理一次 scroll 事件，返回下一个状态。
 *
 * - 贴底 → 恢复跟随、清空计数；
 * - 上滑超过阈值 → 暂停跟随，并把计数基线挪到当前 activity；
 * - 其余（内容变高导致的位移等）→ 状态不变。
 */
export function resolveScrollState(
  state: FollowState,
  metrics: ScrollMetrics,
  threshold = NEAR_BOTTOM_PX,
): FollowState {
  if (metrics.distance <= threshold) {
    return state.stuck && state.newCount === 0 ? state : { stuck: true, newCount: 0 }
  }
  if (metrics.scrollTop < metrics.prevScrollTop - SCROLL_UP_INTENT_PX) {
    return { stuck: false, newCount: 0 }
  }
  return state
}

/**
 * 处理一次「新内容到达」，返回下一个状态与暂停基线。
 *
 * 贴底时由调用方负责把视口钉到底部；暂停时只累加计数，不动视口。
 */
export function resolveActivityState(
  state: FollowState,
  params: { activity: number; baseActivity: number },
): FollowState {
  if (state.stuck) return state.newCount === 0 ? state : { stuck: true, newCount: 0 }
  const delta = Math.max(0, params.activity - params.baseActivity)
  return delta === state.newCount ? state : { stuck: false, newCount: delta }
}

/** 浮标文案：0 条时只提示「回到最新」 */
export function jumpLabel(newCount: number): string {
  return newCount > 0 ? `回到最新 · ${newCount} 条新内容` : '回到最新'
}
