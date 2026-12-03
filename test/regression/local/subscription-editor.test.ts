import { beforeEach, describe, expect, it, vi } from "vitest";
import { useConfigStore } from "@subboost/ui/store/config-store";
import { buildSubscriptionEditorPayload } from "@subboost/ui/product/home/subscription-editor-payload";
import { hydrateSubscriptionEditor } from "@subboost/ui/product/home/subscription-editor-state";
import { parseEditorCommands } from "@local/lib/subscription-edit-schema";
import { prepareSubscriptionEdit, readSubscriptionEditor } from "@local/lib/subscription-editor";
import type { SubscriptionDetail } from "@local/lib/subscription-service";
import { GET, POST } from "../../../local/app/api/subscriptions/[id]/edit/route";

const mocks = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), importSource: vi.fn() }));
vi.mock("@local/lib/api-auth", () => ({ withCurrentAdmin: (handler: (admin: { id: string }) => unknown) => handler({ id: "owner" }) }));
vi.mock("@local/lib/subscription-service", () => ({
  getSubscription: mocks.get, updateSubscription: mocks.update, MAX_NODES_PER_SUBSCRIPTION: 100,
}));
vi.mock("@local/lib/source-import", () => ({ importSourceUrlDirect: mocks.importSource }));
vi.mock("@local/lib/subscription-links", () => ({ withRequestSubscriptionLinks: (subscription: unknown) => subscription }));

const node = { name: "Example 1", type: "ss" as const, server: "example.test", port: 443, cipher: "aes-128-gcm", password: "fixture" };
const secondNode = { ...node, name: "Example 2", port: 444 };
const meta = { name: "Test", autoUpdateInterval: null, smartNodeMatchingEnabled: true };
const version = "2026-11-10T13:00:00.000Z";
const original = {
  ...meta, id: "id", updatedAt: version, urls: [], nodes: [node, secondNode], subscriptionInfo: {},
  config: { enabledGroups: ["final", "cn"], retainedProperty: { anything: true } },
} as SubscriptionDetail;
const exact = { id: "exact", type: "DOMAIN", value: "app.example.test", target: "DIRECT" } as const;
const suffix = { id: "suffix", type: "DOMAIN-SUFFIX", value: "example.test", target: "REJECT" } as const;

function prepare(operations: unknown[], stored = original) {
  return prepareSubscriptionEdit(stored, parseEditorCommands(operations));
}

