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

  it("redacts and restores config.rawYaml and editor.rawYaml while preserving comments when clean", () => {
    const redactor = createSecretRedactor({ secretKey: "unit-key", scope: "owner-a" });
    const cleanRawYaml = `# 保留注释
mixed-port: 7897
rules:
  - "MATCH,DIRECT"
`;
    const secretRawYaml = `# 含手写节点
mixed-port: 7897
proxies:
  - {name: "Manual", type: trojan, server: t.example.com, port: 443, password: "raw-secret-pass"}
proxy-providers:
  sub_a:
    type: http
    url: "https://provider.example.com/sub?token=provider-secret"
    header:
      Authorization: ["Bearer header-secret"]
`;
    const subWithSecret = {
      id: "s-yaml",
      token: "tok-yaml",
      subscriptionUrl: "https://sub.example.com/api/subscriptions/tok-yaml/config.yaml",
      urls: [],
      nodes: [],
      config: { subscriptionMode: "yaml", rawYaml: secretRawYaml },
    };

    const cleanResponse = redactor.redactMcpToolResponse("get_editor", {
      editor: { subscriptionMode: "yaml", rawYaml: cleanRawYaml },
    }) as { editor: { rawYaml: string } };
    expect(cleanResponse.editor.rawYaml).toBe(cleanRawYaml);

    const vault = redactor.collectVault([subWithSecret]);
    const redactedDetail = redactor.redactSubscriptionDetail(subWithSecret) as { config: { rawYaml: string } };
    expect(redactedDetail.config.rawYaml).not.toContain("raw-secret-pass");
    expect(redactedDetail.config.rawYaml).not.toContain("provider-secret");
    expect(redactedDetail.config.rawYaml).not.toContain("header-secret");
    expect(redactedDetail.config.rawYaml).toContain("t.example.com");

    const editedRawYaml = `${redactedDetail.config.rawYaml}\nrules:\n  - "MATCH,DIRECT"\n`;
    const restored = redactor.unredactValue({ rawYaml: editedRawYaml }, vault) as { rawYaml: string };
    expect(restored.rawYaml).toContain("raw-secret-pass");
    expect(restored.rawYaml).toContain("provider-secret");
    expect(restored.rawYaml).toContain("header-secret");

    const editorResponse = redactor.redactMcpToolResponse("get_editor", {
      editor: { subscriptionMode: "yaml", rawYaml: secretRawYaml },
    }) as { editor: { rawYaml: string } };
    expect(editorResponse.editor.rawYaml).not.toContain("raw-secret-pass");
    expect(editorResponse.editor.rawYaml).not.toContain("provider-secret");
  });
});
