import { it, expect } from "vitest";
import { createServer, request, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateClashConfig } from "./index";
import { configToYaml } from "./yaml";
import type { ParsedNode } from "../types/node";

// Optional real-core test. All traffic and fake proxies stay on loopback.
it.skipIf(!process.env.SUBBOOST_MIHOMO_PATH)("fails over to the complete relay route and returns to direct after recovery", async () => {
  const sockets = new Set<Socket>();
  const servers: Server[] = [];
  const listen = (server: Server, host = "127.0.0.1", port = 0) => new Promise<number>((accept, reject) => {
    servers.push(server);
    server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    server.once("error", reject);
    server.listen(port, host, () => accept((server.address() as { port: number }).port));
  });
  const freePort = async () => {
    const server = createServer();
    const port = await listen(server);
    await new Promise<void>((done) => server.close(() => done()));
    return port;
  };
  const landingProxy = () => {
    const server = createServer((_req, res) => { res.writeHead(204); res.end(); });
    server.on("connect", (_req, client, head) => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const respond = () => client.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
      if (head.length) respond(); else client.once("data", respond);
      client.on("error", () => client.destroy());
    });
    return server;
  };
  const directory = await mkdtemp(join(tmpdir(), "subboost-dialer-"));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const landing = landingProxy();
    const landingPort = await listen(landing);
    const entry = createServer((_req, res) => { res.writeHead(204); res.end(); });
    entry.on("connect", (_req, client, head) => {
      const upstream = connect(landingPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      sockets.add(upstream);
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => sockets.delete(upstream));
    });
    const entryPort = await listen(entry);
    const controllerPort = await freePort();
    const mixedPort = await freePort();
    const testUrl = "http://probe.invalid/204";
    const config = generateClashConfig({
      nodes: [
        { name: "Entry", type: "http", server: "127.0.0.1", port: entryPort },
        // Refused when dialed directly; the fake entry forwards this to the live landing proxy.
        { name: "VPS", type: "http", server: "127.0.0.2", port: landingPort },
      ] as ParsedNode[],
      dialerProxyGroups: [{ id: "relay", name: "Relay", type: "select", preserveDirect: true,
        relayNodes: ["Entry"], targetNodes: ["VPS"] }],
      userConfig: { dnsYaml: "", enabledGroups: ["final"], testUrl, testInterval: 300 },
      proxyGroupAdvanced: { final: { groupType: "fallback", testInterval: 1,
        excludedMembers: [{ kind: "node", name: "Entry" }], extraMembers: [{ kind: "dialer", id: "relay" }],
        memberOrder: [{ kind: "node", name: "VPS" }, { kind: "dialer", id: "relay" }] } },
    });
    Object.assign(config, { "mixed-port": mixedPort, "external-controller": `127.0.0.1:${controllerPort}`,
      "log-level": "silent", mode: "rule" });
    const file = join(directory, "config.yaml");
    await writeFile(file, configToYaml(config));
    child = spawn(process.env.SUBBOOST_MIHOMO_PATH!, ["-d", directory, "-f", file], { windowsHide: true, stdio: "pipe" });
    let output = "";
    child.stderr?.on("data", (part) => { output += part; });
    child.stdout?.on("data", (part) => { output += part; });
    const groupName = config["proxy-groups"]!.find((group) => group.type === "fallback")!.name;
    const read = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${controllerPort}${path}`, { signal: AbortSignal.timeout(1500) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const waitFor = async (check: () => Promise<boolean>) => {
      for (let attempt = 0; attempt < 70; attempt++) {
        if (child?.exitCode !== null) throw new Error(`Mihomo stopped: ${output}`);
        try { if (await check()) return; } catch { /* controller starts asynchronously */ }
        await new Promise((done) => setTimeout(done, 100));
      }
      throw new Error(`Mihomo did not reach expected state: ${output}`);
    };
    const selected = async () => {
      const state = await read(`/proxies/${encodeURIComponent(groupName)}`);
      output = JSON.stringify(state);
      return state.body.now;
    };
    // Exercise the group once so Mihomo's default lazy health checks become active.
    await waitFor(async () => (await read(`/proxies/${encodeURIComponent(groupName)}/delay?url=${encodeURIComponent(testUrl)}&timeout=1000`)).status > 0);
    await waitFor(async () => await selected() === "VPS · 经 Relay");
    expect((await read(`/proxies/VPS/delay?url=${encodeURIComponent(testUrl)}&timeout=1000`)).status).toBe(503);
    expect((await read(`/proxies/${encodeURIComponent("VPS · 经 Relay")}/delay?url=${encodeURIComponent(testUrl)}&timeout=1000`)).status).toBe(200);
    const status = await new Promise<number | undefined>((accept, reject) => {
      const req = request({ host: "127.0.0.1", port: mixedPort, path: testUrl, headers: { Host: "probe.invalid" }, timeout: 2000 }, (res) => {
        res.resume(); res.on("end", () => accept(res.statusCode));
      });
      req.on("error", reject); req.on("timeout", () => req.destroy(new Error("request timed out"))); req.end();
    });
    expect(status).toBe(204);
    // Restore the direct endpoint. The fallback group's independent timer must prefer it again.
    await listen(landingProxy(), "127.0.0.2", landingPort);
    await waitFor(async () => await selected() === "VPS");
    expect(await selected()).toBe("VPS");
  } finally {
    if (child && child.exitCode === null) {
      const stopped = new Promise<void>((done) => child!.once("exit", () => done()));
      child.kill(); await stopped;
    }
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.filter((server) => server.listening).map((server) => new Promise<void>((done) => server.close(() => done()))));
    if (resolve(directory).startsWith(resolve(join(tmpdir(), "subboost-dialer-")))) await rm(directory, { recursive: true, force: true });
  }
}, 20000);
