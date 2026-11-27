import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchTopology, type TopoEdge, type TopoNode, type TopoNodeKind } from "../lib/api.js";
import { copyText } from "../lib/clipboard.js";
import { NODE_H, NODE_W, layout } from "../lib/topo-layout.js";
import {
  buildIndex,
  connectedComponent,
  downstreamOf,
  emptyEdgeHint,
  filterGraph,
  neighborIds,
  searchHits,
  topoStats,
  upstreamOf,
  type TopoStatusFilter,
} from "../lib/topo-graph.js";
import { wrapLabel } from "../lib/topo-label.js";
import {
  centerOn,
  clampZoom,
  fitTransform,
  nextZoomStep,
  panBy,
  wheelZoomFactor,
  zoomAtCenter,
  zoomAtPoint,
  zoomPercent,
  type Transform,
} from "../lib/topo-view.js";
import "./topology.css";

/**
 * 服务拓扑页
 * 数据来源：GET /api/topology（K8s Namespace → Deployment/StatefulSet → Service → Ingress 聚合）。
 *
 * 交互：滚轮缩放（锚定光标）/ 拖拽平移 / 双击适应 / 搜索定位 / 状态与类型筛选 /
 * hover 高亮一条链路 / 只看某节点的连通子图 / 导出 SVG·PNG·JSON。
 */

type NotifyFn = (msg: string, type?: "error" | "success") => void;

interface TopologyPageProps {
  notify?: NotifyFn;
  /** 一键诊断：由 App 建会话并注入节点上下文 */
  onDiagnose?: (ns: string, name: string, kind: string) => void;
}

const KIND_META: Record<TopoNodeKind, { label: string; color: string }> = {
  ingress: { label: "入口", color: "#0891b2" },
  service: { label: "业务服务", color: "#2563eb" },
  openstack: { label: "OpenStack 组件", color: "#7c3aed" },
  data: { label: "数据存储", color: "#d97706" },
  middleware: { label: "中间件", color: "#16a34a" },
};

const STATUS_COLOR: Record<TopoNode["status"], string> = {
  ok: "#16a34a",
  warn: "#d97706",
  err: "#dc2626",
  idle: "#94a3b8",
};

// idle = 未部署副本（desired=0），是"没启用"而非"出故障"，用中性灰且不参与异常计数。
const STATUS_LABEL: Record<TopoNode["status"], string> = {
  ok: "● 正常运行",
  warn: "● 存在告警",
  err: "● 异常",
  idle: "○ 未部署副本",
};

const NODE_STROKE: Record<TopoNode["status"], string> = {
  ok: "#d0d5dd",
  warn: "#d97706",
  err: "#dc2626",
  idle: "#cbd5e1",
};

const STATUS_FILTERS: { key: TopoStatusFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "problem", label: "有问题" },
  { key: "err", label: "异常" },
  { key: "warn", label: "告警" },
  { key: "idle", label: "未部署" },
];

const WHEEL_MODE_KEY = "infrapilot.uiState.topoWheelMode";

/** 自动适应时的缩放下限：低于这个值字就看不清了，改为保留可拖拽的画布。 */
const MIN_FIT_ZOOM = 0.68;

type WheelMode = "zoom" | "pan";

