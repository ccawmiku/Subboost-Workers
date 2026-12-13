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
  await expect(page.getByText("MCP 访问", { exact: true })).toBeVisible();
  await expect(page.getByText(/本地管理员|允许本机和局域网订阅|运行端点/)).toHaveCount(0);
  await expect(page.getByText(/每条最多 500 个节点/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("button", { name: "查看 Cloudflare 额度" }).click();
  const dialog = page.getByRole("dialog");
  for (const product of ["Workers", "D1", "Queues"]) {
    await expect(dialog.getByRole("heading", { name: product, exact: true })).toBeVisible();
  }
  await dialog.getByRole("button", { name: "刷新" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("link", { name: "信息节点", exact: true })).toHaveCount(0);
});
