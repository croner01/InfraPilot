// 拓扑画布的视图变换（纯函数，便于单测）。
//
// 约定：世界坐标（SVG 内的 x/y）→ 屏幕坐标 = world * k + translate。
// 所有交互（滚轮缩放、拖拽平移、适应画布、定位节点）都只改这三个数，
// 不再像以前那样靠 `width: 150%` + 原生滚动条，避免"缩放后画面跳走"。

export type Transform = { k: number; x: number; y: number };

export const MIN_ZOOM = 0.35;
export const MAX_ZOOM = 3;

export const IDENTITY: Transform = { k: 1, x: 0, y: 0 };

export function clampZoom(k: number): number {
  if (!Number.isFinite(k)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));
}

/** 以 (px, py)（视口内坐标）为锚点缩放：该点下方的图元保持不动。 */
export function zoomAtPoint(t: Transform, nextK: number, px: number, py: number): Transform {
  const k = clampZoom(nextK);
  if (k === t.k) return t;
  const ratio = k / t.k;
  return { k, x: px - (px - t.x) * ratio, y: py - (py - t.y) * ratio };
}

/** 以视口中心为锚点缩放，供 +/− 按钮和键盘使用。 */
export function zoomAtCenter(t: Transform, nextK: number, vw: number, vh: number): Transform {
  return zoomAtPoint(t, nextK, vw / 2, vh / 2);
}

export function panBy(t: Transform, dx: number, dy: number): Transform {
  return { ...t, x: t.x + dx, y: t.y + dy };
}

/**
 * 让整张图落在视口内并居中。
 * `maxScale` 用来避免小图被放大到失真（默认 1，即绝不放大超过原始尺寸）。
 */
export function fitTransform(
  vw: number,
  vh: number,
  ww: number,
  wh: number,
  padding = 24,
  maxScale = 1,
): Transform {
  if (vw <= 0 || vh <= 0 || ww <= 0 || wh <= 0) return { ...IDENTITY };
  const usableW = Math.max(1, vw - padding * 2);
  const usableH = Math.max(1, vh - padding * 2);
  const k = clampZoom(Math.min(usableW / ww, usableH / wh, maxScale));
  return { k, x: (vw - ww * k) / 2, y: (vh - wh * k) / 2 };
}

/** 把某个世界坐标点移到视口中心（不改变缩放）。 */
export function centerOn(t: Transform, wx: number, wy: number, vw: number, vh: number): Transform {
  return { ...t, x: vw / 2 - wx * t.k, y: vh / 2 - wy * t.k };
}

/** 滚轮 deltaY → 缩放系数（向下滚 = 缩小，符合直觉；指数映射让快滚不吃亏）。 */
export function wheelZoomFactor(deltaY: number): number {
  const factor = Math.exp(-deltaY * 0.0016);
  return Math.min(1.35, Math.max(0.72, factor));
}

/** 缩放到整数百分比展示，避免出现 99.6%。 */
export function zoomPercent(k: number): number {
  return Math.round(k * 100);
}

/** +/− 按钮的档位：在常用档位间跳，保持 1× / 1.5× / 2× 等是整档。 */
export const ZOOM_STEPS = [0.35, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 2.5, 3] as const;

export function nextZoomStep(k: number, dir: 1 | -1): number {
  if (dir > 0) return ZOOM_STEPS.find((s) => s > k + 0.001) ?? MAX_ZOOM;
  return [...ZOOM_STEPS].reverse().find((s) => s < k - 0.001) ?? MIN_ZOOM;
}
