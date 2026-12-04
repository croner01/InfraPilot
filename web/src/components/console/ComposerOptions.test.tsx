import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ComposerOptions } from './ComposerOptions.js'
import type { SessionPolicy } from '../../lib/types.js'

const GROUPS = [
  {
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    isDefault: true,
    models: [
      { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', hint: '快 · 日常巡检' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', hint: '推理更强' },
    ],
  },
]

function setup(overrides: Partial<Parameters<typeof ComposerOptions>[0]> = {}) {
  const props = {
    policy: { approvalMode: 'confirm', scope: 'allow', model: null } as SessionPolicy,
    modelGroups: GROUPS,
    defaultModel: 'deepseek-v4-flash',
    allowEntries: [],
    onPolicyChange: vi.fn(),
    onRemoveAllow: vi.fn(),
    onOpenModelSettings: vi.fn(),
    ...overrides,
  }
  render(<ComposerOptions {...props} />)
  return props
}

describe('ComposerOptions', () => {
  it('shows the effective policy and model without opening anything', () => {
    setup()
    expect(screen.getByRole('button', { name: /审批 · 需确认/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /允许变更/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /deepseek-v4-flash/ })).toBeInTheDocument()
  })

  it('switches the approval mode and closes the popover', async () => {
    const user = userEvent.setup()
    const props = setup()

    await user.click(screen.getByRole('button', { name: /审批 · 需确认/ }))
    await user.click(screen.getByRole('button', { name: /严格/ }))

    expect(props.onPolicyChange).toHaveBeenCalledWith({ approvalMode: 'strict' })
    expect(screen.queryByRole('dialog', { name: '审批策略' })).not.toBeInTheDocument()
  })

  it('locks the session to read-only', async () => {
    const user = userEvent.setup()
    const props = setup()

    await user.click(screen.getByRole('button', { name: /允许变更/ }))
    await user.click(screen.getByRole('button', { name: /只读锁定/ }))

    expect(props.onPolicyChange).toHaveBeenCalledWith({ scope: 'readonly' })
  })

  it('picks a model from the provider list', async () => {
    const user = userEvent.setup()
    const props = setup()

    await user.click(screen.getByRole('button', { name: /deepseek-v4-flash/ }))
    expect(screen.getByText('DeepSeek')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /DeepSeek V4 Pro/ }))

    expect(props.onPolicyChange).toHaveBeenCalledWith({ model: 'deepseek-v4-pro' })
  })

  it('offers a way back to the system default once a model is pinned', async () => {
    const user = userEvent.setup()
    const props = setup({ policy: { approvalMode: 'confirm', scope: 'allow', model: 'deepseek-v4-pro' } })

    await user.click(screen.getByRole('button', { name: /deepseek-v4-pro/ }))
    await user.click(screen.getByRole('button', { name: /恢复跟随系统默认/ }))

    expect(props.onPolicyChange).toHaveBeenCalledWith({ model: null })
  })

  it('lists and removes session allowlist entries', async () => {
    const user = userEvent.setup()
    const props = setup({
      allowEntries: [{ skill: 'interpreter', tool: 'run_python', createdAt: '2026-11-27T00:00:00Z' }],
    })

    await user.click(screen.getByRole('button', { name: /审批 · 需确认/ }))
    expect(screen.getByText('interpreter.run_python')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '移除' }))

    expect(props.onRemoveAllow).toHaveBeenCalledWith('interpreter', 'run_python')
  })

  it('shows the task mode pill and locks the session to general', async () => {
    const user = userEvent.setup()
    const props = setup()

    // 未设置 taskMode 的老会话按 auto 展示
    await user.click(screen.getByRole('button', { name: /模式 · 自动/ }))
    expect(screen.getByRole('dialog', { name: '任务模式' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /^通用/ }))

    expect(props.onPolicyChange).toHaveBeenCalledWith({ taskMode: 'general' })
    expect(screen.queryByRole('dialog', { name: '任务模式' })).not.toBeInTheDocument()
  })
})
