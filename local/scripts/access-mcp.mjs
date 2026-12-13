import { readJsoncFile } from "./read-jsonc.mjs";

// Separate application per hostname. Never change the dashboard application or its JWT audience.
// Without --apply this only emits a plan and checks anonymous responses.
const [config, flag] = process.argv.slice(2);
if (!config || (flag && flag !== "--apply")) throw Error("Expected a Wrangler config path and optional --apply");
const hosts = readJsoncFile(config).routes?.filter(r => r.custom_domain === true).map(r => r.pattern);
if (!hosts?.length || hosts.some(h => !/^[a-z0-9.-]+$/i.test(h))) throw Error("Expected explicit custom domains");
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CF_ACCESS_CONFIG_TOKEN;
async function access(path, method, body) {
  if (!token || !/^[a-f0-9]{32}$/i.test(account || "")) throw Error("Access application credentials required");
  const res = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + "/access/apps" + path, {
    method, redirect: "error", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Error("Access API status " + res.status);
  const data = await res.json();
  if (!data.success) throw Error("Access API rejected request");
  return data.result;
}
async function check(host) {
  const probe = (path, method = "GET") => fetch("https://" + host + path, { method, redirect:"manual", signal:AbortSignal.timeout(15000) });
  const [mcp, dashboard, keys, usage] = await Promise.all([
    probe("/api/subscriptions/mcp","POST"),probe("/dashboard/settings"),probe("/api/settings/api-keys"),probe("/api/usage/account"),
  ]);
  const login = res => [302,303,307].includes(res.status) && new URL(res.headers.get("location"),"https://" + host).hostname.endsWith(".cloudflareaccess.com");
  if (![dashboard, keys, usage].every(login)) throw Error("Expected Access login on admin routes");
  if (login(mcp)) return false;
  if (mcp.status !== 401 || !mcp.headers.get("www-authenticate")?.includes("SubBoost")) throw Error("Expected MCP Bearer challenge");
  return true;
}
for (const host of new Set(hosts)) {
  const domain = host + "/api/subscriptions/mcp";
  if (await check(host)) { console.log(domain, "MCP challenge verified"); continue; }
  console.log(domain, "Access bypass required");
  if (!flag) continue;
  const app = await access("", "POST", {
    type: "self_hosted", name: "SubBoost MCP " + host, domain, app_launcher_visible: false,
    policies: [{ name: "Delegate MCP authentication to Worker", decision: "bypass", include: [{ everyone: {} }] }],
  });
  if (!app?.id) throw Error("No Access application ID returned");
  let passed = false;
  try {
    for (let attempt = 0; attempt < 12 && !passed; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      passed = await check(host);
    }
    if (!passed) throw Error("Access change did not propagate");
    console.log(domain, "MCP challenge and protected routes verified");
  } finally {
    if (!passed) await access("/" + encodeURIComponent(app.id), "DELETE");
  }
}
