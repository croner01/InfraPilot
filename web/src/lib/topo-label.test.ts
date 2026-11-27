import { describe, expect, it } from "vitest";

import { textWidth, wrapLabel } from "./topo-label.js";

// 卡片宽 164，左右各留 13px 内边距 → 约 138px 可用
const W = 138;

describe("topo label wrapping", () => {
  it("短名字保持单行，不做任何截断", () => {
    expect(wrapLabel("api", W, 12)).toEqual(["api"]);
    expect(wrapLabel("nova-api", W, 12)).toEqual(["nova-api"]);
  });

  it("全角字符按 1 个字号计宽，半角按 0.56", () => {
    expect(textWidth("中文", 12)).toBe(24);
    expect(textWidth("abcd", 12)).toBeCloseTo(26.88, 2);
  });

  it("超长 K8s 名字折两行，末尾带省略号，总宽不溢出", () => {
    const lines = wrapLabel("openstack-neutron-l3-agent-7d9f8c6b5-x2k4p", W, 12);
    expect(lines.length).toBe(2);
    expect(lines[1].endsWith("…")).toBe(true);
    for (const line of lines) expect(textWidth(line, 12)).toBeLessThanOrEqual(W);
  });

  it("优先在 - . _ / 之后断开，避免 token 被劈开", () => {
    const lines = wrapLabel("prometheus-node-exporter-kubelet", W, 12);
    expect(lines[0].endsWith("-")).toBe(true);
    expect(textWidth(lines[0], 12)).toBeLessThanOrEqual(W);
  });

  it("空字符串不会产出空行数组", () => {
    expect(wrapLabel("   ", W, 12)).toEqual([""]);
  });

  it("中文长名同样折行", () => {
    const lines = wrapLabel("订单服务-生产环境-华东一区-主集群", W, 12);
    expect(lines.length).toBe(2);
    expect(textWidth(lines[0], 12)).toBeLessThanOrEqual(W);
  });
});
