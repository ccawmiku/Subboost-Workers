import { SubscriptionConflictError } from "./subscription-conflict";
import { randomBytes, randomUUID } from "node:crypto";
import { generateClashYaml } from "@subboost/core/generator";
import { buildGenerateOptionsFromConfig, getEffectiveTestOptions } from "@subboost/core/subscription/config-utils";
import { buildProxyProvidersFromConfig } from "@subboost/core/subscription/proxy-providers";
import {
  renderRawYamlSubscription,
  resolveRawYaml,
  resolveSubscriptionMode,
  type SubscriptionMode,
} from "@subboost/core/subscription/raw-yaml";
import type { SubscriptionResponseInfo } from "@subboost/core/subscription/subscription-response-info";
import type { ParsedNode } from "@subboost/core/types/node";
import {
  buildManualRefreshFailureResponse,
  buildManualRefreshSuccessResponseBody,
  createResetSubscriptionAutoUpdateState,
  normalizeSubscriptionConfigForPersistence,
  normalizeSubscriptionInfoForPersistence,
  normalizeSubscriptionName,
  normalizeSubscriptionUrlList,
  prepareRefreshCacheResult,
  refreshNodeSnapshot,
  serializeSubscriptionDetailData,
  serializeSubscriptionSummaryData,
  validateSubscriptionNodeList,
  type SavedSource,
  type RefreshNodeSnapshotResult,
} from "@subboost/server-core/subscription";
import { decryptJson, decryptJsonObject, encryptJson } from "./crypto";
import { getAppUrl } from "./env";
import { prisma } from "./prisma";
import { fetchSourceUserInfoHeadersDirect, importSourceUrlDirect } from "./source-import";
import { normalizeLocalAutoUpdateIntervalSeconds } from "./auto-update-policy";
import { scheduleSubscriptionYaml } from "./yaml-jobs";
import { compareAndSetSubscriptionWithState, updateSubscriptionWithReset } from "./subscription-atomic";

import { MAX_NODES_PER_SUBSCRIPTION } from "./capacity";
export { MAX_NODES_PER_SUBSCRIPTION };
export const CACHE_TTL_SECONDS = 3600;

export type SubscriptionRow = {
  id: string;
  ownerId: string;
  name: string;
  token: string;
  isPrimary: boolean;
  encryptedUrls: string;
  encryptedNodes: string;
  encryptedConfig: string;
  encryptedSubscriptionInfo: string | null;
  autoUpdateInterval: number | null;
  cacheExpiresAt: Date | null;
  lastAccessedAt: Date | null;
  lastUpdatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  autoUpdateState?: {
    externalFailureCount: number;
    failureSourceState: string | null;
    lastFailedAt: Date | null;
    lastAttemptedAt: Date | null;
    nodeQuotaFailureCount: number;
    lastNodeQuotaExceededAt: Date | null;
    lastNodeQuotaActual: number | null;
    lastNodeQuotaLimit: number | null;
    disabledAt: Date | null;
    disabledReason: string | null;
    disabledPreviousInterval: number | null;
  } | null;
};

export type SubscriptionSummary = {
  id: string;
  name: string;
  token: string;
  subscriptionUrl: string;
  nodeCount: number;
  sourceCount: number;
  yamlUrl: string;
  isPrimary: boolean;
  subscriptionMode: SubscriptionMode;
  autoUpdateInterval: number | null;
  smartNodeMatchingEnabled: boolean;
  cacheExpiresAt: string | null;
  lastAccessedAt: string | null;
  lastUpdatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  autoUpdateState: {
    externalFailureCount: number;
    lastFailedAt: string | null;
    lastAttemptedAt: string | null;
    nodeQuotaFailureCount: number;
    lastNodeQuotaExceededAt: string | null;
    lastNodeQuotaActual: number | null;
    lastNodeQuotaLimit: number | null;
    disabledAt: string | null;
    disabledReason: string | null;
    disabledPreviousInterval: number | null;
  };
};

export type SubscriptionDetail = SubscriptionSummary & {
  urls: string[];
  nodes: ParsedNode[];
  config: Record<string, unknown>;
  subscriptionInfo: Record<string, unknown>;
};

