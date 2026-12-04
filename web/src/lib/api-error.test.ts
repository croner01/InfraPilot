import { describe, expect, it } from 'vitest'
import { apiErrorMessage } from './api-error.js'

describe('apiErrorMessage', () => {
  it('unwraps the {"error": ...} body the app-level handler produces', () => {
    expect(apiErrorMessage('{"error":"服务端运行环境里没有 git"}')).toBe('服务端运行环境里没有 git')
  })

  it('does not leak the raw JSON wrapper into the toast', () => {
    const body = '{"error":"[Errno 2] No such file or directory: \'git\'"}'
    expect(apiErrorMessage(body)).toBe("[Errno 2] No such file or directory: 'git'")
    expect(apiErrorMessage(body)).not.toContain('{"error"')
  })

  it('accepts detail, message and FastAPI validation arrays', () => {
    expect(apiErrorMessage('{"detail":"repo 与 path 必填"}')).toBe('repo 与 path 必填')
    expect(apiErrorMessage('{"message":"boom"}')).toBe('boom')
    expect(apiErrorMessage('{"detail":[{"loc":["body","repo"],"msg":"field required"}]}')).toBe('field required')
    expect(apiErrorMessage('{"error":["第一行","第二行"]}')).toBe('第一行')
  })

  it('falls back to the raw text when the body is not JSON', () => {
    expect(apiErrorMessage('session not found')).toBe('session not found')
  })

  it('truncates a huge plain-text body instead of dumping it', () => {
    const long = 'x'.repeat(500)
    const out = apiErrorMessage(long)
    expect(out).toHaveLength(301)
    expect(out.endsWith('…')).toBe(true)
  })

  it('turns a gateway HTML error page into a readable reason', () => {
    // 真实场景：nginx 拦下 >1MB 的请求体，返回一整页 413 HTML
    const page =
      '<html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body>\r\n<center><h1>413 Request Entity Too Large</h1></center>\r\n<hr><center>nginx/1.31.10</center>\r\n</body>\r\n</html>'
    expect(apiErrorMessage(page, '上传失败（HTTP 413）', 413)).toBe(
      '文件太大：单个文件上限 25MB，单次合计 100MB，请压缩或分批上传',
    )
    // 不带状态码时退回 fallback，也不会把 HTML 贴出来
    expect(apiErrorMessage(page, '上传失败（HTTP 413）')).toBe('上传失败（HTTP 413）')
    expect(apiErrorMessage('<html>502 Bad Gateway</html>', '请求失败', 502)).toBe('服务暂时不可用，请稍后重试')
  })

  it('uses the fallback for an empty body', () => {
    expect(apiErrorMessage('')).toBe('请求失败')
    expect(apiErrorMessage(undefined)).toBe('请求失败')
    expect(apiErrorMessage('   ', '安装失败')).toBe('安装失败')
  })

  it('ignores empty fields inside a JSON body', () => {
    expect(apiErrorMessage('{"error":"","detail":"真正的原因"}')).toBe('真正的原因')
  })
})
