// Adapted from ccawmiku/workers-chat (account-usage.ts, 2623af06).
import type { AccountUsage, QuotaMetric } from "../src/lib/account-usage";

const TTL = 1800000, RETRY = 60000;
const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
function total(account: Record<string, unknown>, node: string, field: string) {
  const rows = account[node];
  if (!Array.isArray(rows)) return null;
  let sum = 0;
  for (const row of rows) {
    const value = number(object(row)[field]);
    if (value === null) return null;
    sum += value;
  }
  return sum;
}
function storage(account: Record<string, unknown>, node: string, field: string) {
  const rows = account[node];
  // Storage emits periodic samples; an empty response does not prove zero storage.
  return !Array.isArray(rows) || !rows.length || rows.length >= 1000 ? null : total(account, node, field);
}
export function accountUsageSnapshot(account: Record<string, unknown>, now: number, status: AccountUsage["status"] = "ok"): AccountUsage {
  const start = new Date(now); start.setUTCHours(0, 0, 0, 0);
  const metrics: QuotaMetric[] = [];
  const add = (id: string, product: QuotaMetric["product"], name: string, value: number | null, limit: number | null, unit: QuotaMetric["unit"] = "count", period: QuotaMetric["period"] = "day", note?: string) =>
    metrics.push({id, product, name, value, limit, unit, period, ...(note ? { note } : {})});
  add("workers-requests", "Workers", "请求统计", total(account, "workers", "requests"), 100000, "count", "day", "整个账号的 Worker 请求统计；Workflows 调用共享这份日额度，不另分配 100k。Analytics 不是实时账单。");
  const cpu = total(account, "workers", "cpu");
  add("workers-cpu", "Workers", "CPU 累计", cpu === null ? null : cpu / 1000, null, "ms", "day", "免费套餐 CPU 限制为每次调用 10 ms，不是每日累计额度。");
  add("queue-ops", "Queues", "计费操作数", total(account, "queues", "ops"), 10000);
  add("d1-read", "D1", "读取行数", total(account, "d1", "reads"), 5000000);
  add("d1-write", "D1", "写入行数", total(account, "d1", "writes"), 100000);
  add("d1-storage", "D1", "存储峰值", storage(account, "d1Storage", "bytes"), 5e9, "bytes", "storage", "近 24 小时各数据库峰值之和，可能高于当前存储；容量不在每日重置。");
  return { status, scope: "account", day: start.toISOString().slice(0,10), fetchedAt: now, nextRefreshAt: now + RETRY, resetAt: start.getTime() + 86400000, metrics };
}
type UsageEnv = Pick<import("./env").CloudflareEnv, "ANALYTICS_SQL">;
type UsageCache = Pick<Cache, "match" | "put">;
export async function accountUsage(env: UsageEnv, force = false, cache?: UsageCache): Promise<AccountUsage> {
  const now = Date.now(), empty = accountUsageSnapshot({}, now, "unconfigured");
  const binding = env.ANALYTICS_SQL;
  if (!binding) return { ...empty, fetchedAt: null, message: "未配置 Analytics SQL 绑定。" };
  let usageCache = cache;
  try { usageCache ??= await caches.open("account-usage"); }
  catch { /* Cache availability must not prevent the homepage. */ }
  const key = new Request(`https://account-usage.internal/subboost-sql-v1/${empty.day}`);
  let previous: AccountUsage | undefined;
  try {
    const cached = await usageCache?.match(key);
    if (cached) previous = await cached.json() as AccountUsage;
  } catch { /* A cache miss or eviction must not break the homepage. */ }
  if (previous && previous.day === empty.day &&
    (now < previous.nextRefreshAt || (!force && previous.fetchedAt !== null && now - previous.fetchedAt < TTL))) return previous;
  // Fixed, account-scoped aggregates. Only the server's current UTC day enters SQL.
  const daily = " WHERE timestamp >= TIMESTAMP '" + empty.day + "T00:00:00Z'";
  const queries = {
    workers: "SELECT count(*) AS requests, SUM(cpuTimeUs) AS cpu FROM events.workersInvocations" + daily,
    d1: "SELECT SUM(rowsRead) AS reads, SUM(rowsWritten) AS writes FROM events.d1BackendRequest" + daily,
    queues: "SELECT SUM(numBillableOperations) AS ops FROM events.queuesMessages" + daily,
    d1Storage: "SELECT MAX(databaseSizeBytes) AS bytes FROM states.d1Storage WHERE timestamp >= NOW() - INTERVAL '24' HOUR GROUP BY databaseId LIMIT 1000",
  };
  const account: Record<string, unknown> = {};
  const results = await Promise.allSettled(Object.entries(queries).map(async ([name, query]) => {
    account[name] = (await binding.query({query})).data;
  }));
  let snapshot: AccountUsage;
  if (results.some(result => result.status === "fulfilled")) {
    const partial = results.some(result => result.status === "rejected");
    snapshot = accountUsageSnapshot(account, now, partial ? "partial" : "ok");
    if (partial) snapshot.message = "部分统计暂时不可用，未返回的用量不会显示为零。";
  } else {
    snapshot = previous && previous.fetchedAt !== null
      ? { ...previous, status: "stale", nextRefreshAt: now + RETRY, message: "统计暂时不可用，显示上次数据。" }
      : { ...empty, status: "error", fetchedAt: null, nextRefreshAt: now + RETRY, message: "暂时无法读取账号统计，请稍后刷新。" };
  }
  try { await usageCache?.put(key, Response.json(snapshot, {headers:{"Cache-Control":"public, max-age=86400"}})); }
  catch { /* Statistics remain usable when the edge cache cannot store them. */ }
  return snapshot;
}