export type GeneratedSubscriptionYaml = {
  yaml: string;
  name: string;
  subscriptionInfo: SubscriptionResponseInfo;
  cacheExpirySeconds: number;
  autoUpdateIntervalSeconds: number | null;
  isAdmin: boolean;
  stale?: boolean;
  subscriptionId?: string;
  lastAccessedAt?: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateLocalSubscriptionNodes(value: unknown): ParsedNode[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value) && value.length > MAX_NODES_PER_SUBSCRIPTION) {
    throw new Error(`Node count cannot exceed ${MAX_NODES_PER_SUBSCRIPTION}.`);
  }
  return validateSubscriptionNodeList(value);
}

function buildLocalSubscriptionUrl(token: string): string {
  return `${getAppUrl()}/api/subscriptions/${token}/config.yaml`;
}

function buildLocalSubscriptionConfig(
  body: Record<string, unknown>,
  existingConfig: Record<string, unknown> = {}
): Record<string, unknown> {
  return normalizeSubscriptionConfigForPersistence(
    {
      config: body.config,
      smartNodeMatchingEnabled: body.smartNodeMatchingEnabled,
    },
    {
      existingConfig,
      idFactory: randomUUID,
      splitUrlLines: true,
      mergeExistingConfig: false,
      defaultSmartNodeMatchingEnabled: true,
    }
  );
}

function generateValidatedSubscriptionYaml(
  nodes: ParsedNode[],
  config: Record<string, unknown>
): string | null {
  const { testUrl, testInterval } = getEffectiveTestOptions(config);
  const proxyProviders = buildProxyProvidersFromConfig(config, { testUrl, testInterval });
  if (resolveSubscriptionMode(config) === "yaml") {
    return renderRawYamlSubscription({
      rawYaml: resolveRawYaml(config),
      nodes,
      proxyProviders,
    });
  }
  const options = buildGenerateOptionsFromConfig(config, { nodes, proxyProviders });
  const hasProxyProviders = Boolean(proxyProviders && Object.keys(proxyProviders).length > 0)
    || Boolean(options.proxyProviders && Object.keys(options.proxyProviders).length > 0);
  if (nodes.length > 0 && options.nodes.length === 0 && !hasProxyProviders) {
    throw new Error("过滤后没有可用节点");
  }
  // Both the browser and API must save a configuration that can actually be generated.
  const yaml = generateClashYaml(options);
  return nodes.length > 0 || hasProxyProviders ? yaml : null;
}

export function generateLocalSubscriptionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function readSubscriptionSecrets(row: SubscriptionRow) {
  return {
    urls: decryptJson<string[]>(row.encryptedUrls, []),
    nodes: decryptJson<ParsedNode[]>(row.encryptedNodes, []),
    config: decryptJsonObject(row.encryptedConfig),
    subscriptionInfo:
      normalizeSubscriptionInfoForPersistence(decryptJson<unknown>(row.encryptedSubscriptionInfo, {})) ?? {},
  };
}

export function formatSubscription(row: SubscriptionRow): SubscriptionSummary {
  const secrets = { nodes: decryptJson<ParsedNode[]>(row.encryptedNodes, []), config: decryptJsonObject(row.encryptedConfig) };
  const subscriptionUrl = buildLocalSubscriptionUrl(row.token);
  return serializeSubscriptionSummaryData(row, secrets, {
    subscriptionUrl,
    yamlUrl: subscriptionUrl,
    dateMode: "iso",
    includeCounts: true,
    includeFailureSourceState: false,
    includeLastAttemptedAt: true,
  }) as SubscriptionSummary;
}

export function formatSubscriptionDetail(row: SubscriptionRow): SubscriptionDetail {
  const secrets = readSubscriptionSecrets(row);
  const subscriptionUrl = buildLocalSubscriptionUrl(row.token);
  return serializeSubscriptionDetailData(row, secrets, {
    subscriptionUrl,
    yamlUrl: subscriptionUrl,
    dateMode: "iso",
    includeCounts: true,
    includeFailureSourceState: false,
    includeLastAttemptedAt: true,
  }) as SubscriptionDetail;
}

export async function listSubscriptions(ownerId: string): Promise<SubscriptionSummary[]> {
  const rows = await prisma.subscription.findMany({
    where: { ownerId },
    include: { autoUpdateState: true },
    orderBy: { updatedAt: "desc" },
  });
  return rows.map(formatSubscription);
}

