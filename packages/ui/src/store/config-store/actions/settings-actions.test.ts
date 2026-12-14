import { describe, expect, it, vi } from "vitest";
import { createSettingsActions } from "./settings-actions";

function createStore(initial: Record<string, unknown> = {}) {
  let state = { ...initial };
  const set = vi.fn((next: any) => {
    const patch = typeof next === "function" ? next(state) : next;
    state = { ...state, ...patch };
  });
  const setAndGenerateConfig = vi.fn((updater: any) => {
    state = { ...state, ...updater(state) };
  });
  const get = vi.fn(() => state);
  return { get, set, setAndGenerateConfig, state: () => state };
}

describe("config store settings actions", () => {
  it("updates generated config settings through the generation path", () => {
    const store = createStore();
    const actions = createSettingsActions(store.set as any, store.get as any, store.setAndGenerateConfig as any);

    actions.setDnsYaml("dns: {}");
    actions.setMixedPort(7890);
    actions.setAllowLan(true);
    actions.setTestUrl("https://cp.cloudflare.com/generate_204");
    actions.setTestInterval(600);
    actions.setRuleProviderBaseUrl("https://rules.example.com");
    actions.setNodeNameFilter({
      enabled: true,
      excludeRegexes: ["  expire  ", "expire", ""],
    });
    actions.setCnIpNoResolve(true);
    actions.setExperimentalCnUseCnRuleSet(1 as unknown as boolean);

    expect(store.state()).toEqual({
      dnsYaml: "dns: {}",
      mixedPort: 7890,
      allowLan: true,
      testUrl: "https://cp.cloudflare.com/generate_204",
      testInterval: 600,
      ruleProviderBaseUrl: "https://rules.example.com",
      nodeNameFilter: {
        enabled: true,
        excludeRegexes: ["expire"],
      },
      cnIpNoResolve: true,
      experimentalCnUseCnRuleSet: true,
    });
    expect(store.setAndGenerateConfig).toHaveBeenCalledTimes(9);
    expect(store.set).not.toHaveBeenCalled();
  });

  it("rejects invalid node-name filters before updating generated config", () => {
    const store = createStore();
    const actions = createSettingsActions(
      store.set as any,
      store.get as any,
      store.setAndGenerateConfig as any
    );

    expect(() =>
      actions.setNodeNameFilter({
        enabled: true,
        excludeRegexes: ["("],
      })
    ).toThrow("第 1 行");
    expect(store.state()).toEqual({});
  });
  it("changes global health settings without overwriting per-group overrides", () => {
    const proxyGroupAdvanced = { auto: { testInterval: 30 } };
    const store = createStore({ proxyGroupAdvanced });
    const actions = createSettingsActions(store.set as any, store.get as any, store.setAndGenerateConfig as any);
    actions.setSharedHealthChecks(true);
    actions.setTestInterval(600);
    actions.setProxyGroupAdvancedModeEnabled(true);
    expect(store.state()).toMatchObject({ sharedHealthChecks: true, testInterval: 600, proxyGroupAdvancedModeEnabled: true, proxyGroupAdvanced });
  });

  it("switches between standard and yaml subscription modes and initializes rawYaml cleanly", () => {
    const seededStore = createStore({
      rawYaml: "",
      generatedYaml: "mixed-port: 7897\nproxies:\n  - {name: A, type: ss, server: 1.1.1.1, port: 443}\nrules:\n  - \"MATCH,DIRECT\"\n",
    });
    const seededActions = createSettingsActions(
      seededStore.set as any,
      seededStore.get as any,
      seededStore.setAndGenerateConfig as any
    );
    seededActions.setSubscriptionMode("yaml");
    expect(seededStore.state().subscriptionMode).toBe("yaml");
    expect(seededStore.state().rawYaml).toContain("mixed-port: 7897");
    expect(seededStore.state().rawYaml).not.toContain("proxies:");

    seededActions.setRawYaml("mixed-port: 7898\nrules:\n  - \"MATCH,DIRECT\"\n");
    expect(seededStore.state().rawYaml).toContain("7898");

    seededActions.setSubscriptionMode("standard");
    expect(seededStore.state().subscriptionMode).toBe("standard");

    seededActions.setSubscriptionMode("yaml");
    expect(seededStore.state().rawYaml).toContain("7898");

    const emptyStore = createStore({ rawYaml: "  ", generatedYaml: "" });
    const emptyActions = createSettingsActions(
      emptyStore.set as any,
      emptyStore.get as any,
      emptyStore.setAndGenerateConfig as any
    );
    emptyActions.setSubscriptionMode("yaml");
    expect(emptyStore.state().rawYaml).toContain("include-all-proxies: true");
  });

});
