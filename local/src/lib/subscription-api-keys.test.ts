import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";

const mocks = vi.hoisted(() => ({
  currentAdmin: vi.fn(),
  admin: { findUnique: vi.fn(), updateMany: vi.fn() },
  keys: { findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
}));
vi.mock("./prisma", () => ({ prisma: { localAdmin: mocks.admin, subscriptionApiKey: mocks.keys } }));
vi.mock("./auth", () => ({ getCurrentAdmin: mocks.currentAdmin }));

import {
  authenticateSubscriptionApiKey,
  createSubscriptionApiKey,
  listSubscriptionApiKeys,
  revokeAllSubscriptionApiKeys,
  revokeSubscriptionApiKey,
} from "./subscription-api-keys";
import { withCurrentAdmin } from "./api-auth";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = `sbk_${"A".repeat(43)}`;
const request = (path = "/api/subscriptions/sub-1", method = "GET", authHeader = `Bearer ${token}`) =>
  new Request(`https://example.test${path}`, { method, headers: { Authorization: authHeader } });
const row = () => ({
  id: "key-1",
  ownerId: "owner",
  permission: "write",
  keyHash: hash(token),
  authFingerprint: hash("password-hash"),
  revokedAt: null,
  expiresAt: new Date(Date.now() + 3600_000),
  lastUsedAt: null,
});

describe("subscription API Keys", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.currentAdmin.mockResolvedValue(null);
    mocks.keys.count.mockResolvedValue(0);
    mocks.admin.findUnique.mockResolvedValue({ id: "owner", username: "owner", passwordHash: "password-hash" });
    mocks.admin.updateMany.mockResolvedValue({ count: 1 });
    mocks.keys.findUnique.mockResolvedValue(row());
    mocks.keys.updateMany.mockResolvedValue({ count: 1 });
    mocks.keys.create.mockImplementation(async ({ data }) => ({
      id: data.id,
      name: data.name,
      prefix: data.prefix,
      permission: data.permission,
      expiresAt: data.expiresAt,
    }));
  });

  it("returns the full secret once, stores only its digest and exposes metadata-only lists", async () => {
    const result = await createSubscriptionApiKey("owner", { name: "AI", permission: "read", expiresInDays: 30 });
    expect(result.key).toMatch(/^sbk_[A-Za-z0-9_-]{43}$/);
    const mcpEdit = await createSubscriptionApiKey("owner", { name: "MCP", permission: "mcp-edit", expiresInDays: 30 });
    expect(mcpEdit.key).toMatch(/^sbm_[A-Za-z0-9_-]{43}$/);
    const data = mocks.keys.create.mock.calls[0][0].data;
    expect(data.keyHash).toBe(hash(result.key));
    expect(data.keyHash).not.toBe(result.key);
    expect(data.authFingerprint).toBe(hash("password-hash"));
    expect(JSON.stringify(data)).not.toContain(result.key);
    expect(result.metadata).not.toHaveProperty("keyHash");
    mocks.keys.findMany.mockResolvedValue([result.metadata]);
    await listSubscriptionApiKeys("owner");
    expect(mocks.keys.findMany.mock.calls[0][0].select).not.toHaveProperty("keyHash");
  });

  it("validates names, expiry, permission and key counts", async () => {
    for (const body of [
      { name: "" },
      { name: "a", expiresInDays: 0 },
      { name: "a", expiresInDays: 366 },
      { name: "a", expiresInDays: 1.5 },
      { name: "a", permission: "admin" },
    ]) {
      await expect(createSubscriptionApiKey("owner", body)).rejects.toThrow();
    }
    mocks.keys.count.mockResolvedValue(20);
    await expect(createSubscriptionApiKey("owner", { name: "a" })).rejects.toThrow(/20/);
    mocks.keys.count.mockResolvedValue(0);
    mocks.admin.findUnique.mockResolvedValueOnce(null);
    await expect(createSubscriptionApiKey("owner", { name: "a" })).rejects.toThrow("账户不存在");
  });

  it("rejects malformed, unknown, expired, revoked and password-invalidated secrets", async () => {
    await expect(authenticateSubscriptionApiKey(new Request("https://example.test"))).resolves.toBeNull();
    expect(mocks.keys.findUnique).not.toHaveBeenCalled();
    for (const candidate of [
      null,
      { ...row(), revokedAt: new Date() },
      { ...row(), expiresAt: new Date(0) },
      { ...row(), authFingerprint: "old-password" },
    ]) {
      mocks.keys.findUnique.mockResolvedValue(candidate);
      await expect(authenticateSubscriptionApiKey(request())).resolves.toBeNull();
    }
  });

  it("authorizes only existing subscription reads, saves and refreshes, and ignores non-sbk authorization headers", async () => {
    const handler = vi.fn(async (admin) => Response.json({ ownerId: admin.id }));
    for (const [path, method] of [
      ["/api/subscriptions", "GET"],
      ["/api/subscriptions/schema", "GET"],
      ["/api/subscriptions/sub-1", "PUT"],
      ["/api/subscriptions/sub-1/refresh", "POST"],
    ]) {
      const response = await withCurrentAdmin(handler, request(path, method));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(handler).toHaveBeenCalledWith({ id: "owner", username: "owner" });
    for (const [path, method] of [
      ["/api/subscriptions", "POST"],
      ["/api/subscriptions/sub-1", "DELETE"],
      ["/api/subscriptions/sub-1/reset-link", "POST"],
      ["/api/auth/password", "POST"],
      ["/api/settings/api-keys", "POST"],
      ["/api/templates", "GET"],
    ]) {
      expect((await withCurrentAdmin(handler, request(path, method))).status).toBe(403);
    }
    expect((await withCurrentAdmin(handler, request("/api/subscriptions", "GET", "Bearer non-sbk-jwt"))).status).toBe(401);
    mocks.keys.findUnique.mockResolvedValue({ ...row(), permission: "read" });
    expect((await withCurrentAdmin(handler, request())).status).toBe(200);
    expect((await withCurrentAdmin(handler, request(undefined, "PUT"))).status).toBe(403);
    expect((await withCurrentAdmin(handler, request("/api/subscriptions/sub-1/refresh", "POST"))).status).toBe(403);
    expect((await withCurrentAdmin(handler)).status).toBe(401); // Account routes remain session-only.
  });

  it("scopes revocation to the owner, supports bulk revocation, and throttles last-used writes", async () => {
    await revokeSubscriptionApiKey("owner", "key-1");
    expect(mocks.keys.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: "owner", id: "key-1", revokedAt: null } }));

    mocks.keys.updateMany.mockResolvedValueOnce({ count: 3 });
    await expect(revokeAllSubscriptionApiKeys("owner")).resolves.toBe(3);
    expect(mocks.admin.updateMany).not.toHaveBeenCalled();

    mocks.admin.findUnique.mockResolvedValueOnce({ id: "owner", username: "owner", passwordHash: "cloudflare-access-managed" });
    mocks.keys.updateMany.mockResolvedValueOnce({ count: 2 });
    await expect(revokeAllSubscriptionApiKeys("owner")).resolves.toBe(2);
    expect(mocks.admin.updateMany).toHaveBeenCalledWith({
      where: { id: "owner" },
      data: { passwordHash: expect.stringMatching(/^cloudflare-access-managed:/) },
    });

    mocks.keys.updateMany.mockClear();
    mocks.keys.findUnique.mockResolvedValue({ ...row(), lastUsedAt: new Date() });
    await expect(authenticateSubscriptionApiKey(request())).resolves.toMatchObject({ admin: { id: "owner" } });
    expect(mocks.keys.updateMany).not.toHaveBeenCalled();
  });
});
