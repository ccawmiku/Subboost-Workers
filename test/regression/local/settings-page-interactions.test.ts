import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CloudflareAccessCard } from "../../../local/src/components/cloudflare-access-card";

it("shows a single Access logout only for a signed-in Access user", () => {
  const render = (active: boolean) => renderToStaticMarkup(React.createElement(CloudflareAccessCard, {
    active, cloudflareAccess: true, email: "owner@example.test",
  }));
  expect(render(false)).toBe("");
  expect(render(true)).toContain("owner@example.test");
  expect(render(true)).toContain('href="/cdn-cgi/access/logout"');
});
