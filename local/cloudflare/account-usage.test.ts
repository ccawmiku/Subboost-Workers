import { describe, expect, it, vi } from "vitest";
import { accountUsage, accountUsageSnapshot } from "./account-usage";
import { quotaPercent } from "../src/lib/account-usage";

describe("account usage", () => {
  it("distinguishes unavailable values from zero and keeps CPU separate", () => {
    const {metrics} = accountUsageSnapshot({
      workers:[{sum:{requests:50000,cpuTimeUs:3200}}],
      queues:[{sum:{billableOperations:500}}],
      d1:[{sum:{rowsRead:0,rowsWritten:5}}],
    }, Date.now());
    const metric = (id:string) => metrics.find(m=>m.id===id)!;
    expect(quotaPercent(metric("workers-requests"))).toBe(50);
    expect(metric("workers-cpu")).toMatchObject({limit:null,value:3.2});
    expect(quotaPercent(metric("queue-ops"))).toBe(5);
    expect(metric("d1-storage").value).toBeNull();
    expect(metric("d1-read").value).toBe(0);
  });
  it("does not fetch without server credentials", async () => {
    const spy = vi.spyOn(globalThis,"fetch");
    expect((await accountUsage({})).status).toBe("unconfigured");
    expect(spy).not.toHaveBeenCalled();
  });
});
