import { useState } from 'react'
import type { ReactNode } from 'react'
import './right-panel.css'

export type PanelTab =
  | 'track'
  | 'evidence'
  | 'audit'
  | 'plan'
  | 'remediation'
  | 'artifacts'
  | 'metrics'
  | 'capabilities'

/**
 * 会话状态 → 打开会话时右栏默认展开哪一格。
 *
 * 只有「等待审批」需要抢占焦点：此刻用户要先看修复方案才能决定批不批；
 * 其余状态一律落到「追踪」（改造后结论与假设已置顶，运行中与已结束都适用）。
 */
export function defaultPanelForStatus(status: string | undefined): PanelTab {
  return status === 'awaiting_approval' ? 'remediation' : 'track'
}

/**
 * 面板顺序对齐主流 Agent 工作台（追踪 → 证据 → 产物 → 指标 → 能力 → 计划 → 修复 → 审计）：
 * 把「过程」放在最前、「证据/产物/指标」居中、「变更与审计」收尾，
 * 与右侧竖排图标栏的浏览动线一致。
 */
const tabs: { key: PanelTab; label: string; icon: ReactNode }[] = [
  { key: 'track', label: '追踪', icon: <IconTrack /> },
  { key: 'evidence', label: '证据', icon: <IconEvidence /> },
  { key: 'artifacts', label: '产物', icon: <IconArtifacts /> },
  { key: 'metrics', label: '指标', icon: <IconMetrics /> },
  { key: 'capabilities', label: '能力', icon: <IconCapabilities /> },
  { key: 'plan', label: '计划', icon: <IconPlan /> },
  { key: 'remediation', label: '修复', icon: <IconRemediation /> },
  { key: 'audit', label: '审计', icon: <IconAudit /> },
]

interface RightPanelProps {
  /** 执行跟踪（里程碑 + 思考流 + 思考记录），默认 Tab */
  track: ReactNode
  evidence: ReactNode
  audit?: ReactNode
  plan?: ReactNode
  remediation?: ReactNode
  artifacts?: ReactNode
  metrics?: ReactNode
  capabilities?: ReactNode
  /** 各 Tab 数量角标（如证据条数） */
  counts?: Partial<Record<PanelTab, number>>
  defaultTab?: PanelTab
  activeTab?: PanelTab
  onTabChange?: (tab: PanelTab) => void
  /** 受控折叠状态；不传时组件内部自管（兼容 stories/tests） */
  collapsed?: boolean
  onToggleCollapse?: () => void
}

