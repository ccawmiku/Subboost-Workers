import { describe, expect, it } from "vitest";
import { loadMihomoYaml } from "@subboost/core/config/yaml-schema";
import { parseSubscription } from "@subboost/core/parser";
import { getInformationNodeId, INFORMATION_NODE_HOST, INFORMATION_NODE_PATH } from "@subboost/core/subscription/information-node";
import { mergeParsedSourceNodes } from "@subboost/core/subscription/source-node-refresh";
import type { ParsedNode, VLESSNode } from "@subboost/core/types/node";
import { prepareRefreshCacheResult } from "./refresh-cache-result";
import { refreshNodeSnapshot } from "./refresh-node-snapshot";

const SOURCE = { id: "information", type: "url", content: "https://subboost.example/info" };
const UUID_A = "00000000-0000-4000-8000-000000000011";
const UUID_B = "00000000-0000-4000-8000-000000000012";
const LEGACY_UUID = "00000000-0000-4000-8000-000000000001";
const ordinary: ParsedNode = { name: "Personal proxy", type: "ss", server: "proxy.example", port: 443, cipher: "aes-128-gcm", password: "fixture" };

function information(name: string, uuid: string, server = INFORMATION_NODE_HOST, path = `${INFORMATION_NODE_PATH}${uuid}`): VLESSNode {
  return { name, type: "vless", server, port: 443, uuid, network: "ws", tls: true,
    udp: false, servername: server, "ws-opts": { path, headers: { Host: server } } };
}

function asNodes(nodes: ParsedNode[]): ParsedNode[] {
  const parsed = parseSubscription(JSON.stringify({ proxies: nodes }));
  expect(parsed.errors).toEqual([]);
  return parsed.nodes;
}

