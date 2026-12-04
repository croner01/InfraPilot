/**
 * 工具卡片的可读性层：把「入参」与「返回」拆成结构化块。
 *
 * 为什么需要：模型调用 interpreter / sandbox / 脚本类技能时，入参是
 * `{"code": "import os\nprint(...)"}`，直接 `JSON.stringify` 得到的是 **一整行 `\n` 转义**；
 * 返回又常常是 `{sandboxId, workdir, exitCode, stdout}` 这种「元数据 + 正文」混装，
 * 卡片里最该读的脚本和输出都变成了不可读的机器文本。
 *
 * 这里只做纯函数（可单测），渲染交给 `CodeBlock`：
 * - `splitArgFields`：多行/代码类入参独立成块，其余走键值表；
 * - `buildResultBlocks`：错误 / 输出 / stderr / 返回数据分层，元数据壳默认折叠；
 * - `tokenizeCode`：json / python / shell 的轻量着色（不引第三方高亮库，包体零增长）。
 */

export type CodeLanguage = 'json' | 'python' | 'shell' | 'text'

export type ArgField = {
  key: string
  text: string
  language: CodeLanguage
  /** 多行代码/长文本：独立成块，而不是塞进一行 */
  code: boolean
}

export type ToolResultBlock = {
  kind: 'text' | 'json' | 'error'
  label: string
  text: string
  language: CodeLanguage
  /** 默认折叠（元数据、超长输出） */
  defaultCollapsed: boolean
}

export type CodeToken = {
  text: string
  kind?: 'key' | 'string' | 'number' | 'literal' | 'keyword' | 'comment' | 'punct'
}

/** 这些键的值几乎总是脚本/命令/查询，按代码块渲染 */
const CODE_KEYS = new Set([
  'code',
  'script',
  'source',
  'body',
  'content',
  'command',
  'commands',
  'cmd',
  'shell',
  'sql',
  'query',
  'promql',
  'expr',
  'yaml',
  'manifest',
  'patch',
  'dockerfile',
])

const LANGUAGE_ALIAS: Record<string, CodeLanguage> = {
  py: 'python',
  python3: 'python',
  python: 'python',
  sh: 'shell',
  bash: 'shell',
  shell: 'shell',
  zsh: 'shell',
  json: 'json',
  yaml: 'text',
  yml: 'text',
}

/** 结果里的「脚手架字段」：只有它们时说明没有实质内容，不该占用正文 */
const META_KEYS = new Set([
  'ok',
  'success',
  'sandboxId',
  'sandbox_id',
  'workdir',
  'exitCode',
  'exit_code',
  'timedOut',
  'timed_out',
  'durationMs',
  'duration_ms',
  'dryRun',
  'redacted',
  'cached',
  'truncated',
  'bytes',
  'stdout',
  'stderr',
  'pid',
  'id',
  'host',
])

/** 单块正文上限：超过就截断并指路完整结果（证据链 / 审计里是全量） */
const MAX_BLOCK_CHARS = 8000
/** 行数超过这个值就默认折叠 */
const COLLAPSE_LINES = 14

