import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { changeInformation, formatReportStatus, formatReportTime, loadInformation, reportExample, reportUrl } from "./api";

describe("information nodes management client", () => {
  it("uses the configured report origin and escapes the source ID as a path segment", () => {
    expect(reportUrl("https://reports.example.test", "source/one")).toBe(
      "https://reports.example.test/api/information/v1/report/source%2Fone",
    );
  });

  it("loads administrator metadata without caching and rejects unexpected bodies", async () => {
    const state = { sources: [], subscriptions: [], origin: "https://sub.example.test", reportOrigin: "https://report.example.test" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(state))
      .mockResolvedValueOnce(new Response("<html>Login</html>"))
      .mockResolvedValueOnce(Response.json({ error: "Access required" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    try {
      const controller = new AbortController();
      await expect(loadInformation(controller.signal)).resolves.toEqual(state);
      expect(fetch).toHaveBeenCalledWith("/api/information/admin", {
        method: "GET", cache: "no-store", signal: controller.signal,
      });
      await expect(loadInformation()).rejects.toThrow("无法加载信息节点");
      await expect(loadInformation()).rejects.toThrow("Access required");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends a JSON patch through the authenticated administration path", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal("fetch", fetch);
    try {
      await changeInformation("/sources/source/nodes/node", "PATCH", { position: 15 });
      expect(fetch).toHaveBeenCalledWith("/api/information/admin/sources/source/nodes/node", expect.objectContaining({
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ position: 15 }),
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("localizes report times and status codes", () => {
    expect(formatReportTime(null)).toBe("尚无记录");
    expect(formatReportTime(0)).toBe(new Date(0).toLocaleString("zh-CN"));
    expect([
      null, "ok", "invalid_request", "stale_report", "rate_limited", "node_limit", "identity_conflict", "unavailable", "unknown",
    ].map(formatReportStatus)).toEqual([
      "尚无上报", "上报成功", "请求校验失败", "样本时间早于已保存数据", "上报过于频繁", "节点数已达上限",
      "迁移节点身份冲突", "服务暂不可用", "上报失败",
    ]);
  });

  it("generates copyable examples using a machine token and the full node name", async () => {
    const endpoint = "https://report.example.test/api/information/v1/report/source";
    const shell = reportExample(endpoint, "Bash / curl");
    const python = reportExample(endpoint, "Python");
    expect(shell).toContain(`-X POST '${endpoint}'`);
    expect(shell).toContain('Authorization: Bearer $SUBBOOST_REPORT_TOKEN');
    expect(python).toContain("build_opener(NoRedirect)");
    expect(python).toContain('os.environ["SUBBOOST_REPORT_TOKEN"]');

    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ updated: 1 }));
    const script = reportExample(endpoint, "JavaScript");
    await runInNewContext(`(async () => { ${script} })()`, {
      process: { env: { SUBBOOST_REPORT_TOKEN: "fixture-token" } },
      Date: { now: () => 1_700_000_000_000 },
      AbortSignal,
      fetch,
      console: { log: vi.fn() },
    });
    expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer fixture-token", "Content-Type": "application/json" },
      body: JSON.stringify({ nodes: [{ id: "example", name: "VPS · 剩余 635.4 GB", observedAt: 1_700_000_000_000 }] }),
    }));
  });
});
