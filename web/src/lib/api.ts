// ============================================================================
// API Client — 前端统一封装，带错误提示回调
// ============================================================================

import type { AgentSession, SessionPolicy, TimelineEvent, Alert, ServiceHealth } from "./types.js";
import { apiErrorMessage } from "./api-error.js";

// 默认走同源 /api，由 vite dev proxy 或 nginx 反代到后端；
// 跨域部署时可显式设置 VITE_API_HOST 覆盖。
const API_HOST = import.meta.env.VITE_API_HOST ?? "";
export const API_BASE = API_HOST ? `${API_HOST}/api` : "/api";
export const WS_BASE = API_HOST ? API_HOST.replace(/^http/, "ws") : "";

export type ApiError = { message: string; status?: number };

export type OnError = (err: ApiError) => void;

// -------------------- 认证 Token（P0：JWT Bearer） --------------------

const TOKEN_KEY = "infrapilot.token";

export type AuthUser = {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "on-call" | "viewer";
  disabled?: boolean;
  createdAt?: string;
};

export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

export function clearAuthToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

async function request<T>(path: string, options?: RequestInit, onError?: OnError): Promise<T | undefined> {
  try {
    const token = getAuthToken();
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...((options?.headers as Record<string, string> | undefined) ?? {}),
      },
    });
    if (!res.ok) {
      if (res.status === 401) clearAuthToken();
      const text = await res.text().catch(() => "");
      // 只展示解析出来的原因，别把 {"error": "..."} 整包贴进 toast
      const err: ApiError = {
        message: `${res.status}: ${apiErrorMessage(text, "请求失败", res.status)}`,
        status: res.status,
      };
      onError?.(err);
      return undefined;
    }
    return (await res.json()) as T;
  } catch (e: any) {
    const err: ApiError = { message: e?.message ?? "网络错误" };
    onError?.(err);
    return undefined;
  }
}

export function login(username: string, password: string, onError?: OnError) {
  return request<{ ok: boolean; token: string; user: AuthUser }>(
    "/auth/login",
    { method: "POST", body: JSON.stringify({ username, password }) },
    onError,
  );
}

export function fetchMe(onError?: OnError) {
  return request<{ user: AuthUser }>("/auth/me", undefined, onError);
}

export function logout(onError?: OnError) {
  return request<{ ok: boolean }>("/auth/logout", { method: "POST" }, onError);
}

export type AdminUser = AuthUser & { sessionCount?: number; totalTokens?: number };

export function fetchUsers(onError?: OnError) {
  return request<{ users: AdminUser[] }>("/auth/users", undefined, onError);
}

export function createUser(
  body: { username: string; displayName?: string; role: AdminUser["role"]; password: string },
  onError?: OnError,
) {
  return request<{ ok: boolean; user: AdminUser }>("/auth/users", { method: "POST", body: JSON.stringify(body) }, onError);
}

export function updateUser(
  id: string,
  patch: { displayName?: string; role?: AdminUser["role"]; password?: string; disabled?: boolean },
  onError?: OnError,
) {
  return request<{ ok: boolean; user: AdminUser }>(`/auth/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  }, onError);
}

export function deleteUser(id: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/auth/users/${encodeURIComponent(id)}`, { method: "DELETE" }, onError);
}

// -------------------- 服务拓扑（K8s 聚合） --------------------

export type TopoNodeKind = "ingress" | "service" | "openstack" | "data" | "middleware";
export type TopoNodeStatus = "ok" | "warn" | "err" | "idle";

export type TopoNode = {
  id: string;
  label: string;
  kind: TopoNodeKind;
  ns: string;
  status: TopoNodeStatus;
  replicas?: string;
  labels?: Record<string, string>;
  alert?: string;
};

export type TopoEdge = { from: string; to: string; label?: string; status: TopoNodeStatus };

export type TopologyResponse = { nodes: TopoNode[]; edges: TopoEdge[]; generatedAt?: string };

export function fetchTopology(namespace?: string, onError?: OnError) {
  const qs = namespace ? `?namespace=${encodeURIComponent(namespace)}` : "";
  return request<TopologyResponse>(`/topology${qs}`, undefined, onError);
}

export function listSessions(onError?: OnError) {
  return request<{ id: string; title: string; status: string; created_at: string; updated_at: string }[]>("/sessions", undefined, onError);
}

export function getSession(id: string, onError?: OnError) {
  return request<AgentSession>(`/sessions/${id}`, undefined, onError);
}

export function createSession(title: string, onError?: OnError, subject?: string) {
  return request<AgentSession>(
    "/sessions",
    { method: "POST", body: JSON.stringify(subject ? { title, subject } : { title }) },
    onError,
  );
}

