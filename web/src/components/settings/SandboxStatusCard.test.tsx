import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('../../lib/api.js', () => ({
  fetchSandboxStatus: vi.fn(),
  probeSandbox: vi.fn(),
}))

import { SandboxStatusCard, describeSandbox } from './SandboxStatusCard.js'
import { fetchSandboxStatus, probeSandbox } from '../../lib/api.js'

const mockStatus = vi.mocked(fetchSandboxStatus)
const mockProbe = vi.mocked(probeSandbox)

const BASE = {
  enabled: true,
  image: 'hub.ecns.io/infrapilot/server:v3.5.0',
  namespace: 'infrapilot',
  limits: { cpu: '500m', memory: '512Mi' },
  isolationChecked: true,
  isolationCheckedAt: '2026-12-04T03:48:46.136Z',
}

describe('describeSandbox', () => {
  it('未启用时说明工具不出现，而不是假装正常', () => {
    const view = describeSandbox({ enabled: false })
    expect(view.tone).toBe('off')
    expect(view.state).toBe('未启用')
    expect(view.hint).toContain('sandbox.run')
  })

  it('实测断网才算已隔离', () => {
    const view = describeSandbox({ ...BASE, networkBlocked: true })
    expect(view.tone).toBe('ok')
    expect(view.state).toBe('已隔离')
  })

  it('实测能出网时必须直说未隔离，并交代兜底手段', () => {
    const view = describeSandbox({ ...BASE, networkBlocked: false })
    expect(view.tone).toBe('danger')
    expect(view.state).toContain('未隔离')
    expect(view.hint).toContain('NetworkPolicy')
    expect(view.hint).toContain('不等于网络隔离')
  })

  it('没测出结论时归为未探测，不冒充隔离', () => {
    const view = describeSandbox({ ...BASE, networkBlocked: null })
    expect(view.tone).toBe('unknown')
    expect(view.state).toBe('未探测')
  })
})

describe('SandboxStatusCard', () => {
  const notify = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('渲染实测结论与资源上限', async () => {
    mockStatus.mockResolvedValue({
      ...BASE,
      networkBlocked: false,
    } as never)

    render(<SandboxStatusCard notify={notify} />)

    expect(await screen.findByText('未隔离 · 可访问外网')).toBeInTheDocument()
    expect(screen.getByText(/命名空间 infrapilot/)).toBeInTheDocument()
    expect(screen.getByText(/500m CPU/)).toBeInTheDocument()
  })

  it('沙箱未启用时禁用探测按钮', async () => {
    mockStatus.mockResolvedValue({ enabled: false } as never)

    render(<SandboxStatusCard notify={notify} />)

    expect(await screen.findByText('未启用')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新探测' })).toBeDisabled()
  })

  it('重新探测后重新拉状态，并对未隔离给出错误提示', async () => {
    const user = userEvent.setup()
    mockStatus.mockResolvedValue({ ...BASE, networkBlocked: false } as never)
    mockProbe.mockResolvedValue({ networkBlocked: false } as never)

    render(<SandboxStatusCard notify={notify} />)
    await screen.findByText('未隔离 · 可访问外网')

    await user.click(screen.getByRole('button', { name: '重新探测' }))

    await waitFor(() => expect(mockProbe).toHaveBeenCalledTimes(1))
    // probe 只回隔离字段，卡片必须重拉 /status 才能拿到完整状态
    await waitFor(() => expect(mockStatus).toHaveBeenCalledTimes(2))
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('仍能访问外网'), 'error')
  })

  it('探测确认隔离时给成功提示', async () => {
    const user = userEvent.setup()
    mockStatus.mockResolvedValue({ ...BASE, networkBlocked: true } as never)
    mockProbe.mockResolvedValue({ networkBlocked: true } as never)

    render(<SandboxStatusCard notify={notify} />)
    await screen.findByText('已隔离')

    await user.click(screen.getByRole('button', { name: '重新探测' }))

    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('隔离已确认'), 'success'),
    )
  })
})
