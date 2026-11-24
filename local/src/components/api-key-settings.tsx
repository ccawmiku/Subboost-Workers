"use client";

import * as React from "react";
import { Button } from "@subboost/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";
import { Input } from "@subboost/ui/components/ui/input";
import { SwitchField } from "@subboost/ui/components/ui/switch-field";

type KeyMetadata = { id: string; name: string; prefix: string; permission: string; expiresAt: string; lastUsedAt: string | null };

export function ApiKeySettings({ active }: { active: boolean }) {
  const [keys, setKeys] = React.useState<KeyMetadata[]>([]);
  const [name, setName] = React.useState("");
  const [readOnly, setReadOnly] = React.useState(false);
  const [days, setDays] = React.useState("90");
  const [newKey, setNewKey] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [copied, setCopied] = React.useState(false);
  const load = React.useCallback(async () => {
    const response = await fetch("/api/settings/api-keys", { cache: "no-store" });
    if (!response.ok) throw new Error("加载 API Key 失败");
    const body = (await response.json()) as { keys: KeyMetadata[] };
    setKeys(body.keys);
  }, []);
  React.useEffect(() => {
    if (!active) {
      setKeys([]);
      setNewKey("");
      return;
    }
    void load().catch(() => setError("加载 API Key 失败，请刷新重试"));
  }, [active, load]);
  const create = async () => {
    setBusy(true);
    setError("");
    setNewKey("");
    setCopied(false);
    try {
      const response = await fetch("/api/settings/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, permission: readOnly ? "read" : "write", expiresInDays: Number(days) }),
      });
      const body = (await response.json()) as { key?: string; error?: string };
      if (!response.ok || !body.key) throw new Error(body.error || "创建失败");
      setNewKey(body.key);
      setName("");
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "创建失败");
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/settings/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error("撤销失败，请重试");
      setNewKey("");
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "撤销失败");
    } finally {
      setBusy(false);
    }
  };
  const revokeAll = async () => {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/settings/api-keys", { method: "DELETE" });
      if (!response.ok) throw new Error("撤销失败，请重试");
      setNewKey("");
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "撤销失败");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle className="text-base">AI / API Key</CardTitle>
        {keys.length > 0 ? (
          <Button size="sm" variant="ghost" disabled={!active || busy} onClick={() => void revokeAll()}>
            全部撤销
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-fg-60">授权 AI 读取或修改本账户订阅、刷新节点，与前端共用接口和校验。密钥不能管理账户、创建或删除订阅。</p>
        <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="用途，例如：我的 AI 助手" aria-label="API Key 名称" />
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-fg-60">
            有效期
            <select value={days} onChange={(event) => setDays(event.target.value)} aria-label="API Key 有效期" className="rounded border border-ink/10 bg-surface px-2 py-1">
              {[7, 30, 90, 365].map((value) => (
                <option key={value} value={value}>
                  {value} 天
                </option>
              ))}
            </select>
          </label>
          <SwitchField label="只读" disabled={!active || busy} checked={readOnly} onCheckedChange={setReadOnly} appearance="plain" density="compact" />
          <Button variant="outline" size="sm" disabled={!active || busy || !name.trim()} onClick={() => void create()}>
            创建 API Key
          </Button>
        </div>
        {newKey && (
          <div className="space-y-2 rounded border border-ink/10 p-3">
            <p className="text-fg-70">完整密钥仅显示这一次，请保存到密码管理器或 AI 工具的密钥设置中。</p>
            <textarea readOnly value={newKey} aria-label="新建的 API Key" className="w-full resize-none rounded bg-ink/5 p-2 font-mono text-xs" />
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(newKey)
                    .then(() => setCopied(true))
                    .catch(() => setError("复制失败，请手动复制"));
                }}
              >
                {copied ? "已复制" : "复制密钥"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setNewKey("")}>
                已保存，隐藏
              </Button>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="text-warning-detail-fg">
            {error}
          </p>
        )}
        <div className="space-y-2">
          {keys.map((key) => (
            <div key={key.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-ink/10 p-2">
              <div className="min-w-0 text-xs">
                <p className="break-words text-fg-75">
                  {key.name} · {key.permission === "read" ? "只读" : "读写"}
                </p>
                <p className="text-fg-50">
                  {key.prefix}… · 到期 {new Date(key.expiresAt).toLocaleDateString()}
                </p>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void revoke(key.id)}>
                撤销
              </Button>
            </div>
          ))}
        </div>
        <a href="/api/subscriptions/schema" target="_blank" rel="noreferrer" className="inline-block text-xs text-fg-70 underline">
          打开 AI 接口说明（OpenAPI）
        </a>
        <p className="text-xs text-fg-50">接口：GET /api/subscriptions；GET / PUT /api/subscriptions/:id；POST /api/subscriptions/:id/refresh。认证：Authorization: Bearer &lt;API Key&gt;。修改需带读取时返回的 ETag（If-Match）。</p>
      </CardContent>
    </Card>
  );
}
