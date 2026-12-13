import { AsyncLocalStorage } from "node:async_hooks";
import { headers } from "next/headers";
import {
  assertAccessCsrf,
  authenticateAccessRequest,
  type AccessAuthResult,
} from "./access-auth";
import { getCloudflareEnv } from "./env";

export type CurrentAdmin = { id: string; username: string; email?: string };
export type HumanAuthCheckResult =
  | { ok: true; admin: CurrentAdmin }
  | Extract<AccessAuthResult, { ok: false }>;

// Vinext bundles the Worker entry and RSC route handlers separately.
// Share only the context carrier. Identities live exclusively in the async scope.
const runtime = globalThis as typeof globalThis & { subboostAgentScope?: AsyncLocalStorage<CurrentAdmin> };
const agentStorage = runtime.subboostAgentScope ??= new AsyncLocalStorage<CurrentAdmin>();
export function runWithAgent<T>(admin: CurrentAdmin, fn: () => Promise<T>) {
  return agentStorage.run(admin, fn);
}

const accessRequestStorage = new AsyncLocalStorage<Request>();

function deriveUsername(email: string): string {
  const prefix = email.split("@")[0]?.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32) || "";
  return prefix || "admin";
}

/** Runs an async handler with the active incoming Request bound for Server Component auth lookups. */
export function runWithAccessRequest<T>(request: Request, fn: () => Promise<T>): Promise<T> {
  return accessRequestStorage.run(request, fn);
}

/** Resolves the singleton administrator row or provisions it idempotently on first Access sign-in. */
export async function resolveSingleAdmin(email: string): Promise<CurrentAdmin> {
  const db = getCloudflareEnv().DB;
  const existing = await db.prepare(`SELECT "id", "username" FROM "LocalAdmin" ORDER BY "createdAt" ASC LIMIT 1`)
    .first<{ id: string; username: string }>();
  if (existing) {
    return { id: existing.id, username: existing.username, email };
  }

  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const username = deriveUsername(email);
  await db.prepare(`
    INSERT INTO "LocalAdmin" ("id", "username", "passwordHash", "createdAt", "updatedAt", "lastLoginAt")
    SELECT ?, ?, 'cloudflare-access-managed', ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM "LocalAdmin")
  `).bind(id, username, now, now, now).run();

  const created = await db.prepare(`SELECT "id", "username" FROM "LocalAdmin" ORDER BY "createdAt" ASC LIMIT 1`)
    .first<{ id: string; username: string }>();
  if (!created) {
    throw new Error("Unable to resolve administrator record.");
  }
  return { id: created.id, username: created.username, email };
}

/** Authenticates a human administrator from a Cloudflare Access request and checks CSRF on mutations. */
export async function authorizeHumanAccessRequest(request: Request): Promise<HumanAuthCheckResult> {
  const result = await authenticateAccessRequest(request);
  if (!result.ok) return result;
  if (result.identity.kind !== "user") {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      error: "Human Cloudflare Access login required.",
    };
  }
  const csrf = assertAccessCsrf(request);
  if (!csrf.ok) return csrf;
  const admin = await resolveSingleAdmin(result.identity.email);
  return { ok: true, admin };
}

/** Returns the authenticated administrator for the provided request or null if unauthenticated. */
export async function adminFromAccessRequest(request: Request): Promise<CurrentAdmin | null> {
  const result = await authorizeHumanAccessRequest(request);
  return result.ok ? result.admin : null;
}

/** Returns the authenticated administrator within an active Worker/App Router request scope. */
export async function getCurrentAdmin(): Promise<CurrentAdmin | null> {
  const agent = agentStorage.getStore();
  if (agent) return agent;
  const activeRequest = accessRequestStorage.getStore();
  if (activeRequest) {
    return adminFromAccessRequest(activeRequest);
  }
  const incomingHeaders = await headers();
  const host = incomingHeaders.get("host")?.trim() || "localhost";
  const proto = host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https";
  const fallbackRequest = new Request(`${proto}://${host}/`, {
    method: "GET",
    headers: incomingHeaders,
  });
  return adminFromAccessRequest(fallbackRequest);
}

/** Initial local password setup is never required when Cloudflare Access manages authentication. */
export async function isSetupRequired(): Promise<boolean> {
  return false;
}
