import type { SessionAttachment } from '../../lib/api.js'
import { downloadAttachment } from '../../lib/api.js'
import { attachmentBadge, formatBytes } from '../../lib/files.js'
import './message-user.css'

interface MessageUserProps {
  content: string
  time?: string
  /** 这条消息随附的附件（后端 user_message 事件里带的元数据） */
  attachments?: SessionAttachment[]
  /** 下载要带 token，需要知道属于哪个会话 */
  sessionId?: string
}

export function MessageUser({ content, time, attachments, sessionId }: MessageUserProps) {
  const files = attachments ?? []
  return (
    <div className="msg-user">
      <div className="msg-user__body">
        {content}
        {files.length > 0 && (
          <div className="msg-user__files">
            {files.map((file) => (
              <button
                key={file.id}
                type="button"
                className="msg-file"
                title={`下载 ${file.name}`}
                onClick={() => {
                  if (sessionId) void downloadAttachment(sessionId, file)
                }}
              >
                <span className="msg-file__badge">{attachmentBadge(file.name, file.kind)}</span>
                <span className="msg-file__name">{file.name}</span>
                <span className="msg-file__size">{formatBytes(file.size)}</span>
                <span className="msg-file__download" aria-hidden>
                  ↓
                </span>
              </button>
            ))}
          </div>
        )}
        {time && <div className="msg-user__time">{time}</div>}
      </div>
    </div>
  )
}
