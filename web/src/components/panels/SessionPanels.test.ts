import { describe, expect, it } from 'vitest'

import { auditArgsDigest, buildMetricKpis } from './SessionPanels.js'

describe('auditArgsDigest', () => {
  it('shows the PromQL so identical-looking rows can be told apart', () => {
    expect(auditArgsDigest('{"query":"rate(http_requests_total[5m])"}')).toBe(
      'query=rate(http_requests_total[5m])',
    )
  })

  it('prefers namespace/name for resource calls', () => {
    expect(auditArgsDigest({ namespace: 'openstack', name: 'nova-api' })).toBe(
      'name=nova-api namespace=openstack',
    )
  })

  it('truncates very long values', () => {
    const digest = auditArgsDigest({ query: 'x'.repeat(200) })
    expect(digest.length).toBeLessThan(70)
    expect(digest.endsWith('…')).toBe(true)
  })

  it('returns empty string for unparsable or empty args', () => {
    expect(auditArgsDigest('not-json')).toBe('')
    expect(auditArgsDigest(null)).toBe('')
    expect(auditArgsDigest({})).toBe('')
  })
})

describe('buildMetricKpis', () => {
  const session = {
    id: 's1',
    title: '节点网卡链路中断',
    status: 'concluded',
    createdAt: '2026-11-27T03:00:00Z',
    updatedAt: '2026-11-27T03:10:00Z',
    incidentSummary: '',
    plan: [],
    evidence: [],
    pendingToolCalls: [],
    executedToolCalls: [
      { skill: 'k8s', tool: 'list_pods', args: {}, result: { success: true, durationMs: 400 } },
      { skill: 'prom', tool: 'instant_query', args: {}, result: { success: false, durationMs: 1200 } },
    ],
    iteration: 20,
    maxIterations: 20,
  } as unknown as Parameters<typeof buildMetricKpis>[0]

  it('keeps the value compact but the tooltip exact', () => {
    const kpis = buildMetricKpis(session, { totalTokens: 681_932, cost: 0.7512 } as never)
    const token = kpis.find((k) => k.label === '总 token')
    expect(token?.value).toBe('681.9k')
    expect(token?.title).toBe('681,932 tokens')

    const cost = kpis.find((k) => k.label === '估算费用')
    expect(cost?.value).toBe('¥0.751')
    expect(cost?.title).toContain('¥0.7512')
  })

  it('summarises calls, failures and average latency', () => {
    const kpis = buildMetricKpis(session, null)
    expect(kpis.find((k) => k.label === '工具调用')?.value).toBe('2')
    expect(kpis.find((k) => k.label === '失败调用')?.value).toBe('1')
    expect(kpis.find((k) => k.label === '平均耗时')?.value).toBe('800 ms')
    expect(kpis.find((k) => k.label === '总 token')?.value).toBe('—')
  })
})
