import {
  boundedInteger, cleanText, guardedInformation, INFORMATION_NODE_ID, InformationError, informationJson, invalid,
  LEGACY_IDENTITIES, LIMITS, methodNotAllowed, nodeUuid, objectWith, readInformationBody, tokenHash, type LegacySlot,
} from "./information-contract";

const INPUT = `
  WITH input AS (
    SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.name') AS name,
      json_extract(value, '$.observedAt') AS observed_at, json_extract(value, '$.uuid') AS uuid,
      json_extract(value, '$.legacySlot') AS legacy_slot
    FROM json_each(?1)
  )
`;

const REPORT_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  stale_report: { status: 409, code: "STALE_REPORT", message: "A node already has a newer or conflicting sample." },
  node_limit: { status: 409, code: "NODE_LIMIT", message: "This source has reached its node limit." },
  identity_conflict: { status: 409, code: "IDENTITY_CONFLICT", message: "This legacy identity is already assigned." },
};

function unauthorized(): never {
  throw new InformationError(401, "INVALID_TOKEN", "Invalid report credential or disabled source.", { "WWW-Authenticate": "Bearer" });
}

async function parseNodes(request: Request, sourceId: string, now: number, migration: boolean) {
  const { nodes } = objectWith(await readInformationBody(request), ["nodes"]);
  if (!Array.isArray(nodes) || !nodes.length) return invalid("Provide at least one node.");
  if (nodes.length > LIMITS.batch) throw new InformationError(413, "BATCH_LIMIT", "At most 20 nodes per report.");
  const seen = new Set<string>();
  return Promise.all(nodes.map(async (entry: unknown) => {
    const { id, name, observedAt, legacySlot } = objectWith(entry, ["id", "name", "observedAt"], migration ? ["legacySlot"] : []);
    if (typeof id !== "string" || !INFORMATION_NODE_ID.test(id) || seen.has(id)) return invalid("Invalid or duplicate node ID.");
    seen.add(id);
    const label = cleanText(name, 120);
    if (/^(DIRECT|REJECT|REJECT-DROP|PASS|COMPATIBLE|GLOBAL)$/i.test(label)) return invalid("Reserved node name.");
    const observed = boundedInteger(observedAt, 1, now + LIMITS.clockSkew);
    if (!migration && observed < now - LIMITS.maxAge) {
      throw new InformationError(409, "STALE_REPORT", "A live sample cannot be older than 48 hours.");
    }
    if (legacySlot !== undefined && (legacySlot !== id || !Object.hasOwn(LEGACY_IDENTITIES, id))) return invalid("Invalid legacy identity.");
    return { id, name: label, observedAt: observed,
      uuid: legacySlot === undefined ? await nodeUuid(sourceId, id) : LEGACY_IDENTITIES[legacySlot as LegacySlot],
      legacySlot: legacySlot ?? null };
  }));
}

async function spendReportSlot(db: D1Database, sourceId: string, hash: string, now: number): Promise<void> {
  const minute = Math.floor(now / 60_000);
  const day = Math.floor(now / 86_400_000);
  const result = await db.prepare(`
    UPDATE InformationSource
    SET minute_count = CASE WHEN minute_bucket = ?3 THEN minute_count + 1 ELSE 1 END,
        minute_bucket = ?3, day_count = CASE WHEN day_bucket = ?4 THEN day_count + 1 ELSE 1 END, day_bucket = ?4
    WHERE id = ?1 AND token_hash = ?2 AND enabled = 1
      AND (minute_bucket < ?3 OR (minute_bucket = ?3 AND minute_count < ?5))
      AND (day_bucket < ?4 OR (day_bucket = ?4 AND day_count < ?6))
  `).bind(sourceId, hash, minute, day, LIMITS.perMinute, LIMITS.perDay).run();
  if (result.meta.changes) return;
  const state = await db.prepare(`
    SELECT day_bucket, day_count FROM InformationSource WHERE id = ?1 AND token_hash = ?2 AND enabled = 1
  `).bind(sourceId, hash).first<{ day_bucket: number; day_count: number }>();
  if (!state) return unauthorized();
  await db.prepare(`
    UPDATE InformationSource SET last_report_at = ?3, last_report_status = 'rate_limited'
    WHERE id = ?1 AND token_hash = ?2 AND enabled = 1
      AND COALESCE(last_report_at, 0) <= ?3 AND last_report_status IS NOT 'rate_limited'
  `).bind(sourceId, hash, now).run();
  const retry = state.day_bucket === day && state.day_count >= LIMITS.perDay ? (day + 1) * 86_400_000 : (minute + 1) * 60_000;
  throw new InformationError(429, "RATE_LIMITED", "Report limit reached.", { "Retry-After": String(Math.ceil((retry - now) / 1000)) });
}

async function recordInvalidReport(db: D1Database, sourceId: string, hash: string, status: string) {
  await db.prepare(`
    UPDATE InformationSource SET last_report_at = ?3, last_report_status = ?4
    WHERE id = ?1 AND token_hash = ?2 AND enabled = 1 AND COALESCE(last_report_at, 0) <= ?3
  `).bind(sourceId, hash, Date.now(), status).run();
}

