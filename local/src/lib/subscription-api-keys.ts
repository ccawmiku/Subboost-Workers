import { createHash, randomBytes, randomUUID } from "node:crypto";
import { prisma } from "./prisma";
import type { CurrentAdmin } from "./auth";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const apiKeyPublicSelect = {
  id: true,
  name: true,
  prefix: true,
  permission: true,
  createdAt: true,
  expiresAt: true,
  lastUsedAt: true,
  revokedAt: true,
} as const;

export async function listSubscriptionApiKeys(ownerId: string) {
  return prisma.subscriptionApiKey.findMany({
    where: { ownerId, revokedAt: null },
    select: apiKeyPublicSelect,
    orderBy: { createdAt: "desc" },
  });
}

export async function createSubscriptionApiKey(ownerId: string, body: Record<string, unknown>) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const days = body.expiresInDays ?? 90;
  const permission = body.permission ?? "write";
  if (!name || name.length > 80) throw new Error("名称应为 1–80 个字符");
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) throw new Error("有效期应为 1–365 天");
  if (
    permission !== "read" &&
    permission !== "write" &&
    permission !== "mcp" &&
    permission !== "mcp-edit" &&
    permission !== "mcp-read"
  ) {
    throw new Error("权限无效");
  }
  if ((await prisma.subscriptionApiKey.count({ where: { ownerId, revokedAt: null } })) >= 20) {
    throw new Error("最多保留 20 个 API Key，请先撤销旧密钥");
  }
  const admin = await prisma.localAdmin.findUnique({ where: { id: ownerId }, select: { passwordHash: true } });
  if (!admin) throw new Error("账户不存在");
  const key = `${permission.startsWith("mcp") ? "sbm" : "sbk"}_${randomBytes(32).toString("base64url")}`;
  const metadata = await prisma.subscriptionApiKey.create({
    data: {
      id: randomUUID(),
      ownerId,
      name,
      keyHash: digest(key),
      prefix: key.slice(0, 12),
      permission,
      authFingerprint: digest(admin.passwordHash),
      expiresAt: new Date(Date.now() + days * 86400_000),
    },
    select: apiKeyPublicSelect,
  });
  return { key, metadata };
}

export async function revokeSubscriptionApiKey(ownerId: string, id: string) {
  const result = await prisma.subscriptionApiKey.updateMany({
    where: { ownerId, id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return result.count === 1;
}

/** Revokes all active API keys for the owner and rotates the fingerprint for managed accounts. */
export async function revokeAllSubscriptionApiKeys(ownerId: string): Promise<number> {
  const result = await prisma.subscriptionApiKey.updateMany({
    where: { ownerId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  const admin = await prisma.localAdmin.findUnique({ where: { id: ownerId }, select: { passwordHash: true } });
  if (admin && admin.passwordHash.startsWith("cloudflare-access-managed")) {
    await prisma.localAdmin.updateMany({
      where: { id: ownerId },
      data: { passwordHash: `cloudflare-access-managed:${randomUUID()}` },
    });
  }
  return result.count;
}

export async function authenticateSubscriptionApiKey(request: Request): Promise<{ admin: CurrentAdmin; permission: string } | null> {
  const match = /^Bearer (sb[km]_[A-Za-z0-9_-]{43})$/i.exec(request.headers.get("authorization") || "");
  if (!match) return null;
  const row = await prisma.subscriptionApiKey.findUnique({ where: { keyHash: digest(match[1]) } });
  if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) return null;
  if (match[1].startsWith("sbm_") !== ["mcp", "mcp-edit", "mcp-read"].includes(row.permission)) return null;
  const admin = await prisma.localAdmin.findUnique({
    where: { id: row.ownerId },
    select: { id: true, username: true, passwordHash: true },
  });
  if (!admin || digest(admin.passwordHash) !== row.authFingerprint) return null;
  // Update at most once per minute; never store or log the bearer secret.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await prisma.subscriptionApiKey.updateMany({
      where: { id: row.id, revokedAt: null },
      data: { lastUsedAt: new Date() },
    });
  }
  return { admin: { id: admin.id, username: admin.username }, permission: row.permission };
}
