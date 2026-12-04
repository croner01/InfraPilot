import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('../../lib/api.js', () => ({
  listSkills: vi.fn().mockResolvedValue({
    skills: [
      { name: 'sre-systematic-debugging', description: '诊断方法论', enabled: true, references: [], scripts: [], assets: [] },
      { name: 'ceph-rbd', description: '存储排查', enabled: true, references: [], scripts: [], assets: [] },
      { name: 'disabled-skill', description: '已停用', enabled: false, references: [], scripts: [], assets: [] },
    ],
  }),
  listMcpServers: vi.fn().mockResolvedValue({ servers: [] }),
  updateMcpServers: vi.fn().mockResolvedValue({
    ok: true,
    servers: [{ name: 'filesystem', endpoint: 'http://127.0.0.1:8930', enabled: true, toolCount: 2, tools: ['fs__read_file'] }],
  }),
  refreshMcpServers: vi.fn(),
}))

import { SkillPicker } from './SkillPicker.js'
import { ExternalMcpSection } from './ExternalMcpSection.js'
import { updateMcpServers } from '../../lib/api.js'

describe('SkillPicker', () => {
  const notify = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the auto-match summary when nothing is pinned', () => {
    render(<SkillPicker value={[]} onChange={vi.fn()} notify={notify} />)
    expect(screen.getByText(/不指定（按指令自动匹配技能）/)).toBeInTheDocument()
  })

  it('lists only enabled skills and reports the toggle upward', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<SkillPicker value={[]} onChange={onChange} notify={notify} />)
    await user.click(screen.getByRole('button', { name: '选择技能' }))

    expect(await screen.findByText('sre-systematic-debugging')).toBeInTheDocument()
    // 停用的技能不该出现在可选列表里：选了也不会被注入，只会让人困惑
    expect(screen.queryByText('disabled-skill')).not.toBeInTheDocument()

    await user.click(screen.getByRole('checkbox', { name: 'ceph-rbd' }))
    expect(onChange).toHaveBeenCalledWith(['ceph-rbd'])
  })

  it('summarises the pinned names', () => {
    render(<SkillPicker value={['a-skill', 'b-skill']} onChange={vi.fn()} notify={notify} />)
    expect(screen.getByText(/已指定 2 个/)).toBeInTheDocument()
  })
})

describe('ExternalMcpSection', () => {
  const notify = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the empty state and explains the approval default', async () => {
    render(<ExternalMcpSection notify={notify} />)
    expect(await screen.findByText(/还没有接入任何外部 MCP 服务器/)).toBeInTheDocument()
    expect(screen.getByText(/每次调用都要审批/)).toBeInTheDocument()
  })

  it('saves the server list and splits the read-only tools input', async () => {
    const user = userEvent.setup()
    render(<ExternalMcpSection notify={notify} />)
    await user.click(await screen.findByRole('button', { name: /添加服务器/ }))

    await user.type(screen.getByPlaceholderText('如 filesystem'), 'filesystem')
    await user.type(screen.getByPlaceholderText(/10.0.0.8/), 'http://127.0.0.1:8930')
    await user.type(screen.getByPlaceholderText(/逗号分隔/), 'read_file, list_dir')
    await user.click(screen.getByRole('button', { name: '保存并重新发现' }))

    expect(updateMcpServers).toHaveBeenCalledWith(
      [
        {
          name: 'filesystem',
          endpoint: 'http://127.0.0.1:8930',
          enabled: true,
          description: '',
          readOnlyTools: ['read_file', 'list_dir'],
        },
      ],
      expect.any(Function),
    )
  })
})
