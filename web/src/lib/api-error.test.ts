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
    expect(apiErrorMessage('<html>502 Bad Gateway</html>')).toBe('<html>502 Bad Gateway</html>')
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
