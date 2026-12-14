import { readJsonBody } from "@subboost/server-core/http";
import { createSecretRedactor, UnresolvedSecretPlaceholderError } from "@subboost/server-core/mcp/secret-redaction";
import { requireEnv } from "../src/lib/env";
import { authenticateSubscriptionApiKey } from "../src/lib/subscription-api-keys";
import { formatSubscriptionDetail } from "../src/lib/subscription-service";
import { runWithAgent } from "./auth";
import { getCloudflareEnv } from "./env";
import { prisma } from "./prisma";
import { guardSubscriptionMutation } from "./request-guards";

type Dict = Record<string, unknown>;
const object = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const sub = "/api/subscriptions";
const info = "/api/information/admin";
const source = info + "/sources";
const feed = info + "/subscriptions";
const template = "/api/templates";
const id = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" };
const fields = {
  id, nodeId: id, jobId: id,
  version: { type: "string", description: "Current unquoted ETag from the read tool" },
  token: { type: "string", description: "Current subscription token, not the whole URL" },
  body: { type: "object", additionalProperties: true },
  query: { type: "object", additionalProperties: { type: "string" } },
};
function tool(name: string, method: string, path: string, description: string, ...required: (keyof typeof fields)[]) {
  const properties = Object.fromEntries(required.map(k => [k, fields[k]]));
  return { method, path, schema: { name, description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint: method === "GET", destructiveHint: method !== "GET" && !name.startsWith("create_") },
  } };
}

// Fixed destinations only. Neither client headers nor an arbitrary path enter the app.
const tools = [
  tool("list_subscriptions","GET",sub,"List subscriptions including current links, tokens and subscriptionMode (standard or yaml)."),
  tool("create_subscription","POST",sub,"Create a subscription and return its new YAML link. body: name, urls (string array) and/or nodes (parsed node objects), optional config (supports config.subscriptionMode='yaml' and config.rawYaml), autoUpdateInterval in seconds. Import URLs first for populated nodes unless rawYaml is complete.","body"),
  tool("duplicate_subscription","POST",sub+"/:id/duplicate","Duplicate an existing subscription into a new subscription with a new link. body: {} or { name }.","id","body"),
  tool("get_subscription","GET",sub+"/:id","Export full subscription JSON including nodes, config (including subscriptionMode and rawYaml), URLs, secrets and version.","id"),
  tool("update_subscription","PUT",sub+"/:id","Update fields. Preserve untouched config keys when replacing config (supports subscriptionMode='yaml' and rawYaml). Read again on conflict.","id","version","body"),
  tool("delete_subscription","DELETE",sub+"/:id","Permanently delete subscription and invalidate its link.","id"),
  tool("reset_subscription_link","POST",sub+"/:id/reset-link","Invalidate current link and return a new one.","id","token"),
  tool("get_editor","GET",sub+"/:id/edit","Read editable state (including subscriptionMode and rawYaml), rule order and version.","id"),
  tool("editor_schema","GET",sub+"/schema","Read supported operation names and argument schemas (including setSubscriptionMode and setRawYaml)."),
  tool("edit_subscription","POST",sub+"/:id/edit","body: mode (preview or apply), operations (supports setSubscriptionMode / setRawYaml and source operations), optional previewHash on apply. Use version from get_editor.","id","version","body"),
  tool("refresh_subscription","POST",sub+"/:id/refresh","Queue node refresh.","id"),
  tool("refresh_status","GET",sub+"/:id/refresh","Read refresh job.","id","jobId"),
  tool("import_source","POST","/api/source-import","Import source. body: url, optional fetchMode=tunnel, userinfoUrl and userinfoUserAgent.","body"),
  tool("import_status","GET","/api/source-import","Read parsed nodes for an import job.","jobId"),
  tool("list_templates","GET",template,"query: type=my or default, optional comma-separated ids.","query"),
  tool("get_template","GET",template+"/:id","Export template.","id"),
  tool("create_template","POST",template,"Create template with name and config.","body"),
  tool("delete_template","DELETE",template,"Delete owned template.","id"),
  tool("search_rules","GET","/api/rules/search","query: keyword, type, page, size as strings.","query"),
  tool("detect_rules","POST","/api/rules/detect","Detect rules from submitted configuration.","body"),
  tool("cn_candidates","GET","/api/rules/cn-candidates","Discover candidate rules. Use {} for default query.","query"),
  tool("refresh_rules","POST","/api/rules/refresh-background","Queue rule catalog update."),
  tool("list_information","GET",info,"List information sources, nodes and subscriptions."),
  tool("import_information","POST",source+"/:id/import","Import information nodes into a source.","id","body"),
  tool("cleanup_information","POST",source+"/:id/cleanup","Remove expired deleted nodes.","id"),
  tool("move_information_node","PATCH",source+"/:id/nodes/:nodeId","Set numeric position in body.","id","nodeId","body"),
  tool("delete_information_node","DELETE",source+"/:id/nodes/:nodeId","Remove information node.","id","nodeId"),
  tool("preview_information","GET",feed+"/:id/preview","Preview provider YAML.","id"),
  ...[["source",source,"name, note, enabled, ttlSeconds"],["feed",feed,"name, markStale, entries: [{sourceId, nodeId?}]. Issue a token afterwards for links"]].flatMap(([kind,path,shape]) => [
    tool("create_information_"+kind,"POST",path,"Create "+kind+". body: "+shape,"body"),
    tool("update_information_"+kind,"PATCH",path+"/:id","Replace "+kind+". body: "+shape,"id","body"),
    tool("delete_information_"+kind,"DELETE",path+"/:id","Delete "+kind+".","id"),
    tool("issue_"+kind+"_token","POST",path+"/:id/token","Issue or rotate "+kind+" token. Invalidates old links. Returns secret once.","id"),
    tool("revoke_"+kind+"_token","DELETE",path+"/:id/token","Disable "+kind+" token.","id"),
  ]),
];

