import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { EvidenceChips, ProcessDigest, ThinkCard, ToolCallCard, ToolGroupCard } from './ProcessSection.js'

describe('ThinkCard', () => {
  it('collapses finished reasoning by default and expands on click', async () => {
    render(<ThinkCard text="先确认 Pod 状态" />)
    expect(screen.getByText('思考过程')).toBeInTheDocument()
    expect(screen.queryByText('先确认 Pod 状态')).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: /思考过程/ }))
    expect(screen.getByText('先确认 Pod 状态')).toBeInTheDocument()
  })

  it('opens immediately when live', () => {
    render(<ThinkCard text="正在分析" live />)
    expect(screen.getByText('正在分析')).toBeInTheDocument()
    expect(screen.getByText(/实时/)).toBeInTheDocument()
  })

  it('keeps the final answer expanded and labels it', () => {
    render(<ThinkCard text="根因：内存不足" kind="answer" />)
    expect(screen.getByText('根因：内存不足')).toBeInTheDocument()
    expect(screen.getByText('分析结论')).toBeInTheDocument()
  })
})

describe('ToolCallCard', () => {
  const item = {
    key: 't1',
    icon: 'tool' as const,
    status: 'ok' as const,
    title: 'k8s.get_pod_status()',
    riskLevel: 'readonly',
    durationMs: 240,
    args: { name: 'order-api', namespace: 'default' },
    resultText: '{"restarts":6}',
    resultSummary: '重启 6',
  }

  it('leads with a human intent and keeps the signature as secondary text', () => {
    render(<ToolCallCard item={item} />)
    expect(screen.getByText('查看 Pod 状态')).toBeInTheDocument()
    expect(screen.getByText(/k8s\.get_pod_status/)).toBeInTheDocument()
    expect(screen.getByText(/name="order-api"/)).toBeInTheDocument()
    expect(screen.getByText('readonly')).toBeInTheDocument()
    expect(screen.getByText('240ms')).toBeInTheDocument()
  })

  it('shows a one-line summary and keeps raw output behind a toggle', async () => {
    render(<ToolCallCard item={item} />)
    // 摘要始终可见，原始 JSON 不占正文
    expect(screen.getByText('重启 6')).toBeInTheDocument()
    expect(screen.queryByText('入参')).not.toBeInTheDocument()
    expect(screen.queryByText(/restarts/)).not.toBeInTheDocument()
    // 点开后才能看到入参与原始返回
    await userEvent.setup().click(screen.getByRole('button', { name: /查看 Pod 状态/ }))
    expect(screen.getByText('入参')).toBeInTheDocument()
    expect(screen.getByText('原始返回')).toBeInTheDocument()
    expect(screen.getByText(/restarts/)).toBeInTheDocument()
  })

  it('expands failed calls by default so the error is not hidden', () => {
    render(<ToolCallCard item={{ ...item, status: 'fail', resultSummary: '节点 NotReady' }} />)
    expect(screen.getByText('原始返回 · 执行失败')).toBeInTheDocument()
    expect(screen.getByText('节点 NotReady')).toBeInTheDocument()
  })

  it('renders script args as real multi-line code instead of escaped JSON', async () => {
    const { container } = render(
      <ToolCallCard
        item={{
          ...item,
          args: { code: 'import os\n\nprint(os.getcwd())', language: 'python', timeout_ms: 5000 },
        }}
      />,
    )
    await userEvent.setup().click(screen.getByRole('button', { name: /查看 Pod 状态/ }))

    const script = container.querySelector('.ui-code__pre--python')
    expect(script?.textContent).toBe('import os\n\nprint(os.getcwd())')
    // 关键：不再是一整行 `\n` 转义
    expect(script?.textContent).not.toContain('\\n')
    expect(container.querySelector('.ui-code__lang')?.textContent).toBe('python')
    // 普通参数走键值表
    expect(screen.getByText('timeout_ms')).toBeInTheDocument()
    expect(screen.getByText('5000')).toBeInTheDocument()
  })

  it('collapses a long output block and expands it on demand', async () => {
    const long = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n')
    render(
      <ToolCallCard
        item={{
          ...item,
          resultBlocks: [{ kind: 'text', label: '输出', text: long, language: 'text', defaultCollapsed: true }],
        }}
      />,
    )
    await userEvent.setup().click(screen.getByRole('button', { name: /查看 Pod 状态/ }))
    expect(screen.getByText(/已折叠 26 行/)).toBeInTheDocument()
    expect(screen.queryByText(/line 39/)).not.toBeInTheDocument()

    await userEvent.setup().click(screen.getByRole('button', { name: '展开代码' }))
    expect(screen.getByText(/line 39/)).toBeInTheDocument()
    expect(screen.queryByText(/已折叠/)).not.toBeInTheDocument()
  })

  it('falls back to the raw signature for unknown tools', () => {
    render(<ToolCallCard item={{ ...item, title: 'k8s.some_new_tool()' }} />)
    expect(screen.getByText(/k8s\.some_new_tool/)).toBeInTheDocument()
  })

  it('renders the command block only when a shell command really ran', async () => {
    const { unmount } = render(
      <ToolCallCard item={{ ...item, status: 'fail', commands: ['node-1 $ df -h', 'cat /etc/hosts'] }} />,
    )
    // 折叠态只留一个 `$` 提示，命令内容不占正文
    expect(screen.getByText('$')).toBeInTheDocument()
    expect(screen.getByText('实际命令（已脱敏）')).toBeInTheDocument()
    expect(screen.getByText(/node-1 \$ df -h/)).toBeInTheDocument()
    unmount()

    // 没有执行 shell（K8s/Prometheus 这类）时整块不出现
    render(<ToolCallCard item={item} />)
    expect(screen.queryByText('$')).not.toBeInTheDocument()
    expect(screen.queryByText('实际命令（已脱敏）')).not.toBeInTheDocument()
  })

  it('copies the executed command and reports success', async () => {
    // 失败调用默认展开，命令块与复制按钮可直接操作
    render(<ToolCallCard item={{ ...item, status: 'fail', commands: ['df -h', 'free -m'] }} />)
    // user-event 会接管 navigator.clipboard，读回内容即可确认复制的是这两条命令
    await userEvent.setup().click(screen.getByRole('button', { name: '复制实际命令' }))
    expect(await navigator.clipboard.readText()).toBe('df -h\nfree -m')
    expect(await screen.findByText('已复制')).toBeInTheDocument()
  })
})