export function deleteSession(id: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/sessions/${id}`, { method: "DELETE" }, onError);
}

export function updateSessionTitle(id: string, title: string, onError?: OnError) {
  return request<{ ok: boolean; session: AgentSession }>(`/sessions/${id}`, { method: "PATCH", body: JSON.stringify({ title }) }, onError);
}

function postMessage(id: string, message: string, attachments: string[], onError?: OnError) {
  // 只有附件、没有文字也允许发送：后端会给一句默认诉求，模型才知道要干什么
  const body: Record<string, unknown> = { message };
  if (attachments.length > 0) body.attachments = attachments;
  return request<{ accepted: boolean; duplicate?: boolean }>(
    `/sessions/${id}/messages`,
    { method: "POST", body: JSON.stringify(body) },
    onError,
  );
}

export function sendMessage(id: string, message: string, onError?: OnError) {
  return postMessage(id, message, [], onError);
}

/** 带附件的发送单独开一个函数：既有 6 处调用点保持原签名，不必逐个改。 */
export function sendMessageWithAttachments(
  id: string,
  message: string,
  attachments: string[],
  onError?: OnError,
) {
  return postMessage(id, message, attachments, onError);
}

// -------------------- 会话附件 --------------------

export type SessionAttachment = {
  id: string;
  name: string;
  size: number;
  kind: "text" | "table" | "document" | "capture" | "image" | "archive" | "binary";
  kindLabel: string;
  mime: string;
  createdAt?: string;
  /** 会话工作区内的相对路径，模型侧用它定位文件 */
  workspacePath: string;
};

export type AttachmentUploadResult = {
  attachments: SessionAttachment[];
  errors: { name: string; error: string }[];
};

/** 上传附件。走 multipart，不能复用 request()：那里固定写死了 JSON 头。 */
export async function uploadAttachments(
  sessionId: string,
  files: File[],
  onError?: OnError,
): Promise<AttachmentUploadResult | undefined> {
  try {
    const token = getAuthToken();
    const form = new FormData();
    for (const file of files) form.append("files", file, file.name);
    const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: form,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(apiErrorMessage(text, `上传失败（HTTP ${res.status}）`, res.status));
    }
    return (await res.json()) as AttachmentUploadResult;
  } catch (err) {
    onError?.({ message: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

export function deleteAttachment(sessionId: string, attachmentId: string, onError?: OnError) {
  return request<{ ok: boolean }>(
    `/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { method: "DELETE" },
    onError,
  );
}

/**
 * 下载附件原文件。
 *
 * 不用直接的 <a href>：下载接口要 Bearer token，浏览器直接跳转不会带上 Authorization，
 * 结果就是 401。这里先带 token 取 blob，再触发一次本地下载。
 */
export async function downloadAttachment(
  sessionId: string,
  attachment: { id: string; name: string },
  onError?: OnError,
): Promise<void> {
  try {
    const token = getAuthToken();
    const res = await fetch(
      `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachment.id)}/download`,
      { headers: token ? { Authorization: `Bearer ${token}` } : undefined },
    );
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href;
    link.download = attachment.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
  } catch (err) {
    onError?.({ message: err instanceof Error ? err.message : String(err) });
  }
}

export type CancelSessionResult = {
  ok: boolean;
  /** 是否真的打断了正在执行的轮次 */
  interrupted: boolean;
  /** 会话状态是否被本次调用改变（任务已结束时为 false） */
  changed: boolean;
  session?: AgentSession;
};

/** 中断当前任务：停止进行中的 Agent 轮次并把会话置为已关闭 */
export function cancelSession(id: string, onError?: OnError) {
  return request<CancelSessionResult>(`/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" }, onError);
}

export type ApprovalDecisionResult = {
  ok: boolean;
  /** 双人审批票数未凑齐时为 true：审批仍挂起，会话继续停在 awaiting_approval */
  pending?: boolean;
  resumed?: boolean;
  decision?: "approved" | "rejected";
  approvedVotes?: number;
  requiredApprovals?: number;
  voters?: string[];
};

export function decideApproval(approvalId: string, approved: boolean, approvedBy: string, onError?: OnError) {
  return request<ApprovalDecisionResult>(
    `/approvals/${approvalId}/decide`,
    { method: "POST", body: JSON.stringify({ approved, approvedBy }) },
    onError
  );
}

export function fetchSessionAudit(id: string, onError?: OnError) {
  return request<any[]>(`/sessions/${id}/audit`, undefined, onError);
}

export function fetchSessionEvents(id: string, onError?: OnError) {
  return request<TimelineEvent[]>(`/sessions/${id}/events`, undefined, onError);
}

export function fetchAlerts(onError?: OnError) {
  return request<{ alerts: Alert[] }>('/alerts', undefined, onError);
}

export type AlertSyncResult = {
  ok: boolean;
  created: number;
  updated: number;
  resolved: number;
  firing: number;
  error?: string;
};

/** 把 Prometheus 当前 firing 告警同步进本地表，让告警列表展示真实数据 */
export function syncAlerts(onError?: OnError) {
  return request<AlertSyncResult>('/alerts/sync', { method: 'POST' }, onError);
}

export type ServiceHealthResponse = {
  services: ServiceHealth[];
  source: 'prometheus' | 'none';
  error?: string | null;
  total: number;
};

/** 服务健康总览：真实 Prometheus(kube-state-metrics) 聚合 */
export function fetchServiceHealth(onError?: OnError) {
  return request<ServiceHealthResponse>('/health/services', undefined, onError);
}

export function updateAlert(
  id: string,
  patch: { status?: Alert['status']; sessionId?: string },
  onError?: OnError,
) {
  return request<{ ok: boolean; alert: Alert }>(`/alerts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  }, onError);
}

// -------------------- 用量统计 / 成本核算 --------------------

export type UsageModelPrice = { model: string; inputPerM: number; outputPerM: number };

export type UsageTotals = {
  prompt: number;
  completion: number;
  total: number;
  calls: number;
  cost: number;
  avgLatency: number;
};

export type UsageDayPoint = { date: string; prompt: number; completion: number };

export type UsageSessionRow = {
  id: string;
  title: string;
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  latencyP50: number;
};

export type UsageModelRow = { model: string; tokens: number; calls: number };

export type UsageSummary = {
  totals: UsageTotals;
  series: UsageDayPoint[];
  sessions: UsageSessionRow[];
  models: UsageModelRow[];
  prices: UsageModelPrice[];
  range: { days: number };
};

