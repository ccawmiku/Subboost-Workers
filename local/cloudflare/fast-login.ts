import { env } from "cloudflare:workers";
import { SignJWT } from "jose";
import { authenticateLogin, invalidLoginMessage } from "./login-credentials";
import { consumeLocalRateLimit, getTrustedClientRateLimitKey, hashLocalRateLimitKey, resetLocalRateLimit } from "./rate-limit";

type Statement = {
  bind(...values: unknown[]): Statement;
  first<T>(): Promise<T | null>;
  run(): Promise<unknown>;
};
type Database = { prepare(sql: string): Statement };
const bindings = env as unknown as { DB: Database; JWT_SECRET: string };

const WINDOW_MS = 15 * 60_000;
const BODY_LIMIT = 64 * 1024;
const BODY_TIMEOUT_MS = 10_000;

function response(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function rateLimitResponse(retryAfterSeconds: number): Response {
  const denied = response({ error: "Too many login attempts. Try again later.", code: "RATE_LIMITED" }, 429);
  denied.headers.set("Retry-After", String(retryAfterSeconds));
  return denied;
}

type BodyReadError = "invalid" | "too_large" | "timeout" | "aborted";

async function readBody(request: Request): Promise<Record<string, unknown> | BodyReadError> {
  if (request.signal.aborted) return "aborted";
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > BODY_LIMIT) return "too_large";
  if (!request.body) return {};

  const reader = request.body.getReader();
  let interrupted: BodyReadError | undefined;
  let cancellation: Promise<void> | undefined;
  const cancel = (reason: BodyReadError) => {
    interrupted ??= reason;
    cancellation ??= reader.cancel().catch(() => {});
  };
  const onAbort = () => cancel("aborted");
  const timer = setTimeout(() => cancel("timeout"), BODY_TIMEOUT_MS);
  request.signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (interrupted) return interrupted;
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        cancel("too_large");
        return "too_large";
      }
      chunks.push(value);
    }
    if (size === 0) return {};
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : "invalid";
  } catch {
    return interrupted ?? "invalid";
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onAbort);
    if (cancellation) await cancellation;
    reader.releaseLock();
  }
}

export async function fastLogin(request: Request): Promise<Response> {
  const clientKey = getTrustedClientRateLimitKey(request);
  if (clientKey) {
    const client = await consumeLocalRateLimit("auth-login-client", clientKey, { limit: 30, windowMs: WINDOW_MS });
    if (!client.allowed) return rateLimitResponse(client.retryAfterSeconds);
  }

  const body = await readBody(request);
  if (body === "too_large") return response({ error: "Request body is too large.", code: "PAYLOAD_TOO_LARGE" }, 413);
  if (body === "timeout") return response({ error: "Request body timed out.", code: "BAD_REQUEST" }, 408);
  if (body === "aborted") return response({ error: "Request body was interrupted.", code: "BAD_REQUEST" }, 400);
  if (body === "invalid") return response({ error: "Invalid JSON body.", code: "BAD_REQUEST" }, 400);

  const password = typeof body.password === "string" ? body.password : "";
  if (!password) return response({ error: invalidLoginMessage, code: "UNAUTHORIZED" }, 401);
  const totpCode = typeof body.totpCode === "string" ? body.totpCode : "";
  const scope = clientKey ? "auth-login-client-username" : "auth-login-username";
  const accountKey = hashLocalRateLimitKey(clientKey ? clientKey + ":single-admin" : "single-admin");
  const account = await consumeLocalRateLimit(scope, accountKey, { limit: 8, windowMs: WINDOW_MS });
  if (!account.allowed) return rateLimitResponse(account.retryAfterSeconds);

  const admin = await authenticateLogin("", password, totpCode);
  if (!admin) return response({ error: invalidLoginMessage, code: "UNAUTHORIZED" }, 401);
  await resetLocalRateLimit(scope, accountKey);
  await bindings.DB.prepare(`UPDATE "LocalAdmin" SET "lastLoginAt" = ?, "updatedAt" = ? WHERE "id" = ?`)
    .bind(new Date().toISOString(), new Date().toISOString(), admin.id).run();

  if (!bindings.JWT_SECRET) throw new Error("JWT_SECRET is not configured");
  const version = await bindings.DB.prepare(`SELECT "authVersion" FROM "LocalAdmin" WHERE "id" = ?`)
    .bind(admin.id).first<{ authVersion: number }>();
  const token = await new SignJWT({ username: admin.username, authVersion: version?.authVersion ?? 0 })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(admin.id)
    .setIssuer("subboost-local")
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(new TextEncoder().encode(bindings.JWT_SECRET));
  const result = response({ success: true, user: admin }, 200);
  result.headers.set("Set-Cookie", `subboost_local_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${new URL(request.url).protocol === "https:" ? "; Secure" : ""}`);
  return result;
}
