import { MAX_SUBSCRIPTIONS, MAX_NODES_PER_SUBSCRIPTION } from "../src/lib/capacity";
import { authorizeHumanAccessRequest } from "./auth";
import { getCloudflareEnv } from "./env";

export async function usageSnapshot(request: Request): Promise<Response> {
  const auth = await authorizeHumanAccessRequest(request);
  if (!auth.ok) {
    return new Response(JSON.stringify({ error: auth.error, code: auth.code }), {
      status: auth.status,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  const db = getCloudflareEnv().DB;
  const [subscriptions, yaml, failures, imports, rules] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS count FROM "Subscription"`).first<{ count: number }>(),
    db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN "status" = 'ready' THEN 1 ELSE 0 END) AS ready, SUM(CASE WHEN "status" = 'error' THEN 1 ELSE 0 END) AS errors FROM "SubscriptionYamlCache"`).first<{ total: number; ready: number | null; errors: number | null }>(),
    db.prepare(`SELECT s."name", c."lastError", c."nextRetryAt" FROM "SubscriptionYamlCache" c JOIN "Subscription" s ON s."id" = c."subscriptionId" WHERE c."status" = 'error' LIMIT 20`).all<{ name: string; lastError: string | null; nextRetryAt: string | null }>(),
    db.prepare(`SELECT COUNT(*) AS pending FROM "SourceImportJob" WHERE "status" = 'pending'`).first<{ pending: number }>(),
    db.prepare(`SELECT COUNT(*) AS count FROM "RuleCatalogCache"`).first<{ count: number }>(),
  ]);
  return new Response(JSON.stringify({
    subscriptions: subscriptions?.count ?? 0,
    subscriptionLimit: MAX_SUBSCRIPTIONS,
    nodeLimit: MAX_NODES_PER_SUBSCRIPTION,
    yamlReady: yaml?.ready ?? 0,
    yamlErrors: yaml?.errors ?? 0,
    yamlFailures: failures.results ?? [],
    pendingImports: imports?.pending ?? 0,
    ruleCacheEntries: rules?.count ?? 0,
  }), {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
