"use client";

import * as React from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@subboost/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";

type CloudflareAccessCardProps = {
  active: boolean;
  cloudflareAccess: boolean;
  email?: string | null;
  logoutUrl?: string | null;
};

export function CloudflareAccessCard({
  active,
  cloudflareAccess,
  email,
  logoutUrl,
}: CloudflareAccessCardProps) {
  if (!active || !cloudflareAccess) return null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center gap-3 space-y-0">
        <div className="rounded-lg bg-indigo-500/20 p-2 text-indigo-300">
          <ShieldCheck className="h-5 w-5" />
        </div>
        <CardTitle className="text-base">Cloudflare Access 认证保护</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-fg-60">
          后台已由 Cloudflare Zero Trust 边缘身份校验与 RS256 JWT 验签保护，本地密码与动态验证码已停用。
        </p>
        <div>
          <p className="text-xs text-fg-40">当前验证邮箱</p>
          <p className="mt-1 font-medium text-fg">{email || "已通过 Cloudflare Access 边缘校验"}</p>
        </div>
        <Button variant="outline" size="sm" asChild>
          <a href={logoutUrl || "/cdn-cgi/access/logout"}>注销 Access 会话</a>
        </Button>
      </CardContent>
    </Card>
  );
}
