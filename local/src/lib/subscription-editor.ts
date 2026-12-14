import { createHash } from "node:crypto";
import { buildGeneratedRuleEntries, type GeneratedRuleEntry } from "@subboost/core/generator/rules";
import { normalizeCustomRuleValue } from "@subboost/core/rules/custom-rule-value";
import { SubscriptionImportError, sanitizePublicErrorText } from "@subboost/core/subscription/import-error";
import type { CustomRule } from "@subboost/core/types/config";
import { buildSubscriptionEditorPayload } from "@subboost/ui/product/home/subscription-editor-payload";
import { hydrateSubscriptionEditor } from "@subboost/ui/product/home/subscription-editor-state";
import { isSourcePendingImport, markSourceAsPendingImport } from "@subboost/ui/product/subscription/source-import-state";
import { createEditorActions } from "@subboost/ui/store/config-store/editor-actions";
import { getGeneratedPolicyTargetContext } from "@subboost/ui/store/config-store/generated-policy-targets";
import type { StoreState, SetState } from "@subboost/ui/store/config-store/store-types";
import type { SubscriptionSource } from "@subboost/ui/store/config-store/definitions";
import { importSourceUrlDirect } from "@local/lib/source-import";
import { normalizeLocalAutoUpdateIntervalSeconds } from "@local/lib/auto-update-policy";
import type { EditorCommand } from "./subscription-edit-schema";
import { MAX_NODES_PER_SUBSCRIPTION, type SubscriptionDetail } from "./subscription-service";

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function orderedRules(state: StoreState) {
  if (state.subscriptionMode === "yaml") return [];
  return buildGeneratedRuleEntries({
    enabledModules: state.enabledProxyGroups, customRules: state.customRules,
    customRuleSets: state.customRuleSets, customProxyGroups: state.customProxyGroups, builtinRuleEdits: state.builtinRuleEdits,
    proxyGroupNameOverrides: state.proxyGroupNameOverrides, ruleOrder: state.ruleOrder,
    experimentalCnUseCnRuleSet: state.experimentalCnUseCnRuleSet, cnIpNoResolve: state.cnIpNoResolve,
    ruleProviderBaseUrl: state.ruleProviderBaseUrl, ...getGeneratedPolicyTargetContext(state.generatedYaml),
  });
}

function rulePositionChanges(before: GeneratedRuleEntry[], after: GeneratedRuleEntry[]) {
  const old = new Map(before.map((rule, index) => [rule.key, { rule, position: index + 1 }]));
  const seen = new Set<string>();
  type Position = { rule: GeneratedRuleEntry; position: number };
  const changes = after.flatMap<{ key: string; before: Position | null; after: Position | null }>((rule, index) => {
    const prior = old.get(rule.key);
    const position = index + 1;
    seen.add(rule.key);
    if (prior && prior.position === position && prior.rule.text === rule.text) return [];
    return [{ key: rule.key, before: prior ?? null, after: { rule, position } }];
  });
  for (const [key, prior] of old) {
    if (!seen.has(key)) changes.push({ key, before: prior, after: null });
  }
  return changes;
}

function ruleShadowWarnings(entries: GeneratedRuleEntry[]) {
  const predicates = new Map<string, string>();
  const suffixes = new Map<string, string>();
  const warnings: Array<{ rule: string; earlierRule: string }> = [];
  for (const entry of entries) {
    const [type, domain] = entry.text.split(",", 3);
    if ((type !== "DOMAIN" && type !== "DOMAIN-SUFFIX") || !domain || domain.length > 253) continue;
    const value = domain.toLowerCase();
    let earlierRule = predicates.get(`${type},${value}`);
    const labels = value.split(".");
    for (let index = 0; !earlierRule && index < labels.length; index++) {
      earlierRule = suffixes.get(labels.slice(index).join("."));
    }
    if (earlierRule) warnings.push({ rule: entry.key, earlierRule });
    else {
      predicates.set(`${type},${value}`, entry.key);
      if (type === "DOMAIN-SUFFIX") suffixes.set(value, entry.key);
    }
  }
  return warnings;
}

