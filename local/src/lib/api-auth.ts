import { getCurrentAdmin, type CurrentAdmin } from "@local/lib/auth";
import { apiError } from "@local/lib/http";

type AdminResponseHandler = (admin: CurrentAdmin) => Response | Promise<Response>;

export function localAdminRequiredResponse(): Response {
  return apiError("Authentication required.", "UNAUTHORIZED", 401);
}

export async function getOptionalCurrentAdmin(): Promise<CurrentAdmin | null> {
  return getCurrentAdmin();
}

// Only subscription routes pass a Request. Account, template and key management remain session-only.
export async function withCurrentAdmin(handler: AdminResponseHandler, subscriptionRequest?: Request): Promise<Response> {
  const authorization = subscriptionRequest?.headers.get("authorization") || "";
  if (subscriptionRequest && /^Bearer\s+sbk_/i.test(authorization)) {
    const path = new URL(subscriptionRequest.url).pathname;
    const allowed = subscriptionRequest.method === "GET" && /^\/api\/subscriptions(?:\/[^/]+(?:\/refresh)?)?$/.test(path)
      || subscriptionRequest.method === "PUT" && /^\/api\/subscriptions\/[^/]+$/.test(path)
      || subscriptionRequest.method === "POST" && /^\/api\/subscriptions\/[^/]+\/refresh$/.test(path);
    if (!allowed) return apiError("API Key cannot perform this operation.", "FORBIDDEN", 403);
    const { authenticateSubscriptionApiKey } = await import("./subscription-api-keys");
    const identity = await authenticateSubscriptionApiKey(subscriptionRequest);
    if (!identity) return localAdminRequiredResponse();
    if (subscriptionRequest.method !== "GET" && identity.permission !== "write") return apiError("This API Key is read-only.", "FORBIDDEN", 403);
    const response = await handler(identity.admin);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  const admin = await getCurrentAdmin();
  if (!admin) return localAdminRequiredResponse();
  return handler(admin);
}
