import { describe, expect, it } from "vitest";
import { loadMihomoYaml } from "@subboost/core/config/yaml-schema";
import type { ParsedNode } from "@subboost/core/types/node";
import {
  DEFAULT_RAW_YAML_TEMPLATE,
  hasRawYamlUsableProxiesOrProviders,
  renderRawYamlSubscription,
  resolveRawYaml,
  resolveSubscriptionMode,
  stripProxiesFromYaml,
} from "./raw-yaml";

const vlessNode: ParsedNode = {
  name: "Tokyo-A",
  type: "vless",
  server: "tokyo.example.com",
  port: 443,
  uuid: "11111111-1111-1111-1111-111111111111",
  tls: true,
  _originName: "Tokyo-A",
  _sourceIds: ["source-1"],
} as ParsedNode;

describe("raw-yaml subscription rendering", () => {
  it("resolves mode and rawYaml safely", () => {
    expect(resolveSubscriptionMode(undefined)).toBe("standard");
    expect(resolveSubscriptionMode({ subscriptionMode: "standard" })).toBe("standard");
    expect(resolveSubscriptionMode({ subscriptionMode: "yaml" })).toBe("yaml");
    expect(resolveRawYaml({ rawYaml: "mixed-port: 7897" })).toBe("mixed-port: 7897");
    expect(resolveRawYaml({ rawYaml: 123 })).toBe("");
  });

  it("injects imported proxies before proxy-groups while preserving comments and anchors", () => {
    const templateWithComments = `# 用户注释
mixed-port: 7897
x-anchor: &dns_defaults
  enable: true
dns: *dns_defaults

# 分组配置
proxy-groups:
  - name: "🚀 节点选择"
    type: select
    include-all-proxies: true
rules:
  - "MATCH,🚀 节点选择"
`;

    const rendered = renderRawYamlSubscription({
      rawYaml: templateWithComments,
      nodes: [vlessNode, { ...vlessNode }],
    });

    expect(rendered).toContain("# 用户注释");
    expect(rendered).toContain("x-anchor: &dns_defaults");
    expect(rendered).toContain("# 分组配置");
    expect(rendered.indexOf("proxies:")).toBeLessThan(rendered.indexOf("proxy-groups:"));

    const parsed = loadMihomoYaml(rendered) as Record<string, unknown>;
    const proxies = parsed.proxies as Array<Record<string, unknown>>;
    expect(proxies).toHaveLength(2);
    expect(proxies[0].name).toBe("Tokyo-A");
    expect(proxies[1].name).toBe("Tokyo-A (2)");
    expect(proxies[0]).not.toHaveProperty("_originName");
    expect(proxies[0]).not.toHaveProperty("_sourceIds");
  });

  it("merges inline manual proxies with imported nodes without overwriting unique manual entries", () => {
    const rawWithInline = `mixed-port: 7897
proxies:
  - name: Tokyo-A
    type: ss
    server: override-ignored.example.com
    port: 8388
    cipher: aes-128-gcm
    password: pass
  - name: Manual-Backup
    type: socks5
    server: backup.example.com
    port: 1080
proxy-groups:
  - name: "🚀 节点选择"
    type: select
    proxies: [Tokyo-A, Manual-Backup]
rules:
  - "MATCH,🚀 节点选择"
`;

    const rendered = renderRawYamlSubscription({
      rawYaml: rawWithInline,
      nodes: [vlessNode],
      proxyProviders: {
        airport_a: { type: "http", url: "https://example.com/sub.yaml", path: "./airport_a.yaml" },
      },
    });

    expect(rendered).not.toContain("rule-providers:");
    const parsed = loadMihomoYaml(rendered) as Record<string, unknown>;
    const proxies = parsed.proxies as Array<Record<string, unknown>>;
    expect(proxies.map((p) => p.name)).toEqual(["Tokyo-A", "Manual-Backup"]);
    expect(proxies[0].type).toBe("vless");
    expect(parsed["proxy-providers"]).toMatchObject({
      airport_a: { type: "http", url: "https://example.com/sub.yaml" },
    });
  });

  it("merges proxy-providers giving inline rawYaml entries precedence on key collision", () => {
    const rendered = renderRawYamlSubscription({
      rawYaml: `mixed-port: 7897
proxy-providers:
  shared:
    type: http
    url: https://inline.example.com/p.yaml
    path: ./inline.yaml
rules:
  - "MATCH,DIRECT"
`,
      nodes: [],
      proxyProviders: {
        shared: { type: "http", url: "https://imported.example.com/p.yaml", path: "./imported.yaml" },
        imported_only: { type: "http", url: "https://other.example.com/p.yaml", path: "./other.yaml" },
      },
    });

    const parsed = loadMihomoYaml(rendered) as Record<string, unknown>;
    expect(parsed["proxy-providers"]).toMatchObject({
      shared: { url: "https://inline.example.com/p.yaml" },
      imported_only: { url: "https://other.example.com/p.yaml" },
    });
  });

  it("strips proxies section without corrupting the remaining config and validates invalid YAML", () => {
    const full = `mixed-port: 7897
proxies:
  - {name: "N1", type: ss, server: 1.1.1.1, port: 443}
proxy-groups:
  - name: "🚀 节点选择"
    type: select
rules:
  - "MATCH,DIRECT"
`;
    const stripped = stripProxiesFromYaml(full);
    expect(stripped).not.toContain("proxies:");
    expect(stripped).toContain("proxy-groups:");
    expect(hasRawYamlUsableProxiesOrProviders(full)).toBe(true);
    expect(hasRawYamlUsableProxiesOrProviders(DEFAULT_RAW_YAML_TEMPLATE)).toBe(false);

    expect(() => renderRawYamlSubscription({ rawYaml: "   ", nodes: [] })).toThrow("YAML 配置不能为空");
    expect(() => renderRawYamlSubscription({ rawYaml: "- a\n- b", nodes: [] })).toThrow("必须是键值对映射对象");
    expect(() => renderRawYamlSubscription({ rawYaml: "proxies: bad", nodes: [] })).toThrow("proxies 必须是数组");
    expect(() => renderRawYamlSubscription({ rawYaml: "proxy-providers: []", nodes: [] })).toThrow("proxy-providers 必须是对象");
    expect(() => renderRawYamlSubscription({ rawYaml: "dns: [unclosed", nodes: [] })).toThrow("YAML 配置解析失败");
  });

  it("handles document markers, global fingerprints, empty sections, and comment preservation edge cases", () => {
    const untouched = "# static template\nmixed-port: 7897\n";
    expect(renderRawYamlSubscription({ rawYaml: untouched, nodes: [] })).toBe(untouched);

    const withDocHeader = "---\nmixed-port: 7897\nglobal-client-fingerprint: chrome\nrules:\n  - \"MATCH,DIRECT\"\n";
    const injectedDoc = renderRawYamlSubscription({
      rawYaml: withDocHeader,
      nodes: [
        { name: " ", type: "vless", server: "a.example.com", port: 443, uuid: "u1", tls: true } as ParsedNode,
        { name: "未命名节点", type: "trojan", server: "b.example.com", port: 443, password: "p1" } as ParsedNode,
        { name: "未命名节点", type: "trojan", server: "c.example.com", port: 443, password: "p2" } as ParsedNode,
      ],
    });
    expect(injectedDoc).toContain("---");
    expect(injectedDoc).toContain("client-fingerprint: chrome");
    expect(injectedDoc).toContain("未命名节点 (2)");
    expect(injectedDoc).toContain("未命名节点 (3)");

    const flowRootMerged = renderRawYamlSubscription({
      rawYaml: "{mixed-port: 7897, rules: [\"MATCH,DIRECT\"]}",
      nodes: [vlessNode],
    });
    expect(flowRootMerged).toContain("proxies:");
    expect(flowRootMerged).toContain("Tokyo-A");

    const allMergedSections = renderRawYamlSubscription({
      rawYaml: `mixed-port: 7897
listeners:
  - {name: in-1, type: mixed, port: 7898}
proxies: []
proxy-providers: {}
proxy-groups: []
rule-providers: {}
rules: []
`,
      nodes: [],
    });
    expect(allMergedSections).toContain("listeners:");
    expect(allMergedSections).toContain("proxies: []");
    expect(allMergedSections).toContain("proxy-groups: []");
    expect(allMergedSections).toContain("rule-providers: {}");
    expect(allMergedSections).toContain("rules: []");

    const withCustomProviderAndRuleObject = renderRawYamlSubscription({
      rawYaml: `mixed-port: 7897
proxies:
  - "invalid-scalar-ignored"
  - {name: "", type: ss, server: 1.1.1.1, port: 80}
proxy-groups:
  - "scalar-group-fallback"
  - {name: "G1", type: select, proxies: [DIRECT]}
rule-providers:
  cn: {type: http, url: https://example.com/cn.yaml, path: ./cn.yaml}
rules:
  - "RULE-SET,cn,DIRECT"
  - {match: "fallback"}
`,
      nodes: [vlessNode],
    });
    expect(withCustomProviderAndRuleObject).toContain("rule-providers:");
    expect(withCustomProviderAndRuleObject).toContain("RULE-SET,cn,DIRECT");

    expect(stripProxiesFromYaml("   ")).toBe("");
    expect(stripProxiesFromYaml("- a")).toBe("- a");
    expect(stripProxiesFromYaml("dns: [broken")).toBe("dns: [broken");
    expect(stripProxiesFromYaml("mixed-port: 7897\n")).toBe("mixed-port: 7897\n");
    expect(hasRawYamlUsableProxiesOrProviders("")).toBe(false);
    expect(hasRawYamlUsableProxiesOrProviders("- a")).toBe(false);
    expect(hasRawYamlUsableProxiesOrProviders("dns: [broken")).toBe(false);
    expect(hasRawYamlUsableProxiesOrProviders("proxy-providers:\n  p1: {type: http}\n")).toBe(true);

    // 覆盖已有 proxy-providers + 导入节点合并插入 proxies（且无 anchors 时直接走合并路径）
    const providersWithImportedNodes = renderRawYamlSubscription({
      rawYaml: "mixed-port: 7897\nproxy-providers:\n  inline_p: {type: http, url: https://a.example.com, path: ./a.yaml}\nrules:\n  - \"MATCH,DIRECT\"\n",
      nodes: [vlessNode],
      proxyProviders: {
        ext_p: { type: "http", url: "https://b.example.com", path: "./b.yaml" },
      },
    });
    expect(providersWithImportedNodes).toContain("proxies:");
    expect(providersWithImportedNodes).toContain("ext_p:");
    expect(providersWithImportedNodes).toContain("inline_p:");

    // 覆盖仅含 proxy-providers 的外部源注入（无 proxy-groups 且无 --- 时插在头部）
    const providerInjectedTop = renderRawYamlSubscription({
      rawYaml: "\n\nmixed-port: 7897\nrules:\n  - \"MATCH,DIRECT\"",
      nodes: [],
      proxyProviders: {
        ext_only: { type: "http", url: "https://c.example.com", path: "./c.yaml" },
      },
    });
    expect(providerInjectedTop).toContain("proxy-providers:");
    expect(providerInjectedTop).toContain("ext_only:");

    // 覆盖 stripProxiesFromYaml 回退重新序列化路径（root 为 flow mapping 时）
    const strippedFlow = stripProxiesFromYaml("{mixed-port: 7897, proxies: [{name: N1, type: ss, server: 1.1.1.1, port: 443}]}");
    expect(strippedFlow).toContain("mixed-port: 7897");
    expect(strippedFlow).not.toContain("proxies:");

    // 覆盖 duplicate manual node 与 non-string node.name 分支
    const dupManual = renderRawYamlSubscription({
      rawYaml: "mixed-port: 7897\nproxies:\n  - {name: Manual-A, type: ss, server: 1.1.1.1, port: 80}\n  - {name: Manual-A, type: ss, server: 2.2.2.2, port: 80}\n  - {type: direct}\n",
      nodes: [
        { name: 123 as unknown as string, type: "ss", server: "s1.example.com", port: 443, cipher: "aes-128-gcm", password: "p" } as ParsedNode,
        vlessNode,
      ],
    });
    expect(dupManual).toContain("Manual-A");
    expect(dupManual).toContain("123");

    const collisionSequence = renderRawYamlSubscription({
      rawYaml: "mixed-port: 7897\nglobal-client-fingerprint: safari\nrules:\n  - \"MATCH,DIRECT\"\n",
      nodes: [
        { name: "Edge", type: "vless", server: "1.example.com", port: 443, uuid: "11111111-1111-1111-1111-111111111111", tls: true } as ParsedNode,
        { name: "Edge (2)", type: "anytls", server: "2.example.com", port: 443, password: "p2" } as ParsedNode,
        { name: "Edge", type: "vmess", server: "3.example.com", port: 443, uuid: "11111111-1111-1111-1111-111111111113", alterId: 0, cipher: "auto", tls: false } as ParsedNode,
        { name: "Edge", type: "trojan", server: "4.example.com", port: 443, password: "p4", "client-fingerprint": "firefox" } as ParsedNode,
        null as unknown as ParsedNode,
      ],
    });
    expect(collisionSequence).toContain("Edge (3)");
    expect(collisionSequence).toContain("Edge (4)");
    expect(collisionSequence).toContain("client-fingerprint: firefox");
  });
});
