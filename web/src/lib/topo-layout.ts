// 拓扑图布局计算（纯函数，便于单测）。
//
// 真实集群里 `service` 层动辄 30+ 个节点，若沿单一竖列堆叠，SVG 会被拉成
// 一根两千多像素的长条：既不像拓扑，也没法一屏看完。这里给每列设上限，
// 超出的层横向拆成多个子列，让画布长宽比贴近视口。

import type { TopoEdge, TopoNode, TopoNodeKind } from "./api.js";

export const CANVAS_W = 920;
export const CANVAS_H = 430;
export const NODE_W = 164;
export const NODE_H = 56;

const ROW_GAP = 26;
const SUB_GAP = 24;
const LAYER_GAP = 56;
const MARGIN_X = 60;
const MARGIN_Y = 70;

/** 单列最多堆叠的节点数，超出即横向拆列。 */
export const MAX_ROWS_PER_COLUMN = 10;

export const KIND_LAYERS: TopoNodeKind[] = ["ingress", "service", "openstack", "middleware", "data"];

export type TopoLayout = {
  pos: Record<string, { x: number; y: number }>;
  width: number;
  height: number;
};

/**
 * 层内排序：按邻居的"重心"重排，减少连线交叉。
 *
 * 没有这一步时，节点顺序就是 k8s API 返回顺序（= 创建时间），同一层里
 * ems、openstack 的服务混着放，跨层连线会大面积交叉，看起来像一团毛线。
 * 用两三趟重心排序就能明显改善，成本是 O(迭代数 × 边数)。
 */
export function orderByBarycenter(layers: TopoNode[][], edges: TopoEdge[], iterations = 3): void {
  if (layers.length < 2 || edges.length === 0) return;

  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
  };
  for (const e of edges) {
    link(e.from, e.to);
    link(e.to, e.from);
  }

  // 用"层号 × 1000 + 层内序号"作为全局纵向序，跨层比较才有意义
  const rank = new Map<string, number>();
  const reindex = () => layers.forEach((g, li) => g.forEach((n, i) => rank.set(n.id, li * 1000 + i)));
  reindex();

  for (let iter = 0; iter < iterations; iter += 1) {
    for (const group of layers) {
      const score = new Map<string, number>();
      group.forEach((n, i) => {
        const rs = (adj.get(n.id) ?? []).map((id) => rank.get(id)).filter((v): v is number => v !== undefined);
        score.set(n.id, rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : (rank.get(n.id) ?? i * 1000));
      });
      group.sort((a, b) => (score.get(a.id)! - score.get(b.id)!) || a.label.localeCompare(b.label));
      reindex();
    }
  }
}

export function layout(nodes: TopoNode[], edges: TopoEdge[] = []): TopoLayout {
  const groups: Partial<Record<TopoNodeKind, TopoNode[]>> = {};
  for (const n of nodes) {
    (groups[n.kind] ??= []).push(n);
  }
  const layers = KIND_LAYERS.map((k) => groups[k] ?? []).filter((g) => g.length > 0);
  const pos: Record<string, { x: number; y: number }> = {};
  if (layers.length === 0) {
    return { pos, width: CANVAS_W, height: CANVAS_H };
  }

  // 稳定初值：先按命名空间+名字排，保证同一命名空间的节点聚在一起
  for (const group of layers) {
    group.sort((a, b) => a.ns.localeCompare(b.ns) || a.label.localeCompare(b.label));
  }
  orderByBarycenter(layers, edges);

  const subW = NODE_W + SUB_GAP;
  const columnX: number[][] = [];
  const rowsPerCol: number[] = [];
  let cursorX = MARGIN_X;

  for (const group of layers) {
    const cols = Math.max(1, Math.ceil(group.length / MAX_ROWS_PER_COLUMN));
    rowsPerCol.push(Math.max(1, Math.ceil(group.length / cols)));
    columnX.push(Array.from({ length: cols }, (_, c) => cursorX + c * subW));
    cursorX += cols * subW + LAYER_GAP;
  }

  const maxRows = Math.max(...rowsPerCol, 1);
  const height = Math.max(CANVAS_H, maxRows * (NODE_H + ROW_GAP) + MARGIN_Y);
  const width = Math.max(CANVAS_W, cursorX - LAYER_GAP + MARGIN_X);

  layers.forEach((group, li) => {
    const xs = columnX[li];
    const rows = rowsPerCol[li];
    const totalH = rows * (NODE_H + ROW_GAP);
    const startY = Math.max(30, (height - totalH) / 2 + 10);
    group.forEach((n, ni) => {
      const col = Math.floor(ni / rows);
      const row = ni % rows;
      pos[n.id] = { x: xs[col], y: startY + row * (NODE_H + ROW_GAP) };
    });
  });

  return { pos, width, height };
}
