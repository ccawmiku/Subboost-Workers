import { beforeEach, describe, expect, it, vi } from "vitest";

const { envState, queueSendMock, generateYamlMock, sqlCalls } = vi.hoisted(() => ({
  envState: {} as { DB: unknown; YAML_QUEUE: { send: ReturnType<typeof vi.fn> } },
  queueSendMock: vi.fn(),
  generateYamlMock: vi.fn(),
  sqlCalls: [] as Array<{ sql: string; values: unknown[] }>,
}));

vi.mock("cloudflare:workers", () => ({
  env: envState,
}));

vi.mock("../src/lib/subscription-service", () => ({
  generateSubscriptionYaml: generateYamlMock,
}));

import {
  enqueueSubscriptionYaml,
  getSubscriptionYamlForDelivery,
  getYamlGenerationFailure,
  processYamlGenerationMessage,
  storePrebuiltSubscriptionYaml,
  touchSubscriptionAccessedAt,
} from "./yaml-delivery";

type DbHandler = (sql: string, values: unknown[], mode: "first" | "run") => unknown;

function installMockDb(handler: DbHandler) {
  sqlCalls.length = 0;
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
          return handler(sql, boundValues, "first") ?? null;
        },
        async run() {
          sqlCalls.push({ sql, values: boundValues });
          return handler(sql, boundValues, "run") ?? { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };
}

