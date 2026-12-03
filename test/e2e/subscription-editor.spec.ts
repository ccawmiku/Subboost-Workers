import { expect, test } from "@playwright/test";

test("reopens an AI-edited subscription, saves from the browser, and exposes the same rule order", async ({ page, request, baseURL }, testInfo) => {
  const origin = new URL(baseURL!).origin;
  const headers = { Origin: origin, "Sec-Fetch-Site": "same-origin" };
  const created = await request.post("/api/subscriptions", { headers, data: {
    name: `规则协作 ${testInfo.project.name}`,
    nodes: [{ name: "Fixture node", type: "ss", server: "example.test", port: 443, cipher: "aes-128-gcm", password: "fixture" }],
    config: { enabledGroups: ["final"] },
  } });
  expect(created.status()).toBe(201);
  const { subscription } = await created.json();
  const path = `/api/subscriptions/${subscription.id}/edit`;
  const editor = await request.get(path);
  expect(editor.status()).toBe(200);
  const applied = await request.post(path, {
    headers: { ...headers, "If-Match": editor.headers().etag },
    data: { mode: "apply", operations: [
      { action: "addCustomRules", args: [[
        { id: "exact", type: "DOMAIN", value: "app.example.test", target: "DIRECT" },
        { id: "suffix", type: "DOMAIN-SUFFIX", value: "example.test", target: "REJECT" },
      ]] },
      { action: "moveRules", args: [["custom-rule:suffix"], { before: "custom-rule:exact" }] },
    ] },
  });
  expect(applied.status(), await applied.text()).toBe(200);

  await page.goto(`/?editSubscriptionId=${subscription.id}`);
  const exactRule = page.locator("[title='DOMAIN,app.example.test,DIRECT']");
  await expect(exactRule).toBeVisible();
  await exactRule.locator("xpath=../../..").getByRole("button", { name: "上移规则" }).click();
  await page.getByRole("button", { name: "保存订阅", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const name = `网页保存 ${testInfo.project.name}`;
  await dialog.getByLabel("订阅名称").fill(name);
  const saved = page.waitForResponse((response) => response.url().endsWith(`/api/subscriptions/${subscription.id}`) && response.request().method() === "PUT");
  await dialog.getByRole("button", { name: "保存更新" }).click();
  expect((await saved).status()).toBe(200);

  const afterBrowserSave = await request.get(path);
  expect(afterBrowserSave.headers().etag).not.toBe(applied.headers().etag);
  const after = await afterBrowserSave.json();
  expect(after.settings.name).toBe(name);
  expect(after.editor.rules.filter((rule: { kind: string }) => rule.kind === "custom-rule").map((rule: { text: string }) => rule.text))
    .toEqual(["DOMAIN,app.example.test,DIRECT", "DOMAIN-SUFFIX,example.test,REJECT"]);
});
