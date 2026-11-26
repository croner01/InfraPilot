import { useMemo, useState } from 'react'
import './gallery.css'

/**
 * 应用广场 —— 把「一次诊断」沉淀成可选场景模板。
 *
 * 只做前端模板编排：每个卡片携带一段真实的自然语言 prompt，
 * 点击后创建会话并直接把 prompt 发给 Agent（技能调用仍由后端按 query 召回），
 * 因此不会伪造任何后端能力。
 */

export interface AppTemplate {
  id: string
  name: string
  badge: '极简版' | '深度诊断' | '需审批' | 'PRO'
  description: string
  prompt: string
  skills: string[]
  group: string
}

const GROUP_ORDER = ['故障诊断', '云平台', '日志与指标', '交付与复盘']

const TEMPLATES: AppTemplate[] = [
  {
    id: 'pod-restart',
    name: 'Pod 反复重启排查',
    badge: '极简版',
    description: '不指定 namespace/Pod，Agent 自主发现异常副本，交叉 K8s 状态、日志时间线与进程内存给出根因。',
    prompt: '生产环境有服务一直重启,帮我看看什么原因',
    skills: ['k8s', 'elk', 'linux'],
    group: '故障诊断',
  },
  {
    id: 'oom-limit',
    name: 'OOMKilled 与内存限额',
    badge: '深度诊断',
    description: '区分容器 cgroup 限额触发、应用自报 OOM 与内核级 OOM Killer，给出 limit 调整建议。',
    prompt: '有 Pod 反复 OOMKilled，帮我确认是内存 limit 太低还是应用内存泄漏，并给出修复方案',
    skills: ['k8s', 'elk'],
    group: '故障诊断',
  },
  {
    id: 'node-pressure',
    name: '节点压力与 Pod 驱逐',
    badge: '深度诊断',
    description: '核对节点 capacity/allocatable、MemoryPressure 与 Evicted 事件，定位驱逐阈值与真实压力源。',
    prompt: '集群里有 Pod 被 Evicted 了，帮我检查节点资源压力与驱逐原因',
    skills: ['k8s'],
    group: '故障诊断',
  },
  {
    id: 'node-diff',
    name: '同副本跨节点差分',
    badge: '需审批',
    description: '对同一 ReplicaSet 的异常/正常副本做宿主层差分：hostPath 挂载的二进制与配置指纹比对。',
    prompt: '同一个 Deployment 的部分副本总是启动失败，其它副本正常，帮我做节点级差分定位宿主环境差异',
    skills: ['k8s', 'linux'],
    group: '故障诊断',
  },
  {
    id: 'openstack-novalidhost',
    name: '云主机创建失败',
    badge: 'PRO',
    description: '从 Nova 实例事件、Placement 候选与 Neutron agent 状态三段定位 NoValidHost 级联错误。',
    prompt: '云主机创建失败，报 NoValidHost，帮我定位是资源不足还是网络后端异常',
    skills: ['openstack'],
    group: '云平台',
  },
  {
    id: 'nova-service',
    name: 'Nova/Neutron 服务健康',
    badge: 'PRO',
    description: '核对计算与控制服务状态、hypervisor 资源水位与网络 agent 心跳，判断是否单节点掉线。',
    prompt: '帮我检查 OpenStack 的 nova-service 与 neutron agent 健康状况，有没有节点掉线',
    skills: ['openstack'],
    group: '云平台',
  },
  {
    id: 'log-cluster',
    name: '错误日志聚类',
    badge: '极简版',
    description: '按错误模板聚类日志并给出时间线，快速区分「一直存在」与「刚刚开始」的错误。',
    prompt: '帮我统计最近一小时错误日志的主要类型，并给出时间线',
    skills: ['elk'],
    group: '日志与指标',
  },
  {
    id: 'metrics-spike',
    name: '指标突增定位',
    badge: '深度诊断',
    description: '用 increase() 时间窗而非累计计数判断「当前仍在发生」，再定位到具体对象。',
    prompt: '帮我查一下最近一小时有哪些指标出现突增，并定位到具体服务',
    skills: ['prom', 'k8s'],
    group: '日志与指标',
  },
  {
    id: 'postmortem',
    name: '故障复盘报告',
    badge: 'PRO',
    description: '把本次诊断的证据链、根因与修复动作整理成复盘材料，并导出流程图。',
    prompt: '把本次故障整理成复盘报告，包含时间线、根因、影响面与改进项，并生成一张故障链路流程图',
    skills: ['knowledge', 'drawio'],
    group: '交付与复盘',
  },
  {
    id: 'topology',
    name: '服务拓扑出图',
    badge: '极简版',
    description: '依据服务拓扑与调用关系生成 draw.io 架构图，可直接导出 PNG/SVG 归档。',
    prompt: '帮我根据当前服务拓扑生成一张架构流程图',
    skills: ['drawio', 'topology'],
    group: '交付与复盘',
  },
]

