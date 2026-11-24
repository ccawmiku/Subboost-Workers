function normalizePublicOrigin(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Resolve only this application's download links against the active or configured public origin. */
export function resolveSubscriptionUrl(value: string, currentUrl: string, publicOriginOverride?: string): string {
  try {
    const current = new URL(currentUrl);
    const link = new URL(value, current);
    if (
      !/^https?:$/.test(current.protocol) ||
      !/^\/(?:api\/subscriptions|sub)\/[^/]+\/config\.yaml$/.test(link.pathname)
    ) {
      return value;
    }
    const targetOrigin = normalizePublicOrigin(publicOriginOverride ?? process.env.PUBLIC_SUBSCRIPTION_ORIGIN) ?? current.origin;
    return `${targetOrigin}${link.pathname}${link.search}${link.hash}`;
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
      ? { subscriptionUrl: resolveSubscriptionUrl(subscription.subscriptionUrl, request.url) }
      : {}),
    ...(typeof subscription.yamlUrl === "string"
      ? { yamlUrl: resolveSubscriptionUrl(subscription.yamlUrl, request.url) }
      : {}),
  };
}
