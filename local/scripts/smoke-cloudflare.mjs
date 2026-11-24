import { existsSync, readFileSync } from "node:fs";
import { checkCloudflareLive } from "./check-cloudflare-live.mjs";

const target = process.argv[2];
if (!["staging", "production"].includes(target)) {
  throw new Error("Usage: node scripts/smoke-cloudflare.mjs staging|production [site-url]");
}
const secretsPath = new URL(`../.${target}-secrets`, import.meta.url);
const configuredUrl = existsSync(secretsPath) ? JSON.parse(readFileSync(secretsPath, "utf8")).APP_URL : "";
const base = (process.argv[3]?.startsWith("https://") ? process.argv[3] : process.env.SUBBOOST_PUBLIC_URL || configuredUrl).replace(/\/+$/, "");
if (!base) throw new Error("Provide the site URL or set SUBBOOST_PUBLIC_URL.");

const serviceClientId = process.env.CF_ACCESS_CLIENT_ID || "";
const serviceClientSecret = process.env.CF_ACCESS_CLIENT_SECRET || "";
const apiKey = process.env.SUBBOOST_API_KEY || "";

const accessHeaders = serviceClientId && serviceClientSecret
  ? { "CF-Access-Client-Id": serviceClientId, "CF-Access-Client-Secret": serviceClientSecret }
  : {};

async function call(path, options = {}) {
  return fetch(`${base}${path}`, {
    ...options,
    redirect: "manual",
    headers: { ...accessHeaders, ...(options.headers || {}) },
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

await checkCloudflareLive(base);
if (serviceClientId && serviceClientSecret) {
  assert((await call("/api/auth/login", { method: "POST" })).status === 410, "Legacy login endpoint must return 410");
  assert((await call("/api/health/ready")).status === 200, "/api/health/ready failed");
}

if (!apiKey) {
  console.log(`${target}: public health check passed. Set SUBBOOST_API_KEY and CF_ACCESS_CLIENT_ID/SECRET to test subscription routes.`);
  process.exit(0);
}

assert(serviceClientId && serviceClientSecret, "Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to test subscription routes.");

const list = await call("/api/subscriptions", { headers: { Authorization: `Bearer ${apiKey}` } });
assert(list.status === 200, `Subscription list failed: ${list.status}`);
const subscriptions = (await list.json()).subscriptions;
for (const subscription of subscriptions) {
  for (const urlPath of [
    `/api/subscriptions/${encodeURIComponent(subscription.token)}/config.yaml`,
    `/sub/${encodeURIComponent(subscription.token)}/config.yaml`,
  ]) {
    const response = await fetch(`${base}${urlPath}`, { redirect: "manual" });
    assert(response.status === 200 || response.status === 503, `Unexpected YAML response: ${response.status}`);
  }
}
console.log(`${target}: health, API key listing, and ${subscriptions.length} public YAML endpoints passed.`);