async function scheduleValidatedYaml(
  row: SubscriptionRow,
  validatedYaml: string | null,
  subscriptionInfo: Record<string, unknown>
) {
  await scheduleSubscriptionYaml(
    row.token,
    validatedYaml
      ? {
          subscriptionId: row.id,
          sourceUpdatedAt: row.updatedAt.toISOString(),
          yaml: validatedYaml,
          name: row.name,
          subscriptionInfo,
          cacheExpirySeconds: CACHE_TTL_SECONDS,
          autoUpdateIntervalSeconds: row.autoUpdateInterval,
          isAdmin: true,
        }
      : undefined
  );
}

export async function createSubscription(ownerId: string, body: unknown): Promise<SubscriptionSummary> {
  if (!isRecord(body)) {
    throw new Error("Invalid request body.");
  }
  const name = normalizeSubscriptionName(body.name);
  if (!name) throw new Error("Subscription name is required.");

  const urls = normalizeSubscriptionUrlList(body.urls);
  const nodes = validateLocalSubscriptionNodes(body.nodes);
  const config = buildLocalSubscriptionConfig(body);
  const isYamlModeWithContent = resolveSubscriptionMode(config) === "yaml" && resolveRawYaml(config).trim().length > 0;
  if (urls.length === 0 && nodes.length === 0 && !isYamlModeWithContent) {
    throw new Error("At least one URL or node is required.");
  }

  const validatedYaml = generateValidatedSubscriptionYaml(nodes, config);
  const autoUpdateInterval = normalizeLocalAutoUpdateIntervalSeconds(body.autoUpdateInterval);
  const subscriptionInfo = normalizeSubscriptionInfoForPersistence(body.subscriptionInfo) ?? {};

  const row = await prisma.subscription.create({
    data: {
      ownerId,
      name,
      token: generateLocalSubscriptionToken(),
      encryptedUrls: encryptJson(urls),
      encryptedNodes: encryptJson(nodes),
      encryptedConfig: encryptJson(config),
      encryptedSubscriptionInfo: encryptJson(subscriptionInfo),
      autoUpdateInterval,
    },
    include: { autoUpdateState: true },
  });
  await scheduleValidatedYaml(row, validatedYaml, subscriptionInfo);
  return formatSubscription(row);
}

export async function duplicateSubscription(
  ownerId: string,
  id: string,
  body?: unknown
): Promise<SubscriptionSummary | null> {
  if (body !== undefined && body !== null && !isRecord(body)) {
    throw new Error("Invalid request body.");
  }
  const current = await prisma.subscription.findFirst({ where: { id, ownerId }, include: { autoUpdateState: true } });
  if (!current) return null;

  const secrets = readSubscriptionSecrets(current);
  const customName = isRecord(body) ? normalizeSubscriptionName(body.name) : "";
  const name = customName || normalizeSubscriptionName(`${current.name} (副本)`) || current.name;
  const validatedYaml = generateValidatedSubscriptionYaml(secrets.nodes, secrets.config);

  const row = await prisma.subscription.create({
    data: {
      ownerId,
      name,
      token: generateLocalSubscriptionToken(),
      isPrimary: false,
      encryptedUrls: encryptJson(secrets.urls),
      encryptedNodes: encryptJson(secrets.nodes),
      encryptedConfig: encryptJson(secrets.config),
      encryptedSubscriptionInfo: encryptJson(secrets.subscriptionInfo),
      autoUpdateInterval: current.autoUpdateInterval,
    },
    include: { autoUpdateState: true },
  });
  await scheduleValidatedYaml(row, validatedYaml, secrets.subscriptionInfo);
  return formatSubscription(row);
}