export function fetchUsageSummary(days = 14, sessionLimit = 20, onError?: OnError) {
  return request<UsageSummary>(`/usage/summary?days=${days}&sessionLimit=${sessionLimit}`, undefined, onError);
}

export type SessionUsage = {
  sessionId: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
};

export function fetchSessionUsage(sessionId: string, onError?: OnError) {
  return request<SessionUsage>(`/usage/sessions/${encodeURIComponent(sessionId)}`, undefined, onError);
}

export function saveModelPrices(prices: UsageModelPrice[], onError?: OnError) {
  return request<{ ok: boolean; prices: UsageModelPrice[] }>("/config/model-prices", {
    method: "PUT",
    body: JSON.stringify({ prices }),
  }, onError);
}

export type LogBackend = ElkBackend | ClickHouseBackend | GenericBackend;

export type LogTarget = { namespace: string; podNamePrefix: string; indexPrefix: string };

export type LogBackendType = "elk" | "clickhouse" | "generic";

export type ShipTargetStatus = {
  target: LogTarget;
  fileCount: number;
  lastScannedAt?: string;
  lastShippedAt?: string;
  lastShippedCount: number;
  totalShipped: number;
  lastError?: string;
  lastErrorAt?: string;
  warning?: string;
};

export type LogBackendBase = { id: string; type: LogBackendType; name: string; enabled: boolean };

export type ElkBackend = LogBackendBase & {
  type: "elk";
  node: string;
  username?: string;
  passwordEnv?: string;
  skipTlsVerify?: boolean;
  targets: LogTarget[];
};

export type ClickHouseBackend = LogBackendBase & {
  type: "clickhouse";
  host: string;
  port?: number;
  database: string;
  username: string;
  passwordEnv?: string;
  table: string;
  timestampColumn?: string;
  messageColumn?: string;
};

export type GenericBackend = LogBackendBase & {
  type: "generic";
  url: string;
  headers?: Record<string, string>;
  headerEnv?: Record<string, string>;
  queryTemplate?: string;
};

export type LlmProviderType =
  | "openai"
  | "deepseek"
  | "qwen"
  | "glm"
  | "moonshot"
  | "minimax"
  | "baichuan"
  | "anthropic"
  | "google"
  | "generic";

export type LlmProvider = {
  id: string;
  type: LlmProviderType;
  name: string;
  enabled: boolean;
  isDefault?: boolean;
  baseURL: string;
  /** API Key 明文；生产环境建议由后端加密存储 */
  apiKey?: string;
  /** 兼容旧配置 */
  apiKeyEnv?: string;
  models: string;
  recommendedModel?: string;
};

export type McpConfig = {
  serverPort: number;
  jwtSecret: string;
};

export function fetchMcpConfig(onError?: OnError) {
  return request<McpConfig>("/config/mcp", undefined, onError);
}

export function updateMcpConfig(config: Partial<McpConfig>, onError?: OnError) {
  return request<{ ok: boolean }>("/config/mcp", { method: "PUT", body: JSON.stringify(config) }, onError);
}

export function generateMcpSecret(onError?: OnError) {
  return request<{ secret: string }>("/config/mcp/generate-secret", { method: "POST" }, onError);
}

export type MemoryConfig = {
  enabled: boolean;
  recallTopK: number;
};

export type MemoryEntry = {
  id: string;
  sessionId: string;
  title: string;
  summary: string;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
};

export function fetchMemoryConfig(onError?: OnError) {
  return request<MemoryConfig>("/config/memory", undefined, onError);
}

export function updateMemoryConfig(config: Partial<MemoryConfig>, onError?: OnError) {
  return request<{ ok: boolean } & MemoryConfig>("/config/memory", { method: "PUT", body: JSON.stringify(config) }, onError);
}

export function listMemories(onError?: OnError) {
  return request<{ memories: MemoryEntry[] }>("/memories", undefined, onError);
}

