import {
  booleanValue, boundedInteger, cleanText, guardedInformation, INFORMATION_ADMIN, INFORMATION_FORMATS,
  INFORMATION_NODE_ID, INFORMATION_RESOURCE_ID, InformationError, informationJson, invalid, LIMITS, methodNotAllowed,
  newToken, objectWith, readInformationBody, tokenHash,
} from "./information-contract";
import { renderInformationSubscription } from "./information-nodes";
import { importInformationNodes } from "./information-report";

type OriginSettings = { APP_URL?: string; PUBLIC_SUBSCRIPTION_ORIGIN?: string };
type Entry = { sourceId: string; nodeId?: string };

function configuredOrigin(value: string | undefined, fallback: string): string {
  if (value) {
    try {
      const url = new URL(value);
      if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.origin;
    } catch { /* Use the current origin if configuration is invalid. */ }
  }
  return fallback;
}

function originSettings(request: Request, settings: OriginSettings) {
  const reportOrigin = configuredOrigin(settings.APP_URL, new URL(request.url).origin);
  return { reportOrigin, origin: configuredOrigin(settings.PUBLIC_SUBSCRIPTION_ORIGIN, reportOrigin) };
}

function missing(entity: string): never {
  throw new InformationError(404, "NOT_FOUND", `${entity} not found.`);
}

function cap(entity: string): never {
  throw new InformationError(409, "RESOURCE_LIMIT", `Maximum number of information ${entity} reached.`);
}

function changed(result: D1Result, entity: string): Response {
  if (!result.meta.changes) return missing(entity);
  return informationJson({});
}

async function dashboard(db: D1Database, origins: ReturnType<typeof originSettings>): Promise<Response> {
  type NodeRow = { sourceId: string; id: string; name: string; position: number; createdAt: number; observedAt: number;
    reportedAt: number; statusChangedAt: number; expiresAt: number };
  type SourceRow = { id: string; enabled: number; hasToken: number };
  type SubscriptionRow = { id: string; hasToken: number; markStale: number };
  type EntryRow = { subscriptionId: string; sourceId: string; nodeId: string | null };
  const [sources, nodes, subscriptions, entries] = await db.batch([
    db.prepare(`SELECT id, name, note, enabled, ttl_seconds AS ttlSeconds, (token_hash IS NOT NULL) AS hasToken,
      last_report_at AS lastReportAt, last_success_at AS lastSuccessAt, last_report_status AS lastReportStatus
      FROM InformationSource ORDER BY name, id`),
    db.prepare(`SELECT n.source_id AS sourceId, n.id, n.name, n.position, n.created_at AS createdAt, n.observed_at AS observedAt,
      n.reported_at AS reportedAt, n.status_changed_at AS statusChangedAt, n.observed_at + s.ttl_seconds * 1000 AS expiresAt
      FROM InformationNode n JOIN InformationSource s ON s.id = n.source_id WHERE n.deleted_at IS NULL
      ORDER BY n.position, n.created_at, n.id`),
    db.prepare(`SELECT id, name, mark_stale AS markStale, (token_hash IS NOT NULL) AS hasToken
      FROM InformationSubscription ORDER BY name, id`),
    db.prepare(`SELECT subscription_id AS subscriptionId, source_id AS sourceId, node_id AS nodeId
      FROM InformationSubscriptionEntry ORDER BY subscription_id, position`),
  ]);
  const now = Date.now();
  const nodesBySource = new Map<string, object[]>();
  for (const { sourceId, expiresAt, ...node } of nodes.results as NodeRow[]) {
    const stale = expiresAt <= now;
    const list = nodesBySource.get(sourceId) ?? [];
    list.push({ ...node, stale, statusChangedAt: stale ? Math.max(node.statusChangedAt, expiresAt) : node.statusChangedAt });
    nodesBySource.set(sourceId, list);
  }
  const entriesBySubscription = new Map<string, Entry[]>();
  for (const entry of entries.results as EntryRow[]) {
    const list = entriesBySubscription.get(entry.subscriptionId) ?? [];
    list.push(entry.nodeId === null ? { sourceId: entry.sourceId } : { sourceId: entry.sourceId, nodeId: entry.nodeId });
    entriesBySubscription.set(entry.subscriptionId, list);
  }
  return informationJson({
    ...origins,
    sources: (sources.results as SourceRow[]).map((row) => ({
      ...row, enabled: Boolean(row.enabled), hasToken: Boolean(row.hasToken), nodes: nodesBySource.get(row.id) ?? [],
    })),
    subscriptions: (subscriptions.results as SubscriptionRow[]).map((row) => ({
      ...row, markStale: Boolean(row.markStale), hasToken: Boolean(row.hasToken), entries: entriesBySubscription.get(row.id) ?? [],
    })),
  });
}