function buildRequest(origin: string, item: typeof tools[number], args: Dict) {
  const { required } = item.schema.inputSchema;
  if (Object.keys(args).length !== required.length) return null;
  let path = item.path;
  const query = new URLSearchParams();
  const headers = new Headers({ "Content-Type": "application/json" });
  for (const k of required) {
    const v = args[k];
    if (k === "body") {
      if (!object(v)) return null;
    } else if (k === "query") {
      if (!object(v)) return null;
      for (const [key,value] of Object.entries(v)) {
        if (typeof value !== "string") return null;
        query.set(key,value);
      }
    } else if (k === "version" || k === "token") {
      if (typeof v !== "string" || !/^[a-z0-9:._+-]{1,128}$/i.test(v)) return null;
      headers.set("If-Match", JSON.stringify(v));
    } else {
      if (typeof v !== "string" || !new RegExp(id.pattern).test(v)) return null;
      if (path.includes(":"+k)) path = path.replace(":"+k,v);
      else query.set(k,v);
    }
  }
  const url = new URL(path,origin);
  url.search = query.toString();
  return new Request(url,{ method:item.method, headers, body:JSON.stringify(args.body) });
}

const REDACTED_EDIT_BLOCKED_TOOLS = new Set([
  "reset_subscription_link",
  "issue_source_token",
  "issue_feed_token",
]);

function filterToolsByPermission(permission: string) {
  if (permission === "mcp") return tools;
  if (permission === "mcp-edit") return tools.filter((t) => !REDACTED_EDIT_BLOCKED_TOOLS.has(t.schema.name));
  return tools.filter((t) => t.method === "GET");
}

function getRedactionSecretKey(): string {
  return getCloudflareEnv().ENCRYPTION_KEY?.trim() || requireEnv("ENCRYPTION_KEY");
}

