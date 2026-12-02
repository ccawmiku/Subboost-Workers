import { readFile } from "node:fs/promises";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it } from "vitest";
import { tokenHash } from "./information-contract";
import { serveInformationReport } from "./information-report";
import { serveInformationSubscription } from "./information-nodes";

type Meter = { statements: number; reads: number; writes: number };

function meterBinding(db: D1Database, meter: Meter): D1Database {
  const statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  function measure({ meta }: D1Result) {
    meter.statements++;
    meter.reads += meta.rows_read;
    meter.writes += meta.rows_written;
  }

  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    const observed = new Proxy(statement, {
      get(target, key) {
        if (key === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (key === "run" || key === "all") {
          return async () => {
            const result = await target[key]();
            measure(result);
            return result;
          };
        }
        return Reflect.get(target, key, target);
      },
    });
    statements.set(observed, statement);
    return observed;
  }

  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (key === "batch") return async (batch: D1PreparedStatement[]) => {
        const results = await target.batch(batch.map((statement) => statements.get(statement) ?? statement));
        results.forEach(measure);
        return results;
      };
      return Reflect.get(target, key, target);
    },
  });
}

it("measures D1 rows read and written for live pushes, replay, and public aggregation", async () => {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: 'export default { fetch() { return new Response("Local D1 metadata test"); } }',
    d1Databases: { DB: "information-meter" },
  }));
  try {
    const db = await mf.getD1Database("DB");
    const migration = await readFile(new URL("./migrations/0013_information_nodes.sql", import.meta.url), "utf8");
    const statements = migration.split(";").map((sql) => sql.trim()).filter(Boolean);
    await db.batch(statements.map((sql) => db.prepare(sql)));
    const sourceId = "c573d026-7f09-4ede-88a9-5177abcdeec1";
    const subscriptionId = "23e2296d-7a5b-4c78-ae04-7441d7422e5f";
    const reportKey = "a".repeat(64);
    const readKey = "b".repeat(64);
    await db.batch([
      db.prepare("INSERT INTO InformationSource (id, name, note, enabled, ttl_seconds, token_hash) VALUES (?, 'Test source', '', 1, 3600, ?)")
        .bind(sourceId, await tokenHash(reportKey)),
      db.prepare("INSERT INTO InformationSubscription (id, name, mark_stale, token_hash) VALUES (?, 'Test subscription', 0, ?)")
        .bind(subscriptionId, await tokenHash(readKey)),
      db.prepare("INSERT INTO InformationSubscriptionEntry (subscription_id, position, source_id) VALUES (?, 0, ?)")
        .bind(subscriptionId, sourceId),
    ]);

    const totals: Record<string, Meter> = {};
    async function measure(name: string, call: (binding: D1Database) => Promise<Response>) {
      const meter = { statements: 0, reads: 0, writes: 0 };
      const response = await call(meterBinding(db, meter));
      expect(response.status).toBe(200);
      totals[name] = meter;
      return response;
    }

    const observedAt = Date.now();
    const sample = (index: number) => ({ id: `node-${index}`, name: `测试数据 ${index}`, observedAt });
    const push = (nodes: ReturnType<typeof sample>[]) => (binding: D1Database) => serveInformationReport(new Request(
      `https://information.example.test/api/information/v1/report/${sourceId}`,
      { method: "POST", headers: { Authorization: `Bearer ${reportKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ nodes }) },
    ), binding, sourceId);

    const first = await measure("firstPush", push([sample(0)]));
    expect(await first.json()).toMatchObject({ updated: 1, unchanged: 0 });
    const replay = await measure("replay", push([sample(0)]));
    expect(await replay.json()).toMatchObject({ updated: 0, unchanged: 1 });
    const batch = await measure("batchOf20", push(Array.from({ length: 20 }, (_, index) => sample(index + 1))));
    expect(await batch.json()).toMatchObject({ updated: 20, unchanged: 0 });
    const yaml = await measure("read21", (binding) => serveInformationSubscription(new Request(
      `https://information.example.test/api/information/v1/subscriptions/${subscriptionId}/provider?key=${readKey}`,
    ), binding));
    const body = await yaml.json() as { proxies: unknown[] };
    expect(body.proxies).toHaveLength(21);

    expect(totals.firstPush.statements).toBe(4);
    expect(totals.replay.writes).toBeLessThan(totals.firstPush.writes);
    expect(totals.batchOf20.statements).toBe(4);
    expect(totals.read21).toMatchObject({ statements: 1, writes: 0 });
    console.info("Local D1 statement and row counts", totals);
  } finally {
    await mf.dispose();
  }
}, 15_000);
