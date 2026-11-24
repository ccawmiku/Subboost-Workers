import { beforeEach, describe, expect, it, vi } from "vitest";

const { getDeliveryMock, getFailureMock, touchAccessMock, logErrorMock } = vi.hoisted(() => ({
  getDeliveryMock: vi.fn(),
  getFailureMock: vi.fn(),
  touchAccessMock: vi.fn(),
  logErrorMock: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: {},
}));

vi.mock("./yaml-delivery", () => ({
  getSubscriptionYamlForDelivery: getDeliveryMock,
  getYamlGenerationFailure: getFailureMock,
  touchSubscriptionAccessedAt: touchAccessMock,
}));

vi.mock("./logger", () => ({
  logError: logErrorMock,
}));

import { fastYaml } from "./fast-yaml";

describe("cloudflare fastYaml endpoint", () => {
  beforeEach(() => {
    getDeliveryMock.mockReset();
    getFailureMock.mockReset();
    touchAccessMock.mockReset();
    touchAccessMock.mockResolvedValue(undefined);
    logErrorMock.mockReset();
  });

  it("serves GET hits with waitUntil access tracking and swallows touch errors safely", async () => {
    getDeliveryMock.mockResolvedValue({
      yaml: "mixed-port: 7890\n",
      name: "EdgeSub",
      subscriptionInfo: { upload: 10, download: 20, total: 100, expire: 2000000000 },
      cacheExpirySeconds: 3600,
      autoUpdateIntervalSeconds: 300,
      isAdmin: true,
      stale: false,
      subscriptionId: "sub-1",
      lastAccessedAt: null,
    });
    touchAccessMock.mockRejectedValueOnce(new Error("D1 busy"));

    const waitPromises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        waitPromises.push(promise);
      },
    };

    const response = await fastYaml(
      new Request("https://subboost.yaemiko.lol/api/subscriptions/tok-get/config.yaml", { method: "GET" }),
      "tok-get",
      ctx
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("mixed-port: 7890\n");
    expect(response.headers.get("X-SubBoost-Stale")).toBeNull();
    expect(waitPromises).toHaveLength(1);
    await Promise.all(waitPromises);
    expect(logErrorMock).toHaveBeenCalledWith(
      "yaml_delivery.touch_access_failed",
      expect.any(Error),
      { subscriptionId: "sub-1" }
    );
  });

  it("supports HEAD without body or access touch and exposes X-SubBoost-Stale when stale", async () => {
    getDeliveryMock.mockResolvedValue({
      yaml: "mixed-port: 7890\n",
      name: "StaleSub",
      subscriptionInfo: {},
      cacheExpirySeconds: 3600,
      autoUpdateIntervalSeconds: 600,
      isAdmin: false,
      stale: true,
      subscriptionId: "sub-2",
      lastAccessedAt: null,
    });

    const response = await fastYaml(
      new Request("https://subboost.yaemiko.lol/sub/tok-head/config.yaml", { method: "HEAD" }),
      "tok-head"
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(response.headers.get("X-SubBoost-Stale")).toBe("1");
    expect(touchAccessMock).not.toHaveBeenCalled();
  });

  it("returns 503 PREPARING / GENERATION_FAILED with Retry-After and 404 NOT_FOUND", async () => {
    getDeliveryMock.mockResolvedValueOnce("pending");
    getFailureMock.mockResolvedValueOnce(null);
    const preparing = await fastYaml(
      new Request("https://subboost.yaemiko.lol/api/subscriptions/tok-prep/config.yaml"),
      "tok-prep"
    );
    expect(preparing.status).toBe(503);
    expect(preparing.headers.get("Retry-After")).toBe("3");
    await expect(preparing.json()).resolves.toMatchObject({ code: "PREPARING" });

    getDeliveryMock.mockResolvedValueOnce("pending");
    getFailureMock.mockResolvedValueOnce({ retryAfterSeconds: 120 });
    const failedHead = await fastYaml(
      new Request("https://subboost.yaemiko.lol/api/subscriptions/tok-fail/config.yaml", { method: "HEAD" }),
      "tok-fail"
    );
    expect(failedHead.status).toBe(503);
    expect(failedHead.headers.get("Retry-After")).toBe("120");
    expect(await failedHead.text()).toBe("");

    getDeliveryMock.mockResolvedValueOnce("pending");
    getFailureMock.mockResolvedValueOnce({ retryAfterSeconds: 45 });
    const failedGet = await fastYaml(
      new Request("https://subboost.yaemiko.lol/api/subscriptions/tok-fail-2/config.yaml", { method: "GET" }),
      "tok-fail-2"
    );
    expect(failedGet.status).toBe(503);
    await expect(failedGet.json()).resolves.toMatchObject({ code: "GENERATION_FAILED" });

    getDeliveryMock.mockResolvedValueOnce(null);
    const notFound = await fastYaml(
      new Request("https://subboost.yaemiko.lol/api/subscriptions/tok-404/config.yaml"),
      "tok-404"
    );
    expect(notFound.status).toBe(404);
    await expect(notFound.json()).resolves.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rate limits excessive per-token YAML fetches inside the isolate window", async () => {
    getDeliveryMock.mockResolvedValue(null);
    const token = "tok-rate-limit-burst";

    for (let i = 0; i < 120; i += 1) {
      const okRes = await fastYaml(
        new Request(`https://subboost.yaemiko.lol/api/subscriptions/${token}/config.yaml`),
        token
      );
      expect(okRes.status).toBe(404);
    }

    const blocked = await fastYaml(
      new Request(`https://subboost.yaemiko.lol/api/subscriptions/${token}/config.yaml`),
      token
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(getDeliveryMock).toHaveBeenCalledTimes(120);
  });
});