export function deleteMemory(id: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/memories/${id}`, { method: "DELETE" }, onError);
}

export function fetchLogSystems(onError?: OnError) {
  return request<{ systems: LogBackend[] }>("/config/log-systems", undefined, onError);
}

export function upsertLogSystem(system: LogBackend, onError?: OnError) {
  return request<{ systems: LogBackend[] }>("/config/log-systems", { method: "POST", body: JSON.stringify(system) }, onError);
}

export function deleteLogSystem(id: string, onError?: OnError) {
  return request<{ systems: LogBackend[] }>(`/config/log-systems/${id}`, { method: "DELETE" }, onError);
}

export function testLogSystem(id: string, onError?: OnError) {
  return request<{ ok: boolean; reachable: boolean; error?: string }>(`/config/log-systems/${id}/test`, { method: "POST" }, onError);
}

export function fetchShipStatus(id: string, onError?: OnError) {
  return request<{ ok: boolean; statuses: ShipTargetStatus[] }>(`/config/log-systems/${id}/ship-status`, undefined, onError);
}

export function fetchLlmProviders(onError?: OnError) {
  return request<{ providers: LlmProvider[] }>("/config/llm-providers", undefined, onError);
}

export function upsertLlmProvider(provider: LlmProvider, onError?: OnError) {
  return request<{ ok: boolean; providers: LlmProvider[] }>("/config/llm-providers", { method: "POST", body: JSON.stringify(provider) }, onError);
}

export function deleteLlmProvider(id: string, onError?: OnError) {
  return request<{ ok: boolean; providers: LlmProvider[] }>(`/config/llm-providers/${id}`, { method: "DELETE" }, onError);
}

export function setDefaultLlmProvider(id: string, onError?: OnError) {
  return request<{ ok: boolean; providers: LlmProvider[] }>(`/config/llm-providers/${id}/default`, { method: "POST" }, onError);
}

export function testLlmProvider(id: string, onError?: OnError) {
  return request<{ ok: boolean; reachable: boolean; error?: string }>(`/config/llm-providers/${id}/test`, { method: "POST" }, onError);
}

export type HostAuth =
  | { type: "password"; password?: string; passwordEnv?: string }
  | { type: "privateKey"; privateKey?: string; privateKeyPath?: string; privateKeyEnv?: string; passphrase?: string; passphraseEnv?: string }
  | { type: "agent" }
  | { type: "mcp"; endpoint?: string };

export type HostEntry = {
  name: string;
  hostname: string;
  port?: number;
  username: string;
  auth: HostAuth;
  labels?: Record<string, string>;
  tags?: string[];
};

export function fetchHosts(onError?: OnError) {
  return request<{ hosts: HostEntry[] }>("/config/hosts", undefined, onError);
}

export function saveHost(entry: HostEntry, onError?: OnError) {
  return request<{ ok: boolean; hosts: HostEntry[] }>("/config/hosts", { method: "POST", body: JSON.stringify(entry) }, onError);
}

export function deleteHost(name: string, onError?: OnError) {
  return request<{ ok: boolean; hosts: HostEntry[] }>(`/config/hosts/${name}`, { method: "DELETE" }, onError);
}

export function testHost(name: string, onError?: OnError) {
  return request<{ ok: boolean; reachable: boolean; error?: string }>(`/config/hosts/${name}/test`, { method: "POST" }, onError);
}

export type KnowledgeCase = {
  id: string;
  title: string;
  problemType: string;
  severity: "p0" | "p1" | "p2" | "p3";
  summary: string;
  rootCauses: string[];
  solutions: string[];
  serviceName?: string;
  tags?: string[];
  sourceSessionId?: string;
  createdAt: string;
  resolved: boolean;
};

export function listKnowledgeCases(onError?: OnError) {
  return request<{ cases: KnowledgeCase[] }>("/knowledge/cases", undefined, onError);
}

export function searchKnowledgeCases(query: string, onError?: OnError) {
  return request<{ results: Array<KnowledgeCase & { score: number }> }>(`/knowledge/search?query=${encodeURIComponent(query)}`, undefined, onError);
}

export function addKnowledgeCase(body: Omit<KnowledgeCase, "id" | "createdAt" | "resolved">, onError?: OnError) {
  return request<{ ok: boolean; case: KnowledgeCase }>("/knowledge/cases", { method: "POST", body: JSON.stringify(body) }, onError);
}

// -------------------- 数据源：远端 K8s 集群 --------------------

/**
 * 远端 K8s 集群登记项。
 *
 * 密钥字段（kubeconfig / token / clientCert / clientKey / caCert）只在保存时上行，
 * 后端读取接口一律脱敏，只回传 has* 标记；编辑时留空表示沿用原值。
 */
export type K8sCluster = {
  id: string;
  name: string;
  server?: string;
  authType: "kubeconfig" | "token" | "clientCert";
  kubeconfig?: string;
  token?: string;
  tokenEnv?: string;
  caCert?: string;
  caCertPath?: string;
  clientCert?: string;
  clientKey?: string;
  insecureSkipTlsVerify?: boolean;
  enabled: boolean;
  isDefault?: boolean;
  hasToken?: boolean;
  hasKubeconfig?: boolean;
  hasClientCert?: boolean;
  hasCaCert?: boolean;
};

export type K8sClustersResponse = {
  clusters: K8sCluster[];
  defaultClusterId?: string | null;
  /** 未登记任何集群时为 true：Agent 走进程内 kubeconfig（本地集群） */
  localFallback?: boolean;
};

export function fetchK8sClusters(onError?: OnError) {
  return request<K8sClustersResponse>("/config/k8s-clusters", undefined, onError);
}

export function upsertK8sCluster(cluster: K8sCluster, onError?: OnError) {
  return request<K8sClustersResponse & { ok: boolean }>("/config/k8s-clusters", { method: "POST", body: JSON.stringify(cluster) }, onError);
}

export function deleteK8sCluster(id: string, onError?: OnError) {
  return request<K8sClustersResponse & { ok: boolean }>(`/config/k8s-clusters/${encodeURIComponent(id)}`, { method: "DELETE" }, onError);
}

export function testK8sCluster(id: string, onError?: OnError) {
  return request<{ ok: boolean; reachable: boolean; serverVersion?: string; nodeCount?: number; error?: string }>(
    `/config/k8s-clusters/${encodeURIComponent(id)}/test`,
    { method: "POST" },
    onError,
  );
}

// -------------------- 数据源：Prometheus 指标后端 --------------------

export type PrometheusBackend = {
  id: string;
  type: "prometheus";
  name: string;
  enabled: boolean;
  url: string;
  externalLabels?: Record<string, string>;
  headers?: Record<string, string>;
  headerEnv?: Record<string, string>;
};

/**
 * 数据库方言：mariadb 与 MySQL 协议完全兼容（mysql2 驱动原生支持）。
 * clickhouse / elasticsearch 为规划类型：后端驱动接入前，UI 允许配置但连接测试与
 * SQL 查询将返回"驱动待接入"提示。
 */
export type DatabaseDialect = "sqlite" | "mysql" | "mariadb" | "clickhouse" | "elasticsearch" | "postgres";

export type DatabaseBackend = {
  id: string;
  type: "database";
  name: string;
  enabled: boolean;
  dialect: DatabaseDialect;
  host: string;
  port?: number;
  database?: string;
  username?: string;
  passwordEnv?: string;
  readonly?: boolean;
  maxRows?: number;
};

export type PromSeries = { name: string; points: [number, number][] };

export type PromQueryResponse = {
  ok: boolean;
  error?: string;
  result?: { resultType: string };
  series?: PromSeries[];
};

export type PromTableResponse = {
  ok: boolean;
  error?: string;
  result?: {
    resultType: string;
    samples: Array<{ metric: Record<string, string>; value?: [number, string] }>;
  };
};

export type DbQueryResponse = {
  ok: boolean;
  error?: string;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  total?: number;
  truncated?: boolean;
  reachable?: boolean;
};

export function fetchMetricSystems(onError?: OnError) {
  return request<{ systems: PrometheusBackend[] }>("/config/metric-systems", undefined, onError);
}

export function upsertMetricSystem(system: PrometheusBackend, onError?: OnError) {
  return request<{ ok: boolean; systems: PrometheusBackend[] }>("/config/metric-systems", { method: "POST", body: JSON.stringify(system) }, onError);
}

export function deleteMetricSystem(id: string, onError?: OnError) {
  return request<{ ok: boolean; systems: PrometheusBackend[] }>(`/config/metric-systems/${id}`, { method: "DELETE" }, onError);
}

export function testMetricSystem(id: string, onError?: OnError) {
  return request<{ ok: boolean; reachable: boolean; version?: string; error?: string }>(`/config/metric-systems/${id}/test`, { method: "POST" }, onError);
}

export function fetchDatabaseSystems(onError?: OnError) {
  return request<{ systems: DatabaseBackend[] }>("/config/database-systems", undefined, onError);
}

export function upsertDatabaseSystem(system: DatabaseBackend, onError?: OnError) {
  return request<{ ok: boolean; systems: DatabaseBackend[] }>("/config/database-systems", { method: "POST", body: JSON.stringify(system) }, onError);
}

export function deleteDatabaseSystem(id: string, onError?: OnError) {
  return request<{ ok: boolean; systems: DatabaseBackend[] }>(`/config/database-systems/${id}`, { method: "DELETE" }, onError);
}

export function testDatabaseSystem(id: string, onError?: OnError) {
  return request<{ ok: boolean; reachable: boolean; error?: string }>(`/config/database-systems/${id}/test`, { method: "POST" }, onError);
}

export function promInstantQuery(id: string, query: string, onError?: OnError) {
  return request<PromTableResponse>(`/data-sources/prom/${id}/query`, { method: "POST", body: JSON.stringify({ query }) }, onError);
}

export function promRangeQuery(id: string, query: string, opts?: { start?: string; end?: string; step?: string }, onError?: OnError) {
  return request<PromQueryResponse>(`/data-sources/prom/${id}/query-range`, { method: "POST", body: JSON.stringify({ query, ...opts }) }, onError);
}

export function dbQuery(id: string, sql: string, onError?: OnError) {
  return request<DbQueryResponse>(`/data-sources/db/${id}/query`, { method: "POST", body: JSON.stringify({ sql }) }, onError);
}

// -------------------- 数据源工作台：日志检索 --------------------

export type ElkSearchRow = {
  timestamp?: string;
  "@timestamp"?: string;
  level?: string;
  message?: string;
  service?: string;
  namespace?: string;
  [key: string]: unknown;
};

export function elkSearch(params: {
  namespace?: string;
  index_prefix?: string;
  level?: string;
  keyword?: string;
  limit?: number;
  since?: string;
}, onError?: OnError) {
  return request<{ ok: boolean; error?: string; data?: { total?: number; logs?: ElkSearchRow[]; records?: ElkSearchRow[] } }>(
    "/elk/search",
    { method: "POST", body: JSON.stringify(params) },
    onError,
  );
}

export function wsUrl(sessionId: string) {
  return `${WS_BASE}/ws?sessionId=${sessionId}`;
}

export type LogRelation = { source: string; target: string; relation: string };

export type DrawioGenerateResult = {
  ok: boolean;
  xml: string;
  output_path: string;
  node_count: number;
  edge_count: number;
};

export type DrawioExportResult = {
  ok: boolean;
  output_path: string;
  format: "png" | "svg" | "pdf";
  data: string;
};

export function generateDrawioFlowchart(logRelations: LogRelation[], title?: string, onError?: OnError) {
  return request<DrawioGenerateResult>("/skills/drawio/generate", {
    method: "POST",
    body: JSON.stringify({ log_relations: logRelations, title }),
  }, onError);
}

export function exportDrawioDiagram(inputPath: string, format: "png" | "svg" | "pdf", onError?: OnError) {
  return request<DrawioExportResult>("/skills/drawio/export", {
    method: "POST",
    body: JSON.stringify({ input_path: inputPath, format }),
  }, onError);
}

export function downloadDrawioUrl(path: string) {
  return `${API_BASE}/skills/drawio/download?path=${encodeURIComponent(path)}`;
}

/** 技能声明「我需要哪些能力」+ 当前工具面缺哪几个（服务端算好，前端只渲染） */
export interface SkillCapability {
  id: string;
  label: string;
}

export interface SkillPackageInfo {
  name: string;
  description: string;
  enabled: boolean;
  references: string[];
  scripts: string[];
  assets: string[];
  source?: string;
  version?: string;
  requiresCapabilities?: string[];
  missingCapabilities?: SkillCapability[];
  missingNote?: string;
}

/** 市场里的一个技能：`installed` 来自服务端注册表，不是「有没有被收录」 */
export interface MarketSkill {
  name: string;
  path: string;
  description: string;
  installed: boolean;
  enabled: boolean;
  source?: string | null;
  requiresCapabilities?: string[];
  missingCapabilities?: SkillCapability[];
  missingNote?: string;
}

/** 一个技能集合（GitHub 仓库的一层目录），可整集合安装 */
export interface MarketCollection {
  repo: string;
  label: string;
  description: string;
  collectionPath: string;
  skills: MarketSkill[];
  total: number;
  installedCount: number;
  /** 集合里「装了也跑不全」的技能数 */
  limitedCount?: number;
}

export interface SkillInstallResult {
  ok: boolean;
  name: string;
  /** 整集合安装时可能装了多个 */
  names?: string[];
  collection?: boolean;
  /** 集合里已装过、这次跳过的 */
  skipped?: string[];
}

/** 本地导入（zip 上传 / 手写新建）的结果 */
export interface SkillImportResult {
  ok: boolean;
  name: string;
  names: string[];
  collection: boolean;
  source?: string;
}

export interface SkillDetailFile {
  /** 相对技能目录的路径，如 references/guide.md */
  path: string;
  size: number;
}

export interface SkillDetail {
  name: string;
  description: string;
  enabled: boolean;
  source?: string | null;
  version?: string | null;
  /** 服务端落盘的绝对路径，便于排查 */
  dir: string;
  skillMd: string;
  files: SkillDetailFile[];
  references: string[];
  scripts: string[];
  assets: string[];
}

/* ================= 外部 MCP 服务器 ================= */

export interface McpServerConfig {
  name: string;
  endpoint: string;
  enabled: boolean;
  description?: string;
  /** 只读工具名（远端名字）：列进来的免审批，其余一律按变更类走审批 */
  readOnlyTools?: string[];
}

export interface McpServerStatus extends McpServerConfig {
  toolCount: number;
  tools: string[];
  lastError?: string | null;
  lastRefreshAt?: string | null;
}

export function listMcpServers(onError?: OnError) {
  return request<{ servers: McpServerStatus[] }>("/mcp/servers", undefined, onError);
}

export function updateMcpServers(servers: McpServerConfig[], onError?: OnError) {
  return request<{ ok: boolean; servers: McpServerStatus[] }>(
    "/mcp/servers",
    { method: "PUT", body: JSON.stringify({ servers }) },
    onError,
  );
}

export function refreshMcpServers(onError?: OnError) {
  return request<{ ok: boolean; servers: McpServerStatus[] }>("/mcp/servers/refresh", { method: "POST" }, onError);
}

export function listSkills(onError?: OnError) {
  return request<{ skills: SkillPackageInfo[] }>("/skills", undefined, onError);
}

export function listSkillMarket(onError?: OnError) {
  return request<{ collections: MarketCollection[] }>("/skills/market", undefined, onError);
}

export function installSkill(
  body: { repo: string; path: string; ref?: string; token?: string },
  onError?: OnError
) {
  return request<SkillInstallResult>("/skills/install", {
    method: "POST",
    body: JSON.stringify(body),
  }, onError);
}

export function setSkillEnabled(name: string, enabled: boolean, onError?: OnError) {
  return request<{ ok: boolean }>(`/skills/${encodeURIComponent(name)}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  }, onError);
}

