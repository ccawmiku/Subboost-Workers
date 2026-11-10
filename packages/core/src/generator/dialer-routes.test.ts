import { describe, expect, it } from "vitest";
import type { ParsedNode } from "../types/node";
import type { DialerProxyGroup } from "../types/template-config";
import { generateClashConfig, type GenerateOptions } from "./index";
import { reconcileNodeNameReferences } from "../subscription/node-name-references";
import { planDialerRoutes } from "./chain";
import { assertNoProxyCycles } from "./proxy-dependencies";
import { buildGenerateOptionsFromConfig } from "../subscription/config-utils";
import { validateSubBoostTemplateConfig } from "../templates/config-template";
import { validConfig } from "../templates/config-template.test-helpers";

const node = (name: string): ParsedNode => ({ name, type: "ss", server: "example.com", port: 443,
  cipher: "aes-128-gcm", password: "test-only" } as ParsedNode);
const relay: DialerProxyGroup = { id: "relay", name: "香港入口", type: "select", preserveDirect: true,
  relayNodes: ["HK"], targetNodes: ["VPS"] };
const options = (): GenerateOptions => ({
  nodes: [node("HK"), node("VPS")], dialerProxyGroups: [relay],
  userConfig: { enabledGroups: ["auto"], dnsYaml: "", testInterval: 300 },
  customProxyGroups: [{ id: "failover", name: "VPS 回退", emoji: "", groupType: "fallback",
    advanced: { testInterval: 30, excludedMembers: [{ kind: "node", name: "HK" }],
      extraMembers: [{ kind: "dialer", id: "relay" }],
      memberOrder: [{ kind: "node", name: "VPS" }, { kind: "dialer", id: "relay" }] } }],
});

