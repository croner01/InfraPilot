import { describe, expect, it } from 'vitest'
import { buildResultBlocks, splitArgFields, tokenizeCode } from './tool-output.js'

describe('splitArgFields', () => {
  it('把脚本入参拆成独立代码块，并保留真实换行', () => {
    const { code, plain } = splitArgFields({
      code: 'import os\nprint(os.getcwd())\n',
      language: 'python',
      timeout_ms: 5000,
    })
    expect(code).toHaveLength(1)
    expect(code[0].key).toBe('code')
    expect(code[0].language).toBe('python')
    expect(code[0].text.split('\n')).toHaveLength(3)
    expect(code[0].text).not.toContain('\\n')
    // 普通参数走键值表，不塞进代码块；language 是渲染指令，不在正文里重复一行
    expect(plain.map((field) => field.key)).toEqual(['timeout_ms'])
    expect(plain[0].text).toBe('5000')
  })

  it('长文本但不是代码键时也独立成块', () => {
    const long = `${'kubectl get pods -A\n'.repeat(5)}`
    const { code, plain } = splitArgFields({ output: long, namespace: 'ems' })
    expect(code.map((field) => field.key)).toEqual(['output'])
    expect(plain.map((field) => field.key)).toEqual(['namespace'])
  })

  it('单行短字符串不当代码', () => {
    const { code, plain } = splitArgFields({ path: '/var/log/syslog', lines: 200 })
    expect(code).toHaveLength(0)
    expect(plain).toHaveLength(2)
  })

  it('对象参数序列化成缩进 JSON 方便阅读', () => {
    const { plain } = splitArgFields({ selector: { app: 'api', tier: 'web' } })
    expect(plain[0].text).toContain('\n  "app": "api"')
  })
})

describe('buildResultBlocks', () => {
  it('脚本返回：stdout 单独成块，沙箱元数据折叠', () => {
    const blocks = buildResultBlocks({
      success: true,
      stdout: '请求->响应时延 by 服务端口:\n 8070 p50=41ms\n',
      data: { ok: true, sandboxId: 'abc', workdir: '/app/data/sandbox/abc', exitCode: 0 },
    })
    const labels = blocks.map((block) => block.label)
    expect(labels).toEqual(['输出', '执行上下文'])
    expect(blocks[0].text).toContain('p50=41ms')
    expect(blocks[1].defaultCollapsed).toBe(true)
    expect(blocks[1].language).toBe('json')
  })

  it('data 里重复的 stdout 不重复展示', () => {
    const blocks = buildResultBlocks({
      success: true,
      data: { ok: true, exitCode: 0, stdout: 'ok 3.9s\n', result: { rows: 12 } },
    })
    expect(blocks[0].text).toBe('ok 3.9s\n')
    expect(blocks[1].label).toBe('返回数据')
    expect(blocks[1].text).not.toContain('stdout')
    expect(blocks[1].text).toContain('"rows": 12')
  })

  it('错误与 stderr 各自成块且标红', () => {
    const blocks = buildResultBlocks({ success: false, error: 'python 语法错误', stderr: 'Traceback ...' })
    expect(blocks.map((block) => block.kind)).toEqual(['error', 'error'])
    expect(blocks[0].label).toBe('错误')
  })

  it('空返回给一句人话，不留空白块', () => {
    const blocks = buildResultBlocks({ success: true })
    expect(blocks).toHaveLength(1)
    expect(blocks[0].text).toBe('执行成功（无输出）')
  })

  it('超长输出截断并指路完整结果', () => {
    const blocks = buildResultBlocks({ success: true, stdout: 'x'.repeat(9000) })
    expect(blocks[0].text).toContain('已截断')
    expect(blocks[0].text).toContain('证据')
  })
})

describe('tokenizeCode', () => {
  it('JSON 区分键 / 字符串 / 数字 / 字面量', () => {
    const tokens = tokenizeCode('{"rows": 12, "ok": true}', 'json')
    const kinds = tokens.filter((token) => token.kind).map((token) => token.kind)
    expect(kinds).toContain('key')
    expect(kinds).toContain('number')
    expect(kinds).toContain('literal')
  })

  it('Python 区分注释 / 字符串 / 关键字', () => {
    const tokens = tokenizeCode('# 采样\nimport os\nprint("hi")', 'python')
    const kinds = tokens.filter((token) => token.kind).map((token) => token.kind)
    expect(kinds).toContain('comment')
    expect(kinds).toContain('keyword')
    expect(kinds).toContain('string')
  })

  it('纯文本原样返回，不误伤内容', () => {
    const text = 'kubectl get pods\nNAME READY'
    expect(tokenizeCode(text, 'text')).toEqual([{ text }])
  })
})
