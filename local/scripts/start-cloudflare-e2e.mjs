import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Playwright supplies an isolated Access test keystore. This launcher always uses
// the repository's local bindings, a fresh local D1 store, and a loopback listener.
const local = fileURLToPath(new URL("..", import.meta.url));
const built = join(local, "dist", "server", "wrangler.json");
const wrangler = join(local, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const port = Number(process.env.SUBBOOST_E2E_PORT);
const baseURL = `http://127.0.0.1:${port}`;
const vars = {};
for (const key of [
  "CF_ACCESS_TEAM_DOMAIN",
  "CF_ACCESS_AUD",
  "CF_ACCESS_ALLOWED_EMAILS",
  "CF_ACCESS_JWKS_JSON",
  "ENCRYPTION_KEY",
]) {
  const value = process.env[`SUBBOOST_E2E_${key}`];
  if (!value) throw new Error("Run the launcher with npm run test:e2e.");
  vars[key] = value;
}
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid E2E port.");
if (!existsSync(built)) throw new Error("Build the Worker before running E2E.");

const temporary = mkdtempSync(join(tmpdir(), "subboost-e2e-"));
const configPath = join(dirname(built), `e2e-${process.pid}.json`);
const environment = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
try {
  // Build output keeps assets and generated modules beside this config.
  const config = JSON.parse(readFileSync(built, "utf8"));
  config.vars = { ...vars, APP_URL: baseURL };
  config.d1_databases = config.d1_databases.map((database) => ({
    ...database,
    remote: false,
    migrations_dir: "../../cloudflare/migrations",
  }));
  if (config.d1_databases.length !== 1 || config.d1_databases[0].database_name !== "subboost-local") {
    throw new Error("The test launcher requires a build with the checked-in local Wrangler config.");
  }
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });

  const options = { cwd: local, stdio: "inherit", env: environment };
  const migrate = spawnSync(process.execPath, [
    wrangler, "d1", "migrations", "apply", "subboost-local",
    "--config", configPath, "--local", "--persist-to", temporary,
  ], options);
  if (migrate.error) throw migrate.error;
  if (migrate.status !== 0) throw new Error("Local D1 migrations failed.");

  const processHandle = spawn(process.execPath, [
    wrangler, "dev", "--config", configPath, "--local", "--persist-to", temporary,
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0",
  ], options);
  process.once("SIGTERM", () => processHandle.kill("SIGTERM"));
  process.once("SIGINT", () => processHandle.kill("SIGINT"));
  process.exitCode = await new Promise((resolve, reject) => {
    processHandle.once("error", reject);
    processHandle.once("exit", (code, signal) => resolve(signal ? 0 : (code ?? 1)));
  });
} finally {
  rmSync(configPath, { force: true });
  rmSync(temporary, { recursive: true, force: true });
}
