import type { ConfigState } from "@subboost/ui/store/config-store/definitions";
import { getNodeSourceIds } from "@subboost/core/subscription/node-source-state";
import { DEFAULT_NODE_NAME_TEMPLATE } from "@subboost/core/node-name-template";
import { tryNormalizeSubscriptionUrlInput } from "@subboost/core/subscription/url-input";
import {
  hasSubscriptionUserInfo,
  mergeSubscriptionUserInfo,
  normalizeSubscriptionUserInfo,
  resolveSubscriptionUserInfo,
  type SubscriptionUserInfo,
} from "@subboost/core/subscription/subscription-userinfo";

export function buildSubscriptionEditorPayload(
  state: Omit<ConfigState, "template"> & { template: string },
  { name: subscriptionName, autoUpdateInterval: nextAutoUpdateInterval, smartNodeMatchingEnabled }: {
    name: string;
    autoUpdateInterval: number | null;
    smartNodeMatchingEnabled: boolean;
  },
) {
  const {
    sources: storeSources, nodes, template, appliedTemplateId, subscriptionMode, rawYaml, nodeNameFilter, deletedNodeNames, deletedNodes,
    enabledProxyGroups, hiddenProxyGroups, customRules, ruleOrder, customProxyGroups, customRuleSets, builtinRuleEdits,
    moduleRuleEditWarningAccepted, dialerProxyGroups, proxyGroupNameOverrides, listenerPorts, dnsYaml,
    ruleProviderBaseUrl, testUrl, testInterval, sharedHealthChecks, cnIpNoResolve, experimentalCnUseCnRuleSet,
  } = state;
  const subscriptionInfo: SubscriptionUserInfo = {};
  const sourceSubscriptionInfoById = new Map<string, SubscriptionUserInfo>();
  for (const source of storeSources) {
    const sourceNodes = nodes.filter((node) => getNodeSourceIds(node).includes(source.id));
    const resolvedSourceInfo = resolveSubscriptionUserInfo(source.subscriptionUserInfo, sourceNodes);
    if (!hasSubscriptionUserInfo(resolvedSourceInfo)) continue;
    sourceSubscriptionInfoById.set(source.id, resolvedSourceInfo);
    mergeSubscriptionUserInfo(subscriptionInfo, resolvedSourceInfo);
  }
  const hasSubscriptionInfo = hasSubscriptionUserInfo(subscriptionInfo);

  return {
    name: subscriptionName,
    templateId: appliedTemplateId,
    autoUpdateInterval: nextAutoUpdateInterval,
    urls: storeSources
      .filter((s) => s.type === "url")
      .map((s) => s.content)
      .filter((u): u is string => typeof u === "string")
      .map((u) => tryNormalizeSubscriptionUrlInput(u) ?? u.trim())
      .filter(Boolean),
    nodes,
    ...(hasSubscriptionInfo ? { subscriptionInfo } : {}),
    // 订阅链接存储“结构化配置 + 节点列表”用于生成配置
    config: {
      ...(subscriptionMode === "yaml" ? { subscriptionMode: "yaml" } : {}),
      ...(subscriptionMode === "yaml" || rawYaml ? { rawYaml } : {}),
      template,
      appliedTemplateId,
      smartNodeMatchingEnabled,
      nodeNameFilter,
      // 用于“我的订阅 → 编辑”恢复输入源（保留 YAML/节点链接/多个 URL 的顺序）
      sources: storeSources
      .filter((s) => typeof s?.content === "string" && s.content.trim())
        .map((s) => {
          const sourceSubscriptionUserInfo = normalizeSubscriptionUserInfo(
            sourceSubscriptionInfoById.get(s.id) ?? s.subscriptionUserInfo
          );
          return {
            id: s.id,
            type: s.type,
            content:
              s.type === "url"
                ? (tryNormalizeSubscriptionUrlInput(s.content) ?? s.content.trim())
                : s.content,
            ...(typeof s.tag === "string" && s.tag.trim() ? { tag: s.tag.trim() } : {}),
            nameTemplate:
              typeof s.nameTemplate === "string" && s.nameTemplate.trim()
                ? s.nameTemplate.trim()
                : DEFAULT_NODE_NAME_TEMPLATE,
            ...(hasSubscriptionUserInfo(sourceSubscriptionUserInfo)
              ? { subscriptionUserInfo: sourceSubscriptionUserInfo }
              : {}),
            ...(s.type === "url" && s.useProxyProviders ? { useProxyProviders: true } : {}),
            ...(s.type === "url" && !s.useProxyProviders && s.fetchMode === "tunnel" ? { fetchMode: "tunnel" } : {}),
            ...(s.type === "url" && typeof s.userinfoUrl === "string" && s.userinfoUrl.trim()
              ? { userinfoUrl: tryNormalizeSubscriptionUrlInput(s.userinfoUrl) ?? s.userinfoUrl.trim() }
              : {}),
            ...(s.type === "url" && typeof s.userinfoUserAgent === "string" && s.userinfoUserAgent.trim()
              ? { userinfoUserAgent: s.userinfoUserAgent.trim() }
              : {}),
            ...(typeof s.lastParsedTag === "string" && s.lastParsedTag.trim()
              ? { lastParsedTag: s.lastParsedTag.trim() }
              : {}),
            ...(typeof s.lastParsedNameTemplate === "string" && s.lastParsedNameTemplate.trim()
              ? { lastParsedNameTemplate: s.lastParsedNameTemplate.trim() }
              : {}),
            ...(s.type === "url"
              ? {
                  lastParsedContent:
                    typeof s.lastParsedContent === "string" && s.lastParsedContent.trim()
                      ? (tryNormalizeSubscriptionUrlInput(s.lastParsedContent) ?? s.lastParsedContent.trim())
                      : (tryNormalizeSubscriptionUrlInput(s.content) ?? s.content.trim()),
                }
              : typeof s.lastParsedContent === "string" && s.lastParsedContent.trim()
                ? { lastParsedContent: s.lastParsedContent.trim() }
                : {}),
          };
        }),
      deletedNodeNames,
      deletedNodes,
      enabledGroups: enabledProxyGroups,
      enabledRules: enabledProxyGroups,
      hiddenProxyGroups,
      customRules,
      ruleOrder,
      customProxyGroups,
      customRuleSets,
      builtinRuleEdits,
      proxyGroupAdvanced: state.proxyGroupAdvanced,
      proxyGroupAdvancedModeEnabled: Boolean(state.proxyGroupAdvancedModeEnabled),
      moduleRuleEditWarningAccepted,
      dialerProxyGroups,
      proxyGroupNameOverrides,
      proxyGroupOrder: state.proxyGroupOrder,
      listenerPorts,
      groupListeners: state.groupListeners,
      dnsYaml,
      mixedPort: state.mixedPort,
      allowLan: state.allowLan,
      ruleProviderBaseUrl,
      testUrl,
      testInterval,
      sharedHealthChecks,
      cnIpNoResolve,
      experimentalCnUseCnRuleSet,
      autoSelectStrategy: "url-test",
    },
  };
}
