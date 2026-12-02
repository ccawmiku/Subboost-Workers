import type { ParsedNode } from "../types/node";

export const INFORMATION_NODE_HOST = "subboost-information.invalid";
export const INFORMATION_NODE_PATH = "/information-only/";

const LEGACY_INFORMATION_SLOTS = {
  "00000000-0000-4000-8000-000000000001": "/traffic-only/huanayun",
  "00000000-0000-4000-8000-000000000002": "/traffic-only/azure",
} as const;

/** Recognize the transport shape after either Clash YAML or VLESS URI import. */
export function getInformationNodeId(node: ParsedNode): string | undefined {
  if (node.type !== "vless" || node.network !== "ws" || node.tls !== true || node.port !== 443) return;
  const { uuid, server, servername, "ws-opts": rawWs } = node;
  const ws = rawWs as { path?: unknown; headers?: { Host?: unknown; host?: unknown } } | undefined;
  if (typeof uuid !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uuid)) return;
  if (!server || servername !== server || (ws?.headers?.Host ?? ws?.headers?.host) !== server) return;
  if (server === INFORMATION_NODE_HOST && ws?.path === `${INFORMATION_NODE_PATH}${uuid}`) return uuid;
  if (Object.hasOwn(LEGACY_INFORMATION_SLOTS, uuid) && ws?.path === LEGACY_INFORMATION_SLOTS[uuid as keyof typeof LEGACY_INFORMATION_SLOTS]) return uuid;
}
