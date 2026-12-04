import { describe, expect, it } from 'vitest'
import { summarizeToolCall, summarizeToolResult } from './tool-summary.js'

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

describe('summarizeToolCall', () => {
  it('脚本类返回改用 stdout，而不是只有沙箱 ID 的 data', () => {
    const result = {
      stdout: '请求->响应时延 by 服务端口:\n 8070 p50=41ms',
      data: {
        ok: true,
        sandboxId: 'abc',
        workdir: '/app/data/sandbox/abc',
        exitCode: 0,
        timedOut: false,
        truncated: false,
        durationMs: 15037,
        files: [],
        stderr: '',
        stdout: '请求->响应时延 by 服务端口:\n 8070 p50=41ms',
      },
    }
    // 之前直接拿 data 摘要，得到的是「返回 10 个字段」这种零信息的一句话
    const headline = summarizeToolCall(result)?.headline ?? ''
    expect(headline).not.toContain('个字段')
    expect(headline).toContain('时延')
  })

  it('data 里有实质内容时仍然优先 data', () => {
    const result = { stdout: 'done', data: { summary: { total: 3, running: 3 } } }
    expect(summarizeToolCall(result)?.headline).toBe('共 3 / 运行中 3')
  })

  it('stdout 塞在 data 里也能取到', () => {
    const result = { data: { ok: true, exitCode: 0, stdout: 'line one\nline two' } }
    expect(summarizeToolCall(result)?.headline).toBe('line one')
  })

  it('没有 data 时退回 stdout', () => {
    expect(summarizeToolCall({ stdout: 'only text' })?.headline).toBe('only text')
  })

  it('空返回仍然是 null', () => {
    expect(summarizeToolCall(null)).toBeNull()
  })
})