function editorSnapshot(state: StoreState, rules: GeneratedRuleEntry[]) {
  return {
    rules, storedRuleOrder: state.ruleOrder, builtinRuleEdits: state.builtinRuleEdits,
    customRules: state.customRules, customRuleSets: state.customRuleSets,
    sources: state.sources.filter((source) => source.content.trim()).map((source) => {
      const { id, type, name, tag, nodeCount } = source;
      const pendingImport = isSourcePendingImport(source);
      return { id, type, name, tag, pendingImport, ...(!pendingImport ? { nodeCount } : {}) };
    }),
    nodes: state.nodes.map(({ name, type }) => ({ name, type })),
    customProxyGroups: state.customProxyGroups, dialerProxyGroups: state.dialerProxyGroups,
    enabledProxyGroups: state.enabledProxyGroups, proxyGroupAdvanced: state.proxyGroupAdvanced,
    proxyGroupOrder: state.proxyGroupOrder, proxyGroupNameOverrides: state.proxyGroupNameOverrides,
    groupListeners: state.groupListeners, listenerPorts: state.listenerPorts,
    deletedNodes: state.deletedNodes.map(({ originName, name }) => ({ originName, name })),
    nodeNameFilter: state.nodeNameFilter, hiddenProxyGroups: state.hiddenProxyGroups,
    template: state.template, appliedTemplateId: state.appliedTemplateId,
    proxyGroupAdvancedModeEnabled: state.proxyGroupAdvancedModeEnabled,
    dnsYaml: state.dnsYaml, mixedPort: state.mixedPort, allowLan: state.allowLan,
    subscriptionMode: state.subscriptionMode, rawYaml: state.rawYaml,
    testUrl: state.testUrl, testInterval: state.testInterval, sharedHealthChecks: state.sharedHealthChecks,
    ruleProviderBaseUrl: state.ruleProviderBaseUrl, cnIpNoResolve: state.cnIpNoResolve,
    experimentalCnUseCnRuleSet: state.experimentalCnUseCnRuleSet,
  };
}

function newEditor(subscription: SubscriptionDetail, commands: EditorCommand[]) {
  const initialState = hydrateSubscriptionEditor(subscription);
  const seed = fingerprint([subscription.id, subscription.updatedAt, commands]).slice(0, 20);
  let sequence = 0;
  let fetches = 0;
  let state: StoreState;
  const set: SetState = (next) => {
    const patch = typeof next === "function" ? next(state) : next;
    if (patch !== state) state = { ...state, ...patch };
  };
  const actions = createEditorActions(set, () => state, {
    makeId: (kind) => `${kind}-${seed}-${++sequence}`,
    loadSource: async (url, options) => {
      if (++fetches > 10) throw new Error("An edit can import at most 10 remote sources.");
      const result = await importSourceUrlDirect({ url, ...options });
      if (!result.ok) throw result.errorInfo ? new SubscriptionImportError(result.errorInfo) : new Error(result.error);
      return { content: result.content, headers: result.headers, parseResult: {
        nodes: result.parsedNodes, errors: result.parseErrors,
        totalParsed: result.parsedNodes.length, totalFailed: result.parseErrors.length,
      }, ...(result.authoritativeEmpty ? { authoritativeEmpty: true as const } : {}) };
    },
  });
  state = { ...initialState, ...actions };
  state.generateConfig();
  return () => state;
}

function mergeSources(current: SubscriptionSource[], sources: SubscriptionSource[]) {
  const existing = new Map(current.map((source) => [source.id, source]));
  if (new Set(sources.map(({ id }) => id)).size !== sources.length) throw new Error("Source IDs must be unique.");
  return sources.map((source) => {
    const previous = existing.get(source.id);
    if (!previous) return source;
    const sameSource = previous.content === source.content && previous.type === source.type &&
      previous.tag === source.tag && previous.nameTemplate === source.nameTemplate &&
      previous.useProxyProviders === source.useProxyProviders && previous.fetchMode === source.fetchMode &&
      previous.userinfoUrl === source.userinfoUrl && previous.userinfoUserAgent === source.userinfoUserAgent;
    const { lastParsedContent, lastParsedTag, lastParsedNameTemplate, subscriptionUserInfo, parsed, nodeCount } = previous;
    const next = { lastParsedContent, lastParsedTag, lastParsedNameTemplate, subscriptionUserInfo, parsed, nodeCount, ...source };
    return sameSource ? next : markSourceAsPendingImport(next);
  });
}

