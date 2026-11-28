import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  first: vi.fn(),
  getSourceTunnelSettings: vi.fn(),
  resolveHostnameByDoh: vi.fn(),
}));

vi.mock("./env", () => ({
  getCloudflareEnv: () => ({
    DB: {
      prepare: () => ({ first: mocks.first }),
    },
  }),
}));

vi.mock("./source-tunnel-settings", () => ({
  getSourceTunnelSettings: mocks.getSourceTunnelSettings,
}));

vi.mock("@subboost/server-core/subscription/doh-resolver", () => ({
  resolveHostnameByDoh: mocks.resolveHostnameByDoh,
}));

import { fetchRuleContentDirect, fetchSourceUserInfoHeadersDirect } from "./source-import";

const PUBLIC_ADDRESS = "93.184.216.34";

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

function ok(body = "ss://node"): Response {
  return new Response(body, { status: 200, headers: { "content-type": "text/plain" } });
}

function stubFetch(...responses: Array<Response | (() => Promise<Response>)>): void {
  const fetchMock = vi.fn();
  for (const response of responses) {
    if (typeof response === "function") fetchMock.mockImplementationOnce(response);
    else fetchMock.mockResolvedValueOnce(response);
  }
  vi.stubGlobal("fetch", fetchMock);
}

function dnsMap(entries: Record<string, string[]>): void {
  mocks.resolveHostnameByDoh.mockImplementation(async (hostname: string) => entries[hostname] ?? []);
}

describe("cloudflare source import redirect validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.first.mockResolvedValue({ allowUnsafeSubscriptionSources: 0 });
    mocks.getSourceTunnelSettings.mockResolvedValue(null);
    mocks.resolveHostnameByDoh.mockResolvedValue([PUBLIC_ADDRESS]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rejects an internal IP redirect target before the second request", async () => {
    dnsMap({ "public.example": [PUBLIC_ADDRESS] });
    stubFetch(redirect("http://10.0.0.1/private"));

    await expect(fetchRuleContentDirect("https://public.example/sub")).resolves.toMatchObject({
      ok: false,
      publicReason: "禁止访问本机或内网地址",
      errorInfo: { category: "security" },
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.resolveHostnameByDoh).toHaveBeenCalledTimes(1);
    expect(mocks.resolveHostnameByDoh).toHaveBeenCalledWith("public.example", { timeoutMs: 4000 });
  });

  it("blocks a redirect whose hostname resolves to a private address", async () => {
    dnsMap({
      "public.example": [PUBLIC_ADDRESS],
      "internal.example.net": ["192.168.1.10"],
    });
    stubFetch(redirect("https://internal.example.net/sub"));

    await expect(fetchRuleContentDirect("https://public.example/sub")).resolves.toMatchObject({
      ok: false,
      publicReason: "订阅域名无法解析到公网地址",
      errorInfo: { category: "security" },
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.resolveHostnameByDoh.mock.calls.map(([hostname]) => hostname)).toEqual([
      "public.example",
      "internal.example.net",
    ]);
  });

  it("blocks a redirect target that resolves to no public address", async () => {
    dnsMap({ "public.example": [PUBLIC_ADDRESS], "gone.example.net": [] });
    stubFetch(redirect("https://gone.example.net/sub"));

    await expect(fetchRuleContentDirect("https://public.example/sub")).resolves.toMatchObject({
      ok: false,
      publicReason: "订阅域名无法解析到公网地址",
      errorInfo: { category: "security" },
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("re-resolves and follows each public redirect hop", async () => {
    dnsMap({
      "public.example": [PUBLIC_ADDRESS],
      "cdn.example.net": ["1.1.1.1"],
    });
    stubFetch(redirect("https://cdn.example.net/sub"), ok());

    await expect(fetchRuleContentDirect("https://public.example/sub")).resolves.toMatchObject({
      ok: true,
      content: "ss://node",
      responseStatus: 200,
    });

    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch).toHaveBeenNthCalledWith(
      1,
      "https://public.example/sub",
      expect.objectContaining({ method: "GET", redirect: "manual" })
    );
    expect(globalThis.fetch).toHaveBeenNthCalledWith(
      2,
      "https://cdn.example.net/sub",
      expect.objectContaining({ method: "GET", redirect: "manual" })
    );
    expect(mocks.resolveHostnameByDoh.mock.calls.map(([hostname]) => hostname)).toEqual([
      "public.example",
      "cdn.example.net",
    ]);
  });

  it("stops after the redirect budget", async () => {
    dnsMap({ "loop.example": [PUBLIC_ADDRESS] });
    const fetchMock = vi.fn(async () => redirect("/loop"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchRuleContentDirect("https://loop.example/loop")).resolves.toMatchObject({
      ok: false,
      responseStatus: 310,
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(mocks.resolveHostnameByDoh).toHaveBeenCalledTimes(4);
  });

  it("rejects a private IP literal before any request", async () => {
    stubFetch(ok());

    await expect(fetchRuleContentDirect("http://169.254.169.254/latest/meta-data")).resolves.toMatchObject({
      ok: false,
      publicReason: "禁止访问本机或内网地址",
      errorInfo: { category: "security" },
    });

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mocks.resolveHostnameByDoh).not.toHaveBeenCalled();
  });

  it("only allows private targets when the stored administrator setting opts in", async () => {
    mocks.first.mockResolvedValue({ allowUnsafeSubscriptionSources: 1 });
    stubFetch(ok());

    await expect(fetchRuleContentDirect("http://127.0.0.1/sub")).resolves.toMatchObject({
      ok: true,
      content: "ss://node",
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("revalidates redirects for userinfo HEAD requests", async () => {
    dnsMap({ "public.example": [PUBLIC_ADDRESS] });
    stubFetch(redirect("http://127.0.0.1/uinfo"));

    await expect(
      fetchSourceUserInfoHeadersDirect({ userinfoUrl: "https://public.example/uinfo" })
    ).resolves.toBeUndefined();

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "https://public.example/uinfo",
      expect.objectContaining({ method: "HEAD", redirect: "manual" })
    );
  });
});
