import { DEFAULT_SUBBOOST_CONFIG } from "../config/defaults";
import { loadMihomoYaml } from "../config/yaml-schema";
import {
  appendListenersSection,
  appendYamlField,
  canonicalizeProxy,
  getOrderedMappingKeys,
  PROXY_GROUP_FIELD_ORDER,
  toBlockSequenceScalar,
  toInlineYaml,
  toYamlKey,
} from "../generator/yaml";
import { isMihomoSupportedProxyNode, normalizeMihomoVlessForGeneration } from "../mihomo/proxy-sanitizer";
import { stripImportedNodeControlFieldsFromList } from "./imported-node-controls";
import type { ParsedNode } from "../types/node";

export type SubscriptionMode = "standard" | "yaml";

export function resolveSubscriptionMode(config: Record<string, unknown> | null | undefined): SubscriptionMode {
  return config?.subscriptionMode === "yaml" ? "yaml" : "standard";
}

export function resolveRawYaml(config: Record<string, unknown> | null | undefined): string {
  return typeof config?.rawYaml === "string" ? config.rawYaml : "";
}

export const DEFAULT_RAW_YAML_TEMPLATE = `# 基础配置
mixed-port: ${DEFAULT_SUBBOOST_CONFIG.mixedPort}
allow-lan: ${DEFAULT_SUBBOOST_CONFIG.allowLan}
mode: rule
log-level: info
unified-delay: true
tcp-concurrent: true

# DNS 配置
dns:
  enable: true
  listen: "127.0.0.1:5335"
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  default-nameserver: [223.5.5.5, 119.29.29.29]
  nameserver: ["https://dns.alidns.com/dns-query", "https://doh.pub/dns-query"]
  fallback: ["https://cloudflare-dns.com/dns-query", "https://dns.google/dns-query"]
  fallback-filter: {geoip: true, geoip-code: CN, ipcidr: [240.0.0.0/4, 0.0.0.0/32]}

# 代理组（导入源节点会自动注入到 proxies）
proxy-groups:
  - name: "🚀 节点选择"
    type: select
    include-all-proxies: true
    proxies: [DIRECT]

# 分流规则
rules:
  - "MATCH,🚀 节点选择"
`;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatRawYamlParseError(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as {
      reason?: unknown;
      message?: unknown;
      mark?: { line?: unknown; column?: unknown };
    };
    const reason = typeof record.reason === "string"
      ? record.reason
      : typeof record.message === "string"
        ? record.message
        : String(error);
    const line = typeof record.mark?.line === "number" ? record.mark.line + 1 : null;
    const column = typeof record.mark?.column === "number" ? record.mark.column + 1 : null;
    return line && column ? `${reason}（第 ${line} 行，第 ${column} 列）` : reason;
  }
  return String(error);
}

