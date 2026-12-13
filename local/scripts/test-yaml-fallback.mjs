import { invokeTool } from "./mcp-client.mjs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJsoncFile } from "./read-jsonc.mjs";

const localDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = path.join(localDir, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const base = process.env.SUBBOOST_PUBLIC_URL?.replace(/\/+$/, "");
if (!base) throw new Error("Set SUBBOOST_PUBLIC_URL to the staging site URL.");
const config = readJsoncFile(path.join(localDir, "wrangler.staging.jsonc"));
const queueName = config.queues?.producers?.[0]?.queue;
if (!queueName) throw new Error("Missing staging Queue name.");
const apiKey = process.env.SUBBOOST_MCP_TOKEN?.trim() || "";
if (!apiKey) throw new Error("Set SUBBOOST_MCP_TOKEN (write permission) to run staging stale fallback checks.");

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

const { data: { subscriptions } } = await invokeTool(base, authHeaders, "list_subscriptions");
let selected;
for (const subscription of subscriptions) {
  const yaml = await fetch(`${base}/api/subscriptions/${encodeURIComponent(subscription.token)}/config.yaml`);
  if (yaml.status === 200) { selected = subscription; break; }
}
if (!selected) throw new Error("No ready staging subscription");

const getDetail = () => invokeTool(base, authHeaders, "get_subscription", { id: selected.id });
const patch = (name, version) => invokeTool(base, authHeaders, "update_subscription", {
  id: selected.id, version, body: { name },
});

let changed = false;
queue("pause-delivery");
try {
  const detail = await getDetail();
  await patch(selected.name + " [cache test]", detail.version);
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
      await patch(selected.name, latest.version);
    }
  } finally {
    queue("resume-delivery");
  }
}
