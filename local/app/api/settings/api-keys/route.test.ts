import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ admin: vi.fn(), create: vi.fn(), list: vi.fn(), revoke: vi.fn() }));
vi.mock("@local/lib/auth", () => ({ getCurrentAdmin: mocks.admin }));
vi.mock("@local/lib/subscription-api-keys", () => ({ createSubscriptionApiKey: mocks.create, listSubscriptionApiKeys: mocks.list, revokeSubscriptionApiKey: mocks.revoke }));
import { GET, POST } from "./route";
import { DELETE } from "./[id]/route";
import { GET as schema } from "../../subscriptions/schema/route";
const request = (body: string) => new Request("http://localhost/api/settings/api-keys", { method: "POST", headers: { "Content-Type": "application/json" }, body });
describe("session-only API Key management", () => {
  beforeEach(() => { vi.resetAllMocks(); mocks.admin.mockResolvedValue({ id: "owner", username: "owner" }); });
  it("lists and creates metadata through an administrator session with no caching", async () => {
    mocks.list.mockResolvedValue([{ id: "key-1" }]);
    const listed = await GET(); expect(listed.headers.get("Cache-Control")).toBe("no-store"); expect(await listed.json()).toEqual({ keys: [{ id: "key-1" }] });
    mocks.create.mockResolvedValue({ key: "test-only-secret", metadata: { id: "key-1" } });
    const created = await POST(request(JSON.stringify({ name: "AI" })));
    expect(created.status).toBe(201); expect(created.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.create).toHaveBeenCalledWith("owner", { name: "AI" });
    mocks.admin.mockResolvedValue(null); expect((await GET()).status).toBe(401); expect((await POST(request("{}"))).status).toBe(401);
  });
  it("rejects invalid or oversized bodies and reports creation errors", async () => {
    for (const body of ["bad-json", "[]", "null"]) expect((await POST(request(body))).status).toBe(400);
    expect((await POST(request(JSON.stringify({ name: "a".repeat(66000) })))).status).toBe(413);
    mocks.create.mockRejectedValueOnce(new Error("too many keys")); expect((await POST(request("{}"))).status).toBe(400);
    mocks.create.mockRejectedValueOnce("unexpected"); expect((await POST(request("{}"))).status).toBe(400);
  });
  it("revokes by owner and returns the supported frontend operations in OpenAPI", async () => {
    mocks.revoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const context = { params: Promise.resolve({ id: "key-1" }) };
    expect((await DELETE(new Request("http://localhost"), context)).status).toBe(200);
    expect((await DELETE(new Request("http://localhost"), context)).status).toBe(404);
    expect(mocks.revoke).toHaveBeenCalledWith("owner", "key-1");
    const document = await (await schema(new Request("http://localhost/api/subscriptions/schema"))).json();
    expect(document.openapi).toBe("3.1.0"); expect(document.paths["/api/subscriptions/{id}"].put).toBeDefined();
    expect(document.paths["/api/subscriptions/{id}"].delete).toBeUndefined();
  });
});
