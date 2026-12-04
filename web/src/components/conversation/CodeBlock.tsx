import { useEffect, useRef, useState } from 'react'
import { copyText } from '../../lib/clipboard.js'
import { tokenizeCode, type CodeLanguage } from '../../lib/tool-output.js'

/**
 * 卡片里的代码 / 输出块。
 *
 * 和普通 `<pre>` 的区别：脚本类入参必须保留真实换行（不能被 JSON 转义成一行）、
 * 长输出要能收起来、任何一块都要能一键复制。着色只做 json/python/shell 的少数语法单元，
 * 不引第三方高亮库。
 */
export function CodeBlock({
  label,
  text,
  language = 'text',
  tone,
  defaultCollapsed = false,
  collapseLines = 14,
  copyable = true,
}: {
  label: string
  text: string
  language?: CodeLanguage
  tone?: 'error'
  /** 行数超过 collapseLines 时是否默认收起 */
  defaultCollapsed?: boolean
  collapseLines?: number
  copyable?: boolean
}) {
  const lines = text.split('\n')
  const collapsible = lines.length > collapseLines
  const [open, setOpen] = useState(!collapsible || !defaultCollapsed)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const visible = collapsible && !open ? lines.slice(0, collapseLines).join('\n') : text
  const tokens = tokenizeCode(visible, language)

  const onCopy = async () => {
    const ok = await copyText(text)
    setCopyState(ok ? 'copied' : 'failed')
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopyState('idle'), 1600)
  }

  return (
    <div className={`ui-code${tone === 'error' ? ' ui-code--error' : ''}`}>
      <div className="ui-code__head">
        <span className="ui-code__label">{label}</span>
        {language !== 'text' && <span className="ui-code__lang">{language}</span>}
        <span className="ui-code__meta">
          {lines.length} 行
          {collapsible && !open && ` · 已折叠 ${lines.length - collapseLines} 行`}
        </span>
        {collapsible && (
          <button type="button" className="ui-code__btn" aria-label={open ? '收起代码' : '展开代码'} onClick={() => setOpen((value) => !value)}>
            {open ? '收起' : '展开'}
          </button>
        )}
        {copyable && (
          <button
            type="button"
            className={`ui-code__btn${copyState === 'failed' ? ' ui-code__btn--fail' : ''}`}
            aria-label={`复制 ${label}`}
            onClick={onCopy}
          >
            {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
          </button>
        )}
      </div>
      <pre className={`ui-code__pre ui-code__pre--${language}`}>
        {tokens.map((token, index) =>
          token.kind ? (
            <span key={index} className={`ui-code__tok ui-code__tok--${token.kind}`}>
              {token.text}
            </span>
          ) : (
            <span key={index}>{token.text}</span>
          ),
        )}
      </pre>
    </div>
  )
}