export function AppGallery({
  onLaunch,
  onAsk,
}: {
  onLaunch: (template: AppTemplate) => void
  /** 自由提问：不走模板，直接以输入内容开一次诊断 */
  onAsk?: (text: string) => void
}) {
  const [keyword, setKeyword] = useState('')
  const [group, setGroup] = useState<string>('全部')
  const [ask, setAsk] = useState('')

  const groups = useMemo(() => ['全部', ...GROUP_ORDER], [])

  const filtered = useMemo(() => {
    const kw = keyword.trim().toLowerCase()
    return TEMPLATES.filter((t) => {
      if (group !== '全部' && t.group !== group) return false
      if (!kw) return true
      return (
        t.name.toLowerCase().includes(kw) ||
        t.description.toLowerCase().includes(kw) ||
        t.skills.some((s) => s.includes(kw))
      )
    })
  }, [keyword, group])

  return (
    <div className="gallery">
      <header className="gallery__hero">
        <div>
          <h1 className="gallery__title">应用广场</h1>
          <p className="gallery__subtitle">
            选择一个场景模板开始诊断，Agent 会自主调用只读技能收集证据；变更类动作仍需人工审批。
          </p>
        </div>
        <div className="gallery__search">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
            <circle cx="11" cy="11" r="7" />
            <path d="M16.5 16.5L21 21" />
          </svg>
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索场景、技能或关键词"
            aria-label="搜索应用"
          />
          {keyword && (
            <button type="button" className="gallery__search-clear" onClick={() => setKeyword('')} aria-label="清空">
              ×
            </button>
          )}
        </div>
      </header>

      <div className="gallery__filters" role="tablist">
        {groups.map((g) => (
          <button
            key={g}
            type="button"
            role="tab"
            aria-selected={group === g}
            className={`gallery__filter${group === g ? ' gallery__filter--active' : ''}`}
            onClick={() => setGroup(g)}
          >
            {g}
            <span className="gallery__filter-count">
              {g === '全部' ? TEMPLATES.length : TEMPLATES.filter((t) => t.group === g).length}
            </span>
          </button>
        ))}
      </div>

      {filtered.length === 0 ? (
        <div className="gallery__empty">
          <b>没有匹配的场景</b>
          <span>换个关键词试试，或直接在下方描述故障现象。</span>
        </div>
      ) : (
        <div className="gallery__grid">
          {filtered.map((t) => (
            <button key={t.id} type="button" className="app-card" onClick={() => onLaunch(t)}>
              <div className="app-card__head">
                <span className={`app-card__mark app-card__mark--${badgeTone(t.badge)}`} aria-hidden>
                  {t.name.slice(0, 1)}
                </span>
                <div className="app-card__title-wrap">
                  <span className="app-card__name">{t.name}</span>
                  <span className="app-card__group">{t.group}</span>
                </div>
                <span className={`app-card__badge app-card__badge--${badgeTone(t.badge)}`}>{t.badge}</span>
              </div>
              <p className="app-card__desc">{t.description}</p>
              <div className="app-card__foot">
                <span className="app-card__skills">
                  {t.skills.map((s) => (
                    <code key={s}>{s}</code>
                  ))}
                </span>
                <span className="app-card__go">开始诊断 →</span>
              </div>
            </button>
          ))}
        </div>
      )}

      {onAsk && (
        <div className="gallery__ask">
          <div className="gallery__ask-box">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden>
              <path d="M21 12a9 9 0 1 1-4.2-7.6" />
              <path d="M8 12h.01M12 12h.01M16 12h.01" />
            </svg>
            <input
              value={ask}
              onChange={(e) => setAsk(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && ask.trim()) {
                  e.preventDefault()
                  onAsk(ask.trim())
                  setAsk('')
                }
              }}
              placeholder="直接提问，由 InfraPilot Agent 自主排查… 例如：生产环境有服务一直重启"
              aria-label="直接提问"
            />
            <button
              type="button"
              className="gallery__ask-send"
              disabled={!ask.trim()}
              onClick={() => {
                if (!ask.trim()) return
                onAsk(ask.trim())
                setAsk('')
              }}
            >
              发送
            </button>
          </div>
          <div className="gallery__ask-hint">
            Enter 发送 · Agent 只自动执行只读技能，变更类操作一律进入人工审批
          </div>
        </div>
      )}
    </div>
  )
}

function badgeTone(badge: AppTemplate['badge']): string {
  switch (badge) {
    case '需审批':
      return 'warn'
    case 'PRO':
      return 'pro'
    case '深度诊断':
      return 'deep'
    default:
      return 'plain'
  }
}
