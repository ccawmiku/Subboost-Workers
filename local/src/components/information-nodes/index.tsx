"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Copy, Plus, RefreshCw } from "lucide-react";
import { Badge } from "@subboost/ui/components/ui/badge";
import { Button } from "@subboost/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";
import { confirmDialog } from "@subboost/ui/components/ui/confirm-dialog";
import { Label } from "@subboost/ui/components/ui/label";
import { Textarea } from "@subboost/ui/components/ui/textarea";
import { copyTextToClipboard } from "@subboost/ui/lib/clipboard";
import { readJsonResponse } from "@subboost/ui/product/client-response";
import {
  changeInformation, informationRequest, loadInformation, reportExample, reportLanguages, reportUrl,
  type ReportLanguage,
  type InformationSource, type InformationState, type InformationSubscription, type SubscriptionLinks,
} from "./api";
import { InformationDialog, SourceForm, SubscriptionForm, entryKey, entryLabel } from "./forms";
import { InformationSourceCard } from "./source-card";

type DialogState =
  | { kind: "source"; source?: InformationSource }
  | { kind: "subscription"; subscription?: InformationSubscription }
  | { kind: "example"; url: string }
  | { kind: "credential"; token: string }
  | { kind: "links"; links: SubscriptionLinks }
  | { kind: "preview"; content: string };

function TextCopyField({ label, value, copyLabel, onCopy, rows = 2 }: {
  label: string;
  value: string;
  copyLabel: string;
  onCopy: (value: string) => void;
  rows?: number;
}) {
  const id = React.useId();
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} value={value} readOnly rows={rows} spellCheck={false} className="min-h-0 break-all font-mono text-xs" />
      <Button type="button" size="sm" variant="outline" onClick={() => onCopy(value)}><Copy aria-hidden="true" />{copyLabel}</Button>
    </div>
  );
}

function Example({ url, onCopy }: { url: string; onCopy: (value: string) => void }) {
  const [language, setLanguage] = React.useState<ReportLanguage>(reportLanguages[0]);
  return (
    <>
      <div className="space-y-2">
        <Label htmlFor="information-report-language">示例语言</Label>
        <select id="information-report-language" value={language}
          className="h-9 w-full rounded-xl border border-field-border bg-field px-3 text-sm sm:w-auto"
          onChange={(event) => setLanguage(event.target.value as ReportLanguage)}
        >
          {reportLanguages.map((item) => <option key={item}>{item}</option>)}
        </select>
      </div>
      <TextCopyField label={language} value={reportExample(url, language)} copyLabel="复制调用示例" onCopy={onCopy} rows={10} />
    </>
  );
}