export function uninstallSkill(name: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/skills/${encodeURIComponent(name)}`, { method: "DELETE" }, onError);
}

/**
 * 上传 zip 技能包。走 multipart，不能复用 request()：那里固定写死了 JSON 头。
 * 409 表示同名技能已存在，调用方据此提示「覆盖」。
 */
export async function uploadSkillPackage(
  file: File,
  overwrite: boolean,
  onError?: OnError,
): Promise<SkillImportResult | undefined> {
  try {
    const token = getAuthToken();
    const form = new FormData();
    form.append("file", file, file.name);
    form.append("overwrite", overwrite ? "true" : "false");
    const res = await fetch(`${API_BASE}/skills/upload`, {
      method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      body: form,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err: ApiError = {
        message: apiErrorMessage(text, `上传失败（HTTP ${res.status}）`, res.status),
        status: res.status,
      };
      onError?.(err);
      return undefined;
    }
    return (await res.json()) as SkillImportResult;
  } catch (err) {
    onError?.({ message: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/** 手写新建技能：frontmatter 由服务端按 name/description 生成 */
export function createSkill(
  body: { name: string; description: string; content: string; overwrite?: boolean },
  onError?: OnError,
) {
  return request<SkillImportResult>("/skills/create", { method: "POST", body: JSON.stringify(body) }, onError);
}

export function getSkillDetail(name: string, onError?: OnError) {
  return request<SkillDetail>(`/skills/${encodeURIComponent(name)}/detail`, undefined, onError);
}

/** 只改 SKILL.md 正文，references/scripts 等附件保持原样 */
export function updateSkillContent(name: string, content: string, onError?: OnError) {
  return request<{ ok: boolean; name: string }>(
    `/skills/${encodeURIComponent(name)}/content`,
    { method: "PUT", body: JSON.stringify({ content }) },
    onError,
  );
}

// -------------------- Skill Factory：从诊断会话沉淀技能 --------------------

export type FactorySession = {
  id: string;
  title: string;
  concluded?: { summary?: string } | null;
  planSteps?: number;
  tools?: string[];
  status?: string;
};

export type FactoryDraft = {
  name: string;
  content: string;
  path?: string;
  sessionId?: string;
  source?: string;
};

export function listFactorySessions(onError?: OnError) {
  return request<{ sessions: FactorySession[] }>("/skills/factory/sessions", undefined, onError);
}

export function generateFactoryDraft(sessionId: string, onError?: OnError) {
  return request<{ ok: boolean } & FactoryDraft>(
    "/skills/factory/generate",
    { method: "POST", body: JSON.stringify({ sessionId }) },
    onError,
  );
}

export function listFactoryPending(onError?: OnError) {
  return request<{ drafts: FactoryDraft[] }>("/skills/factory/pending", undefined, onError);
}

export function approveFactoryDraft(name: string, content: string, onError?: OnError) {
  return request<{ ok: boolean; name: string }>(
    "/skills/factory/approve",
    { method: "POST", body: JSON.stringify({ name, content }) },
    onError,
  );
}

export function rejectFactoryDraft(name: string, onError?: OnError) {
  return request<{ ok: boolean }>(
    "/skills/factory/reject",
    { method: "POST", body: JSON.stringify({ name }) },
    onError,
  );
}

// -------------------- 会话产物（Artifacts，P3） --------------------

export type Artifact = {
  id: string;
  sessionId?: string | null;
  name: string;
  path: string;
  mime: string;
  size: number;
  kind?: string | null;
  sha256?: string | null;
  createdAt: string;
  downloadUrl: string;
};

export function listArtifacts(sessionId?: string, onError?: OnError) {
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
  return request<{ artifacts: Artifact[]; count: number }>(`/artifacts${qs}`, undefined, onError);
}

export function deleteArtifact(id: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/artifacts/${encodeURIComponent(id)}`, { method: "DELETE" }, onError);
}

