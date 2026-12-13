"use client";

import * as React from "react";
import { Gauge, RefreshCw } from "lucide-react";
import { Button } from "@subboost/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@subboost/ui/components/ui/dialog";
import { quotaNumber, quotaPercent, quotaProducts, type AccountUsage } from "../lib/account-usage";

export function AccountQuota() {
  const [usage, setUsage] = React.useState<AccountUsage | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  async function load(force: boolean) {
    if (loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const res = await fetch("/api/usage/account" + (force ? "?refresh=1" : ""), { cache: "no-store" });
      if (!res.ok) throw Error();
      setUsage(await res.json());
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <Dialog onOpenChange={open => { if (open) void load(false); }}>
      <DialogTrigger asChild>
        <Button variant="outline" className="w-full gap-2"><Gauge className="size-4" />查看 Cloudflare 额度</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Cloudflare 额度</DialogTitle>
          <DialogDescription>全账号 · 免费套餐参考值 · 每日用量按 UTC 结算</DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between text-xs text-fg-60" aria-live="polite">
          <span>{loading ? "正在读取用量…" : usage?.fetchedAt ? "更新于 " + new Date(usage.fetchedAt).toLocaleString() : "等待统计数据"}</span>
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void load(true)}>
            <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />刷新
          </Button>
        </div>
        {(failed || usage?.message) && <p role="status" className="text-sm text-warning-detail-fg">{failed ? "读取失败，请稍后重试。" : usage?.message}</p>}
        {usage && quotaProducts.map(product => (
          <section key={product} className="space-y-2">
            <h3 className="text-sm font-semibold">{product}</h3>
            <div className="divide-y divide-ink/10 rounded-xl border border-ink/10 bg-surface px-4">
              {usage.metrics.filter(m => m.product === product).map(m => {
                const pct = quotaPercent(m);
                return <div key={m.id} className="space-y-1.5 py-3 text-sm tabular-nums">
                  <div className="flex justify-between gap-2"><span>{m.name}</span><strong>{quotaNumber(m.value,m.unit)}</strong></div>
                  {m.limit !== null && <div className="flex justify-between text-xs text-fg-50">
                    <span>{m.period === "storage" ? "总容量" : "每日额度"} {quotaNumber(m.limit,m.unit)}</span>
                    <span>{pct === null ? "—" : pct.toFixed(1) + "%"}</span>
                  </div>}
                  {pct !== null && <div className="h-1.5 overflow-hidden rounded-full bg-ink/5">
                    <div className={pct >= 85 ? "h-full bg-amber-500" : "h-full bg-pink-500"} style={{width: Math.min(pct,100)+"%"}} />
                  </div>}
                  {m.note && <p className="text-xs leading-relaxed text-fg-50">{m.note}</p>}
                </div>;
              })}
            </div>
          </section>
        ))}
      </DialogContent>
    </Dialog>
  );
}