async function saveNodes(
  db: D1Database, sourceId: string, hash: string | null,
  nodes: Awaited<ReturnType<typeof parseNodes>>, now: number,
): Promise<Response> {
  const input = JSON.stringify(nodes);
  const nonce = crypto.randomUUID();
  // D1 executes the decision, upsert and success timestamp in one transaction.
  // The nonce scopes subsequent statements to the successful authorization and decision above.
  const [decision, writes] = await db.batch<{ last_report_status: string }>([
    db.prepare(`${INPUT}
      UPDATE InformationSource
      SET report_nonce = ?3, last_report_at = max(?4, COALESCE(last_report_at, 0)),
        last_report_status = CASE
          WHEN EXISTS (
            SELECT 1 FROM input JOIN InformationNode n
              ON n.source_id = ?2 AND n.id = input.id
            WHERE input.observed_at < n.observed_at OR
              (input.observed_at = n.observed_at AND (input.name <> n.name OR n.deleted_at IS NOT NULL))
          ) THEN 'stale_report'
          WHEN EXISTS (
            SELECT 1 FROM input JOIN InformationNode n ON
              (n.uuid = input.uuid AND (n.source_id <> ?2 OR n.id <> input.id)) OR
              (n.source_id = ?2 AND n.id = input.id AND n.uuid <> input.uuid AND input.legacy_slot IS NOT NULL)
          ) THEN 'identity_conflict'
          WHEN (SELECT count(*) FROM InformationNode WHERE source_id = ?2) +
            (SELECT count(*) FROM input WHERE NOT EXISTS (
              SELECT 1 FROM InformationNode n WHERE n.source_id = ?2 AND n.id = input.id
            )) > ?6 THEN 'node_limit'
          ELSE 'ok' END
      WHERE id = ?2 AND (?5 IS NULL OR (token_hash = ?5 AND enabled = 1))
      RETURNING last_report_status
    `).bind(input, sourceId, nonce, now, hash, LIMITS.nodesPerSource),
    db.prepare(`${INPUT}
      INSERT INTO InformationNode (source_id, id, uuid, name, created_at, observed_at, reported_at, status_changed_at)
      SELECT s.id, input.id, input.uuid, input.name, ?4, input.observed_at, ?4, ?4
      FROM input JOIN InformationSource s ON s.id = ?2 AND s.report_nonce = ?3 AND s.last_report_status = 'ok'
      WHERE 1
      ON CONFLICT(source_id, id) DO UPDATE SET
        name = excluded.name, observed_at = excluded.observed_at, reported_at = excluded.reported_at,
        status_changed_at = CASE WHEN InformationNode.deleted_at IS NOT NULL OR
          (InformationNode.observed_at + (SELECT ttl_seconds FROM InformationSource WHERE id = ?2) * 1000 <= ?4)
          <> (excluded.observed_at + (SELECT ttl_seconds FROM InformationSource WHERE id = ?2) * 1000 <= ?4)
          THEN ?4 ELSE InformationNode.status_changed_at END,
        deleted_at = NULL
      WHERE excluded.observed_at > InformationNode.observed_at
    `).bind(input, sourceId, nonce, now),
    db.prepare(`
      UPDATE InformationSource SET last_success_at = max(?3, COALESCE(last_success_at, 0))
      WHERE id = ?1 AND report_nonce = ?2 AND last_report_status = 'ok'
    `).bind(sourceId, nonce, now),
  ]);
  const status = decision.results[0]?.last_report_status;
  if (!status) {
    if (hash) return unauthorized();
    throw new InformationError(404, "NOT_FOUND", "Source not found.");
  }
  if (status !== "ok") {
    const error = REPORT_ERRORS[status];
    throw new InformationError(error.status, error.code, error.message);
  }
  const updated = writes.meta.changes ?? 0;
  return informationJson({ updated, unchanged: nodes.length - updated, reportedAt: now });
}

export function serveInformationReport(request: Request, db: D1Database, sourceId: string): Promise<Response> {
  return guardedInformation(async () => {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const bearer = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.get("Authorization") ?? "");
    const hash = await tokenHash(bearer?.[1]);
    if (!hash) return unauthorized();
    const now = Date.now();
    await spendReportSlot(db, sourceId, hash, now);
    let nodes;
    try {
      nodes = await parseNodes(request, sourceId, now, false);
    } catch (error) {
      if (error instanceof InformationError) {
        await recordInvalidReport(db, sourceId, hash, error.code === "STALE_REPORT" ? "stale_report" : "invalid_request");
      }
      throw error;
    }
    return saveNodes(db, sourceId, hash, nodes, Date.now());
  });
}

export async function importInformationNodes(request: Request, db: D1Database, sourceId: string): Promise<Response> {
  const nodes = await parseNodes(request, sourceId, Date.now(), true);
  return saveNodes(db, sourceId, null, nodes, Date.now());
}
