/**
 * 工具返回值 → 一行摘要（L1）。
 *
 * 为什么需要：Agent 调 `prom.query_range` 的原始返回是
 * `{"resultType":"matrix","seriesCount":1,...}`，直接铺在正文里读者读不出任何结论。
 * 这里按**数据形状**（而不是工具名）推断一句人话摘要，覆盖不到的形态退化为
 * 「返回 N 个字段」，绝不把 JSON 当正文。
 *
 * 原始返回仍然保留，但只在用户点开「原始返回」时显示（L2）。
 */

export interface ToolSummary {
  /** 一行结论，例如「共 18 个 / 异常 1」 */
  headline: string
  /** 补充事实（label → value），最多 3 条 */
  facts: { label: string; value: string }[]
}

const FIELD_LABEL: Record<string, string> = {
  total: '共',
  running: '运行中',
  abnormal: '异常',
  pending: '等待中',
  failed: '失败',
  restarts: '重启',
  count: '数量',
  series: '序列',
  seriesCount: '序列',
  hits: '命中',
  matched: '匹配',
  nodes: '节点',
  pods: 'Pod',
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function compact(value: unknown, max = 42): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') {
    const flat = value.replace(/\s+/g, ' ').trim()
    return flat.length > max ? `${flat.slice(0, max)}…` : flat
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `${value.length} 项`
  return '…'
}

function formatFacts(summary: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, raw] of Object.entries(summary)) {
    const value = asNumber(raw)
    if (value === undefined) continue
    const label = FIELD_LABEL[key]
    if (!label) continue
    // 「共 18」「异常 1」这类读法比「total: 18」自然
    parts.push(label === '共' ? `共 ${value}` : `${label} ${value}`)
    if (parts.length >= 4) break
  }
  return parts.join(' / ')
}

/** 取第一行有内容的文本，作为字符串结果的摘要 */
function firstLine(text: string, max = 90): string {
  const line = text
    .split('\n')
    .map((row) => row.trim())
    .find((row) => row.length > 0)
  if (!line) return '空输出'
  return line.length > max ? `${line.slice(0, max)}…` : line
}

export function summarizeToolResult(data: unknown): ToolSummary | null {
  if (data === null || data === undefined) return null

  if (typeof data === 'string') {
    return { headline: firstLine(data), facts: [] }
  }
  if (Array.isArray(data)) {
    return { headline: `${data.length} 条记录`, facts: [] }
  }
  if (typeof data !== 'object') {
    return { headline: String(data), facts: [] }
  }

  const obj = asRecord(data)
  if (!obj) return null

  // 1) 聚合摘要：{summary: {total, running, abnormal}} —— k8s 列表类工具通用
  const summary = asRecord(obj.summary)
  if (summary) {
    const text = formatFacts(summary)
    if (text) return { headline: text, facts: [] }
  }

  // 2) 扁平指标对象：{restarts: 6} / {cpu: 12.3, mem: 880} —— 字段名可读就直接拼一句
  const primitiveOnly = Object.values(obj).every(
    (value) => typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean',
  )
  if (primitiveOnly && Object.keys(obj).length <= 6) {
    const text = formatFacts(obj)
    if (text) return { headline: text, facts: [] }
  }

  // 3) 时序/向量：Prometheus 一类
  const resultType = typeof obj.resultType === 'string' ? obj.resultType : undefined
  if (resultType === 'matrix' || resultType === 'vector') {
    const series = asNumber(obj.seriesCount) ?? (Array.isArray(obj.result) ? obj.result.length : undefined)
    const first = Array.isArray(obj.result) ? asRecord(obj.result[0]) : null
    const values = first && Array.isArray(first.values) ? first.values.length : undefined
    const parts = [series != null ? `${series} 条序列` : '时序数据', values != null ? `${values} 个采样点` : '']
    return { headline: parts.filter(Boolean).join(' · '), facts: [] }
  }

  // 4) 检索结果：{hits: {total: {value: 123}}} / {total: 123}
  const hits = asRecord(obj.hits)
  const hitTotal = hits ? asNumber(asRecord(hits.total)?.value) ?? asNumber(hits.total) : undefined
  if (hitTotal !== undefined) {
    return { headline: `命中 ${hitTotal} 条`, facts: [] }
  }

  // 5) 兜底：列出字段名，至少让人知道拿到了什么
  const keys = Object.keys(obj)
  if (keys.length === 0) return { headline: '空对象', facts: [] }
  return {
    headline: `返回 ${keys.length} 个字段`,
    facts: keys.slice(0, 3).map((key) => ({ label: key, value: compact(obj[key]) })),
  }
}

/**
 * 一次工具调用的 L1 摘要：data 读不出结论时改读 stdout。
 *
 * 脚本类调用（interpreter / sandbox）的 `data` 是 `{ok, sandboxId, workdir, exitCode, files…}`
 * 这种执行壳，按字段数只能得到「返回 10 个字段」——零信息。而真正结论在 `stdout`。
 * 所以先用 data 按数据形状推摘要，推出「返回 N 个字段」这种兜底时改用 stdout 首行；
 * data 本身有可读形状（汇总 / 计数 / 时序 / 命中）时仍然以 data 为准。
 */
export function summarizeToolCall(result: { data?: unknown; stdout?: unknown } | null | undefined): ToolSummary | null {
  if (!result) return null
  const direct = typeof result.stdout === 'string' && result.stdout.trim() ? result.stdout : undefined
  const nested =
    result.data && typeof result.data === 'object' && typeof (result.data as { stdout?: unknown }).stdout === 'string'
      ? ((result.data as { stdout: string }).stdout.trim() ? (result.data as { stdout: string }).stdout : undefined)
      : undefined
  const text = direct ?? nested

  const fromData = summarizeToolResult(result.data)
  const generic = !fromData || fromData.headline === '空对象' || /^返回 \d+ 个字段$/.test(fromData.headline)
  if (generic && text) {
    const fromText = summarizeToolResult(text)
    if (fromText) return fromText
  }
  return fromData ?? (text ? summarizeToolResult(text) : null)
}
