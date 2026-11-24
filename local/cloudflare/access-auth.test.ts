import { generateKeyPairSync } from "node:crypto";
import { SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { envState } = vi.hoisted(() => ({
  envState: {} as Record<string, unknown>,
}));

vi.mock("cloudflare:workers", () => ({
  env: envState,
}));

import {
  assertAccessCsrf,
  authenticateAccessRequest,
  extractAccessToken,
  resetAccessJwksCacheForTests,
} from "./access-auth";

const TEAM_DOMAIN = "https://ccawnas.cloudflareaccess.com";
const AUDIENCE = "aud-subboost-test";

describe("cloudflare access authentication", () => {
  let privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  let otherPrivateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  let jwksJson: string;

  beforeAll(() => {
    const primary = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const secondary = generateKeyPairSync("rsa", { modulusLength: 2048 });
    privateKey = primary.privateKey;
    otherPrivateKey = secondary.privateKey;
    const publicJwk = primary.publicKey.export({ format: "jwk" });
    jwksJson = JSON.stringify({
      keys: [{ ...publicJwk, kid: "key-1", alg: "RS256", use: "sig" }],
    });
  });

  beforeEach(() => {
    for (const key of Object.keys(envState)) {
      delete envState[key];
    }
    envState.CF_ACCESS_TEAM_DOMAIN = TEAM_DOMAIN;
    envState.CF_ACCESS_AUD = AUDIENCE;
    envState.CF_ACCESS_JWKS_JSON = jwksJson;
    resetAccessJwksCacheForTests();
  });

  async function signAccessJwt(
    claims: Record<string, unknown>,
    options: { aud?: string; iss?: string; key?: typeof privateKey } = {}
  ): Promise<string> {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "key-1" })
      .setIssuer(options.iss ?? TEAM_DOMAIN)
      .setAudience(options.aud ?? AUDIENCE)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(options.key ?? privateKey);
  }

  it("extracts assertion header before CF_Authorization cookie and URL-decodes cookies", async () => {
    const headerToken = await signAccessJwt({ email: "Admin@Example.com", sub: "user-1" });
    const reqHeader = new Request("https://subboost.yaemiko.lol/api/subscriptions", {
      headers: {
        "Cf-Access-Jwt-Assertion": headerToken,
        Cookie: "CF_Authorization=ignored-cookie",
      },
    });
    expect(extractAccessToken(reqHeader)).toEqual({ token: headerToken, source: "header" });

    const cookieReq = new Request("https://subboost.yaemiko.lol/api/subscriptions", {
      headers: {
        Cookie: `other=1; CF_Authorization=${encodeURIComponent(headerToken)}`,
      },
    });
    expect(extractAccessToken(cookieReq)).toEqual({ token: headerToken, source: "cookie" });
  });

  it("verifies RS256 user tokens and enforces optional email allowlists", async () => {
    envState.CF_ACCESS_ALLOWED_EMAILS = "admin@example.com, operator@example.com";
    const allowedJwt = await signAccessJwt({ email: "Admin@Example.com", sub: "user-1" });
    const deniedJwt = await signAccessJwt({ email: "intruder@example.com", sub: "user-2" });

    const ok = await authenticateAccessRequest(
      new Request("https://subboost.yaemiko.lol/api/subscriptions", {
        headers: { "Cf-Access-Jwt-Assertion": allowedJwt },
      })
    );
    expect(ok).toEqual({
      ok: true,
      identity: { kind: "user", email: "admin@example.com", sub: "user-1", source: "header" },
    });

    const denied = await authenticateAccessRequest(
      new Request("https://subboost.yaemiko.lol/api/subscriptions", {
        headers: { "Cf-Access-Jwt-Assertion": deniedJwt },
      })
    );
    expect(denied).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  });

  it("separates service tokens from human users and enforces service-token allowlists", async () => {
    envState.CF_ACCESS_ALLOWED_SERVICE_TOKENS = "ci-client-id";
    const allowedService = await signAccessJwt({ common_name: "ci-client-id", sub: "" });
    const deniedService = await signAccessJwt({ common_name: "unknown-client" });
    const emptyClaims = await signAccessJwt({ sub: "orphan" });

    await expect(
      authenticateAccessRequest(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", {
          headers: { "Cf-Access-Jwt-Assertion": allowedService },
        })
      )
    ).resolves.toEqual({
      ok: true,
      identity: { kind: "service_token", clientId: "ci-client-id", source: "header" },
    });

    await expect(
      authenticateAccessRequest(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", {
          headers: { "Cf-Access-Jwt-Assertion": deniedService },
        })
      )
    ).resolves.toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });

    await expect(
      authenticateAccessRequest(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", {
          headers: { "Cf-Access-Jwt-Assertion": emptyClaims },
        })
      )
    ).resolves.toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  });

  it("rejects missing, invalid-signature, wrong-audience, and wrong-issuer JWTs", async () => {
    const missing = await authenticateAccessRequest(new Request("https://subboost.yaemiko.lol/api/subscriptions"));
    expect(missing).toMatchObject({ ok: false, status: 401, code: "UNAUTHORIZED" });

    const badSig = await signAccessJwt({ email: "admin@example.com" }, { key: otherPrivateKey });
    const badAud = await signAccessJwt({ email: "admin@example.com" }, { aud: "wrong-aud" });
    const badIss = await signAccessJwt({ email: "admin@example.com" }, { iss: "https://other.cloudflareaccess.com" });

    for (const token of [badSig, badAud, badIss]) {
      const res = await authenticateAccessRequest(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", {
          headers: { "Cf-Access-Jwt-Assertion": token },
        })
      );
      expect(res).toMatchObject({ ok: false, status: 401, code: "UNAUTHORIZED" });
    }
  });

  it("fails closed when Access is unconfigured unless loopback dev bypass is explicitly enabled", async () => {
    delete envState.CF_ACCESS_TEAM_DOMAIN;
    delete envState.CF_ACCESS_AUD;

    await expect(
      authenticateAccessRequest(new Request("https://subboost.yaemiko.lol/api/subscriptions"))
    ).resolves.toMatchObject({ ok: false, status: 503, code: "CONFIGURATION_ERROR" });

    envState.CF_ACCESS_DEV_BYPASS = "true";
    envState.CF_ACCESS_DEV_EMAIL = "dev@local.test";

    await expect(
      authenticateAccessRequest(new Request("http://127.0.0.1:8787/api/subscriptions"))
    ).resolves.toEqual({
      ok: true,
      identity: { kind: "user", email: "dev@local.test", sub: "dev@local.test", source: "header" },
    });

    await expect(
      authenticateAccessRequest(
        new Request("http://127.0.0.1:8787/api/subscriptions", { headers: { Host: "evil.example.com" } })
      )
    ).resolves.toMatchObject({ ok: false, status: 503, code: "CONFIGURATION_ERROR" });

    await expect(
      authenticateAccessRequest(new Request("https://subboost.yaemiko.lol/api/subscriptions"))
    ).resolves.toMatchObject({ ok: false, status: 503, code: "CONFIGURATION_ERROR" });
  });

  it("enforces same-origin CSRF guarantees for cookie-authenticated mutations only", () => {
    expect(assertAccessCsrf(new Request("https://subboost.yaemiko.lol/api/subscriptions", { method: "GET" }), "cookie")).toEqual({
      ok: true,
    });
    expect(assertAccessCsrf(new Request("https://subboost.yaemiko.lol/api/subscriptions", { method: "POST" }), "header")).toEqual({
      ok: true,
    });
    expect(
      assertAccessCsrf(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site", Origin: "https://subboost.yaemiko.lol" },
        }),
        "cookie"
      )
    ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });

    expect(
      assertAccessCsrf(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", {
          method: "POST",
          headers: { Origin: "https://evil.example.com" },
        }),
        "cookie"
      )
    ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });

    expect(
      assertAccessCsrf(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", {
          method: "POST",
          headers: { Origin: "https://subboost.yaemiko.lol", "sec-fetch-site": "same-origin" },
        }),
        "cookie"
      )
    ).toEqual({ ok: true });

    expect(
      assertAccessCsrf(
        new Request("https://subboost.yaemiko.lol/api/subscriptions", { method: "POST" }),
        "cookie"
      )
    ).toMatchObject({ ok: false, status: 403, code: "FORBIDDEN" });
  });
});
