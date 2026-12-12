import { withCurrentAdmin } from "@local/lib/api-auth";
import { apiError, json, jsonBodyError, readJsonBody } from "@local/lib/http";
import { isEditObject, parseEditorCommands } from "@local/lib/subscription-edit-schema";
import { prepareSubscriptionEdit, readSubscriptionEditor } from "@local/lib/subscription-editor";
import { withRequestSubscriptionLinks } from "@local/lib/subscription-links";
import { getSubscription, updateSubscription } from "@local/lib/subscription-service";

type RouteContext = { params: Promise<{ id: string }> };

function editorResponse(data: Record<string, unknown>, version: string) {
  const response = json({ ...data, version });
  response.headers.set("ETag", `"${version}"`);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET(request: Request, { params }: RouteContext) {
  const { id } = await params;
  return withCurrentAdmin(async (admin) => {
    const subscription = await getSubscription(admin.id, id);
    if (!subscription) return apiError("Subscription not found.", "NOT_FOUND", 404);
    return editorResponse({
      editor: readSubscriptionEditor(subscription),
      settings: {
        name: subscription.name,
        autoUpdateInterval: subscription.autoUpdateInterval,
        smartNodeMatchingEnabled: subscription.config.smartNodeMatchingEnabled !== false,
      },
    }, subscription.updatedAt);
  }, request);
}

export async function POST(request: Request, { params }: RouteContext) {
  const { id } = await params;
  return withCurrentAdmin(async (admin) => {
    const ifMatch = request.headers.get("if-match");
    if (!ifMatch) return apiError("Read the editor and send its ETag in If-Match.", "CONFLICT", 428);
    const subscription = await getSubscription(admin.id, id);
    if (!subscription) return apiError("Subscription not found.", "NOT_FOUND", 404);
    // Cloudflare may mark an ETag weak when compressing the JSON response.
    if (ifMatch.replace(/^W\//, "") !== `"${subscription.updatedAt}"`) {
      return apiError("The subscription changed. Read the editor again.", "CONFLICT", 409);
    }
    const parsed = await readJsonBody(request, 1024 * 1024);
    if (!parsed.ok) return jsonBodyError(parsed);
    const body = parsed.value;
    if (!isEditObject(body) || (body.mode !== "preview" && body.mode !== "apply") ||
        Object.keys(body).some((key) => key !== "mode" && key !== "operations" && key !== "previewHash") ||
        (body.previewHash !== undefined && (body.mode !== "apply" || typeof body.previewHash !== "string" ||
          !/^[a-f0-9]{64}$/.test(body.previewHash)))) {
      return apiError("Expected an edit mode and operations.", "BAD_REQUEST", 400);
    }

    let edit: Awaited<ReturnType<typeof prepareSubscriptionEdit>>;
    try {
      edit = await prepareSubscriptionEdit(subscription, parseEditorCommands(body.operations));
    } catch (error) {
      return apiError(error instanceof Error ? error.message : "Unable to run editor operations.", "VALIDATION_ERROR", 400);
    }
    const { changes, ...preview } = edit;
    const changed = Object.keys(changes).length > 0;
    if (body.mode === "preview") return editorResponse({ ...preview, changed }, subscription.updatedAt);
    if (body.previewHash !== undefined && body.previewHash !== edit.previewHash) {
      return apiError("The edit no longer matches its preview. Generate a new preview.", "CONFLICT", 409);
    }

    if (!changed) {
      const { urls: _urls, nodes: _nodes, config: _config, subscriptionInfo: _info, ...summary } = subscription;
      return editorResponse({ ...preview, changed, subscription: withRequestSubscriptionLinks(summary, request) }, subscription.updatedAt);
    }

    try {
      const updated = await updateSubscription(admin.id, id, changes, subscription.updatedAt);
      if (!updated) return apiError("Subscription not found.", "NOT_FOUND", 404);
      return editorResponse({ ...preview, changed, subscription: withRequestSubscriptionLinks(updated, request) }, updated.updatedAt);
    } catch (error) {
      if (error instanceof Error && error.name === "SubscriptionConflictError") {
        return apiError("The subscription changed. Read the editor again.", "CONFLICT", 409);
      }
      return apiError("Unable to save editor operations.", "GENERATION_FAILED", 400);
    }
  }, request);
}
