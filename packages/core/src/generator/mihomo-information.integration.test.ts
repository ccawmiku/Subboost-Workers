import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { INFORMATION_NODE_HOST, INFORMATION_NODE_PATH } from "../subscription/information-node";
import type { VLESSNode } from "../types/node";
import { generateClashConfig } from "./index";
import { configToYaml } from "./yaml";

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an IPv4 listener");
  return address.port;
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  server.close();
  await once(server, "close");
  return port;
}

it.skipIf(!process.env.SUBBOOST_MIHOMO_PATH)("keeps information nodes inspectable but non-connectable in Mihomo", async () => {
  const name = "Traffic information fixture";
  const uuid = "42abe70a-3821-486a-992e-254c233bec16";
  const information: VLESSNode = { type: "vless", name, server: INFORMATION_NODE_HOST, port: 443, uuid,
    tls: true, udp: false, network: "ws", servername: INFORMATION_NODE_HOST,
    "ws-opts": { path: `${INFORMATION_NODE_PATH}${uuid}`, headers: { Host: INFORMATION_NODE_HOST } } };
  const directory = await mkdtemp(join(tmpdir(), "subboost-information-"));
  const resolver = createSocket("udp4");
  let contacts = 0;
  const canary = createServer((_req, res) => { contacts++; res.writeHead(204); res.end(); });
  let child: ReturnType<typeof spawn> | undefined;

  try {
    // Return NXDOMAIN in-process, avoiding external DNS or internet traffic.
    resolver.on("message", (query, remote) => {
      query.writeUInt16BE(0x8183, 2);
      query.fill(0, 6, 12);
      resolver.send(query, remote.port, remote.address);
    });
    resolver.bind(0, "127.0.0.1");
    await once(resolver, "listening");
    const nameserver = `127.0.0.1:${resolver.address().port}`;
    const canaryUrl = `http://127.0.0.1:${await listen(canary)}/canary`;
    const mixedPort = await freePort();
    const controllerPort = await freePort();
    const config = generateClashConfig({
      nodes: [information], userConfig: { dnsYaml: "", enabledGroups: ["select", "auto"] },
      customProxyGroups: [{ id: "info", name: "Manual display", groupType: "select" }],
      proxyGroupAdvanced: { auto: { extraMembers: [{ kind: "node", name }] } },
    });
    const selectName = config["proxy-groups"]!.find((group) => group.proxies?.includes(name))!.name;
    const autoName = config["proxy-groups"]!.find((group) => group.type === "url-test")!.name;
    Object.assign(config, {
      "mixed-port": mixedPort, "external-controller": `127.0.0.1:${controllerPort}`, "log-level": "silent", mode: "rule",
      dns: { enable: true, nameserver: [nameserver], "default-nameserver": [nameserver], "proxy-server-nameserver": [nameserver] },
      rules: [`MATCH,${selectName}`],
    });
    const file = join(directory, "config.yaml");
    await writeFile(file, configToYaml(config));
    child = spawn(process.env.SUBBOOST_MIHOMO_PATH!, ["-d", directory, "-f", file], { stdio: "pipe" });
    let output = "";
    child.stdout?.on("data", (part) => { output += part; });
    child.stderr?.on("data", (part) => { output += part; });
    const api = (path: string, options?: RequestInit) => fetch(`http://127.0.0.1:${controllerPort}${path}`, { ...options, signal: AbortSignal.timeout(3000) });
    const route = `/proxies/${encodeURIComponent(selectName)}`;
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      if (child.exitCode !== null) throw new Error(`Mihomo stopped: ${output}`);
      const response = await api(route).catch(() => undefined);
      if (response?.ok) { ready = true; break; }
      await new Promise((done) => setTimeout(done, 100));
    }
    expect(ready, output).toBe(true);

    const automatic = await (await api(`/proxies/${encodeURIComponent(autoName)}`)).json() as { all: string[] };
    expect(automatic.all).toContain("REJECT");
    expect(automatic.all).not.toContain(name);
    const delay = await api(`/proxies/${encodeURIComponent(name)}/delay?url=${encodeURIComponent(canaryUrl)}&timeout=1200`);
    expect(delay.status).toBe(503);
    expect(contacts).toBe(0);

    const select = (member: string) => api(route, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: member }) });
    const requestThroughMihomo = () => new Promise<number | undefined>((resolve) => {
      const req = request({ host: "127.0.0.1", port: mixedPort, path: canaryUrl, headers: { Host: new URL(canaryUrl).host }, timeout: 2400 }, (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode));
      });
      req.once("timeout", () => req.destroy());
      req.once("error", () => resolve(undefined));
      req.end();
    });
    expect((await select("DIRECT")).status).toBe(204);
    expect(await requestThroughMihomo()).toBe(204);
    expect(contacts).toBe(1);

    expect((await select(name)).status).toBe(204);
    expect(await requestThroughMihomo()).not.toBe(204);
    expect(contacts).toBe(1);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
    resolver.close();
    if (canary.listening) {
      canary.close();
      canary.closeAllConnections();
      await once(canary, "close");
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 15000);