export async function updateSubscription(ownerId: string, id: string, body: unknown, expectedVersion?: string): Promise<SubscriptionSummary | null> {
  if (!isRecord(body)) throw new Error("Invalid request body.");
  const current = await prisma.subscription.findFirst({ where: { id, ownerId }, include: { autoUpdateState: true } });
  if (!current) return null;

  const expectedUpdatedAt = expectedVersion === undefined ? undefined : new Date(expectedVersion);
  if (expectedUpdatedAt && (!Number.isFinite(expectedUpdatedAt.getTime()) || expectedUpdatedAt.getTime() !== current.updatedAt.getTime())) {
    throw new SubscriptionConflictError();
  }
  const currentSecrets = readSubscriptionSecrets(current);
  const name = normalizeSubscriptionName(body.name) || current.name;
  const data: Record<string, unknown> = { name };
  const hasUrls = "urls" in body;
  const hasNodes = "nodes" in body;
  const hasConfig = "config" in body || "smartNodeMatchingEnabled" in body;
  const nextNodes = hasNodes ? validateLocalSubscriptionNodes(body.nodes) : currentSecrets.nodes;
  let nextConfig = currentSecrets.config;

  if (hasUrls) {
    data.encryptedUrls = encryptJson(normalizeSubscriptionUrlList(body.urls));
  }
  if (hasNodes) {
    data.encryptedNodes = encryptJson(nextNodes);
  }
  if (hasConfig) {
    nextConfig = buildLocalSubscriptionConfig(body, currentSecrets.config);
    data.encryptedConfig = encryptJson(nextConfig);
  }
  let nextSubscriptionInfo = currentSecrets.subscriptionInfo;
  if ("subscriptionInfo" in body) {
    nextSubscriptionInfo = normalizeSubscriptionInfoForPersistence(body.subscriptionInfo) ?? {};
    data.encryptedSubscriptionInfo = encryptJson(nextSubscriptionInfo);
  }

  let validatedYaml: string | null = null;
  if (hasUrls || hasNodes || hasConfig) {
    const nextUrls = hasUrls ? normalizeSubscriptionUrlList(body.urls) : currentSecrets.urls;
    const isYamlModeWithContent = resolveSubscriptionMode(nextConfig) === "yaml" && resolveRawYaml(nextConfig).trim().length > 0;
    if (nextUrls.length === 0 && nextNodes.length === 0 && !isYamlModeWithContent) {
      throw new Error("At least one URL or node is required.");
    }
    validatedYaml = generateValidatedSubscriptionYaml(nextNodes, nextConfig);
  }

  let resetAutoUpdateState = false;
  if ("autoUpdateInterval" in body) {
    const nextAutoUpdateInterval = normalizeLocalAutoUpdateIntervalSeconds(body.autoUpdateInterval);
    data.autoUpdateInterval = nextAutoUpdateInterval;
    resetAutoUpdateState = current.autoUpdateInterval === null && nextAutoUpdateInterval !== null;
  }

  data.updatedAt = new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1));
  const row = expectedUpdatedAt
    ? await updateSubscriptionWithReset(current.id, data, resetAutoUpdateState, expectedUpdatedAt)
    : await updateSubscriptionWithReset(current.id, data, resetAutoUpdateState);
  await scheduleValidatedYaml(row, validatedYaml, nextSubscriptionInfo);
  return formatSubscription(row);
}

export async function getSubscription(ownerId: string, id: string): Promise<SubscriptionDetail | null> {
  const row = await prisma.subscription.findFirst({
    where: { id, ownerId },
    include: { autoUpdateState: true },
  });
  return row ? formatSubscriptionDetail(row) : null;
}

export async function deleteSubscription(ownerId: string, id: string): Promise<boolean> {
  const row = await prisma.subscription.findFirst({ where: { id, ownerId }, select: { id: true } });
  if (!row) return false;
  await prisma.subscription.delete({ where: { id: row.id } });
  return true;
}

export async function resetSubscriptionLink(ownerId: string, id: string, expectedToken: string) {
  const token = generateLocalSubscriptionToken();
  const result = await prisma.subscription.updateMany({
    where: { id, ownerId, token: expectedToken },
    data: { token },
  });
  if (result.count !== 1) {
    const exists = await prisma.subscription.findFirst({ where: { id, ownerId }, select: { id: true } });
    return { status: exists ? "stale" as const : "not_found" as const };
  }
  return { status: "updated" as const, subscription: { id, token, subscriptionUrl: buildLocalSubscriptionUrl(token) } };
}

export function buildSubscriptionFetchCallbacks() {
  return {
    fetchUrlNodes: async (source: SavedSource) => {
      const imported = await importSourceUrlDirect({
        url: source.content,
        ...(source.fetchMode === "tunnel" ? { fetchMode: "tunnel" } : {}),
        ...(source.userinfoUrl ? { userinfoUrl: source.userinfoUrl } : {}),
        ...(source.userinfoUserAgent ? { userinfoUserAgent: source.userinfoUserAgent } : {}),
      });
      if (imported.ok) {
        return {
          ok: true,
          nodes: imported.parsedNodes,
          ...(imported.authoritativeEmpty ? { authoritativeEmpty: true as const } : {}),
          errors: imported.parseErrors,
          headers: imported.headers,
        };
      }
      return {
        ok: false,
        nodes: [],
        responseStatus: imported.responseStatus,
        error: imported.error,
        errorInfo: imported.errorInfo,
        publicReason: imported.publicReason ?? undefined,
      };
    },
    fetchUrlUserInfo: async (source: SavedSource) => {
      return fetchSourceUserInfoHeadersDirect(source);
    },
  };
}

