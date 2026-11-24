import { beforeEach, describe, expect, it, vi } from "vitest";

const { envState, calls } = vi.hoisted(() => ({
  envState: {} as { DB: unknown },
  calls: [] as Array<{ sql: string; values: unknown[] }>,
}));

vi.mock("cloudflare:workers", () => ({
  env: envState,
}));

import { prisma } from "./prisma";

describe("cloudflare D1 prisma adapter", () => {
  let mockResults: Record<string, unknown>[];
  let mockChanges: number;

  beforeEach(() => {
    calls.length = 0;
    mockResults = [];
    mockChanges = 1;
    envState.DB = {
      prepare(sql: string) {
        return {
          bind(...values: unknown[]) {
            calls.push({ sql, values });
            return {
              async all() {
                return { results: mockResults };
              },
              async first() {
                return mockResults[0] ?? null;
              },
              async run() {
                return { meta: { changes: mockChanges } };
              },
            };
          },
        };
      },
    };
  });

  it("builds SQL for gt/gte/lt/lte/in/notIn/not filters and multi-column orderBy", async () => {
    const minDate = new Date("2026-01-01T00:00:00.000Z");
    const maxDate = new Date("2026-12-31T00:00:00.000Z");
    mockResults = [
      {
        id: "sub-1",
        isPrimary: 1,
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-02T00:00:00.000Z",
      },
    ];

    const rows = await (prisma.subscription.findMany as (args: unknown) => Promise<Record<string, unknown>[]> )({
      where: {
        ownerId: { in: ["u1", "u2"] },
        token: { notIn: ["t1"] },
        lastError: { not: null },
        failureCount: { gt: 0, lt: 5 },
        createdAt: { gte: minDate, lte: maxDate },
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: 10,
    });

    expect(calls[0]).toEqual({
      sql:
        'SELECT * FROM "Subscription" WHERE "ownerId" IN (?, ?) AND "token" NOT IN (?) ' +
        'AND "lastError" IS NOT NULL AND "failureCount" > ? AND "failureCount" < ? ' +
        'AND "createdAt" >= ? AND "createdAt" <= ? ORDER BY "createdAt" DESC, "id" ASC LIMIT 10',
      values: ["u1", "u2", "t1", 0, 5, minDate.toISOString(), maxDate.toISOString()],
    });
    expect(rows[0].isPrimary).toBe(true);
    expect(rows[0].createdAt).toBeInstanceOf(Date);
  });

  it("handles empty in/notIn arrays, multi-key orderBy objects, and rejects invalid filters or identifiers", async () => {
    await (prisma.subscription.findMany as (args: unknown) => Promise<unknown[]>)({
      where: {
        id: { in: [] },
        ownerId: { notIn: [] },
      },
      orderBy: { updatedAt: "desc", id: "asc" },
    });

    expect(calls[0]).toEqual({
      sql: 'SELECT * FROM "Subscription" WHERE 1 = 0 AND 1 = 1 ORDER BY "updatedAt" DESC, "id" ASC',
      values: [],
    });

    await expect(
      (prisma.subscription.findMany as (args: unknown) => Promise<unknown[]>)({
        where: { name: { contains: "test" } },
      })
    ).rejects.toThrow("Unsupported database filter: name");

    await expect(
      (prisma.subscription.findMany as (args: unknown) => Promise<unknown[]>)({
        where: { "bad;field": "x" },
      })
    ).rejects.toThrow("Invalid database identifier");
  });

  it("supports raw queries and rejects interactive transactions", async () => {
    mockResults = [{ id: "admin-1", createdAt: "2026-06-01T00:00:00.000Z" }];
    const queried = await prisma.$queryRaw`SELECT * FROM "LocalAdmin" WHERE "id" = ${"admin-1"}`;
    expect(queried).toEqual([{ id: "admin-1", createdAt: new Date("2026-06-01T00:00:00.000Z") }]);

    mockChanges = 2;
    const executed = await prisma.$executeRaw`DELETE FROM "RateLimitBucket" WHERE "resetAt" < ${1234}`;
    expect(executed).toBe(2);

    await expect(prisma.$transaction(async () => "nope")).rejects.toThrow(
      "Interactive transactions are not supported by D1"
    );
  });
});
