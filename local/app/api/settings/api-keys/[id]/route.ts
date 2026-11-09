import { withCurrentAdmin } from "@local/lib/api-auth";
import { apiError, json } from "@local/lib/http";
import { revokeSubscriptionApiKey } from "@local/lib/subscription-api-keys";

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withCurrentAdmin(async (admin) => await revokeSubscriptionApiKey(admin.id, id)
    ? json({ success: true }) : apiError("API Key not found.", "NOT_FOUND", 404));
}
