"use client";

import * as React from "react";
import { AccountQuota } from "@local/components/account-quota";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";
import { useUserStore } from "@subboost/ui/store/user-store";
import { ApiKeySettings } from "@local/components/api-key-settings";
import { CloudflareAccessCard } from "@local/components/cloudflare-access-card";
import { SourceTunnelSettingsCard } from "@local/components/source-tunnel-settings-card";

type AuthModeMeta = {
  cloudflareAccess: boolean;
  logoutUrl: string | null;
  email: string | null;
};

export default function SettingsPage() {
  const { user, fetchUser } = useUserStore();
  const [usage, setUsage] = React.useState<{ subscriptions: number; subscriptionLimit: number; nodeLimit: number; yamlReady: number; yamlErrors: number; yamlFailures: Array<{ name: string; lastError: string | null; nextRetryAt: string | null }>; pendingImports: number; ruleCacheEntries: number } | null>(null);
  const [authMeta, setAuthMeta] = React.useState<AuthModeMeta>({ cloudflareAccess: false, logoutUrl: null, email: null });

  React.useEffect(() => {
    void fetchUser();
  }, [fetchUser]);

  React.useEffect(() => {
    if (!user) return;
    void fetch("/api/usage", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((result) => setUsage(result))
      .catch(() => setUsage(null));
    void fetch("/api/auth/me", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((result: { cloudflareAccess?: boolean; logoutUrl?: string; user?: { email?: string | null } | null } | null) => {
        if (!result) return;
        setAuthMeta({
          cloudflareAccess: result.cloudflareAccess === true,
          logoutUrl: typeof result.logoutUrl === "string" && result.logoutUrl ? result.logoutUrl : null,
          email: typeof result.user?.email === "string" ? result.user.email : null,
        });
      })
      .catch(() => undefined);
  }, [user]);

  return (
    <div className="mx-auto max-w-6xl px-4 py-8">
      <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold mb-1">账户设置</h1>
          <p className="text-fg-50">管理访问权限、订阅源和 Cloudflare 用量</p>
        </div>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <div className="grid min-w-0 gap-4">
          <CloudflareAccessCard
            active={Boolean(user)}
            cloudflareAccess={authMeta.cloudflareAccess}
            email={authMeta.email}
            logoutUrl={authMeta.logoutUrl}
          />
          {usage ? (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">订阅与缓存</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm text-fg-70">
                <p>
                  订阅：{usage.subscriptions} / {usage.subscriptionLimit} · 每条最多 {usage.nodeLimit} 个节点
                </p>
                <p>
                  YAML 缓存就绪：{usage.yamlReady}；生成失败待重试：{usage.yamlErrors}
                </p>
                {usage.yamlFailures.map((failure) => (
                  <p key={failure.name} className="text-amber-200">
                    {failure.name}：{failure.lastError || "生成失败"}；下次重试 {failure.nextRetryAt || "待安排"}
                  </p>
                ))}
                <p>
                  导入排队：{usage.pendingImports}；规则缓存：{usage.ruleCacheEntries}
                </p>
              </CardContent>
            </Card>
          ) : null}
          {user && <AccountQuota />}
        </div>
        <div className="grid min-w-0 gap-4">
          <ApiKeySettings active={Boolean(user)} />
          {user && authMeta.cloudflareAccess && <SourceTunnelSettingsCard />}
        </div>
      </div>
    </div>
  );
}
