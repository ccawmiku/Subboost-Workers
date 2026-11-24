import { enqueueSubscriptionYaml, storePrebuiltSubscriptionYaml } from "./yaml-delivery";
import { logError } from "./logger";
import type { PrebuiltSubscriptionYaml } from "../src/lib/yaml-jobs";

export async function scheduleSubscriptionYaml(
  token: string,
  prebuilt?: PrebuiltSubscriptionYaml
): Promise<void> {
  if (prebuilt) {
    try {
      if (await storePrebuiltSubscriptionYaml(prebuilt)) return;
    } catch (error) {
      logError("yaml_cache.direct_write_failed", error, { subscriptionId: prebuilt.subscriptionId });
    }
  }
  try {
    await enqueueSubscriptionYaml(token);
  } catch (error) {
    // The first YAML request can retry scheduling if Queue is temporarily unavailable.
    logError("yaml_cache.schedule_failed", error);
  }
}
