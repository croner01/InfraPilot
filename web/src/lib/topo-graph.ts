// 拓扑图的"读图"能力（纯函数）：邻接关系、上下游追溯、过滤、连通子图、统计。
// 页面只负责渲染，这些逻辑单独可测。

import type { TopoEdge, TopoNode, TopoNodeKind } from "./api.js";

export type TopoStatusFilter = "all" | "problem" | "err" | "warn" | "idle";

export type TopoGraphIndex = {
  /** id → 它的下游（本节点指向的节点，即"我依赖谁"） */
  out: Map<string, string[]>;
  /** id → 它的上游（指向本节点的节点，即"谁依赖我"） */
  in: Map<string, string[]>;
};

export function buildIndex(nodes: TopoNode[], edges: TopoEdge[]): TopoGraphIndex {
  const alive = new Set(nodes.map((n) => n.id));
  const out = new Map<string, string[]>();
  const inc = new Map<string, string[]>();
  for (const e of edges) {
    if (!alive.has(e.from) || !alive.has(e.to)) continue;
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e.to);
    (inc.get(e.to) ?? inc.set(e.to, []).get(e.to)!).push(e.from);
  }
  return { out, in: inc };
}

export function downstreamOf(index: TopoGraphIndex, id: string): string[] {
  return index.out.get(id) ?? [];
}

export function upstreamOf(index: TopoGraphIndex, id: string): string[] {
  return index.in.get(id) ?? [];
}

/** 自身 + 直接上下游，用于 hover/选中时高亮一条链路、压暗其余。 */
export function neighborIds(index: TopoGraphIndex, id: string): Set<string> {
  const set = new Set<string>([id]);
  for (const x of downstreamOf(index, id)) set.add(x);
  for (const x of upstreamOf(index, id)) set.add(x);
  return set;
}

/** 节点是否"有问题"：异常 / 告警 / 带告警文案。未部署（idle）不算问题。 */
export function isProblemNode(n: TopoNode): boolean {
  return n.status === "err" || n.status === "warn" || Boolean(n.alert);
}

export function matchesStatus(n: TopoNode, filter: TopoStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "problem") return isProblemNode(n);
  return n.status === filter;
}

/** 搜索：名称 / 命名空间 / 标签值 都参与匹配，大小写不敏感。 */
export function matchNode(n: TopoNode, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  if (n.label.toLowerCase().includes(q) || n.ns.toLowerCase().includes(q)) return true;
  return Object.entries(n.labels ?? {}).some(
    ([k, v]) => k.toLowerCase().includes(q) || String(v).toLowerCase().includes(q),
  );
}

export type TopoFilterOptions = {
  status?: TopoStatusFilter;
  /** null / undefined 表示不按类型过滤；入口节点（ingress）无论选什么都保留，否则图会断头。 */
  kinds?: Set<TopoNodeKind> | null;
};

/**
 * 按状态 / 类型裁剪图。
 * 搜索不走这里 —— 搜索是"高亮+定位"，把没命中的节点删掉会让图突然散架。
 */
export function filterGraph(
  nodes: TopoNode[],
  edges: TopoEdge[],
  { status = "all", kinds = null }: TopoFilterOptions = {},
): { nodes: TopoNode[]; edges: TopoEdge[] } {
  const kept = nodes.filter((n) => {
    if (kinds && kinds.size > 0 && !kinds.has(n.kind) && n.kind !== "ingress") return false;
    return matchesStatus(n, status);
  });
  const ids = new Set(kept.map((n) => n.id));
  return { nodes: kept, edges: edges.filter((e) => ids.has(e.from) && ids.has(e.to)) };
}

export function searchHits(nodes: TopoNode[], query: string): TopoNode[] {
  if (!query.trim()) return [];
  return nodes.filter((n) => matchNode(n, query));
}

/** 以某个节点为起点，沿边（无向）能走到的一整个连通子图。 */
export function connectedComponent(nodes: TopoNode[], edges: TopoEdge[], rootId: string): Set<string> {
  const alive = new Set(nodes.map((n) => n.id));
  if (!alive.has(rootId)) return new Set();
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
  };
  for (const e of edges) {
    if (!alive.has(e.from) || !alive.has(e.to)) continue;
    link(e.from, e.to);
    link(e.to, e.from);
  }
  const seen = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

export type TopoStats = {
  nodes: number;
  edges: number;
  err: number;
  warn: number;
  idle: number;
  ok: number;
  problem: number;
  /** 已部署节点里正常的占比（0–100，未部署不计入分母） */
  healthRate: number;
};

export function topoStats(nodes: TopoNode[], edges: TopoEdge[]): TopoStats {
  let err = 0;
  let warn = 0;
  let idle = 0;
  let ok = 0;
  for (const n of nodes) {
    if (n.status === "err") err += 1;
    else if (n.status === "warn") warn += 1;
    else if (n.status === "idle") idle += 1;
    else ok += 1;
  }
  const deployed = nodes.length - idle;
  return {
    nodes: nodes.length,
    edges: edges.length,
    err,
    warn,
    idle,
    ok,
    problem: err + warn,
    healthRate: deployed > 0 ? Math.round((ok / deployed) * 100) : 100,
  };
}

/** 没有调用边时的解释（真实集群里常见：Service selector 没匹配上、或未接 Trace）。 */
export function emptyEdgeHint(nodeCount: number, edgeCount: number): string | null {
  if (edgeCount > 0 || nodeCount === 0) return null;
  return "未发现调用边：Service 的 selector 未匹配到工作负载，或该集群尚未接入 Trace（Jaeger/Tempo）数据源。";
}
