import { useState } from 'react'
import type { AgentSession } from '../../lib/types.js'
import { formatTime } from '../../lib/format.js'
import {
  RUNNING_SESSION_STATUSES,
  isEndedWithoutConclusion,
  sessionStateClass,
  sessionStateLabel,
} from '../../lib/session-status.js'
import './session-list.css'

interface SessionListProps {
  activeSessions: AgentSession[]
  endedSessions: AgentSession[]
  currentId: string | null
  search: string
  onSearch: (value: string) => void
  onSelect: (id: string) => void
  onDelete: (id: string) => void
  onTitleSave: (id: string, title: string) => void
}

/**
 * 「已结束」段里有多少条是没出结论就结束的（用户停止 / 审批拒绝 / 异常 / 审批超时）。
 * 这些会话点进去没有根因可读，段标题里点一下数量，省得逐条看胶囊。
 */
function endedNote(sessions: AgentSession[]): string | undefined {
  const aborted = sessions.filter((s) => isEndedWithoutConclusion(s.status)).length
  return aborted > 0 ? `· ${aborted} 个未出结论` : undefined
}

export function SessionList({
  activeSessions,
  endedSessions,
  currentId,
  search,
  onSearch,
  onSelect,
  onDelete,
  onTitleSave,
}: SessionListProps) {
  const renderGroup = (title: string, sessions: AgentSession[], note?: string) => (
    <>
      <div className="ui-session-list__group-title">
        <span>
          {title} ({sessions.length})
        </span>
        {note && <span className="ui-session-list__group-note">{note}</span>}
      </div>
      {sessions.length === 0 && <div className="ui-session-list__empty">暂无会话</div>}
      {sessions.map((session) => (
        <SessionListItem
          key={session.id}
          session={session}
          active={session.id === currentId}
          onSelect={() => onSelect(session.id)}
          onDelete={() => onDelete(session.id)}
          onTitleSave={(title) => onTitleSave(session.id, title)}
        />
      ))}
    </>
  )

  return (
    <div className="ui-session-list">
      <div className="ui-session-list__search">
        <input
          className="ui-session-list__search-input"
          placeholder="搜索会话..."
          value={search}
          onChange={(e) => onSearch(e.target.value)}
        />
      </div>
      <div className="ui-session-list__content">
        {activeSessions.length + endedSessions.length === 0 && (
          <div className="ui-session-list__empty">{search ? '没有匹配的会话' : '暂无会话'}</div>
        )}
        {activeSessions.length > 0 && renderGroup('进行中', activeSessions)}
        {endedSessions.length > 0 &&
          renderGroup('已结束', endedSessions, endedNote(endedSessions))}
      </div>
    </div>
  )
}

function SessionListItem({
  session,
  active,
  onSelect,
  onDelete,
  onTitleSave,
}: {
  session: AgentSession
  active: boolean
  onSelect: () => void
  onDelete: () => void
  onTitleSave: (title: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(session.title)
  // 对齐原型 meta 行的「资源域」：优先用本轮激活技能，其次用已调用工具的 skill
  const scope = Array.from(
    new Set([
      ...(session.activeSkills ?? []),
      ...session.executedToolCalls.map((call) => call.skill).filter(Boolean),
    ]),
  )
    .slice(0, 2)
    .join(' · ')

  const save = () => {
    setEditing(false)
    onTitleSave(title)
  }

  return (
    <div
      className={`ui-session-item${active ? ' ui-session-item--active' : ''}`}
      onClick={onSelect}
    >
      <div className="ui-session-item__row">
        {editing ? (
          <input
            className="ui-session-item__input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save()
            }}
            autoFocus
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span
            className="ui-session-item__title"
            onDoubleClick={() => setEditing(true)}
            title="双击编辑标题"
          >
            {RUNNING_SESSION_STATUSES.has(session.status) && <span className="ui-session-item__run-dot" />}
            {session.title}
          </span>
        )}
        <span className="ui-session-item__actions">
          <button
            type="button"
            className="ui-session-item__action"
            title="重命名"
            onClick={(e) => {
              e.stopPropagation()
              setEditing(true)
            }}
          >
            ✎
          </button>
          <button
            type="button"
            className="ui-session-item__action ui-session-item__action--danger"
            title="删除会话"
            onClick={(e) => {
              e.stopPropagation()
              onDelete()
            }}
          >
            ✕
          </button>
        </span>
      </div>
      <div className="ui-session-item__meta">
        <span className={`ui-status ${sessionStateClass(session)}`}>
          {sessionStateLabel(session)}
        </span>
        {scope && <span className="ui-session-item__scope" title={`会话 ${session.id}`}>{scope}</span>}
        <span className="ui-session-item__time">{formatTime(session.updatedAt)}</span>
      </div>
    </div>
  )
}
