import { useState } from 'react'
import { Badge } from '../ui/Badge.js'
import { Button } from '../ui/Button.js'
import { Markdown } from '../ui/Markdown.js'
import { EvidenceCitation } from './EvidenceCitation.js'
import type { RootCause, Remediation } from '../../lib/types.js'
import './conclusion-card.css'

const roleLabel: Record<string, string> = {
  primary: '主要',
  supporting: '支撑',
  ruled_out: '已排除',
}

const statusMeta: Record<string, { label: string; tone: 'success' | 'warn' | 'accent' | 'info' }> = {
  concluded: { label: '已修复 · 待观察', tone: 'success' },
  remediating: { label: '修复执行中', tone: 'warn' },
  closed: { label: '已归档', tone: 'info' },
  completed: { label: '已完成', tone: 'success' },
  awaiting_approval: { label: '待审批', tone: 'warn' },
}

interface ConclusionCardProps {
  rootCause: RootCause
  remediation?: Remediation | null
  /** 会话状态：用于展示「已修复 · 待观察」等结论态徽标 */
  sessionStatus?: string
  onCitationClick: (evidenceId: string) => void
  /** 打开右栏「修复」查看完整步骤，避免正文再铺一遍 */
  onOpenRemediation?: () => void
  onApproveRemediation?: () => void
}

function conclusionText(rootCause: RootCause, remediation?: Remediation | null): string {
  const confidence =
    typeof rootCause.confidence === 'number' ? `置信度 ${Math.round(rootCause.confidence * 100)}%` : '置信度未给出'
  const lines = [`# 根因分析结论`, '', rootCause.summary, '', confidence]
  if (rootCause.evidenceChain.length > 0) {
    lines.push('', `证据链：${rootCause.evidenceChain.length} 条`)
  }
  if (rootCause.alternativeHypotheses.length > 0) {
    lines.push('', '已排除假设：', ...rootCause.alternativeHypotheses.map((item) => `- ${item}`))
  }
  if (remediation && remediation.steps.length > 0) {
    lines.push('', '修复建议：', ...remediation.steps.map((step, index) => `${index + 1}. ${step.description}`))
  }
  return lines.join('\n')
}

async function writeClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  // 非安全上下文（内网 http）没有 Clipboard API，退回临时 textarea
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  document.execCommand('copy')
  document.body.removeChild(area)
}

/**
 * 紧凑结论卡：一句话根因 + 置信度 + 证据引用 + 操作。
 * 修复步骤与已排除假设的全文留在右栏，这里只给数量和入口——同一信息不在两处全文展示。
 */
export function ConclusionCard({
  rootCause,
  remediation,
  sessionStatus,
  onCitationClick,
  onOpenRemediation,
  onApproveRemediation,
}: ConclusionCardProps) {
  // 结论未给出置信度时不显示 0%：0% 会被误读成「完全不可信」
  const confidence =
    typeof rootCause.confidence === 'number' ? Math.round(rootCause.confidence * 100) : null
  const status = sessionStatus ? statusMeta[sessionStatus] : undefined
  const stepCount = remediation?.steps.length ?? 0
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await writeClipboard(conclusionText(rootCause, remediation))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // 剪贴板权限被拒时保持静默，用户仍可手动选中摘要
    }
  }

  return (
    <section className="conclusion-card" aria-label="根因分析结论">
      <div className="conclusion-card__head">
        <h2 className="conclusion-card__title">根因分析结论</h2>
        <Badge label={confidence === null ? '置信度 未给出' : `置信度 ${confidence}%`} tone="accent" />
        {status && <Badge label={status.label} tone={status.tone} />}
      </div>

      <div className="conclusion-card__summary">
        <Markdown>{rootCause.summary}</Markdown>
      </div>

      {rootCause.evidenceChain.length > 0 && (
        <div className="conclusion-card__chain">
          {rootCause.evidenceChain.map((ref, index) => (
            <EvidenceCitation
              key={`${ref.evidenceId}-${index}`}
              label={`证据#${index + 1}${roleLabel[ref.role] ? ` · ${roleLabel[ref.role]}` : ''}`}
              title={ref.claim}
              onClick={() => onCitationClick(ref.evidenceId)}
            />
          ))}
        </div>
      )}

      <div className="conclusion-card__meta">
        {rootCause.alternativeHypotheses.length > 0 && (
          <span>已排除 {rootCause.alternativeHypotheses.length} 个假设</span>
        )}
        {stepCount > 0 && <span>修复方案 {stepCount} 步</span>}
      </div>

      <div className="conclusion-card__actions">
        {stepCount > 0 && onOpenRemediation && (
          <Button variant="primary" onClick={onOpenRemediation}>
            查看修复方案（{stepCount} 步）
          </Button>
        )}
        {onApproveRemediation && (
          <Button variant="primary" onClick={onApproveRemediation}>
            批准执行修复
          </Button>
        )}
        <Button variant="secondary" onClick={() => void handleCopy()}>
          {copied ? '已复制' : '复制结论'}
        </Button>
      </div>
    </section>
  )
}