describe("independent dialer routes", () => {
  it("keeps direct and chained versions of the same VPS in an ordered fallback group", () => {
    const config = generateClashConfig(options());
    expect(config.proxies?.find((item) => item.name === "VPS")).not.toHaveProperty("dialer-proxy");
    expect(config.proxies?.find((item) => item.name === "VPS · 经 香港入口"))
      .toMatchObject({ "dialer-proxy": "香港入口", server: "example.com" });
    expect(config["proxy-groups"]?.find((item) => item.name === "VPS 回退"))
      .toMatchObject({ type: "fallback", interval: 30, proxies: ["VPS", "VPS · 经 香港入口"] });
    expect(config["proxy-groups"]?.find((item) => item.name === "香港入口 · 中转线路"))
      .toBeUndefined();
    expect(config["proxy-groups"]?.find((item) => item.name === "⚡ 自动选择"))
      .toMatchObject({ interval: 300, proxies: ["HK", "VPS"] });
  });

  it("follows stable references after rename and omits disabled or unusable routes", () => {
    const input = options();
    input.dialerProxyGroups = [{ ...relay, name: "新入口" }];
    expect(generateClashConfig(input)["proxy-groups"]?.find((item) => item.name === "VPS 回退")?.proxies)
      .toEqual(["VPS", "VPS · 经 新入口"]);
    for (const patch of [{ enabled: false }, { relayNodes: ["Missing"] }, { targetNodes: [] }]) {
      input.dialerProxyGroups = [{ ...relay, ...patch }];
      const config = generateClashConfig(input);
      expect(config["proxy-groups"]?.find((item) => item.name === "VPS 回退")?.proxies).toEqual(["VPS"]);
      expect(config.proxies).toHaveLength(2);
    }
  });

  it("allocates unique names and supports multiple independent routes to one VPS", () => {
    const plan = planDialerRoutes([node("HK"), node("VPS"), node("VPS · 经 香港入口")],
      [relay, { ...relay, id: "second", name: "第二入口" }], ["香港入口 · 中转线路"]);
    expect(plan.routeNames[JSON.stringify(["relay", "VPS"])]).toBe("VPS · 经 香港入口 (2)");
    expect(plan.clones.map((item) => item.name)).toEqual(["VPS · 经 香港入口 (2)", "VPS · 经 第二入口"]);
    expect(plan.nodes.find((item) => item.name === "VPS")).not.toHaveProperty("dialer-proxy");
  });

  it("preserves legacy routing unless independent routes are enabled", () => {
    const input = options();
    input.dialerProxyGroups = [{ ...relay, preserveDirect: undefined }];
    const config = generateClashConfig(input);
    expect(config.proxies).toHaveLength(2);
    expect(config.proxies?.find((item) => item.name === "VPS")).toHaveProperty("dialer-proxy", "香港入口");
    expect(config["proxy-groups"]?.some((item) => item.name.endsWith("中转线路"))).toBe(false);
  });

  it.each(["url-test", "fallback", "load-balance"] as const)("applies independent and inherited intervals to %s", (groupType) => {
    const input = options();
    input.dialerProxyGroups = [{ ...relay, type: groupType, testInterval: 60 }];
    input.customProxyGroups![0].groupType = groupType;
    input.proxyGroupAdvanced = { auto: { testInterval: 0 } };
    const config = generateClashConfig(input);
    expect(config["proxy-groups"]?.find((item) => item.name === "香港入口")?.interval).toBe(60);
    expect(config["proxy-groups"]?.find((item) => item.name === "香港入口 · 中转线路")?.interval).toBeUndefined();
    expect(config["proxy-groups"]?.find((item) => item.name === "VPS 回退")?.interval).toBe(30);
    expect(config["proxy-groups"]?.find((item) => item.name === "⚡ 自动选择")?.interval).toBe(0);
  });

  it("rejects cycles that pass through a route and its dialer", () => {
    const input = options();
    input.dialerProxyGroups = [{ ...relay, relayNodes: ["VPS 回退"] }];
    expect(() => generateClashConfig(input)).toThrow(/代理依赖形成循环：.*香港入口/);
    expect(() => assertNoProxyCycles([], [{ name: "entry", type: "select", use: ["inline"] }], {
      inline: { payload: [{ name: "landing", "dialer-proxy": "entry" }] },
    })).toThrow(/landing → entry → landing/);
    expect(() => assertNoProxyCycles([node("VPS")], [{ name: "VPS", type: "select", proxies: ["DIRECT"] }]))
      .toThrow(/名称重复/);
  });

  it("round-trips route references, preservation mode and intervals through saved templates", () => {
    const template = validConfig({ testInterval: 0, dialerProxyGroups: [{ ...relay, testInterval: 60 }],
      proxyGroupAdvanced: { auto: { testInterval: 0, extraMembers: [{ kind: "dialer", id: relay.id }] } },
      customProxyGroups: options().customProxyGroups });
    const checked = validateSubBoostTemplateConfig(JSON.parse(JSON.stringify(template)));
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error(checked.error);
    expect(checked.config.dialerProxyGroups[0]).toMatchObject({ preserveDirect: true, testInterval: 60 });
    expect(checked.config.proxyGroupAdvanced?.auto).toMatchObject({ testInterval: 0, extraMembers: [{ kind: "dialer", id: relay.id }] });
    const normalized = buildGenerateOptionsFromConfig(template as unknown as Record<string, unknown>, { nodes: options().nodes });
    expect(normalized.dialerProxyGroups?.[0]).toMatchObject({ preserveDirect: true, testInterval: 60 });
  });
  it("expands saved group references in place and permits selecting one of several landings", () => {
    const input = options(); input.nodes.push(node("Second VPS"));
    input.dialerProxyGroups = [{ ...relay, targetNodes: ["VPS", "Second VPS"] }];
    input.customProxyGroups![0].advanced!.excludedMembers!.push({ kind: "node", name: "Second VPS" });
    let group = generateClashConfig(input)["proxy-groups"]!.find((item) => item.name === "VPS 回退")!;
    expect(group.proxies).toEqual(["VPS", "VPS · 经 香港入口", "Second VPS · 经 香港入口"]);
    input.customProxyGroups![0].advanced!.extraMembers = [{ kind: "dialer", id: "relay", target: "Second VPS" }];
    group = generateClashConfig(input)["proxy-groups"]!.find((item) => item.name === "VPS 回退")!;
    expect(group.proxies).toEqual(["VPS", "Second VPS · 经 香港入口"]);
    expect(generateClashConfig(input)["proxy-groups"]!.some((item) => item.name.includes("· 中转线路"))).toBe(false);
  });

  it("keeps individual landing references when source nodes are renamed", () => {
    const config = { proxyGroupAdvanced: { auto: { extraMembers: [{ kind: "dialer", id: "relay", target: "Old VPS" }] } } };
    const next = reconcileNodeNameReferences(config, { nodes: [node("New VPS")], renameMap: new Map([["Old VPS", "New VPS"]]) });
    expect(next.proxyGroupAdvanced.auto.extraMembers).toEqual([{ kind: "dialer", id: "relay", target: "New VPS" }]);
  });
  it("binds single landing listeners directly and uses a hidden selector only for multiple landings", () => {
    const input = options();
    input.groupListeners = [{ id: "listener", target: { kind: "dialer", id: "relay" }, port: 19001 }];
    let config = generateClashConfig(input);
    expect(config.listeners?.[0]).toMatchObject({ proxy: "VPS · 经 香港入口" });
    input.nodes.push(node("Second VPS"));
    input.dialerProxyGroups = [{ ...relay, targetNodes: ["VPS", "Second VPS"] }];
    config = generateClashConfig(input);
    expect(config["proxy-groups"]!.find((group) => group.name === "香港入口 · 中转线路")).toMatchObject({ hidden: true, type: "select" });
  });

});
