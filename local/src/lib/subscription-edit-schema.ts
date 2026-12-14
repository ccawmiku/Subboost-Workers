import { MAX_NODES_PER_SUBSCRIPTION } from "./capacity";
import { CUSTOM_RULE_TYPES } from "@subboost/core/rules/custom-rule-types";
import { LOAD_BALANCE_STRATEGIES, PROXY_GROUP_GROUP_TYPES } from "@subboost/core/types/config";
import type { ConfigActions } from "@subboost/ui/store/config-store/definitions";

type Shape = {
  type?: "string" | "integer" | "boolean" | "null" | "array" | "object";
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  items?: Shape;
  properties?: Record<string, Shape>;
  required?: string[];
  additionalProperties?: boolean | Shape;
  anyOf?: Shape[];
};

const text = (maxLength = 256, minLength = 1): Shape => ({ type: "string", minLength, maxLength });
const integer = (minimum: number, maximum = Number.MAX_SAFE_INTEGER): Shape => ({ type: "integer", minimum, maximum });
const choice = (...values: string[]): Shape => ({ type: "string", enum: values });
const list = (items: Shape, maxItems = 1000): Shape => ({ type: "array", items, maxItems });
const record = (additionalProperties: Shape): Shape => ({ type: "object", additionalProperties });
const object = (properties: Record<string, Shape>, ...required: string[]): Shape => ({
  type: "object", properties, required, additionalProperties: false,
});
const union = (...anyOf: Shape[]): Shape => ({ anyOf });

const name = text();
const id = name;
const url = text(8192, 0);
const content = text(512 * 1024, 0);
const bool: Shape = { type: "boolean" };
const nil: Shape = { type: "null" };
const nullable = (shape: Shape): Shape => union(shape, nil);
const port = integer(1, 65535);
const interval = integer(0, 31_536_000);
const names = list(name);
const groupType = choice(...PROXY_GROUP_GROUP_TYPES);
const strategy = choice(...LOAD_BALANCE_STRATEGIES);
const groupTarget = object({ kind: choice("module", "custom"), id }, "kind", "id");
const target = union(name, groupTarget);
const member = union(
  groupTarget,
  object({ kind: choice("node"), name }, "kind", "name"),
  object({ kind: choice("dialer"), id, target: name }, "kind", "id"),
  object({ kind: choice("direct", "reject") }, "kind"),
);
const advancedFields = {
  testUrl: url, testInterval: interval, sourceIds: names,
  regions: list(choice("us", "hk", "jp", "sg", "tw", "kr", "uk", "de", "fr", "ca", "au", "other"), 12),
  includeRegex: text(200, 0), excludeRegex: text(200, 0), groupType, strategy,
  extraMembers: list(member), excludedMembers: list(member), memberOrder: list(member),
};
const advanced = object(Object.fromEntries(Object.entries(advancedFields).map(([key, value]) => [key, nullable(value)])));
const groupFields = {
  name, emoji: text(32, 0), enabled: bool, description: text(1024, 0), groupType, strategy, advanced,
  memberSource: choice("filtered-nodes"), includeInGroupMembers: bool,
};
const dialerFields = {
  name, relayNodes: names, targetNodes: names, type: groupType, enabled: bool,
  strategy, testInterval: interval, testUrl: url, preserveDirect: bool,
};
const ruleFields = { type: choice(...CUSTOM_RULE_TYPES), value: text(8192), target, noResolve: bool };
const rulePatch = object(ruleFields);
const rule = object({ id, ...ruleFields }, "type", "value", "target");
const ruleSetFields = { name, path: url, behavior: choice("domain", "ipcidr", "classical"), format: choice("mrs", "yaml", "text"), noResolve: bool };
const ruleSetPatch = object(ruleSetFields);
const ruleSet = object({ id, ...ruleSetFields }, "id", "name", "path", "behavior");
const templateType = choice("minimal", "standard", "full");
const nodeFilter = object({
  enabled: bool, includeEnabled: bool, excludeEnabled: bool,
  includeRegexes: list(text(200), 20), excludeRegexes: list(text(200), 20),
}, "enabled", "excludeRegexes");
const savedSource = object({
  id, type: choice("url", "yaml", "nodes"), content, name, tag: text(256, 0), nameTemplate: text(256, 0),
  useProxyProviders: bool, fetchMode: choice("tunnel"), userinfoUrl: url, userinfoUserAgent: text(512, 0),
}, "id", "type", "content");
const template = object({
  schema: choice("subboost-template-config/v1"), template: templateType, enabledProxyGroups: names, hiddenProxyGroups: names,
  customProxyGroups: list(object({ id, ...groupFields }, "id", "name", "emoji", "groupType")), proxyGroupAdvanced: record(advanced),
  proxyGroupAdvancedModeEnabled: bool, customRuleSets: list(object({ id, ...ruleSetFields, target }, "id", "name", "path", "behavior", "target")),
  builtinRuleEdits: record(object({ target, enabled: bool })), customRules: list(rule), ruleOrder: names,
  cnIpNoResolve: bool, experimentalCnUseCnRuleSet: bool,
  dialerProxyGroups: list(object({ id, ...dialerFields }, "id", "name", "relayNodes", "targetNodes", "type")),
  proxyGroupNameOverrides: record(name), dnsYaml: content, mixedPort: port, allowLan: bool, testUrl: url,
  testInterval: interval, sharedHealthChecks: bool, ruleProviderBaseUrl: url,
}, "template", "enabledProxyGroups", "customProxyGroups", "customRuleSets", "customRules", "dialerProxyGroups",
"dnsYaml", "mixedPort", "allowLan", "testUrl", "testInterval", "ruleProviderBaseUrl");

