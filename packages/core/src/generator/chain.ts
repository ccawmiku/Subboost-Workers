/**
 * 中转代理组生成器 (dialer-proxy 语法)
 * 
 * 实现原理：
 * 1. 创建中转代理组（proxy-group），包含用于中转的节点
 * 2. 给目标节点添加 dialer-proxy 属性，指向中转代理组
 */

import type { ParsedNode } from "@subboost/core/types/node";
import type { DialerProxyGroup } from "@subboost/core/types/template-config";
import { DEFAULT_LOAD_BALANCE_STRATEGY, type ProxyGroup, type ProxyGroupGroupType } from "@subboost/core/types/config";
import { DEFAULT_HEALTH_CHECK_OPTIONS } from "@subboost/core/config/health-check";
import { buildTypedProxyGroup, uniqueProxyNames } from "./proxy-group-type";
import { dialerMemberId } from "../proxy-group-targets";
import { normalizeGroupTestInterval } from "../proxy-group-advanced";

/** One shared plan for exports, member editing and preview. Generated names never shadow user names. */
export function planDialerRoutes(nodes: ParsedNode[], groups: DialerProxyGroup[], groupNames: Iterable<string> = []) {
  const byName = new Map(nodes.map((node) => [node.name, node]));
  const availableGroups = new Set(groupNames);
  const active = (groups || []).filter((group) => group && group.enabled !== false);
  const used = new Set([...byName.keys(), ...availableGroups, ...active.map((group) => group.name)]);
  const allocate = (base: string) => {
    let name = base;
    let suffix = 2;
    while (used.has(name)) name = `${base} (${suffix++})`;
    used.add(name);
    return name;
  };
  const routeNames: Record<string, string> = {};
  const routes: Array<{ group: DialerProxyGroup; name: string; proxies: string[] }> = [];
  const clones: ParsedNode[] = [];
  const names = (value: unknown): string[] => Array.isArray(value) ? uniqueProxyNames(value.filter((name): name is string => typeof name === "string").map((name) => name.trim())) : [];
  for (const group of active) {
    const relays = names(group.relayNodes).filter((name) => name === "DIRECT" || byName.has(name) || availableGroups.has(name));
    const targets = names(group.targetNodes).filter((name) => byName.has(name));
    if (group.preserveDirect !== true || !relays.length || !targets.length) continue;
    const name = allocate(`${group.name} · 中转线路`);

    const proxies = targets.map((target) => {
      const cloneName = allocate(`${target} · 经 ${group.name}`);
      routeNames[dialerMemberId(group.id, target)] = cloneName;
      clones.push({ ...byName.get(target)!, name: cloneName, "dialer-proxy": group.name } as ParsedNode);
      return cloneName;
    });
    routes.push({ group, name, proxies });
  }
  return {
    nodes: [...applyDialerProxy(nodes, active.filter((group) => group.preserveDirect !== true && names(group.relayNodes).length > 0)), ...clones],
    clones,
    routeNames,
    routes,
  };
}

export function generateDialerRouteGroups(plan: ReturnType<typeof planDialerRoutes>, testUrl: string, testInterval: number): ProxyGroup[] {
  return plan.routes.map(({ group, name, proxies }) => buildTypedProxyGroup({
    name, proxies, groupType: group.type,
    testUrl: group.testUrl || testUrl,
    testInterval: normalizeGroupTestInterval(group.testInterval) ?? testInterval,
    strategy: group.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY,
    urlTestLazy: false,
  }));
}

export interface DialerProxyGroupConfig {
  id: string;
  name: string;
  relayNodes: string[];      // 中转节点
  targetNodes: string[];     // 使用此中转的目标节点
  type: ProxyGroupGroupType;
}

function resolveDialerGroupProxies(group: DialerProxyGroup): string[] {
  if (group.type === "direct-first") return uniqueProxyNames(["DIRECT", ...group.relayNodes]);
  if (group.type === "reject-first") return uniqueProxyNames(["REJECT", ...group.relayNodes]);
  return uniqueProxyNames(group.relayNodes);
}

