import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TopBar } from './TopBar.js'

const noop = () => {}

describe('TopBar', () => {
  it('renders brand, connection and count pills', () => {
    render(<TopBar connected pendingApprovals={2} activeAlerts={3} onNewSession={noop} />)
    expect(screen.getByText('InfraPilot')).toBeInTheDocument()
    expect(screen.getByText('实时连接')).toBeInTheDocument()
    expect(screen.getByText('2 待审批')).toBeInTheDocument()
    expect(screen.getByText('3 活跃告警')).toBeInTheDocument()
  })

  it('hides zero-count pills and shows offline state', () => {
    render(<TopBar connected={false} pendingApprovals={0} activeAlerts={0} onNewSession={noop} />)
    expect(screen.getByText('未连接')).toBeInTheDocument()
    expect(screen.queryByText(/待审批/)).not.toBeInTheDocument()
    expect(screen.queryByText(/活跃告警/)).not.toBeInTheDocument()
  })

  it('fires onNewSession', async () => {
    const onNewSession = vi.fn()
    const user = userEvent.setup()
    render(<TopBar connected pendingApprovals={0} activeAlerts={0} onNewSession={onNewSession} />)
    await user.click(screen.getByRole('button', { name: /新建会话/ }))
    expect(onNewSession).toHaveBeenCalledTimes(1)
  })

  it('turns the count pills into navigation targets when handlers are given', async () => {
    const onOpenApprovals = vi.fn()
    const onOpenAlerts = vi.fn()
    const user = userEvent.setup()
    render(
      <TopBar
        connected={false}
        pendingApprovals={1}
        activeAlerts={5}
        onNewSession={noop}
        onOpenApprovals={onOpenApprovals}
        onOpenAlerts={onOpenAlerts}
      />,
    )
    await user.click(screen.getByRole('button', { name: '1 待审批' }))
    await user.click(screen.getByRole('button', { name: '5 活跃告警' }))
    expect(onOpenApprovals).toHaveBeenCalledTimes(1)
    expect(onOpenAlerts).toHaveBeenCalledTimes(1)
  })

  it('keeps pills as plain status text when there is nowhere to go', () => {
    render(<TopBar connected pendingApprovals={2} activeAlerts={3} onNewSession={noop} />)
    expect(screen.queryByRole('button', { name: /待审批|活跃告警/ })).not.toBeInTheDocument()
    expect(screen.getByText('2 待审批').tagName).toBe('SPAN')

    // 连接状态只是指示灯：哪怕给了跳转回调，也不该变成按钮
    const onOpen = vi.fn()
    render(
      <TopBar
        connected={false}
        pendingApprovals={0}
        activeAlerts={0}
        onNewSession={noop}
        onOpenApprovals={onOpen}
        onOpenAlerts={onOpen}
      />,
    )
    expect(screen.queryByRole('button', { name: /未连接|实时连接/ })).not.toBeInTheDocument()
  })
})
