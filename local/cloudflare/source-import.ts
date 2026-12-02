import { isIP } from "node:net";
import { createSubscriptionImportErrorInfo, inferSubscriptionImportErrorCategory, sanitizePublicErrorText } from "@subboost/core/subscription/import-error";
import {
  importSubscriptionFromUrl,
  SUBSCRIPTION_IMPORT_USER_AGENTS,
  type SourceImportRequest,
  type SourceImportResult,
  type SourceImportTransportRequest,
  type SourceImportTransportResult,
} from "@subboost/server-core/subscription";
import { resolveHostnameByDoh } from "@subboost/server-core/subscription/doh-resolver";
import { isPrivateOrReservedIp } from "@subboost/server-core/subscription/ssrf-ip";
import type { SourceTunnelSettings } from "../src/lib/source-tunnel-settings";
import { getCloudflareEnv } from "./env";
import { INFORMATION_PREFIX, INFORMATION_SUBSCRIPTION } from "./information-contract";
import { serveInformationSubscription } from "./information-nodes";
import { getSourceTunnelSettings } from "./source-tunnel-settings";

const MAX_REDIRECTS = 3;
const IMPORT_MAX_BYTES = 512 * 1024;

function ownSourceKind(raw: string): "information" | "recursive" | undefined {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return;
    const { APP_URL, PUBLIC_SUBSCRIPTION_ORIGIN } = getCloudflareEnv();
    const isOwnOrigin = [APP_URL, PUBLIC_SUBSCRIPTION_ORIGIN].some((value) => {
      try { return Boolean(value && new URL(value).origin === url.origin); } catch { return false; }
    });
    if (!isOwnOrigin) return;
    if (INFORMATION_SUBSCRIPTION.test(url.pathname)) return "information";
    const path = decodeURIComponent(url.pathname);
    if (/^\/(?:sub|api\/subscriptions)\/[^/]+\/config\.yaml\/?$/.test(path) || path.startsWith(`${INFORMATION_PREFIX}/`)) return "recursive";
  } catch {
    // Other targets go through the existing URL validator.
  }
}

async function allowUnsafeSources(): Promise<boolean> {
  const admin = await getCloudflareEnv().DB.prepare(`SELECT "allowUnsafeSubscriptionSources" FROM "LocalAdmin" LIMIT 1`)
    .first<{ allowUnsafeSubscriptionSources: number }>();
  return Boolean(admin?.allowUnsafeSubscriptionSources);
}

function failure(message: string, status?: number, security = false): SourceImportTransportResult {
  const safe = sanitizePublicErrorText(message) || "获取 url 失败";
  return {
    ok: false,
    error: safe,
    responseStatus: status,
    publicReason: status ? `HTTP ${status}` : safe,
    errorInfo: createSubscriptionImportErrorInfo({
      category: security ? "security" : inferSubscriptionImportErrorCategory(safe),
      message: safe,
      detail: safe,
      httpStatus: status,
    }),
  };
}