export function buildSubscriptionCacheExpiry(from: Date): Date {
  return new Date(from.getTime() + CACHE_TTL_SECONDS * 1000);
}

async function persistRefreshSuccess(params: {
  subscriptionId: string;
  expectedUpdatedAt: Date;
  snapshot: RefreshNodeSnapshotResult;
  config: Record<string, unknown>;
  cachedAt: Date;
}): Promise<boolean> {
  return compareAndSetSubscriptionWithState({
    subscriptionId: params.subscriptionId,
    expectedUpdatedAt: params.expectedUpdatedAt,
    subscriptionData: {
        encryptedNodes: encryptJson(params.snapshot.nodes),
        encryptedConfig: encryptJson(params.config),
        encryptedSubscriptionInfo: encryptJson(params.snapshot.subscriptionInfo),
        lastUpdatedAt: params.cachedAt,
        cacheExpiresAt: buildSubscriptionCacheExpiry(params.cachedAt),
        updatedAt: params.cachedAt,
    },
    stateCreate: {},
    stateUpdate: createResetSubscriptionAutoUpdateState(),
  });
}

export async function refreshSubscription(ownerId: string, id: string) {
  const row = await prisma.subscription.findFirst({ where: { id, ownerId }, include: { autoUpdateState: true } });
  if (!row) return null;

  const secrets = readSubscriptionSecrets(row);
  const snapshot = await refreshNodeSnapshot({
    config: secrets.config,
    urls: secrets.urls,
    storedNodes: secrets.nodes,
    ...buildSubscriptionFetchCallbacks(),
  });
  const refreshResult = prepareRefreshCacheResult({
    config: secrets.config,
    snapshot,
    maxNodesPerSubscription: MAX_NODES_PER_SUBSCRIPTION,
  });

  if (!refreshResult.ok) {
    return {
      ok: false as const,
      response: buildManualRefreshFailureResponse({
        refreshResult,
        maxNodesPerSubscription: MAX_NODES_PER_SUBSCRIPTION,
      }),
    };
  }

  const cachedAt = new Date();
  const persisted = await persistRefreshSuccess({
    subscriptionId: row.id,
    expectedUpdatedAt: row.updatedAt,
    snapshot,
    config: refreshResult.refreshedConfig,
    cachedAt,
  });
  if (!persisted) {
    return {
      ok: false as const,
      response: {
        body: { error: "Subscription changed while refresh was in progress.", code: "SUBSCRIPTION_CHANGED" },
        status: 409,
      },
    };
  }
  await scheduleSubscriptionYaml(row.token);
  return {
    ok: true as const,
    body: buildManualRefreshSuccessResponseBody({
      subscriptionId: row.id,
      refreshResult,
      snapshot,
      cachedAt,
    }),
  };
}

export async function generateSubscriptionYaml(token: string, recordAccess = true): Promise<GeneratedSubscriptionYaml | null> {
  const row = await prisma.subscription.findUnique({ where: { token }, include: { autoUpdateState: true } });
  if (!row) return null;
  const secrets = readSubscriptionSecrets(row);
  const { testUrl, testInterval } = getEffectiveTestOptions(secrets.config);
  const proxyProviders = buildProxyProvidersFromConfig(secrets.config, { testUrl, testInterval });
  const isYamlMode = resolveSubscriptionMode(secrets.config) === "yaml";
  if (!isYamlMode && secrets.nodes.length === 0 && !proxyProviders) return null;
  if (isYamlMode && !resolveRawYaml(secrets.config).trim()) return null;
  const yaml = isYamlMode
    ? renderRawYamlSubscription({
        rawYaml: resolveRawYaml(secrets.config),
        nodes: secrets.nodes,
        proxyProviders,
      })
    : generateClashYaml(
        buildGenerateOptionsFromConfig(secrets.config, {
          nodes: secrets.nodes,
          proxyProviders,
        })
      );
  if (recordAccess) {
    await prisma.subscription.update({ where: { id: row.id }, data: { lastAccessedAt: new Date() } });
  }
  return {
    yaml,
    name: row.name,
    subscriptionInfo: secrets.subscriptionInfo,
    cacheExpirySeconds: CACHE_TTL_SECONDS,
    autoUpdateIntervalSeconds: row.autoUpdateInterval,
    isAdmin: true,
  };
}
