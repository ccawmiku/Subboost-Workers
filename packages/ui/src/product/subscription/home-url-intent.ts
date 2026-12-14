export function isCleanNewSubscriptionIntent(searchParams: Pick<URLSearchParams, "get">): boolean {
  return searchParams.get("newSubscription") === "1" && !searchParams.get("editSubscriptionId");
}

export function isCleanNewYamlSubscriptionIntent(searchParams: Pick<URLSearchParams, "get">): boolean {
  return isCleanNewSubscriptionIntent(searchParams) && searchParams.get("mode") === "yaml";
}
