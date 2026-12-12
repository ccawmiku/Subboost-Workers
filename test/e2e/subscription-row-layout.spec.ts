
import { expect, test } from "@playwright/test";

test.use({ locale: "zh-CN", timezoneId: "Asia/Shanghai" });

const fixedDate = "2026-12-12T06:00:00.000Z";

test("keeps subscription details readable and the action bar inside the card", async ({ page, request, baseURL }, testInfo) => {
  const title = `东京线路・家庭网络与远程办公${testInfo.project.name === "mobile" ? "（移动端）" : ""}`;
  const created = await request.post("/api/subscriptions", {
    headers: { Origin: new URL(baseURL!).origin, "Sec-Fetch-Site": "same-origin" },
    data: {
      name: title,
      autoUpdateInterval: 12 * 3600,
      nodes: [{ name: "Fixture node", type: "ss", server: "example.test", port: 443, cipher: "aes-128-gcm", password: "fixture" }],
      config: { enabledGroups: ["final"] },
    },
  });
  expect(created.status()).toBe(201);

  await page.route((url) => url.pathname === "/api/subscriptions", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    for (const subscription of data.subscriptions) {
      subscription.createdAt = "2026-09-27T13:25:00.000Z";
      subscription.lastUpdatedAt = fixedDate;
    }
    await route.fulfill({ response, json: data });
  });
  await page.setViewportSize({ width: 960, height: 980 });
  await page.goto("/dashboard");

  const heading = page.getByRole("heading", { name: title, exact: true });
  const row = heading.locator("xpath=ancestor::div[.//button[@title='删除订阅']][1]");
  const toolbar = row.getByTitle("订阅设置（改名 / 自动更新）").locator("..");
  const details = heading.locator("xpath=../../..");
  await expect(heading).toBeVisible();
  await expect(toolbar.getByRole("button")).toHaveCount(6);


  for (const width of [390, 640, 768, 960, 1000, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 980 });
    const [titleBox, detailsBox, actionsBox] = await Promise.all([
      heading.boundingBox(), details.boundingBox(), toolbar.boundingBox(),
    ]);
    expect(titleBox, `title at ${width}px`).not.toBeNull();
    expect(detailsBox, `details at ${width}px`).not.toBeNull();
    expect(actionsBox, `actions at ${width}px`).not.toBeNull();
    expect(titleBox!.width, `title width at ${width}px`).toBeGreaterThanOrEqual(200);
    expect(await row.evaluate((element) => element.scrollWidth - element.clientWidth), `row overflow at ${width}px`).toBeLessThanOrEqual(1);
    if (width === 960) expect(actionsBox!.y).toBeGreaterThanOrEqual(detailsBox!.y + detailsBox!.height);
    if (width === 1440) expect(actionsBox!.y).toBeLessThan(detailsBox!.y + detailsBox!.height);
  }
});

