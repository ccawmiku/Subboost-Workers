// Minimal stateless client for deployment probes. Never log request or response bodies.
export async function invokeTool(base, headers, name, args = {}) {
  const response = await fetch(base + "/api/subscriptions/mcp", {
    method: "POST", redirect: "manual",
    headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) throw new Error("MCP HTTP status " + response.status);
  const rpc = await response.json();
  if (!rpc.result || rpc.result.isError) throw new Error("MCP operation failed: " + name);
  return JSON.parse(rpc.result.content[0].text);
}
