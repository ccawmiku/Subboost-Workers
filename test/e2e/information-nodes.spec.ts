import { expect, test, type APIRequestContext, type APIResponse, type Page } from "@playwright/test";
import { load } from "js-yaml";

const adminPath = "/api/information/admin";
const nodeKey = "traffic";
const nodeNameA = "示例 A · 剩余 635.4 GB";
const renamedNodeA = "示例 A · 剩余 629.2 GB";
const nodeNameB = '示例 B · 剩余 72.8 GB # "standby"';
const ordinaryNode = {
  name: "示例普通节点",
  type: "ss",
  server: "ordinary.example.test",
  port: 443,
  cipher: "aes-128-gcm",
  password: "fixture-only",
};
const importedSourceId = "worker-e2e-source";
const browserHeaders = (origin: string) => ({ Origin: origin, "Sec-Fetch-Site": "same-origin" });

type Proxy = { name: string; uuid: string };
type Provider = { proxies: Proxy[] };

async function createReportingSource(page: Page, origin: string, name: string, ttlHours?: string) {
  await page.getByRole("button", { name: "新建来源", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("来源名称").fill(name);
  if (ttlHours) await dialog.getByLabel("过期阈值（小时）").fill(ttlHours);
  await dialog.getByRole("button", { name: "创建来源", exact: true }).click();
  await expect(dialog).toBeHidden();

  const card = page.getByRole("region", { name, exact: true });
  await expect(card).toBeVisible();
  const reportPath = await card.getByLabel("上报地址").textContent();
  const endpoint = new URL(reportPath!);
  expect(endpoint.origin).toBe(origin);
  expect(endpoint.pathname).toMatch(/^\/api\/information\/v1\/report\/[0-9a-f-]+$/);
  await card.getByRole("button", { name: "创建上报凭据", exact: true }).click();
  const tokenField = dialog.getByLabel("上报 Token", { exact: true });
  await expect(tokenField).not.toHaveValue("");
  const token = await tokenField.inputValue();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  await dialog.getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(dialog).toBeHidden();

  return { endpoint, token, card };
}

function report(endpoint: URL, token: string, name: string, observedAt: number) {
  return fetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ nodes: [{ id: nodeKey, name, observedAt }] }),
  });
}

async function importWithExistingQueue(request: APIRequestContext, origin: string, url: string) {
  const start = await request.post("/api/source-import", { headers: browserHeaders(origin), data: { url } });
  expect(start.status()).toBe(202);
  const { jobId } = await start.json();
  let result: APIResponse | undefined;
  await expect.poll(async () => {
    result = await request.get(`/api/source-import?jobId=${jobId}`);
    return result.status();
  }, { timeout: 25_000 }).not.toBe(202);
  expect(result!.status()).toBe(200);
  const json = await result!.json();
  expect(json.parseResult.totalParsed).toBe(2);
  expect(json.parseResult.totalFailed).toBe(0);
  return json.parseResult.nodes;
}

