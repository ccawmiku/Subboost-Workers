/** Resolve only this application's download links against the current URL. */
export function resolveSubscriptionUrl(value: string, currentUrl: string): string {
  try {
    const current = new URL(currentUrl);
    const link = new URL(value, current);
    if (!/^https?:$/.test(current.protocol) ||
        !/^\/api\/subscriptions\/[^/]+\/config\.yaml$/.test(link.pathname)) return value;
    return `${current.origin}${link.pathname}${link.search}${link.hash}`;
  } catch {
    return value;
  }
}

type LinkFields = { subscriptionUrl?: string; yamlUrl?: string };

export function withRequestSubscriptionLinks<T extends LinkFields>(subscription: T, request?: Request): T {
  if (!request) return subscription;
  return {
    ...subscription,
    ...(typeof subscription.subscriptionUrl === "string"
      ? { subscriptionUrl: resolveSubscriptionUrl(subscription.subscriptionUrl, request.url) } : {}),
    ...(typeof subscription.yamlUrl === "string"
      ? { yamlUrl: resolveSubscriptionUrl(subscription.yamlUrl, request.url) } : {}),
  };
}
