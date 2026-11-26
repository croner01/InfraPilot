import { describe, expect, it } from 'vitest'
import { intentForTitle, toolNameFromTitle } from './tool-intent.js'

describe('tool-intent', () => {
  it('translates known tool signatures into intents', () => {
    expect(intentForTitle('k8s.list_pods()')).toBe('查看 Pod 列表')
    expect(intentForTitle('elk.search()')).toBe('检索日志')
    expect(intentForTitle('prom.prom_range_query()')).toBe('查询指标趋势')
  })

  it('returns null for unknown tools so the caller can fall back to the signature', () => {
    expect(intentForTitle('k8s.some_new_tool()')).toBeNull()
    expect(intentForTitle('not a tool title')).toBeNull()
  })

  it('extracts the bare tool name', () => {
    expect(toolNameFromTitle('k8s.list_pods()')).toBe('list_pods')
    expect(toolNameFromTitle('read_pod')).toBe('read_pod')
  })
})
