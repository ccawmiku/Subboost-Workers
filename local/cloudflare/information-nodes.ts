import { INFORMATION_NODE_HOST, INFORMATION_NODE_PATH } from "@subboost/core/subscription/information-node";
import {
  guardedInformation, INFORMATION_SUBSCRIPTION, InformationError, informationResponse, LIMITS,
  methodNotAllowed, tokenHash, type InformationFormat,
} from "./information-contract";

const DISPLAY_GROUP = "信息节点（不可连接）";

interface SubscriptionRow {
  mark_stale: number;
  name: string | null;
  uuid: string | null;
  expires_at: number | null;
}

export function informationProxy(name: string, uuid: string) {
  return {
    name,
    type: "vless",
    server: INFORMATION_NODE_HOST,
    port: 443,
    uuid,
    tls: true,
    udp: false,
    network: "ws",
    servername: INFORMATION_NODE_HOST,
    "ws-opts": { path: `${INFORMATION_NODE_PATH}${uuid}`, headers: { Host: INFORMATION_NODE_HOST } },
  };
}

function vlessLink(node: ReturnType<typeof informationProxy>): string {
  const query = new URLSearchParams({
    encryption: "none", security: "tls", type: "ws", sni: INFORMATION_NODE_HOST, host: INFORMATION_NODE_HOST, path: node["ws-opts"].path,
  });
  return `vless://${node.uuid}@${INFORMATION_NODE_HOST}:443?${query}#${encodeURIComponent(node.name)}`;
}

export async function renderInformationSubscription(
  db: D1Database, id: string, format: InformationFormat, method: string, hash: string | null, preview = false,
): Promise<Response> {
  const rows = await db.prepare(`
    SELECT sub.mark_stale, n.name, n.uuid, n.observed_at + s.ttl_seconds * 1000 AS expires_at
    FROM InformationSubscription sub
    LEFT JOIN InformationSubscriptionEntry e ON e.subscription_id = sub.id
    LEFT JOIN InformationSource s ON s.id = e.source_id AND s.enabled = 1
    LEFT JOIN InformationNode n ON n.source_id = s.id AND (e.node_id IS NULL OR n.id = e.node_id) AND n.deleted_at IS NULL
    WHERE sub.id = ?1 AND (?3 = 1 OR sub.token_hash = ?2)
    ORDER BY e.position, n.position, n.created_at, n.id
  `).bind(id, hash, Number(preview)).all<SubscriptionRow>();

  if (rows.results.length === 0) {
    throw new InformationError(preview ? 404 : 401, preview ? "NOT_FOUND" : "INVALID_TOKEN", preview ? "Subscription not found." : "Invalid subscription credential.");
  }

  const now = Date.now();
  const nodes = [];
  const seen = new Set<string>();
  const names = new Set<string>();
  const originalNames = new Set<string>();
  let stale = false;
  for (const row of rows.results) {
    if (row.name === null || row.uuid === null || row.expires_at === null || seen.has(row.uuid)) continue;
    if (nodes.length >= LIMITS.outputNodes) {
      throw new InformationError(409, "OUTPUT_LIMIT", "Select at most 120 output nodes.");
    }
    seen.add(row.uuid);
    const expired = row.expires_at <= now;
    stale ||= expired;
    const name = expired && row.mark_stale ? `${row.name} [已过期]` : row.name;
    originalNames.add(name);
    nodes.push(informationProxy(name, row.uuid));
  }

  for (const node of nodes) {
    if (names.has(node.name)) {
      node.name += ` [${node.uuid}]`;
      while (originalNames.has(node.name)) node.name += " ·";
    }
    names.add(node.name);
  }

  let displayGroup = DISPLAY_GROUP;
  while (names.has(displayGroup)) displayGroup += " ·";
  const body = format === "vless" ? btoa(nodes.map(vlessLink).join("\n"))
    : format === "config" ? JSON.stringify({
      proxies: nodes,
      "proxy-groups": nodes.length ? [{ name: displayGroup, type: "select", proxies: nodes.map(({ name }) => name) }] : [],
      rules: ["MATCH,REJECT"],
    })
    : JSON.stringify({ proxies: nodes });

  return informationResponse(method === "HEAD" ? null : preview ? JSON.stringify({ proxies: nodes }, null, 2) : body, 200, {
    "Content-Type": format === "vless" ? "text/plain; charset=utf-8" : "application/yaml; charset=utf-8",
    "profile-update-interval": "6",
    "X-Information-Stale": stale ? "1" : "0",
  });
}

export function serveInformationSubscription(request: Request, db: D1Database): Promise<Response> {
  return guardedInformation(async () => {
    const url = new URL(request.url);
    const match = INFORMATION_SUBSCRIPTION.exec(url.pathname);
    if (!match) throw new InformationError(404, "NOT_FOUND", "Unknown subscription route.");
    if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET, HEAD");
    const keys = url.searchParams.getAll("key");
    const hash = keys.length === 1 ? await tokenHash(keys[0]) : null;
    if (!hash) throw new InformationError(401, "INVALID_TOKEN", "Invalid subscription credential.");
    return renderInformationSubscription(db, match[1], match[2] as InformationFormat, request.method, hash);
  });
}
