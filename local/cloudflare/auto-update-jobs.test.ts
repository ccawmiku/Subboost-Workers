import { beforeEach, describe, expect, it, vi } from "vitest";

const { envState, queueSendMock, logInfoMock, runAutoUpdateOneMock, sqlCalls } = vi.hoisted(() => ({
  envState: {} as { DB: unknown; YAML_QUEUE: { send: ReturnType<typeof vi.fn> } },
  queueSendMock: vi.fn(),
  logInfoMock: vi.fn(),
  runAutoUpdateOneMock: vi.fn(),
  sqlCalls: [] as Array<{ sql: string; values: unknown[] }>,
}));

vi.mock("cloudflare:workers", () => ({
  env: envState,
}));

vi.mock("./logger", () => ({
  logInfo: logInfoMock,
}));

vi.mock("../src/lib/auto-update-service", () => ({
  runLocalSubscriptionAutoUpdateOne: runAutoUpdateOneMock,
}));

import { enqueueDueAutoUpdates, processAutoUpdateMessage } from "./auto-update-jobs";

describe("cloudflare auto-update cron jobs", () => {
  beforeEach(() => {
    sqlCalls.length = 0;
    queueSendMock.mockReset();
    queueSendMock.mockResolvedValue(undefined);
    logInfoMock.mockReset();
    runAutoUpdateOneMock.mockReset();
    envState.YAML_QUEUE = { send: queueSendMock };
  });

  function setupDb(options: { claimHousekeeping: boolean; dueIds: string[] }) {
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
            if (sql.includes("housekeeping-claim")) {
              return options.claimHousekeeping ? { key: "housekeeping-claim" } : null;
            }
            return null;
          },
          async all() {
            sqlCalls.push({ sql, values: boundValues });
            return { results: options.dueIds.map((id) => ({ id })) };
          },
          async run() {
            sqlCalls.push({ sql, values: boundValues });
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    };
  }

  it("runs periodic 4-table housekeeping when claim succeeds and enqueues up to 20 due subscriptions", async () => {
    setupDb({ claimHousekeeping: true, dueIds: ["sub-1", "sub-2"] });
    const now = new Date("2026-11-24T12:00:00.000Z");

    const count = await enqueueDueAutoUpdates(now);
    expect(count).toBe(2);

    expect(sqlCalls.some((c) => c.sql.includes('DELETE FROM "ManualRefreshJob"'))).toBe(true);
    expect(sqlCalls.some((c) => c.sql.includes('DELETE FROM "SourceImportJob"'))).toBe(true);
    expect(sqlCalls.some((c) => c.sql.includes('DELETE FROM "RateLimitBucket"'))).toBe(true);
    expect(sqlCalls.some((c) => c.sql.includes('DELETE FROM "RevokedSession"'))).toBe(true);
    expect(logInfoMock).toHaveBeenCalledWith("cron.housekeeping.completed", expect.objectContaining({ cutoff: expect.any(String) }));

    const selectDue = sqlCalls.find((c) => c.sql.includes('FROM "Subscription" s'));
    expect(selectDue?.values[2]).toBe(20);
    expect(queueSendMock).toHaveBeenNthCalledWith(1, { kind: "auto-update", subscriptionId: "sub-1" });
    expect(queueSendMock).toHaveBeenNthCalledWith(2, { kind: "auto-update", subscriptionId: "sub-2" });
  });

  it("skips table housekeeping when another isolate recently claimed cleanup", async () => {
    setupDb({ claimHousekeeping: false, dueIds: [] });

    const count = await enqueueDueAutoUpdates(new Date("2026-11-24T12:05:00.000Z"));
    expect(count).toBe(0);
    expect(sqlCalls.some((c) => c.sql.includes("DELETE FROM"))).toBe(false);
    expect(logInfoMock).not.toHaveBeenCalled();
  });

  it("ignores malformed queue messages and dispatches valid subscriptionId", async () => {
    await processAutoUpdateMessage(null);
    await processAutoUpdateMessage({ subscriptionId: 123 });
    expect(runAutoUpdateOneMock).not.toHaveBeenCalled();

    await processAutoUpdateMessage({ kind: "auto-update", subscriptionId: "sub-42" });
    expect(runAutoUpdateOneMock).toHaveBeenCalledWith("sub-42");
  });
});
