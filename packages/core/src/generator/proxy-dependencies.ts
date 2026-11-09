import type { ParsedNode } from "../types/node";
import type { ProxyGroup } from "../types/config";

/** Include node dialers, not only group membership: a route can recurse through its landing node. */
export function assertNoProxyCycles(nodes: ParsedNode[], groups: ProxyGroup[], providers: Record<string, unknown> = {}): void {
  const names = new Set(nodes.map((node) => node.name));
  for (const group of groups) {
    if (typeof group.name !== "string" || !group.name.trim()) continue;
    if (names.has(group.name)) throw new Error(`代理或分组名称重复：${group.name}`);
    names.add(group.name);
  }
  const dependencies = new Map<string, string[]>();
  for (const node of nodes) {
    const dialer = node["dialer-proxy"];
    dependencies.set(node.name, typeof dialer === "string" ? [dialer] : []);
  }
  const providerMembers = new Map<string, string[]>();
  for (const [name, raw] of Object.entries(providers)) {
    if (!raw || typeof raw !== "object") continue;
    const provider = raw as Record<string, unknown>;
    if (!Array.isArray(provider.payload)) continue;
    const members: string[] = [];
    for (const item of provider.payload) {
      if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
      members.push(item.name);
      const override = provider.override && typeof provider.override === "object" ? provider.override as Record<string, unknown> : {};
      const dialer = override["dialer-proxy"] ?? item["dialer-proxy"];
      dependencies.set(item.name, [...new Set([...(dependencies.get(item.name) ?? []), ...(typeof dialer === "string" ? [dialer] : [])])]);
    }
    providerMembers.set(name, members);
  }
  for (const group of groups) dependencies.set(group.name, [
    ...(group.proxies ?? []), ...(group.use ?? []).flatMap((name) => providerMembers.get(name) ?? []),
  ]);
  const done = new Set<string>();
  const active = new Set<string>();
  const path: string[] = [];
  const visit = (name: string) => {
    if (active.has(name)) {
      throw new Error(`代理依赖形成循环：${[...path.slice(path.indexOf(name)), name].join(" → ")}`);
    }
    if (done.has(name) || !dependencies.has(name)) return;
    active.add(name);
    path.push(name);
    for (const target of dependencies.get(name)!) visit(target);
    path.pop();
    active.delete(name);
    done.add(name);
  };
  for (const name of dependencies.keys()) visit(name);
}