export function InformationNodes() {
  const [data, setData] = React.useState<InformationState>();
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [dialog, setDialog] = React.useState<DialogState>();
  const [linksById, setLinksById] = React.useState<Record<string, SubscriptionLinks>>({});

  React.useEffect(() => {
    const controller = new AbortController();
    void loadInformation(controller.signal)
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "无法加载信息节点。"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);

  const sources = data?.sources ?? [];
  const subscriptions = data?.subscriptions ?? [];
  const origin = data?.reportOrigin || data?.origin;

  function setActiveDialog(next?: DialogState) {
    setError("");
    setNotice("");
    setDialog(next);
  }

  async function run(action: () => Promise<void>, success?: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (success) {
        setNotice(success);
        await loadInformation().then(setData, () => {
          setError("状态刷新失败，请点击「刷新状态」。");
        });
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  function refresh() {
    void run(async () => setData(await loadInformation()));
  }

  async function copy(value: string) {
    setError("");
    setNotice("");
    if (await copyTextToClipboard(value)) setNotice("已复制。");
    else setError("复制失败，请选中文本后手动复制。");
  }

  function closeDialog() {
    if (busy && (dialog?.kind === "source" || dialog?.kind === "subscription")) return;
    setActiveDialog();
  }

  async function remove(path: string, title: string, description: string, confirmText = "删除", onRemoved?: () => void) {
    if (!await confirmDialog({ title, description, confirmText, variant: "destructive" })) return;
    await run(async () => {
      await changeInformation(path, "DELETE");
      onRemoved?.();
    }, `${confirmText}成功。`);
  }

  async function issueToken(item: InformationSource | InformationSubscription, type: "sources" | "subscriptions") {
    const resource = type === "sources" ? "上报凭据" : "订阅链接";
    if (item.hasToken && !await confirmDialog({
      title: `轮换${resource}？`,
      description: type === "sources" ? "现有上报 Token 将立即失效。请更新采集器的配置。" : "旧链接将立即失效。请更新客户端和 SubBoost 中已导入的订阅来源。",
      confirmText: "轮换",
      variant: "warning",
    })) return;
    await run(async () => {
      const path = `/${type}/${encodeURIComponent(item.id)}/token`;
      if (type === "sources") {
        const { token } = await changeInformation<{ token: string }>(path, "POST");
        setActiveDialog({ kind: "credential", token });
      } else {
        const { urls: links } = await changeInformation<{ urls: SubscriptionLinks }>(path, "POST");
        setLinksById((previous) => ({ ...previous, [item.id]: links }));
        setActiveDialog({ kind: "links", links });
      }
    }, `${item.hasToken ? "已轮换" : "已创建"}${resource}。`);
  }

  function forgetLinks(id: string) {
    setLinksById((old) => {
      const remaining = { ...old };
      delete remaining[id];
      return remaining;
    });
  }

  function preview(id: string) {
    void run(async () => {
      const response = await informationRequest(`/subscriptions/${encodeURIComponent(id)}/preview`);
      if (!response.ok) await readJsonResponse(response, "无法生成订阅预览，请重试。");
      setActiveDialog({ kind: "preview", content: await response.text() });
    });
  }

  async function cleanSource(path: string) {
    await run(async () => {
      const { deleted } = await changeInformation<{ deleted: number }>(`${path}/cleanup`, "POST");
      setNotice(deleted ? `已清理 ${deleted} 条删除记录。` : "没有可以清理的删除记录。");
    });
  }

  const feedback = (
    <>
      {error && <p role="alert" className="text-sm text-warning-detail-fg">{error}</p>}
      {notice && <p role="status" className="text-sm text-fg-60">{notice}</p>}
    </>
  );

  return (
    <div className="container mx-auto max-w-5xl space-y-8 px-4 py-8">
      <header className="space-y-3">
        <Button asChild variant="ghost" size="sm" className="-ml-2">
          <Link href="/dashboard/settings"><ArrowLeft aria-hidden="true" />账户设置</Link>
        </Button>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold">信息节点</h1>
            <p className="mt-1 text-sm text-fg-60">接收外部程序上报的完整节点名称，生成可导入 SubBoost 的独立信息订阅。</p>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={loading || busy} onClick={refresh}><RefreshCw aria-hidden="true" />刷新状态</Button>
        </div>
        <p className="rounded-xl border border-ink/10 bg-ink/5 px-3 py-2 text-sm text-fg-70">信息节点仅供展示，选中后连接会失败。请将这些节点放在独立的手动选择组，并在自动测速、负载均衡和故障转移组中排除该订阅来源。</p>
        {loading && <p role="status" className="text-sm text-fg-60">正在加载信息节点…</p>}
        {!dialog && feedback}
      </header>

      {data && (
        <>
          <section aria-labelledby="information-sources-heading" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="information-sources-heading" className="text-lg font-semibold">信息来源</h2>
              <Button type="button" size="sm" disabled={busy} onClick={() => setActiveDialog({ kind: "source" })}><Plus aria-hidden="true" />新建来源</Button>
            </div>
            {sources.length === 0 && <p className="text-sm text-fg-60">尚无信息来源。创建来源以获取上报地址和凭据。</p>}
            {sources.map((source) => {
              const path = `/sources/${encodeURIComponent(source.id)}`;
              const endpoint = reportUrl(origin || window.location.origin, source.id);
              return (
                <InformationSourceCard
                  key={source.id}
                  source={source}
                  endpoint={endpoint}
                  busy={busy}
                  onCopy={(value) => void copy(value)}
                  onExample={() => setActiveDialog({ kind: "example", url: endpoint })}
                  onEdit={() => setActiveDialog({ kind: "source", source })}
                  onDelete={() => void remove(path, `删除来源「${source.name}」？`, "此来源的凭据和节点数据将一并删除。")}
                  onIssueToken={() => void issueToken(source, "sources")}
                  onRevokeToken={() => void remove(`${path}/token`, "撤销上报凭据？", "此来源的现有 Token 将立即失效，已上报的名称仍会保留。", "撤销")}
                  onOrderNode={(node, position) => void run(async () => {
                    await changeInformation(`${path}/nodes/${encodeURIComponent(node.id)}`, "PATCH", { position });
                  }, "已保存输出顺序。")}
                  onDeleteNode={(node) => void remove(`${path}/nodes/${encodeURIComponent(node.id)}`, `删除节点「${node.name}」？`, "节点会从输出中移除。如果采集器继续发送较新的样本，此节点会再次出现。")}
                  onCleanup={() => void cleanSource(path)}
                />
              );
            })}
          </section>

          <section aria-labelledby="information-subscriptions-heading" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="information-subscriptions-heading" className="text-lg font-semibold">信息订阅</h2>
              <Button type="button" size="sm" disabled={busy} onClick={() => setActiveDialog({ kind: "subscription" })}><Plus aria-hidden="true" />新建信息订阅</Button>
            </div>
            {subscriptions.length === 0 && <p className="text-sm text-fg-60">尚无信息订阅。</p>}
            {subscriptions.map((subscription) => {
              const path = `/subscriptions/${encodeURIComponent(subscription.id)}`;
              const links = linksById[subscription.id];
              return (
                <Card key={subscription.id} aria-label={subscription.name} role="region">
                  <CardHeader className="gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <CardTitle className="min-w-0 break-words text-base">{subscription.name}</CardTitle>
                      <Badge variant={subscription.hasToken ? "success" : "secondary"}>{subscription.hasToken ? "链接已启用" : "无可用链接"}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    {subscription.entries.length > 0 ? (
                      <ol className="list-inside list-decimal space-y-1 text-fg-70">
                        {subscription.entries.map((entry) => <li key={entryKey(entry)} className="break-words">{entryLabel(entry, sources)}</li>)}
                      </ol>
                    ) : <p className="text-fg-60">此订阅尚未加入任何来源或节点。</p>}
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => preview(subscription.id)}>预览订阅</Button>
                      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void issueToken(subscription, "subscriptions")}>{subscription.hasToken ? "轮换订阅链接" : "创建订阅链接"}</Button>
                      {links && subscription.hasToken && <Button type="button" size="sm" variant="outline" onClick={() => void copy(links.provider)}><Copy aria-hidden="true" />复制订阅链接</Button>}
                      {links && subscription.hasToken && <Button type="button" size="sm" variant="ghost" onClick={() => setActiveDialog({ kind: "links", links })}>查看所有格式链接</Button>}
                      {subscription.hasToken && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void remove(`${path}/token`, "撤销订阅链接？", "现有链接将立即失效。已保存的订阅配置仍会保留。", "撤销", () => forgetLinks(subscription.id))}>撤销订阅链接</Button>}
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setActiveDialog({ kind: "subscription", subscription })}>编辑信息订阅</Button>
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void remove(path, `删除信息订阅「${subscription.name}」？`, "订阅链接将立即失效。来源和节点数据仍会保留。", "删除", () => forgetLinks(subscription.id))}>删除信息订阅</Button>
                    </div>
                    {subscription.hasToken && !links && <p className="text-xs text-fg-50">完整链接在签发时显示。需要新链接时可轮换凭据。</p>}
                  </CardContent>
                </Card>
              );
            })}
          </section>
        </>
      )}

      {dialog?.kind === "source" && (
        <SourceForm initial={dialog.source} busy={busy} onClose={closeDialog} feedback={feedback} onSave={(settings) => run(async () => {
          const source = dialog.source;
          await changeInformation(source ? `/sources/${encodeURIComponent(source.id)}` : "/sources", source ? "PATCH" : "POST", settings);
          setActiveDialog();
        }, "已保存来源。")} />
      )}
      {dialog?.kind === "subscription" && (
        <SubscriptionForm initial={dialog.subscription} sources={sources} busy={busy} onClose={closeDialog} feedback={feedback} onSave={(settings) => run(async () => {
          const subscription = dialog.subscription;
          await changeInformation(subscription ? `/subscriptions/${encodeURIComponent(subscription.id)}` : "/subscriptions", subscription ? "PATCH" : "POST", settings);
          setActiveDialog();
        }, "已保存信息订阅。")} />
      )}
      {dialog?.kind === "example" && (
        <InformationDialog title="上报调用示例" description="将示例中的 Token 和节点数据替换为采集器自己的值。保留稳定节点 ID，并为每次采样填写 Unix 毫秒时间戳。" onClose={closeDialog}>
          <Example url={dialog.url} onCopy={(value) => void copy(value)} />
          {feedback}
        </InformationDialog>
      )}
      {dialog?.kind === "credential" && (
        <InformationDialog title="来源上报凭据" description="完整 Token 仅在签发时显示。请将它保存到采集程序的密钥配置中。" onClose={closeDialog}>
          <TextCopyField label="上报 Token" value={dialog.token} copyLabel="复制上报 Token" onCopy={(value) => void copy(value)} />
          {feedback}
        </InformationDialog>
      )}
      {dialog?.kind === "links" && (
        <InformationDialog title="信息订阅链接" description="在 SubBoost 中导入第一个链接。独立导入 Clash/Mihomo 客户端时可使用完整配置。持有链接即可访问，请妥善保存。" onClose={closeDialog}>
          <TextCopyField label="Clash/Mihomo 订阅链接" value={dialog.links.provider} copyLabel="复制订阅链接" onCopy={(value) => void copy(value)} />
          <TextCopyField label="独立 Clash/Mihomo 配置链接" value={dialog.links.config} copyLabel="复制配置链接" onCopy={(value) => void copy(value)} />
          <TextCopyField label="VLESS 兼容链接" value={dialog.links.vless} copyLabel="复制 VLESS 链接" onCopy={(value) => void copy(value)} />
          {feedback}
        </InformationDialog>
      )}
      {dialog?.kind === "preview" && (
        <InformationDialog title="订阅预览" description="这是当前的 Clash/Mihomo 节点输出。" onClose={closeDialog}>
          <Textarea aria-label="订阅 YAML" readOnly value={dialog.content} rows={12} className="font-mono text-xs" />
        </InformationDialog>
      )}
    </div>
  );
}
