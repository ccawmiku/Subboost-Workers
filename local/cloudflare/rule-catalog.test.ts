import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { envState, queueSendMock, sqlCalls } = vi.hoisted(() => ({
  envState: {} as { DB: unknown; YAML_QUEUE: { send: ReturnType<typeof vi.fn> } },
  queueSendMock: vi.fn(),
  sqlCalls: [] as Array<{ sql: string; values: unknown[] }>,
}));

vi.mock("cloudflare:workers", () => ({
  env: envState,
}));

import { enqueueRuleCatalogRefresh, processRuleListBatch } from "./rule-catalog";

describe("cloudflare rule catalog jobs", () => {
  beforeEach(() => {
    sqlCalls.length = 0;
    queueSendMock.mockReset();
    queueSendMock.mockResolvedValue(undefined);
    envState.YAML_QUEUE = { send: queueSendMock };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("skips refresh enqueue when fresh index and discovery exist, and rolls back claim if Queue send throws", async () => {
    const future = Date.now() + 600_000;
    envState.DB = {
      prepare(sql: string) {
        let boundValues: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            boundValues = values;
            return stmt;
          },
          async first() {
            sqlCalls.push({ sql, values: boundValues });
            if (sql.includes('WHERE "key" = ?') && boundValues[0] === "index") {
              return { value: JSON.stringify({ expiresAt: future }) };
            }
            if (sql.includes("key LIKE 'discovery:%'")) {
              return { key: "discovery:default" };
            }
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    };

    await enqueueRuleCatalogRefresh();
    expect(queueSendMock).not.toHaveBeenCalled();

    // Missing index triggers refresh-claim; queue failure deletes the claim
    queueSendMock.mockRejectedValueOnce(new Error("Queue saturated"));
    envState.DB = {
      prepare(sql: string) {
        let boundValues: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            boundValues = values;
            return stmt;
          },
          async first() {
            sqlCalls.push({ sql, values: boundValues });
            if (sql.includes("refresh-claim")) {
              return { key: "refresh-claim" };
            }
            return null;
          },
          async all() {
            return { results: [] };
          },
          async run() {
            sqlCalls.push({ sql, values: boundValues });
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    };

    await expect(enqueueRuleCatalogRefresh()).rejects.toThrow("Queue saturated");
    expect(sqlCalls.some((c) => c.sql.includes("DELETE FROM \"RuleCatalogCache\" WHERE \"key\" = 'refresh-claim'"))).toBe(true);
  });

  it("only enqueues rule-compose once when expected rule lists complete and compose-claim is won", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("DOMAIN-SUFFIX,example.com\n", { status: 200 }))
    );

    let claimWinner = true;
    envState.DB = {
      prepare(sql: string) {
        let boundValues: unknown[] = [];
        const stmt = {
          bind(...values: unknown[]) {
            boundValues = values;
            return stmt;
          },
          async first() {
            sqlCalls.push({ sql, values: boundValues });
            if (sql.includes('WHERE "key" = ?') && boundValues[0] === "expected-lists") {
              return { value: JSON.stringify(["geolocation-cn"]) };
            }
            if (sql.includes("compose-claim")) {
              return claimWinner ? { key: "compose-claim" } : null;
            }
            return null;
          },
          async all() {
            sqlCalls.push({ sql, values: boundValues });
            return { results: [{ key: "list:geolocation-cn" }] };
          },
          async run() {
            sqlCalls.push({ sql, values: boundValues });
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    };

    await processRuleListBatch({ names: ["geolocation-cn"] });
    expect(queueSendMock).toHaveBeenCalledTimes(1);
    expect(queueSendMock).toHaveBeenCalledWith({ kind: "rule-compose" });

    queueSendMock.mockClear();
    claimWinner = false;
    await processRuleListBatch({ names: ["geolocation-cn"] });
    expect(queueSendMock).not.toHaveBeenCalled();
  });
});
