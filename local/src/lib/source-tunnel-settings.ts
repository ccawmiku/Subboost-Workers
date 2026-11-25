export type SourceTunnelSettings = {
  endpoint: string;
  clientId: string;
  clientSecret: string;
  relaySecret: string;
};

export async function getSourceTunnelSettings(_ownerId?: string): Promise<SourceTunnelSettings | null> {
  return null;
}

export async function saveSourceTunnelSettings(_ownerId: string, _settings: SourceTunnelSettings | null): Promise<void> {
  throw new Error("Tunnel source import requires the Cloudflare Workers deployment.");
}
