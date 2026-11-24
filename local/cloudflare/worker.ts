import handler from "vinext/server/fetch-handler";
import { processYamlGenerationMessage } from "./yaml-delivery";
import { enqueueDueAutoUpdates, processAutoUpdateMessage } from "./auto-update-jobs";
import { processManualRefreshMessage } from "./manual-refresh";
import { processSourceImportMessage } from "./source-import-jobs";
import { fastYaml } from "./fast-yaml";
import {
  enqueueRuleCatalogRefresh,
  processRuleCatalogRefresh,
  processRuleCompose,
  processRuleListBatch,
  queueRuleCatalogRefresh,
} from "./rule-catalog";
import { guardSubscriptionMutation } from "./request-guards";
import { usageSnapshot } from "./usage";
import { assertAccessCsrf, authenticateAccessRequest, extractAccessToken } from "./access-auth";
import { authorizeHumanAccessRequest, runWithAccessRequest } from "./auth";
import { authenticateSubscriptionApiKey } from "../src/lib/subscription-api-keys";

type QueueMessage = { body: unknown; ack(): void; retry(): void };
type QueueBatch = { messages: QueueMessage[] };

const RETIRED_ROUTES = new Set([
  "/api/auth/login",
  "/api/auth/password",
  "/api/auth/totp",
  "/api/setup/admin",
  "/api/cron/update-rule-index",
  "/api/cron/update-subscriptions",
]);

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function isApiKeyEligibleSubscriptionRoute(method: string, pathname: string): boolean {
  if (method === "GET" && /^\/api\/subscriptions(?:\/(?:schema|[^/]+(?:\/refresh)?))?$/.test(pathname)) {
    return true;
  }
  if (method === "PUT" && /^\/api\/subscriptions\/[^/]+$/.test(pathname)) {
    return true;
  }
  return method === "POST" && /^\/api\/subscriptions\/[^/]+\/refresh$/.test(pathname);
}

function isBearerApiKeyHeader(authorization: string | null): boolean {
  return Boolean(authorization && /^Bearer\s+sbk_/i.test(authorization));
}

function clearAuthCookiesHeaders(request: Request): Headers {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", `subboost_local_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
  headers.append("Set-Cookie", `CF_Authorization=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
  return headers;
}

async function authorizeApiRequest(request: Request, pathname: string): Promise<Response | null> {
  if (pathname === "/api/health/live" || pathname === "/api/auth/me") {
    return null;
  }
  if (pathname === "/api/health/ready") {
    const auth = await authenticateAccessRequest(request);
    return auth.ok ? null : jsonResponse({ error: auth.error, code: auth.code }, auth.status);
  }
  if (isApiKeyEligibleSubscriptionRoute(request.method, pathname) && isBearerApiKeyHeader(request.headers.get("authorization"))) {
    if (extractAccessToken(request)) {
      const access = await authenticateAccessRequest(request);
      if (!access.ok) return jsonResponse({ error: access.error, code: access.code }, access.status);
      const csrf = assertAccessCsrf(request, access.identity.source);
      if (!csrf.ok) return jsonResponse({ error: csrf.error, code: csrf.code }, csrf.status);
    }
    const keyIdentity = await authenticateSubscriptionApiKey(request);
    if (!keyIdentity) return jsonResponse({ error: "Authentication required.", code: "UNAUTHORIZED" }, 401);
    if (request.method !== "GET" && keyIdentity.permission !== "write") {
      return jsonResponse({ error: "This API Key is read-only.", code: "FORBIDDEN" }, 403);
    }
    return null;
  }

  const human = await authorizeHumanAccessRequest(request);
  return human.ok ? null : jsonResponse({ error: human.error, code: human.code }, human.status);
}

const worker = {
  async fetch(request: Request, environment: unknown, context: unknown): Promise<Response> {
    const pathname = new URL(request.url).pathname;

    const yamlPath = /^\/(?:api\/subscriptions|sub)\/([^/]+)\/config\.yaml$/.exec(pathname);
    if (yamlPath && (request.method === "GET" || request.method === "HEAD")) {
      let token: string;
      try {
        token = decodeURIComponent(yamlPath[1]);
      } catch {
        return jsonResponse({ error: "Invalid subscription token encoding.", code: "BAD_REQUEST" }, 400);
      }
      const delivery = await fastYaml(request, token);
      return request.method === "HEAD" ? new Response(null, { status: delivery.status, headers: delivery.headers }) : delivery;
    }

    if (RETIRED_ROUTES.has(pathname)) {
      return jsonResponse({
        error: "This endpoint is disabled. Authentication and scheduled jobs are managed by Cloudflare.",
        code: "GONE",
      }, 410);
    }

    if (request.method === "POST" && pathname === "/api/auth/logout") {
      const source = extractAccessToken(request)?.source ?? "cookie";
      const csrf = assertAccessCsrf(request, source);
      if (!csrf.ok) return jsonResponse({ error: csrf.error, code: csrf.code }, csrf.status);
      return new Response(JSON.stringify({ success: true, logoutUrl: "/cdn-cgi/access/logout" }), {
        status: 200,
        headers: clearAuthCookiesHeaders(request),
      });
    }

    if (request.method === "GET" && pathname === "/api/usage") {
      return usageSnapshot(request);
    }

    if (request.method === "POST" && pathname === "/api/rules/refresh-background") {
      const human = await authorizeHumanAccessRequest(request);
      if (!human.ok) return jsonResponse({ error: human.error, code: human.code }, human.status);
      await queueRuleCatalogRefresh();
      return new Response(null, { status: 202 });
    }

    if (pathname.startsWith("/api/")) {
      const denied = await authorizeApiRequest(request, pathname);
      if (denied) return denied;
    }

    const guard = await guardSubscriptionMutation(request);
    if (guard) return guard;

    return runWithAccessRequest(request, () => handler.fetch(request, environment as never, context as never));
  },
  async queue(batch: QueueBatch): Promise<void> {
    for (const message of batch.messages) {
      try {
        if (message.body && typeof message.body === "object" && (message.body as { kind?: unknown }).kind === "auto-update") {
          await processAutoUpdateMessage(message.body);
        } else if (message.body && typeof message.body === "object" && (message.body as { kind?: unknown }).kind === "manual-refresh") {
          await processManualRefreshMessage(message.body);
        } else if (message.body && typeof message.body === "object" && (message.body as { kind?: unknown }).kind === "source-import") {
          await processSourceImportMessage(message.body);
        } else if (message.body && typeof message.body === "object" && (message.body as { kind?: unknown }).kind === "rule-index") {
          await processRuleCatalogRefresh();
        } else if (message.body && typeof message.body === "object" && (message.body as { kind?: unknown }).kind === "rule-list-batch") {
          await processRuleListBatch(message.body);
        } else if (message.body && typeof message.body === "object" && (message.body as { kind?: unknown }).kind === "rule-compose") {
          await processRuleCompose();
        } else {
          await processYamlGenerationMessage(message.body);
        }
        message.ack();
      } catch (error) {
        console.error("Background job failed", error);
        message.retry();
      }
    }
  },
  async scheduled(): Promise<void> {
    await enqueueDueAutoUpdates();
    await enqueueRuleCatalogRefresh();
  },
};

export default worker;
