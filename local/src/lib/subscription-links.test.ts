import { afterEach, describe, expect, it } from "vitest";
import { resolveSubscriptionUrl, withRequestSubscriptionLinks } from "./subscription-links";

const originalPublicOrigin = process.env.PUBLIC_SUBSCRIPTION_ORIGIN;

afterEach(() => {
  if (originalPublicOrigin === undefined) delete process.env.PUBLIC_SUBSCRIPTION_ORIGIN;
  else process.env.PUBLIC_SUBSCRIPTION_ORIGIN = originalPublicOrigin;
});

describe("subscription links follow the active public origin", () => {
  const path = "/api/subscriptions/example-token/config.yaml?download=1";
  const aliasPath = "/sub/example-token/config.yaml";

  it.each(["https://subboost.onya.cc", "https://subboost.yaemiko.lol", "http://localhost:3001"])(
    "rebases existing links for %s without changing their token or query",
    (origin) => {
      const old = "https://old.example" + path;
      expect(resolveSubscriptionUrl(old, origin + "/dashboard")).toBe(origin + path);
      expect(resolveSubscriptionUrl(path, origin + "/dashboard")).toBe(origin + path);
      expect(resolveSubscriptionUrl("https://old.example" + aliasPath, origin + "/dashboard")).toBe(origin + aliasPath);
    }
  );

  it("uses PUBLIC_SUBSCRIPTION_ORIGIN when configured to a valid HTTPS origin", () => {
    process.env.PUBLIC_SUBSCRIPTION_ORIGIN = "https://sub.yaemiko.lol/";
    expect(resolveSubscriptionUrl("https://old.example" + path, "https://subboost.onya.cc/dashboard")).toBe(
      "https://sub.yaemiko.lol" + path
    );
    expect(resolveSubscriptionUrl("https://old.example" + path, "https://subboost.onya.cc/dashboard", "invalid-origin")).toBe(
      "https://subboost.onya.cc" + path
    );
    expect(resolveSubscriptionUrl("https://old.example" + path, "https://subboost.onya.cc/dashboard", "http://insecure.test")).toBe(
      "https://subboost.onya.cc" + path
    );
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
