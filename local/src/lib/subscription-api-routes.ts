export function isApiKeyEligibleSubscriptionRoute(method: string, pathname: string): boolean {
  return method === "GET" && /^\/api\/subscriptions(?:\/[^/]+(?:\/(?:refresh|edit))?)?$/.test(pathname)
    || method === "PUT" && /^\/api\/subscriptions\/[^/]+$/.test(pathname)
    || method === "POST" && /^\/api\/subscriptions\/[^/]+\/(?:refresh|edit)$/.test(pathname);
}
