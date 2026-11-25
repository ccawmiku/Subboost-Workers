"use client";

import * as React from "react";
import { Network } from "lucide-react";
import { Button } from "@subboost/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";
import { Input } from "@subboost/ui/components/ui/input";
import { Label } from "@subboost/ui/components/ui/label";

const endpointPath = "/api/settings/source-tunnel";
const emptyCredentials = { clientId: "", clientSecret: "", relaySecret: "" };
const credentialFields = [
  { name: "clientId", label: "Access Client ID" },
  { name: "clientSecret", label: "Access Client Secret" },
  { name: "relaySecret", label: "路由器密钥" },
] as const;

export function SourceTunnelSettingsCard() {
  const [endpoint, setEndpoint] = React.useState("");
  const [credentials, setCredentials] = React.useState(emptyCredentials);
  const [configured, setConfigured] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");

  React.useEffect(() => {
    const controller = new AbortController();
    void fetch(endpointPath, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("无法加载 Tunnel 设置，请刷新重试。");
        const data = await response.json() as { endpoint: string | null; configured: boolean };
        setEndpoint(data.endpoint ?? "");
        setConfigured(data.configured);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("无法加载 Tunnel 设置，请刷新重试。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function save(method: "PUT" | "DELETE") {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpointPath, {
        method,
        ...(method === "PUT" ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint, ...credentials }),
        } : {}),
      });
      const body = await response.json() as { endpoint?: string; configured?: boolean; error?: string };
      if (!response.ok) throw new Error(body.error || "无法保存 Tunnel 设置。");
      setConfigured(Boolean(body.configured));
      setEndpoint(body.endpoint ?? "");
      setCredentials(emptyCredentials);
      setNotice(method === "PUT" ? "Tunnel 设置已保存。" : "Tunnel 设置已清除。");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法保存 Tunnel 设置。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center gap-3 space-y-0">
        <div className="rounded-lg bg-emerald-500/20 p-2 text-emerald-300">
          <Network className="h-5 w-5" aria-hidden="true" />
        </div>
        <CardTitle className="text-base">订阅源 Tunnel</CardTitle>
      </CardHeader>
      <CardContent>
        <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void save("PUT"); }} autoComplete="off">
          <p className="text-xs text-fg-50">用于选择 Tunnel 模式的订阅源。更改连接时请重新填写三项凭据。</p>
          <div className="space-y-1.5">
            <Label htmlFor="source-tunnel-endpoint">拉取服务 HTTPS 地址</Label>
            <Input
              id="source-tunnel-endpoint"
              type="url"
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
              disabled={loading || saving}
              required
            />
          </div>
          {credentialFields.map(({ name, label }) => (
            <div key={name} className="space-y-1.5">
              <Label htmlFor={`source-tunnel-${name}`}>{label}</Label>
              <Input
                id={`source-tunnel-${name}`}
                type="password"
                autoComplete="new-password"
                value={credentials[name]}
                onChange={(event) => setCredentials((previous) => ({ ...previous, [name]: event.target.value }))}
                disabled={loading || saving}
                placeholder={configured ? "已保存" : undefined}
                required
              />
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={loading || saving}>保存 Tunnel 设置</Button>
            {configured && <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void save("DELETE")}>清除设置</Button>}
          </div>
          {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
          {notice && <p role="status" className="text-xs text-fg-60">{notice}</p>}
        </form>
      </CardContent>
    </Card>
  );
}