export function artifactDownloadUrl(id: string): string {
  return `${API_BASE}/artifacts/${encodeURIComponent(id)}/download`;
}

// -------------------- Trace 数据源（Jaeger / Tempo，P2） --------------------

export type TraceBackend = {
  id: string;
  type: "jaeger" | "tempo" | string;
  name: string;
  url: string;
  enabled: boolean;
  headers?: Record<string, string>;
  headerEnv?: Record<string, string>;
};

export function fetchTraceSystems(onError?: OnError) {
  return request<{ systems: TraceBackend[] }>("/config/trace-systems", undefined, onError);
}

export function upsertTraceSystem(system: TraceBackend, onError?: OnError) {
  return request<{ ok: boolean; systems: TraceBackend[] }>("/config/trace-systems", {
    method: "POST",
    body: JSON.stringify(system),
  }, onError);
}

export function deleteTraceSystem(id: string, onError?: OnError) {
  return request<{ ok: boolean; systems: TraceBackend[] }>(
    `/config/trace-systems/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    onError,
  );
}

export function testTraceSystem(id: string, onError?: OnError) {
  return request<{ ok?: boolean; reachable?: boolean; services?: string[]; count?: number; error?: string }>(
    `/config/trace-systems/${encodeURIComponent(id)}/test`,
    { method: "POST" },
    onError,
  );
}

// -------------------- 定时任务（Schedules，P2） --------------------

export type Schedule = {
  id: string;
  name: string;
  cron: string;
  prompt: string;
  enabled: boolean;
  skills: string[];
  userId?: string | null;
  createdAt?: string;
  updatedAt?: string;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  runCount?: number;
  lastSessionId?: string | null;
  lastError?: string | null;
};

export type SchedulerStatus = {
  running: boolean;
  tickSeconds: number;
  count: number;
  enabledCount?: number;
  nextRunAt?: string | null;
};

export function listSchedules(onError?: OnError) {
  return request<{ schedules: Schedule[] }>("/schedules", undefined, onError);
}

export function fetchSchedulerStatus(onError?: OnError) {
  return request<SchedulerStatus>("/schedules/status", undefined, onError);
}

export function validateCron(cron: string, onError?: OnError) {
  return request<{ ok: boolean; nextRun: string }>("/schedules/validate", {
    method: "POST",
    body: JSON.stringify({ cron }),
  }, onError);
}

export function createSchedule(
  body: { name?: string; cron: string; prompt: string; enabled?: boolean; skills?: string[] },
  onError?: OnError,
) {
  return request<{ ok: boolean; schedule: Schedule }>("/schedules", {
    method: "POST",
    body: JSON.stringify(body),
  }, onError);
}

export function updateSchedule(
  id: string,
  body: Partial<Pick<Schedule, "name" | "cron" | "prompt" | "enabled" | "skills">>,
  onError?: OnError,
) {
  return request<{ ok: boolean; schedule: Schedule }>(`/schedules/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }, onError);
}

