import { describe, expect, it, vi } from "vitest";
import { accountUsage, accountUsageSnapshot } from "./account-usage";
import { quotaPercent } from "../src/lib/account-usage";

describe("account usage", () => {
  it("distinguishes unavailable values from zero and keeps CPU separate", () => {
    const {metrics} = accountUsageSnapshot({
      workers:[{requests:50000,cpu:3200}],
      queues:[{ops:500}],
      d1:[{reads:0,writes:5}],
    }, Date.now());
    const metric = (id:string) => metrics.find(m=>m.id===id)!;
    expect(quotaPercent(metric("workers-requests"))).toBe(50);
    expect(metric("workers-cpu")).toMatchObject({limit:null,value:3.2});
    expect(quotaPercent(metric("queue-ops"))).toBe(5);
    expect(metric("d1-storage").value).toBeNull();
    expect(metric("d1-read").value).toBe(0);
  });
  it("does not fetch without a binding", async () => {
    const spy = vi.spyOn(globalThis,"fetch");
    expect((await accountUsage({})).status).toBe("unconfigured");
    expect(spy).not.toHaveBeenCalled();
  });
});

it("groups only aggregate data, caches refreshes for 30 minutes and isolates missing datasets", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-13T10:00:00Z"));
    const query = vi.fn(async ({query}: {query:string}) => {
      if (query.includes("queuesMessages")) throw Error("Unavailable");
      if (query.includes("workersInvocations")) return {data:[{requests:42,cpu:1800}]};
      if (query.includes("d1Storage")) return {data:[{bytes:100},{bytes:200}]};
      return {data:[{reads:12,writes:2}]};
    });
    const env = { ANALYTICS_SQL: { query } } as unknown as Parameters<typeof accountUsage>[0];
    let stored: Response | undefined;
    const cache = { match: vi.fn(async () => stored?.clone()), put: vi.fn(async (_key, response) => { stored = response; }) };
    const first = await accountUsage(env,false,cache);
    expect(first.status).toBe("partial");
    expect(first.metrics.map(m=>m.value)).toEqual([42,1.8,null,12,2,300]);
    expect(await accountUsage(env,true,cache)).toEqual(first);
    expect(query).toHaveBeenCalledTimes(4);

    vi.advanceTimersByTime(29 * 60_000);
    expect(await accountUsage(env,false,cache)).toEqual(first);
    expect(query).toHaveBeenCalledTimes(4);

    vi.advanceTimersByTime(60_001);
    const refreshed = await accountUsage(env,false,cache);
    expect(refreshed.fetchedAt).toBeGreaterThan(first.fetchedAt!);
    expect(query).toHaveBeenCalledTimes(8);
  } finally {
    vi.useRealTimers();
  }
});
