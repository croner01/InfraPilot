import { useCallback, useEffect, useState } from "react";
import {
  listMcpServers,
  refreshMcpServers,
  updateMcpServers,
  type McpServerConfig,
  type McpServerStatus,
} from "../../lib/api.js";

type Notify = (msg: string, type?: "error" | "success") => void;

interface Draft {
  /** 行标识：不能用 name 当 key —— 每次按键都会变，输入框会被重建、焦点丢失 */
  uid: string;
  name: string;
  endpoint: string;
  enabled: boolean;
  description: string;
  /** 逗号分隔的远端工具名，保存时拆成数组 */
  readOnlyText: string;
}

let _seq = 0;

function newUid(): string {
  _seq += 1;
  return `mcp-${_seq}`;
}

function toDraft(s: McpServerStatus | McpServerConfig): Draft {
  return {
    uid: newUid(),
    name: s.name,
    endpoint: s.endpoint,
    enabled: s.enabled ?? true,
    description: s.description ?? "",
    readOnlyText: (s.readOnlyTools ?? []).join(", "),
  };
}

function toConfig(d: Draft): McpServerConfig {
  return {
    name: d.name.trim(),
    endpoint: d.endpoint.trim(),
    enabled: d.enabled,
    description: d.description.trim(),
    readOnlyTools: d.readOnlyText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean),
  };
}

/**
 * 接入外部 MCP 服务器（本产品作为 MCP 客户端的这一侧）。
 *
 * 上面的 McpConfigPanel 是反方向：把本产品当成 MCP Server 暴露给别人。
 * 两者容易被混淆，所以这里的文案明确写「工具从外部进来」。
 */
export function ExternalMcpSection({ notify }: { notify: Notify }) {
  const [servers, setServers] = useState<McpServerStatus[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const apply = useCallback((next: McpServerStatus[]) => {
    setServers(next);
    setDrafts(next.map(toDraft));
  }, []);

  useEffect(() => {
    listMcpServers((err) => notify(err.message))
      .then((res) => res && apply(res.servers))
      .finally(() => setLoading(false));
  }, [apply, notify]);

  const save = async () => {
    const payload = drafts.map(toConfig).filter((s) => s.name && s.endpoint);
    if (payload.length !== drafts.length) {
      notify("每台服务器都要填名称与 endpoint", "error");
      return;
    }
    setBusy(true);
    const res = await updateMcpServers(payload, (err) => notify(err.message));
    setBusy(false);
    if (res) {
      apply(res.servers);
      const total = res.servers.reduce((acc, s) => acc + (s.toolCount || 0), 0);
      notify(`已保存，共发现 ${total} 个 MCP 工具`, "success");
    }
  };

  const refresh = async () => {
    setBusy(true);
    const res = await refreshMcpServers((err) => notify(err.message));
    setBusy(false);
    if (res) {
      apply(res.servers);
      notify("已重新发现工具", "success");
    }
  };

  const add = () =>
    setDrafts([
      ...drafts,
      { uid: newUid(), name: "", endpoint: "", enabled: true, description: "", readOnlyText: "" },
    ]);
  const patch = (idx: number, next: Partial<Draft>) =>
    setDrafts(drafts.map((d, i) => (i === idx ? { ...d, ...next } : d)));
  const remove = (idx: number) => setDrafts(drafts.filter((_, i) => i !== idx));

  if (loading) return <div className="settings-hint">加载中…</div>;

  return (
    <div className="ds-stack">
      <div className="settings-hint">
        工具从外部 MCP 服务器进来，挂在 <code>mcp</code> 技能下（工具名 <code>服务器名__工具名</code>）。
        默认按变更类处理、每次调用都要审批；确认只读的工具填进「只读工具」才会免审批。
      </div>
      {drafts.length === 0 && <div className="settings-hint">还没有接入任何外部 MCP 服务器。</div>}
      {drafts.map((d, idx) => {
        const status = servers.find((s) => s.name === d.name);
        return (
          <div key={d.uid} className="log-system-card">
            <div className="log-system-card__header">
              <div className="log-system-card__title">
                <span className="log-system-card__name">{d.name || "新服务器"}</span>
              </div>
              <div className="log-system-card__status">
                <span className={`status-dot ${d.enabled ? "status-dot--ok" : "status-dot--warn"}`} />
                {d.enabled ? "已启用" : "已停用"}
                {status ? ` · ${status.toolCount} 个工具` : ""}
              </div>
            </div>
            <div className="log-system-card__body">
              <label className="field">
                <span className="field__label">名称</span>
                <input
                  className="input"
                  value={d.name}
                  placeholder="如 filesystem"
                  onChange={(e) => patch(idx, { name: e.target.value })}
                />
              </label>
              <label className="field">
                <span className="field__label">Endpoint</span>
                <input
                  className="input"
                  value={d.endpoint}
                  placeholder="http://10.0.0.8:8930 或 host:port"
                  onChange={(e) => patch(idx, { endpoint: e.target.value })}
                />
              </label>
              <label className="field">
                <span className="field__label">说明</span>
                <input
                  className="input"
                  value={d.description}
                  placeholder="可选，仅用于展示"
                  onChange={(e) => patch(idx, { description: e.target.value })}
                />
              </label>
              <label className="field">
                <span className="field__label">只读工具</span>
                <input
                  className="input"
                  value={d.readOnlyText}
                  placeholder="逗号分隔的远端工具名，如 read_file, list_dir"
                  onChange={(e) => patch(idx, { readOnlyText: e.target.value })}
                />
              </label>
              <label className="checkbox">
                <input type="checkbox" checked={d.enabled} onChange={(e) => patch(idx, { enabled: e.target.checked })} />
                <span>启用</span>
              </label>
            </div>
            {status?.lastError && (
              <div className="settings-hint settings-hint--warn">上次发现失败：{status.lastError}</div>
            )}
            {status && status.tools.length > 0 && (
              <div className="settings-hint">工具：{status.tools.join("、")}</div>
            )}
            <div className="log-system-card__actions">
              <button className="btn btn--sm btn--ghost" onClick={() => remove(idx)}>
                移除
              </button>
            </div>
          </div>
        );
      })}
      <div className="log-system-card__actions">
        <button className="btn btn--sm btn--secondary" onClick={add} disabled={busy}>
          ＋ 添加服务器
        </button>
        <button className="btn btn--sm btn--primary" onClick={save} disabled={busy}>
          保存并重新发现
        </button>
        <button className="btn btn--sm btn--secondary" onClick={refresh} disabled={busy}>
          仅刷新
        </button>
      </div>
    </div>
  );
}
