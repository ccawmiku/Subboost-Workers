import { env } from "cloudflare:workers";
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet } from "jose";

export type AccessTokenSource = "header" | "cookie";

export type AccessIdentity =
  | { kind: "user"; email: string; sub: string; source: AccessTokenSource }
  | { kind: "service_token"; clientId: string; source: AccessTokenSource };

export type AccessAuthResult =
  | { ok: true; identity: AccessIdentity }
  | {
      ok: false;
      status: 401 | 403 | 503;
      code: "UNAUTHORIZED" | "FORBIDDEN" | "CONFIGURATION_ERROR";
      error: string;
    };

export type AccessEnvConfig = {
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_ALLOWED_EMAILS?: string;
  CF_ACCESS_ALLOWED_SERVICE_TOKENS?: string;
  CF_ACCESS_JWKS_JSON?: string;
  CF_ACCESS_DEV_EMAIL?: string;
  CF_ACCESS_DEV_BYPASS?: string;
};

type JwkVerifier = ReturnType<typeof createRemoteJWKSet> | ReturnType<typeof createLocalJWKSet>;

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const remoteJwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
let localJwksCache: { raw: string; jwks: ReturnType<typeof createLocalJWKSet> } | null = null;

function readConfig(overrides?: AccessEnvConfig): AccessEnvConfig {
  const workerEnv = env as unknown as AccessEnvConfig;
  return {
    CF_ACCESS_TEAM_DOMAIN: overrides?.CF_ACCESS_TEAM_DOMAIN ?? workerEnv.CF_ACCESS_TEAM_DOMAIN,
    CF_ACCESS_AUD: overrides?.CF_ACCESS_AUD ?? workerEnv.CF_ACCESS_AUD,
    CF_ACCESS_ALLOWED_EMAILS: overrides?.CF_ACCESS_ALLOWED_EMAILS ?? workerEnv.CF_ACCESS_ALLOWED_EMAILS,
    CF_ACCESS_ALLOWED_SERVICE_TOKENS:
      overrides?.CF_ACCESS_ALLOWED_SERVICE_TOKENS ?? workerEnv.CF_ACCESS_ALLOWED_SERVICE_TOKENS,
    CF_ACCESS_JWKS_JSON: overrides?.CF_ACCESS_JWKS_JSON ?? workerEnv.CF_ACCESS_JWKS_JSON,
    CF_ACCESS_DEV_EMAIL: overrides?.CF_ACCESS_DEV_EMAIL ?? workerEnv.CF_ACCESS_DEV_EMAIL,
    CF_ACCESS_DEV_BYPASS: overrides?.CF_ACCESS_DEV_BYPASS ?? workerEnv.CF_ACCESS_DEV_BYPASS,
  };
}

function normalizeTeamDomain(raw?: string): string {
  const value = (raw || "").trim().replace(/\/+$/, "");
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash) return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

function parseCsvList(raw?: string, lowerCase = false): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => (lowerCase ? entry.trim().toLowerCase() : entry.trim()))
    .filter(Boolean);
}

function parseCookieValue(cookieHeader: string | null, name: string): string {
  if (!cookieHeader) return "";
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const rawValue = part.slice(separator + 1).trim();
    if (!rawValue) return "";
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return "";
}

/** Extracts Cloudflare Access JWT from header first, falling back to CF_Authorization cookie. */
export function extractAccessToken(request: Request): { token: string; source: AccessTokenSource } | null {
  const headerToken = request.headers.get("cf-access-jwt-assertion")?.trim() || "";
  if (headerToken) return { token: headerToken, source: "header" };
  const cookieToken = parseCookieValue(request.headers.get("cookie"), "CF_Authorization");
  if (cookieToken) return { token: cookieToken, source: "cookie" };
  return null;
}

