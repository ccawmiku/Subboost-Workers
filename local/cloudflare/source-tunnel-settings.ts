import type { SourceTunnelSettings } from "../src/lib/source-tunnel-settings";
import { decryptJson, encryptJson } from "../src/lib/crypto";
import { getCloudflareEnv } from "./env";

export async function getSourceTunnelSettings(ownerId?: string): Promise<SourceTunnelSettings | null> {
  const db = getCloudflareEnv().DB;
  const row = ownerId
    ? await db.prepare('SELECT "encryptedSettings" FROM "SourceTunnelSettings" WHERE "ownerId" = ?')
      .bind(ownerId).first<{ encryptedSettings: string }>()
    : await db.prepare(`
        SELECT "encryptedSettings" FROM "SourceTunnelSettings"
        WHERE "ownerId" = (SELECT "id" FROM "LocalAdmin" ORDER BY "createdAt" ASC LIMIT 1)
      `).first<{ encryptedSettings: string }>();
  return decryptJson<SourceTunnelSettings | null>(row?.encryptedSettings, null);
}

export async function saveSourceTunnelSettings(ownerId: string, settings: SourceTunnelSettings | null): Promise<void> {
  const db = getCloudflareEnv().DB;
  if (!settings) {
    await db.prepare('DELETE FROM "SourceTunnelSettings" WHERE "ownerId" = ?').bind(ownerId).run();
    return;
  }
  await db.prepare(`
    INSERT INTO "SourceTunnelSettings" ("ownerId", "encryptedSettings") VALUES (?, ?)
    ON CONFLICT ("ownerId") DO UPDATE SET "encryptedSettings" = excluded."encryptedSettings"
  `).bind(ownerId, encryptJson(settings)).run();
}
