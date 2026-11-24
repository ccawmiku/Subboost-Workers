import { withCurrentAdmin } from "@local/lib/api-auth";
import { apiError, json, jsonBodyError, readJsonBody, LOCAL_JSON_BODY_LIMITS } from "@local/lib/http";
import {
  createSubscriptionApiKey,
  listSubscriptionApiKeys,
  revokeAllSubscriptionApiKeys,
} from "@local/lib/subscription-api-keys";

export async function GET() {
  return withCurrentAdmin(async (admin) => {
    const response = json({ keys: await listSubscriptionApiKeys(admin.id) });
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
}

export async function POST(request: Request) {
  return withCurrentAdmin(async (admin) => {
    const body = await readJsonBody(request, LOCAL_JSON_BODY_LIMITS.small);
    if (!body.ok) return jsonBodyError(body);
    if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
      return apiError("Invalid JSON body.", "BAD_REQUEST", 400);
    }
    try {
      const result = await createSubscriptionApiKey(admin.id, body.value as Record<string, unknown>);
      const response = json(result, 201);
      response.headers.set("Cache-Control", "no-store");
      return response;
    } catch (error) {
      return apiError(error instanceof Error ? error.message : "Unable to create API Key.", "BAD_REQUEST", 400);
    }
  });
}

export async function DELETE() {
  return withCurrentAdmin(async (admin) => {
    const revokedCount = await revokeAllSubscriptionApiKeys(admin.id);
    const response = json({ success: true, revokedCount });
    response.headers.set("Cache-Control", "no-store");
    return response;
  });
}