function getJwksVerifier(teamDomain: string, jwksJson?: string): JwkVerifier {
  if (jwksJson && jwksJson.trim()) {
    const raw = jwksJson.trim();
    if (!localJwksCache || localJwksCache.raw !== raw) {
      localJwksCache = { raw, jwks: createLocalJWKSet(JSON.parse(raw) as JSONWebKeySet) };
    }
    return localJwksCache.jwks;
  }
  let remote = remoteJwksCache.get(teamDomain);
  if (!remote) {
    remote = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`));
    remoteJwksCache.set(teamDomain, remote);
  }
  return remote;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

function extractHeaderHostname(hostHeader: string | null): string {
  if (!hostHeader) return "";
  try {
    return new URL(`http://${hostHeader.trim()}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Allows explicit local development bypass only when bound to loopback without Access configuration. */
export function isDevBypassAllowed(request: Request, config: AccessEnvConfig): boolean {
  if (config.CF_ACCESS_DEV_BYPASS !== "true") return false;
  const devEmail = (config.CF_ACCESS_DEV_EMAIL || "").trim().toLowerCase();
  if (!devEmail || !devEmail.includes("@")) return false;
  try {
    const url = new URL(request.url);
    if (!isLoopbackHost(url.hostname.toLowerCase())) return false;
    const hostHeader = request.headers.get("host");
    if (hostHeader && !isLoopbackHost(extractHeaderHostname(hostHeader))) return false;
    return true;
  } catch {
    return false;
  }
}

/** Verifies same-origin guarantees for state-changing requests authenticated via Access cookie. */
export function assertAccessCsrf(
  request: Request,
  source: AccessTokenSource
): { ok: true } | { ok: false; status: 403; code: "FORBIDDEN"; error: string } {
  if (SAFE_HTTP_METHODS.has(request.method.toUpperCase()) || source !== "cookie") {
    return { ok: true };
  }
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return { ok: false, status: 403, code: "FORBIDDEN", error: "Cross-site state-changing request rejected." };
  }
  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    try {
      if (originHeader !== new URL(request.url).origin) {
        return { ok: false, status: 403, code: "FORBIDDEN", error: "Cross-origin request rejected." };
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 403, code: "FORBIDDEN", error: "Invalid request origin." };
    }
  }
  if (secFetchSite === "same-origin") return { ok: true };
  return { ok: false, status: 403, code: "FORBIDDEN", error: "Origin verification failed for cookie authentication." };
}

/** Authenticates an incoming request against Cloudflare Access JWTs and configured policies. */
export async function authenticateAccessRequest(
  request: Request,
  overrides?: AccessEnvConfig
): Promise<AccessAuthResult> {
  const config = readConfig(overrides);
  const teamDomain = normalizeTeamDomain(config.CF_ACCESS_TEAM_DOMAIN);
  const audiences = parseCsvList(config.CF_ACCESS_AUD);

  if (!teamDomain || audiences.length === 0) {
    if (isDevBypassAllowed(request, config)) {
      const email = (config.CF_ACCESS_DEV_EMAIL || "").trim().toLowerCase();
      return { ok: true, identity: { kind: "user", email, sub: email, source: "header" } };
    }
    return {
      ok: false,
      status: 503,
      code: "CONFIGURATION_ERROR",
      error: "Cloudflare Access is not configured.",
    };
  }

  const extracted = extractAccessToken(request);
  if (!extracted) {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      error: "Cloudflare Access authentication required.",
    };
  }

  let payload: Record<string, unknown>;
  try {
    const jwks = getJwksVerifier(teamDomain, config.CF_ACCESS_JWKS_JSON);
    const verified = await jwtVerify(extracted.token, jwks, {
      issuer: teamDomain,
      audience: audiences,
      algorithms: ["RS256"],
    });
    payload = verified.payload as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      status: 401,
      code: "UNAUTHORIZED",
      error: "Invalid Cloudflare Access token.",
    };
  }

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (email) {
    const allowedEmails = new Set(parseCsvList(config.CF_ACCESS_ALLOWED_EMAILS, true));
    if (allowedEmails.size > 0 && !allowedEmails.has(email)) {
      return { ok: false, status: 403, code: "FORBIDDEN", error: "Access identity is not authorized." };
    }
    const sub = typeof payload.sub === "string" && payload.sub.trim() ? payload.sub.trim() : email;
    return { ok: true, identity: { kind: "user", email, sub, source: extracted.source } };
  }

  const commonName = typeof payload.common_name === "string" ? payload.common_name.trim() : "";
  if (!commonName) {
    return { ok: false, status: 403, code: "FORBIDDEN", error: "Access token missing identity claim." };
  }
  const allowedTokens = new Set(parseCsvList(config.CF_ACCESS_ALLOWED_SERVICE_TOKENS));
  if (allowedTokens.size > 0 && !allowedTokens.has(commonName)) {
    return { ok: false, status: 403, code: "FORBIDDEN", error: "Service token is not authorized." };
  }
  return { ok: true, identity: { kind: "service_token", clientId: commonName, source: extracted.source } };
}

/** Resets cached JWKS verifiers for isolated unit tests. */
export function resetAccessJwksCacheForTests(): void {
  remoteJwksCache.clear();
  localJwksCache = null;
}
