import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  withCurrentAdmin: vi.fn(),
  generateClashYaml: vi.fn(),
  buildGenerateOptionsFromConfig: vi.fn(),
  getEffectiveTestOptions: vi.fn(),
  buildProxyProvidersFromConfig: vi.fn(),
  getAppUrl: vi.fn(),
  scheduleSubscriptionYaml: vi.fn(),
  prisma: {
    subscription: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
  },
}));

vi.mock("@local/lib/api-auth", () => ({ withCurrentAdmin: mocks.withCurrentAdmin }));
vi.mock("@local/lib/env", () => ({ getAppUrl: mocks.getAppUrl }));
vi.mock("@local/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@local/lib/yaml-jobs", () => ({ scheduleSubscriptionYaml: mocks.scheduleSubscriptionYaml }));
vi.mock("@local/lib/crypto", () => ({
  encryptJson: (value: unknown) => JSON.stringify(value),
  decryptJson: (value: string | null | undefined, fallback: unknown) => (value ? JSON.parse(value) : fallback),
  decryptJsonObject: (value: string | null | undefined) => (value ? JSON.parse(value) : {}),
}));
vi.mock("@subboost/core/generator", () => ({ generateClashYaml: mocks.generateClashYaml }));
vi.mock("@subboost/core/subscription/config-utils", () => ({
  buildGenerateOptionsFromConfig: mocks.buildGenerateOptionsFromConfig,
  getEffectiveTestOptions: mocks.getEffectiveTestOptions,
}));
vi.mock("@subboost/core/subscription/proxy-providers", () => ({
  buildProxyProvidersFromConfig: mocks.buildProxyProvidersFromConfig,
}));

import { duplicateSubscription } from "../../../local/src/lib/subscription-service";
import { duplicateSubscriptionResponse } from "../../../local/src/lib/subscription-route-handlers";
import { POST as duplicateRoutePost } from "../../../local/app/api/subscriptions/[id]/duplicate/route";

describe("subscription duplication", () => {
  const existingRow = {
    id: "sub-1",
    ownerId: "admin-1",
    name: "Subboost-CF-Main",
    token: "old-token-0123456789abcdef0123456789abcdef",
    isPrimary: true,
    encryptedUrls: JSON.stringify(["https://example.com/feed?OwO=secret"]),
    encryptedNodes: JSON.stringify([{ name: "N1", type: "vless", server: "n1.example.com", port: 443, uuid: "uuid-1" }]),
    encryptedConfig: JSON.stringify({ sources: [{ id: "src-1", type: "url", content: "https://example.com/feed?OwO=secret" }] }),
    encryptedSubscriptionInfo: JSON.stringify({ upload: 1 }),
    autoUpdateInterval: 3600,
    cacheExpiresAt: null,
    lastAccessedAt: null,
    lastUpdatedAt: null,
    createdAt: new Date("2026-12-13T00:00:00Z"),
    updatedAt: new Date("2026-12-13T00:00:00Z"),
    autoUpdateState: null,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAppUrl.mockReturnValue("https://subboost.example.test");
    mocks.withCurrentAdmin.mockImplementation(async (handler: (admin: { id: string }) => unknown) => handler({ id: "admin-1" }));
    mocks.getEffectiveTestOptions.mockReturnValue({ testUrl: "https://www.gstatic.com/generate_204", testInterval: 300 });
    mocks.buildProxyProvidersFromConfig.mockReturnValue(undefined);
    mocks.buildGenerateOptionsFromConfig.mockImplementation((_cfg: unknown, extras: { nodes: unknown[] }) => ({ nodes: extras.nodes }));
    mocks.generateClashYaml.mockReturnValue("proxies: []");
    mocks.prisma.subscription.create.mockImplementation(async ({ data }) => ({
      ...existingRow,
      ...data,
      id: "sub-copy-1",
      createdAt: new Date("2026-12-13T01:00:00Z"),
      updatedAt: new Date("2026-12-13T01:00:00Z"),
      autoUpdateState: null,
    }));
  });

  it("duplicates a subscription with a brand-new token and prebuilt YAML", async () => {
    mocks.prisma.subscription.findFirst.mockResolvedValueOnce(null);
    await expect(duplicateSubscription("admin-1", "missing")).resolves.toBeNull();
    await expect(duplicateSubscription("admin-1", "sub-1", "bad")).rejects.toThrow("Invalid request body.");

    mocks.prisma.subscription.findFirst.mockResolvedValue(existingRow);
    const copiedDefault = await duplicateSubscription("admin-1", "sub-1");
    expect(copiedDefault?.name).toBe("Subboost-CF-Main (副本)");
    expect(copiedDefault?.isPrimary).toBe(false);
    expect(copiedDefault?.token).not.toBe(existingRow.token);
    expect(copiedDefault?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mocks.scheduleSubscriptionYaml).toHaveBeenCalledWith(copiedDefault?.token, expect.objectContaining({ subscriptionId: "sub-copy-1" }));

    const copiedCustom = await duplicateSubscription("admin-1", "sub-1", { name: "Custom Copy" });
    expect(copiedCustom?.name).toBe("Custom Copy");
  });

  it("handles HTTP duplicate route validation, 404 and 201 responses", async () => {
    const badJson = new Request("https://subboost.example.test/api/subscriptions/sub-1/duplicate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{broken",
    });
    expect((await duplicateSubscriptionResponse(badJson, "sub-1")).status).toBe(400);

    const arrayBody = new Request("https://subboost.example.test/api/subscriptions/sub-1/duplicate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "[]",
    });
    expect((await duplicateSubscriptionResponse(arrayBody, "sub-1")).status).toBe(400);

    mocks.prisma.subscription.findFirst.mockResolvedValueOnce(null);
    const notFound = await duplicateSubscriptionResponse(
      new Request("https://subboost.example.test/api/subscriptions/missing/duplicate", { method: "POST" }),
      "missing"
    );
    expect(notFound.status).toBe(404);

    mocks.prisma.subscription.findFirst.mockResolvedValueOnce(existingRow);
    mocks.generateClashYaml.mockImplementationOnce(() => {
      throw new Error("过滤后没有可用节点");
    });
    const failedYaml = await duplicateSubscriptionResponse(
      new Request("https://subboost.example.test/api/subscriptions/sub-1/duplicate", { method: "POST" }),
      "sub-1"
    );
    expect(failedYaml.status).toBe(400);

    mocks.prisma.subscription.findFirst.mockResolvedValueOnce(existingRow);
    const createdRes = await duplicateRoutePost(
      new Request("https://subboost.example.test/api/subscriptions/sub-1/duplicate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Cloned Link" }),
      }),
      { params: Promise.resolve({ id: "sub-1" }) }
    );
    expect(createdRes.status).toBe(201);
    const createdJson = await createdRes.json();
    expect(createdJson.subscription.name).toBe("Cloned Link");
    expect(createdJson.subscription.subscriptionUrl).toContain("https://subboost.example.test/api/subscriptions/");
  });
});
