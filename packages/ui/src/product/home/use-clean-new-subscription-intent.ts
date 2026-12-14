"use client";

import * as React from "react";
import {
  isCleanNewSubscriptionIntent,
  isCleanNewYamlSubscriptionIntent,
} from "@subboost/ui/product/subscription/home-url-intent";
import { useConfigStore } from "@subboost/ui/store/config-store";

type Options = {
  authChecked: boolean;
  searchParams: Pick<URLSearchParams, "get">;
  setEditingSubscription: (subscription: null) => void;
  setSubscriptionName: (name: string) => void;
  setSubscriptionUrl: (url: string) => void;
  setCopied: (copied: boolean) => void;
};

export function useCleanNewSubscriptionIntent({
  authChecked,
  searchParams,
  setEditingSubscription,
  setSubscriptionName,
  setSubscriptionUrl,
  setCopied,
}: Options) {
  const shouldStartCleanNewSubscription = isCleanNewSubscriptionIntent(searchParams);
  const shouldStartYamlMode = isCleanNewYamlSubscriptionIntent(searchParams);
  const handledNewSubscriptionIntentRef = React.useRef(false);

  React.useEffect(() => {
    if (!shouldStartCleanNewSubscription) {
      handledNewSubscriptionIntentRef.current = false;
      return;
    }
    if (!authChecked || handledNewSubscriptionIntentRef.current) return;

    handledNewSubscriptionIntentRef.current = true;
    const store = useConfigStore.getState();
    store.reset();
    if (shouldStartYamlMode) {
      store.setSubscriptionMode("yaml");
    } else {
      store.generateConfig();
    }
    setEditingSubscription(null);
    setSubscriptionName("");
    setSubscriptionUrl("");
    setCopied(false);
  }, [
    authChecked,
    setCopied,
    setEditingSubscription,
    setSubscriptionName,
    setSubscriptionUrl,
    shouldStartCleanNewSubscription,
    shouldStartYamlMode,
  ]);
}
