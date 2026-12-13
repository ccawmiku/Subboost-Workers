const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const { SignJWT, exportJWK, importPKCS8 } = require("jose");
const { generateKeyPairSync, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

// Uses a fresh in-memory Workers runtime, ephemeral RS256 JWKS, and D1 database.
process.chdir(path.resolve(__dirname, "../.."));

(async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = "test-key-1";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";
  const signingKey = await importPKCS8(privateKey.export({ type: "pkcs8", format: "pem" }).toString(), "RS256");

  const teamDomain = "https://test-team.cloudflareaccess.com";
  const audience = "test-aud-1";

  const signAccess = async (claims) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
      .setIssuer(teamDomain)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(signingKey);

  const bindings = {
    ENCRYPTION_KEY: randomBytes(40).toString("hex"),
    APP_URL: "http://127.0.0.1:8787",
    NODE_ENV: "production",
    CF_ACCESS_TEAM_DOMAIN: teamDomain,
    CF_ACCESS_AUD: audience,
    CF_ACCESS_ALLOWED_EMAILS: "owner@example.test",
    CF_ACCESS_ALLOWED_SERVICE_TOKENS: "svc-client-1",
    CF_ACCESS_JWKS_JSON: JSON.stringify({ keys: [publicJwk] }),
  };

  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: "api-check",
      modulesRoot: path.resolve("local/dist/server"),
      modules: [
        { type: "ESModule", path: path.resolve("local/dist/server/index.js") },
        ...fs
          .readdirSync("local/dist/server", { recursive: true })
          .filter((file) => /\.m?js$/.test(file) && file !== "index.js")
          .map((file) => ({ type: "ESModule", path: path.resolve("local/dist/server", file) })),
      ],
      compatibilityDate: "2026-09-26",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "api-check" },
      queueProducers: { YAML_QUEUE: "jobs" },
      queueConsumers: { jobs: { maxBatchSize: 1 } },
      bindings,
    })
  );

  try {
    const db = await mf.getD1Database("DB");
    for (const file of fs.readdirSync("local/cloudflare/migrations").filter((f) => f.endsWith(".sql")).sort()) {
      const sql = fs.readFileSync(path.join("local/cloudflare/migrations", file), "utf8").replace(/^\s*--.*$/gm, "");
      for (const statement of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
        await db.prepare(statement).run();
      }
    }

    const userJwt = await signAccess({ sub: "user-1", email: "owner@example.test" });
    const unauthorizedEmailJwt = await signAccess({ sub: "user-2", email: "stranger@example.test" });
    const serviceJwt = await signAccess({ common_name: "svc-client-1" });

    const userHeader = { "Cf-Access-Jwt-Assertion": userJwt };
    const userCookie = { Cookie: `CF_Authorization=${userJwt}` };
    const browserHeaders = { ...userHeader, ...userCookie, Origin: "http://127.0.0.1:8787", "Sec-Fetch-Site": "same-origin" };
    const serviceHeader = { "Cf-Access-Jwt-Assertion": serviceJwt };

    async function call(url, method = "GET", data, headers = {}) {
      const response = await mf.dispatchFetch("http://127.0.0.1:8787" + url, {
        method,
        headers: { "Content-Type": "application/json", ...headers },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: response.status, body, headers: response.headers };
    }

    // 1. Public live health & retired password/TOTP/setup/cron routes
    assert.equal((await call("/api/health/live")).status, 200);
    for (const [retiredPath, method] of [
      ["/api/auth/login", "POST"],
      ["/api/auth/password", "POST"],
      ["/api/auth/totp", "GET"],
      ["/api/setup/admin", "POST"],
      ["/api/cron/update-rule-index", "POST"],
      ["/api/cron/update-subscriptions", "POST"],
    ]) {
      assert.equal((await call(retiredPath, method)).status, 410);
    }

    // 2. Unauthenticated and unauthorized Access checks
    assert.equal((await call("/api/subscriptions")).status, 401);
    assert.equal((await call("/api/settings/api-keys")).status, 401);
    assert.equal((await call("/api/usage")).status, 401);
    assert.equal((await call("/api/health/ready")).status, 401);
    assert.equal((await call("/api/subscriptions", "GET", undefined, { "Cf-Access-Jwt-Assertion": unauthorizedEmailJwt })).status, 403);
    assert.equal((await call("/api/subscriptions", "GET", undefined, serviceHeader)).status, 403);
    assert.equal((await call("/api/health/ready", "GET", undefined, serviceHeader)).status, 200);
    assert.equal((await call("/api/auth/me")).body.authenticated, false);
    assert.equal((await call("/api/auth/me")).body.cloudflareAccess, true);

    // 3. Human Access auto-provisions/resolves singleton admin & supports cookie fallback + CSRF
    const me = await call("/api/auth/me", "GET", undefined, userHeader);
    assert.equal(me.status, 200);
    assert.equal(me.body.authenticated, true);
    assert.equal(me.body.cloudflareAccess, true);
    assert.equal(me.body.user.email, "owner@example.test");
    assert.equal((await call("/api/usage", "GET", undefined, userHeader)).status, 200);

    // Cookie read succeeds, cross-origin cookie write is rejected by CSRF guard, same-origin succeeds
    assert.equal((await call("/api/subscriptions", "GET", undefined, userCookie)).status, 200);
    assert.equal(
      (await call("/api/settings/api-keys", "POST", { name: "csrf-test" }, { ...userCookie, Origin: "https://evil.example" })).status,
      403
    );

    const tunnelSettings = "/api/settings/source-tunnel";
    const tunnelConfig = {
      endpoint: "https://relay.example.test/fetch",
      clientId: "test-client-id",
      clientSecret: "test-service-secret",
      relaySecret: "test-router-secret",
    };
    assert.equal((await call(tunnelSettings)).status, 401);
    assert.equal((await call(tunnelSettings, "GET", undefined, serviceHeader)).status, 403);
    assert.equal((await call(tunnelSettings, "PUT", tunnelConfig, userHeader)).status, 403);
    assert.equal((await call(tunnelSettings, "PUT", { ...tunnelConfig, endpoint: "http://127.0.0.1" }, browserHeaders)).status, 400);
    const tunnelSaved = await call(tunnelSettings, "PUT", tunnelConfig, browserHeaders);
    assert.equal(tunnelSaved.status, 200);
    assert.deepEqual(tunnelSaved.body, { endpoint: tunnelConfig.endpoint, configured: true });
    const tunnelRead = await call(tunnelSettings, "GET", undefined, userHeader);
    assert.deepEqual(tunnelRead.body, tunnelSaved.body);
    assert.match(tunnelRead.headers.get("cache-control") ?? "", /\bno-store\b/);
    const persisted = await db.prepare('SELECT "encryptedSettings" FROM "SourceTunnelSettings"').first();
    assert.ok(!persisted.encryptedSettings.includes(tunnelConfig.clientSecret));
    assert.ok(!persisted.encryptedSettings.includes(tunnelConfig.relaySecret));
    assert.deepEqual((await call(tunnelSettings, "DELETE", undefined, browserHeaders)).body, { endpoint: null, configured: false });

    // 4. Create MCP token & Subscription via Access header + same-origin cookie
    const keyInput = { name: "runtime AI", permission: "mcp", expiresInDays: 7 };
    assert.equal((await call("/api/settings/api-keys", "POST", keyInput, userHeader)).status, 403);
    const keyResult = await call("/api/settings/api-keys", "POST", keyInput, browserHeaders);
    assert.equal(keyResult.status, 201, JSON.stringify(keyResult.body));
    const auth = { Authorization: `Bearer ${keyResult.body.key}` };

    async function rpc(method, params, headers = auth) {
      return call("/api/subscriptions/mcp", "POST", { jsonrpc: "2.0", id: 1, method, params }, headers);
    }
    async function tool(name, args = {}, headers = auth) {
      const response = await rpc("tools/call", { name, arguments: args }, headers);
      if (!response.body.result) return response;
      const { status, data, version } = JSON.parse(response.body.result.content[0].text);
      return { status, body: data, headers: new Headers(version ? { etag: JSON.stringify(version) } : {}) };
    }
    assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).body.result.protocolVersion, "2025-06-18");
    assert.equal((await rpc("tools/list", {}, { ...auth, Origin: "https://evil.example" })).status,403);
    assert.equal((await rpc("tools/list", {}, userHeader)).status,401);
    assert.equal((await call("/api/subscriptions/mcp/anything")).status,404);
    assert.equal((await call("/api/subscriptions/mcp","GET")).status,405);
    assert.equal((await call("/api/subscriptions/mcp","POST",{jsonrpc:"2.0",method:"notifications/initialized"},auth)).status,202);
    assert.equal((await rpc("tools/list", {}, { "MCP-Protocol-Version": "invalid", ...auth })).status,400);
    assert.equal((await tool("create_api_key")).body.error.code,-32602);
    assert.equal((await call("/api/usage/account", "GET", undefined, auth)).status,401);
    assert.equal((await call("/api/usage/account", "GET", undefined, userHeader)).body.status,"unconfigured");
    assert.equal((await call("/api/settings/source-import", "GET", undefined, userHeader)).status,410);
    assert.ok((await rpc("tools/list")).body.result.tools.some(t => t.name === "create_subscription"));
    assert.equal((await tool("get_subscription", { id: "../settings" })).body.error.code,-32602);
    const created = await tool("create_subscription", { body: {
        name: "Runtime subscription",
        nodes: [
          { name: "Entry", type: "ss", server: "entry.example.test", port: 443, cipher: "aes-128-gcm", password: "test-only" },
          { name: "VPS", type: "ss", server: "vps.example.test", port: 443, cipher: "aes-128-gcm", password: "test-only" },
        ],
        config: {
          enabledGroups: ["final"],
          dialerProxyGroups: [{ id: "relay", name: "Relay", type: "select", preserveDirect: true, relayNodes: ["Entry"], targetNodes: ["VPS"] }],
          proxyGroupAdvanced: {
            final: {
              groupType: "fallback",
              testInterval: 30,
              excludedMembers: [{ kind: "node", name: "Entry" }],
              extraMembers: [{ kind: "dialer", id: "relay" }],
              memberOrder: [{ kind: "node", name: "VPS" }, { kind: "dialer", id: "relay" }],
            },
          },
        },
    } });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const { id } = created.body.subscription;
    assert.ok(created.body.subscription.yamlUrl);
    const subToken = created.body.subscription.token;
    const url = "/api/subscriptions/" + created.body.subscription.id;

    // 5. Public YAML routes work immediately after save WITHOUT Access JWT or Queue execution
    for (const publicPath of [`/api/subscriptions/${encodeURIComponent(subToken)}/config.yaml`, `/sub/${encodeURIComponent(subToken)}/config.yaml`]) {
      const yamlRes = await call(publicPath);
      assert.equal(yamlRes.status, 200, `Expected immediate 200 YAML cache hit at ${publicPath}, got ${yamlRes.status}: ${JSON.stringify(yamlRes.body)}`);
      assert.equal(typeof yamlRes.body, "string");
      assert.ok(yamlRes.body.includes("interval: 30"), "Expected initial interval: 30 in prebuilt YAML");
      const headRes = await call(publicPath, "HEAD");
      assert.equal(headRes.status, 200);
    }
    assert.equal((await call("/api/subscriptions/%E0%A4%A/config.yaml")).status, 400);

    // 6. Standalone MCP token CRUD, ETag conflict, cycle rejection and read-only isolation
    assert.equal((await tool("list_subscriptions")).status, 200);
    assert.equal((await call("/api/subscriptions", "GET", undefined, { ...serviceHeader, ...auth })).status, 403);
    assert.equal((await call("/api/subscriptions/schema", "GET", undefined, { Authorization: `Bearer sbk_${"A".repeat(43)}` })).status, 401);
    assert.equal((await tool("editor_schema")).body.openapi, "3.1.0");
    const read = await tool("get_subscription", { id });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const etag = read.headers.get("etag");
    assert.ok(etag);
    const modified = {
      ...read.body.subscription.config,
      proxyGroupAdvanced: {
        ...read.body.subscription.config.proxyGroupAdvanced,
        final: { ...read.body.subscription.config.proxyGroupAdvanced.final, testInterval: 60 },
      },
    };
    const saved = await tool("update_subscription", { id, body: { config: modified }, version: JSON.parse(etag) });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const updatedYamlRes = await call(`/api/subscriptions/${encodeURIComponent(subToken)}/config.yaml`);
    assert.equal(updatedYamlRes.status, 200, "Expected immediate 200 YAML cache hit after PUT update");
    assert.ok(updatedYamlRes.body.includes("interval: 60"), "Expected updated interval: 60 in prebuilt YAML");
    const browser = await call(url, "GET", undefined, userCookie);
    assert.equal(browser.body.subscription.config.proxyGroupAdvanced.final.testInterval, 60);
    assert.equal(browser.body.subscription.config.dialerProxyGroups[0].preserveDirect, true);
    assert.equal((await tool("update_subscription", { id, body: { name:"stale" }, version: JSON.parse(etag) })).status, 409);
    assert.equal((await tool("update_subscription", { id, body:{} })).body.error.code, -32602);
    assert.equal((await call(url, "DELETE", undefined, auth)).status, 401);
    assert.equal((await call("/api/subscriptions", "POST", {}, auth)).status, 401);
    assert.equal((await call("/api/settings/api-keys", "POST", { name: "escalation" }, auth)).status, 401);
    const latest = await tool("get_subscription", { id });
    const broken = { ...modified, dialerProxyGroups: [{ ...modified.dialerProxyGroups[0], relayNodes: ["🐟 漏网之鱼"] }] };
    assert.equal((await tool("update_subscription", { id, body:{ config:broken }, version:JSON.parse(latest.headers.get("etag")) })).status, 400);
    assert.equal((await call(url, "GET", undefined, userCookie)).body.subscription.config.proxyGroupAdvanced.final.testInterval, 60);

    const ro = await call("/api/settings/api-keys", "POST", { name: "readonly", permission: "mcp-read", expiresInDays: 7 }, browserHeaders);
    const roAuth = { Authorization: `Bearer ${ro.body.key}` };
    const informationPath = "/api/information/admin";
    const sourceInput = { name: "Runtime information", note: "", enabled: true, ttlSeconds: 43200 };
    assert.equal((await call(informationPath)).status, 401);
    assert.equal((await tool("list_information", {}, roAuth)).status,200);
    assert.equal((await tool("create_information_source", { body: sourceInput }, roAuth)).body.error.code,-32602);
    const infoSource = await tool("create_information_source", { body: sourceInput });
    const sourceId = infoSource.body.id;
    assert.equal((await tool("update_information_source", { id:sourceId, body:{...sourceInput,note:"Migrated"} })).status,200);
    assert.equal((await tool("issue_source_token",{id:sourceId})).status,200);
    assert.equal((await tool("revoke_source_token",{id:sourceId})).status,200);
    assert.equal((await tool("delete_information_source",{id:sourceId})).status,200);
    const roList = await tool("list_subscriptions", {}, roAuth);
    assert.equal(roList.status, 200);
    assert.ok(!JSON.stringify(roList.body).includes(subToken));
    assert.match(roList.body.subscriptions[0].token, /^__SB_SECRET_SUB_TOKEN_[a-f0-9]{12}__$/);
    const roRead = await tool("get_subscription", {id}, roAuth);
    assert.equal(roRead.status,200);
    assert.ok(!JSON.stringify(roRead.body).includes("test-only"));
    assert.ok(!JSON.stringify(roRead.body).includes(subToken));
    assert.equal(roRead.body.subscription.nodes[0].server, "entry.example.test");
    assert.match(roRead.body.subscription.nodes[0].password, /^__SB_SECRET_PASSWORD_[a-f0-9]{12}__$/);
    assert.equal((await tool("delete_subscription", {id}, roAuth)).body.error.code,-32602);
    assert.equal((await tool("duplicate_subscription", {id, body:{}}, roAuth)).body.error.code,-32602);
    const editPath = url + "/edit";
    assert.equal((await call(editPath, "GET", undefined, serviceHeader)).status, 403);
    const editor = await tool("get_editor", {id}, roAuth);
    assert.equal(editor.status, 200);
    assert.equal(editor.headers.get("etag"), latest.headers.get("etag"));
    assert.equal(editor.body.editor.rules.at(-1).text.split(",")[0], "MATCH");
    const edit = body => tool("edit_subscription", {id, body, version:JSON.parse(editor.headers.get("etag"))});
    const editBody = {
      mode: "preview",
      operations: [
        { action: "addCustomRules", args: [[
          { id: "runtime-exact", type: "DOMAIN", value: "app.example.test", target: "DIRECT" },
          { id: "runtime-suffix", type: "DOMAIN-SUFFIX", value: "example.test", target: "REJECT" },
        ]] },
        { action: "moveRules", args: [["custom-rule:runtime-suffix"], { before: "custom-rule:runtime-exact" }] },
        { action: "setMixedPort", args: [7899] },
      ],
    };
    assert.equal((await tool("edit_subscription", {id,body:editBody})).body.error.code, -32602);
    assert.equal((await tool("edit_subscription", {id,body:editBody,version:"1"},roAuth)).body.error.code, -32602);
    const preview = await edit(editBody);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.headers.get("etag"), editor.headers.get("etag"));
    assert.deepEqual(preview.body.ruleShadowWarnings, [{ rule: "custom-rule:runtime-exact", earlierRule: "custom-rule:runtime-suffix" }]);
    assert.equal((await call(editPath, "GET", undefined, userCookie)).body.editor.customRules.length, 0);
    assert.equal((await edit({ ...editBody, mode: "apply", previewHash: "f".repeat(64) })).status, 409);
    const applied = await edit({ ...editBody, mode: "apply", previewHash: preview.body.previewHash });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.notEqual(applied.headers.get("etag"), editor.headers.get("etag"));
    assert.deepEqual(applied.body.editor.rules, preview.body.editor.rules);
    assert.equal((await edit({ ...editBody, mode: "apply" })).status, 409);
    const updated = await call(url, "GET", undefined, userCookie);
    assert.equal(updated.body.subscription.config.mixedPort, 7899);
    assert.equal(updated.body.subscription.config.proxyGroupAdvanced.final.testInterval, 60);
    const orderedYaml = await call(`/sub/${encodeURIComponent(subToken)}/config.yaml`);
    assert.ok(orderedYaml.body.includes("mixed-port: 7899"));
    assert.ok(orderedYaml.body.indexOf("DOMAIN-SUFFIX,example.test,REJECT") < orderedYaml.body.indexOf("DOMAIN,app.example.test,DIRECT"));

    // 6b. Redacted read/write MCP tier (mcp-edit): hides secrets, allows editing, duplicating, and cross-sub copying
    const rw = await call("/api/settings/api-keys", "POST", { name: "redacted-rw", permission: "mcp-edit", expiresInDays: 7 }, browserHeaders);
    assert.equal(rw.status, 201);
    const rwAuth = { Authorization: `Bearer ${rw.body.key}` };
    const rwTools = (await rpc("tools/list", {}, rwAuth)).body.result.tools.map((t) => t.name);
    assert.ok(rwTools.includes("create_subscription") && rwTools.includes("duplicate_subscription"));
    assert.ok(!rwTools.includes("reset_subscription_link") && !rwTools.includes("issue_source_token") && !rwTools.includes("issue_feed_token"));
    assert.equal((await tool("reset_subscription_link", { id, token: subToken }, rwAuth)).body.error.code, -32602);

    const rwRead = await tool("get_subscription", { id }, rwAuth);
    assert.equal(rwRead.status, 200);
    assert.ok(!JSON.stringify(rwRead.body).includes("test-only"));
    assert.ok(!JSON.stringify(rwRead.body).includes(subToken));
    assert.equal(rwRead.body.subscription.token, roRead.body.subscription.token);

    const forged = await tool("update_subscription", {
      id,
      version: JSON.parse(rwRead.headers.get("etag")),
      body: { nodes: [{ ...rwRead.body.subscription.nodes[0], password: "__SB_SECRET_PASSWORD_000000000000__" }] },
    }, rwAuth);
    assert.equal(forged.body.error.code, -32602);

    const rwRenamedNodes = rwRead.body.subscription.nodes.map((node, idx) => idx === 0 ? { ...node, name: "Entry-Renamed" } : node);
    const rwUpdated = await tool("update_subscription", {
      id,
      version: JSON.parse(rwRead.headers.get("etag")),
      body: { nodes: rwRenamedNodes },
    }, rwAuth);
    assert.equal(rwUpdated.status, 200, JSON.stringify(rwUpdated.body));
    assert.ok(!JSON.stringify(rwUpdated.body).includes(subToken));
    const afterRwBrowser = await call(url, "GET", undefined, userCookie);
    assert.equal(afterRwBrowser.body.subscription.nodes[0].name, "Entry-Renamed");
    assert.equal(afterRwBrowser.body.subscription.nodes[0].password, "test-only");

    const duplicated = await tool("duplicate_subscription", { id, body: { name: "Duplicated-Sub" } }, rwAuth);
    assert.equal(duplicated.status, 201, JSON.stringify(duplicated.body));
    const dupId = duplicated.body.subscription.id;
    assert.match(duplicated.body.subscription.token, /^__SB_SECRET_SUB_TOKEN_[a-f0-9]{12}__$/);
    const dupBrowser = await call("/api/subscriptions/" + dupId, "GET", undefined, userCookie);
    assert.equal(dupBrowser.status, 200);
    assert.notEqual(dupBrowser.body.subscription.token, subToken);
    assert.equal(dupBrowser.body.subscription.nodes[0].password, "test-only");
    const dupYaml = await call(`/api/subscriptions/${encodeURIComponent(dupBrowser.body.subscription.token)}/config.yaml`);
    assert.equal(dupYaml.status, 200);
    assert.ok(dupYaml.body.includes("test-only") && !dupYaml.body.includes("__SB_SECRET_"));

    const crossCopied = await tool("create_subscription", {
      body: { name: "Cross-Copy", nodes: [{ ...rwRead.body.subscription.nodes[0], name: "Copied-Entry" }] },
    }, rwAuth);
    assert.equal(crossCopied.status, 201, JSON.stringify(crossCopied.body));
    const crossId = crossCopied.body.subscription.id;
    const crossBrowser = await call("/api/subscriptions/" + crossId, "GET", undefined, userCookie);
    assert.equal(crossBrowser.body.subscription.nodes[0].password, "test-only");
    const crossYaml = await call(`/api/subscriptions/${encodeURIComponent(crossBrowser.body.subscription.token)}/config.yaml`);
    assert.equal(crossYaml.status, 200);
    assert.ok(crossYaml.body.includes("test-only") && !crossYaml.body.includes("__SB_SECRET_"));
    assert.equal((await tool("delete_subscription", { id: dupId }, rwAuth)).status, 200);
    assert.equal((await tool("delete_subscription", { id: crossId }, rwAuth)).status, 200);

    const fullDup = await tool("duplicate_subscription", { id, body: {} });
    assert.equal(fullDup.status, 201);
    assert.match(fullDup.body.subscription.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await tool("delete_subscription", { id: fullDup.body.subscription.id })).status, 200);

    const reset = await tool("reset_subscription_link", { id, token:subToken });
    assert.equal(reset.status,200);
    assert.ok(reset.body.subscription.token !== subToken);
    assert.equal((await tool("delete_subscription",{id})).status,200);
    assert.equal((await tool("get_subscription",{id})).status,404);
    // Full-stack boundary check with real D1 SQL and the compiled Worker.
    if (process.env.SUBBOOST_VERIFY_CAPACITY === "1") {
      const nodes = Array.from({ length: 501 }, (_, i) => ({
        name: "测试节点-" + i, type: "ss", server: "node" + i + ".example.com",
        port: 443, cipher: "aes-128-gcm", password: "synthetic-example-password", udp: true,
      }));
      const save = name => tool("create_subscription", {body:{name,nodes}});
      assert.equal((await save("oversize")).status, 400);
      nodes.pop();
      for (let i = 0; i < 50; i++) {
        const result = await save("capacity-" + i);
        assert.equal(result.status, 201);
        assert.equal((await call(new URL(result.body.subscription.yamlUrl).pathname)).status, 200);
      }
      assert.equal((await save("over-count")).status,400);
      const list = await tool("list_subscriptions");
      assert.equal(list.body.subscriptions.length,50);
      assert.ok(list.body.subscriptions.every(s => s.nodeCount === 500));
      console.log("PASS: 50 x 500, immediate YAML delivery, 51st and 501st refused");
    }
    const revoked = await call("/api/settings/api-keys/" + keyResult.body.metadata.id, "DELETE", undefined, browserHeaders);
    assert.equal(revoked.status, 200);
    assert.equal((await tool("get_subscription", { id })).status, 401);
    const listed = await call("/api/settings/api-keys", "GET", undefined, userHeader);
    assert.equal(JSON.stringify(listed.body).includes(ro.body.key), false);
    const storage = await db.prepare("SELECT keyHash,prefix FROM SubscriptionApiKey").all();
    assert.equal(JSON.stringify(storage.results).includes(ro.body.key), false);

    // 7. Logout clears cookies and returns Cloudflare Access logoutUrl
    const logoutRes = await call("/api/auth/logout", "POST", undefined, browserHeaders);
    assert.equal(logoutRes.status, 200);
    assert.equal(logoutRes.body.logoutUrl, "/cdn-cgi/access/logout");

    console.log("PASS: Cloudflare Access JWT, CSRF, standalone MCP token, public YAML compatibility, and D1 migrations");
  } finally {
    await mf.dispose();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
