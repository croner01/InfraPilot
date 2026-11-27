import { describe, expect, it } from "vitest";

import type { TopoEdge, TopoNode } from "./api.js";
import {
  buildIndex,
  connectedComponent,
  downstreamOf,
  emptyEdgeHint,
  filterGraph,
  isProblemNode,
  matchNode,
  neighborIds,
  searchHits,
  topoStats,
  upstreamOf,
} from "./topo-graph.js";

const node = (id: string, patch: Partial<TopoNode> = {}): TopoNode => ({
  id,
  label: id.split("/")[1] ?? id,
  kind: "service",
  ns: id.split("/")[0] ?? "default",
  status: "ok",
  ...patch,
});

const edge = (from: string, to: string, status: TopoNode["status"] = "ok"): TopoEdge => ({ from, to, status });

const NODES: TopoNode[] = [
  node("default/ing", { kind: "ingress" }),
  node("default/web"),
  node("default/api"),
  node("default/mysql", { kind: "data" }),
  node("ops/stale", { status: "idle" }),
];

const EDGES: TopoEdge[] = [
  edge("default/ing", "default/web"),
  edge("default/web", "default/api"),
  edge("default/api", "default/mysql"),
];

describe("topo graph relations", () => {
  it("按边的方向建立上下游索引，悬空边被忽略", () => {
    const idx = buildIndex(NODES, [...EDGES, edge("default/web", "ghost/missing")]);
    expect(downstreamOf(idx, "default/web")).toEqual(["default/api"]);
    expect(upstreamOf(idx, "default/web")).toEqual(["default/ing"]);
    expect(upstreamOf(idx, "default/ing")).toEqual([]);
    expect(downstreamOf(idx, "ghost/missing")).toEqual([]);
  });

  it("邻居集合含自身，用于高亮一条链路", () => {
    const idx = buildIndex(NODES, EDGES);
    expect([...neighborIds(idx, "default/web")].sort()).toEqual(["default/api", "default/ing", "default/web"]);
    expect([...neighborIds(idx, "ops/stale")]).toEqual(["ops/stale"]);
  });

  it("idle 不算问题，alert 文案算", () => {
    expect(isProblemNode(node("a/b", { status: "idle" }))).toBe(false);
    expect(isProblemNode(node("a/b", { status: "warn" }))).toBe(true);
    expect(isProblemNode(node("a/b", { alert: "OOMKilled" }))).toBe(true);
  });
});

describe("topo search & filters", () => {
  it("搜索命中名称、命名空间与标签值，大小写不敏感", () => {
    const withLabel = node("default/redis", { labels: { app: "CachePool" } });
    expect(matchNode(withLabel, "REDIS")).toBe(true);
    expect(matchNode(withLabel, "default")).toBe(true);
    expect(matchNode(withLabel, "cachepool")).toBe(true);
    expect(matchNode(withLabel, "mysql")).toBe(false);
    expect(searchHits([withLabel, ...NODES], "redis")).toHaveLength(1);
    expect(searchHits(NODES, "  ")).toEqual([]);
  });

  it("按状态筛选：problem 覆盖 err/warn 但不含 idle", () => {
    const nodes = [
      node("a/ok", { status: "ok" }),
      node("a/err", { status: "err" }),
      node("a/warn", { status: "warn" }),
      node("a/idle", { status: "idle" }),
    ];
    const problem = filterGraph(nodes, [], { status: "problem" });
    expect(problem.nodes.map((n) => n.label).sort()).toEqual(["err", "warn"]);

    const idle = filterGraph(nodes, [], { status: "idle" });
    expect(idle.nodes.map((n) => n.label)).toEqual(["idle"]);
  });

  it("按类型筛选会裁掉相关边，但保留入口节点避免图断头", () => {
    const { nodes, edges } = filterGraph(NODES, EDGES, { kinds: new Set(["data"]) });
    expect(nodes.map((n) => n.id).sort()).toEqual(["default/ing", "default/mysql"]);
    expect(edges).toEqual([]); // mysql 与 ing 之间没有直达边
  });

  it("连通子图只留与该节点连通的节点", () => {
    const comp = connectedComponent(NODES, EDGES, "default/api");
    expect([...comp].sort()).toEqual(["default/api", "default/ing", "default/mysql", "default/web"]);
    expect(connectedComponent(NODES, EDGES, "nobody").size).toBe(0);
  });
});

describe("topo stats", () => {
  it("健康率不把未部署算进分母", () => {
    const stats = topoStats(
      [
        node("a/1"),
        node("a/2"),
        node("a/3", { status: "err" }),
        node("a/4", { status: "idle" }),
      ],
      EDGES,
    );
    expect(stats).toMatchObject({ nodes: 4, edges: 3, ok: 2, err: 1, idle: 1, problem: 1 });
    expect(stats.healthRate).toBe(67); // 2/3
  });

  it("全是未部署时健康率给 100%，避免 0/0 变 NaN", () => {
    expect(topoStats([node("a/x", { status: "idle" })], []).healthRate).toBe(100);
    expect(topoStats([], []).healthRate).toBe(100);
  });

  it("只在有节点却没边时解释原因", () => {
    expect(emptyEdgeHint(0, 0)).toBeNull();
    expect(emptyEdgeHint(3, 1)).toBeNull();
    expect(emptyEdgeHint(3, 0)).toContain("Trace");
  });
});
