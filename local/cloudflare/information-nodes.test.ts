import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serveInformationAdmin } from "./information-admin";
import { INFORMATION_REPORT, INFORMATION_SUBSCRIPTION, LIMITS, nodeUuid } from "./information-contract";
import { serveInformationReport } from "./information-report";
import { serveInformationSubscription } from "./information-nodes";

const origin = "https://subboost.example";
const now = Date.UTC(2026, 11, 1, 12);
const migrationFolder = new URL("./migrations/", import.meta.url);

function testDatabase(existing = false) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const name of readdirSync(migrationFolder).filter((file) => file.endsWith(".sql")).sort()) {
    if (existing && name === "0013_information_nodes.sql") {
      sqlite.exec(`INSERT INTO LocalAdmin (id, username, passwordHash, createdAt, updatedAt) VALUES ('existing', 'operator', 'hash', '2026-11-30', '2026-11-30')`);
    }
    sqlite.exec(readFileSync(new URL(name, migrationFolder), "utf8"));
  }
  class Statement {
    private parameters: Record<string, SQLInputValue> | SQLInputValue[] = [];
    constructor(private readonly sql: string) {}
    bind(...arguments_: SQLInputValue[]): Statement {
      const bound = new Statement(this.sql);
      const keys = new Set(this.sql.match(/\?\d+/g));
      bound.parameters = keys.size ? Object.fromEntries([...keys].map((key) => [key, arguments_[Number(key.slice(1)) - 1]])) : arguments_;
      return bound;
    }
    execute() {
      const statement = sqlite.prepare(this.sql);
      const args = Array.isArray(this.parameters) ? this.parameters : [this.parameters];
      const results = statement.all(...args);
      const modification = /\b(UPDATE|INSERT|DELETE)\s+(Information|INTO\s+Information|FROM\s+Information)/i.test(this.sql);
      const changes = modification ? Number(sqlite.prepare("SELECT changes() n").get()?.n) : 0;
      return { results, meta: { changes }, success: true };
    }
    async first() { return this.execute().results[0] ?? null; }
    async run() { return this.execute(); }
    async all() { return this.execute(); }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((stmt) => stmt.execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { sqlite, db: db as unknown as D1Database };
}

type BatchNode = { id: string; name: string; observedAt: number; legacySlot?: string };
const node = (id: string, name: string, observedAt = now): BatchNode => ({ id, name, observedAt });

describe("information nodes API and migrations", () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    ({ sqlite, db } = testDatabase());
    vi.spyOn(Date, "now").mockReturnValue(now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  function admin(path = "", method = "GET", body?: unknown) {
    return serveInformationAdmin(new Request(`${origin}/api/information/admin${path}`, {
      method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    }), db, { APP_URL: origin });
  }

  async function source(name: string) {
    const create = await admin("/sources", "POST", { name, note: "", enabled: true, ttlSeconds: 300 });
    expect(create.status).toBe(201);
    const { id } = await create.json();
    const { token } = await (await admin(`/sources/${id}/token`, "POST")).json();
    return { id, token };
  }

  async function subscription(entries: { sourceId: string; nodeId?: string }[], markStale = false) {
    const create = await admin("/subscriptions", "POST", { name: "测试订阅", entries, markStale });
    expect(create.status).toBe(201);
    const { id } = await create.json();
    const { urls, token } = await (await admin(`/subscriptions/${id}/token`, "POST")).json();
    return { id, urls, token };
  }

  function requestReport(id: string, token: string, body: string) {
    const request = new Request(`${origin}/api/information/v1/report/${id}`, {
      method: "POST", body, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    });
    expect(INFORMATION_REPORT.test(new URL(request.url).pathname)).toBe(true);
    return serveInformationReport(request, db, id);
  }

  function report(id: string, token: string, nodes: BatchNode[]) {
    return requestReport(id, token, JSON.stringify({ nodes }));
  }

  function download(url: string, method = "GET") {
    expect(INFORMATION_SUBSCRIPTION.test(new URL(url).pathname)).toBe(true);
    return serveInformationSubscription(new Request(url, { method }), db);
  }

  it("migrates an existing database and cascades information source deletion", async () => {
    sqlite.close();
    ({ sqlite, db } = testDatabase(true));
    expect(sqlite.prepare("SELECT username FROM LocalAdmin").get()?.username).toBe("operator");
    const a = await source("来源");
    expect(await report(a.id, a.token, [node("a", "完整名称")])).toMatchObject({ status: 200 });
    const sub = await subscription([{ sourceId: a.id }]);
    expect(await admin(`/sources/${a.id}`, "DELETE")).toMatchObject({ status: 200 });
    expect(await (await download(sub.urls.provider)).json()).toEqual({ proxies: [] });
    for (const table of ["InformationNode", "InformationSubscriptionEntry"]) {
      expect(sqlite.prepare(`SELECT count(*) n FROM ${table}`).get()?.n).toBe(0);
    }
  });

  it("aggregates two independent sources, orders and deduplicates selectors, protects names and credentials", async () => {
    const a = await source("甲");
    const b = await source("乙");
    const dangerous = '名称: "引号" # {proxies} <script>';
    expect((await report(a.id, a.token, [node("x", dangerous), node("y", "甲二")])).status).toBe(200);
    expect((await report(b.id, a.token, [node("x", "越权")])).status).toBe(401);
    expect((await report(b.id, b.token, [node("x", "乙一")])).status).toBe(200);
    expect((await admin(`/sources/${a.id}/nodes/y`, "PATCH", { position: 1 })).status).toBe(200);
    const sub = await subscription([{ sourceId: b.id }, { sourceId: a.id }, { sourceId: a.id, nodeId: "x" }]);
    const response = await download(sub.urls.provider);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const proxies = (await response.json()).proxies;
    expect(proxies.map((p: { name: string }) => p.name)).toEqual(["乙一", "甲二", dangerous]);
    expect(proxies.map((p: { uuid: string }) => p.uuid)).toEqual([
      await nodeUuid(b.id, "x"), await nodeUuid(a.id, "y"), await nodeUuid(a.id, "x"),
    ]);
    expect(proxies[2]).toMatchObject({ server: "subboost-information.invalid", tls: true, udp: false });
    const profile = await (await download(sub.urls.config)).json();
    expect(profile.rules).toEqual(["MATCH,REJECT"]);
    expect(profile["proxy-groups"][0].type).toBe("select");
    expect(atob(await (await download(sub.urls.vless)).text())).toContain(encodeURIComponent(dangerous));
    expect(await (await download(sub.urls.provider, "HEAD")).text()).toBe("");
    expect((await report(a.id, sub.token, [node("x", "凭据不可互换")])).status).toBe(401);
    const wrong = new URL(sub.urls.provider);
    wrong.searchParams.set("key", a.token);
    expect((await download(wrong.href)).status).toBe(401);
    const next = await (await admin(`/subscriptions/${sub.id}/token`, "POST")).json();
    expect((await download(sub.urls.provider)).status).toBe(401);
    expect((await download(next.urls.provider)).status).toBe(200);
    expect((await admin(`/subscriptions/${sub.id}/token`, "DELETE")).status).toBe(200);
    expect((await download(next.urls.provider)).status).toBe(401);
    const listing = await (await admin()).text();
    expect(listing).not.toContain(a.token);
    expect(listing).not.toContain(next.token);
  });

  it("serializes concurrent writes and rejects stale batches without changing any sibling", async () => {
    const { id, token } = await source("来源");
    const initial = [node("a", "剩余 600 GB"), node("b", "保留")];
    expect(await (await report(id, token, initial)).json()).toMatchObject({ updated: 2, unchanged: 0 });
    expect(await (await report(id, token, initial)).json()).toMatchObject({ updated: 0, unchanged: 2 });
    const sub = await subscription([{ sourceId: id }]);
    const before = (await (await download(sub.urls.provider)).json()).proxies[0];
    const latest = report(id, token, [node("a", "剩余 590 GB", now + 2)]);
    const delayed = report(id, token, [node("a", "剩余 595 GB", now + 1)]);
    const responses = await Promise.all([latest, delayed]);
    expect(responses[0].status).toBe(200);
    expect([200, 409]).toContain(responses[1].status);
    const stale = await report(id, token, [node("a", "冲突", now + 2), node("b", "不可部分写入", now + 3)]);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "STALE_REPORT" });
    const after = (await (await download(sub.urls.provider)).json()).proxies;
    expect(after[0]).toEqual({ ...before, name: "剩余 590 GB" });
    expect(after[1].name).toBe("保留");
    expect((await admin(`/sources/${id}/nodes/a`, "DELETE")).status).toBe(200);
    expect((await report(id, token, [node("a", "不要复活", now + 1)])).status).toBe(409);
  });

  it("retains stale content and timestamps, supports imported legacy identities, revokes machine credentials", async () => {
    const { id, token } = await source("来源");
    const old = now - 5 * 86_400_000;
    const imported = await admin(`/sources/${id}/import`, "POST", {
      nodes: [{ ...node("huanayun", "剩余 6.0G", old), legacySlot: "huanayun" }],
    });
    expect(imported.status).toBe(200);
    const sub = await subscription([{ sourceId: id }], true);
    const expired = await download(sub.urls.provider);
    expect(expired.headers.get("X-Information-Stale")).toBe("1");
    const identity = "00000000-0000-4000-8000-000000000001";
    expect((await expired.json()).proxies[0]).toMatchObject({ name: "剩余 6.0G [已过期]", uuid: identity });
    expect((await (await admin()).json()).sources[0].nodes[0]).toMatchObject({
      observedAt: old, createdAt: now, reportedAt: now, stale: true,
    });
    expect((await report(id, token, [node("huanayun", "剩余 5.0G")])).status).toBe(200);
    const fresh = await download(sub.urls.provider);
    expect(fresh.headers.get("X-Information-Stale")).toBe("0");
    expect((await fresh.json()).proxies[0]).toMatchObject({ name: "剩余 5.0G", uuid: identity });
    expect((await admin(`/sources/${id}`, "PATCH", { name: "来源", note: "", enabled: false, ttlSeconds: 300 })).status).toBe(200);
    expect((await report(id, token, [node("huanayun", "已禁用")])).status).toBe(401);
    expect(await (await download(sub.urls.provider)).json()).toEqual({ proxies: [] });
    expect((await admin(`/sources/${id}/token`, "DELETE")).status).toBe(200);
    expect((await (await admin()).json()).sources[0].hasToken).toBe(false);
  });

  it("preserves full names for display while resolving feed collisions, and reclaims only safe tombstones", async () => {
    const a = await source("甲");
    const b = await source("乙");
    expect((await report(a.id, a.token, [node("one", "相同名称")])).status).toBe(200);
    expect((await report(b.id, b.token, [node("two", "相同名称")])).status).toBe(200);
    const sub = await subscription([{ sourceId: a.id, nodeId: "one" }, { sourceId: b.id }]);
    const published = (await (await download(sub.urls.provider)).json()).proxies;
    expect(published.map((proxy: { name: string }) => proxy.name)).toEqual([
      "相同名称", `相同名称 [${await nodeUuid(b.id, "two")}]`,
    ]);
    const dashboard = await (await admin()).json();
    expect(dashboard.sources.every((item: { nodes: { name: string }[] }) => item.nodes[0].name === "相同名称")).toBe(true);
    vi.mocked(Date.now).mockReturnValue(now + 300_000);
    expect((await download(sub.urls.provider)).headers.get("X-Information-Stale")).toBe("1");
    expect((await admin(`/sources/${a.id}/nodes/one`, "DELETE")).status).toBe(200);
    expect(await (await admin(`/sources/${a.id}/cleanup`, "POST")).json()).toEqual({ deleted: 0 });
    vi.mocked(Date.now).mockReturnValue(now + 300_000 + LIMITS.maxAge + 1);
    expect(await (await admin(`/sources/${a.id}/cleanup`, "POST")).json()).toEqual({ deleted: 1 });
    expect((await (await admin()).json()).subscriptions[0].entries).toEqual([{ sourceId: b.id }]);
    expect((await report(a.id, a.token, [node("one", "旧样本")])).status).toBe(409);
  });

  it("limits storage, malformed input byte size and per-source request rate", async () => {
    const { id, token } = await source("来源");
    expect((await requestReport(id, token, " ".repeat(LIMITS.bodyBytes + 1))).status).toBe(413);
    expect((await requestReport(id, token, "{")).status).toBe(400);
    expect((await report(id, token, [{ ...node("x", "名称"), server: "example.org" } as BatchNode])).status).toBe(400);
    expect((await report(id, token, [node("x", "含\n换行")])).status).toBe(400);
    const bulk = Array.from({ length: LIMITS.batch }, (_, index) => node(`a${index}`, `名称 ${index}`));
    expect((await report(id, token, bulk)).status).toBe(200);
    expect((await report(id, token, bulk.map((item) => ({ ...item, id: `b${item.id}` })))).status).toBe(200);
    expect(await (await report(id, token, [node("new", "超限")])).json()).toMatchObject({ code: "NODE_LIMIT" });
    for (let index = 7; index < LIMITS.perMinute; index++) {
      expect((await report(id, token, bulk)).status).toBe(200);
    }
    const limited = await report(id, token, bulk);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect((await (await admin()).json()).sources[0].lastReportStatus).toBe("rate_limited");
  });
});
