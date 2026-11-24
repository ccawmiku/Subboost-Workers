import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("lucide-react", () => ({
  ShieldCheck: () => React.createElement("span", null, "shield"),
}));

import { CloudflareAccessCard } from "./cloudflare-access-card";

describe("CloudflareAccessCard", () => {
  it("renders nothing when inactive or not in Cloudflare Access mode", () => {
    expect(renderToStaticMarkup(React.createElement(CloudflareAccessCard, { active: false, cloudflareAccess: true }))).toBe("");
    expect(renderToStaticMarkup(React.createElement(CloudflareAccessCard, { active: true, cloudflareAccess: false }))).toBe("");
  });

  it("renders authenticated email and logout link in Cloudflare Access mode", () => {
    const withEmail = renderToStaticMarkup(
      React.createElement(CloudflareAccessCard, {
        active: true,
        cloudflareAccess: true,
        email: "owner@example.test",
        logoutUrl: "/cdn-cgi/access/logout",
      })
    );
    expect(withEmail).toContain("Cloudflare Access 认证保护");
    expect(withEmail).toContain("owner@example.test");
    expect(withEmail).toContain('href="/cdn-cgi/access/logout"');

    const fallback = renderToStaticMarkup(
      React.createElement(CloudflareAccessCard, {
        active: true,
        cloudflareAccess: true,
      })
    );
    expect(fallback).toContain("已通过 Cloudflare Access 边缘校验");
    expect(fallback).toContain('href="/cdn-cgi/access/logout"');
  });
});
