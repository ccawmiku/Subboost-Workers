import { withCurrentAdmin } from "@local/lib/api-auth";
import { json } from "@local/lib/http";
import { editorOperations } from "@local/lib/subscription-edit-schema";
import { PROXY_GROUP_GROUP_TYPES } from "@subboost/core/types/config";

export async function GET(request: Request) {
  return withCurrentAdmin(() => json({
    openapi: "3.1.0",
    info: { title: "SubBoost subscription API", version: "1.0.0",
      description: "Use the edit endpoint for browser-compatible operations and rule-order previews. Read before writing. PUT config replaces the complete config object; preserve all unmodified fields. GET detail returns ETag; PUT requires If-Match. 409 means concurrent modification; 428 means missing If-Match. Never retry by overwriting a newer version." },
    servers: [{ url: new URL(request.url).origin }],
    security: [{ apiKey: [] }],
    paths: {
      "/api/subscriptions": { get: { operationId: "listSubscriptions", responses: { "200": { description: "Subscriptions owned by this key's account" } } } },
      "/api/subscriptions/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        get: { operationId: "readSubscription", responses: { "200": { description: "Full frontend-compatible subscription: name, urls, nodes, config, updatedAt. Read the ETag response header before editing.", headers: { ETag: { schema: { type: "string" } } } } } },
        put: { operationId: "updateSubscription", parameters: [{ name: "If-Match", in: "header", required: true, schema: { type: "string" }, description: "Exact ETag from the detail GET response" }],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/SubscriptionUpdate" } } } },
          responses: { "200": { description: "Saved through the frontend service; YAML regeneration scheduled" }, "400": { description: "Invalid configuration; unchanged" }, "409": { description: "Version conflict; read again" }, "428": { description: "If-Match required" } } },
      },
      "/api/subscriptions/{id}/edit": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        get: { operationId: "readSubscriptionEditor", responses: { "200": {
          description: "Editable state and generated rules in their actual evaluation order",
          headers: { ETag: { schema: { type: "string" } } },
        } } },
        post: {
          operationId: "editSubscription",
          parameters: [{ name: "If-Match", in: "header", required: true, schema: { type: "string" } }],
          requestBody: { required: true, content: { "application/json": { schema: {
            type: "object", required: ["mode", "operations"], additionalProperties: false,
            properties: {
              mode: { enum: ["preview", "apply"] },
              previewHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
              operations: { type: "array", minItems: 1, maxItems: 20, items: { $ref: "#/components/schemas/EditorOperation" } },
            },
          } } } },
          responses: {
            "200": { description: "Preview or saved editor state and rule changes",
              headers: { ETag: { schema: { type: "string" } } } },
            "400": { description: "Invalid operations; unchanged" },
            "403": { description: "Write permission required" },
            "409": { description: "Version or preview conflict" },
            "413": { description: "Request exceeds 1 MiB" },
            "428": { description: "If-Match required" },
          },
        },
      },
      "/api/subscriptions/{id}/refresh": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        post: { operationId: "refreshSubscription", responses: { "200": { description: "Refreshed" }, "202": { description: "Background refresh queued; poll GET with jobId" } } },
        get: { operationId: "readRefreshStatus", parameters: [{ name: "jobId", in: "query", required: true, schema: { type: "string" } }], responses: { "200": { description: "Refresh job status" } } },
      },
    },
    components: {
      securitySchemes: { apiKey: { type: "http", scheme: "bearer", bearerFormat: "sbk_…" } },
      schemas: {
        EditorOperation: { oneOf: Object.entries(editorOperations).map(([action, args]) => ({
          type: "object", required: ["action", "args"], additionalProperties: false,
          properties: { action: { const: action }, args },
        })) },
        SubscriptionUpdate: { type: "object", properties: {
          name: { type: "string" }, urls: { type: "array", items: { type: "string" } },
          nodes: { type: "array", items: { type: "object" }, description: "Same parsed node objects as the frontend; preserve node fields and source metadata" },
          config: { type: "object", description: "Complete config from GET; preserve every field outside your intended edit", properties: {
            dialerProxyGroups: { type: "array", items: { $ref: "#/components/schemas/DialerGroup" } },
            proxyGroupAdvanced: { type: "object", additionalProperties: { $ref: "#/components/schemas/GroupAdvanced" } },
          } },
          autoUpdateInterval: { type: ["integer", "null"] }, smartNodeMatchingEnabled: { type: "boolean" }, subscriptionInfo: { type: "object" },
        } },
        GroupAdvanced: { type: "object", properties: {
          groupType: { enum: PROXY_GROUP_GROUP_TYPES }, testInterval: { type: "integer", minimum: 0, description: "Seconds; omit to inherit global, zero disables periodic probing" },
          extraMembers: { type: "array", items: { $ref: "#/components/schemas/Member" } },
          excludedMembers: { type: "array", items: { $ref: "#/components/schemas/Member" } },
          memberOrder: { type: "array", items: { $ref: "#/components/schemas/Member" } },
        } },
        Member: { oneOf: [
          { type: "object", required: ["kind", "name"], properties: { kind: { const: "node" }, name: { type: "string" } } },
          { type: "object", required: ["kind", "id"], properties: { kind: { enum: ["module", "custom", "dialer"] }, id: { type: "string" }, target: { type: "string", description: "Landing node name for a specific independent relay node; omit to expand all landings" } } },
          { type: "object", required: ["kind"], properties: { kind: { enum: ["direct", "reject"] } } },
        ] },
        DialerGroup: { type: "object", required: ["id", "name", "type", "relayNodes", "targetNodes"], properties: {
          id: { type: "string" }, name: { type: "string" }, type: { enum: PROXY_GROUP_GROUP_TYPES },
          preserveDirect: { type: "boolean", description: "Set true for independent relay routes alongside the original direct node" },
          relayNodes: { type: "array", items: { type: "string" } }, targetNodes: { type: "array", items: { type: "string" } },
          testInterval: { type: "integer", minimum: 0 }, enabled: { type: "boolean" },
        } },
      },
    },
  }), request);
}