/**
 * 生成中转代理组（作为 proxy-groups 的一部分）
 */
export function generateDialerProxyGroups(
  groups: DialerProxyGroup[],
  testUrl: string = DEFAULT_HEALTH_CHECK_OPTIONS.testUrl,
  testInterval: number = DEFAULT_HEALTH_CHECK_OPTIONS.testInterval,
  proxyProviderNames: string[] = []
): Array<Record<string, unknown>> {
  const providerUse = proxyProviderNames.length > 0 ? { use: proxyProviderNames } : {};
  return groups
    .map((group) => ({ group, proxies: resolveDialerGroupProxies(group) }))
    .filter(({ proxies }) => proxies.length > 0)
    .map((group) => {
      return buildTypedProxyGroup({
        name: group.group.name,
        groupType: group.group.type,
        proxies: group.proxies,
        testUrl: group.group.testUrl || testUrl,
        testInterval: normalizeGroupTestInterval(group.group.testInterval) ?? testInterval,
        strategy: group.group.strategy ?? DEFAULT_LOAD_BALANCE_STRATEGY,
        extraFields: group.group.preserveDirect === true ? {} : providerUse,
        urlTestLazy: group.group.preserveDirect !== true,
      });
    });
}

/**
 * 给目标节点添加 dialer-proxy 属性
 * 返回修改后的节点列表
 */
export function applyDialerProxy(
  nodes: ParsedNode[],
  groups: DialerProxyGroup[]
): ParsedNode[] {
  // 构建节点名 -> 中转组名的映射
  const nodeToDialer = new Map<string, string>();

  for (const group of groups) {
    for (const targetNode of group.targetNodes) {
      // 一个节点只能使用一个中转组
      if (!nodeToDialer.has(targetNode)) {
        nodeToDialer.set(targetNode, group.name);
      }
    }
  }

  // 修改节点，添加 dialer-proxy
  return nodes.map((node) => {
    const dialerName = nodeToDialer.get(node.name);
    if (dialerName) {
      return {
        ...node,
        "dialer-proxy": dialerName,
      } as ParsedNode & { "dialer-proxy": string };
    }
    return node;
  });
}

/**
 * 获取所有使用中转的节点名称
 */
export function getDialerTargetNodes(groups: DialerProxyGroup[]): Set<string> {
  const targetNodes = new Set<string>();
  for (const group of groups) {
    for (const node of group.targetNodes) {
      targetNodes.add(node);
    }
  }
  return targetNodes;
}

/**
 * 获取所有中转节点名称（不应作为目标节点使用）
 */
export function getDialerRelayNodes(groups: DialerProxyGroup[]): Set<string> {
  const relayNodes = new Set<string>();
  for (const group of groups) {
    for (const node of group.relayNodes) {
      relayNodes.add(node);
    }
  }
  return relayNodes;
}

/**
 * 验证中转配置
 */
export function validateDialerConfig(
  nodes: ParsedNode[],
  group: DialerProxyGroup
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const nodeNames = new Set(nodes.map((n) => n.name));
  const builtinRelays = new Set<string>(["DIRECT"]);

  // 检查中转节点是否存在
  for (const relayNode of group.relayNodes) {
    if (builtinRelays.has(relayNode)) continue;
    if (!nodeNames.has(relayNode)) {
      errors.push(`中转节点 "${relayNode}" 不存在`);
    }
  }

  // 检查目标节点是否存在
  for (const targetNode of group.targetNodes) {
    if (!nodeNames.has(targetNode)) {
      errors.push(`目标节点 "${targetNode}" 不存在`);
    }
  }

  // 检查中转节点和目标节点是否有重叠
  const relaySet = new Set(group.relayNodes);
  for (const targetNode of group.targetNodes) {
    if (relaySet.has(targetNode)) {
      errors.push(`节点 "${targetNode}" 不能同时作为中转节点和目标节点`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
