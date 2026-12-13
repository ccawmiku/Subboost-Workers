import { withCurrentAdmin } from "@local/lib/api-auth";
import { apiError, json, jsonBodyError, LOCAL_JSON_BODY_LIMITS, readJsonBody } from "@local/lib/http";
import {
  createSubscription,
  deleteSubscription,
  duplicateSubscription,
  getSubscription,
  listSubscriptions,
  updateSubscription,
} from "@local/lib/subscription-service";
import { getManualRefreshJob, startManualRefresh } from "@local/lib/manual-refresh";
import { withRequestSubscriptionLinks } from "./subscription-links";

export function getSubscriptionIdFromQuery(request: Request): string {
  return new URL(request.url).searchParams.get("id")?.trim() || "";
}

export async function listSubscriptionsResponse(request?: Request) {
  return withCurrentAdmin(async (admin) => json({
    subscriptions: (await listSubscriptions(admin.id)).map(subscription => withRequestSubscriptionLinks(subscription, request)),
  }), request);
}

export async function createSubscriptionResponse(request: Request) {
  return withCurrentAdmin(async (admin) => {
    const parsedBody = await readJsonBody(request, LOCAL_JSON_BODY_LIMITS.subscription);
    if (!parsedBody.ok) return jsonBodyError(parsedBody);

    try {
      const subscription = await createSubscription(admin.id, parsedBody.value);
      return json({ subscription: withRequestSubscriptionLinks(subscription, request) }, 201);
    } catch (error) {
      return apiError(error instanceof Error ? error.message : "Unable to create subscription.", "BAD_REQUEST", 400);
    }
  });
}

export async function getSubscriptionResponse(id: string, request?: Request) {
  return withCurrentAdmin(async (admin) => {
    const subscription = await getSubscription(admin.id, id);
    if (!subscription) return apiError("Subscription not found.", "NOT_FOUND", 404);
    const response = json({ subscription: withRequestSubscriptionLinks(subscription, request) });
    if (request && subscription.updatedAt) response.headers.set("ETag", `"${subscription.updatedAt}"`);
    return response;
  }, request);
}

export async function updateSubscriptionResponse(request: Request, id: string) {
  return withCurrentAdmin(async (admin) => {
    const parsedBody = await readJsonBody(request, LOCAL_JSON_BODY_LIMITS.subscription);
    if (!parsedBody.ok) return jsonBodyError(parsedBody);
    const body = parsedBody.value;
    if (request.headers.has("authorization") && !request.headers.has("if-match")) {
      return apiError("Read the subscription first and send its ETag in If-Match.", "CONFLICT", 428);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError("Invalid JSON body.", "BAD_REQUEST", 400);
    }

    try {
      const version = request.headers.get("if-match")?.replace(/^W\//, "").replace(/^"|"$/g, "");
      const subscription = version === undefined
        ? await updateSubscription(admin.id, id, body)
        : await updateSubscription(admin.id, id, body, version);
      if (!subscription) return apiError("Subscription not found.", "NOT_FOUND", 404);
      return json({ subscription: withRequestSubscriptionLinks(subscription, request) });
    } catch (error) {
      const conflict = error instanceof Error && error.name === "SubscriptionConflictError";
      return apiError(error instanceof Error ? error.message : "Unable to update subscription.", conflict ? "CONFLICT" : "BAD_REQUEST", conflict ? 409 : 400);
    }
  }, request);
}

export async function deleteSubscriptionResponse(id: string) {
  return withCurrentAdmin(async (admin) => {
    const deleted = await deleteSubscription(admin.id, id);
    if (!deleted) return apiError("Subscription not found.", "NOT_FOUND", 404);
    return json({ success: true });
  });
}

export async function duplicateSubscriptionResponse(request: Request, id: string) {
  return withCurrentAdmin(async (admin) => {
    const parsedBody = await readJsonBody(request, LOCAL_JSON_BODY_LIMITS.small);
    if (!parsedBody.ok) return jsonBodyError(parsedBody);
    if (!parsedBody.value || typeof parsedBody.value !== "object" || Array.isArray(parsedBody.value)) {
      return apiError("Invalid JSON body.", "BAD_REQUEST", 400);
    }
    try {
      const subscription = await duplicateSubscription(admin.id, id, parsedBody.value);
      if (!subscription) return apiError("Subscription not found.", "NOT_FOUND", 404);
      return json({ subscription: withRequestSubscriptionLinks(subscription, request) }, 201);
    } catch (error) {
      return apiError(error instanceof Error ? error.message : "Unable to duplicate subscription.", "BAD_REQUEST", 400);
    }
  });
}

export async function refreshSubscriptionResponse(id: string, request?: Request) {
  return withCurrentAdmin(async (admin) => {
    return startManualRefresh(admin.id, id);
  }, request);
}

export async function refreshSubscriptionJobResponse(id: string, jobId: string, request?: Request) {
  return withCurrentAdmin((admin) => getManualRefreshJob(admin.id, id, jobId), request);
}
