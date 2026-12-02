"use client";

import * as React from "react";
import { Copy, FileCode2 } from "lucide-react";
import { Badge } from "@subboost/ui/components/ui/badge";
import { Button } from "@subboost/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@subboost/ui/components/ui/card";
import { Input } from "@subboost/ui/components/ui/input";
import { Label } from "@subboost/ui/components/ui/label";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@subboost/ui/components/ui/table";
import { formatReportStatus, formatReportTime, type InformationNode, type InformationSource } from "./api";

function NodeOrder({ node, busy, onSave }: { node: InformationNode; busy: boolean; onSave: (position: number) => void }) {
  const orderId = React.useId();
  const [position, setPosition] = React.useState(String(node.position));

  return (
    <form className="flex items-center gap-2" onSubmit={(event) => {
      event.preventDefault();
      onSave(Number(position));
    }}>
      <Label className="sr-only" htmlFor={orderId}>{node.id} 的输出顺序</Label>
      <Input id={orderId} className="h-8 w-20 px-2" type="number" min={0} max={9999} step={1} value={position} required
        onChange={(event) => setPosition(event.target.value)} disabled={busy} />
      <Button type="submit" size="sm" variant="outline" disabled={busy || !position || Number(position) === node.position}>保存顺序</Button>
    </form>
  );
}

export function InformationSourceCard({ source, endpoint, busy, onCopy, onExample, onEdit, onDelete, onIssueToken, onRevokeToken, onOrderNode, onDeleteNode, onCleanup }: {
  source: InformationSource;
  endpoint: string;
  busy: boolean;
  onCopy: (value: string) => void;
  onExample: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onIssueToken: () => void;
  onRevokeToken: () => void;
  onOrderNode: (node: InformationNode, position: number) => void;
  onDeleteNode: (node: InformationNode) => void;
  onCleanup: () => void;
}) {
  const titleId = React.useId();
  return (
    <Card aria-labelledby={titleId} role="region">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CardTitle id={titleId} className="min-w-0 break-words text-base">{source.name}</CardTitle>
            <Badge variant={source.enabled ? "success" : "secondary"}>{source.enabled ? "已启用" : "已禁用"}</Badge>
            <Badge variant={source.hasToken ? "outline" : "secondary"}>{source.hasToken ? "凭据已配置" : "无上报凭据"}</Badge>
          </div>
          <div className="flex flex-wrap gap-1">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onEdit}>编辑来源</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} title="清理已删除并超过 48 小时的记录" onClick={onCleanup}>清理删除记录</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onDelete}>删除来源</Button>
          </div>
        </div>
        {source.note && <p className="whitespace-pre-wrap break-words text-sm text-fg-60">{source.note}</p>}
        <dl className="grid gap-2 text-xs text-fg-60 sm:grid-cols-2">
          <div><dt className="inline">最近上报 </dt><dd className="inline">{formatReportTime(source.lastReportAt)}</dd></div>
          <div><dt className="inline">状态 </dt><dd className="inline">{formatReportStatus(source.lastReportStatus)}</dd></div>
          <div><dt className="inline">最近成功 </dt><dd className="inline">{formatReportTime(source.lastSuccessAt)}</dd></div>
          <div><dt className="inline">过期阈值 </dt><dd className="inline">{source.ttlSeconds < 3600
            ? `${(source.ttlSeconds / 60).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 分钟`
            : `${(source.ttlSeconds / 3600).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 小时`}</dd></div>
        </dl>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <code aria-label="上报地址" className="block break-all rounded-lg bg-ink/5 p-2 text-xs text-fg-70">{endpoint}</code>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => onCopy(endpoint)}><Copy aria-hidden="true" />复制上报地址</Button>
            <Button type="button" size="sm" variant="outline" onClick={onExample}><FileCode2 aria-hidden="true" />调用示例</Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onIssueToken}>{source.hasToken ? "轮换上报凭据" : "创建上报凭据"}</Button>
            {source.hasToken && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onRevokeToken}>撤销上报凭据</Button>}
          </div>
        </div>
        {source.nodes.length > 0 ? (
          <TableContainer className="rounded-lg border border-ink/10">
            <Table aria-label={`${source.name}的信息节点`} className="table-fixed">
              <TableHeader className="hidden lg:table-header-group">
                <TableRow>
                  <TableHead className="w-[35%]">节点名称</TableHead>
                  <TableHead>最近上报</TableHead>
                  <TableHead>数据状态</TableHead>
                  <TableHead className="w-44">输出顺序</TableHead>
                  <TableHead className="w-24">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="block lg:table-row-group">
                {source.nodes.map((node) => (
                  <TableRow key={node.id} className="grid grid-cols-2 p-3 lg:table-row lg:p-0">
                    <TableCell className="col-span-2 min-w-0 break-words p-1 lg:p-4">
                      <p className="whitespace-pre-wrap font-medium text-fg">{node.name}</p>
                      <p className="text-xs text-fg-50">{node.id}</p>
                    </TableCell>
                    <TableCell className="min-w-0 p-1 text-xs lg:p-4" title={`首次创建 ${formatReportTime(node.createdAt)}，最近状态变化 ${formatReportTime(node.statusChangedAt)}`}>
                      <span className="block text-fg-60 lg:hidden">最近上报</span>{formatReportTime(node.reportedAt)}
                    </TableCell>
                    <TableCell className="min-w-0 p-1 lg:p-4">
                      <Badge variant={node.stale ? "warning" : "success"}>{node.stale ? "过期" : "有效"}</Badge>
                    </TableCell>
                    <TableCell className="col-span-2 p-1 lg:p-4">
                      <span className="mb-1 block text-xs text-fg-60 lg:hidden">输出顺序</span>
                      <NodeOrder key={node.position} node={node} busy={busy} onSave={(position) => onOrderNode(node, position)} />
                    </TableCell>
                    <TableCell className="col-span-2 p-1 lg:p-4">
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onDeleteNode(node)}>删除节点</Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        ) : <p className="text-sm text-fg-60">此来源尚无节点。请使用来源凭据发送首次上报。</p>}
      </CardContent>
    </Card>
  );
}