describe("cloudflare yaml delivery and D1 cache", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    queueSendMock.mockReset();
    queueSendMock.mockResolvedValue(undefined);
    generateYamlMock.mockReset();
    envState.YAML_QUEUE = { send: queueSendMock };
  });

  it("writes prebuilt YAML directly, skips oversized payloads, and honors version matching", async () => {
    installMockDb((_sql, _values, mode) => (mode === "run" ? { meta: { changes: 1 } } : null));

    await expect(
      storePrebuiltSubscriptionYaml({
        subscriptionId: "sub-1",
        sourceUpdatedAt: "2026-11-24T00:00:00.000Z",
        yaml: "mixed-port: 7890\n",
        name: "MySub",
        subscriptionInfo: { upload: 1, download: 2, total: 10, expire: 999 },
        cacheExpirySeconds: 3600,
        autoUpdateIntervalSeconds: 300,
        isAdmin: true,
      })
    ).resolves.toBe(true);
    expect(sqlCalls[0]?.sql).toContain('INSERT INTO "SubscriptionYamlCache"');

    installMockDb((_sql, _values, mode) => (mode === "run" ? { meta: { changes: 0 } } : null));
    await expect(
      storePrebuiltSubscriptionYaml({
        subscriptionId: "sub-1",
        sourceUpdatedAt: "2026-11-24T00:00:00.000Z",
        yaml: "mixed-port: 7890\n",
        name: "MySub",
        subscriptionInfo: {},
        cacheExpirySeconds: 3600,
        autoUpdateIntervalSeconds: null,
        isAdmin: false,
      })
    ).resolves.toBe(false);

    const oversized = "a".repeat(1_000_001);
    await expect(
      storePrebuiltSubscriptionYaml({
        subscriptionId: "sub-1",
        sourceUpdatedAt: "2026-11-24T00:00:00.000Z",
        yaml: oversized,
        name: "Huge",
        subscriptionInfo: {},
        cacheExpirySeconds: 3600,
        autoUpdateIntervalSeconds: null,
        isAdmin: false,
      })
    ).resolves.toBe(false);
  });

  it("delivers fresh cache, falls back to stale cache while queuing, and handles pending/empty/missing", async () => {
    const version = "2026-11-24T10:00:00.000Z";

    // Missing subscription token
    installMockDb(() => null);
    await expect(getSubscriptionYamlForDelivery("missing-token")).resolves.toBeNull();

    // Fresh ready cache hit without queuing
    installMockDb((sql) => {
      if (sql.includes('FROM "Subscription" WHERE "token"')) {
        return { id: "sub-1", updatedAt: version, lastAccessedAt: null };
      }
      if (sql.includes('FROM "SubscriptionYamlCache" WHERE "subscriptionId"')) {
        return {
          sourceUpdatedAt: version,
          status: "ready",
          yaml: "mixed-port: 7890\n",
          name: "Fresh",
          subscriptionInfo: '{"total":100}',
          cacheExpirySeconds: 1800,
          autoUpdateIntervalSeconds: 600,
          isAdmin: 1,
          failureCount: 0,
          nextRetryAt: null,
        };
      }
      return null;
    });
    const fresh = await getSubscriptionYamlForDelivery("fresh-token");
    expect(fresh).toMatchObject({ yaml: "mixed-port: 7890\n", name: "Fresh", stale: false, isAdmin: true });
    expect(queueSendMock).not.toHaveBeenCalled();

    // Empty cache returns null without queuing
    installMockDb((sql) => {
      if (sql.includes('FROM "Subscription" WHERE "token"')) {
        return { id: "sub-1", updatedAt: version, lastAccessedAt: null };
      }
      if (sql.includes('FROM "SubscriptionYamlCache" WHERE "subscriptionId"')) {
        return { sourceUpdatedAt: version, status: "empty", yaml: null, name: null };
      }
      return null;
    });
    await expect(getSubscriptionYamlForDelivery("empty-token")).resolves.toBeNull();
    expect(queueSendMock).not.toHaveBeenCalled();

    // Cold cache claims generation, enqueues, and returns pending
    installMockDb((sql, _values, mode) => {
      if (sql.includes('FROM "Subscription" WHERE "token"')) {
        return { id: "sub-1", updatedAt: version, lastAccessedAt: null };
      }
      if (sql.includes('INSERT INTO "SubscriptionYamlCache"') && mode === "run") {
        return { meta: { changes: 1 } };
      }
      return null;
    });
    await expect(getSubscriptionYamlForDelivery("cold-token")).resolves.toBe("pending");
    expect(queueSendMock).toHaveBeenCalledWith({
      subscriptionId: "sub-1",
      token: "cold-token",
      sourceUpdatedAt: version,
    });

    // Version mismatch with prior ready cache enqueues regeneration and serves stale copy
    queueSendMock.mockClear();
    installMockDb((sql, _values, mode) => {
      if (sql.includes('FROM "Subscription" WHERE "token"')) {
        return { id: "sub-1", updatedAt: "2026-11-24T11:00:00.000Z", lastAccessedAt: null };
      }
      if (sql.includes('FROM "SubscriptionYamlCache" WHERE "subscriptionId"')) {
        return {
          sourceUpdatedAt: version,
          status: "ready",
          yaml: "mixed-port: 7891\n",
          name: "Old",
          subscriptionInfo: null,
          cacheExpirySeconds: null,
          autoUpdateIntervalSeconds: null,
          isAdmin: 0,
          failureCount: 0,
          nextRetryAt: null,
        };
      }
      if (sql.includes('INSERT INTO "SubscriptionYamlCache"') && mode === "run") {
        return { meta: { changes: 1 } };
      }
      return null;
    });
    const stale = await getSubscriptionYamlForDelivery("stale-token");
    expect(stale).toMatchObject({ yaml: "mixed-port: 7891\n", name: "Old", stale: true, isAdmin: false });
    expect(queueSendMock).toHaveBeenCalledTimes(1);
  });

  it("clamps Retry-After for failed YAML cache entries and throttles lastAccessedAt D1 writes", async () => {
    vi.useFakeTimers();
    const now = new Date("2026-11-24T12:00:00.000Z");
    vi.setSystemTime(now);

    installMockDb(() => ({ nextRetryAt: new Date(now.getTime() + 99_000_000).toISOString() }));
    await expect(getYamlGenerationFailure("tok")).resolves.toEqual({ retryAfterSeconds: 3600 });

    installMockDb(() => ({ nextRetryAt: new Date(now.getTime() - 10_000).toISOString() }));
    await expect(getYamlGenerationFailure("tok")).resolves.toEqual({ retryAfterSeconds: 1 });

    installMockDb(() => null);
    await expect(getYamlGenerationFailure("tok")).resolves.toBeNull();

    // Recent access within 15 minutes skips DB update
    installMockDb(() => ({ meta: { changes: 1 } }));
    await touchSubscriptionAccessedAt("sub-1", new Date(now.getTime() - 5 * 60_000).toISOString());
    expect(sqlCalls).toHaveLength(0);

    // Access older than 15 minutes executes throttled DB update
    await touchSubscriptionAccessedAt("sub-1", new Date(now.getTime() - 20 * 60_000).toISOString());
    expect(sqlCalls).toHaveLength(1);
    expect(sqlCalls[0]?.sql).toContain('SET "lastAccessedAt" = ?');

    vi.useRealTimers();
  });

  it("records generation failure backoff when enqueue or worker generation fails", async () => {
    const version = "2026-11-24T12:00:00.000Z";
    queueSendMock.mockRejectedValueOnce(new RangeError("queue unavailable"));

    installMockDb((sql, _values, mode) => {
      if (sql.includes('FROM "Subscription" WHERE "token"')) {
        return { id: "sub-1", updatedAt: version, lastAccessedAt: null };
      }
      if (sql.includes('INSERT INTO "SubscriptionYamlCache"') && mode === "run") {
        return { meta: { changes: 1 } };
      }
      if (sql.includes('SELECT "failureCount"')) {
        return { failureCount: 1 };
      }
      return { meta: { changes: 1 } };
    });

    await expect(enqueueSubscriptionYaml("tok-fail")).rejects.toThrow("queue unavailable");
    const updateErrCall = sqlCalls.find((call) => call.sql.includes('SET "status" = \'error\''));
    expect(updateErrCall?.values[0]).toBe(2);
    expect(updateErrCall?.values[2]).toBe("RangeError");

    // Queue message generation exceeding 1 MiB marks error and rethrows
    generateYamlMock.mockResolvedValueOnce({
      yaml: "x".repeat(1_000_001),
      name: "TooBig",
      subscriptionInfo: {},
      cacheExpirySeconds: 3600,
      autoUpdateIntervalSeconds: null,
      isAdmin: true,
    });
    installMockDb((sql) => {
      if (sql.includes('FROM "Subscription" WHERE "token"')) {
        return { id: "sub-1", updatedAt: version, lastAccessedAt: null };
      }
      if (sql.includes('SELECT "failureCount"')) {
        return { failureCount: 0 };
      }
      return { meta: { changes: 1 } };
    });

    await expect(
      processYamlGenerationMessage({ subscriptionId: "sub-1", token: "tok-big", sourceUpdatedAt: version })
    ).rejects.toThrow("Generated YAML exceeds personal D1 cache limit");
    expect(sqlCalls.some((call) => call.sql.includes('SET "status" = \'error\''))).toBe(true);
  });
});
