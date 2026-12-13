import { env } from "cloudflare:workers";

export interface CloudflareEnv extends Cloudflare.Env {
  ENCRYPTION_KEY?: string;
  CF_ANALYTICS_TOKEN?: string;
  CF_ANALYTICS_ACCOUNT_ID?: string;
  APP_URL?: string;
  PUBLIC_SUBSCRIPTION_ORIGIN?: string;
  GITHUB_TOKEN?: string;
  RELEASES_API_URL?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_ALLOWED_EMAILS?: string;
  CF_ACCESS_ALLOWED_SERVICE_TOKENS?: string;
  CF_ACCESS_JWKS_JSON?: string;
  CF_ACCESS_DEV_EMAIL?: string;
  CF_ACCESS_DEV_BYPASS?: string;
}

export function getCloudflareEnv(): CloudflareEnv {
  return env as CloudflareEnv;
}
