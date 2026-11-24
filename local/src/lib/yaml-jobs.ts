import type { SubscriptionResponseInfo } from "@subboost/core/subscription/subscription-response-info";

export type PrebuiltSubscriptionYaml = {
  subscriptionId: string;
  sourceUpdatedAt: string;
  yaml: string;
  name: string;
  subscriptionInfo: SubscriptionResponseInfo;
  cacheExpirySeconds: number;
  autoUpdateIntervalSeconds: number | null;
  isAdmin: boolean;
};

// The Node server generates YAML when a client requests it.
export async function scheduleSubscriptionYaml(
  _token: string,
  _prebuilt?: PrebuiltSubscriptionYaml
): Promise<void> {}