function parseRawYamlDocument(rawYaml: string): Record<string, unknown> {
  if (!rawYaml.trim()) {
    throw new Error("YAML 配置不能为空");
  }
  let parsed: unknown;
  try {
    parsed = loadMihomoYaml(rawYaml);
  } catch (error) {
    throw new Error(`YAML 配置解析失败：${formatRawYamlParseError(error)}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error("YAML 配置必须是键值对映射对象");
  }
  if (parsed.proxies !== undefined && parsed.proxies !== null && !Array.isArray(parsed.proxies)) {
    throw new Error("YAML 中的 proxies 必须是数组");
  }
  if (parsed["proxy-providers"] !== undefined && parsed["proxy-providers"] !== null && !isPlainObject(parsed["proxy-providers"])) {
    throw new Error("YAML 中的 proxy-providers 必须是对象");
  }
  return parsed;
}

function ensureUniqueRawProxyNames(nodes: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const used = new Set<string>();
  const counter = new Map<string, number>();

  return nodes.map((node) => {
    const baseRaw = typeof node.name === "string" ? node.name : String(node.name ?? "");
    const base = baseRaw.trim() || "未命名节点";
    if (!used.has(base)) {
      used.add(base);
      counter.set(base, 1);
      return base === node.name ? node : { ...node, name: base };
    }
    let index = counter.get(base) || 1;
    let candidate = `${base} (${index + 1})`;
    while (used.has(candidate)) {
      index += 1;
      candidate = `${base} (${index + 1})`;
    }
    counter.set(base, index + 1);
    used.add(candidate);
    return { ...node, name: candidate };
  });
}

function prepareImportedProxies(nodes: ParsedNode[], baseConfigFingerprint?: string): Array<Record<string, unknown>> {
  const cleaned = stripImportedNodeControlFieldsFromList(nodes);
  const normalized = cleaned.map((node) => {
    if (!node || typeof node !== "object") return node;
    const typed = node as unknown as Record<string, unknown>;
    const type = typeof typed.type === "string" ? typed.type : "";
    const hasFingerprint = typeof typed["client-fingerprint"] === "string" && Boolean(String(typed["client-fingerprint"]).trim());
    const supportsFingerprint = type === "vmess" || type === "vless" || type === "trojan" || type === "anytls";
    const shouldApplyFingerprint = Boolean(baseConfigFingerprint) && supportsFingerprint && !hasFingerprint && (
      type === "trojan" ||
      type === "anytls" ||
      (typeof typed.tls === "boolean" && typed.tls) ||
      (type === "vless" && Boolean(typed["reality-opts"]))
    );
    const withFp = shouldApplyFingerprint ? { ...typed, "client-fingerprint": baseConfigFingerprint } : typed;
    return type === "vless" ? normalizeMihomoVlessForGeneration(withFp) : withFp;
  });

  const supported = normalized.filter((item) => isMihomoSupportedProxyNode(item as unknown as ParsedNode));
  const unique = ensureUniqueRawProxyNames(supported as unknown as Array<Record<string, unknown>>);
  return unique.map((node) => canonicalizeProxy(node));
}

function mergeImportedAndInlineProxies(
  importedProxies: Array<Record<string, unknown>>,
  existingProxies: unknown,
): Array<Record<string, unknown>> {
  const seenNames = new Set<string>(
    importedProxies
      .map((item) => (typeof item.name === "string" ? item.name.trim() : ""))
      .filter(Boolean)
  );
  const manualProxies: Array<Record<string, unknown>> = [];
  if (Array.isArray(existingProxies)) {
    for (const item of existingProxies) {
      if (!isPlainObject(item)) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (name) {
        if (seenNames.has(name)) continue;
        seenNames.add(name);
      }
      manualProxies.push(item);
    }
  }
  return [...importedProxies, ...manualProxies];
}

function formatProxySectionLines(proxies: Array<Record<string, unknown>>): string[] {
  const lines = ["proxies:"];
  for (const proxy of proxies) {
    lines.push(`  - ${toInlineYaml(proxy)}`);
  }
  return lines;
}

function formatProxyProvidersLines(providers: Record<string, unknown>): string[] {
  const entries = Object.entries(providers).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return ["proxy-providers: {}"];
  const lines = ["proxy-providers:"];
  for (const [name, provider] of entries) {
    lines.push(`  ${toYamlKey(name)}: ${toInlineYaml(provider)}`);
  }
  return lines;
}

function insertYamlBlocksPreservingComments(rawYaml: string, blocks: string[]): string | null {
  if (blocks.length === 0) return rawYaml;
  const insertion = `${blocks.join("\n\n")}\n\n`;
  const lines = rawYaml.split(/\r?\n/);

  const proxyGroupsIndex = lines.findIndex((line) => /^(["']?)proxy-groups\1\s*:/.test(line));
  if (proxyGroupsIndex >= 0) {
    const before = lines.slice(0, proxyGroupsIndex).join("\n").replace(/\n*$/, "");
    const after = lines.slice(proxyGroupsIndex).join("\n");
    const candidate = before ? `${before}\n\n${insertion}${after}` : `${insertion}${after}`;
    return candidate.endsWith("\n") ? candidate : `${candidate}\n`;
  }

  const docStartIndex = lines.findIndex((line) => /^---\s*(?:#.*)?$/.test(line));
  if (docStartIndex >= 0) {
    const before = lines.slice(0, docStartIndex + 1).join("\n");
    const after = lines.slice(docStartIndex + 1).join("\n").replace(/^\n*/, "");
    const candidate = after ? `${before}\n\n${insertion}${after}` : `${before}\n\n${blocks.join("\n\n")}\n`;
    return candidate.endsWith("\n") ? candidate : `${candidate}\n`;
  }

  const trimmedStart = rawYaml.replace(/^\n+/, "");
  const candidate = `${insertion}${trimmedStart}`;
  return candidate.endsWith("\n") ? candidate : `${candidate}\n`;
}

function appendTopLevelEntry(lines: string[], key: string, value: unknown): void {
  if (value === undefined) return;
  if (key === "listeners") {
    appendListenersSection(lines, value);
    return;
  }
  if (key === "proxies" && Array.isArray(value)) {
    if (value.length === 0) {
      lines.push("proxies: []");
      return;
    }
    lines.push("proxies:");
    for (const item of value) {
      lines.push(`  - ${toInlineYaml(item)}`);
    }
    return;
  }
  if (key === "proxy-providers" && isPlainObject(value)) {
    lines.push(...formatProxyProvidersLines(value));
    return;
  }
  if (key === "proxy-groups" && Array.isArray(value)) {
    if (value.length === 0) {
      lines.push("proxy-groups: []");
      return;
    }
    lines.push("proxy-groups:");
    for (const group of value) {
      if (!isPlainObject(group)) {
        lines.push(`  - ${toInlineYaml(group)}`);
        continue;
      }
      const keys = getOrderedMappingKeys(group, PROXY_GROUP_FIELD_ORDER);
      if (keys.length === 0) continue;
      keys.forEach((groupKey, index) => {
        const prefix = index === 0 ? "  - " : "    ";
        lines.push(`${prefix}${toYamlKey(groupKey)}: ${toInlineYaml(group[groupKey])}`);
      });
    }
    return;
  }
  if (key === "rule-providers" && isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined);
    if (entries.length === 0) {
      lines.push("rule-providers: {}");
      return;
    }
    lines.push("rule-providers:");
    for (const [name, provider] of entries) {
      lines.push(`  ${toYamlKey(name)}: ${toInlineYaml(provider)}`);
    }
    return;
  }
  if (key === "rules" && Array.isArray(value)) {
    if (value.length === 0) {
      lines.push("rules: []");
      return;
    }
    lines.push("rules:");
    for (const rule of value) {
      lines.push(typeof rule === "string" ? `  - ${toBlockSequenceScalar(rule)}` : `  - ${toInlineYaml(rule)}`);
    }
    return;
  }
  appendYamlField(lines, key, value);
}

function serializeMihomoConfigObject(config: Record<string, unknown>): string {
  const sections: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue;
    const lines: string[] = [];
    appendTopLevelEntry(lines, key, value);
    if (lines.length > 0) sections.push(lines.join("\n"));
  }
  return sections.length > 0 ? `${sections.join("\n\n")}\n` : "";
}

function insertEntryBefore(
  entries: Array<[string, unknown]>,
  key: string,
  value: unknown,
  anchorKeys: string[],
): Array<[string, unknown]> {
  const anchorIndex = entries.findIndex(([entryKey]) => anchorKeys.includes(entryKey));
  if (anchorIndex < 0) return [...entries, [key, value]];
  return [...entries.slice(0, anchorIndex), [key, value], ...entries.slice(anchorIndex)];
}

export function stripProxiesFromYaml(fullYaml: string): string {
  if (!fullYaml.trim()) return "";
  try {
    const parsed = loadMihomoYaml(fullYaml);
    if (!isPlainObject(parsed)) return fullYaml;
    if (!Object.prototype.hasOwnProperty.call(parsed, "proxies")) return fullYaml;

    const restEntries = Object.entries(parsed).filter(([key]) => key !== "proxies");
    const restObject = Object.fromEntries(restEntries);

    // 尽量保留原有注释和格式：尝试移除顶层 proxies 段并对比语义是否一致
    const lines = fullYaml.split(/\r?\n/);
    const startIndex = lines.findIndex((line) => /^(["']?)proxies\1\s*:/.test(line));
    if (startIndex >= 0) {
      let endIndex = startIndex + 1;
      while (endIndex < lines.length) {
        const line = lines[endIndex];
        if (!line.trim() || /^\s/.test(line) || line.startsWith("#")) {
          endIndex += 1;
          continue;
        }
        break;
      }
      const strippedText = [...lines.slice(0, startIndex), ...lines.slice(endIndex)]
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trimEnd();
      try {
        const reparsed = loadMihomoYaml(strippedText);
        if (isPlainObject(reparsed) && JSON.stringify(reparsed) === JSON.stringify(restObject)) {
          return strippedText ? `${strippedText}\n` : "";
        }
      } catch {
        // 回退到结构化重新序列化
      }
    }

    return serializeMihomoConfigObject(restObject);
  } catch {
    return fullYaml;
  }
}

export function hasRawYamlUsableProxiesOrProviders(rawYaml: string): boolean {
  if (!rawYaml.trim()) return false;
  try {
    const parsed = loadMihomoYaml(rawYaml);
    if (!isPlainObject(parsed)) return false;
    const hasProxies = Array.isArray(parsed.proxies) && parsed.proxies.length > 0;
    const hasProviders = isPlainObject(parsed["proxy-providers"]) && Object.keys(parsed["proxy-providers"]).length > 0;
    return hasProxies || hasProviders;
  } catch {
    return false;
  }
}

export function renderRawYamlSubscription(options: {
  rawYaml: string;
  nodes: ParsedNode[];
  proxyProviders?: Record<string, unknown>;
}): string {
  const parsed = parseRawYamlDocument(options.rawYaml);
  const fingerprint =
    typeof parsed["global-client-fingerprint"] === "string" && parsed["global-client-fingerprint"].trim()
      ? parsed["global-client-fingerprint"].trim()
      : undefined;

  const importedProxies = prepareImportedProxies(options.nodes || [], fingerprint);
  const externalProviders = isPlainObject(options.proxyProviders) ? options.proxyProviders : {};
  const hasExternalProviders = Object.keys(externalProviders).length > 0;

  const hasExistingProxiesKey = Object.prototype.hasOwnProperty.call(parsed, "proxies");
  const hasExistingProvidersKey = Object.prototype.hasOwnProperty.call(parsed, "proxy-providers");

  // 保留注释快速路径：rawYaml 未定义 proxies，且外部 provider 也不与之冲突
  if (!hasExistingProxiesKey && (!hasExternalProviders || !hasExistingProvidersKey)) {
    if (importedProxies.length === 0 && !hasExternalProviders) {
      return options.rawYaml;
    }

    const blocks: string[] = [];
    if (hasExternalProviders) {
      blocks.push(formatProxyProvidersLines(externalProviders).join("\n"));
    }
    if (importedProxies.length > 0) {
      blocks.push(formatProxySectionLines(importedProxies).join("\n"));
    }
    const candidate = insertYamlBlocksPreservingComments(options.rawYaml, blocks);
    if (candidate !== null) {
      try {
        const verified = loadMihomoYaml(candidate);
        if (isPlainObject(verified)) {
          return candidate;
        }
      } catch {
        // 若原文结构（如流式根对象或尾部内容）导致插入后不合法，回退到合并序列化路径
      }
    }
  }

  // 合并路径
  const mergedProxies = mergeImportedAndInlineProxies(importedProxies, parsed.proxies);
  const existingProviders = isPlainObject(parsed["proxy-providers"]) ? parsed["proxy-providers"] : {};
  const mergedProviders = { ...externalProviders, ...existingProviders };

  let entries = Object.entries(parsed).map(([key, value]): [string, unknown] => {
    if (key === "proxies") return [key, mergedProxies];
    if (key === "proxy-providers" && (hasExistingProvidersKey || hasExternalProviders)) {
      return [key, mergedProviders];
    }
    return [key, value];
  });

  if (!hasExistingProvidersKey && hasExternalProviders) {
    entries = insertEntryBefore(entries, "proxy-providers", mergedProviders, ["proxies", "proxy-groups", "rule-providers", "rules"]);
  }
  if (!hasExistingProxiesKey && mergedProxies.length > 0) {
    entries = insertEntryBefore(entries, "proxies", mergedProxies, ["proxy-groups", "rule-providers", "rules"]);
  }

  const output = serializeMihomoConfigObject(Object.fromEntries(entries));
  try {
    const verified = loadMihomoYaml(output);
    if (!isPlainObject(verified)) {
      throw new Error("生成的 YAML 根结构不是对象");
    }
  } catch (error) {
    throw new Error(`YAML 合并后校验失败：${formatRawYamlParseError(error)}`);
  }
  return output;
}
