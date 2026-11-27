export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', { hour12: false })
}

/** 精确数字（千分位），用于悬浮提示 */
export function exactNumber(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '—'
}

/**
 * 指标卡里的紧凑数字：681,932 → 681.9k，1,234,567 → 1.23M。
 * 面板宽度有限，默认显示就得不被截断；精确值走 title。
 */
export function compactNumber(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '—'
  const trim = (text: string) => text.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
  const abs = Math.abs(value)
  if (abs < 1000) return String(Math.round(value))
  if (abs < 1_000_000) return `${trim((value / 1000).toFixed(digits))}k`
  if (abs < 1_000_000_000) return `${trim((value / 1_000_000).toFixed(digits))}M`
  return `${trim((value / 1_000_000_000).toFixed(digits))}B`
}

/** 估算费用的紧凑写法：¥0.751 / ¥12.34 / <¥0.01（精确到 4 位放 title） */
export function compactCost(cost: number): string {
  if (!Number.isFinite(cost) || cost < 0) return '—'
  if (cost === 0) return '¥0'
  if (cost < 0.01) return '<¥0.01'
  if (cost < 1) return `¥${cost.toFixed(3)}`
  return `¥${cost.toFixed(2)}`
}

/** 费用精确值（4 位小数），用于悬浮提示 */
export function exactCost(cost: number): string {
  return Number.isFinite(cost) ? `¥${cost.toFixed(4)}` : '—'
}

/** 平均耗时的紧凑写法：822 ms / 12.5 s / 3.1 min */
export function compactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${(ms / 60_000).toFixed(1)} min`
}
