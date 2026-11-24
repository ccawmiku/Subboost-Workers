import { afterEach, describe, expect, it, vi } from "vitest";
import { checkCloudflareLive } from "../../../local/scripts/check-cloudflare-live.mjs";

afterEach(() => vi.unstubAllGlobals());

describe("Cloudflare Worker health check", () => {
  it("requires the SubBoost JSON payload and does not follow redirects", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, service: "subboost-local" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(checkCloudflareLive("https://worker.example")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(new URL("https://worker.example/api/health/live"), { redirect: "manual" });
  });

  it.each([
    [new Response(null, { status: 302 }), "returned 302"],
    [new Response("<html>Login</html>"), "expected SubBoost health response"],
    [Response.json({ ok: false, service: "subboost-local" }), "expected SubBoost health response"],
    [Response.json({ ok: true, service: "another-worker" }), "expected SubBoost health response"],
  ])("rejects the unexpected response %#", async (response, message) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response));
    await expect(checkCloudflareLive("https://worker.example")).rejects.toThrow(message);
  });
});
