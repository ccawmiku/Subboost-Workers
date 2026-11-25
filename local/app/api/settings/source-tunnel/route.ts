import { isIP } from "node:net";
import { withCurrentAdmin } from "@local/lib/api-auth";
import { authModeFields } from "@local/lib/auth-mode";
import { apiError, getStringField, json, jsonBodyError, readJsonBody } from "@local/lib/http";
import { getSourceTunnelSettings, saveSourceTunnelSettings } from "@local/lib/source-tunnel-settings";

function settingsResponse(endpoint: string | null) {
  const response = json({ endpoint, configured: endpoint !== null });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function GET() {
  return withCurrentAdmin(async (admin) => {
    if (!(await authModeFields()).cloudflareAccess) return apiError("Tunnel source import is unavailable.", "NOT_FOUND", 404);
    const settings = await getSourceTunnelSettings(admin.id);
    return settingsResponse(settings?.endpoint ?? null);
  });
}

export async function PUT(request: Request) {
  return withCurrentAdmin(async (admin) => {
    if (!(await authModeFields()).cloudflareAccess) return apiError("Tunnel source import is unavailable.", "NOT_FOUND", 404);
    const body = await readJsonBody(request, 4096);
    if (!body.ok) return jsonBodyError(body);
    const endpoint = getStringField(body.value, "endpoint");
    const clientId = getStringField(body.value, "clientId");
    const clientSecret = getStringField(body.value, "clientSecret");
    const relaySecret = getStringField(body.value, "relaySecret");
    let target: URL;
    try {
      target = new URL(endpoint);
    } catch {
      return apiError("请填写有效的 Tunnel HTTPS 地址。", "VALIDATION_ERROR", 400);
    }
    if (
      target.protocol !== "https:" || target.port || target.username || target.password || target.search || target.hash ||
      !target.hostname.includes(".") || isIP(target.hostname) || target.hostname.endsWith(".local") ||
      target.hostname.endsWith(".localhost") || endpoint.length > 512
    ) {
      return apiError("Tunnel 地址必须是无凭据和查询参数的公网 HTTPS 域名。", "VALIDATION_ERROR", 400);
    }

    const tokenPattern = /^[A-Za-z0-9_.-]{8,256}$/;
    if (![clientId, clientSecret, relaySecret].every((value) => tokenPattern.test(value))) {
      return apiError("请填写有效的 Access Client ID、Client Secret 和路由器密钥。", "VALIDATION_ERROR", 400);
    }

    await saveSourceTunnelSettings(admin.id, { endpoint: target.href, clientId, clientSecret, relaySecret });
    return settingsResponse(target.href);
  });
}

export async function DELETE() {
  return withCurrentAdmin(async (admin) => {
    if (!(await authModeFields()).cloudflareAccess) return apiError("Tunnel source import is unavailable.", "NOT_FOUND", 404);
    await saveSourceTunnelSettings(admin.id, null);
    return settingsResponse(null);
  });
}
