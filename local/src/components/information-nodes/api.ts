import { readJsonResponse } from "@subboost/ui/product/client-response";

export type InformationNode = {
  id: string;
  name: string;
  position: number;
  createdAt: number;
  observedAt: number;
  reportedAt: number;
  statusChangedAt: number;
  stale: boolean;
};

export type SourceSettings = { name: string; note: string; enabled: boolean; ttlSeconds: number };
export type InformationSource = SourceSettings & {
  id: string;
  hasToken: boolean;
  lastReportAt: number | null;
  lastSuccessAt: number | null;
  lastReportStatus: string | null;
  nodes: InformationNode[];
};

export type InformationEntry = { sourceId: string; nodeId?: string };
export type SubscriptionSettings = { name: string; markStale: boolean; entries: InformationEntry[] };
export type InformationSubscription = SubscriptionSettings & { id: string; hasToken: boolean };
export type SubscriptionLinks = { provider: string; config: string; vless: string };
export type InformationState = {
  sources: InformationSource[];
  subscriptions: InformationSubscription[];
  reportOrigin: string;
  origin: string;
};

export function informationRequest(path = "", method = "GET", body?: unknown, signal?: AbortSignal) {
  return fetch(`/api/information/admin${path}`, {
    method,
    cache: "no-store",
    signal,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}

export async function loadInformation(signal?: AbortSignal): Promise<InformationState> {
  const body = await readJsonResponse<InformationState>(await informationRequest("", "GET", undefined, signal), "无法加载信息节点。");
  if (!Array.isArray(body.sources) || !Array.isArray(body.subscriptions)) throw new Error("无法加载信息节点。");
  return body;
}

export async function changeInformation<T>(path: string, method: string, body?: unknown) {
  return readJsonResponse<T>(await informationRequest(path, method, body), "操作失败，请重试。");
}

export function reportUrl(origin: string, sourceId: string): string {
  return new URL(`/api/information/v1/report/${encodeURIComponent(sourceId)}`, origin).href;
}

export function formatReportTime(time: number | null): string {
  return time === null ? "尚无记录" : new Date(time).toLocaleString("zh-CN");
}

export function formatReportStatus(status: string | null): string {
  switch (status) {
    case null: return "尚无上报";
    case "ok": return "上报成功";
    case "invalid_request": return "请求校验失败";
    case "stale_report": return "样本时间早于已保存数据";
    case "rate_limited": return "上报过于频繁";
    case "node_limit": return "节点数已达上限";
    case "identity_conflict": return "迁移节点身份冲突";
    case "unavailable": return "服务暂不可用";
    default: return "上报失败";
  }
}

export const reportLanguages = ["Bash / curl", "Python", "JavaScript"] as const;
export type ReportLanguage = (typeof reportLanguages)[number];

export function reportExample(url: string, language: ReportLanguage): string {
  if (language === "Python") return [
    "import json, os, time",
    "from urllib.request import HTTPRedirectHandler, Request, build_opener",
    "",
    "class NoRedirect(HTTPRedirectHandler):",
    "    def redirect_request(self, *args, **kwargs):",
    "        return None",
    "",
    `url = ${JSON.stringify(url)}`,
    'token = os.environ["SUBBOOST_REPORT_TOKEN"]',
    'sample = {"nodes": [{"id": "example", "name": "VPS · 剩余 635.4 GB", "observedAt": time.time_ns() // 1_000_000}]}',
    'request = Request(url, data=json.dumps(sample).encode("utf-8"), method="POST", headers={',
    '    "Authorization": f"Bearer {token}", "Content-Type": "application/json",',
    "})",
    "with build_opener(NoRedirect).open(request, timeout=10) as response:",
    "    print(response.read().decode())",
  ].join("\n");
  if (language === "JavaScript") return [
    `const url = ${JSON.stringify(url)};`,
    "const token = process.env.SUBBOOST_REPORT_TOKEN;",
    "const response = await fetch(url, {",
    '  method: "POST",',
    '  redirect: "error",',
    "  signal: AbortSignal.timeout(10_000),",
    '  headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },',
    '  body: JSON.stringify({ nodes: [{ id: "example", name: "VPS · 剩余 635.4 GB", observedAt: Date.now() }] }),',
    "});",
    "const result = await response.json();",
    'if (!response.ok) throw new Error(result.code);',
    "console.log(result);",
  ].join("\n");
  return [
    'export SUBBOOST_REPORT_TOKEN="替换为来源上报 Token"',
    'observed_at=$(( $(date +%s) * 1000 ))',
    `curl --fail-with-body --max-time 10 -X POST '${url}' \\`,
    '  -H "Authorization: Bearer $SUBBOOST_REPORT_TOKEN" \\',
    "  -H 'Content-Type: application/json' \\",
    '  --data "{\\"nodes\\":[{\\"id\\":\\"example\\",\\"name\\":\\"VPS · 剩余 635.4 GB\\",\\"observedAt\\":$observed_at}]}"',
  ].join("\n");
}
