import { MAX_SUBSCRIPTIONS } from "../src/lib/capacity";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";

export const INFORMATION_PREFIX = "/api/information";
export const INFORMATION_REPORT = new RegExp(`^${INFORMATION_PREFIX}/v1/report/(${UUID})$`);
export const INFORMATION_SUBSCRIPTION = new RegExp(`^${INFORMATION_PREFIX}/v1/subscriptions/(${UUID})/(provider|config|vless)$`);
export const INFORMATION_ONLY = /^\/information-only(?:\/|$)/;
export const INFORMATION_ADMIN = `${INFORMATION_PREFIX}/admin`;
export const INFORMATION_PAGE = "/dashboard/information-nodes";
export const INFORMATION_NODE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const INFORMATION_RESOURCE_ID = new RegExp(`^${UUID}$`);
const INFORMATION_ADMIN_KEY_READ = new RegExp(`^${INFORMATION_ADMIN}(?:/subscriptions/${UUID}/preview)?$`);
const INFORMATION_ADMIN_KEY_CREATE = new RegExp(
  `^${INFORMATION_ADMIN}/(?:(?:sources|subscriptions)|(?:sources|subscriptions)/${UUID}/token|sources/${UUID}/import)$`,
);
const INFORMATION_ADMIN_KEY_EDIT = new RegExp(
  `^${INFORMATION_ADMIN}/(?:(?:sources|subscriptions)/${UUID}|sources/${UUID}/nodes/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$`,
);

export function isInformationAdminApiKeyRoute(method: string, pathname: string): boolean {
  if (method === "GET") return INFORMATION_ADMIN_KEY_READ.test(pathname);
  if (method === "POST") return INFORMATION_ADMIN_KEY_CREATE.test(pathname);
  return method === "PATCH" && INFORMATION_ADMIN_KEY_EDIT.test(pathname);
}

export const INFORMATION_FORMATS = ["provider", "config", "vless"] as const;
export type InformationFormat = (typeof INFORMATION_FORMATS)[number];

export const LEGACY_IDENTITIES = {
  huanayun: "00000000-0000-4000-8000-000000000001",
  azure: "00000000-0000-4000-8000-000000000002",
} as const;
export type LegacySlot = keyof typeof LEGACY_IDENTITIES;

export const LIMITS = {
  bodyBytes: 24 * 1024,
  batch: 20,
  sources: 20,
  subscriptions: MAX_SUBSCRIPTIONS,
  nodesPerSource: 40,
  entries: 80,
  outputNodes: 120,
  ttlMin: 300,
  ttlMax: 2_592_000,
  perMinute: 12,
  perDay: 48,
  maxAge: 48 * 60 * 60 * 1000,
  clockSkew: 5 * 60 * 1000,
};

const SAFE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};

export function informationResponse(body: BodyInit | null, status: number, headers?: Record<string, string>): Response {
  return new Response(body, { status, headers: { ...SAFE_HEADERS, ...headers } });
}

export function informationJson(body: object, status = 200, headers?: Record<string, string>): Response {
  return informationResponse(JSON.stringify(body), status, { "Content-Type": "application/json; charset=utf-8", ...headers });
}

export class InformationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export function invalid(message = "Invalid request."): never {
  throw new InformationError(400, "INVALID_REQUEST", message);
}

export function methodNotAllowed(allow: string): never {
  throw new InformationError(405, "METHOD_NOT_ALLOWED", "Method not allowed.", { Allow: allow });
}

export async function guardedInformation(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof InformationError) {
      return informationJson({ error: error.message, code: error.code }, error.status, error.headers);
    }
    console.error(JSON.stringify({ event: "information_request_failed" }));
    return informationJson({ error: "Information service unavailable.", code: "UNAVAILABLE" }, 503);
  }
}

export function objectWith(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const object = value as Record<string, unknown>;
  if (required.some((key) => !Object.hasOwn(object, key)) ||
      Object.keys(object).some((key) => !required.includes(key) && !optional.includes(key))) return invalid();
  return object;
}

export async function readInformationBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new InformationError(415, "UNSUPPORTED_MEDIA_TYPE", "Use application/json.");
  }
  const tooLarge = () => new InformationError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 24 KiB.");
  if (Number(request.headers.get("content-length")) > LIMITS.bodyBytes) throw tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return invalid();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let value = "";
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      size += chunk.byteLength;
      if (size > LIMITS.bodyBytes) throw tooLarge();
      value += decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(value + decoder.decode());
  } catch (error) {
    if (error instanceof InformationError) throw error;
    return invalid("Invalid UTF-8 JSON.");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function cleanText(value: unknown, max: number, empty = false): string {
  if (typeof value !== "string" || (!empty && value.length === 0) || value !== value.trim() ||
      Array.from(value).length > max || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    return invalid("Invalid text or text length.");
  }
  return value;
}

export function boundedInteger(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return invalid("Invalid integer.");
  return value;
}

export function booleanValue(value: unknown): boolean {
  if (typeof value !== "boolean") return invalid("Expected a boolean.");
  return value;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export function newToken(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function tokenHash(value: string | null | undefined): Promise<string | null> {
  return value && /^[a-f0-9]{64}$/.test(value) ? hex(await digest(value)) : null;
}

export async function nodeUuid(sourceId: string, nodeId: string): Promise<string> {
  const data = await digest(`subboost/information/v1:${sourceId}:${nodeId}`);
  data[6] = (data[6] & 0x0f) | 0x40;
  data[8] = (data[8] & 0x3f) | 0x80;
  const bytes = hex(data.subarray(0, 16));
  return `${bytes.slice(0, 8)}-${bytes.slice(8, 12)}-${bytes.slice(12, 16)}-${bytes.slice(16, 20)}-${bytes.slice(20)}`;
}
