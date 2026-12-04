import type { SessionAttachment } from '../../lib/api.js'
import { attachmentBadge, formatBytes } from '../../lib/files.js'

interface AttachmentChipsProps {
  files: SessionAttachment[]
  /** 正在上传的文件名（上传还没完成，拿不到 id） */
  uploading?: string[]
  error?: string | null
  onRemove: (id: string) => void
  disabled?: boolean
}

/**
 * 输入区上方的待发送附件。
 *
 * 只展示「本轮还没发出去」的文件：发出去之后就从这里消失，改在消息气泡里回看，
 * 否则每轮都挂着一排旧文件，用户分不清这次到底会带上哪些。
 */
export function AttachmentChips({ files, uploading = [], error, onRemove, disabled }: AttachmentChipsProps) {
  if (files.length === 0 && uploading.length === 0 && !error) return null

  return (
    <div className="composer__files">
      {uploading.map((name) => (
        <span className="composer__file composer__file--pending" key={`up-${name}`}>
          <span className="composer__file__badge">…</span>
          <span className="composer__file__name">{name}</span>
          <span className="composer__file__size">上传中</span>
        </span>
      ))}
      {files.map((file) => (
        <span className="composer__file" key={file.id}>
          <span className="composer__file__badge">{attachmentBadge(file.name, file.kind)}</span>
          <span className="composer__file__name" title={file.name}>
            {file.name}
          </span>
          <span className="composer__file__size">{formatBytes(file.size)}</span>
          <button
            type="button"
            className="composer__file__remove"
            aria-label={`移除 ${file.name}`}
            title="移除"
            disabled={disabled}
            onClick={() => onRemove(file.id)}
          >
            ×
          </button>
        </span>
      ))}
      {error && (
        <span className="composer__files-error" role="alert">
          {error}
        </span>
      )}
    </div>
  )
}
