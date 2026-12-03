/**
 * 把后端的错误响应体还原成一句能直接给人看的话。
 *
 * 后端（`main.py` 的 HTTPException 处理器）统一返回 `{"error": "..."}`，
 * 之前 toast 里直接拼原始文本，于是界面出现 `400: {"error":["Errno 2] ...` 这种噪音。
 * 这里优先取 error/detail/message，取不到再退回原文。
 */
export function apiErrorMessage(body: string | null | undefined, fallback = '请求失败'): string {
  const raw = (body ?? '').trim()
  if (!raw) return fallback
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw // 不是 JSON：多半是空响应或纯文本，原样展示
  }
  if (typeof parsed === 'string') return parsed.trim() || fallback
  if (!parsed || typeof parsed !== 'object') return raw

  const record = parsed as Record<string, unknown>
  for (const key of ['error', 'detail', 'message']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    // FastAPI 校验错误的 detail 是 [{loc, msg, type}]
    if (Array.isArray(value) && value.length > 0) {
      const first = value[0] as unknown
      if (typeof first === 'string' && first.trim()) return first.trim()
      if (first && typeof first === 'object') {
        const msg = (first as Record<string, unknown>).msg
        if (typeof msg === 'string' && msg.trim()) return msg.trim()
      }
    }
  }
  return raw
}
