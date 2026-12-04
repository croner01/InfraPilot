/**
 * 把后端的错误响应体还原成一句能直接给人看的话。
 *
 * 后端（`main.py` 的 HTTPException 处理器）统一返回 `{"error": "..."}`，
 * 之前 toast / 输入区直接拼原始文本，于是界面出现 `400: {"error":["Errno 2] ...` 这种噪音。
 * 这里优先取 error/detail/message，取不到再退回原文。
 *
 * 另一类噪音来自网关：nginx 拦下超大请求体时返回的是一整页 `413 Request Entity Too Large`
 * 的 HTML，原样展示就是满屏标签，用户根本看不出「是文件太大了」。这类响应按状态码
 * 换成一句人话，正文一个字都不贴。
 */

/** 网关错误页 → 人话。带 status 的数字由调用方拼，避免出现两遍 413。 */
const STATUS_HINT: Record<number, string> = {
  413: '文件太大：单个文件上限 25MB，单次合计 100MB，请压缩或分批上传',
  502: '服务暂时不可用，请稍后重试',
  503: '服务暂时不可用，请稍后重试',
  504: '网关等待后端超时，请稍后重试',
}

/** 纯文本错误最多展示这么多字符，避免把整页日志灌进界面 */
const MAX_TEXT_CHARS = 300

function looksLikeHtml(raw: string): boolean {
  return /^<(?:!doctype|html|head|body|center|h1)/i.test(raw)
}

export function apiErrorMessage(
  body: string | null | undefined,
  fallback = '请求失败',
  status?: number,
): string {
  const raw = (body ?? '').trim()
  const hint = status != null ? STATUS_HINT[status] : undefined
  if (!raw) return hint ?? fallback
  // 网关错误页（413/502 的 <html>）没有可读信息，按状态码给一句
  if (looksLikeHtml(raw)) return hint ?? fallback
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 不是 JSON：多半是空响应或纯文本，原样展示（太长就截断）
    return raw.length > MAX_TEXT_CHARS ? `${raw.slice(0, MAX_TEXT_CHARS)}…` : raw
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
