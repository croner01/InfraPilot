import { describe, expect, it } from 'vitest'

import { auditArgsDigest } from './SessionPanels.js'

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