function args(prefixItems: Shape[], minItems = prefixItems.length) {
  return { type: "array" as const, prefixItems, minItems, maxItems: prefixItems.length };
}

type ProtocolOnly =
  | "moveRules"
  | "setSubscription"
  | "setSourceOrder"
  | "upsertSource"
  | "removeSource"
  | "removeCustomRuleById";

// The editor's session-local history and rendered YAML never change the editable subscription.
type DraftOnly = "undo" | "redo" | "pushHistory" | "setGeneratedYaml" | "generateConfig";

export const editorOperations = {
  addCustomRule: args([rule]), addCustomRules: args([list(rule)]), updateCustomRule: args([id, rulePatch]),
  removeCustomRule: args([integer(0, 999)]), removeCustomRuleById: args([id]), setRuleOrder: args([names, bool], 1),
  moveRules: args([names, object({ before: id, after: id })]),
  addModuleRules: args([target, list(ruleSet)]), updateModuleRule: args([target, id, ruleSetPatch, target], 3),
  moveModuleRule: args([target, id, groupTarget, target], 3), removeModuleRule: args([target, id, target], 2),
  restoreModuleRule: args([id, id]), resetModuleRuleTarget: args([id, id]), restoreModuleDefaultRules: args([id]),
  acceptModuleRuleEditWarning: args([]),

  setSources: args([list(savedSource, 10)]), upsertSource: args([savedSource]), removeSource: args([id]),
  setSourceOrder: args([list(id, 10)]), parseSingleSource: args([id]), parseMultipleSources: args([list(id, 10)], 0), parseContent: args([content]),
  clearNodes: args([]), removeNode: args([name]), renameNode: args([name, name]),
  bulkRenameNodes: args([list(object({ oldName: name, newName: name }, "oldName", "newName"), 100)]),
  restoreNodeName: args([name]), restoreDeletedNode: args([name]), moveNode: args([name, choice("up", "down")]),
  setNodeOrder: args([name, integer(1, MAX_NODES_PER_SUBSCRIPTION), names], 2), setNodeNameFilter: args([nodeFilter]),

  setTemplate: args([templateType]), applyTemplateConfig: args([template]), setAppliedTemplateId: args([union(id, nil)]),
  setEnabledProxyGroups: args([names]), toggleProxyGroup: args([id]), hideProxyGroup: args([id]), restoreHiddenProxyGroup: args([id]),
  addCustomProxyGroup: args([object(groupFields, "name", "emoji", "groupType")]), removeCustomProxyGroup: args([id]),
  updateCustomProxyGroup: args([id, object({ ...groupFields, advanced: nullable(advanced), strategy: nullable(strategy) })]), setProxyGroupOrder: args([names]),
  updateProxyGroupAdvanced: args([id, advanced]), setProxyGroupNameOverride: args([id, name]),
  clearProxyGroupNameOverride: args([id]), setProxyGroupAdvancedModeEnabled: args([bool]),
  addDialerProxyGroup: args([object(dialerFields, "name", "relayNodes", "targetNodes", "type")]),
  removeDialerProxyGroup: args([id]), updateDialerProxyGroup: args([id, object({ ...dialerFields, strategy: nullable(strategy), testInterval: nullable(interval), testUrl: nullable(url) })]),
  addNodeToDialerGroup: args([id, name, bool]), removeNodeFromDialerGroup: args([id, name, bool]),

  setDnsYaml: args([content]), setMixedPort: args([port]), setAllowLan: args([bool]), setTestUrl: args([url]),
  setTestInterval: args([interval]), setSharedHealthChecks: args([bool]), setRuleProviderBaseUrl: args([url]),
  setCnIpNoResolve: args([bool]), setExperimentalCnUseCnRuleSet: args([bool]),
  setListenerPort: args([name, union(port, nil)]), bulkSetListenerPorts: args([record(union(port, nil))]),
  setGroupListener: args([
    object({ kind: choice("module", "custom", "dialer"), id }, "kind", "id"),
    union(nil, object({ port, enabled: bool, allowLan: bool }, "port")),
  ]),
  setSubscription: args([object({ name, autoUpdateInterval: union(integer(1), nil), smartNodeMatchingEnabled: bool })]),
  setSubscriptionMode: args([choice("standard", "yaml")]),
  setRawYaml: args([content]),
  reset: args([]),
} satisfies Record<Exclude<keyof ConfigActions, DraftOnly> | ProtocolOnly, ReturnType<typeof args>>;

