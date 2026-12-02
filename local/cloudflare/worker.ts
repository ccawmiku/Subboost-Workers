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
import { assertAccessCsrf, authenticateAccessRequest } from "./access-auth";
import { authorizeHumanAccessRequest, runWithAccessRequest } from "./auth";
import { logError, logInfo } from "./logger";
import { serveInformationAdmin } from "./information-admin";
import { INFORMATION_ADMIN, INFORMATION_ONLY, INFORMATION_PAGE, INFORMATION_PREFIX, INFORMATION_REPORT, INFORMATION_SUBSCRIPTION, informationJson, informationResponse } from "./information-contract";
import { serveInformationSubscription } from "./information-nodes";
import { serveInformationReport } from "./information-report";
import type { CloudflareEnv } from "./env";
import { authenticateSubscriptionApiKey } from "../src/lib/subscription-api-keys";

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
    const access = await authenticateAccessRequest(request);
    if (!access.ok) return jsonResponse({ error: access.error, code: access.code }, access.status);
    if (access.identity.kind === "user" || access.identity.source === "cookie") {
      const csrf = assertAccessCsrf(request);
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
  async fetch(request: Request, environment: CloudflareEnv, context: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    const yamlPath = /^\/(?:api\/subscriptions|sub)\/([^/]+)\/config\.yaml$/.exec(pathname);
    try {
      if (INFORMATION_ONLY.test(pathname)) {
        return informationResponse(request.method === "HEAD" ? null : "Information nodes do not accept connections.", 410, {
          "Content-Type": "text/plain; charset=utf-8",
        });
      }
      if (pathname === INFORMATION_PREFIX || pathname.startsWith(`${INFORMATION_PREFIX}/`)) {
        const report = INFORMATION_REPORT.exec(pathname);
        if (report) return serveInformationReport(request, environment.DB, report[1]);
        if (INFORMATION_SUBSCRIPTION.test(pathname)) return serveInformationSubscription(request, environment.DB);
        if (pathname === INFORMATION_ADMIN || pathname.startsWith(`${INFORMATION_ADMIN}/`)) {
          const denied = await authorizeApiRequest(request, pathname);
          if (denied) return denied;
          return serveInformationAdmin(request, environment.DB, environment);
        }
        return informationJson({ error: "Information route not found.", code: "NOT_FOUND" }, 404);
      }
      if (pathname === INFORMATION_PAGE) {
        const denied = await authorizeApiRequest(request, pathname);
        if (denied) return denied;
      }
      if (yamlPath && (request.method === "GET" || request.method === "HEAD")) {
        let token: string;
        try {
          token = decodeURIComponent(yamlPath[1]);
        } catch {
          return jsonResponse({ error: "Invalid subscription token encoding.", code: "BAD_REQUEST" }, 400);
        }
        return await fastYaml(request, token, context);
      }

      if (RETIRED_ROUTES.has(pathname)) {
        return jsonResponse({
          error: "This endpoint is disabled. Authentication and scheduled jobs are managed by Cloudflare.",
          code: "GONE",
        }, 410);
      }

      if (request.method === "POST" && pathname === "/api/auth/logout") {
        const csrf = assertAccessCsrf(request);
        if (!csrf.ok) return jsonResponse({ error: csrf.error, code: csrf.code }, csrf.status);
        return new Response(JSON.stringify({ success: true, logoutUrl: "/cdn-cgi/access/logout" }), {
          status: 200,
          headers: clearAuthCookiesHeaders(request),
        });
      }

      if (request.method === "GET" && pathname === "/api/usage") {
        return await usageSnapshot(request);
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

      return await runWithAccessRequest(request, () => handler.fetch(request, environment as never, context as never));
    } catch (error) {
      if (!yamlPath) {
        logError("worker.fetch.unhandled", error instanceof Error ? error.name : "Unknown error", {
          method: request.method,
          route: pathname.startsWith("/api/") ? "api" : "page",
        });
      }
      return jsonResponse({ error: "Internal server error", code: "INTERNAL_ERROR" }, 500);
    }
  },
  async queue(batch: MessageBatch): Promise<void> {
    for (const message of batch.messages) {
      const kind = message.body && typeof message.body === "object"
        ? String((message.body as { kind?: unknown }).kind ?? "yaml")
        : "unknown";
      try {
        if (kind === "auto-update") {
          await processAutoUpdateMessage(message.body);
        } else if (kind === "manual-refresh") {
          await processManualRefreshMessage(message.body);
        } else if (kind === "source-import") {
          await processSourceImportMessage(message.body);
        } else if (kind === "rule-index") {
          await processRuleCatalogRefresh();
        } else if (kind === "rule-list-batch") {
          await processRuleListBatch(message.body);
        } else if (kind === "rule-compose") {
          await processRuleCompose();
        } else {
          await processYamlGenerationMessage(message.body);
        }
        message.ack();
      } catch (error) {
        logError("worker.queue.job_failed", error, { kind });
        message.retry();
      }
    }
  },
  async scheduled(_controller?: ScheduledController, _environment?: CloudflareEnv, _context?: ExecutionContext): Promise<void> {
    try {
      const enqueuedSubscriptions = await enqueueDueAutoUpdates();
      await enqueueRuleCatalogRefresh();
      logInfo("worker.scheduled.completed", { enqueuedSubscriptions });
    } catch (error) {
      logError("worker.scheduled.failed", error);
      throw error;
    }
  },
};

export default worker;