async function sourceFields(request: Request) {
  const body = objectWith(await readInformationBody(request), ["name", "note", "enabled", "ttlSeconds"]);
  return [
    cleanText(body.name, 120), cleanText(body.note, 500, true), Number(booleanValue(body.enabled)),
    boundedInteger(body.ttlSeconds, LIMITS.ttlMin, LIMITS.ttlMax),
  ] as const;
}

async function manageSource(request: Request, db: D1Database, id: string | undefined): Promise<Response> {
  if (!id) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const fields = await sourceFields(request);
    const id = crypto.randomUUID();
    const result = await db.prepare(`
      INSERT INTO InformationSource (id, name, note, enabled, ttl_seconds)
      SELECT ?, ?, ?, ?, ? WHERE (SELECT count(*) FROM InformationSource) < ?
    `).bind(id, ...fields, LIMITS.sources).run();
    if (!result.meta.changes) return cap("sources");
    return informationJson({ id }, 201);
  }
  if (request.method === "DELETE") {
    return changed(await db.prepare("DELETE FROM InformationSource WHERE id = ?").bind(id).run(), "Source");
  }
  if (request.method !== "PATCH") return methodNotAllowed("PATCH, DELETE");
  const [name, note, enabled, ttl] = await sourceFields(request);
  const now = Date.now();
  const [, source] = await db.batch([
    db.prepare(`
      UPDATE InformationNode SET status_changed_at = ?4
      WHERE source_id = ?1 AND deleted_at IS NULL AND EXISTS (
        SELECT 1 FROM InformationSource s WHERE s.id = ?1 AND (
          s.enabled <> ?2 OR (observed_at + s.ttl_seconds * 1000 <= ?4) <> (observed_at + ?3 * 1000 <= ?4)
        )
      )
    `).bind(id, enabled, ttl, now),
    db.prepare("UPDATE InformationSource SET name = ?, note = ?, enabled = ?, ttl_seconds = ? WHERE id = ?")
      .bind(name, note, enabled, ttl, id),
  ]);
  return changed(source, "Source");
}

async function manageNode(request: Request, db: D1Database, sourceId: string, nodeId: string): Promise<Response> {
  if (request.method === "DELETE") {
    const now = Date.now();
    const result = await db.prepare(`
      UPDATE InformationNode SET deleted_at = ?3, status_changed_at = ?3, observed_at = max(observed_at, ?3)
      WHERE source_id = ?1 AND id = ?2 AND deleted_at IS NULL
    `).bind(sourceId, nodeId, now).run();
    return changed(result, "Node");
  }
  if (request.method !== "PATCH") return methodNotAllowed("PATCH, DELETE");
  const body = objectWith(await readInformationBody(request), ["position"]);
  const position = boundedInteger(body.position, 0, 9999);
  return changed(await db.prepare(`
    UPDATE InformationNode SET position = ? WHERE source_id = ? AND id = ? AND deleted_at IS NULL
  `).bind(position, sourceId, nodeId).run(), "Node");
}

async function subscriptionFields(request: Request, db: D1Database) {
  const body = objectWith(await readInformationBody(request), ["name", "markStale", "entries"]);
  const name = cleanText(body.name, 120);
  const markStale = Number(booleanValue(body.markStale));
  if (!Array.isArray(body.entries) || body.entries.length > LIMITS.entries) return invalid("Provide at most 80 subscription entries.");
  const seen = new Set<string>();
  const entries = body.entries.map((value: unknown): Entry => {
    const { sourceId, nodeId } = objectWith(value, ["sourceId"], ["nodeId"]);
    if (typeof sourceId !== "string" || !INFORMATION_RESOURCE_ID.test(sourceId) ||
        (nodeId !== undefined && (typeof nodeId !== "string" || !INFORMATION_NODE_ID.test(nodeId)))) return invalid("Invalid subscription entry.");
    const key = `${sourceId}:${nodeId ?? ""}`;
    if (seen.has(key)) return invalid("Duplicate subscription entry.");
    seen.add(key);
    return nodeId === undefined ? { sourceId } : { sourceId, nodeId };
  });
  const data = JSON.stringify(entries);
  const invalidEntry = await db.prepare(`
    SELECT 1 FROM json_each(?1) e
    WHERE NOT EXISTS (SELECT 1 FROM InformationSource WHERE id = json_extract(e.value, '$.sourceId'))
      OR (json_extract(e.value, '$.nodeId') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM InformationNode
        WHERE source_id = json_extract(e.value, '$.sourceId') AND id = json_extract(e.value, '$.nodeId')
      ))
    LIMIT 1
  `).bind(data).first();
  if (invalidEntry) return invalid("Subscription references an unknown source or node.");
  return { name, markStale, data };
}