describe('ToolGroupCard', () => {
  it('summarizes consecutive readonly calls and starts collapsed', async () => {
    render(
      <ToolGroupCard
        group={{
          key: 'g1',
          isGroup: true,
          label: '批量采集',
          items: [
            { key: 'a', icon: 'tool', status: 'ok', title: 'elk.search()', durationMs: 512 },
            { key: 'b', icon: 'tool', status: 'ok', title: 'prom.prom_range_query()', durationMs: 178 },
          ],
        }}
      />,
    )
    expect(screen.getByText(/连续/)).toBeInTheDocument()
    expect(screen.getByText(/次只读调用已合并/)).toBeInTheDocument()
    expect(screen.getByText(/检索日志 · 查询指标趋势/)).toBeInTheDocument()
    const head = screen.getByRole('button', { name: /批量采集/ })
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(/elk\.search/)).not.toBeInTheDocument()
    await userEvent.setup().click(head)
    expect(head.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(/elk\.search/)).toBeInTheDocument()
    expect(screen.getByText(/prom\.prom_range_query/)).toBeInTheDocument()
  })
})

describe('ProcessDigest', () => {
  const items = [
    { key: 'a', icon: 'tool' as const, status: 'ok' as const, title: 'k8s.list_pods()', durationMs: 240 },
    { key: 'b', icon: 'tool' as const, status: 'ok' as const, title: 'elk.search()', durationMs: 512 },
  ]
  const evidence = [{ id: 'ev1', label: 'OOMKilled · exit 137' }]

  it('summarizes calls and evidence in one collapsed row', () => {
    render(<ProcessDigest items={items} evidence={evidence} />)
    const head = screen.getByRole('button', { name: /已完成 2 次调用/ })
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(head.textContent).toContain('1 条证据')
    expect(screen.getByText('OOMKilled · exit 137')).toBeInTheDocument()
    // 逐条调用默认不占正文
    expect(screen.queryByText(/k8s\.list_pods/)).not.toBeInTheDocument()
  })

  it('expands to every call and reports the clicked evidence id', async () => {
    const onEvidenceClick = vi.fn()
    const user = userEvent.setup()
    render(<ProcessDigest items={items} evidence={evidence} onEvidenceClick={onEvidenceClick} />)
    await user.click(screen.getByText('OOMKilled · exit 137'))
    expect(onEvidenceClick).toHaveBeenCalledWith('ev1')
    await user.click(screen.getByRole('button', { name: /已完成 2 次调用/ }))
    expect(screen.getByText(/k8s\.list_pods/)).toBeInTheDocument()
    expect(screen.getByText(/elk\.search/)).toBeInTheDocument()
  })
})

describe('EvidenceChips', () => {
  it('renders count and labels', () => {
    render(<EvidenceChips items={[{ id: 'e1', label: 'OOMKilled · exit 137' }]} />)
    expect(screen.getByText('OOMKilled · exit 137')).toBeInTheDocument()
    expect(screen.getByText('1', { selector: 'b' })).toBeInTheDocument()
  })
})
