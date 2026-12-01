import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mocks = vi.hoisted(() => ({
  fetchMetricSystems: vi.fn(),
  promRangeQuery: vi.fn(),
  testMetricSystem: vi.fn(),
}));

vi.mock("../lib/api.js", () => ({
  fetchMetricSystems: mocks.fetchMetricSystems,
  fetchLogSystems: async () => ({ systems: [] }),
  fetchDatabaseSystems: async () => ({ systems: [] }),
  listKnowledgeCases: async () => ({ cases: [] }),
  testMetricSystem: mocks.testMetricSystem,
  promRangeQuery: mocks.promRangeQuery,
  promInstantQuery: async () => ({ ok: true, result: { samples: [] } }),
  elkSearch: async () => ({ rows: [] }),
}));

// uPlot 在 jsdom 下没有布局，这里只关心查询是否带对了后端 id
vi.mock("../lib/charts.js", () => ({ createMetricChart: vi.fn() }));

import { DataSourcesPage } from "./DataSourcesPage.js";

const promA = { id: "prom-a", type: "prometheus" as const, name: "Prometheus A", enabled: true, url: "http://a:9090" };
const promB = { id: "prom-b", type: "prometheus" as const, name: "Prometheus B", enabled: true, url: "http://b:9090" };

function renderPage() {
  const notify = vi.fn();
  render(<DataSourcesPage notify={notify} onOpenSettings={() => {}} />);
  return notify;
}

describe("数据源工作台 · 指标查询", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.testMetricSystem.mockResolvedValue({ ok: true, reachable: true, version: "v1.102" });
    mocks.promRangeQuery.mockResolvedValue({ ok: true, series: [] });
  });

  it("数据源异步加载完成后自动选中，查询带上真实后端 id", async () => {
    // 首帧 systems 为空数组，这正是线上 target 恒为 undefined 的触发条件
    mocks.fetchMetricSystems.mockResolvedValue({ systems: [promA] });
    const notify = renderPage();

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("prom-a"));

    await userEvent.setup().click(screen.getByRole("button", { name: "查询" }));

    await waitFor(() => expect(mocks.promRangeQuery).toHaveBeenCalled());
    expect(mocks.promRangeQuery.mock.calls[0][0]).toBe("prom-a");
    expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("添加"));
  });

  it("沿用上次选择的后端", async () => {
    localStorage.setItem("infrapilot.promql.target", "prom-b");
    mocks.fetchMetricSystems.mockResolvedValue({ systems: [promA, promB] });
    renderPage();

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("prom-b"));
  });

  it("上次选择的后端已被删除时回退到首个启用项", async () => {
    localStorage.setItem("infrapilot.promql.target", "prom-gone");
    mocks.fetchMetricSystems.mockResolvedValue({ systems: [promB] });
    renderPage();

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("prom-b"));
  });

  it("切换后端后查询使用新选中的 id 并记住它", async () => {
    mocks.fetchMetricSystems.mockResolvedValue({ systems: [promA, promB] });
    renderPage();

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("prom-a"));

    await userEvent.setup().selectOptions(select, "prom-b");
    await userEvent.setup().click(screen.getByRole("button", { name: "查询" }));

    await waitFor(() => expect(mocks.promRangeQuery).toHaveBeenCalled());
    expect(mocks.promRangeQuery.mock.calls[0][0]).toBe("prom-b");
    expect(localStorage.getItem("infrapilot.promql.target")).toBe("prom-b");
  });

  it("完全没有数据源时给出「去设置添加」入口", async () => {
    mocks.fetchMetricSystems.mockResolvedValue({ systems: [] });
    renderPage();

    expect(await screen.findByRole("button", { name: "去设置添加指标数据源" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });
});
