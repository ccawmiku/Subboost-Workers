import { createHmac } from "node:crypto";
import * as yaml from "js-yaml";
import { encodeBase64, safeDecodeBase64 } from "@subboost/core/parser/base64";
import { parseJsonObject } from "@subboost/core/parser/json-utils";

export const SECRET_PLACEHOLDER_PATTERN = /__SB_SECRET_[A-Z0-9_]+_[a-f0-9]{12}__/g;
const EXACT_PLACEHOLDER_RE = /^__SB_SECRET_[A-Z0-9_]+_[a-f0-9]{12}__$/;

export class UnresolvedSecretPlaceholderError extends Error {
  constructor(message = "Unresolved or unknown secret placeholder cannot be saved.") {
    super(message);
    this.name = "UnresolvedSecretPlaceholderError";
  }
}

export type SecretVault = {
  secrets: Map<string, string>;
  sourceContents: Map<string, string>;
};

export function createEmptyVault(): SecretVault {
  return {
    secrets: new Map(),
    sourceContents: new Map(),
  };
}

const STATIC_SUBSCRIPTION_PATH_SEGMENTS = new Set([
  "api",
  "sub",
  "subscriptions",
  "config.yaml",
  "clash",
  "mihomo",
  "link",
  "download",
  "v1",
  "v2",
  "info",
  "information",
  "yaml",
  "feed",
  "provider",
  "nodes",
]);

const NODE_SECRET_FIELDS: Record<string, string> = {
  uuid: "UUID",
  password: "PASSWORD",
  username: "USERNAME",
  token: "TOKEN",
  psk: "PSK",
  "auth-str": "AUTH",
  auth_str: "AUTH",
  auth: "AUTH",
  "auth-key": "AUTH_KEY",
  authKey: "AUTH_KEY",
  "obfs-password": "OBFS_PASSWORD",
  obfsPassword: "OBFS_PASSWORD",
  "shadow-tls-password": "SHADOW_TLS_PASS",
  shadowTlsPassword: "SHADOW_TLS_PASS",
  "private-key": "PRIVATE_KEY",
  privateKey: "PRIVATE_KEY",
  "private-key-passphrase": "KEY_PASSPHRASE",
  "pre-shared-key": "PSK",
  preSharedKey: "PSK",
  "public-key": "PUBLIC_KEY",
  publicKey: "PUBLIC_KEY",
  "short-id": "SHORT_ID",
  shortId: "SHORT_ID",
  "x-padding-key": "PADDING_KEY",
  xPaddingKey: "PADDING_KEY",
  "protocol-param": "PROTO_PARAM",
  protocolParam: "PROTO_PARAM",
  secret: "SECRET",
  key: "SECRET",
  "api-key": "SECRET",
  apiKey: "SECRET",
  "access-token": "SECRET",
  accessToken: "SECRET",
  "client-secret": "SECRET",
  clientSecret: "SECRET",
};

const SENSITIVE_KEY_RE =
  /(?:^|[-_])(pass(?:word|phrase)?|secret|token|uuid|psk|auth[-_]?key|auth[-_]?str|private[-_]?key|public[-_]?key|short[-_]?id|api[-_]?key|credential|access[-_]?key)(?:$|[-_])/i;

const SENSITIVE_HEADER_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-access-token|api-key)$/i;

const LINK_QUERY_SECRET_KINDS: Record<string, string> = {
  pbk: "PUBLIC_KEY",
  publickey: "PUBLIC_KEY",
  "public-key": "PUBLIC_KEY",
  public_key: "PUBLIC_KEY",
  "peer-public-key": "PUBLIC_KEY",
  sid: "SHORT_ID",
  shortid: "SHORT_ID",
  "short-id": "SHORT_ID",
  short_id: "SHORT_ID",
  password: "PASSWORD",
  passwd: "PASSWORD",
  pass: "PASSWORD",
  auth: "AUTH",
  auth_str: "AUTH",
  "auth-str": "AUTH",
  "obfs-password": "OBFS_PASSWORD",
  obfspassword: "OBFS_PASSWORD",
  obfsparam: "OBFS_PASSWORD",
  psk: "PSK",
  token: "TOKEN",
  uuid: "UUID",
  user: "USERNAME",
  username: "USERNAME",
  "private-key": "PRIVATE_KEY",
  private_key: "PRIVATE_KEY",
  privatekey: "PRIVATE_KEY",
  "pre-shared-key": "PSK",
  "preshared-key": "PSK",
  presharedkey: "PSK",
  "shadow-tls-password": "SHADOW_TLS_PASS",
  key: "SECRET",
  secret: "SECRET",
};

