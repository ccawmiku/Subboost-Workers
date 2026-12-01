import { generateKeyPairSync, randomBytes } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";
import { SignJWT, exportJWK } from "jose";

const port = Number(process.env.SUBBOOST_E2E_PORT || 8788);
const baseURL = `http://127.0.0.1:${port}`;
const teamDomain = "https://subboost-test.cloudflareaccess.com";
const audience = "subboost-local-e2e";
const email = "owner@example.test";
const keyID = "local-e2e";
// Playwright reloads this config in its worker processes. Share the ephemeral
// signed cookie with those processes so it matches the running Worker's JWKS.
const fixtureKey = "SUBBOOST_E2E_ACCESS_FIXTURE";
if (!process.env[fixtureKey]) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicJwk = { ...await exportJWK(publicKey), kid: keyID, alg: "RS256", use: "sig" };
  const userJWT = await new SignJWT({ email })
    .setProtectedHeader({ alg: "RS256", kid: keyID })
    .setSubject("local-e2e-owner")
    .setIssuer(teamDomain)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
  process.env[fixtureKey] = JSON.stringify({ publicJwk, userJWT });
}
const { publicJwk, userJWT } = JSON.parse(process.env[fixtureKey]);

const executablePath = process.env.SUBBOOST_E2E_CHROMIUM;
export default defineConfig({
  testDir: "test/e2e",
  outputDir: ".tmp/playwright/results",
  reporter: process.env.CI ? [["list"], ["html", { outputFolder: ".tmp/playwright/report", open: "never" }]] : "list",
  workers: 1,
  timeout: 90_000,
  use: {
    baseURL,
    launchOptions: executablePath ? { executablePath } : undefined,
    storageState: {
      cookies: [{
        name: "CF_Authorization",
        value: userJWT,
        domain: "127.0.0.1",
        path: "/",
        expires: -1,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      }],
      origins: [],
    },
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", testIgnore: "**/information-migration.spec.ts", use: { ...devices["Pixel 7"], defaultBrowserType: "chromium" } },
  ],
  webServer: {
    command: "node local/scripts/start-cloudflare-e2e.mjs",
    url: `${baseURL}/api/health/live`,
    timeout: 120_000,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    env: {
      SUBBOOST_E2E_PORT: String(port),
      SUBBOOST_E2E_CF_ACCESS_TEAM_DOMAIN: teamDomain,
      SUBBOOST_E2E_CF_ACCESS_AUD: audience,
      SUBBOOST_E2E_CF_ACCESS_ALLOWED_EMAILS: email,
      SUBBOOST_E2E_CF_ACCESS_JWKS_JSON: JSON.stringify({ keys: [publicJwk] }),
      SUBBOOST_E2E_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
    },
  },
});
