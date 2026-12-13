import { describe, expect, it } from "vitest";
import { encodeBase64, safeDecodeBase64 } from "@subboost/core/parser/base64";
import { parseSSR } from "@subboost/core/parser/protocols/ssr";
import {
  createEmptyVault,
  createSecretRedactor,
  SECRET_PLACEHOLDER_PATTERN,
  UnresolvedSecretPlaceholderError,
} from "@subboost/server-core/mcp/secret-redaction";

const PLACEHOLDER_RE = /^__SB_SECRET_[A-Z0-9_]+_[a-f0-9]{12}__$/;

function hasPlaceholder(text: string): boolean {
  SECRET_PLACEHOLDER_PATTERN.lastIndex = 0;
  return SECRET_PLACEHOLDER_PATTERN.test(text);
}

describe("MCP secret redaction and transparent unredaction", () => {
  const redactor = createSecretRedactor({ secretKey: "unit-test-master-key-0123456789abcdef", scope: "owner-1" });
  const otherOwnerRedactor = createSecretRedactor({ secretKey: "unit-test-master-key-0123456789abcdef", scope: "owner-2" });

  it("redacts sensitive fields across all 25 supported node protocols while preserving routing metadata and unredacting cleanly", () => {
    const allProtocolNodes: Array<{ node: Record<string, unknown>; secrets: string[]; kept: string[] }> = [
      { node: { name: "SS-1", type: "ss", server: "ss.example.com", port: 8388, cipher: "aes-256-gcm", password: "ss-secret-pass", "plugin-opts": { mode: "tls", host: "cdn.example.com", password: "plugin-secret" } }, secrets: ["ss-secret-pass", "plugin-secret"], kept: ["ss.example.com", "aes-256-gcm", "cdn.example.com"] },
      { node: { name: "SSR-1", type: "ssr", server: "ssr.example.com", port: 8389, cipher: "chacha20", password: "ssr-secret-pass", protocol: "auth_aes128_md5", "protocol-param": "1001:proto-secret", obfs: "tls1.2_ticket_auth", "obfs-param": "obfs.example.com" }, secrets: ["ssr-secret-pass", "1001:proto-secret"], kept: ["ssr.example.com", "obfs.example.com"] },
      { node: { name: "VMess-1", type: "vmess", server: "vmess.example.com", port: 443, uuid: "11111111-1111-4111-8111-111111111111", alterId: 0, cipher: "auto", network: "ws", tls: true, servername: "vmess-sni.example.com", "ws-opts": { path: "/ws", headers: { Host: "vmess-sni.example.com", Authorization: "Bearer ws-secret-header" } } }, secrets: ["11111111-1111-4111-8111-111111111111", "Bearer ws-secret-header"], kept: ["vmess.example.com", "vmess-sni.example.com", "/ws"] },
      { node: { name: "VLESS-1", type: "vless", server: "vless.example.com", port: 443, uuid: "22222222-2222-4222-8222-222222222222", tls: true, servername: "cdn.example.com", flow: "xtls-rprx-vision", network: "xhttp", "reality-opts": { "public-key": "pbk-secret-value", "short-id": "abcd1234" }, "xhttp-opts": { path: "/xhttp", "x-padding-key": "pad-secret", "download-settings": { server: "dl.example.com", port: 443, "reality-opts": { "public-key": "dl-pbk-secret", "short-id": "ff001122" }, headers: { "X-API-Key": "dl-api-secret", "User-Agent": "CustomUA" } } } }, secrets: ["22222222-2222-4222-8222-222222222222", "pbk-secret-value", "abcd1234", "pad-secret", "dl-pbk-secret", "dl-api-secret"], kept: ["vless.example.com", "cdn.example.com", "dl.example.com", "CustomUA"] },
      { node: { name: "Trojan-1", type: "trojan", server: "trojan.example.com", port: 443, password: "trojan-password", sni: "sni.trojan.example.com", "http-opts": { path: ["/api"], headers: { Cookie: ["ignored"], Authorization: "Bearer http-auth" } } }, secrets: ["trojan-password", "Bearer http-auth"], kept: ["trojan.example.com", "sni.trojan.example.com"] },
      { node: { name: "AnyTLS-1", type: "anytls", server: "anytls.example.com", port: 443, password: "anytls-password", sni: "any.example.com" }, secrets: ["anytls-password"], kept: ["anytls.example.com", "any.example.com"] },
      { node: { name: "Hy1-1", type: "hysteria", server: "hy1.example.com", port: 443, protocol: "udp", "auth-str": "hy1-auth-secret", sni: "hy1.sni.example.com" }, secrets: ["hy1-auth-secret"], kept: ["hy1.example.com", "hy1.sni.example.com"] },
      { node: { name: "Hy2-1", type: "hysteria2", server: "hy2.example.com", port: 443, password: "hy2-password", "obfs-password": "hy2-obfs-password", obfs: "salamander", sni: "hy2.sni.example.com" }, secrets: ["hy2-password", "hy2-obfs-password"], kept: ["hy2.example.com", "salamander", "hy2.sni.example.com"] },
      { node: { name: "TUIC-1", type: "tuic", server: "tuic.example.com", port: 443, uuid: "33333333-3333-4333-8333-333333333333", password: "tuic-password", token: "tuic-token-secret", sni: "tuic.sni.example.com" }, secrets: ["33333333-3333-4333-8333-333333333333", "tuic-password", "tuic-token-secret"], kept: ["tuic.example.com"] },
      { node: { name: "WG-1", type: "wireguard", server: "wg.example.com", port: 51820, "private-key": "wg-priv-key", "public-key": "wg-pub-key", "pre-shared-key": "wg-psk", peers: [{ server: "peer.example.com", port: 51820, "public-key": "peer-pub-key", "pre-shared-key": "peer-psk" }] }, secrets: ["wg-priv-key", "wg-pub-key", "wg-psk", "peer-pub-key", "peer-psk"], kept: ["wg.example.com", "peer.example.com"] },
      { node: { name: "Snell-1", type: "snell", server: "snell.example.com", port: 443, psk: "snell-psk-secret", "shadow-tls-password": "stls-password", "obfs-opts": { mode: "tls", host: "bing.com", password: "obfs-nested-secret" } }, secrets: ["snell-psk-secret", "stls-password", "obfs-nested-secret"], kept: ["snell.example.com", "bing.com"] },
      { node: { name: "Socks5-1", type: "socks5", server: "s5.example.com", port: 1080, username: "s5-user", password: "s5-password" }, secrets: ["s5-user", "s5-password"], kept: ["s5.example.com"] },
      { node: { name: "Socks4-1", type: "socks4", server: "s4.example.com", port: 1080, username: "s4-user", password: "s4-password" }, secrets: ["s4-user", "s4-password"], kept: ["s4.example.com"] },
      { node: { name: "HTTP-1", type: "http", server: "http.example.com", port: 8080, username: "http-user", password: "http-password", headers: { "Proxy-Authorization": "Basic secret-b64", Host: "http.example.com" } }, secrets: ["http-user", "http-password", "Basic secret-b64"], kept: ["http.example.com"] },
      { node: { name: "HTTPS-1", type: "https", server: "https.example.com", port: 443, username: "https-user", password: "https-password" }, secrets: ["https-user", "https-password"], kept: ["https.example.com"] },
      { node: { name: "SSH-1", type: "ssh", server: "ssh.example.com", port: 22, username: "ssh-user", password: "ssh-password", "private-key": "ssh-priv-key", "private-key-passphrase": "ssh-passphrase" }, secrets: ["ssh-user", "ssh-password", "ssh-priv-key", "ssh-passphrase"], kept: ["ssh.example.com"] },
      { node: { name: "Direct-1", type: "direct", udp: true }, secrets: [], kept: ["Direct-1", "direct"] },
      { node: { name: "Reject-1", type: "reject" }, secrets: [], kept: ["Reject-1", "reject"] },
      { node: { name: "DNS-1", type: "dns", udp: true }, secrets: [], kept: ["DNS-1", "dns"] },
      { node: { name: "Mieru-1", type: "mieru", server: "mieru.example.com", port: 8000, username: "mieru-user", password: "mieru-password" }, secrets: ["mieru-user", "mieru-password"], kept: ["mieru.example.com"] },
      { node: { name: "Masque-1", type: "masque", server: "masque.example.com", port: 443, username: "masque-user", password: "masque-password", "private-key": "masque-priv" }, secrets: ["masque-user", "masque-password", "masque-priv"], kept: ["masque.example.com"] },
      { node: { name: "Sudoku-1", type: "sudoku", server: "sudoku.example.com", port: 443, key: "sudoku-key-secret" }, secrets: ["sudoku-key-secret"], kept: ["sudoku.example.com"] },
      { node: { name: "Trust-1", type: "trusttunnel", server: "tt.example.com", port: 443, username: "tt-user", password: "tt-password" }, secrets: ["tt-user", "tt-password"], kept: ["tt.example.com"] },
      { node: { name: "Relay-1", type: "relay", server: "relay.example.com", port: 443, proxies: ["SS-1", "VLESS-1"] }, secrets: [], kept: ["relay.example.com", "SS-1", "VLESS-1"] },
      { node: { name: "Tailscale-1", type: "tailscale", hostname: "ts-exit", "auth-key": "tskey-auth-secret", "control-url": "https://user1:ctrl-pass@headscale.example.com:8443/ts?token=ctrl-tok#frag", "state-dir": "/var/lib/tailscale" }, secrets: ["tskey-auth-secret", "user1", "ctrl-pass", "ctrl-tok"], kept: ["headscale.example.com", "ts-exit", "/var/lib/tailscale"] },
      { node: { name: "Custom-1", type: "futureproto", server: "future.example.com", port: 9443, "custom-access-key": "future-secret-val", nested: { "api-key": "nested-future-secret" }, nonSecretCount: 42 }, secrets: ["future-secret-val", "nested-future-secret"], kept: ["future.example.com"] },
    ];

    const sub = {
      id: "sub-1",
      name: "AllProtocols",
      token: "real-sub-token-0123456789abcdef0123456789abcd",
      subscriptionUrl: "https://subboost.onya.cc/api/subscriptions/real-sub-token-0123456789abcdef0123456789abcd/config.yaml",
      yamlUrl: "https://subboost.onya.cc/api/subscriptions/real-sub-token-0123456789abcdef0123456789abcd/config.yaml",
      urls: ["https://provider.example.com/s/secret-path-token?OwO=secret-query-token&mode=clash"],
      nodes: allProtocolNodes.map((entry) => entry.node),
      config: {
        deletedNodes: [allProtocolNodes[0].node],
        "proxy-providers": {
          airport: { type: "http", url: "https://provider.example.com/feed/token123?key=provider-key", header: { Authorization: "Bearer prov-hdr", "User-Agent": "clash" } },
        },
        listeners: [{ name: "mixed-1", type: "mixed", port: 7890, users: [{ username: "u", password: "listener-password" }] }],
      },
    };

    const vault = redactor.collectVault([sub]);
    const redacted = redactor.redactSubscriptionDetail(sub);
    const serialized = JSON.stringify(redacted);

    for (const entry of allProtocolNodes) {
      for (const secret of entry.secrets) {
        expect(serialized).not.toContain(secret);
      }
      for (const kept of entry.kept) {
        expect(serialized).toContain(kept);
      }
    }
    expect(serialized).not.toContain(sub.token);
    expect(serialized).not.toContain("secret-path-token");
    expect(serialized).not.toContain("secret-query-token");
    expect(serialized).not.toContain("provider-key");
    expect(serialized).not.toContain("Bearer prov-hdr");
    expect(serialized).not.toContain("listener-password");
    expect(redacted.token).toMatch(PLACEHOLDER_RE);
    expect(String(redacted.subscriptionUrl)).toMatch(/\/api\/subscriptions\/__SB_SECRET_URL_PATH_[a-f0-9]{12}__\/config\.yaml$/);
    expect(String(redacted.urls && (redacted.urls as string[])[0])).toContain("https://provider.example.com/");
    expect(String(redacted.urls && (redacted.urls as string[])[0])).toContain("?OwO=");

    // Same secret across scopes produces isolated placeholders
    const otherRedacted = otherOwnerRedactor.redactSubscriptionDetail(sub);
    expect(otherRedacted.token).not.toBe(redacted.token);

    // Agent renames a node, edits non-secret SNI, and copies a node -> unredaction restores real secrets
    const editedNodes = (redacted.nodes as Array<Record<string, unknown>>).map((n) => ({ ...n }));
    editedNodes[3] = { ...editedNodes[3], name: "VLESS-Renamed", servername: "new-sni.example.com" };
    const copiedNode = { ...editedNodes[0], name: "SS-Copied" };
    const restoredNodes = redactor.unredactValue([...editedNodes, copiedNode], vault);
    expect(restoredNodes[3].uuid).toBe("22222222-2222-4222-8222-222222222222");
    expect((restoredNodes[3]["reality-opts"] as Record<string, unknown>)["public-key"]).toBe("pbk-secret-value");
    expect(restoredNodes[3].name).toBe("VLESS-Renamed");
    expect(restoredNodes[3].servername).toBe("new-sni.example.com");
    expect(restoredNodes.at(-1)?.password).toBe("ss-secret-pass");
    expect(hasPlaceholder(JSON.stringify(restoredNodes))).toBe(false);
  });

  it("redacts and restores proxy URI formats, platform lines, Base64 blobs and YAML sources", () => {
    const vmessJsonB64 = encodeBase64(JSON.stringify({ v: "2", ps: "VM-JSON", add: "vm.example.com", port: 443, id: "44444444-4444-4444-8444-444444444444", headers: { Authorization: "Bearer vm-hdr" } }));
    const vmessShadowB64 = encodeBase64("chacha20-poly1305:55555555-5555-4555-8555-555555555555@vm2.example.com:443");
    const ssrInner = `ssr.example.com:8388:origin:aes-256-cfb:plain:${encodeBase64("ssr-uri-pass")}/?obfsparam=${encodeBase64("obfs.host")}&protoparam=${encodeBase64("123:ssr-proto")}&remarks=${encodeBase64("SSR-Node")}`;
    const ssrLink = `ssr://${encodeBase64(ssrInner)}`;
    const ssLegacy = `ss://${encodeBase64("aes-128-gcm:ss-legacy-pass@ss1.example.com:8388")}#SS-Legacy`;
    const ssSip002 = `ss://${encodeBase64("aes-256-gcm:ss-sip-pass")}@ss2.example.com:8388?plugin=obfs-local;obfs=tls;secret=plug-sec#SS-SIP`;
    const ssV2rayPlugin = `ss://aes-256-gcm:ss-v2-pass@ss3.example.com:443?v2ray-plugin=${encodeBase64(JSON.stringify({ mode: "websocket", password: "v2-plug-pass" }))}#SS-V2`;
    const netchLink = `netch://${encodeBase64(JSON.stringify({ Type: "Socks5", Hostname: "netch.example.com", Port: 1080, Password: "netch-password" }))}`;
    const vlessExtra = encodeURIComponent(JSON.stringify({ xPaddingKey: "xpad-secret", downloadSettings: { realityOpts: { publicKey: "dl-pbk" } } }));

    const lines = [
      `vless://66666666-6666-4666-8666-666666666666@vless.example.com:443?security=reality&pbk=vless-pbk&sid=ab12&extra=${vlessExtra}#VLESS-Node`,
      `trojan://trojan-uri-pass@tr.example.com:443?sni=tr.example.com#Trojan-Node`,
      `anytls://anytls-uri-pass@any.example.com:443#AnyTLS-Node`,
      `hy2://hy2-uri-pass@hy2.example.com:443?obfs=salamander&obfs-password=hy2-obfs-uri#Hy2-Node`,
      `hysteria://hy1.example.com:443?auth=hy1-uri-auth&obfsParam=hy1-obfs#Hy1-Node`,
      `tuic://77777777-7777-4777-8777-777777777777:tuic-uri-pass@tuic.example.com:443#TUIC-Node`,
      `tuic://tuic-tok-only@tuic2.example.com:443#TUIC-Tok`,
      `wg://wg-uri-priv@wg.example.com:51820?publickey=wg-uri-pub&presharedkey=wg-uri-psk#WG-Node`,
      `snell://snell-uri-pass@snell.example.com:443?shadow-tls-password=stls-uri#Snell-Node`,
      `socks5://s5u:s5p@s5.example.com:1080#S5-Node`,
      `http://hu:hp@http.example.com:8080#HTTP-Node`,
      `ssh://sshu:sshp@ssh.example.com:22#SSH-Node`,
      `tg://proxy?server=tg.example.com&port=443&secret=tg-mtproto-secret`,
      `vmess://${vmessJsonB64}`,
      `vmess://${vmessShadowB64}?remarks=VM2`,
      ssrLink,
      ssLegacy,
      ssSip002,
      ssV2rayPlugin,
      netchLink,
      `SurgeNode = snell, surge.example.com, 443, psk="surge-psk", password=surge-pass, version=4`,
    ].join("\n");

    const yamlContent = [
      "proxies:",
      "  - name: TS-Node",
      "    type: tailscale",
      "    auth-key: tskey-yaml-secret",
      "proxy-providers:",
      "  subA:",
      "    type: http",
      "    url: https://provider.example.com/sub/secret-seg?OwO=yaml-url-secret",
      "    header:",
      "      Authorization: Bearer yaml-provider-auth",
      "listeners:",
      "  - name: l1",
      "    type: mixed",
      "    port: 7890",
      "    users:",
      "      - username: admin",
      "        password: yaml-listener-pass",
    ].join("\n");

    const b64Block = encodeBase64(`vless://88888888-8888-4888-8888-888888888888@b64.example.com:443#B64\ntrojan://b64-tr-pass@b64tr.example.com:443#B64TR`);

    const sub = {
      id: "sub-links",
      name: "Links",
      token: "sub-token-0123456789abcdef0123456789abcdef",
      urls: ["https://7777699.xyz/sub?OwO=owo-secret-val"],
      nodes: [],
      config: {
        sources: [
          { id: "src-nodes", type: "nodes", content: lines, lastParsedContent: lines },
          { id: "src-b64", type: "nodes", content: b64Block, lastParsedContent: b64Block },
          { id: "src-yaml", type: "yaml", content: yamlContent, lastParsedContent: yamlContent },
          { id: "src-url", type: "url", content: "https://7777699.xyz/sub?OwO=owo-secret-val", userinfoUrl: "https://user:upass@info.example.com/usage?key=info-key" },
        ],
      },
    };

    const vault = redactor.collectVault([sub]);
    const redacted = redactor.redactSubscriptionDetail(sub);
    const serialized = JSON.stringify(redacted);

    for (const secret of [
      "66666666-6666-4666-8666-666666666666",
      "vless-pbk",
      "xpad-secret",
      "dl-pbk",
      "trojan-uri-pass",
      "anytls-uri-pass",
      "hy2-uri-pass",
      "hy2-obfs-uri",
      "hy1-uri-auth",
      "hy1-obfs",
      "tuic-uri-pass",
      "tuic-tok-only",
      "wg-uri-priv",
      "wg-uri-pub",
      "wg-uri-psk",
      "snell-uri-pass",
      "stls-uri",
      "s5u",
      "s5p",
      "hu",
      "hp",
      "sshu",
      "sshp",
      "tg-mtproto-secret",
      "44444444-4444-4444-8444-444444444444",
      "Bearer vm-hdr",
      "55555555-5555-4555-8555-555555555555",
      "ssr-uri-pass",
      "123:ssr-proto",
      "ss-legacy-pass",
      "ss-sip-pass",
      "plug-sec",
      "ss-v2-pass",
      "v2-plug-pass",
      "netch-password",
      "surge-psk",
      "surge-pass",
      "tskey-yaml-secret",
      "yaml-url-secret",
      "yaml-provider-auth",
      "yaml-listener-pass",
      "88888888-8888-4888-8888-888888888888",
      "b64-tr-pass",
      "owo-secret-val",
      "upass",
      "info-key",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Check internal decoded base64 links in redacted source are also secret-free
    const redactedSources = (redacted.config as { sources: Array<{ content: string }> }).sources;
    const redactedLines = redactedSources[0].content.split("\n");
    const redactedVmessLine = redactedLines.find((l) => l.startsWith("vmess://") && !l.includes("remarks="))!;
    expect(safeDecodeBase64(redactedVmessLine.slice("vmess://".length))).not.toContain("44444444");
    expect(safeDecodeBase64(redactedVmessLine.slice("vmess://".length))).toContain("__SB_SECRET_UUID_");
    const redactedSsrLine = redactedLines.find((l) => l.startsWith("ssr://"))!;
    expect(safeDecodeBase64(redactedSsrLine.slice("ssr://".length))).not.toContain("ssr-uri-pass");
    const redactedNetchLine = redactedLines.find((l) => l.startsWith("netch://"))!;
    expect(safeDecodeBase64(redactedNetchLine.slice("netch://".length))).not.toContain("netch-password");

    // 1) Exact source content roundtrip
    expect(redactor.unredactValue(redactedSources[0].content, vault)).toBe(lines);
    expect(redactor.unredactValue(redactedSources[1].content, vault)).toBe(b64Block);
    expect(redactor.unredactValue(redactedSources[2].content, vault)).toBe(yamlContent);

    // 2) Modified source lines (e.g. node renamed in URI or inside decoded base64 block) still unredact accurately
    const renamedLines = redactedSources[0].content.replace("#VLESS-Node", "#VLESS-Edited");
    const restoredEditedLines = redactor.unredactValue(renamedLines, vault);
    expect(restoredEditedLines).toContain("66666666-6666-4666-8666-666666666666@vless.example.com:443");
    expect(restoredEditedLines).toContain("#VLESS-Edited");
    expect(restoredEditedLines).toContain(vmessJsonB64);
    const restoredSsrLine = restoredEditedLines.split("\n").find((l) => l.startsWith("ssr://"))!;
    const parsedRestoredSsr = parseSSR(restoredSsrLine);
    expect(parsedRestoredSsr.password).toBe("ssr-uri-pass");
    expect(parsedRestoredSsr["protocol-param"]).toBe("123:ssr-proto");
    expect(parsedRestoredSsr.name).toBe("SSR-Node");
    expect(restoredEditedLines).toContain(ssV2rayPlugin);
    expect(restoredEditedLines).toContain(netchLink);
    expect(hasPlaceholder(restoredEditedLines)).toBe(false);

    const decodedRedactedBlock = safeDecodeBase64(redactedSources[1].content)!;
    const modifiedB64Block = encodeBase64(decodedRedactedBlock.replace("#B64TR", "#B64TR-Edited"));
    const restoredB64Block = safeDecodeBase64(redactor.unredactValue(modifiedB64Block, vault))!;
    expect(restoredB64Block).toContain("88888888-8888-4888-8888-888888888888@b64.example.com:443");
    expect(restoredB64Block).toContain("b64-tr-pass@b64tr.example.com:443#B64TR-Edited");
  });

  it("rejects unknown or forged placeholders in plain text, YAML, and Base64 links", () => {
    const vault = createEmptyVault();
    expect(() => redactor.unredactValue({ password: "__SB_SECRET_PASSWORD_000000000000__" }, vault)).toThrow(
      UnresolvedSecretPlaceholderError
    );
    const fakeVmess = `vmess://${encodeBase64(JSON.stringify({ add: "a.com", port: 443, id: "__SB_SECRET_UUID_abcdef123456__" }))}`;
    expect(() => redactor.unredactValue({ content: fakeVmess }, vault)).toThrow(UnresolvedSecretPlaceholderError);
    const fakeSsr = `ssr://${encodeBase64(`a.com:8388:origin:aes-256-cfb:plain:${encodeBase64("__SB_SECRET_PASSWORD_abcdef123456__")}`)}`;
    expect(() => redactor.unredactValue(fakeSsr, vault)).toThrow(UnresolvedSecretPlaceholderError);
    const fakeNetch = `netch://${encodeBase64(JSON.stringify({ Password: "__SB_SECRET_SECRET_abcdef123456__" }))}`;
    expect(() => redactor.unredactValue(fakeNetch, vault)).toThrow(UnresolvedSecretPlaceholderError);
  });

  it("handles tool responses, invalid inputs, and fallback branches cleanly", () => {
    expect(redactor.redactMcpToolResponse("ping", "ok")).toBe("ok");
    const listResp = redactor.redactMcpToolResponse("list_subscriptions", {
      subscriptions: [{ id: "1", token: "tok-123", subscriptionUrl: "https://a.test/api/subscriptions/tok-123/config.yaml" }],
    }) as { subscriptions: Array<{ token: string; subscriptionUrl: string }> };
    expect(listResp.subscriptions[0].token).toMatch(PLACEHOLDER_RE);
    expect(listResp.subscriptions[0].subscriptionUrl).not.toContain("tok-123");

    const importResp = redactor.redactMcpToolResponse("import_status", {
      parsedNodes: [{ name: "n", type: "trojan", server: "a.test", port: 443, password: "p" }],
      nodes: [{ name: "n", type: "ss", server: "a.test", port: 443, cipher: "aes", password: "p2" }],
    }) as { parsedNodes: Array<{ password: string }>; nodes: Array<{ password: string }> };
    expect(importResp.parsedNodes[0].password).toMatch(PLACEHOLDER_RE);
    expect(importResp.nodes[0].password).toMatch(PLACEHOLDER_RE);

    const previewResp = redactor.redactMcpToolResponse("preview_information", {
      proxies: [{ name: "info", type: "vless", server: "a.test", port: 443, uuid: "info-uuid" }],
    }) as { proxies: Array<{ uuid: string }> };
    expect(previewResp.proxies[0].uuid).toMatch(PLACEHOLDER_RE);

    expect(redactor.redactSubscriptionUrl("not a url")).toMatch(PLACEHOLDER_RE);
    expect(redactor.redactSubscriptionUrl("ftp://example.com/file")).toMatch(PLACEHOLDER_RE);
    expect(redactor.redactSourceText("yaml", "not: [valid: yaml")).toContain("not: [valid: yaml");
    expect(redactor.redactProxyLink("plain-text-without-scheme")).toBe("plain-text-without-scheme");
    expect(redactor.redactProxyLink("# comment line")).toBe("# comment line");
    expect(redactor.redactProxyLink("ssr://not-valid-ssr")).toMatch(/^ssr:\/\/__SB_SECRET_/);
    expect(redactor.redactProxyLink("netch://not-valid")).toMatch(/^netch:\/\/__SB_SECRET_/);
    expect(redactor.redactProxyLink("ss://not-valid")).toMatch(/^ss:\/\/__SB_SECRET_/);
    expect(redactor.redactProxyLink("ss://rawonly@host.example.com:8388")).toContain("@host.example.com:8388");
    expect(redactor.redactProxyLink("vmess://not-json-base64")).toBe("vmess://not-json-base64");
    expect(redactor.redactProxyLink(`vmess://${encodeBase64("plain-text")}#N`)).toContain("vmess://");
    expect(redactor.redactProxyLink("vmess://uuid-only@v.example.com:443?flag&empty=#N")).toContain("@v.example.com:443");
    expect(redactor.redactProxyLink("N = ss, a.example.com, 443, encrypt-method=aes, no-eq")).toContain("encrypt-method=aes");
    expect(redactor.redactNode({ type: "tailscale", "control-url": "not-a-url" })).toMatchObject({ type: "tailscale" });
    expect(redactor.redactNode("not-an-object")).toBe("not-an-object");

    const singleSubResp = redactor.redactMcpToolResponse("get_subscription", {
      subscription: { id: "s1", token: "t1", subscriptionUrl: "https://a.test/api/subscriptions/t1/config.yaml", config: { "proxy-providers": { bad: "str" }, sources: ["str"] } },
    }) as { subscription: { token: string } };
    expect(singleSubResp.subscription.token).toMatch(PLACEHOLDER_RE);

    const vault = createEmptyVault();
    expect(redactor.unredactValue(`ss://aes:p@h.test:443?v2ray-plugin=${encodeBase64('{"mode":"ws"}')}`, vault)).toContain("ss://");
    expect(redactor.unredactValue(`vmess://${encodeBase64('{"id":"plain"}')}?k=v`, vault)).toContain("vmess://");
    expect(redactor.unredactValue(`ssr://${encodeBase64(`h.test:443:origin:aes:plain:${encodeBase64("plain")}/?protoparam=bad`)}`, vault)).toContain("ssr://");
    expect(redactor.unredactValue(`netch://${encodeBase64('{"Password":"plain"}')}`, vault)).toContain("netch://");
  });

  it("covers URL, YAML, link and object edge branches", () => {
    expect(redactor.redactScalar("PASSWORD", "")).toBe("");
    expect(redactor.redactScalar("PASSWORD", "__SB_SECRET_PASSWORD_1234567890ab__")).toBe("__SB_SECRET_PASSWORD_1234567890ab__");
    expect(redactor.redactSubscriptionUrl("   ")).toBe("   ");
    const placeholderUrl = "__SB_SECRET_URL_SECRET_1234567890ab__";
    expect(redactor.redactSubscriptionUrl(placeholderUrl)).toBe(placeholderUrl);
    expect(redactor.redactSubscriptionUrl("https://uonly@a.test/api/sub?flag&empty=&k=v#frag")).toContain("https://__SB_SECRET_USERNAME_");
    expect(redactor.redactSubscriptionUrl("https://:ponly@a.test/api/sub")).toContain(":__SB_SECRET_PASSWORD_");

    expect(redactor.redactSourceText("nodes", "")).toBe("");
    expect(redactor.redactSourceText("url", "https://a.test/s/t\n\n")).toContain("https://a.test/__SB_SECRET_URL_PATH_");
    expect(redactor.redactSourceText("yaml", "just-a-scalar")).toBe("just-a-scalar");
    expect(redactor.redactSourceText("yaml", "mode: rule")).toContain("mode: rule");
    expect(redactor.redactSourceText("yaml", "proxy-providers:\n  a: raw\nlisteners:\n  - raw\n  - name: l\n    users: [raw]")).toContain("raw");

    expect(redactor.redactProxyLink("vless://u@h.test:443?extra=not-json&flag#n")).toContain("extra=not-json");
    expect(redactor.redactProxyLink("ss://aes@h.test:8388?v2ray-plugin=not-json")).toContain("v2ray-plugin=not-json");
    expect(redactor.redactProxyLink("ss://aes:p@h.test:8388?plugin=obfs;tls")).toContain("plugin=obfs;tls");
    expect(redactor.redactProxyLink(`vmess://${encodeBase64("line1\nline2")}`)).toContain("vmess://");
    expect(redactor.redactProxyLink(`vmess://${encodeBase64('{"id":"u","add":"h"}')}?s=1#n`)).toContain("?s=1#n");
    expect(redactor.redactProxyLink(`vmess://${encodeBase64("aes:u@h:443")}?s=1#n`)).toContain("?s=1#n");
    expect(redactor.redactProxyLink(`ssr://${encodeBase64("a:b:c:d:e")}`)).toMatch(/^ssr:\/\/__SB_SECRET_/);
    expect(redactor.redactProxyLink(`ssr://${encodeBase64(`h:443:orig:aes:plain:${encodeBase64("")}/?noeq&protoparam=`)}`)).toContain("ssr://");
    expect(redactor.redactProxyLink("socks5://:pass@h.test:1080")).toContain(":__SB_SECRET_PASSWORD_");
    expect(redactor.redactProxyLink("socks5://user:@h.test:1080")).toContain("__SB_SECRET_USERNAME_");
    expect(redactor.redactProxyLink("tg://proxy?server=t.me&port=443")).toBe("tg://proxy?server=t.me&port=443");
    expect(redactor.redactProxyLink('N = ss, h.test, 443, password=""')).toContain('password=""');

    expect(redactor.redactNode({
      type: "wireguard",
      peers: ["raw-peer"],
      "control-url": "https://uonly@ctrl.test/path",
    })).toMatchObject({ type: "wireguard", peers: ["raw-peer"] });
    expect(redactor.redactNode({
      type: "tailscale",
      "control-url": "https://:ponly@ctrl.test/path",
    })).toMatchObject({ type: "tailscale" });
    expect(redactor.redactMcpToolResponse("create_subscription", {
      subscription: { id: "s1", urls: [123], config: { "proxy-providers": { ok: { url: "https://a.test/x", header: { Host: "a.test" } } } } },
    })).toBeTruthy();
  });
});
