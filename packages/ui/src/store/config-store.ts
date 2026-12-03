/**
 * 配置状态管理 - Zustand Store
 */

import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type { ConfigActions, ConfigState } from "./config-store/definitions";
import { initialState } from "./config-store/definitions";
import { createEditorActions } from "./config-store/editor-actions";
import {
  CONFIG_DRAFT_GUEST_STORAGE_NAME,
  CONFIG_DRAFT_STORAGE_VERSION,
  isCompatibleConfigDraftVersion,
  createSafeConfigDraftStorage,
  normalizePersistedConfigState,
  partializeConfigState,
  prepareConfigDraftScope,
} from "./config-store/persistence";

export {
  DEFAULT_BASE_CONFIG_YAML,
  PRESET_RELAY_NAMES,
  getNodeSourceIds,
} from "./config-store/definitions";
export type {
  ConfigActions,
  ConfigState,
  BuiltinRuleEdits,
  CustomRuleSet,
  DialerProxyGroup,
  RuleSetDraft,
  SourceType,
  SubBoostTemplateConfig,
  SubscriptionSource,
} from "./config-store/definitions";
export type { CustomProxyGroup } from "@subboost/core/types/config";

let activeConfigDraftStorageName = CONFIG_DRAFT_GUEST_STORAGE_NAME;
const configDraftStorage = createSafeConfigDraftStorage();

export const useConfigStore = create<ConfigState & ConfigActions>()(
  persist<ConfigState & ConfigActions, [], [], Partial<ConfigState>>(
    (set, get) => ({ ...initialState, ...createEditorActions(set, get) }),
    {
      name: CONFIG_DRAFT_GUEST_STORAGE_NAME,
      version: CONFIG_DRAFT_STORAGE_VERSION,
      storage: createJSONStorage<Partial<ConfigState>>(() => configDraftStorage),
      migrate: (persistedState, version) =>
        normalizePersistedConfigState(persistedState, {
          discardDraft: !isCompatibleConfigDraftVersion(version),
        }),
      partialize: partializeConfigState,
    }
  )
);

export function setConfigDraftUserScope(userId: string | null | undefined) {
  if (typeof window === "undefined") return;

  const { storageName, state } = prepareConfigDraftScope(configDraftStorage, userId);
  if (activeConfigDraftStorageName === storageName) return;

  activeConfigDraftStorageName = storageName;
  useConfigStore.persist.setOptions({ name: storageName });
  useConfigStore.setState((current) => ({ ...initialState, ...state, draftRevision: current.draftRevision + 1 }));
  useConfigStore.getState().generateConfig();
}