test("keeps issued credentials usable when the status refresh fails", async ({ context, page, request, baseURL }, testInfo) => {
  const origin = new URL(baseURL!).origin;
  const name = `刷新失败测试 (${testInfo.project.name})`;
  const source = await request.post(`${adminPath}/sources`, {
    headers: browserHeaders(origin),
    data: { name, note: "", enabled: true, ttlSeconds: 43200 },
  });
  expect(source.status()).toBe(201);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.goto("/dashboard/information-nodes");
  const card = page.getByRole("region", { name, exact: true });
  await expect(card).toBeVisible();

  await page.route(`${origin}${adminPath}`, (route) => route.fulfill({
    status: 503,
    json: { error: "模拟刷新失败" },
  }), { times: 1 });
  await card.getByRole("button", { name: "创建上报凭据", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("status")).toHaveText("已创建上报凭据。");
  await expect(dialog.getByRole("alert")).toHaveText("状态刷新失败，请点击「刷新状态」。");
  const token = await dialog.getByLabel("上报 Token", { exact: true }).inputValue();
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  await dialog.getByRole("button", { name: "复制上报 Token", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(token);

  await dialog.getByRole("button", { name: "关闭", exact: true }).first().click();
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await expect(card.getByRole("button", { name: "轮换上报凭据", exact: true })).toBeVisible();
});

test("reports, aggregates, imports and refreshes stable information nodes", async ({ context, page, request, baseURL }, testInfo) => {
  const origin = new URL(baseURL!).origin;
  const sourceNameA = `示例来源 A (${testInfo.project.name})`;
  const sourceNameB = `示例来源 B (${testInfo.project.name})`;
  const subName = `状态信息 (${testInfo.project.name})`;

  // These requests cross the Worker boundary without the browser's Access cookie.
  expect((await fetch(`${origin}${adminPath}`, { redirect: "manual" })).status).toBe(401);
  expect((await request.get(adminPath)).status()).toBe(200);
  expect((await request.post(`${adminPath}/sources`, {
    headers: { Origin: "https://other.example.test" },
    data: { name: "Cross-origin" },
  })).status()).toBe(403);

  await page.goto("/");
  const isMobile = testInfo.project.name === "mobile";
  const headerNav = page.getByRole("navigation", { name: isMobile ? "移动端主导航" : "主导航", exact: true });
  const infoLink = headerNav.getByRole("link", { name: "信息节点", exact: true });
  const openMenu = page.getByRole("button", { name: "打开导航菜单" });
  if (isMobile) await openMenu.click();
  await expect(headerNav.getByRole("link")).toHaveText(["首页", "我的订阅", "模板库", "信息节点"]);
  await infoLink.click();
  await expect(page.getByRole("heading", { name: "信息节点", exact: true })).toBeVisible();
  if (isMobile) await openMenu.click();
  await expect(headerNav.locator('a[aria-current="page"]')).toHaveText("信息节点");

  if (isMobile) {
    await page.getByRole("button", { name: "关闭导航菜单" }).click();
    const bottomNav = page.getByRole("navigation", { name: "底部导航", exact: true });
    await expect(bottomNav.getByRole("link")).toHaveText(["首页", "订阅", "模板", "信息节点"]);
    await expect(bottomNav.locator('a[aria-current="page"]')).toHaveText("信息节点");
    await bottomNav.getByRole("link", { name: "首页", exact: true }).click();
    await bottomNav.getByRole("link", { name: "信息节点", exact: true }).click();
    await expect(page.getByRole("heading", { name: "信息节点", exact: true })).toBeVisible();
  }

  const sourceA = await createReportingSource(page, origin, sourceNameA);
  const sourceB = await createReportingSource(page, origin, sourceNameB, "0.084");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await sourceA.card.getByRole("button", { name: "调用示例", exact: true }).click();
  const example = page.getByRole("dialog");
  await example.getByRole("button", { name: "复制调用示例", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(sourceA.endpoint.href);
  await example.getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(example).toBeHidden();
  const reportTime = Date.now();
  expect((await report(sourceA.endpoint, sourceA.token, nodeNameA, reportTime)).status).toBe(200);
  expect((await report(sourceB.endpoint, sourceB.token, nodeNameB, reportTime - 360_000)).status).toBe(200);
  expect((await report(sourceB.endpoint, sourceA.token, "Unauthorized change", reportTime)).status).toBe(401);
  expect((await fetch(`${origin}${adminPath}`, {
    headers: { Authorization: `Bearer ${sourceA.token}` },
    redirect: "manual",
  })).status).toBe(401);

  await page.reload();
  await expect(sourceA.card.getByText(nodeNameA, { exact: true })).toBeVisible();
  await expect(sourceA.card.getByText("有效", { exact: true })).toBeVisible();
  await expect(sourceB.card.getByText(nodeNameB, { exact: true })).toBeVisible();
  await expect(sourceB.card.getByText("过期", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "新建信息订阅", exact: true }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("信息订阅名称").fill(subName);
  for (const name of [sourceNameB, sourceNameA]) {
    await editor.getByLabel("加入来源或节点").selectOption({ label: name });
    await editor.getByRole("button", { name: "加入选项", exact: true }).click();
  }
  await editor.getByRole("button", { name: `上移 ${sourceNameA}`, exact: true }).click();
  await editor.getByRole("button", { name: "创建信息订阅", exact: true }).click();
  await expect(editor).toBeHidden();

  const subscriptionCard = page.getByRole("region", { name: subName, exact: true });
  await subscriptionCard.getByRole("button", { name: "创建订阅链接", exact: true }).click();
  const subscriptionURL = new URL(await editor.getByLabel("Clash/Mihomo 订阅链接", { exact: true }).inputValue());
  expect(subscriptionURL.origin).toBe(origin);
  expect(subscriptionURL.pathname).toMatch(/\/v1\/subscriptions\/[0-9a-f-]+\/(?:provider|config)$/);
  await editor.getByRole("button", { name: "复制订阅链接", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(subscriptionURL.href);
  await editor.getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(editor).toBeHidden();

  await subscriptionCard.getByRole("button", { name: "预览订阅", exact: true }).click();
  await expect(page.getByRole("heading", { name: "订阅预览", exact: true })).toBeVisible();
  await expect(editor.getByLabel("订阅 YAML", { exact: true })).toHaveValue(/示例 A · 剩余 635\.4 GB/);
  await editor.getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(editor).toBeHidden();

  const publicResponse = await fetch(subscriptionURL, { redirect: "manual" });
  expect(publicResponse.status).toBe(200);
  const missingKey = new URL(subscriptionURL);
  missingKey.search = "";
  expect((await fetch(missingKey, { redirect: "manual" })).status).toBe(401);
  const first = load(await publicResponse.text()) as Provider;
  expect(first.proxies.map(({ name }) => name)).toEqual([nodeNameA, nodeNameB]);
  expect(new Set(first.proxies.map(({ uuid }) => uuid)).size).toBe(2);
  expect((await fetch(`${origin}/information-only/${first.proxies[0].uuid}`, {
    redirect: "manual",
  })).status).toBe(410);

  // Persist ordinary source membership and the original select group's explicit
  // references, then let the real Queue and shared refresh service reconcile them.
  const imported = await importWithExistingQueue(request, origin, subscriptionURL.href);
  const saved = await request.post("/api/subscriptions", {
    headers: browserHeaders(origin),
    data: {
      name: `E2E ${subName}`,
      urls: [subscriptionURL.href],
      nodes: [...imported.map((node: Proxy) => ({ ...node, _originName: node.name, _sourceIds: [importedSourceId] })), ordinaryNode],
      config: {
        enabledGroups: ["select", "auto", "final"],
        sources: [{ id: importedSourceId, type: "url", content: subscriptionURL.href }],
        proxyGroupAdvanced: {
          select: { memberOrder: [nodeNameA, ordinaryNode.name].map((name) => ({ kind: "node", name })) },
        },
      },
    },
  });
  expect(saved.status()).toBe(201);
  const { subscription } = await saved.json();
  const subscriptionPath = `/api/subscriptions/${subscription.id}`;

  expect((await report(sourceA.endpoint, sourceA.token, renamedNodeA, Date.now())).status).toBe(200);
  const beforeRefresh = await (await request.get(subscriptionPath)).json();
  expect(beforeRefresh.subscription.nodes.map((node: Proxy) => node.name)).toContain(nodeNameA);
  const refresh = await request.post(`${subscriptionPath}/refresh`, { headers: browserHeaders(origin) });
  expect(refresh.status()).toBe(202);
  const { jobId } = await refresh.json();
  await expect.poll(async () => {
    const query = await request.get(`${subscriptionPath}/refresh?jobId=${jobId}`);
    expect(query.status()).toBe(200);
    return (await query.json()).status;
  }, { timeout: 30_000 }).toBe("done");

  const refreshed = await (await request.get(subscriptionPath)).json();
  expect(refreshed.subscription.nodes).toHaveLength(3);
  expect(refreshed.subscription.nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: renamedNodeA, uuid: first.proxies[0].uuid }),
    expect.objectContaining({ name: nodeNameB, uuid: first.proxies[1].uuid }),
    expect.objectContaining(ordinaryNode),
  ]));
  expect(refreshed.subscription.config.proxyGroupAdvanced.select.memberOrder).toEqual([
    { kind: "node", name: renamedNodeA },
    { kind: "node", name: ordinaryNode.name },
  ]);

  await page.reload();
  await expect(sourceA.card.getByText(renamedNodeA, { exact: true })).toBeVisible();
  await expect(sourceB.card.getByText("过期", { exact: true })).toBeVisible();
  const widths = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    page: document.documentElement.scrollWidth,
  }));
  expect(widths.page).toBeLessThanOrEqual(widths.viewport);
  const screenshot = testInfo.outputPath("information-nodes.png");
  await page.screenshot({ path: screenshot, fullPage: true, animations: "disabled" });
  await testInfo.attach("information-nodes", { path: screenshot, contentType: "image/png" });
});