export function deleteSchedule(id: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/schedules/${encodeURIComponent(id)}`, { method: "DELETE" }, onError);
}

export function runSchedule(id: string, onError?: OnError) {
  return request<{ ok: boolean; sessionId?: string; schedule?: Schedule; error?: string | null }>(
    `/schedules/${encodeURIComponent(id)}/run`,
    { method: "POST" },
    onError,
  );
}

// -------------------- 评测与回流（Eval + LLM-as-judge，P2） --------------------

export type EvalCase = {
  id: string;
  case: { id?: string; name?: string; message?: string; expected?: string; [key: string]: unknown };
  source_session_id?: string | null;
  origin: string;
  created_at: string;
  updated_at: string;
};

export type JudgementResult = {
  ok: boolean;
  sessionId: string;
  status: string;
  score: number;
  verdict: "pass" | "fail";
  rationale: string;
  strengths?: string[];
  weaknesses?: string[];
  hallucination_risk?: number;
  mode?: string;
  error?: string;
};

export type EvalRun = {
  id: string;
  case_id: string;
  session_id?: string | null;
  passed: boolean;
  score: number;
  detail_json?: string | null;
  created_at: string;
};

export function listEvalCases(onError?: OnError) {
  return request<{ cases: EvalCase[]; count: number; casesDir: string }>("/eval/cases", undefined, onError);
}

export function deleteEvalCase(id: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/eval/cases/${encodeURIComponent(id)}`, { method: "DELETE" }, onError);
}

