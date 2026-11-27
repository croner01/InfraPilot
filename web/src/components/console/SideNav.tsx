import type { ReactNode } from 'react'
import type { ViewKey } from '../../lib/view.js'
import './sidenav.css'

interface NavItem {
  key: ViewKey
  label: string
  icon: ReactNode
  badge?: number
}

const workspaceNav: NavItem[] = [
  {
    key: 'gallery',
    label: '应用广场',
    icon: (
      <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3.5" y="3.5" width="7" height="7" rx="1.6" />
        <rect x="13.5" y="3.5" width="7" height="7" rx="1.6" />
        <rect x="3.5" y="13.5" width="7" height="7" rx="1.6" />
        <rect x="13.5" y="13.5" width="7" height="7" rx="1.6" />
      </svg>
    ),
  },
  {
    key: 'alerts',
    label: '告警中心',
    icon: (
      <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.7 21a2 2 0 0 1-3.4 0" />
      </svg>
    ),
  },
  {
    key: 'sessions',
    label: '诊断会话',
    icon: (
      <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
    ),
  },
  {
    key: 'datasources',
    label: '数据源',
    icon: <DatabaseIcon />,
  },
]

const resourceNav: NavItem[] = [
  { key: 'knowledge', label: '知识库', icon: <BookIcon /> },
  { key: 'topology', label: '服务拓扑', icon: <TopologyIcon /> },
  { key: 'skills', label: '技能管理', icon: <SkillsIcon /> },
  { key: 'usage', label: '用量统计', icon: <UsageIcon /> },
  { key: 'settings', label: '系统设置', icon: <SettingsIcon /> },
]

interface SideNavProps {
  activeView: ViewKey
  alertCount: number
  onNavigate: (view: ViewKey) => void
  /** 收起成图标窄栏，把横向空间让给对话区 */
  collapsed?: boolean
  onToggle?: (collapsed: boolean) => void
}

/** 左侧导航：只承载「工作台 / 资源」入口；会话清单由 SessionColumn 独立成列。 */
export function SideNav({
  activeView,
  alertCount,
  onNavigate,
  collapsed = false,
  onToggle,
}: SideNavProps) {
  const items = workspaceNav.map((item) => ({
    ...item,
    badge: item.key === 'alerts' ? alertCount : undefined,
  }))

  return (
    <aside
      className={`ui-sidenav${collapsed ? ' ui-sidenav--collapsed' : ''}`}
      aria-label="主导航"
    >
      <div className="ui-sidenav__group">工作区</div>
      {items.map((item) => (
        <NavButton
          key={item.key}
          item={item}
          active={activeView === item.key}
          collapsed={collapsed}
          onNavigate={onNavigate}
        />
      ))}
      <div className="ui-sidenav__group">资源</div>
      {resourceNav.map((item) => (
        <NavButton
          key={item.key}
          item={item}
          active={activeView === item.key}
          collapsed={collapsed}
          onNavigate={onNavigate}
        />
      ))}
      {/* 收起入口常驻在底部：即使导航只剩图标列，也始终能展开回来 */}
      <button
        type="button"
        className="ui-sidenav__toggle"
        onClick={() => onToggle?.(!collapsed)}
        title={collapsed ? '展开导航' : '收起导航'}
        aria-label={collapsed ? '展开导航' : '收起导航'}
        aria-expanded={!collapsed}
      >
        <span className="ui-sidenav__toggle-arrow">{collapsed ? '»' : '«'}</span>
        <span className="ui-sidenav__toggle-text">收起导航</span>
      </button>
    </aside>
  )
}

function NavButton({
  item,
  active,
  collapsed,
  onNavigate,
}: {
  item: NavItem
  active: boolean
  collapsed: boolean
  onNavigate: (view: ViewKey) => void
}) {
  return (
    <button
      type="button"
      className={`ui-nav-item${active ? ' ui-nav-item--active' : ''}`}
      onClick={() => onNavigate(item.key)}
      // 收起时文字不在视觉里，靠 title / aria-label 兜住可读性；角标数字也挪进 title
      title={
        collapsed
          ? `${item.label}${item.badge !== undefined && item.badge > 0 ? ` · ${item.badge}` : ''}`
          : undefined
      }
      aria-label={collapsed ? item.label : undefined}
    >
      {item.icon}
      <span className="ui-nav-item__label">{item.label}</span>
      {item.badge !== undefined &&
        item.badge > 0 &&
        // 60px 窄栏放不下数字气泡，会压住图标；收起态只留一个提示点，数字看 hover
        (collapsed ? (
          <span className="ui-nav-item__badge ui-nav-item__badge--dot" aria-hidden="true" />
        ) : (
          <span className="ui-nav-item__badge">{item.badge}</span>
        ))}
    </button>
  )
}

function BookIcon() {
  return (
    <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
    </svg>
  )
}

function DatabaseIcon() {
  return (
    <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
      <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
    </svg>
  )
}

function TopologyIcon() {
  return (
    <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1" />
    </svg>
  )
}

function SkillsIcon() {
  return (
    <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <rect x="14" y="14" width="7" height="7" rx="1" />
    </svg>
  )
}

function UsageIcon() {
  return (
    <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21.21 15.89A10 10 0 1 1 8 2.83" />
      <path d="M22 12A10 10 0 0 0 12 2v10z" />
    </svg>
  )
}

function SettingsIcon() {
  return (
    <svg className="ui-nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  )
}