function readWheelMode(): WheelMode {
  try {
    return localStorage.getItem(WHEEL_MODE_KEY) === "pan" ? "pan" : "zoom";
  } catch {
    return "zoom";
  }
}

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function TopologyPage({ notify, onDiagnose }: TopologyPageProps) {
  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState(false);
  const [nodes, setNodes] = useState<TopoNode[]>([]);
  const [edges, setEdges] = useState<TopoEdge[]>([]);
  const [generatedAt, setGeneratedAt] = useState<string | null>(null);

  const [selected, setSelected] = useState<TopoNode | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [nsFilter, setNsFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<TopoStatusFilter>("all");
  const [kindFilter, setKindFilter] = useState<Set<TopoNodeKind> | null>(null);
  const [query, setQuery] = useState("");
  const [hitCursor, setHitCursor] = useState(0);
  const [isolate, setIsolate] = useState(false);
  const [wheelMode, setWheelMode] = useState<WheelMode>(readWheelMode);
  const [exportOpen, setExportOpen] = useState(false);

  const [view, setView] = useState<Transform>({ k: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const load = useCallback(
    async (namespace?: string) => {
      setScanning(true);
      const res = await fetchTopology(namespace, (err) => notify?.(err.message));
      setScanning(false);
      if (!res) return;
      setNodes(res.nodes);
      setEdges(res.edges);
      setGeneratedAt(res.generatedAt ?? null);
      setDiscovered(true);
      setSelected(null);
      setQuery("");
      setHitCursor(0);
      setIsolate(false);
    },
    [notify],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const namespaces = useMemo(() => ["all", ...Array.from(new Set(nodes.map((n) => n.ns)))], [nodes]);

  // 命名空间 → 状态 → 类型 三层过滤；搜索不参与裁剪，只做高亮（否则图会突然散架）。
  const nsScoped = useMemo(() => {
    const kept = nsFilter === "all" ? nodes : nodes.filter((n) => n.ns === nsFilter || n.kind === "ingress");
    const ids = new Set(kept.map((n) => n.id));
    return { nodes: kept, edges: edges.filter((e) => ids.has(e.from) && ids.has(e.to)) };
  }, [nodes, edges, nsFilter]);

  const filtered = useMemo(
    () => filterGraph(nsScoped.nodes, nsScoped.edges, { status: statusFilter, kinds: kindFilter }),
    [nsScoped, statusFilter, kindFilter],
  );

  // 「只看这条链路」：以选中节点为根的连通子图
  const scoped = useMemo(() => {
    if (!isolate || !selected) return filtered;
    const comp = connectedComponent(filtered.nodes, filtered.edges, selected.id);
    if (comp.size === 0) return filtered;
    return {
      nodes: filtered.nodes.filter((n) => comp.has(n.id)),
      edges: filtered.edges.filter((e) => comp.has(e.from) && comp.has(e.to)),
    };
  }, [filtered, isolate, selected]);

  const { pos, width, height } = useMemo(() => layout(scoped.nodes, scoped.edges), [scoped]);
  const index = useMemo(() => buildIndex(scoped.nodes, scoped.edges), [scoped]);
  const stats = useMemo(() => topoStats(scoped.nodes, scoped.edges), [scoped]);
  const nodeById = useMemo(() => new Map(scoped.nodes.map((n) => [n.id, n])), [scoped.nodes]);

  const hits = useMemo(() => searchHits(scoped.nodes, query), [scoped.nodes, query]);
  const hitIds = useMemo(() => new Set(hits.map((n) => n.id)), [hits]);

  const activeId = hovered ?? selected?.id ?? null;
  const related = useMemo(() => (activeId ? neighborIds(index, activeId) : null), [activeId, index]);

  const fit = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const t = fitTransform(el.clientWidth, el.clientHeight, width, height, 30, 1);
    // 整幅缩到 68% 以下时节点名就看不清了：宁可让用户拖一下，也不把字缩成蚂蚁
    if (t.k < MIN_FIT_ZOOM) {
      setView({ k: MIN_FIT_ZOOM, x: 24, y: 24 });
      return;
    }
    setView(t);
  }, [width, height]);

  // 数据/过滤/隔离变化后自动适应画布；容器尺寸变化也重新贴合。
  useEffect(() => {
    fit();
  }, [fit, discovered, nsFilter, isolate, statusFilter, kindFilter]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);

  // 滚轮：默认缩放（锚定光标），可切到平移模式；Shift 横向平移、Ctrl/⌘ 恒为缩放。
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const py = e.clientY - rect.top;
      if (e.shiftKey || (wheelMode === "pan" && !e.ctrlKey && !e.metaKey)) {
        const horizontal = e.shiftKey;
        setView((t) => panBy(t, horizontal ? -e.deltaY : 0, horizontal ? 0 : -e.deltaY));
        return;
      }
      setView((t) => zoomAtPoint(t, t.k * wheelZoomFactor(e.deltaY), px, py));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [wheelMode]);

  const zoomTo = useCallback((k: number) => {
    const el = viewportRef.current;
    if (!el) return;
    setView((t) => zoomAtCenter(t, clampZoom(k), el.clientWidth, el.clientHeight));
  }, []);

  const focusNode = useCallback(
    (id: string) => {
      const el = viewportRef.current;
      const p = pos[id];
      const node = nodeById.get(id);
      if (node) setSelected(node);
      if (!el || !p) return;
      const target = view.k < 0.7 ? 1 : view.k;
      setView((t) => {
        const zoomed = { ...t, k: target };
        return centerOn(zoomed, p.x + NODE_W / 2, p.y + NODE_H / 2, el.clientWidth, el.clientHeight);
      });
    },
    [pos, nodeById, view.k],
  );

  // 拖拽平移：起点落在节点/边上时不接管，避免吃掉 click。
  const dragRef = useRef<{ id: number; x: number; y: number; moved: boolean } | null>(null);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as Element).closest(".topo-node, .topo-edge")) return;
    dragRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 3) return;
    d.moved = true;
    d.x = e.clientX;
    d.y = e.clientY;
    setDragging(true);
    setView((t) => panBy(t, dx, dy));
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d && !d.moved) {
      setSelected(null);
      setHovered(null);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const keys: Record<string, () => void> = {
      "+": () => zoomTo(nextZoomStep(view.k, 1)),
      "=": () => zoomTo(nextZoomStep(view.k, 1)),
      "-": () => zoomTo(nextZoomStep(view.k, -1)),
      _: () => zoomTo(nextZoomStep(view.k, -1)),
      "0": fit,
      ArrowUp: () => setView((t) => panBy(t, 0, 60)),
      ArrowDown: () => setView((t) => panBy(t, 0, -60)),
      ArrowLeft: () => setView((t) => panBy(t, 60, 0)),
      ArrowRight: () => setView((t) => panBy(t, -60, 0)),
      Escape: () => setSelected(null),
    };
    const fn = keys[e.key];
    if (!fn) return;
    e.preventDefault();
    fn();
  };

  const handleDiscover = () => {
    void load(nsFilter === "all" ? undefined : nsFilter);
  };

  const submitSearch = (dir: 1 | -1) => {
    if (hits.length === 0) return;
    const next = (hitCursor + dir + hits.length) % hits.length;
    setHitCursor(next);
    focusNode(hits[next].id);
  };

  const toggleKind = (kind: TopoNodeKind) => {
    setKindFilter((prev) => {
      const base = prev ?? (["service", "openstack", "data", "middleware"] as TopoNodeKind[]);
      const next = new Set(base);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next.size === 0 || next.size === 4 ? null : next;
    });
  };

  const changeWheelMode = (mode: WheelMode) => {
    setWheelMode(mode);
    try {
      localStorage.setItem(WHEEL_MODE_KEY, mode);
    } catch {
      /* 隐私模式下忽略 */
    }
  };

  /** 导出用：克隆当前 SVG 并补上 xmlns / 尺寸，去掉仅交互用的类。 */
  const serializeSvg = (): string | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));
    clone.removeAttribute("class");
    clone.querySelectorAll(".topo-node--dim").forEach((el) => el.classList.remove("topo-node--dim"));
    return new XMLSerializer().serializeToString(clone);
  };

  const exportSvg = () => {
    const text = serializeSvg();
    setExportOpen(false);
    if (!text) return notify?.("画布还没渲染完成，请稍后再试", "error");
    downloadBlob(new Blob([text], { type: "image/svg+xml;charset=utf-8" }), `topology-${stamp()}.svg`);
    notify?.("已导出 SVG");
  };

  const exportPng = () => {
    const text = serializeSvg();
    setExportOpen(false);
    if (!text) return notify?.("画布还没渲染完成，请稍后再试", "error");
    const img = new Image();
    img.onload = () => {
      const scale = 2;
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return notify?.("当前浏览器不支持导出 PNG", "error");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob((blob) => {
        if (!blob) return notify?.("导出 PNG 失败", "error");
        downloadBlob(blob, `topology-${stamp()}.png`);
        notify?.("已导出 PNG");
      }, "image/png");
    };
    img.onerror = () => notify?.("导出 PNG 失败", "error");
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
  };

  const exportJson = () => {
    setExportOpen(false);
    const payload = { generatedAt, nodes: scoped.nodes, edges: scoped.edges };
    downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }), `topology-${stamp()}.json`);
    notify?.("已导出 JSON");
  };

  useEffect(() => {
    if (!exportOpen) return;
    const close = () => setExportOpen(false);
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [exportOpen]);

  const edgeHint = emptyEdgeHint(scoped.nodes.length, scoped.edges.length);
  const detailUp = selected ? upstreamOf(index, selected.id) : [];
  const detailDown = selected ? downstreamOf(index, selected.id) : [];

  return (
    <div className="topology-page">
      <div className="page-header">
        <h1 className="page-header__title">
          服务拓扑
          {generatedAt && <span className="topo-mock-tag">实时数据</span>}
        </h1>
        <p className="page-header__subtitle">
          自动发现 K8s 服务依赖关系：Namespace → Workload → Service → 数据层；Trace 数据源（Jaeger/Tempo）接入后可呈现调用链级拓扑。
        </p>
      </div>

      <div className="topo-toolbar">
        <button className="btn btn--primary btn--sm" onClick={handleDiscover} disabled={scanning}>
          {scanning ? "发现中…" : "⟳ 自动发现"}
        </button>

        <div className="topo-search">
          <span className="topo-search__icon" aria-hidden="true">⌕</span>
          <input
            className="topo-search__input"
            type="search"
            placeholder="搜索服务 / 命名空间 / 标签"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHitCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitSearch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {query.trim() && (
            <span className="topo-search__count">
              {hits.length === 0 ? "无匹配" : `${Math.min(hitCursor + 1, hits.length)}/${hits.length}`}
              <button type="button" className="topo-search__step" title="上一个（Shift+Enter）" onClick={() => submitSearch(-1)}>
                ↑
              </button>
              <button type="button" className="topo-search__step" title="下一个（Enter）" onClick={() => submitSearch(1)}>
                ↓
              </button>
            </span>
          )}
        </div>

        <div className="topo-metrics">
          <span className="topo-metric" title="当前筛选下的节点数">
            <b>{stats.nodes}</b>节点
          </span>
          <span className="topo-metric" title="Service / Ingress 推导出的调用边">
            <b>{stats.edges}</b>调用边
          </span>
          <span className={`topo-metric${stats.err > 0 ? " topo-metric--danger" : ""}`} title="状态为异常的节点">
            <b>{stats.err}</b>异常
          </span>
          <span className="topo-metric" title="已部署节点中状态正常的占比（未部署不计入）">
            <b>{stats.healthRate}%</b>健康
          </span>
        </div>

        <div className="topo-toolbar__spacer" />

        <div className="topo-zoom" role="group" aria-label="画布缩放">
          <button className="topo-zoom__btn" onClick={() => zoomTo(nextZoomStep(view.k, -1))} title="缩小（-）" aria-label="缩小">
            −
          </button>
          <button
            className="topo-zoom__btn topo-zoom__btn--pct"
            onClick={() => zoomTo(1)}
            title="回到 100%（双击画布适应窗口）"
          >
            {zoomPercent(view.k)}%
          </button>
          <button className="topo-zoom__btn" onClick={() => zoomTo(nextZoomStep(view.k, 1))} title="放大（+）" aria-label="放大">
            +
          </button>
        </div>
        <button className="btn btn--sm" onClick={fit} title="适应画布（快捷键 0）">
          适应
        </button>

        <div className="topo-export">
          <button
            className="btn btn--sm"
            aria-haspopup="menu"
            aria-expanded={exportOpen}
            onClick={(e) => {
              e.stopPropagation();
              setExportOpen((v) => !v);
            }}
          >
            导出拓扑 ▾
          </button>
          {exportOpen && (
            <div className="topo-export__menu" role="menu" onPointerDown={(e) => e.stopPropagation()}>
              <button role="menuitem" onClick={exportSvg}>
                导出 SVG（矢量）
              </button>
              <button role="menuitem" onClick={exportPng}>
                导出 PNG（2× 位图）
              </button>
              <button role="menuitem" onClick={exportJson}>
                导出 JSON（节点 + 边）
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="topo-toolbar__ns">
        {namespaces.map((ns) => (
          <button
            key={ns}
            className={`chip${nsFilter === ns ? " chip--active" : ""}`}
            onClick={() => setNsFilter(ns)}
          >
            {ns === "all" ? "全部命名空间" : ns}
          </button>
        ))}
        <div className="topo-toolbar__spacer" />
        <div className="topo-status-filter" role="group" aria-label="按状态筛选">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.key}
              className={`topo-status-filter__btn${statusFilter === f.key ? " is-active" : ""}`}
              aria-pressed={statusFilter === f.key}
              onClick={() => setStatusFilter(f.key)}
            >
              {f.label}
              {f.key !== "all" && (
                <em>
                  {f.key === "err"
                    ? stats.err
                    : f.key === "warn"
                      ? stats.warn
                      : f.key === "idle"
                        ? stats.idle
                        : stats.problem}
                </em>
              )}
            </button>
          ))}
        </div>
      </div>

      {edgeHint && <div className="topo-note">ⓘ {edgeHint}</div>}

      <div className="topo-workbench">
        <div className="topo-canvas-card">
          <div
            ref={viewportRef}
            className={`topo-viewport${dragging ? " is-dragging" : ""}`}
            tabIndex={0}
            role="application"
            aria-label="服务拓扑画布：滚轮缩放，拖拽平移，方向键平移"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={onKeyDown}
            onDoubleClick={fit}
            onMouseLeave={() => setHovered(null)}
          >
            {scanning && (
              <div className="topo-scanline">
                <div className="topo-scanline__bar" />
                <div className="topo-scanline__text">正在聚合 k8s API：Namespace / Deployment / Pod / Service / Endpoint…</div>
              </div>
            )}

            {discovered ? (
              <div
                className="topo-stage"
                style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`, width, height }}
              >
                <svg
                  ref={svgRef}
                  viewBox={`0 0 ${width} ${height}`}
                  width={width}
                  height={height}
                  className="topo-svg"
                  role="img"
                  aria-label={`服务拓扑图，${scoped.nodes.length} 个节点，${scoped.edges.length} 条调用边`}
                >
                  <defs>
                    <marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
                      <path d="M0,0 L7,3 L0,6" fill="none" stroke="#8a93a6" strokeWidth="1.4" />
                    </marker>
                    <marker id="arrow-err" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
                      <path d="M0,0 L7,3 L0,6" fill="none" stroke="#dc2626" strokeWidth="1.4" />
                    </marker>
                    <marker id="arrow-hl" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
                      <path d="M0,0 L7,3 L0,6" fill="none" stroke="#2563eb" strokeWidth="1.6" />
                    </marker>
                  </defs>

                  {/* 边 */}
                  {scoped.edges.map((e) => {
                    const a = pos[e.from];
                    const b = pos[e.to];
                    if (!a || !b) return null;
                    const from = nodeById.get(e.from);
                    const to = nodeById.get(e.to);
                    const x1 = a.x + NODE_W / 2;
                    const y1 = a.y + NODE_H / 2;
                    const x2 = b.x + NODE_W / 2;
                    const y2 = b.y + NODE_H / 2;
                    const mx = (x1 + x2) / 2;
                    const err = e.status === "err";
                    const hot = Boolean(activeId && (e.from === activeId || e.to === activeId));
                    return (
                      <g
                        key={`${e.from}->${e.to}`}
                        className="topo-edge"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (to) setSelected(to);
                        }}
                      >
                        <title>{`${from?.label ?? e.from} → ${to?.label ?? e.to}${e.label ? `（${e.label}）` : ""}`}</title>
                        <path
                          d={`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
                          fill="none"
                          stroke={hot ? "#2563eb" : err ? "#dc2626" : "#b6bdcb"}
                          strokeWidth={hot ? 2.4 : err ? 2 : 1.4}
                          strokeDasharray={err ? "6 4" : undefined}
                          markerEnd={hot ? "url(#arrow-hl)" : err ? "url(#arrow-err)" : "url(#arrow)"}
                          className={err ? "topo-edge__path topo-edge__path--err" : "topo-edge__path"}
                        />
                        {e.label && (
                          <text x={mx} y={(y1 + y2) / 2 - 6} textAnchor="middle" fontSize="10" fill={err ? "#dc2626" : "#8a93a6"}>
                            {e.label}
                          </text>
                        )}
                      </g>
                    );
                  })}

                  {/* 节点 */}
                  {scoped.nodes.map((n) => {
                    const p = pos[n.id];
                    if (!p) return null;
                    const meta = KIND_META[n.kind];
                    const isSel = selected?.id === n.id;
                    const isHit = hitIds.has(n.id);
                    const dim = Boolean((related && !related.has(n.id)) || (query.trim() && !isHit));
                    const lines = wrapLabel(n.label, NODE_W - 26, 12, 2);
                    const subY = NODE_H - 10;
                    const titleY = lines.length > 1 ? 20 : 30;
                    return (
                      <g
                        key={n.id}
                        className={`topo-node${dim ? " topo-node--dim" : ""}${isHit ? " topo-node--hit" : ""}`}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setSelected(n);
                        }}
                        onDoubleClick={(ev) => {
                          ev.stopPropagation();
                          focusNode(n.id);
                        }}
                        onMouseEnter={() => setHovered(n.id)}
                        onMouseLeave={() => setHovered(null)}
                      >
                        <title>
                          {`${n.label}\n${n.ns} · ${meta.label} · ${STATUS_LABEL[n.status]}${n.alert ? `\n⚠ ${n.alert}` : ""}`}
                        </title>
                        <rect
                          x={p.x}
                          y={p.y}
                          width={NODE_W}
                          height={NODE_H}
                          rx="9"
                          fill="#fff"
                          stroke={isSel ? "#2563eb" : isHit ? "#7c3aed" : NODE_STROKE[n.status]}
                          strokeWidth={isSel || isHit ? 2.2 : n.status === "err" ? 1.8 : 1.2}
                          strokeDasharray={n.status === "idle" ? "4 3" : undefined}
                        />
                        <rect x={p.x} y={p.y} width="5" height={NODE_H} rx="2.5" fill={meta.color} />
                        <circle cx={p.x + NODE_W - 14} cy={p.y + 14} r="4.5" fill={STATUS_COLOR[n.status]} />
                        {n.alert && (
                          <text x={p.x + NODE_W - 26} y={p.y + 18} fontSize="11" fill="#dc2626" textAnchor="middle">
                            !
                          </text>
                        )}
                        {lines.map((line, i) => (
                          <text key={i} x={p.x + 14} y={p.y + titleY + i * 13} fontSize="12" fontWeight="700" fill="#1a2233">
                            {line}
                          </text>
                        ))}
                        <text x={p.x + 14} y={p.y + subY} fontSize="9.5" fill="#8a93a6">
                          {n.ns} · {n.replicas ?? meta.label}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            ) : (
              !scanning && <div className="topo-empty">点击「自动发现」开始扫描集群拓扑</div>
            )}

            {discovered && scoped.nodes.length === 0 && (
              <div className="topo-empty">当前筛选下没有节点，试试切回「全部」或清空搜索</div>
            )}

            <div className="topo-hints">
              <span className="topo-hints__text">
                {wheelMode === "zoom" ? "滚轮缩放（锚定光标）" : "滚轮上下平移"} · 拖拽平移 · 双击适应 · Shift+滚轮横向
              </span>
              <span className="topo-hints__modes" role="group" aria-label="滚轮模式">
                <button
                  className={`topo-hints__mode${wheelMode === "zoom" ? " is-active" : ""}`}
                  aria-pressed={wheelMode === "zoom"}
                  onClick={() => changeWheelMode("zoom")}
                >
                  滚轮缩放
                </button>
                <button
                  className={`topo-hints__mode${wheelMode === "pan" ? " is-active" : ""}`}
                  aria-pressed={wheelMode === "pan"}
                  onClick={() => changeWheelMode("pan")}
                >
                  滚轮平移
                </button>
              </span>
            </div>
          </div>

          <div className="topo-canvas-foot">
            <div className="topo-legend" aria-label="按类型过滤">
              {Object.entries(KIND_META).map(([k, m]) => {
                const kind = k as TopoNodeKind;
                const off = Boolean(kindFilter && !kindFilter.has(kind));
                return (
                  <button
                    key={k}
                    className={`topo-legend__item${off ? " is-off" : ""}`}
                    aria-pressed={!off}
                    title={off ? `恢复显示「${m.label}」` : `隐藏「${m.label}」`}
                    onClick={() => toggleKind(kind)}
                  >
                    <i style={{ background: m.color }} />
                    {m.label}
                  </button>
                );
              })}
            </div>
            <div className="topo-legend topo-legend--status">
              <span className="topo-legend__item"><i style={{ background: "#16a34a" }} />正常</span>
              <span className="topo-legend__item"><i style={{ background: "#d97706" }} />告警</span>
              <span className="topo-legend__item"><i style={{ background: "#dc2626" }} />异常链路</span>
              <span className="topo-legend__item"><i style={{ background: "#94a3b8" }} />未部署</span>
            </div>
          </div>
        </div>

        <aside className="topo-detail">
          {selected ? (
            <>
              <div className="topo-detail__head">
                <div className="topo-detail__title" title={selected.label}>{selected.label}</div>
                <span className="topo-detail__kind" style={{ color: KIND_META[selected.kind].color }}>
                  {KIND_META[selected.kind].label}
                </span>
              </div>
              <div className={`topo-detail__status topo-detail__status--${selected.status}`}>
                {STATUS_LABEL[selected.status]}
              </div>
              {selected.alert && <div className="topo-detail__alert">⚠ {selected.alert}</div>}

              <div className="topo-detail__rows">
                <div className="topo-detail__row"><b>命名空间</b><span>{selected.ns}</span></div>
                {selected.replicas && <div className="topo-detail__row"><b>副本</b><span>{selected.replicas}</span></div>}
                {selected.labels &&
                  Object.entries(selected.labels).slice(0, 5).map(([k, v]) => (
                    <div key={k} className="topo-detail__row" title={`${k}=${v}`}>
                      <b>{k}</b><span className="topo-detail__mono">{v}</span>
                    </div>
                  ))}
              </div>

              <div className="topo-detail__rel">
                <div className="topo-detail__rel-title">
                  上游 <em>{detailUp.length}</em>
                  <span className="topo-detail__rel-hint">谁依赖它</span>
                </div>
                {detailUp.length === 0 ? (
                  <div className="topo-detail__rel-empty">无</div>
                ) : (
                  detailUp.map((id) => (
                    <button key={id} className="topo-detail__rel-item" onClick={() => focusNode(id)} title={id}>
                      {nodeById.get(id)?.label ?? id}
                    </button>
                  ))
                )}
              </div>

              <div className="topo-detail__rel">
                <div className="topo-detail__rel-title">
                  下游 <em>{detailDown.length}</em>
                  <span className="topo-detail__rel-hint">它依赖谁</span>
                </div>
                {detailDown.length === 0 ? (
                  <div className="topo-detail__rel-empty">无</div>
                ) : (
                  detailDown.map((id) => (
                    <button key={id} className="topo-detail__rel-item" onClick={() => focusNode(id)} title={id}>
                      {nodeById.get(id)?.label ?? id}
                    </button>
                  ))
                )}
              </div>

              <label className="topo-detail__toggle">
                <input
                  type="checkbox"
                  checked={isolate}
                  onChange={(e) => setIsolate(e.target.checked)}
                  disabled={detailUp.length + detailDown.length === 0}
                />
                只看这条链路
              </label>

              <div className="topo-detail__actions">
                <button
                  className="btn btn--sm btn--primary"
                  onClick={() => {
                    if (onDiagnose) onDiagnose(selected.ns, selected.label, KIND_META[selected.kind].label);
                    else notify?.(`已创建诊断会话：${selected.label}`);
                  }}
                >
                  一键诊断
                </button>
                <button className="btn btn--sm" onClick={() => notify?.(`可在「数据源」工作台检索 ${selected.ns}/${selected.label} 的日志`)}>
                  查看日志
                </button>
                <button
                  className="btn btn--sm"
                  title="复制节点名称"
                  onClick={async () => {
                    const ok = await copyText(`${selected.ns}/${selected.label}`);
                    notify?.(ok ? "已复制节点名称" : "复制失败，请手动选择", ok ? "success" : "error");
                  }}
                >
                  复制
                </button>
              </div>
            </>
          ) : (
            <div className="topo-detail__empty">
              点击拓扑节点查看详情、上下游依赖与快捷操作
              <div className="topo-detail__empty-tip">
                {stats.nodes > 0 ? `${stats.nodes} 个节点 · ${stats.problem} 个待处理` : "暂无数据"}
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
