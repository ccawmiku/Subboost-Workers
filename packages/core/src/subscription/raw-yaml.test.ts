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
});
