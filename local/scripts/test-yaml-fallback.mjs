import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const localDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = path.join(localDir, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const base = process.env.SUBBOOST_PUBLIC_URL?.replace(/\/+$/, "");
if (!base) throw new Error("Set SUBBOOST_PUBLIC_URL to the staging site URL.");
const config = JSON.parse(readFileSync(path.join(localDir, "wrangler.staging.jsonc"), "utf8"));
const queueName = config.queues?.producers?.[0]?.queue;
if (!queueName) throw new Error("Missing staging Queue name.");
const apiKey = process.env.SUBBOOST_API_KEY?.trim() || "";
if (!apiKey) throw new Error("Set SUBBOOST_API_KEY (write permission) to run staging stale fallback checks.");

const clientId = process.env.CF_ACCESS_CLIENT_ID;
const clientSecret = process.env.CF_ACCESS_CLIENT_SECRET;
if (!clientId || !clientSecret) throw new Error("Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET for staging Access.");
const authHeaders = {
  "CF-Access-Client-Id": clientId,
  "CF-Access-Client-Secret": clientSecret,
  Authorization: `Bearer ${apiKey}`,
};

function queue(action) {
  const result = spawnSync(process.execPath, [wrangler, "queues", action, queueName], { cwd: localDir, stdio: "pipe", encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Queue ${action} failed: ${(result.stderr || result.stdout).slice(-300)}`);
}

const list = await fetch(`${base}/api/subscriptions`, { headers: authHeaders, redirect: "manual" });
if (!list.ok) throw new Error(`Staging subscription list failed: ${list.status}`);
const subscriptions = (await list.json()).subscriptions;
let selected;
for (const subscription of subscriptions) {
  const yaml = await fetch(`${base}/api/subscriptions/${encodeURIComponent(subscription.token)}/config.yaml`);
  if (yaml.status === 200) { selected = subscription; break; }
}
if (!selected) throw new Error("No ready staging subscription");

const getDetail = async () => fetch(`${base}/api/subscriptions/${encodeURIComponent(selected.id)}`, { headers: authHeaders, redirect: "manual" });
const patch = async (name, etag) => fetch(`${base}/api/subscriptions/${encodeURIComponent(selected.id)}`, {
  method: "PUT",
  redirect: "manual",
  headers: { "Content-Type": "application/json", ...authHeaders, "If-Match": etag },
  body: JSON.stringify({ name }),
});

let changed = false;
queue("pause-delivery");
try {
  const detail = await getDetail();
  if (!detail.ok) throw new Error(`Detail fetch failed: ${detail.status}`);
  const etag = detail.headers.get("etag") || "";
  const updated = await patch(`${selected.name} [cache test]`, etag);
  if (!updated.ok) throw new Error(`Staging update failed: ${updated.status}`);
  changed = true;
  const yaml = await fetch(`${base}/api/subscriptions/${encodeURIComponent(selected.token)}/config.yaml`);
  if (yaml.status !== 200 || yaml.headers.get("x-subboost-stale") !== "1") {
    throw new Error(`Expected stale YAML, got ${yaml.status} with stale=${yaml.headers.get("x-subboost-stale")}`);
  }
  console.log("Staging stale YAML fallback passed while Queue delivery was paused.");
} finally {
  try {
    if (changed) {
      const latest = await getDetail();
      const restored = await patch(selected.name, latest.headers.get("etag") || "");
      if (!restored.ok) throw new Error(`Could not restore subscription name: ${restored.status}`);
    }
  } finally {
    queue("resume-delivery");
  }
}
