import type { ReactNode } from 'react'
import { Button } from '../ui/Button.js'
import './topbar.css'

interface TopBarProps {
  connected: boolean
  pendingApprovals: number
  activeAlerts: number
  onNewSession: () => void
  /** 点「待审批」→ 打开待审批会话；不传则该标签只做展示 */
  onOpenApprovals?: () => void
  /** 点「活跃告警」→ 告警中心的待处理列表；不传则该标签只做展示 */
  onOpenAlerts?: () => void
  userMenu?: ReactNode
}

type PillTone = 'ok' | 'muted' | 'warn' | 'danger'

/**
 * 状态标签：给了 onClick 就渲染成 button（可点、可键盘聚焦），否则是纯展示的 span。
 * 连接状态永远是展示态；两个计数标签只有在有跳转目标时才是入口。
 */
function Pill({
  tone,
  onClick,
  title,
  children,
}: {
  tone: PillTone
  onClick?: () => void
  title?: string
  children: ReactNode
}) {
  const className = `ui-pill ui-pill--${tone}${onClick ? ' ui-pill--action' : ''}`
  if (!onClick) {
    return (
      <span className={className}>
        <span className="ui-pill__dot" />
        {children}
      </span>
    )
  }
  return (
    <button type="button" className={className} onClick={onClick} title={title}>
      <span className="ui-pill__dot" />
      {children}
    </button>
  )
}

export function TopBar({
  connected,
  pendingApprovals,
  activeAlerts,
  onNewSession,
  onOpenApprovals,
  onOpenAlerts,
  userMenu,
}: TopBarProps) {
  return (
    <header className="ui-topbar">
      <div className="ui-topbar__brand">
        <div className="ui-topbar__logo">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
          </svg>
        </div>
        <span className="ui-topbar__name">InfraPilot</span>
        <span className="ui-topbar__sub">AI SRE 智能运维</span>
      </div>
      <div className="ui-topbar__actions">
        <Pill tone={connected ? 'ok' : 'muted'}>{connected ? '实时连接' : '未连接'}</Pill>
        {pendingApprovals > 0 && (
          <Pill
            tone="warn"
            onClick={onOpenApprovals}
            title={onOpenApprovals ? '查看待审批的变更操作' : undefined}
          >
            {pendingApprovals} 待审批
          </Pill>
        )}
        {activeAlerts > 0 && (
          <Pill
            tone="danger"
            onClick={onOpenAlerts}
            title={onOpenAlerts ? '查看待处理告警' : undefined}
          >
            {activeAlerts} 活跃告警
          </Pill>
        )}
        <Button variant="primary" onClick={onNewSession}>
          + 新建会话
        </Button>
        {userMenu}
      </div>
    </header>
  )
}
