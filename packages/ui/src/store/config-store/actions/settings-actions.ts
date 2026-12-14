import type { ConfigActions } from "../definitions";
import { parseNodeNameFilterConfig } from "@subboost/core/subscription/node-name-filter";
import {
  DEFAULT_RAW_YAML_TEMPLATE,
  stripProxiesFromYaml,
  type SubscriptionMode,
} from "@subboost/core/subscription/raw-yaml";
import type { GetState, SetAndGenerateConfig, SetState } from "../store-types";

type SettingsActions = Pick<
  ConfigActions,
  | "setSubscriptionMode"
  | "setRawYaml"
  | "setDnsYaml"
  | "setMixedPort"
  | "setAllowLan"
  | "setTestUrl"
  | "setTestInterval"
  | "setSharedHealthChecks"
  | "setRuleProviderBaseUrl"
  | "setNodeNameFilter"
  | "setProxyGroupAdvancedModeEnabled"
  | "setCnIpNoResolve"
  | "setExperimentalCnUseCnRuleSet"
>;

export function createSettingsActions(
  _set: SetState,
  _get: GetState,
  setAndGenerateConfig: SetAndGenerateConfig
): SettingsActions {
  return {
    setSubscriptionMode: (mode: SubscriptionMode) => {
      const nextMode: SubscriptionMode = mode === "yaml" ? "yaml" : "standard";
      setAndGenerateConfig((state) => {
        if (nextMode === "yaml" && !state.rawYaml.trim()) {
          const seeded = state.generatedYaml ? stripProxiesFromYaml(state.generatedYaml) : "";
          return {
            subscriptionMode: "yaml",
            rawYaml: seeded.trim() ? seeded : DEFAULT_RAW_YAML_TEMPLATE,
          };
        }
        return { subscriptionMode: nextMode };
      });
    },

    setRawYaml: (yaml: string) => {
      setAndGenerateConfig(() => ({ rawYaml: yaml }));
    },

    setDnsYaml: (yaml: string) => {
      setAndGenerateConfig(() => ({ dnsYaml: yaml }));
    },

    setMixedPort: (port: number) => {
      setAndGenerateConfig(() => ({ mixedPort: port }));
    },

    setAllowLan: (allow: boolean) => {
      setAndGenerateConfig(() => ({ allowLan: allow }));
    },

    setTestUrl: (url: string) => {
      setAndGenerateConfig(() => ({ testUrl: url }));
    },

    setTestInterval: (interval: number) => {
      setAndGenerateConfig(() => ({ testInterval: interval }));
    },

    setSharedHealthChecks: (enabled: boolean) => {
      setAndGenerateConfig(() => ({ sharedHealthChecks: enabled === true }));
    },

    setRuleProviderBaseUrl: (url: string) => {
      setAndGenerateConfig(() => ({ ruleProviderBaseUrl: url }));
    },

    setNodeNameFilter: (config) => {
      setAndGenerateConfig(() => ({
        nodeNameFilter: parseNodeNameFilterConfig(config),
      }));
    },

    setProxyGroupAdvancedModeEnabled: (value: boolean) => {
      setAndGenerateConfig(() => ({ proxyGroupAdvancedModeEnabled: Boolean(value) }));
    },

    setCnIpNoResolve: (value: boolean) => {
      setAndGenerateConfig(() => ({ cnIpNoResolve: Boolean(value) }));
    },

    setExperimentalCnUseCnRuleSet: (value: boolean) => {
      setAndGenerateConfig(() => ({ experimentalCnUseCnRuleSet: Boolean(value) }));
    },
  };
}