export function RightPanel({
  track,
  evidence,
  audit,
  plan,
  remediation,
  artifacts,
  metrics,
  capabilities,
  counts,
  defaultTab = 'track',
  activeTab: controlledTab,
  onTabChange,
  collapsed: controlledCollapsed,
  onToggleCollapse,
}: RightPanelProps) {
  const [internalTab, setInternalTab] = useState<PanelTab>(defaultTab)
  const [internalCollapsed, setInternalCollapsed] = useState(false)
  const activeTab = controlledTab ?? internalTab
  const collapsed = controlledCollapsed ?? internalCollapsed

  const content: Record<PanelTab, ReactNode> = {
    track,
    evidence,
    audit: audit ?? null,
    plan: plan ?? null,
    remediation: remediation ?? null,
    artifacts: artifacts ?? null,
    metrics: metrics ?? null,
    capabilities: capabilities ?? null,
  }
  const visibleTabs = tabs
    .filter((t) => content[t.key] != null)
    .map((t) => ({ ...t, count: counts?.[t.key] }))
  const activeMeta = tabs.find((t) => t.key === activeTab) ?? tabs[0]

  const changeTab = (key: PanelTab) => {
    if (onTabChange) {
      onTabChange(key)
    } else {
      setInternalTab(key)
    }
  }

  const toggleCollapse = () => {
    if (onToggleCollapse) onToggleCollapse()
    else setInternalCollapsed((value) => !value)
  }

  return (
    <aside className={`ui-right-panel${collapsed ? ' ui-right-panel--collapsed' : ''}`}>
      {/* 折叠后右栏整体移出屏幕，这里提供一个始终可见的边缘把手用于恢复 */}
      {collapsed && (
        <button
          type="button"
          className="ui-right-panel__handle"
          onClick={toggleCollapse}
          title="展开上下文面板"
          aria-label="展开上下文面板"
        >
          <span className="ui-right-panel__handle-arrow">◂</span>
          <span className="ui-right-panel__handle-text">上下文</span>
        </button>
      )}
      <div className="ui-right-panel__head">
        <div className="ui-right-panel__heading">
          <span className="ui-right-panel__eyebrow">会话上下文</span>
          <strong className="ui-right-panel__title">{activeMeta.label}</strong>
        </div>
        <button
          type="button"
          className="ui-right-panel__collapse"
          onClick={toggleCollapse}
          title={collapsed ? '展开右栏' : '折叠右栏'}
          aria-label={collapsed ? '展开右栏' : '折叠右栏'}
        >
          {collapsed ? '«' : '»'}
        </button>
      </div>

      <div className="ui-right-panel__main">
        <div
          className="ui-right-panel__body"
          role="tabpanel"
          id={`panel-${activeTab}`}
          aria-labelledby={`tab-${activeTab}`}
        >
          {content[activeTab]}
        </div>
        <nav className="ui-rail" aria-label="会话上下文切换" role="tablist" aria-orientation="vertical">
          {visibleTabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              role="tab"
              id={`tab-${tab.key}`}
              aria-selected={tab.key === activeTab}
              aria-controls={`panel-${tab.key}`}
              className={`ui-rail__item${tab.key === activeTab ? ' ui-rail__item--active' : ''}`}
              onClick={() => changeTab(tab.key)}
              title={tab.label}
            >
              <span className="ui-rail__icon" aria-hidden>
                {tab.icon}
              </span>
              <span className="ui-rail__label">{tab.label}</span>
              {typeof tab.count === 'number' && tab.count > 0 ? (
                <span className="ui-rail__count">{tab.count > 99 ? '99+' : tab.count}</span>
              ) : null}
            </button>
          ))}
        </nav>
      </div>
    </aside>
  )
}

/* ---------------- 图标：统一 20px 线性描边，跟随 currentColor ---------------- */

const iconProps = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

function IconTrack() {
  return (
    <svg {...iconProps}>
      <path d="M3 12h4l2.5 7 4-14L16 12h5" />
    </svg>
  )
}

function IconEvidence() {
  return (
    <svg {...iconProps}>
      <path d="M8 4h9l3 3v13H8z" />
      <path d="M8 4H5a1 1 0 0 0-1 1v15h4" />
      <path d="M11 12h6M11 16h4" />
    </svg>
  )
}

function IconArtifacts() {
  return (
    <svg {...iconProps}>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M4 7.5l8 4.5 8-4.5M12 12v9" />
    </svg>
  )
}

function IconMetrics() {
  return (
    <svg {...iconProps}>
      <path d="M4 20V9M10 20V4M16 20v-7M22 20H2" />
    </svg>
  )
}

function IconCapabilities() {
  return (
    <svg {...iconProps}>
      <rect x="3" y="3" width="7" height="7" rx="1.6" />
      <rect x="14" y="3" width="7" height="7" rx="1.6" />
      <rect x="3" y="14" width="7" height="7" rx="1.6" />
      <path d="M14 17.5h7M17.5 14v7" />
    </svg>
  )
}

function IconPlan() {
  return (
    <svg {...iconProps}>
      <path d="M6 3v18M6 5h11l-1.6 3.5L17 12H6" />
    </svg>
  )
}

function IconRemediation() {
  return (
    <svg {...iconProps}>
      <path d="M14.7 6.3a4 4 0 0 0 5 5L21 21l-2 0-9.7-9.7a4 4 0 0 0-5-5z" />
      <path d="M4 4l3 3" />
    </svg>
  )
}

function IconAudit() {
  return (
    <svg {...iconProps}>
      <path d="M12 3l8 3v6c0 5-3.4 8.2-8 9-4.6-.8-8-4-8-9V6z" />
      <path d="M9 12l2 2 4-4" />
    </svg>
  )
}
