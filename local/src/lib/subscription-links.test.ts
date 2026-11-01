import { describe, expect, it } from "vitest";
import { resolveSubscriptionUrl, withRequestSubscriptionLinks } from "./subscription-links";

describe("subscription links follow the active public origin", () => {
  const path = "/api/subscriptions/example-token/config.yaml?download=1";
  it.each(["https://subboost.onya.cc", "https://subboost.yaemiko.lol", "http://localhost:3001"])(
    "rebases existing links for %s without changing their token or query", origin => {
      const old = "https://old.example" + path;
      expect(resolveSubscriptionUrl(old, origin + "/dashboard")).toBe(origin + path);
      expect(resolveSubscriptionUrl(path, origin + "/dashboard")).toBe(origin + path);
    });
  it("updates API summary and download fields without mutating stored data or trusting forwarded headers", () => {
    const saved = { id: "s1", subscriptionUrl: "https://old.example" + path, yamlUrl: "https://old.example" + path };
    const request = new Request("https://subboost.onya.cc/api/subscriptions", {
      headers: { "X-Forwarded-Host": "other.example", "X-Forwarded-Proto": "http" },
    });
    const result = withRequestSubscriptionLinks(saved, request);
    expect(result.subscriptionUrl).toBe("https://subboost.onya.cc" + path);
    expect(result.yamlUrl).toBe(result.subscriptionUrl);
    expect(saved.subscriptionUrl).toContain("old.example");
  });
  it("preserves unrelated links and malformed input", () => {
    expect(resolveSubscriptionUrl("https://other.example/sub", "https://subboost.onya.cc")).toBe("https://other.example/sub");
    expect(resolveSubscriptionUrl("bad URL", "not a URL")).toBe("bad URL");
  });
});
