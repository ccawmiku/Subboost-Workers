import { beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";

const { envState } = vi.hoisted(() => ({
  envState: {} as { DB: unknown },
}));

vi.mock("cloudflare:workers", () => ({
  env: envState,
}));

import { guardSubscriptionMutation } from "./request-guards";

describe("cloudflare personal quota and payload guards", () => {
  let subscriptionCount: number;

  beforeEach(() => {
    subscriptionCount = 0;
    envState.DB = {
      prepare() {
        return {
          async first() {
            return { count: subscriptionCount };
          },
        };
      },
    };
  });

  it("allows safe methods and non-guarded routes immediately", async () => {
    await expect(
      guardSubscriptionMutation(new Request("https://subboost.yaemiko.lol/api/subscriptions", { method: "GET" }))
    ).resolves.toBeNull();

    await expect(
      guardSubscriptionMutation(new Request("https://subboost.yaemiko.lol/api/source-import", { method: "POST" }))
    ).resolves.toBeNull();
  });

  it("rejects declared and streamed payloads exceeding 1 MiB with 413 PAYLOAD_TOO_LARGE", async () => {
    const declaredBig = new Request("https://subboost.yaemiko.lol/api/subscriptions", {
      method: "POST",
      headers: { "Content-Length": String(1024 * 1024 + 1) },
      body: "{}",
    });
    const res1 = await guardSubscriptionMutation(declaredBig);
    expect(res1?.status).toBe(413);
    await expect(res1?.json()).resolves.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

    const oversizedJson = JSON.stringify({ urls: ["https://example.com/1"], pad: "x".repeat(1024 * 1024 + 64) });
    const streamedBig = new Request("https://subboost.yaemiko.lol/api/templates/t1", {
      method: "PUT",
      body: new ReadableStream({
        start(controller) {
          const encoded = new TextEncoder().encode(oversizedJson);
          controller.enqueue(encoded.subarray(0, 600_000));
          controller.enqueue(encoded.subarray(600_000));
          controller.close();
        },
      }),
      duplex: "half",
    } as RequestInit);
    const res2 = await guardSubscriptionMutation(streamedBig);
    expect(res2?.status).toBe(413);
    await expect(res2?.json()).resolves.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  });

  it("enforces max 10 source URLs and max 50 subscriptions per personal instance", async () => {
    const tooManyUrls = new Request("https://subboost.yaemiko.lol/api/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        urls: Array.from({ length: 11 }, (_, index) => `https://example.com/${index}`),
      }),
    });
    const resUrls = await guardSubscriptionMutation(tooManyUrls);
    expect(resUrls?.status).toBe(400);
    await expect(resUrls?.json()).resolves.toMatchObject({ code: "VALIDATION_ERROR" });

    subscriptionCount = 50;
    const tooManySubs = new Request("https://subboost.yaemiko.lol/api/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: ["https://example.com/1"] }),
    });
    const resSubs = await guardSubscriptionMutation(tooManySubs);
    expect(resSubs?.status).toBe(400);
    await expect(resSubs?.json()).resolves.toMatchObject({ code: "VALIDATION_ERROR" });

    subscriptionCount = 49;
    const allowed = new Request("https://subboost.yaemiko.lol/api/subscriptions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: ["https://example.com/1"] }),
    });
    await expect(guardSubscriptionMutation(allowed)).resolves.toBeNull();

    subscriptionCount = 50;
    const tooManyDuplicate = new Request("https://subboost.yaemiko.lol/api/subscriptions/sub-1/duplicate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const resDuplicate = await guardSubscriptionMutation(tooManyDuplicate);
    expect(resDuplicate?.status).toBe(400);
    await expect(resDuplicate?.json()).resolves.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