describe("shared subscription editor", () => {
  beforeEach(() => {
    useConfigStore.setState(hydrateSubscriptionEditor(original));
    useConfigStore.getState().generateConfig();
    vi.resetAllMocks();
  });

  it("orders rules with the same store actions and round-trips settings, nodes, rules and references", async () => {
    const config = useConfigStore.getState();
    const ruleOrder = readSubscriptionEditor(original).rules.slice(0, -1).map(({ key }) => key);
    const operations = [
      { action: "addCustomRules", args: [[exact, suffix]] },
      { action: "moveRules", args: [["custom-rule:suffix", "custom-rule:exact"], { before: ruleOrder[0] }] },
      { action: "updateProxyGroupAdvanced", args: ["final", { extraMembers: [{ kind: "node", name: node.name }], testInterval: 21 }] },
      { action: "renameNode", args: [node.name, "Renamed"] },
      { action: "setListenerPort", args: ["Renamed", 8123] },
      { action: "setMixedPort", args: [7888] },
      { action: "setAllowLan", args: [false] },
      { action: "setSubscription", args: [{ name: "Shared edit", smartNodeMatchingEnabled: false, autoUpdateInterval: 7200 }] },
    ];
    const result = await prepare(operations);
    config.addCustomRules([exact, suffix]);
    const currentCustomOrder = readSubscriptionEditor({ ...original, config: {
      ...original.config, customRules: useConfigStore.getState().customRules,
    } }).rules.filter((rule) => rule.kind === "custom-rule").map(({ key }) => key);
    config.setRuleOrder([...currentCustomOrder, ...ruleOrder], true);
    config.updateProxyGroupAdvanced("final", { extraMembers: [{ kind: "node", name: node.name }], testInterval: 21 });
    config.renameNode(node.name, "Renamed");
    config.setListenerPort("Renamed", 8123);
    config.setMixedPort(7888);
    config.setAllowLan(false);
    const expected = buildSubscriptionEditorPayload(useConfigStore.getState(), {
      name: "Shared edit", autoUpdateInterval: 7200, smartNodeMatchingEnabled: false,
    });

    expect(result.changes.config).toMatchObject({
      retainedProperty: original.config.retainedProperty, ruleOrder: expected.config.ruleOrder,
      listenerPorts: expected.config.listenerPorts, proxyGroupAdvanced: expected.config.proxyGroupAdvanced,
      mixedPort: 7888, allowLan: false, smartNodeMatchingEnabled: false,
    });
    expect(result.editor.proxyGroupAdvanced.final.extraMembers).toEqual([{ kind: "node", name: "Renamed" }]);
    expect(result.changes.nodes).toEqual(expected.nodes);
    expect(result.changes.name).toBe("Shared edit");
    expect((await prepare(operations)).previewHash).toBe(result.previewHash);
    const restored = hydrateSubscriptionEditor({ ...original, ...result.changes });
    expect(restored).toMatchObject({ ruleOrder: expected.config.ruleOrder, mixedPort: 7888, allowLan: false });
    expect(restored.nodes.map(({ name }) => name)).toEqual(["Renamed", secondNode.name]);
  });

  it("retains built-in edits and reports a rule deletion, shadowing and invalid moves", async () => {
    const fixture = { ...original, config: { ...original.config, customRules: [exact, suffix] } };
    const swapped = await prepare([
      { action: "moveRules", args: [["custom-rule:suffix"], { before: "custom-rule:exact" }] },
    ], fixture);
    expect(swapped.ruleShadowWarnings).toEqual([{ rule: "custom-rule:exact", earlierRule: "custom-rule:suffix" }]);
    const removed = await prepare([{ action: "removeCustomRuleById", args: ["exact"] }], fixture);
    expect(removed.ruleChanges.find(({ key }) => key === "custom-rule:exact")?.after).toBeNull();
    for (const invalid of [
      { action: "moveRules", args: [["custom-rule:invalid"], { after: "custom-rule:exact" }] },
      { action: "moveRules", args: [["custom-rule:exact"], { after: "missing" }] },
      { action: "removeCustomRuleById", args: ["missing"] },
      { action: "updateCustomRule", args: ["missing", { value: "app.example.test" }] },
      { action: "addCustomRule", args: [{ ...exact, value: "duplicate.example.test" }] },
      { action: "addCustomRule", args: [{ ...exact, id: "invalid", value: "foo,bar" }] },
    ]) {
      await expect(prepare([invalid], fixture)).rejects.toThrow(/Operation 1/);
    }
  });

  it("keeps rule sets, group filters and their listener state editable after saving", async () => {
    const draft = { id: "work", name: "Work", path: "https://example.test/work.mrs", behavior: "domain" };
    const prefs = await prepare([
      { action: "setEnabledProxyGroups", args: [["final", "cn", "ai"]] },
      { action: "addCustomProxyGroup", args: [{ name: "Work traffic", emoji: "", groupType: "select" }] },
      { action: "addModuleRules", args: ["ai", [draft]] },
      { action: "updateProxyGroupAdvanced", args: ["final", { testInterval: 90 }] },
      { action: "setGroupListener", args: [{ kind: "module", id: "final" }, { port: 17890, enabled: false }] },
    ]);
    const groupId = prefs.editor.customProxyGroups[0].id;
    expect(prefs.editor.customRuleSets).toContainEqual(expect.objectContaining({ id: draft.id, target: { kind: "module", id: "ai" } }));
    expect(prefs.editor.groupListeners).toContainEqual(expect.objectContaining({ port: 17890, enabled: false }));
    const moved = await prepare([
      { action: "moveModuleRule", args: ["ai", draft.id, { kind: "custom", id: groupId }] },
      { action: "updateCustomProxyGroup", args: [groupId, { name: "Work renamed" }] },
      { action: "updateProxyGroupAdvanced", args: ["final", { testInterval: null }] },
      { action: "setGroupListener", args: [{ kind: "module", id: "final" }, null] },
    ], { ...original, ...prefs.changes });
    expect(moved.editor.rules.find(({ key }) => key === "custom-rule-set:work")?.target).toBe("Work renamed");
    expect(moved.editor.proxyGroupAdvanced.final?.testInterval).toBeUndefined();
    expect(moved.editor.groupListeners).toHaveLength(0);
  });

  it("restores a deleted node with its listener and associated dialer metadata after reload", async () => {
    const removed = await prepare([
      { action: "setListenerPort", args: [node.name, 8123] },
      { action: "removeNode", args: [node.name] },
    ]);
    expect(removed.editor.deletedNodes).toEqual([{ originName: node.name, name: node.name }]);
    const restored = await prepare([{ action: "restoreDeletedNode", args: [node.name] }], { ...original, ...removed.changes });
    expect(restored.editor.nodes).toContainEqual({ name: node.name, type: "ss" });
    expect(restored.editor.listenerPorts[node.name]).toBe(8123);
  });

  it("imports a source using the same parser and remembers source order", async () => {
    const source = { id: "external", type: "url", content: "https://example.test/subscription", tag: "Example" };
    const yamlSource = { id: "yaml", type: "yaml", content: "proxies:\n  - {name: Secondary, type: ss, server: secondary.example.test, port: 443, cipher: aes-128-gcm, password: fixture}" };
    mocks.importSource.mockResolvedValue({ ok: true, parsedNodes: [node], parseErrors: [], content: "", headers: {} });
    const edited = await prepare([
      { action: "upsertSource", args: [source] },
      { action: "upsertSource", args: [yamlSource] },
      { action: "setSourceOrder", args: [[yamlSource.id, source.id]] },
      { action: "parseSingleSource", args: [source.id] },
      { action: "parseSingleSource", args: [yamlSource.id] },
    ]);
    expect(edited.editor.sources.map(({ id }) => id)).toEqual(["yaml", "external"]);
    expect(edited.editor.nodes.map(({ name }) => name)).toContain("Secondary");
    expect(mocks.importSource).toHaveBeenCalledWith(expect.objectContaining({ url: source.content }));
    const updated = { ...original, ...edited.changes };
    const changed = await prepare([
      { action: "upsertSource", args: [{ ...source, content: "https://example.test/new" }] },
    ], updated);
    const pending = changed.editor.sources.find(({ id }) => id === source.id);
    expect(pending).toMatchObject({ pendingImport: true });
    expect(pending).not.toHaveProperty("nodeCount");
    const draftSource = { id: "scratch", type: "url", content: "" };
    const withDraft = await prepare([
      { action: "upsertSource", args: [draftSource] },
      { action: "setSourceOrder", args: [[source.id, yamlSource.id]] },
      { action: "upsertSource", args: [{ ...draftSource, content: source.content }] },
    ], updated);
    expect(withDraft.editor.sources.map(({ id }) => id)).toEqual([source.id, yamlSource.id, draftSource.id]);
    await expect(prepare([
      { action: "upsertSource", args: [draftSource] },
      { action: "setSourceOrder", args: [[source.id, draftSource.id]] },
    ], updated)).rejects.toThrow(/each active source ID/);
    const deleted = await prepare([{ action: "removeSource", args: [yamlSource.id] }], updated);
    expect(deleted.editor.sources.map(({ id }) => id)).toEqual(["external"]);
    mocks.importSource.mockResolvedValue({ ok: false, error: "Import failed" });
    await expect(prepare([{ action: "parseSingleSource", args: [source.id] }], updated)).rejects.toThrow(/Import failed/);
    await expect(prepare([{ action: "parseMultipleSources", args: [[source.id]] }], updated)).rejects.toThrow(/Import failed/);
    await expect(prepare([{ action: "parseContent", args: ["invalid content"] }])).resolves.toMatchObject({ changes: {} });
    await expect(prepare([{ action: "setSourceOrder", args: [[]] }], updated)).rejects.toThrow(/each active source ID/);
    await expect(prepare([{ action: "setSources", args: [[source, source]] }])).rejects.toThrow(/unique/);
    await expect(prepare([{ action: "removeSource", args: ["missing"] }])).rejects.toThrow(/exist/);
  });

  it("rejects unexpected and unbounded input", () => {
    for (const operations of [null, [], Array.from({ length: 21 }, () => ({})),
      [{ action: "undo", args: [] }], [{ action: "constructor", args: [] }], [{ action: "setMixedPort", args: [0] }],
      [{ action: "setAllowLan", args: [1] }], [{ action: "setRuleOrder", args: [[false]] }],
      [{ action: "addCustomRule", args: [{ type: "UNKNOWN", value: "hi", target: "DIRECT" }] }],
      [{ action: "setSubscription", args: [JSON.parse('{"__proto__":true}')] }],
      [{ action: "renameNode", args: ["n"] }], [{ action: "setNodeNameFilter", args: [{ enabled: false }] }],
      [{ action: "updateProxyGroupAdvanced", args: ["cn", { unsupported: true }] }],
      [{ action: "setListenerPort", args: ["n", {}] }], [{ action: "setAllowLan", args: [false], extra: 3 }],
    ]) expect(() => parseEditorCommands(operations)).toThrow();
    expect(parseEditorCommands([{ action: "setListenerPort", args: ["n", null] }])).toHaveLength(1);
  });
});

