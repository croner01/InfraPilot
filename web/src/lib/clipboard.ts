/**
 * 复制文本到剪贴板。
 * 优先 Clipboard API（仅 https / localhost 可用），失败时回退到隐藏 textarea + execCommand；
 * 两条路都不通时返回 false，由调用方给出可见反馈（按钮变「复制失败」）。
 */
export async function copyText(text: string): Promise<boolean> {
  const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
  if (clip && typeof clip.writeText === 'function') {
    try {
      await clip.writeText(text)
      return true
    } catch {
      /* 非安全上下文或权限被拒，继续走兜底 */
    }
  }
  if (typeof document === 'undefined' || !document.body) return false
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}