export async function serveMcp(request: Request, dispatch: (req: Request) => Promise<Response>) {
  const origin = new URL(request.url).origin;
  const headers = { "Cache-Control":"no-store" };
  if (request.headers.has("origin") && request.headers.get("origin") !== origin) return new Response(null,{status:403});
  if (request.method !== "POST") return new Response(null,{status:405,headers:{Allow:"POST"}});
  if (!/^Bearer sbm_/.test(request.headers.get("authorization") ?? "")) return unauthorized();
  const identity = await authenticateSubscriptionApiKey(request);
  function unauthorized() {
    return new Response(null,{status:401,headers:{...headers,"WWW-Authenticate":'Bearer realm="SubBoost"'}});
  }
  if (!identity || !["mcp","mcp-edit","mcp-read"].includes(identity.permission)) return unauthorized();
  if (!/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? "")) return new Response(null,{status:415});
  const version = request.headers.get("mcp-protocol-version");
  if (version && !versions.includes(version)) return new Response(null,{status:400});
  const parsed = await readJsonBody(request, 1024*1024 + 4096);
  const rpc = parsed.ok && object(parsed.value) ? parsed.value : {};
  const validId = typeof rpc.id === "string" || Number.isInteger(rpc.id);
  const reply = (value: Dict, status=200) => Response.json({jsonrpc:"2.0",id:validId ? rpc.id : null,...value},{headers,status});
  const error = (code:number,message:string,status=200) => reply({error:{code,message}},status);
  if (!parsed.ok) return error(-32700,"Invalid JSON or payload too large",parsed.reason==="too_large"?413:400);
  if (rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" || (!validId && rpc.id !== undefined)) return error(-32600,"Invalid request",400);
  if (rpc.id === undefined) return new Response(null,{status:202,headers});
  const params = object(rpc.params) ? rpc.params : {};
  if (rpc.method === "initialize") return reply({result:{
    protocolVersion:versions.find(v=>v===params.protocolVersion) ?? versions[0],
    capabilities:{tools:{}},serverInfo:{name:"subboost",version:"1.0.0"},
  }});
  if (rpc.method === "ping") return reply({result:{}});
  const available = filterToolsByPermission(identity.permission);
  if (rpc.method === "tools/list") return reply({result:{tools:available.map(t=>t.schema)}});
  if (rpc.method !== "tools/call") return error(-32601,"Method not found");
  const item = available.find(t=>t.schema.name===params.name);
  if (!item) return error(-32602,"Unknown or unauthorized tool");
  const rawArgs = params.arguments ?? {};
  const redactedMode = identity.permission !== "mcp";
  const redactor = redactedMode
    ? createSecretRedactor({ secretKey: getRedactionSecretKey(), scope: identity.admin.id })
    : null;
  let effectiveArgs: unknown = rawArgs;
  if (redactor && item.method !== "GET" && object(rawArgs) && "body" in rawArgs && rawArgs.body !== undefined) {
    try {
      const rows = await prisma.subscription.findMany({ where: { ownerId: identity.admin.id } });
      const vault = redactor.collectVault(rows.map((row) => formatSubscriptionDetail(row)));
      effectiveArgs = { ...rawArgs, body: redactor.unredactValue(rawArgs.body, vault) };
    } catch (reason) {
      if (reason instanceof UnresolvedSecretPlaceholderError) {
        return error(-32602, reason.message);
      }
      return error(-32603, "SubBoost operation failed");
    }
  }
  const req = object(effectiveArgs) && buildRequest(origin,item,effectiveArgs);
  if (!req) return error(-32602,"Invalid tool arguments");
  try {
    const res = await guardSubscriptionMutation(req) ?? await runWithAgent(identity.admin,()=>dispatch(req));
    const version = res.headers.get("etag")?.replace(/^W\//,"").replaceAll('"',"");
    const rawData = res.status === 204 ? null : res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
    const data = redactor ? redactor.redactMcpToolResponse(item.schema.name, rawData) : rawData;
    const text = JSON.stringify({status:res.status,version,data});
    return reply({result:{isError:!res.ok,content:[{type:"text",text}]}});
  } catch {
    return error(-32603,"SubBoost operation failed");
  }
}
