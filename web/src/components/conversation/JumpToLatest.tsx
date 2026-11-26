import { jumpLabel } from '../../lib/scroll-follow.js'
import './jump-to-latest.css'

/**
 * 「回到最新」浮标：跟随暂停时出现在正文右下角。
 *
 * 只显示跟随状态，不自己判断滚动 —— 是否浮出由 useStickToBottom 决定，
 * 这样按钮和滚动逻辑只有一份真相。
 */
export function JumpToLatest({ newCount, onClick }: { newCount: number; onClick: () => void }) {
  return (
    <button type="button" className="ui-jump-latest" onClick={onClick} title="回到最新内容">
      <span className="ui-jump-latest__icon" aria-hidden>
        ↓
      </span>
      <span className="ui-jump-latest__text">{jumpLabel(newCount)}</span>
      {newCount > 0 && <span className="ui-jump-latest__count">{newCount > 99 ? '99+' : newCount}</span>}
    </button>
  )
}
