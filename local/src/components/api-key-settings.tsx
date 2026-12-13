"use client";

import * as React from "react";
import { Button } from "@subboost/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";
import { Input } from "@subboost/ui/components/ui/input";

type McpPermission = "mcp-read" | "mcp-edit" | "mcp";
type KeyMetadata = { id: string; name: string; prefix: string; permission: string; expiresAt: string; lastUsedAt: string | null };

const permissionLabels: Record<string, string> = {
  "mcp-read": "只读 · 脱敏",
  "mcp-edit": "脱敏读写",
  mcp: "完整权限",
};

export function ApiKeySettings({ active }: { active: boolean }) {
  const [keys, setKeys] = React.useState<KeyMetadata[]>([]);
  const [name, setName] = React.useState("");
  const [permission, setPermission] = React.useState<McpPermission>("mcp-edit");
  const [days, setDays] = React.useState("90");
  const [newKey, setNewKey] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [copied, setCopied] = React.useState(false);
  const load = React.useCallback(async () => {
    const response = await fetch("/api/settings/api-keys", { cache: "no-store" });
    if (!response.ok) throw new Error("加载 MCP 令牌 失败");
    const body = (await response.json()) as { keys: KeyMetadata[] };
    setKeys(body.keys);
  }, []);
  React.useEffect(() => {
    if (!active) {
      setKeys([]);
      setNewKey("");
      return;
    }
    void load().catch(() => setError("加载 MCP 令牌 失败，请刷新重试"));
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
        body: JSON.stringify({ name, permission, expiresInDays: Number(days) }),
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
        <CardTitle className="text-base">MCP 访问</CardTitle>
        {keys.length > 0 ? (
          <Button size="sm" variant="ghost" disabled={!active || busy} onClick={() => void revokeAll()}>
            全部撤销
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-fg-60">脱敏读写可新建、复制、编辑订阅并自动隐藏节点密钥与订阅下载链接；只读仅可查看脱敏配置；完整权限可读取原始密钥与轮换链接。</p>
        <p className="break-all rounded-lg bg-ink/5 p-3 font-mono text-xs">{active && typeof window !== "undefined" ? window.location.origin : ""}/api/subscriptions/mcp</p>
        <p className="text-xs text-fg-60">选择 Streamable HTTP，使用 Bearer 令牌。每个客户端建议单独创建。</p>
        <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} placeholder="用途，例如：我的 AI 助手" aria-label="MCP 令牌 名称" />
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-fg-60">
            有效期
            <select value={days} onChange={(event) => setDays(event.target.value)} aria-label="MCP 令牌 有效期" className="rounded border border-ink/10 bg-surface px-2 py-1">
              {[7, 30, 90, 365].map((value) => (
                <option key={value} value={value}>
                  {value} 天
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-fg-60">
            权限
            <select
              value={permission}
              disabled={!active || busy}
              onChange={(event) => setPermission(event.target.value as McpPermission)}
              aria-label="MCP 令牌 权限"
              className="rounded border border-ink/10 bg-surface px-2 py-1"
            >
              <option value="mcp-edit">脱敏读写（推荐）</option>
              <option value="mcp-read">只读（脱敏）</option>
              <option value="mcp">完整权限（含原始密钥）</option>
            </select>
          </label>
          <Button variant="outline" size="sm" disabled={!active || busy || !name.trim()} onClick={() => void create()}>
            创建 MCP 令牌
          </Button>
        </div>
        {newKey && (
          <div className="space-y-2 rounded border border-ink/10 p-3">
            <p className="text-fg-70">完整密钥仅显示这一次，请保存到密码管理器或 AI 工具的密钥设置中。</p>
            <textarea readOnly value={newKey} aria-label="新建的 MCP 令牌" className="w-full resize-none rounded bg-ink/5 p-2 font-mono text-xs" />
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
                  {key.name} · {permissionLabels[key.permission] ?? "旧密钥 · 已停用"}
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
      </CardContent>
    </Card>
  );
}
