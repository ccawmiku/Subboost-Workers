import { expect, test } from "@playwright/test";

test("Cloudflare Access allows the fixture human to open settings", async ({ page, request, baseURL }) => {
  const response = await request.get("/api/auth/me");
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    authenticated: true, cloudflareAccess: true, user: { informationNodesEnabled: true },
  });
  expect((await fetch(`${baseURL}/api/health/ready`)).status).toBe(401);
  await page.goto("/dashboard/settings");
  await expect(page.getByRole("heading", { name: "账户设置" })).toBeVisible();
  await expect(page.getByText("owner@example.test")).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: "信息节点", exact: true })).toHaveCount(0);
});