async function validateTarget(url: string, allowUnsafe: boolean): Promise<SourceImportTransportResult | null> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return failure("无效的订阅 URL", undefined, true); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return failure("只支持 HTTP 或 HTTPS 订阅 URL", undefined, true);
  if (parsed.username || parsed.password) return failure("订阅 URL 不允许包含用户名或密码", undefined, true);
  if (allowUnsafe) return null;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || isPrivateOrReservedIp(hostname)) {
    return failure("禁止访问本机或内网地址", undefined, true);
  }
  if (isIP(hostname)) return null;
  // Cloudflare fetch cannot pin arbitrary public origin IPs. Check public DNS
  // before every request, including redirects, and let the platform resolve it.
  const addresses = await resolveHostnameByDoh(hostname, { timeoutMs: 4000 }).catch(() => []);
  if (addresses.length === 0 || addresses.some(isPrivateOrReservedIp)) return failure("订阅域名无法解析到公网地址", undefined, true);
  return null;
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    size += result.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel("response too large");
      throw new Error("订阅响应过大");
    }
    chunks.push(result.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

async function fetchText(request: SourceImportTransportRequest, allowUnsafe: boolean): Promise<SourceImportTransportResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    let url = request.url;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      if (ownSourceKind(url)) return failure("禁止通过网络请求本站订阅", undefined, true);
      const invalid = await validateTarget(url, allowUnsafe);
      if (invalid) return invalid;
      const response = await fetch(url, {
        method: request.purpose === "userinfo" ? "HEAD" : "GET",
        headers: { "User-Agent": request.userAgent, Accept: "text/plain, application/yaml, application/x-yaml, */*;q=0.8", "Cache-Control": "no-cache" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400 && response.headers.has("location")) {
        await response.body?.cancel();
        url = new URL(response.headers.get("location")!, url).toString();
        continue;
      }
      if (response.headers.get("cf-mitigated") === "challenge") {
        await response.body?.cancel();
        return failure("订阅源返回 Cloudflare 验证页", response.status >= 400 ? response.status : 403);
      }
      if (!response.ok) return failure(`HTTP ${response.status}`, response.status);
      const length = Number(response.headers.get("content-length") || "0");
      if (length > request.maxBytes) { await response.body?.cancel(); return failure("订阅响应过大", 413); }
      const headers = Object.fromEntries(response.headers.entries());
      const content = request.purpose === "userinfo" ? "" : await readLimited(response, request.maxBytes);
      return { ok: true, content, headers, responseStatus: response.status };
    }
    return failure("订阅重定向次数过多", 310);
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOwnInformation(request: SourceImportTransportRequest): Promise<SourceImportTransportResult> {
  const head = request.purpose === "userinfo";
  try {
    const response = await serveInformationSubscription(new Request(request.url, { method: head ? "HEAD" : "GET" }), getCloudflareEnv().DB);
    if (!response.ok) {
      await response.body?.cancel();
      return failure(`HTTP ${response.status}`, response.status);
    }
    const content = head ? "" : await readLimited(response, request.maxBytes);
    const isVless = new URL(request.url).pathname.endsWith("/vless");
    const proxies: unknown = !head && !isVless ? JSON.parse(content)?.proxies : undefined;
    const empty = !head && (isVless ? !content.trim() : Array.isArray(proxies) && proxies.length === 0);
    return {
      ok: true,
      content,
      ...(empty ? { authoritativeEmpty: true } : {}),
      headers: Object.fromEntries(response.headers),
      responseStatus: response.status,
    };
  } catch {
    return failure("本站信息订阅读取失败", 503);
  }
}

async function fetchTextViaTunnel(
  request: SourceImportTransportRequest,
  settings: SourceTunnelSettings | null
): Promise<SourceImportTransportResult> {
  const ownSource = ownSourceKind(request.url);
  if (ownSource === "information") return fetchOwnInformation(request);
  if (ownSource === "recursive") return failure("禁止通过 Tunnel 请求本站订阅", undefined, true);
  if (!settings) return failure("请先在账户设置中配置订阅源 Tunnel");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const parsed = new URL(request.url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return failure("Tunnel 仅支持 HTTPS 订阅源", undefined, true);
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(request.url));
    const source = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const response = await fetch(settings.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Access-Client-Id": settings.clientId,
        "CF-Access-Client-Secret": settings.clientSecret,
        "X-SubBoost-Relay-Token": settings.relaySecret,
      },
      body: JSON.stringify({ source, purpose: request.purpose, userAgent: request.userAgent }),
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.headers.get("x-subboost-relay") !== "1" || response.status === 401) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403 || response.status === 302) {
        return failure("Tunnel 鉴权失败，请检查账户设置中的凭据");
      }
      return failure("订阅源 Tunnel 不可用，请检查路由器和 Tunnel");
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return failure("此订阅链接尚未在路由器上登记");
      if (response.status === 413) return failure("Tunnel 订阅响应过大", 413);
      if (response.status === 504) return failure("Tunnel 上游订阅请求超时", 504);
      if (response.status === 403) return failure("Tunnel 上游订阅请求被拒绝", 403);
      return failure("Tunnel 上游未返回有效订阅", response.status);
    }
    const length = Number(response.headers.get("content-length") || "0");
    if (length > request.maxBytes) {
      await response.body?.cancel();
      return failure("Tunnel 订阅响应过大", 413);
    }
    const headers = Object.fromEntries(response.headers.entries());
    const content = request.purpose === "userinfo" ? "" : await readLimited(response, request.maxBytes);
    return { ok: true, content, headers, responseStatus: response.status };
  } catch {
    return failure(controller.signal.aborted ? "订阅源 Tunnel 请求超时" : "订阅源 Tunnel 请求失败");
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRuleContentDirect(url: string): Promise<SourceImportTransportResult> {
  const allowUnsafe = await allowUnsafeSources();
  return fetchText({
    url,
    userAgent: SUBSCRIPTION_IMPORT_USER_AGENTS[0],
    purpose: "content",
    timeoutMs: 15000,
    maxBytes: IMPORT_MAX_BYTES,
  }, allowUnsafe);
}

export async function importSourceUrlDirect(request: SourceImportRequest): Promise<SourceImportResult> {
  const ownSource = ownSourceKind(request.url);
  if (ownSource) {
    return importSubscriptionFromUrl(request, {
      timeoutMs: 15000, maxBytes: IMPORT_MAX_BYTES,
      userAgents: [SUBSCRIPTION_IMPORT_USER_AGENTS[0]],
      fetchText: async (transportRequest) => {
        const target = ownSourceKind(transportRequest.url);
        if (target === "information") return fetchOwnInformation(transportRequest);
        if (target === "recursive") return failure("禁止循环导入本站订阅", undefined, true);
        if (request.fetchMode === "tunnel") {
          const configured = await getSourceTunnelSettings();
          const settings = configured && !(await validateTarget(configured.endpoint, false)) ? configured : null;
          return fetchTextViaTunnel(transportRequest, settings);
        }
        return fetchText(transportRequest, await allowUnsafeSources());
      },
    });
  }
  if (request.fetchMode === "tunnel") {
    const configured = await getSourceTunnelSettings();
    const settings = configured && !(await validateTarget(configured.endpoint, false)) ? configured : null;
    return importSubscriptionFromUrl(request, {
      timeoutMs: 15000, maxBytes: IMPORT_MAX_BYTES,
      fetchText: (transportRequest) => fetchTextViaTunnel(transportRequest, settings),
    });
  }
  const allowUnsafe = await allowUnsafeSources();
  return importSubscriptionFromUrl(request, {
    timeoutMs: 15000, maxBytes: IMPORT_MAX_BYTES,
    fetchText: (transportRequest) => ownSourceKind(transportRequest.url) === "information"
      ? fetchOwnInformation(transportRequest)
      : fetchText(transportRequest, allowUnsafe),
  });
}

export async function fetchSourceUserInfoHeadersDirect(source: Pick<SourceImportRequest, "userinfoUrl" | "userinfoUserAgent" | "fetchMode">): Promise<Record<string, string> | undefined> {
  if (!source.userinfoUrl) return undefined;
  const request: SourceImportTransportRequest = {
    url: source.userinfoUrl,
    userAgent: source.userinfoUserAgent?.trim() || SUBSCRIPTION_IMPORT_USER_AGENTS[0],
    purpose: "userinfo",
    timeoutMs: 8000,
    maxBytes: 256 * 1024,
  };
  if (ownSourceKind(request.url) === "information") {
    const result = await fetchOwnInformation(request);
    return result.ok ? result.headers : undefined;
  }
  const settings = source.fetchMode === "tunnel" ? await getSourceTunnelSettings() : null;
  const result = source.fetchMode === "tunnel"
    ? await fetchTextViaTunnel(request, settings && !(await validateTarget(settings.endpoint, false)) ? settings : null)
    : await fetchText(request, await allowUnsafeSources());
  return result.ok ? result.headers : undefined;
}