const PLATFORM_PARAM_KINDS: Record<string, string> = {
  password: "PASSWORD",
  passwd: "PASSWORD",
  pass: "PASSWORD",
  username: "USERNAME",
  user: "USERNAME",
  psk: "PSK",
  uuid: "UUID",
  token: "TOKEN",
  auth: "AUTH",
  "auth-str": "AUTH",
  "obfs-password": "OBFS_PASSWORD",
  "private-key": "PRIVATE_KEY",
  "public-key": "PUBLIC_KEY",
  "pre-shared-key": "PSK",
  "short-id": "SHORT_ID",
  "shadow-tls-password": "SHADOW_TLS_PASS",
  secret: "SECRET",
};

const NETCH_SECRET_KEYS = new Set([
  "password",
  "uuid",
  "id",
  "auth",
  "psk",
  "secret",
  "token",
  "privatekey",
  "publickey",
  "shortid",
  "obfsparam",
  "protoparam",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function splitScheme(line: string): { scheme: string; rest: string } | null {
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(line);
  if (!match) return null;
  return { scheme: match[1].toLowerCase(), rest: match[2] };
}

function splitHash(value: string): { body: string; hash: string } {
  const index = value.indexOf("#");
  if (index === -1) return { body: value, hash: "" };
  return { body: value.slice(0, index), hash: value.slice(index) };
}

function splitQuery(value: string): { main: string; query: string } {
  const index = value.indexOf("?");
  if (index === -1) return { main: value, query: "" };
  return { main: value.slice(0, index), query: value.slice(index + 1) };
}

function encodeUrlSafeBase64(value: string): string {
  return encodeBase64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function containsPlaceholder(value: string): boolean {
  const matched = SECRET_PLACEHOLDER_PATTERN.test(value);
  SECRET_PLACEHOLDER_PATTERN.lastIndex = 0;
  return matched;
}

export function createSecretRedactor(options: { secretKey: string; scope: string }) {
  const hmacKey = createHmac("sha256", options.secretKey).update("subboost-mcp-redact-v1").digest();
  const scope = options.scope;

  function redactScalar(kind: string, realValue: string, vault?: SecretVault): string {
    if (!realValue || EXACT_PLACEHOLDER_RE.test(realValue)) return realValue;
    const tag = createHmac("sha256", hmacKey)
      .update(`${scope}:${kind}:${realValue}`)
      .digest("hex")
      .slice(0, 12);
    const placeholder = `__SB_SECRET_${kind}_${tag}__`;
    vault?.secrets.set(placeholder, realValue);
    return placeholder;
  }

  function redactHeaders(headers: Record<string, unknown>, vault?: SecretVault): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(headers)) {
      const isSensitive = SENSITIVE_HEADER_RE.test(key.trim());
      if (isSensitive && typeof value === "string") {
        out[key] = redactScalar("HEADER", value, vault);
      } else if (isSensitive && Array.isArray(value)) {
        out[key] = value.map((item) =>
          typeof item === "string" ? redactScalar("HEADER", item, vault) : item
        );
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  function redactObjectByKeys(
    input: Record<string, unknown>,
    vault?: SecretVault
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
      const lower = key.toLowerCase();
      if (key === "headers" && isRecord(value)) {
        out[key] = redactHeaders(value, vault);
      } else if (
        (key === "reality-opts" ||
          key === "realityOpts" ||
          key === "xhttp-opts" ||
          key === "download-settings" ||
          key === "downloadSettings" ||
          key === "ws-opts" ||
          key === "http-opts" ||
          key === "plugin-opts" ||
          key === "obfs-opts") &&
        isRecord(value)
      ) {
        out[key] = redactObjectByKeys(value, vault);
      } else if (key === "peers" && Array.isArray(value)) {
        out[key] = value.map((item) => (isRecord(item) ? redactObjectByKeys(item, vault) : item));
      } else if (key === "control-url" && typeof value === "string" && value.trim()) {
        out[key] = redactControlUrl(value, vault);
      } else if (typeof value === "string" && value.length > 0) {
        const directKind = NODE_SECRET_FIELDS[key] ?? NODE_SECRET_FIELDS[lower];
        if (directKind) {
          out[key] = redactScalar(directKind, value, vault);
        } else if (SENSITIVE_KEY_RE.test(key)) {
          out[key] = redactScalar("SECRET", value, vault);
        } else {
          out[key] = value;
        }
      } else if (isRecord(value)) {
        out[key] = redactObjectByKeys(value, vault);
      } else {
        out[key] = value;
      }
    }
    return out;
  }

  function redactControlUrl(rawUrl: string, vault?: SecretVault): string {
    try {
      const parsed = new URL(rawUrl);
      const user = parsed.username ? redactScalar("USERNAME", safeDecodeURIComponent(parsed.username), vault) : "";
      const pass = parsed.password ? redactScalar("PASSWORD", safeDecodeURIComponent(parsed.password), vault) : "";
      const auth = user || pass ? `${user}${pass ? `:${pass}` : ""}@` : "";
      const query = redactQueryString(parsed.search.replace(/^\?/, ""), vault, true);
      return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${query ? `?${query}` : ""}${parsed.hash}`;
    } catch {
      return redactScalar("URL_SECRET", rawUrl, vault);
    }
  }

  function redactQueryString(rawQuery: string, vault: SecretVault | undefined, redactAllValues: boolean): string {
    if (!rawQuery) return "";
    return rawQuery
      .split("&")
      .map((part) => {
        if (!part) return part;
        const eq = part.indexOf("=");
        if (eq === -1) return part;
        const rawKey = part.slice(0, eq);
        const rawVal = part.slice(eq + 1);
        const decodedKey = safeDecodeURIComponent(rawKey).trim();
        const decodedVal = safeDecodeURIComponent(rawVal);
        if (!decodedVal) return part;
        if (redactAllValues) {
          return `${rawKey}=${redactScalar("URL_PARAM", decodedVal, vault)}`;
        }
        const lowerKey = decodedKey.toLowerCase();
        if (lowerKey === "extra") {
          const extraObj = parseJsonObject(decodedVal);
          if (extraObj) {
            return `${rawKey}=${encodeURIComponent(JSON.stringify(redactObjectByKeys(extraObj, vault)))}`;
          }
        }
        if (lowerKey === "plugin") {
          return `${rawKey}=${redactSsPluginParam(decodedVal, vault)}`;
        }
        if (lowerKey === "v2ray-plugin") {
          const decodedPlugin = safeDecodeBase64(decodedVal) ?? decodedVal;
          const pluginObj = parseJsonObject(decodedPlugin);
          if (pluginObj) {
            return `${rawKey}=${encodeBase64(JSON.stringify(redactObjectByKeys(pluginObj, vault)))}`;
          }
        }
        const kind = LINK_QUERY_SECRET_KINDS[lowerKey];
        if (kind) {
          return `${rawKey}=${redactScalar(kind, decodedVal, vault)}`;
        }
        return part;
      })
      .join("&");
  }

  function redactSsPluginParam(rawPlugin: string, vault?: SecretVault): string {
    const parts = rawPlugin.split(";");
    return parts
      .map((segment, index) => {
        if (index === 0) return segment;
        const eq = segment.indexOf("=");
        if (eq === -1) return segment;
        const key = segment.slice(0, eq);
        const val = segment.slice(eq + 1);
        const trimmedKey = key.trim().toLowerCase();
        if (val && SENSITIVE_KEY_RE.test(trimmedKey)) {
          return `${key}=${redactScalar("SECRET", val, vault)}`;
        }
        return segment;
      })
      .join(";");
  }

  function redactSubscriptionUrl(rawUrl: string, vault?: SecretVault): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) return rawUrl;
    if (EXACT_PLACEHOLDER_RE.test(trimmed)) return trimmed;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return redactScalar("URL_SECRET", trimmed, vault);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return redactScalar("URL_SECRET", trimmed, vault);
    }
    const user = parsed.username ? redactScalar("USERNAME", safeDecodeURIComponent(parsed.username), vault) : "";
    const pass = parsed.password ? redactScalar("PASSWORD", safeDecodeURIComponent(parsed.password), vault) : "";
    const auth = user || pass ? `${user}${pass ? `:${pass}` : ""}@` : "";
    const pathname = parsed.pathname
      .split("/")
      .map((segment) => {
        if (!segment || STATIC_SUBSCRIPTION_PATH_SEGMENTS.has(segment.toLowerCase())) return segment;
        return redactScalar("URL_PATH", safeDecodeURIComponent(segment), vault);
      })
      .join("/");
    const query = redactQueryString(parsed.search.replace(/^\?/, ""), vault, true);
    return `${parsed.protocol}//${auth}${parsed.host}${pathname}${query ? `?${query}` : ""}${parsed.hash}`;
  }

  function redactNode(node: unknown, vault?: SecretVault): unknown {
    if (!isRecord(node)) return node;
    return redactObjectByKeys(node, vault);
  }

  function redactBase64Vmess(scheme: string, rest: string, vault?: SecretVault): string | null {
    const { body, hash } = splitHash(rest);
    const { main, query } = splitQuery(body);
    if (!main || main.includes("@") || main.includes(":")) return null;
    const decoded = safeDecodeBase64(main);
    if (!decoded) return null;

    const jsonObj = parseJsonObject(decoded);
    if (jsonObj && typeof jsonObj.id === "string") {
      const next: Record<string, unknown> = { ...jsonObj, id: redactScalar("UUID", jsonObj.id, vault) };
      if (isRecord(next.headers)) next.headers = redactHeaders(next.headers, vault);
      const encoded = encodeBase64(JSON.stringify(next));
      const redactedQuery = redactQueryString(query, vault, false);
      return `${scheme}://${encoded}${redactedQuery ? `?${redactedQuery}` : ""}${hash}`;
    }

    const atIdx = decoded.indexOf("@");
    const colonIdx = atIdx > 0 ? decoded.slice(0, atIdx).indexOf(":") : -1;
    if (atIdx > 0 && colonIdx !== -1 && !decoded.includes("\n")) {
      const prefix = decoded.slice(0, colonIdx + 1);
      const uuid = decoded.slice(colonIdx + 1, atIdx);
      const suffix = decoded.slice(atIdx);
      const encoded = encodeBase64(`${prefix}${redactScalar("UUID", uuid, vault)}${suffix}`);
      const redactedQuery = redactQueryString(query, vault, false);
      return `${scheme}://${encoded}${redactedQuery ? `?${redactedQuery}` : ""}${hash}`;
    }

    return null;
  }

  function redactSsrLink(rest: string, vault?: SecretVault): string {
    const decoded = safeDecodeBase64(rest.trim());
    if (!decoded) return `ssr://${redactScalar("URL_SECRET", rest, vault)}`;
    const slashQueryIndex = decoded.indexOf("/?");
    const queryIndex = decoded.indexOf("?");
    const splitIndex = slashQueryIndex !== -1 ? slashQueryIndex : queryIndex;
    const sep = slashQueryIndex !== -1 ? "/?" : "?";
    const main = splitIndex === -1 ? decoded : decoded.slice(0, splitIndex);
    const query = splitIndex === -1 ? "" : decoded.slice(splitIndex + sep.length);
    const parts = main.split(":");
    if (parts.length < 6) return `ssr://${redactScalar("URL_SECRET", rest, vault)}`;
    const passwordB64 = parts[parts.length - 1];
    const realPassword = safeDecodeBase64(passwordB64) ?? passwordB64;
    if (realPassword) {
      parts[parts.length - 1] = encodeUrlSafeBase64(redactScalar("PASSWORD", realPassword, vault));
    }
    const redactedQuery = query
      ? query
          .split("&")
          .map((part) => {
            const eq = part.indexOf("=");
            if (eq === -1) return part;
            const k = part.slice(0, eq);
            const v = part.slice(eq + 1);
            if (k === "protoparam" || k === "protocol-param") {
              const decodedParam = safeDecodeBase64(v) ?? v;
              if (!decodedParam) return part;
              return `${k}=${encodeUrlSafeBase64(redactScalar("PROTO_PARAM", decodedParam, vault))}`;
            }
            return part;
          })
          .join("&")
      : "";
    const rebuilt = redactedQuery ? `${parts.join(":")}${sep}${redactedQuery}` : parts.join(":");
    return `ssr://${encodeUrlSafeBase64(rebuilt)}`;
  }

  function redactSsLink(rest: string, vault?: SecretVault): string {
    const { body, hash } = splitHash(rest);
    const { main, query } = splitQuery(body);
    const redactedQuery = redactQueryString(query, vault, false);
    const queryPart = redactedQuery ? `?${redactedQuery}` : "";
    const atIndex = main.lastIndexOf("@");
    if (atIndex !== -1) {
      const rawUserInfo = safeDecodeURIComponent(main.slice(0, atIndex));
      const serverPart = main.slice(atIndex + 1);
      const decoded = rawUserInfo.includes(":") ? rawUserInfo : (safeDecodeBase64(rawUserInfo) ?? "");
      const sep = decoded.indexOf(":");
      if (sep !== -1) {
        const cipher = decoded.slice(0, sep);
        const password = decoded.slice(sep + 1);
        return `ss://${cipher}:${redactScalar("PASSWORD", password, vault)}@${serverPart}${queryPart}${hash}`;
      }
      return `ss://${redactScalar("PASSWORD", rawUserInfo, vault)}@${serverPart}${queryPart}${hash}`;
    }
    const decoded = safeDecodeBase64(safeDecodeURIComponent(main));
    if (decoded) {
      const fullAt = decoded.lastIndexOf("@");
      const sep = fullAt !== -1 ? decoded.slice(0, fullAt).indexOf(":") : -1;
      if (fullAt !== -1 && sep !== -1) {
        const cipher = decoded.slice(0, sep);
        const password = decoded.slice(sep + 1, fullAt);
        const serverPart = decoded.slice(fullAt + 1);
        return `ss://${cipher}:${redactScalar("PASSWORD", password, vault)}@${serverPart}${queryPart}${hash}`;
      }
    }
    return `ss://${redactScalar("URL_SECRET", rest, vault)}`;
  }

  function redactNetchLink(rest: string, vault?: SecretVault): string {
    const decoded = safeDecodeBase64(rest.trim());
    const jsonObj = decoded ? parseJsonObject(decoded) : null;
    if (!jsonObj) return `netch://${redactScalar("URL_SECRET", rest, vault)}`;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(jsonObj)) {
      if (typeof value === "string" && value.length > 0 && NETCH_SECRET_KEYS.has(key.toLowerCase())) {
        next[key] = redactScalar("SECRET", value, vault);
      } else {
        next[key] = value;
      }
    }
    return `netch://${encodeBase64(JSON.stringify(next))}`;
  }

  function redactStandardProxyLink(scheme: string, rest: string, vault?: SecretVault): string {
    const { body, hash } = splitHash(rest);
    const { main, query } = splitQuery(body);
    const redactedQuery = redactQueryString(query, vault, false);
    const queryPart = redactedQuery ? `?${redactedQuery}` : "";
    const atIndex = main.lastIndexOf("@");
    if (atIndex === -1) {
      return `${scheme}://${main}${queryPart}${hash}`;
    }
    const userInfo = main.slice(0, atIndex);
    const hostPort = main.slice(atIndex + 1);
    const colonIndex = userInfo.indexOf(":");
    if (colonIndex === -1) {
      const singleKind =
        scheme === "wireguard" || scheme === "wg"
          ? "PRIVATE_KEY"
          : scheme === "vless" || scheme === "vmess" || scheme === "vmess1"
            ? "UUID"
            : scheme === "snell"
              ? "PSK"
              : scheme === "trojan" || scheme === "anytls" || scheme === "hysteria2" || scheme === "hy2"
                ? "PASSWORD"
                : scheme === "tuic"
                  ? "TOKEN"
                  : "USERNAME";
      const decodedUser = safeDecodeURIComponent(userInfo);
      return `${scheme}://${redactScalar(singleKind, decodedUser, vault)}@${hostPort}${queryPart}${hash}`;
    }
    const rawUser = safeDecodeURIComponent(userInfo.slice(0, colonIndex));
    const rawPass = safeDecodeURIComponent(userInfo.slice(colonIndex + 1));
    const userKind = scheme === "tuic" ? "UUID" : "USERNAME";
    const redactedUser = rawUser ? redactScalar(userKind, rawUser, vault) : "";
    const redactedPass = rawPass ? redactScalar("PASSWORD", rawPass, vault) : "";
    return `${scheme}://${redactedUser}:${redactedPass}@${hostPort}${queryPart}${hash}`;
  }

  function redactPlatformProxyLine(line: string, vault?: SecretVault): string | null {
    const match =
      /^([^=\r\n]+=\s*(?:ss|ssr|vmess|vless|trojan|snell|tuic|hysteria|hysteria2|hy2|socks5|socks4|http|https|wireguard|ssh|anytls)\s*,)(.+)$/i.exec(
        line
      );
    if (!match) return null;
    const prefix = match[1];
    const segments = match[2].split(",").map((segment) => {
      const eq = segment.indexOf("=");
      if (eq === -1) return segment;
      const rawKey = segment.slice(0, eq);
      const rawVal = segment.slice(eq + 1);
      const kind = PLATFORM_PARAM_KINDS[rawKey.trim().toLowerCase()];
      if (!kind) return segment;
      const trimmedVal = rawVal.trim().replace(/^"(.*)"$/, "$1");
      if (!trimmedVal) return segment;
      const placeholder = redactScalar(kind, trimmedVal, vault);
      return `${rawKey}=${rawVal.trim().startsWith('"') ? `"${placeholder}"` : placeholder}`;
    });
    return `${prefix}${segments.join(",")}`;
  }

  function redactProxyLink(line: string, vault?: SecretVault): string {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const platform = redactPlatformProxyLine(line, vault);
    if (platform !== null) return platform;

    const leading = line.slice(0, line.indexOf(trimmed));
    const trailing = line.slice(line.indexOf(trimmed) + trimmed.length);
    const schemeInfo = splitScheme(trimmed);
    if (!schemeInfo) return line;
    const { scheme, rest } = schemeInfo;

    let result: string;
    if (scheme === "vmess" || scheme === "vmess1") {
      result = redactBase64Vmess(scheme, rest, vault) ?? redactStandardProxyLink(scheme, rest, vault);
    } else if (scheme === "ssr") {
      result = redactSsrLink(rest, vault);
    } else if (scheme === "ss") {
      result = redactSsLink(rest, vault);
    } else if (scheme === "netch") {
      result = redactNetchLink(rest, vault);
    } else if (scheme === "tg") {
      const { body, hash } = splitHash(rest);
      const { main, query } = splitQuery(body);
      const redactedQuery = redactQueryString(query, vault, false);
      result = `${scheme}://${main}${redactedQuery ? `?${redactedQuery}` : ""}${hash}`;
    } else {
      result = redactStandardProxyLink(scheme, rest, vault);
    }
    return `${leading}${result}${trailing}`;
  }

  function redactYamlSourceText(content: string, vault?: SecretVault): string {
    const localVault = createEmptyVault();
    let result: string;
    try {
      const parsed = yaml.load(content);
      if (!isRecord(parsed)) {
        result = content
          .split(/\r?\n/)
          .map((line) => redactProxyLink(line, localVault))
          .join("\n");
      } else {
        const next: Record<string, unknown> = { ...parsed };
        if (Array.isArray(next.proxies)) {
          next.proxies = next.proxies.map((proxy) => redactNode(proxy, localVault));
        }
        if (isRecord(next["proxy-providers"])) {
          const providers: Record<string, unknown> = {};
          for (const [name, provider] of Object.entries(next["proxy-providers"])) {
            if (isRecord(provider)) {
              const updated: Record<string, unknown> = { ...provider };
              if (typeof updated.url === "string") updated.url = redactSubscriptionUrl(updated.url, localVault);
              if (isRecord(updated.header)) updated.header = redactHeaders(updated.header, localVault);
              providers[name] = updated;
            } else {
              providers[name] = provider;
            }
          }
          next["proxy-providers"] = providers;
        }
        if (Array.isArray(next.listeners)) {
          next.listeners = next.listeners.map((listener) => {
            if (!isRecord(listener)) return listener;
            const updated = { ...listener };
            if (Array.isArray(updated.users)) {
              updated.users = updated.users.map((user) =>
                isRecord(user) && typeof user.password === "string"
                  ? { ...user, password: redactScalar("PASSWORD", user.password, localVault) }
                  : user
              );
            }
            return updated;
          });
        }
        result = yaml.dump(next, { lineWidth: -1, noRefs: true });
      }
    } catch {
      result = content
        .split(/\r?\n/)
        .map((line) => redactProxyLink(line, localVault))
        .join("\n");
    }
    if (localVault.secrets.size === 0) {
      return content;
    }
    if (vault) {
      for (const [placeholder, real] of localVault.secrets) {
        vault.secrets.set(placeholder, real);
      }
    }
    return result;
  }

  function redactSourceText(type: unknown, content: string, vault?: SecretVault): string {
    if (!content) return content;
    let redacted: string;
    if (type === "url") {
      redacted = content
        .split(/\r?\n/)
        .map((line) => (line.trim() ? redactSubscriptionUrl(line, vault) : line))
        .join("\n");
    } else if (type === "yaml") {
      redacted = redactYamlSourceText(content, vault);
    } else {
      const trimmed = content.trim();
      const singleBlockDecoded = !/\s/.test(trimmed) ? safeDecodeBase64(trimmed) : null;
      if (singleBlockDecoded && (singleBlockDecoded.includes("://") || singleBlockDecoded.includes("="))) {
        const redactedLines = singleBlockDecoded
          .split(/\r?\n/)
          .map((line) => redactProxyLink(line, vault))
          .join("\n");
        redacted = encodeBase64(redactedLines);
      } else {
        redacted = content
          .split(/\r?\n/)
          .map((line) => redactProxyLink(line, vault))
          .join("\n");
      }
    }
    vault?.sourceContents.set(redacted, content);
    return redacted;
  }

  function redactSubscriptionSummary(sub: Record<string, unknown>, vault?: SecretVault): Record<string, unknown> {
    const out: Record<string, unknown> = { ...sub };
    if (typeof out.token === "string") out.token = redactScalar("SUB_TOKEN", out.token, vault);
    if (typeof out.subscriptionUrl === "string") out.subscriptionUrl = redactSubscriptionUrl(out.subscriptionUrl, vault);
    if (typeof out.yamlUrl === "string") out.yamlUrl = redactSubscriptionUrl(out.yamlUrl, vault);
    return out;
  }

  function redactSubscriptionConfig(config: Record<string, unknown>, vault?: SecretVault): Record<string, unknown> {
    const out: Record<string, unknown> = { ...config };
    if (Array.isArray(out.sources)) {
      out.sources = out.sources.map((source) => {
        if (!isRecord(source)) return source;
        const next: Record<string, unknown> = { ...source };
        if (typeof next.content === "string") next.content = redactSourceText(next.type, next.content, vault);
        if (typeof next.lastParsedContent === "string") {
          next.lastParsedContent = redactSourceText(next.type, next.lastParsedContent, vault);
        }
        if (typeof next.userinfoUrl === "string" && next.userinfoUrl) {
          next.userinfoUrl = redactSubscriptionUrl(next.userinfoUrl, vault);
        }
        return next;
      });
    }
    if (Array.isArray(out.deletedNodes)) {
      out.deletedNodes = out.deletedNodes.map((node) => redactNode(node, vault));
    }
    for (const providerKey of ["proxy-providers", "proxyProviders"] as const) {
      const providers = out[providerKey];
      if (isRecord(providers)) {
        const nextProviders: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(providers)) {
          if (isRecord(v)) {
            const entry = { ...v };
            if (typeof entry.url === "string") entry.url = redactSubscriptionUrl(entry.url, vault);
            if (isRecord(entry.header)) entry.header = redactHeaders(entry.header, vault);
            nextProviders[k] = entry;
          } else {
            nextProviders[k] = v;
          }
        }
        out[providerKey] = nextProviders;
      }
    }
    if (Array.isArray(out.listeners)) {
      out.listeners = out.listeners.map((listener) => {
        if (!isRecord(listener)) return listener;
        const next = { ...listener };
        if (Array.isArray(next.users)) {
          next.users = next.users.map((user) =>
            isRecord(user) && typeof user.password === "string"
              ? { ...user, password: redactScalar("PASSWORD", user.password, vault) }
              : user
          );
        }
        return next;
      });
    }
    if (typeof out.rawYaml === "string" && out.rawYaml) {
      out.rawYaml = redactSourceText("yaml", out.rawYaml, vault);
    }
    return out;
  }

  function redactSubscriptionDetail(sub: Record<string, unknown>, vault?: SecretVault): Record<string, unknown> {
    const out = redactSubscriptionSummary(sub, vault);
    if (Array.isArray(out.urls)) {
      out.urls = out.urls.map((url) => (typeof url === "string" ? redactSubscriptionUrl(url, vault) : url));
    }
    if (Array.isArray(out.nodes)) {
      out.nodes = out.nodes.map((node) => redactNode(node, vault));
    }
    if (isRecord(out.config)) {
      out.config = redactSubscriptionConfig(out.config, vault);
    }
    return out;
  }

  function redactMcpToolResponse(toolName: string, data: unknown): unknown {
    if (!isRecord(data)) return data;
    const out: Record<string, unknown> = { ...data };
    if (Array.isArray(out.subscriptions)) {
      out.subscriptions = out.subscriptions.map((sub) =>
        isRecord(sub) ? redactSubscriptionSummary(sub) : sub
      );
    }
    if (isRecord(out.subscription)) {
      out.subscription = redactSubscriptionDetail(out.subscription);
    }
    if (isRecord(out.editor)) {
      const nextEditor: Record<string, unknown> = { ...out.editor };
      if (typeof nextEditor.rawYaml === "string" && nextEditor.rawYaml) {
        nextEditor.rawYaml = redactSourceText("yaml", nextEditor.rawYaml);
      }
      out.editor = nextEditor;
    }
    if (Array.isArray(out.parsedNodes)) {
      out.parsedNodes = out.parsedNodes.map((node) => redactNode(node));
    }
    if (Array.isArray(out.nodes)) {
      out.nodes = out.nodes.map((node) => redactNode(node));
    }
    if (toolName === "preview_information" && Array.isArray(out.proxies)) {
      out.proxies = out.proxies.map((proxy) => redactNode(proxy));
    }
    return out;
  }

  function collectVault(subscriptions: Array<Record<string, unknown>>): SecretVault {
    const vault = createEmptyVault();
    for (const sub of subscriptions) {
      redactSubscriptionDetail(sub, vault);
    }
    return vault;
  }

  function replacePlaceholders(text: string, vault: SecretVault): string {
    return text.replace(SECRET_PLACEHOLDER_PATTERN, (match) => {
      const real = vault.secrets.get(match);
      if (real === undefined) throw new UnresolvedSecretPlaceholderError();
      return real;
    });
  }

  function unredactEncodedLinkLine(line: string, vault: SecretVault): string {
    const trimmed = line.trim();
    const schemeInfo = splitScheme(trimmed);
    if (!schemeInfo) return replacePlaceholders(line, vault);
    const { scheme, rest } = schemeInfo;

    if (scheme === "vmess" || scheme === "vmess1") {
      const { body, hash } = splitHash(rest);
      const { main, query } = splitQuery(body);
      const decoded = main && !main.includes("@") && !main.includes(":") ? safeDecodeBase64(main) : null;
      if (decoded && containsPlaceholder(decoded)) {
        const restored = replacePlaceholders(decoded, vault);
        const leading = line.slice(0, line.indexOf(trimmed));
        const trailing = line.slice(line.indexOf(trimmed) + trimmed.length);
        const restoredQuery = query ? `?${replacePlaceholders(query, vault)}` : "";
        return `${leading}${scheme}://${encodeBase64(restored)}${restoredQuery}${hash}${trailing}`;
      }
    } else if (scheme === "ssr") {
      const decoded = safeDecodeBase64(rest);
      if (decoded) {
        let changed = false;
        const nextQueryDecoded = decoded.replace(
          /((?:^|[?&])proto(?:col-)?param=)([^&\s]+)/gi,
          (_all, pfx: string, b64: string) => {
            const paramDecoded = safeDecodeBase64(b64);
            if (!paramDecoded || !containsPlaceholder(paramDecoded)) return `${pfx}${b64}`;
            changed = true;
            return `${pfx}${encodeUrlSafeBase64(replacePlaceholders(paramDecoded, vault))}`;
          }
        );
        const withInnerPasswords = nextQueryDecoded.replace(
          /^([^:]+:[^:]+:[^:]+:[^:]+:[^:]+:)([^/?]+)(.*)$/,
          (_all, head: string, passB64: string, tail: string) => {
            const passDecoded = safeDecodeBase64(passB64);
            if (!passDecoded || !containsPlaceholder(passDecoded)) return `${head}${passB64}${tail}`;
            changed = true;
            return `${head}${encodeUrlSafeBase64(replacePlaceholders(passDecoded, vault))}${tail}`;
          }
        );
        if (containsPlaceholder(withInnerPasswords)) changed = true;
        if (changed) {
          const restored = replacePlaceholders(withInnerPasswords, vault);
          const leading = line.slice(0, line.indexOf(trimmed));
          const trailing = line.slice(line.indexOf(trimmed) + trimmed.length);
          return `${leading}ssr://${encodeUrlSafeBase64(restored)}${trailing}`;
        }
      }
    } else if (scheme === "ss") {
      const withPlugin = line.replace(
        /([?&]v2ray-plugin=)([^&\s#]+)/gi,
        (_all, pfx: string, rawVal: string) => {
          const decodedPlugin = safeDecodeBase64(safeDecodeURIComponent(rawVal));
          if (!decodedPlugin || !containsPlaceholder(decodedPlugin)) return `${pfx}${rawVal}`;
          return `${pfx}${encodeBase64(replacePlaceholders(decodedPlugin, vault))}`;
        }
      );
      return replacePlaceholders(withPlugin, vault);
    } else if (scheme === "netch") {
      const decoded = safeDecodeBase64(rest);
      if (decoded && containsPlaceholder(decoded)) {
        const restored = replacePlaceholders(decoded, vault);
        const leading = line.slice(0, line.indexOf(trimmed));
        const trailing = line.slice(line.indexOf(trimmed) + trimmed.length);
        return `${leading}netch://${encodeBase64(restored)}${trailing}`;
      }
    }

    return replacePlaceholders(line, vault);
  }

  function unredactString(input: string, vault: SecretVault): string {
    const exact = vault.sourceContents.get(input);
    if (exact !== undefined) return exact;

    const trimmed = input.trim();
    if (!/\s/.test(trimmed)) {
      const blockDecoded = safeDecodeBase64(trimmed);
      if (blockDecoded && containsPlaceholder(blockDecoded)) {
        const restoredBlock = blockDecoded
          .split(/\r?\n/)
          .map((line) => unredactEncodedLinkLine(line, vault))
          .join("\n");
        return encodeBase64(restoredBlock);
      }
    }

    return input
      .split(/\r?\n/)
      .map((line) => unredactEncodedLinkLine(line, vault))
      .join("\n");
  }

  function unredactValue<T>(value: T, vault: SecretVault): T {
    function walk(current: unknown): unknown {
      if (typeof current === "string") return unredactString(current, vault);
      if (Array.isArray(current)) return current.map(walk);
      if (isRecord(current)) {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(current)) {
          out[key] = walk(item);
        }
        return out;
      }
      return current;
    }

    return walk(value) as T;
  }

  return {
    redactScalar,
    redactNode,
    redactSubscriptionUrl,
    redactProxyLink,
    redactSourceText,
    redactSubscriptionSummary,
    redactSubscriptionDetail,
    redactMcpToolResponse,
    collectVault,
    unredactValue,
  };
}