async function manageSubscription(request: Request, db: D1Database, id: string | undefined): Promise<Response> {
  if (id && request.method === "DELETE") {
    return changed(await db.prepare("DELETE FROM InformationSubscription WHERE id = ?").bind(id).run(), "Subscription");
  }
  if (request.method !== (id ? "PATCH" : "POST")) return methodNotAllowed(id ? "PATCH, DELETE" : "POST");
  const { name, markStale, data } = await subscriptionFields(request, db);
  const subscriptionId = id ?? crypto.randomUUID();
  const upsert = id
    ? db.prepare("UPDATE InformationSubscription SET name = ?, mark_stale = ? WHERE id = ?").bind(name, markStale, id)
    : db.prepare(`INSERT INTO InformationSubscription (name, mark_stale, id)
      SELECT ?, ?, ? WHERE (SELECT count(*) FROM InformationSubscription) < ?`).bind(name, markStale, subscriptionId, LIMITS.subscriptions);
  const [result] = await db.batch([
    upsert,
    db.prepare("DELETE FROM InformationSubscriptionEntry WHERE subscription_id = ?").bind(subscriptionId),
    db.prepare(`INSERT INTO InformationSubscriptionEntry (subscription_id, position, source_id, node_id)
      SELECT sub.id, e.key, json_extract(e.value, '$.sourceId'), json_extract(e.value, '$.nodeId')
      FROM json_each(?) e JOIN InformationSubscription sub ON sub.id = ?`).bind(data, subscriptionId),
  ]);
  if (!result.meta.changes) return id ? missing("Subscription") : cap("subscriptions");
  return informationJson({ id: subscriptionId }, id ? 200 : 201);
}

async function manageToken(request: Request, db: D1Database, id: string, kind: "sources" | "subscriptions", origin: string): Promise<Response> {
  if (request.method !== "POST" && request.method !== "DELETE") return methodNotAllowed("POST, DELETE");
  const token = request.method === "POST" ? newToken() : null;
  const query = kind === "sources" ? "UPDATE InformationSource SET token_hash = ? WHERE id = ?"
    : "UPDATE InformationSubscription SET token_hash = ? WHERE id = ?";
  const result = await db.prepare(query).bind(await tokenHash(token), id).run();
  if (!result.meta.changes) return missing("Resource");
  if (!token) return informationJson({});
  if (kind === "sources") return informationJson({ token });
  const urls = Object.fromEntries(INFORMATION_FORMATS.map((format) => [
    format, `${origin}/api/information/v1/subscriptions/${id}/${format}?key=${token}`,
  ]));
  return informationJson({ token, urls });
}

export function serveInformationAdmin(request: Request, db: D1Database, settings: OriginSettings): Promise<Response> {
  return guardedInformation(async () => {
    const pathname = new URL(request.url).pathname;
    const parts = pathname === INFORMATION_ADMIN ? [] : pathname.slice(INFORMATION_ADMIN.length + 1).split("/");
    const origins = originSettings(request, settings);
    if (!parts.length) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return dashboard(db, origins);
    }
    const [kind, id, operation, nodeId] = parts;
    if ((kind !== "sources" && kind !== "subscriptions") || (id !== undefined && !INFORMATION_RESOURCE_ID.test(id))) return missing("Route");
    if (parts.length <= 2) return kind === "sources" ? manageSource(request, db, id) : manageSubscription(request, db, id);
    if (parts.length === 3) {
      if (operation === "token") return manageToken(request, db, id, kind, origins.origin);
      if (kind === "subscriptions" && operation === "preview") {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return renderInformationSubscription(db, id, "provider", request.method, null, true);
      }
      if (kind === "sources" && operation === "import") {
        if (request.method !== "POST") return methodNotAllowed("POST");
        return importInformationNodes(request, db, id);
      }
      if (kind === "sources" && operation === "cleanup") {
        if (request.method !== "POST") return methodNotAllowed("POST");
        const cutoff = Date.now() - LIMITS.maxAge;
        const [, result] = await db.batch([
          db.prepare(`DELETE FROM InformationSubscriptionEntry
            WHERE source_id = ?1 AND node_id IN (
              SELECT id FROM InformationNode WHERE source_id = ?1 AND deleted_at IS NOT NULL AND observed_at < ?2
            )`).bind(id, cutoff),
          db.prepare("DELETE FROM InformationNode WHERE source_id = ? AND deleted_at IS NOT NULL AND observed_at < ?")
            .bind(id, cutoff),
        ]);
        return informationJson({ deleted: result.meta.changes });
      }
    }
    if (kind === "sources" && parts.length === 4 && operation === "nodes" && INFORMATION_NODE_ID.test(nodeId)) {
      return manageNode(request, db, id, nodeId);
    }
    return missing("Route");
  });
}