export type EditorCommand = { action: keyof typeof editorOperations; args: unknown[] };
export const MAX_EDITOR_COMMANDS = 20;

export function isEditObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function matches(shape: Shape, value: unknown): boolean {
  if (shape.anyOf) return shape.anyOf.some((item) => matches(item, value));
  switch (shape.type) {
    case "string":
      return typeof value === "string" && (!shape.enum || shape.enum.includes(value)) &&
        value.length >= (shape.minLength ?? 0) && value.length <= (shape.maxLength ?? Infinity);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) &&
        value >= (shape.minimum ?? -Infinity) && value <= (shape.maximum ?? Infinity);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    case "array": return Array.isArray(value) && value.length <= (shape.maxItems ?? Infinity) &&
      value.every((item) => !shape.items || matches(shape.items, item));
    case "object":
      return isEditObject(value) && (shape.required ?? []).every((key) => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, item]) => {
          if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
          if (shape.properties && Object.hasOwn(shape.properties, key)) return matches(shape.properties[key], item);
          return typeof shape.additionalProperties === "object" && matches(shape.additionalProperties, item);
        });
    default: return false;
  }
}

export function parseEditorCommands(value: unknown): EditorCommand[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EDITOR_COMMANDS) {
    throw new Error(`Send 1 to ${MAX_EDITOR_COMMANDS} editor operations.`);
  }
  return value.map((command, index) => {
    if (!isEditObject(command) || typeof command.action !== "string" ||
        !Object.hasOwn(editorOperations, command.action) || !Array.isArray(command.args) ||
        Object.keys(command).length !== 2) {
      throw new Error(`Operation ${index + 1}: unknown editor action or invalid arguments.`);
    }
    const action = command.action as EditorCommand["action"];
    const schema = editorOperations[action];
    if (command.args.length < schema.minItems || command.args.length > schema.maxItems ||
        !command.args.every((value, i) => matches(schema.prefixItems[i], value))) {
      throw new Error(`Operation ${index + 1} (${action}): arguments do not match the editor schema.`);
    }
    return { action, args: command.args };
  });
}
