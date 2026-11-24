import { buildSubscriptionResponseHeaders } from "@subboost/server-core/subscription";
import {
  getSubscriptionYamlForDelivery,
  getYamlGenerationFailure,
  touchSubscriptionAccessedAt,
} from "./yaml-delivery";
import { getTrustedClientRateLimitKey, hashLocalRateLimitKey, localRateLimitResponse } from "./rate-limit";
import { logError } from "./logger";

type ExecutionCtx = { waitUntil(promise: Promise<unknown>): void };

const MAX_ISOLATE_BUCKETS = 2000;
const isolateRateBuckets = new Map<string, { count: number; resetAt: number }>();

// Per-isolate sliding window avoids D1 write amplification on every YAML download; pair with Cloudflare WAF rate limiting.
function checkIsolateRateLimit(
  scope: string,
  key: string,
  limit: number,
  windowMs: number
): { allowed: boolean; retryAfterSeconds: number } {
  const now = Date.now();
  const bucketKey = `${scope}:${key}`;
  const existing = isolateRateBuckets.get(bucketKey);
  if (!existing || existing.resetAt <= now) {
    if (isolateRateBuckets.size >= MAX_ISOLATE_BUCKETS) {
      const oldest = isolateRateBuckets.keys().next().value;
      if (oldest !== undefined) isolateRateBuckets.delete(oldest);
    }
    isolateRateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  existing.count += 1;
  if (existing.count > limit) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

function failure(message: string, code: string, status: number): Response {
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export async function fastYaml(request: Request, token: string, ctx?: ExecutionCtx): Promise<Response> {
  const clientKey = getTrustedClientRateLimitKey(request);
  if (clientKey) {
    const limit = checkIsolateRateLimit("subscription-yaml-client", clientKey, 600, 60_000);
    if (!limit.allowed) return localRateLimitResponse("Too many subscription requests. Try again later.", limit.retryAfterSeconds);
  }
  const tokenLimit = checkIsolateRateLimit("subscription-yaml-token", hashLocalRateLimitKey(token), 120, 60_000);
  if (!tokenLimit.allowed) return localRateLimitResponse("Too many subscription requests. Try again later.", tokenLimit.retryAfterSeconds);

  const result = await getSubscriptionYamlForDelivery(token);
  if (result === "pending") {
    const failed = await getYamlGenerationFailure(token);
    const response = failed
      ? failure("Subscription YAML generation failed and will retry automatically.", "GENERATION_FAILED", 503)
      : failure("Subscription YAML is being prepared. Retry shortly.", "PREPARING", 503);
    response.headers.set("Retry-After", String(failed?.retryAfterSeconds ?? 3));
    return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
  }
  if (!result) {
    const missing = failure("Subscription YAML not found.", "NOT_FOUND", 404);
    return request.method === "HEAD" ? new Response(null, { status: 404, headers: missing.headers }) : missing;
  }

  if (request.method === "GET") {
    const touchPromise = touchSubscriptionAccessedAt(result.subscriptionId, result.lastAccessedAt).catch((error) => {
      logError("yaml_delivery.touch_access_failed", error, { subscriptionId: result.subscriptionId });
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(touchPromise);
    }
  }

  const headers = new Headers(
    buildSubscriptionResponseHeaders(result.name, result.subscriptionInfo, {
      cacheControl: "no-store",
      cacheExpirySeconds: result.cacheExpirySeconds,
      autoUpdateIntervalSeconds: result.autoUpdateIntervalSeconds,
      isAdmin: result.isAdmin,
    })
  );
  if (result.stale) headers.set("X-SubBoost-Stale", "1");
  return new Response(request.method === "HEAD" ? null : result.yaml, { headers });
}
