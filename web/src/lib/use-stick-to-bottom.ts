import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  INITIAL_FOLLOW_STATE,
  NEAR_BOTTOM_PX,
  distanceFromBottom,
  resolveActivityState,
  resolveScrollState,
  type FollowState,
} from './scroll-follow.js'

interface UseStickToBottomOptions {
  /** 单调递增的内容计数（会话内事件数即可），用于统计暂停期间新增条数 */
  activity: number
  /** 切换会话时复位为「贴底」，不做动画、不显示浮标 */
  resetKey?: string | null
  threshold?: number
}

/**
 * 让对话正文始终停在最新一行，同时尊重用户向上翻阅的意图。
 *
 * 三件事必须同时做，缺一都会复现「卡在上面不动」或「想读上面被拽下来」：
 * 1. ResizeObserver 观察内容高度 —— 流式 token、卡片展开、图片回流都会改高度但
 *    不一定改事件数组，只靠依赖数组会漏；
 * 2. 瞬时 scrollTop（rAF 合并，一帧最多一次）—— smooth 会被高频事件反复打断；
 * 3. scrollTop 回退判定用户意图 —— 一旦上滑就暂停跟随并累计新内容条数。
 */
export function useStickToBottom({ activity, resetKey, threshold = NEAR_BOTTOM_PX }: UseStickToBottomOptions) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [state, setState] = useState<FollowState>(INITIAL_FOLLOW_STATE)

  const stateRef = useRef<FollowState>(INITIAL_FOLLOW_STATE)
  const lastTopRef = useRef(0)
  const activityRef = useRef(activity)
  const baseActivityRef = useRef(activity)
  const rafRef = useRef(0)

  activityRef.current = activity

  const commit = useCallback((next: FollowState) => {
    if (next.stuck === stateRef.current.stuck && next.newCount === stateRef.current.newCount) return
    stateRef.current = next
    setState(next)
  }, [])

  /** 瞬时贴底（rAF 合并，一帧最多一次） */
  const pin = useCallback(() => {
    if (rafRef.current) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0
      const el = scrollRef.current
      if (!el) return
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
    })
  }, [])

  /** 强制回到底部并恢复跟随（浮标点击） */
  const scrollToLatest = useCallback(() => {
    baseActivityRef.current = activityRef.current
    commit({ stuck: true, newCount: 0 })
    const el = scrollRef.current
    if (el) {
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
    }
  }, [commit])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const next = resolveScrollState(
      stateRef.current,
      {
        scrollTop: el.scrollTop,
        prevScrollTop: lastTopRef.current,
        distance: distanceFromBottom(el),
        activity: activityRef.current,
        baseActivity: baseActivityRef.current,
      },
      threshold,
    )
    lastTopRef.current = el.scrollTop
    if (!next.stuck && stateRef.current.stuck) {
      // 刚离开底部：以当前内容量为基线，之后新增的才算「新内容」
      baseActivityRef.current = activityRef.current
    }
    commit(next)
  }, [commit, threshold])

  // 内容高度变化（流式 / 卡片展开 / 图片回流）时跟随
  useEffect(() => {
    const content = contentRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (stateRef.current.stuck) pin()
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [pin])

  // 新内容到达
  useEffect(() => {
    if (stateRef.current.stuck) {
      pin()
      return
    }
    commit(resolveActivityState(stateRef.current, { activity, baseActivity: baseActivityRef.current }))
  }, [activity, commit, pin])

  // 切换会话：瞬移到底，不显示浮标
  useLayoutEffect(() => {
    baseActivityRef.current = activityRef.current
    stateRef.current = INITIAL_FOLLOW_STATE
    setState(INITIAL_FOLLOW_STATE)
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    lastTopRef.current = el.scrollTop
    // 首屏内容可能在本帧之后才排版完成，再补一帧
    const timer = window.setTimeout(() => {
      const node = scrollRef.current
      if (!node) return
      node.scrollTop = node.scrollHeight
      lastTopRef.current = node.scrollTop
    }, 0)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey])

  useEffect(() => () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
  }, [])

  return {
    /** 挂到唯一的滚动容器上 */
    scrollRef,
    /** 挂到随内容增高的内层容器上 */
    contentRef,
    stuck: state.stuck,
    newCount: state.newCount,
    handleScroll,
    scrollToLatest,
  }
}
