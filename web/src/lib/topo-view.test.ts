import { describe, expect, it } from "vitest";

import {
  IDENTITY,
  MAX_ZOOM,
  MIN_ZOOM,
  centerOn,
  clampZoom,
  fitTransform,
  nextZoomStep,
  panBy,
  wheelZoomFactor,
  zoomAtCenter,
  zoomAtPoint,
  zoomPercent,
} from "./topo-view.js";

/** 屏幕坐标 → 世界坐标 */
const toWorld = (t: { k: number; x: number; y: number }, px: number, py: number) => ({
  x: (px - t.x) / t.k,
  y: (py - t.y) / t.k,
});

describe("topo view transform", () => {
  it("缩放限制在区间内，非法值回落 1", () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(99)).toBe(MAX_ZOOM);
    expect(clampZoom(1.4)).toBe(1.4);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it("以光标为锚点缩放时，光标下的世界坐标不动", () => {
    const before = { k: 1, x: 20, y: 10 };
    const px = 300;
    const py = 180;
    const anchor = toWorld(before, px, py);

    const after = zoomAtPoint(before, 2, px, py);
    const anchorAfter = toWorld(after, px, py);

    expect(after.k).toBe(2);
    expect(anchorAfter.x).toBeCloseTo(anchor.x, 6);
    expect(anchorAfter.y).toBeCloseTo(anchor.y, 6);
  });

  it("缩放不会突破上下限，到达边界后原样返回", () => {
    const atMax = { k: MAX_ZOOM, x: 0, y: 0 };
    expect(zoomAtPoint(atMax, MAX_ZOOM * 2, 100, 100)).toBe(atMax);
    expect(zoomAtPoint(IDENTITY, MIN_ZOOM / 4, 100, 100).k).toBe(MIN_ZOOM);
  });

  it("以视口中心缩放等价于中心点不漂移", () => {
    const t = { k: 1, x: 0, y: 0 };
    const zoomed = zoomAtCenter(t, 1.5, 800, 600);
    expect(toWorld(zoomed, 400, 300)).toEqual(toWorld(t, 400, 300));
  });

  it("适应画布：居中且不把小图放大超过原始尺寸", () => {
    const t = fitTransform(800, 600, 400, 300);
    expect(t.k).toBe(1); // maxScale 默认 1，小图不放大
    expect(t.x).toBe((800 - 400 * t.k) / 2);
    expect(t.y).toBe((600 - 300 * t.k) / 2);
  });

  it("画布比视口大时按比例缩小以完整容纳", () => {
    const t = fitTransform(800, 600, 1600, 1200, 20);
    expect(t.k).toBeCloseTo(Math.min((800 - 40) / 1600, (600 - 40) / 1200), 6);
    expect(t.k).toBeLessThan(1);
  });

  it("尺寸缺失时返回单位变换，不产生 NaN", () => {
    expect(fitTransform(0, 0, 800, 600)).toEqual({ k: 1, x: 0, y: 0 });
    expect(fitTransform(800, 600, 0, 0)).toEqual({ k: 1, x: 0, y: 0 });
  });

  it("滚轮：向下缩小、向上放大，且单次幅度有上限", () => {
    expect(wheelZoomFactor(120)).toBeLessThan(1);
    expect(wheelZoomFactor(-120)).toBeGreaterThan(1);
    expect(wheelZoomFactor(99999)).toBeGreaterThanOrEqual(0.72);
    expect(wheelZoomFactor(-99999)).toBeLessThanOrEqual(1.35);
  });

  it("+/− 按钮在档位间跳，不越过边界", () => {
    expect(nextZoomStep(1, 1)).toBe(1.25);
    expect(nextZoomStep(1, -1)).toBe(0.8);
    expect(nextZoomStep(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(nextZoomStep(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it("定位节点：世界坐标点落到视口中心且缩放保持不变", () => {
    const t = { k: 1.5, x: 0, y: 0 };
    const moved = centerOn(t, 400, 300, 900, 700);
    expect(moved.k).toBe(1.5);
    expect(400 * moved.k + moved.x).toBe(900 / 2);
    expect(300 * moved.k + moved.y).toBe(700 / 2);
  });

  it("平移只改位移，不改缩放；百分比取整", () => {
    const panned = panBy({ k: 1.25, x: 10, y: -4 }, 30, 12);
    expect(panned).toEqual({ k: 1.25, x: 40, y: 8 });
    expect(zoomPercent(0.999)).toBe(100);
    expect(zoomPercent(1.234)).toBe(123);
  });
});