describe("information nodes through the existing subscription pipeline", () => {
  it("preserves positions, selection references, unrelated nodes, and manual names after refresh", async () => {
    const oldName = "华纳云B · 剩余 635.4 GB";
    const newName = "华纳云B · 剩余 629.2 GB";
    const manualName = "My preferred label";
    const incoming = asNodes([information(oldName, UUID_A), information("Azure A · 剩余 72.8 GB", UUID_B)]);
    const initial = mergeParsedSourceNodes([ordinary], incoming, [], { sourceId: SOURCE.id });
    const storedNodes = initial.nodes.map((node) => getInformationNodeId(node) === UUID_B ? { ...node, name: manualName } : node);
    const config = {
      sources: [SOURCE], template: "minimal", enabledGroups: ["select", "auto"], smartNodeMatchingEnabled: false,
      customProxyGroups: [{ id: "display", name: "Dashboard", groupType: "select", enabled: true,
        advanced: { extraMembers: [{ kind: "node", name: oldName }] } }],
      proxyGroupAdvanced: {
        select: { memberOrder: [{ kind: "node", name: oldName }, { kind: "node", name: manualName }] },
        auto: { extraMembers: [{ kind: "node", name: oldName }] },
      },
    };
    const refreshedNodes = asNodes([information("Azure A · 剩余 60.1 GB", UUID_B), information(newName, UUID_A), information(newName, UUID_A)]);
    expect(refreshedNodes).toHaveLength(2);
    const snapshot = await refreshNodeSnapshot({ config, storedNodes, urls: [], fetchUrlNodes: async () => ({ ok: true, nodes: refreshedNodes }) });

    expect(snapshot.nodes.map(({ name }) => name)).toEqual([ordinary.name, newName, manualName]);
    expect(snapshot.nodes[0]).toMatchObject(ordinary);
    expect(snapshot.nodes.map(getInformationNodeId)).toEqual([undefined, UUID_A, UUID_B]);
    expect([...snapshot.renameMap!]).toEqual([[oldName, newName]]);

    const result = prepareRefreshCacheResult({ config, snapshot, maxNodesPerSubscription: 20 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    const generated = loadMihomoYaml(result.generatedYaml) as { "proxy-groups": { name: string; type: string; proxies: string[] }[] };
    expect(generated["proxy-groups"].find((group) => group.name === "Dashboard")?.proxies).toContain(newName);
    expect(generated["proxy-groups"].find((group) => group.type === "url-test")?.proxies).toEqual([ordinary.name]);
  });

  it("migrates only the exact legacy shapes and keeps group references through simultaneous name changes", async () => {
    const legacy = information("First", LEGACY_UUID, "old-feed.example", "/traffic-only/huanayun");
    const lookalike = information("Third-party node", LEGACY_UUID, "old-feed.example", "/traffic-only/other");
    expect(getInformationNodeId(lookalike)).toBeUndefined();
    const storedNodes = mergeParsedSourceNodes([lookalike], asNodes([legacy, information("Second", UUID_B)]), [], { sourceId: SOURCE.id }).nodes;
    const config = { sources: [SOURCE], proxyGroupAdvanced: {
      select: { extraMembers: [{ kind: "node", name: "First" }, { kind: "node", name: "Second" }] },
    } };
    const snapshot = await refreshNodeSnapshot({ config, storedNodes, urls: [], fetchUrlNodes: async () => ({
      ok: true, nodes: asNodes([information("Second", LEGACY_UUID), information("Third", UUID_B)]),
    }) });
    expect(snapshot.nodes.map((node) => node.name)).toEqual([lookalike.name, "Second", "Third"]);
    expect(snapshot.nodes[1]).toMatchObject({ server: INFORMATION_NODE_HOST, uuid: LEGACY_UUID });
    const result = prepareRefreshCacheResult({ config, snapshot, maxNodesPerSubscription: 20 });
    expect(result).toMatchObject({ ok: true, refreshedConfig: { proxyGroupAdvanced: { select: {
      extraMembers: [{ kind: "node", name: "Second" }, { kind: "node", name: "Third" }],
    } } } });
  });

  it("matches across VLESS URI and YAML and keeps same-name distinct identities in parser and refresh", () => {
    const node = information("相同名称", UUID_A);
    const params = new URLSearchParams({ security: "tls", encryption: "none", type: "ws", sni: node.server,
      host: node.server, path: node["ws-opts"]!.path! });
    const vless = `vless://${UUID_A}@${node.server}:443?${params}#${encodeURIComponent(node.name)}`;
    const parsed = parseSubscription(btoa(vless));
    expect(parsed.errors).toEqual([]);
    expect(parsed.nodes.map(getInformationNodeId)).toEqual([UUID_A]);
    const descriptor = { sourceId: SOURCE.id };
    const stored = mergeParsedSourceNodes([], [...parsed.nodes, information(node.name, UUID_B)], [], descriptor);
    expect(stored.nodes.map(({ name }) => name)).toEqual([node.name, `${node.name} (2)`]);
    const refreshed = mergeParsedSourceNodes(stored.nodes, asNodes([
      information("B updated", UUID_B), information("A updated", UUID_A),
    ]), [], descriptor);
    expect(refreshed.nodes.map(({ name }) => name)).toEqual(["A updated", "B updated"]);
  });

  it("preserves ordinary empty fetch snapshots but clears the final node for an authoritative local empty feed", async () => {
    const storedNodes = mergeParsedSourceNodes([], [information("Old", UUID_A)], [], { sourceId: SOURCE.id }).nodes;
    const config = { sources: [SOURCE] };
    const external = await refreshNodeSnapshot({ config, storedNodes, urls: [], fetchUrlNodes: async () => ({ ok: true, nodes: [] }) });
    expect(external).toMatchObject({ nodes: storedNodes, failedSourceCount: 1 });
    expect(prepareRefreshCacheResult({ config, snapshot: external, maxNodesPerSubscription: 20 }))
      .toMatchObject({ ok: false, reason: "all_sources_failed" });
    const local = await refreshNodeSnapshot({ config, storedNodes, urls: [], fetchUrlNodes: async () => ({
      ok: true, authoritativeEmpty: true, nodes: [],
    }) });
    expect(local).toMatchObject({ nodes: [], authoritativeEmpty: true, refreshedSourceCount: 1, failedSourceCount: 0 });
    expect(prepareRefreshCacheResult({ config, snapshot: local, maxNodesPerSubscription: 20 }))
      .toMatchObject({ ok: true, nodeCount: 0 });
  });
});
