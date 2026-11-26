import { describe, expect, it } from 'vitest'
import { summarizeToolResult } from './tool-summary.js'

describe('summarizeToolResult', () => {
  it('turns a pod list aggregate into a readable line', () => {
    expect(summarizeToolResult({ summary: { total: 18, running: 17, abnormal: 1 } })?.headline).toBe(
      '共 18 / 运行中 17 / 异常 1',
    )
  })

  it('describes prometheus matrix responses instead of dumping them', () => {
    const result = summarizeToolResult({ resultType: 'matrix', seriesCount: 1, result: [{ values: [[1, '2'], [2, '3']] }] })
    expect(result?.headline).toBe('1 条序列 · 2 个采样点')
  })

  it('summarizes flat metric objects', () => {
    expect(summarizeToolResult({ restarts: 6 })?.headline).toBe('重启 6')
  })

  it('summarizes search hits', () => {
    expect(summarizeToolResult({ hits: { total: { value: 123 } } })?.headline).toBe('命中 123 条')
  })

  it('falls back to field names for unknown shapes', () => {
    const result = summarizeToolResult({ foo: { nested: true }, bar: [1, 2, 3] })
    expect(result?.headline).toBe('返回 2 个字段')
    expect(result?.facts.map((f) => f.label)).toEqual(['foo', 'bar'])
  })

  it('keeps the first line of text output', () => {
    expect(summarizeToolResult('line one\nline two')?.headline).toBe('line one')
  })

  it('returns null for empty payloads', () => {
    expect(summarizeToolResult(null)).toBeNull()
    expect(summarizeToolResult(undefined)).toBeNull()
  })
})
