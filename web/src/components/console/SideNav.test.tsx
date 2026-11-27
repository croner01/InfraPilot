import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SideNav } from './SideNav.js'

const baseProps = {
  activeView: 'alerts' as const,
  alertCount: 3,
  onNavigate: () => {},
}

describe('SideNav', () => {
  it('renders nav items with alert count badge', () => {
    render(<SideNav {...baseProps} />)
    expect(screen.getByText('告警中心')).toBeInTheDocument()
    expect(screen.getByText('诊断会话')).toBeInTheDocument()
    expect(screen.getByText('知识库')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
  })

  it('marks active view and navigates on click', async () => {
    const onNavigate = vi.fn()
    const user = userEvent.setup()
    render(<SideNav {...baseProps} activeView="sessions" onNavigate={onNavigate} />)
    expect(screen.getByText('诊断会话').parentElement?.className).toContain('active')
    await user.click(screen.getByText('知识库'))
    expect(onNavigate).toHaveBeenCalledWith('knowledge')
  })

  it('collapses into an icon rail and can be expanded back', async () => {
    const onToggle = vi.fn()
    const user = userEvent.setup()
    const { container } = render(<SideNav {...baseProps} collapsed onToggle={onToggle} />)
    expect(container.querySelector('.ui-sidenav--collapsed')).toBeTruthy()
    // 收起后文字靠 title / aria-label 兜底，图标仍在
    const alerts = screen.getByRole('button', { name: '告警中心' })
    expect(alerts.getAttribute('title')).toContain('告警中心')
    // 收起态用圆点提示，不再渲染会压住图标的数字气泡
    expect(alerts.querySelector('.ui-nav-item__badge--dot')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '展开导航' }))
    expect(onToggle).toHaveBeenCalledWith(false)
  })

  it('asks to collapse when expanded', async () => {
    const onToggle = vi.fn()
    const user = userEvent.setup()
    const { container } = render(<SideNav {...baseProps} onToggle={onToggle} />)
    expect(container.querySelector('.ui-sidenav--collapsed')).toBeNull()
    const toggle = screen.getByRole('button', { name: '收起导航' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await user.click(toggle)
    expect(onToggle).toHaveBeenCalledWith(true)
  })

  it('keeps the nav column free of the session list (它已独立成列)', () => {
    const { container } = render(<SideNav {...baseProps} activeView="sessions" />)
    expect(container.querySelector('.ui-session-list')).toBeNull()
  })
})
