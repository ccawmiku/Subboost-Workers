import { describe, expect, it } from "vitest";
import { createSecretRedactor, UnresolvedSecretPlaceholderError } from "./secret-redaction";

describe("secret-redaction package unit contract", () => {
  it("redacts and unredacts node credentials deterministically within owner scope", () => {
    const redactor = createSecretRedactor({ secretKey: "unit-key", scope: "owner-a" });
    const sub = {
      id: "s1",
      token: "tok-a",
      subscriptionUrl: "https://sub.example.com/api/subscriptions/tok-a/config.yaml",
      urls: ["https://up.example.com/feed?OwO=secret-owo"],
      nodes: [{ name: "N1", type: "vless", server: "a.example.com", port: 443, uuid: "u-1", "reality-opts": { "public-key": "pk-1", "short-id": "ab" } }],
      config: { sources: [{ id: "1", type: "url", content: "https://up.example.com/feed?OwO=secret-owo" }] },
    };
    const vault = redactor.collectVault([sub]);
    const redacted = redactor.redactSubscriptionDetail(sub);
    expect(JSON.stringify(redacted)).not.toContain("u-1");
    expect(JSON.stringify(redacted)).not.toContain("pk-1");
    expect(JSON.stringify(redacted)).not.toContain("secret-owo");
    expect(JSON.stringify(redacted)).toContain("a.example.com");

    const restored = redactor.unredactValue(redacted.nodes, vault) as Array<Record<string, unknown>>;
    expect(restored[0].uuid).toBe("u-1");
    expect((restored[0]["reality-opts"] as Record<string, unknown>)["public-key"]).toBe("pk-1");
    expect(() => redactor.unredactValue({ uuid: "__SB_SECRET_UUID_deadbeef1234__" }, vault)).toThrow(UnresolvedSecretPlaceholderError);
  });
});