describe("editor route", () => {
  const route = { params: Promise.resolve({ id: original.id }) };
  const url = `http://localhost/api/subscriptions/${original.id}/edit`;
  const operations = [{ action: "setSubscription", args: [{ name: "Edited" }] }];
  const post = (data: unknown, match: string | null = `"${version}"`) => POST(new Request(url, {
    method: "POST", body: JSON.stringify(data), headers: match ? { "If-Match": match } : {},
  }), route);

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.get.mockResolvedValue(original);
  });

  it("previews without saving, applies once with a version, and keeps no-op edits on that version", async () => {
    expect((await GET(new Request(url), route)).headers.get("etag")).toBe(`"${version}"`);
    const preview = await post({ mode: "preview", operations });
    expect(preview.status).toBe(200);
    expect(mocks.update).not.toHaveBeenCalled();
    const { previewHash } = await preview.json();
    mocks.update.mockResolvedValue({ ...original, name: "Edited", updatedAt: "next" });
    const applied = await post({ mode: "apply", operations, previewHash });
    expect(applied.status).toBe(200);
    expect(applied.headers.get("etag")).toBe('"next"');
    expect(mocks.update).toHaveBeenCalledWith("owner", "id", { name: "Edited" }, version);
    const noop = await post({ mode: "apply", operations: [{ action: "setSubscription", args: [{ name: original.name }] }] });
    const noOpResult = await noop.json();
    expect(noOpResult.changed).toBe(false);
    expect(noOpResult.subscription).not.toHaveProperty("nodes");
    expect(noOpResult.subscription).not.toHaveProperty("config");
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it("preserves the previous subscription on invalid input or a concurrent update", async () => {
    expect((await post({ mode: "preview", operations }, null)).status).toBe(428);
    expect((await post({ mode: "preview", operations }, '"outdated"')).status).toBe(409);
    expect((await post({ mode: "preview", operations, previewHash: "x" })).status).toBe(400);
    expect((await post({ mode: "apply", operations: [] })).status).toBe(400);
    expect((await post({ mode: "apply", operations, previewHash: "f".repeat(64) })).status).toBe(409);
    expect((await post({ note: "x".repeat(1024 * 1024) })).status).toBe(413);
    expect(mocks.update).not.toHaveBeenCalled();
    mocks.update.mockRejectedValueOnce(Object.assign(new Error(), { name: "SubscriptionConflictError" }));
    expect((await post({ mode: "apply", operations })).status).toBe(409);
    mocks.update.mockRejectedValueOnce(new Error("Sensitive input"));
    expect((await post({ mode: "apply", operations })).status).toBe(400);
    mocks.update.mockResolvedValueOnce(null);
    expect((await post({ mode: "apply", operations })).status).toBe(404);
    mocks.get.mockResolvedValue(null);
    expect((await post({ mode: "apply", operations })).status).toBe(404);
    expect((await GET(new Request(url), route)).status).toBe(404);
  });
});
