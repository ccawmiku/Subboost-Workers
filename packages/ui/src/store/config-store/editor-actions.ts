import type { ConfigActions, fetchUrlContentInBrowser } from "./definitions";
import type { GetState, SetState, StoreState } from "./store-types";
import { computeGeneratedYamlResult } from "./generated-yaml";
import { createSourceActions } from "./source-actions";
import { createNodeActions } from "./actions/node-actions";
import { createTemplateActions } from "./actions/template-actions";
import { createCustomActions } from "./actions/custom-actions";
import { createProxyGroupActions } from "./actions/proxy-group-actions";
import { createDialerActions } from "./actions/dialer-actions";
import { createSettingsActions } from "./actions/settings-actions";
import { createGroupListenerActions } from "./actions/group-listener-actions";
import { createHistoryActions } from "./actions/history-actions";

export function createEditorActions(
  set: SetState, get: GetState,
  { loadSource, makeId }: { loadSource?: typeof fetchUrlContentInBrowser; makeId?: (kind: string) => string } = {},
): ConfigActions {
  const setAndGenerateConfig = (
    updater: (state: StoreState) => Partial<StoreState> | StoreState
  ) => {
    set((state) => {
      const patch = updater(state);
      if (patch === state) return state;

      const next = { ...state, ...(patch as Partial<StoreState>) } as StoreState;
      const { yaml, error } = computeGeneratedYamlResult(next);

      if (yaml === next.generatedYaml && error === next.generatedYamlError) return patch as Partial<StoreState>;
      return { ...(patch as Partial<StoreState>), generatedYaml: yaml, generatedYamlError: error };
    });
  };

  return {
    ...createSourceActions(set, get, setAndGenerateConfig, loadSource),
    ...createNodeActions(set, get, setAndGenerateConfig),
    ...createTemplateActions(set, get, setAndGenerateConfig),
    ...createCustomActions(set, get, setAndGenerateConfig, makeId),
    ...createProxyGroupActions(set, get, setAndGenerateConfig),
    ...createDialerActions(set, get, setAndGenerateConfig, makeId),
    ...createSettingsActions(set, get, setAndGenerateConfig),
    ...createGroupListenerActions(set, get, setAndGenerateConfig, makeId),
    ...createHistoryActions(set, get),
  };
}