export function clipBlock(text: string, max = MAX_BLOCK_CHARS): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字符；完整结果见右栏证据 / 审计）`
}

function guessLanguage(key: string, value: string, declared?: unknown): CodeLanguage {
  const alias = typeof declared === 'string' ? LANGUAGE_ALIAS[declared.toLowerCase()] : undefined
  if (alias) return alias
  if (key === 'sql' || key === 'query') return 'text'
  if (key === 'promql' || key === 'expr') return 'text'
  if (key === 'command' || key === 'commands' || key === 'cmd' || key === 'shell') return 'shell'
  if (key === 'yaml' || key === 'manifest') return 'text'
  // 没有声明语言时，很短的片段按文本处理；Python 代码的特征是 def/import/# 注释
  if (/^\s*(?:def|class|import|from)\s/m.test(value) || /^\s*#/m.test(value)) return 'python'
  return 'text'
}

function stringifyValue(value: unknown): string {
  if (value === null) return 'null'
  if (value === undefined) return '—'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/**
 * 入参拆分：代码类字段单独成块（保留真实换行），其余字段按原顺序做键值行。
 * 判断标准是「键名像代码」或「值本身就是多行长文本」，不猜业务语义。
 */
export function splitArgFields(args?: Record<string, unknown>): { code: ArgField[]; plain: ArgField[] } {
  const code: ArgField[] = []
  const plain: ArgField[] = []
  if (!args) return { code, plain }

  for (const [key, raw] of Object.entries(args)) {
    if (raw === null || raw === undefined) {
      plain.push({ key, text: '—', language: 'text', code: false })
      continue
    }
    const isString = typeof raw === 'string'
    const text = isString ? (raw as string) : stringifyValue(raw)
    const multiline = text.includes('\n')
    const looksLikeCode = CODE_KEYS.has(key) || (multiline && text.length > 80)
    if (!looksLikeCode) {
      plain.push({ key, text, language: 'text', code: false })
      continue
    }
    code.push({
      key,
      text,
      language: guessLanguage(key, text, args.language),
      code: true,
    })
  }
  // language 是渲染指令而不是业务参数：已经有代码块时不再重复列一行
  if (code.length > 0) {
    return { code, plain: plain.filter((field) => field.key !== 'language' && field.key !== 'lang') }
  }
  return { code, plain }
}

function isMetadataOnly(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value)
  if (keys.length === 0) return true
  return keys.every((key) => META_KEYS.has(key))
}

function isEmptyData(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length === 0
  return false
}

function withoutKeys(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const rest: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (!keys.includes(key)) rest[key] = item
  }
  return rest
}

/**
 * 返回拆分：错误 / 输出 / stderr / 返回数据 各自成块。
 *
 * `stdout` 是脚本真正的产出，`data` 里往往重复一份，"返回数据" 会先剔掉重复键，
 * 只剩沙箱 ID / 工作目录这类上下文时默认折叠，避免把正文淹掉。
 */
export function buildResultBlocks(result: any): ToolResultBlock[] {
  const blocks: ToolResultBlock[] = []
  if (!result) return blocks

  const push = (kind: ToolResultBlock['kind'], label: string, text: string, language: CodeLanguage = 'text', defaultCollapsed = false) => {
    if (!text || !text.trim()) return
    blocks.push({ kind, label, text: clipBlock(text), language, defaultCollapsed })
  }

  if (typeof result.error === 'string') push('error', '错误', result.error)

  const data = result.data
  const nestedStdout = data && typeof data === 'object' && typeof (data as any).stdout === 'string' ? (data as any).stdout : ''
  const stdout = typeof result.stdout === 'string' && result.stdout.trim() ? result.stdout : nestedStdout
  if (stdout) {
    const lines = String(stdout).split('\n').length
    push('text', '输出', String(stdout), 'text', lines > COLLAPSE_LINES * 3)
  }
  if (typeof result.stderr === 'string') push('error', 'stderr', result.stderr)

  if (data !== undefined && data !== null && !isEmptyData(data)) {
    if (typeof data === 'string') {
      push('text', '返回数据', data, 'text')
    } else if (Array.isArray(data)) {
      push('json', `返回数据 · ${data.length} 项`, JSON.stringify(data, null, 2), 'json', true)
    } else {
      const rest = withoutKeys(data as Record<string, unknown>, ['stdout', 'stderr'])
      if (!isEmptyData(rest)) {
        const meta = isMetadataOnly(rest)
        push('json', meta ? '执行上下文' : '返回数据', JSON.stringify(rest, null, 2), 'json', meta)
      }
    }
  }

  if (blocks.length === 0) {
    blocks.push({
      kind: 'text',
      label: '输出',
      text: result.success === false ? '执行失败（无输出）' : '执行成功（无输出）',
      language: 'text',
      defaultCollapsed: false,
    })
  }
  return blocks
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")\s*:|("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g

const PY_KEYWORDS =
  /\b(?:def|class|return|if|elif|else|for|while|in|not|and|or|import|from|as|with|try|except|finally|raise|pass|break|continue|lambda|None|True|False|self|yield|global|assert|del|is|async|await)\b/

const PY_TOKEN = new RegExp(
  [
    '"""[\\s\\S]*?"""',
    "'''[\\s\\S]*?'''",
    '"(?:\\\\.|[^"\\\\\\n])*"',
    "'(?:\\\\.|[^'\\\\\\n])*'",
    '#[^\\n]*',
    PY_KEYWORDS.source,
    '\\b\\d+(?:\\.\\d+)?\\b',
  ].join('|'),
  'g',
)

function tokenizeJson(text: string): CodeToken[] {
  const tokens: CodeToken[] = []
  let last = 0
  for (const match of text.matchAll(JSON_TOKEN)) {
    const index = match.index ?? 0
    if (index > last) tokens.push({ text: text.slice(last, index) })
    if (match[1]) {
      tokens.push({ text: match[1], kind: 'key' })
      tokens.push({ text: ':', kind: 'punct' })
    } else if (match[2]) {
      tokens.push({ text: match[2], kind: 'string' })
    } else if (match[3]) {
      tokens.push({ text: match[3], kind: 'number' })
    } else if (match[4]) {
      tokens.push({ text: match[4], kind: 'literal' })
    } else if (match[5]) {
      tokens.push({ text: match[5], kind: 'punct' })
    }
    last = index + match[0].length
  }
  if (last < text.length) tokens.push({ text: text.slice(last) })
  return tokens
}

function tokenizeScript(text: string): CodeToken[] {
  const tokens: CodeToken[] = []
  let last = 0
  for (const match of text.matchAll(PY_TOKEN)) {
    const index = match.index ?? 0
    if (index > last) tokens.push({ text: text.slice(last, index) })
    const value = match[0]
    const kind: CodeToken['kind'] = value.startsWith('#')
      ? 'comment'
      : /^\d/.test(value)
        ? 'number'
        : /^["']/.test(value)
          ? 'string'
          : 'keyword'
    tokens.push({ text: value, kind })
    last = index + value.length
  }
  if (last < text.length) tokens.push({ text: text.slice(last) })
  return tokens
}

/** 轻量着色：只处理 json / python / shell 的少数语法单元，其余原样输出 */
export function tokenizeCode(text: string, language: CodeLanguage = 'text'): CodeToken[] {
  if (!text) return []
  if (language === 'json') return tokenizeJson(text)
  if (language === 'python' || language === 'shell') return tokenizeScript(text)
  return [{ text }]
}