function validateNewRules(state: StoreState, rules: CustomRule[]): CustomRule[] {
  const ids = new Set(state.customRules.map(({ id }) => id));
  return rules.map((rule) => {
    if (rule.id && ids.has(rule.id)) throw new Error("Custom rule IDs must be unique.");
    if (rule.id) ids.add(rule.id);
    return asValidCustomRule(rule);
  });
}

function asValidCustomRule(rule: CustomRule): CustomRule {
  const value = normalizeCustomRuleValue(rule.type, rule.value.trim());
  if (!value.ok) throw new Error("Invalid custom rule value.");
  return { ...rule, value: value.value };
}

function moveRules(state: StoreState, keys: string[], anchor: { before?: string; after?: string }) {
  const rules = orderedRules(state);
  const order = rules.slice(0, -1).map(({ key }) => key);
  const unique = new Set(keys);
  const target = anchor.before ?? anchor.after;
  if (!target || Boolean(anchor.before) === Boolean(anchor.after) || !keys.length ||
      unique.size !== keys.length || keys.some((key) => !order.includes(key)) || unique.has(target)) {
    throw new Error("Select unique active rule keys and exactly one unselected before/after anchor.");
  }
  const remaining = order.filter((key) => !unique.has(key));
  const index = anchor.before === rules.at(-1)?.key ? remaining.length : remaining.indexOf(target);
  if (index < 0) throw new Error("Rule ordering anchor does not exist.");
  remaining.splice(index + (anchor.after ? 1 : 0), 0, ...order.filter((key) => unique.has(key)));
  state.setRuleOrder(remaining, true);
}

type Metadata = { name: string; autoUpdateInterval: number | null; smartNodeMatchingEnabled: boolean };

function requireSource(state: StoreState, id: unknown) {
  const source = state.sources.find((item) => item.id === id);
  if (!source) throw new Error("Source does not exist.");
  return source;
}

function clearOptionalValues(patch: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value === null ? undefined : value]));
}

async function runCommand(get: () => StoreState, meta: Metadata, command: EditorCommand) {
  const state = get();
  const [first, second] = command.args;
  switch (command.action) {
    case "setSubscription": {
      const change = first as Partial<Metadata>;
      if (change.name !== undefined) {
        if (!change.name.trim()) throw new Error("Subscription name is required.");
        meta.name = change.name.trim();
      }
      if (change.autoUpdateInterval !== undefined) {
        meta.autoUpdateInterval = normalizeLocalAutoUpdateIntervalSeconds(change.autoUpdateInterval);
      }
      if (change.smartNodeMatchingEnabled !== undefined) meta.smartNodeMatchingEnabled = change.smartNodeMatchingEnabled;
      return;
    }
    case "setSources":
      state.setSources(mergeSources(state.sources, first as SubscriptionSource[]));
      return;
    case "upsertSource": {
      const source = first as SubscriptionSource;
      const exists = state.sources.some((item) => item.id === source.id);
      state.setSources(mergeSources(state.sources, exists
        ? state.sources.map((item) => item.id === source.id ? source : item) : [...state.sources, source]));
      return;
    }
    case "removeSource":
      requireSource(state, first);
      state.setSources(state.sources.filter((source) => source.id !== first));
      return;
    case "setSourceOrder": {
      const order = first as string[];
      const active = new Map(state.sources.filter((source) => source.content.trim()).map((source) => [source.id, source]));
      if (order.length !== active.size || new Set(order).size !== order.length || order.some((id) => !active.has(id))) {
        throw new Error("Supply each active source ID once.");
      }
      let position = 0;
      state.setSources(state.sources.map((source) =>
        source.content.trim() ? active.get(order[position++])! : source));
      return;
    }
    case "parseSingleSource": {
      const source = requireSource(state, first);
      await state.parseSingleSource(source.id);
      if (requireSource(get(), source.id).error) throw new Error(requireSource(get(), source.id).error);
      return;
    }
    case "parseMultipleSources": {
      const selected = first === undefined ? state.sources : (first as string[]).map((id) => requireSource(state, id));
      await state.parseMultipleSources(selected);
      if (get().parseErrors.length) throw new Error(get().parseErrors[0]);
      return;
    }
    case "parseContent":
      state.parseContent(first as string);
      if (get().parseErrors.length) throw new Error(get().parseErrors[0]);
      return;
    case "moveRules":
      moveRules(state, first as string[], second as { before?: string; after?: string });
      return;
    case "removeCustomRuleById": {
      const index = state.customRules.findIndex(({ id }) => id === first);
      if (index < 0) throw new Error("Custom rule does not exist.");
      state.removeCustomRule(index);
      return;
    }
    case "addCustomRule":
      state.addCustomRule(validateNewRules(state, [first as CustomRule])[0]);
      return;
    case "addCustomRules":
      state.addCustomRules(validateNewRules(state, first as CustomRule[]));
      return;
    case "updateCustomProxyGroup":
      state.updateCustomProxyGroup(first as string, clearOptionalValues(second as Record<string, unknown>));
      return;
    case "updateDialerProxyGroup":
      state.updateDialerProxyGroup(first as string, clearOptionalValues(second as Record<string, unknown>));
      return;
    case "updateCustomRule": {
      const rule = state.customRules.find(({ id }) => id === first);
      if (!rule) throw new Error("Custom rule does not exist.");
      state.updateCustomRule(rule.id, asValidCustomRule({ ...rule, ...second as Partial<CustomRule> }));
      return;
    }
    default: {
      // The allowlist and argument schemas are checked before dispatching to a browser action.
      const action = state[command.action] as (...args: unknown[]) => void;
      action(...command.args);
    }
  }
}