export function judgeSession(
  body: { sessionId: string; expected?: string; allowLlm?: boolean },
  onError?: OnError,
) {
  return request<JudgementResult>("/eval/judge", {
    method: "POST",
    body: JSON.stringify(body),
  }, onError);
}

export function promoteSession(
  body: { sessionId: string; id?: string; expected?: string },
  onError?: OnError,
) {
  return request<{ ok: boolean; case: EvalCase }>("/eval/promote", {
    method: "POST",
    body: JSON.stringify(body),
  }, onError);
}

export function listEvalRuns(caseId?: string, limit = 50, onError?: OnError) {
  const params = new URLSearchParams();
  if (caseId) params.set("caseId", caseId);
  params.set("limit", String(limit));
  return request<{ runs: EvalRun[]; count: number }>(`/eval/runs?${params.toString()}`, undefined, onError);
}

// -------------------- 会话级免审批白名单 --------------------

export type SessionAllowEntry = {
  skill: string;
  tool: string;
  createdAt: string;
  createdBy?: string | null;
};

export function fetchSessionAllowlist(sessionId: string, onError?: OnError) {
  return request<{ allowlist: SessionAllowEntry[] }>(
    `/sessions/${encodeURIComponent(sessionId)}/allowlist`,
    undefined,
    onError,
  );
}

export function addSessionAllowlist(sessionId: string, skill: string, tool: string, onError?: OnError) {
  return request<{ ok: boolean; allowlist: SessionAllowEntry[] }>(
    `/sessions/${encodeURIComponent(sessionId)}/allowlist`,
    { method: "POST", body: JSON.stringify({ skill, tool }) },
    onError,
  );
}

export type LlmModelOption = { id: string; label: string; hint?: string };
export type LlmModelGroup = {
  providerId: string;
  providerName: string;
  isDefault?: boolean;
  models: LlmModelOption[];
};

/** 可选模型清单（只含已启用 Provider）：底部模型 pill 的下拉数据源 */
export function fetchLlmModels(onError?: OnError) {
  return request<{ groups: LlmModelGroup[] }>("/config/llm-models", undefined, onError);
}

/** 会话级执行策略：审批力度 / 变更权限 / 模型覆盖 */
/** 策略补丁：policy 的四个开关之外，skills 走会话的 pinnedSkills（它不在 SessionPolicy 里） */
export type SessionPolicyPatch = Partial<SessionPolicy> & { skills?: string[] };

export function updateSessionPolicy(sessionId: string, patch: SessionPolicyPatch, onError?: OnError) {
  return request<{
    ok: boolean;
    policy: SessionPolicy;
    pinnedSkills: string[];
    session: AgentSession;
  }>(
    `/sessions/${encodeURIComponent(sessionId)}/policy`,
    { method: "POST", body: JSON.stringify(patch) },
    onError,
  );
}

export function removeSessionAllowlist(sessionId: string, skill: string, tool: string, onError?: OnError) {
  return request<{ ok: boolean; allowlist: SessionAllowEntry[] }>(
    `/sessions/${encodeURIComponent(sessionId)}/allowlist/${encodeURIComponent(skill)}/${encodeURIComponent(tool)}`,
    { method: "DELETE" },
    onError,
  );
}

// -------------------- 知识库单条详情 --------------------

export function fetchKnowledgeCase(id: string, onError?: OnError) {
  return request<KnowledgeCase>(`/knowledge/cases/${encodeURIComponent(id)}`, undefined, onError);
}

export function deleteKnowledgeCase(id: string, onError?: OnError) {
  return request<{ ok: boolean }>(`/knowledge/cases/${encodeURIComponent(id)}`, { method: "DELETE" }, onError);
}

// -------------------- LLM 调用明细（逐次用量） --------------------

export type LlmCall = {
  id: string;
  session_id?: string | null;
  provider_id?: string | null;
  model: string;
  call_type: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  latency_ms: number;
  cost: number;
  created_at: string;
};

export function fetchUsageCalls(sessionId?: string, limit = 100, onError?: OnError) {
  const params = new URLSearchParams();
  if (sessionId) params.set("sessionId", sessionId);
  params.set("limit", String(limit));
  return request<{ calls: LlmCall[] }>(`/usage/calls?${params.toString()}`, undefined, onError);
}

// -------------------- 代码沙箱 --------------------

export interface SandboxStatus {
  /** 沙箱是否启用（关闭时 sandbox.run 不进工具面） */
  enabled: boolean;
  image?: string | null;
  namespace?: string | null;
  limits?: { cpu?: string; memory?: string };
  /** 启动探针的实测结论：true=确认断网，false=能出网，null=没测出来 */
  networkBlocked?: boolean | null;
  isolationChecked?: boolean;
  isolationCheckedAt?: string | null;
  isolationError?: string | null;
  /** 探针原始输出，排查时能直接看到哪些地址通了 */
  isolationStdout?: string | null;
}

export function fetchSandboxStatus(onError?: OnError) {
  return request<SandboxStatus>("/sandbox/status", undefined, onError);
}

/** 重新跑一次隔离探测（真起一个 Job，可能要十几秒） */
export function probeSandbox(onError?: OnError) {
  // 只回 networkBlocked / isolation* 这几个字段，其余状态要重新拉 /sandbox/status
  return request<Partial<SandboxStatus>>("/sandbox/probe", { method: "POST" }, onError);
}
