import { describe, expect, it } from 'vitest'
import { attachmentBadge, formatBytes } from './files.js'

describe('formatBytes', () => {
  it('按量级换单位，不显示无意义的小数', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(30 * 1024)).toBe('30 KB')
    expect(formatBytes(12.4 * 1024 * 1024)).toBe('12.4 MB')
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3 GB')
  })

  it('异常输入不抛错', () => {
    expect(formatBytes(-1)).toBe('-')
    expect(formatBytes(Number.NaN)).toBe('-')
  })
})

describe('attachmentBadge', () => {
  it('扩展名优先，抓包/表格/文档各有自己的角标', () => {
    expect(attachmentBadge('capture.pcap', 'capture')).toBe('PCAP')
    expect(attachmentBadge('看这里.pcapng', 'capture')).toBe('PCAP')
    expect(attachmentBadge('orders.xlsx', 'table')).toBe('XLS')
    expect(attachmentBadge('rows.csv', 'table')).toBe('CSV')
    expect(attachmentBadge('报告.docx', 'document')).toBe('DOC')
    expect(attachmentBadge('manual.pdf', 'document')).toBe('PDF')
  })

  it('扩展名不认识时按类型兜底，再不行给 FILE', () => {
    expect(attachmentBadge('weird.dat', 'text')).toBe('TXT')
    expect(attachmentBadge('noext', 'binary')).toBe('BIN')
    expect(attachmentBadge('noext', 'unknown-kind')).toBe('FILE')
  })
})