function changedFields(old: Record<string, unknown>, next: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(old[key]) !== JSON.stringify(value)));
}

export function readSubscriptionEditor(subscription: SubscriptionDetail) {
  const state = newEditor(subscription, [])();
  return editorSnapshot(state, orderedRules(state));
}

export async function prepareSubscriptionEdit(subscription: SubscriptionDetail, commands: EditorCommand[]) {
  const get = newEditor(subscription, commands);
  const meta = {
    name: subscription.name, autoUpdateInterval: subscription.autoUpdateInterval,
    smartNodeMatchingEnabled: subscription.config.smartNodeMatchingEnabled !== false,
  };
  const initialRules = orderedRules(get());
  const initialPayload = buildSubscriptionEditorPayload(get(), meta);
  const originalName = meta.name;
  const originalInterval = meta.autoUpdateInterval;
  for (const [index, command] of commands.entries()) {
    try {
      await runCommand(get, meta, command);
      if (get().sources.filter((source) => source.content.trim()).length > 10) throw new Error("A subscription can have at most 10 sources.");
      if (get().nodes.length > MAX_NODES_PER_SUBSCRIPTION) {
        throw new Error(`Node count cannot exceed ${MAX_NODES_PER_SUBSCRIPTION}.`);
      }
    } catch (error) {
      const message = error instanceof Error ? sanitizePublicErrorText(error.message) : "Editor operation failed.";
      throw new Error(`Operation ${index + 1} (${command.action}): ${message}`);
    }
  }

  get().generateConfig();
  const edited = get();
  if (edited.generatedYamlError) throw new Error(edited.generatedYamlError);
  const payload = buildSubscriptionEditorPayload(edited, meta);
  const { config, nodes, urls, subscriptionInfo } = payload;
  const editedConfig = changedFields(initialPayload.config, config);
  const changes = {
    ...(Object.keys(editedConfig).length ? { config: { ...subscription.config, ...editedConfig } } : {}),
    ...(fingerprint(nodes) !== fingerprint(initialPayload.nodes) ? { nodes } : {}),
    ...(fingerprint(urls) !== fingerprint(initialPayload.urls) ? { urls } : {}),
    ...(fingerprint(subscriptionInfo ?? {}) !== fingerprint(initialPayload.subscriptionInfo ?? {}) ? { subscriptionInfo: subscriptionInfo ?? {} } : {}),
    ...(meta.name !== originalName ? { name: meta.name } : {}),
    ...(meta.autoUpdateInterval !== originalInterval ? { autoUpdateInterval: meta.autoUpdateInterval } : {}),
  };
  if (urls.length === 0 && nodes.length === 0 && !(edited.subscriptionMode === "yaml" && edited.rawYaml.trim())) {
    throw new Error("At least one URL or node is required.");
  }
  const rules = orderedRules(edited);
  return {
    changes, previewHash: fingerprint(changes), editor: editorSnapshot(edited, rules), settings: meta,
    ruleChanges: rulePositionChanges(initialRules, rules), ruleShadowWarnings: ruleShadowWarnings(rules),
  };
}
