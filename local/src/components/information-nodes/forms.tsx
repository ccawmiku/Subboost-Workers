"use client";

import * as React from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Button } from "@subboost/ui/components/ui/button";
import { IconButton } from "@subboost/ui/components/ui/icon-button";
import { Input } from "@subboost/ui/components/ui/input";
import { Label } from "@subboost/ui/components/ui/label";
import { SwitchField } from "@subboost/ui/components/ui/switch-field";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@subboost/ui/components/ui/dialog";
import type { InformationEntry, InformationSource, SourceSettings, SubscriptionSettings } from "./api";

type FormActions = { busy: boolean; onClose: () => void; feedback: React.ReactNode };

export function InformationDialog({ title, description, onClose, children }: {
  title: string;
  description: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function SourceForm({ initial, busy, onClose, onSave, feedback }: FormActions & {
  initial?: SourceSettings;
  onSave: (value: SourceSettings) => Promise<void>;
}) {
  const [name, setName] = React.useState(initial?.name ?? "");
  const [note, setNote] = React.useState(initial?.note ?? "");
  const [enabled, setEnabled] = React.useState(initial?.enabled ?? true);
  const [hours, setHours] = React.useState(String((initial?.ttlSeconds ?? 43200) / 3600));
  return (
    <InformationDialog title={initial ? "编辑来源" : "新建来源"} description="每个来源拥有独立上报凭据，可上报多个信息节点。" onClose={onClose}>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        void onSave({ name: name.trim(), note: note.trim(), enabled, ttlSeconds: Math.round(Number(hours) * 3600) });
      }}>
        <div className="space-y-1.5">
          <Label htmlFor="information-source-name">来源名称</Label>
          <Input id="information-source-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={240} required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="information-source-note">备注</Label>
          <Input id="information-source-note" value={note} onChange={(event) => setNote(event.target.value)} maxLength={1000} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="information-source-ttl">过期阈值（小时）</Label>
          <Input id="information-source-ttl" type="number" min={0.0833} max={720} step="any" value={hours} onChange={(event) => setHours(event.target.value)} required />
          <p className="text-xs text-fg-60">可设置 5 分钟至 30 天。过期时保留最后一次上报的名称。</p>
        </div>
        <SwitchField label="启用来源" checked={enabled} onCheckedChange={setEnabled} disabled={busy} />
        {feedback}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy || !name.trim() || Array.from(name.trim()).length > 120 || Array.from(note.trim()).length > 500}>
            {initial ? "保存来源" : "创建来源"}
          </Button>
        </DialogFooter>
      </form>
    </InformationDialog>
  );
}

export function entryKey(entry: InformationEntry) {
  return entry.nodeId === undefined ? entry.sourceId : `${entry.sourceId}/${entry.nodeId}`;
}

export function entryLabel(entry: InformationEntry, sources: InformationSource[]) {
  const source = sources.find((item) => item.id === entry.sourceId);
  if (entry.nodeId === undefined) return source?.name ?? entry.sourceId;
  const node = source?.nodes.find((item) => item.id === entry.nodeId);
  return `${source?.name ?? entry.sourceId} · ${node?.name ?? entry.nodeId}`;
}

export function SubscriptionForm({ initial, sources, busy, onClose, onSave, feedback }: FormActions & {
  initial?: SubscriptionSettings;
  sources: InformationSource[];
  onSave: (value: SubscriptionSettings) => Promise<void>;
}) {
  const [name, setName] = React.useState(initial?.name ?? "");
  const [markStale, setMarkStale] = React.useState(initial?.markStale ?? false);
  const [entries, setEntries] = React.useState<InformationEntry[]>(initial?.entries ?? []);
  const [selected, setSelected] = React.useState("");
  const entryOptions = sources.flatMap(({ id, nodes }) => [
    { sourceId: id },
    ...nodes.map((node) => ({ sourceId: id, nodeId: node.id })),
  ]);
  const currentChoice = entryOptions.find((entry) => entryKey(entry) === selected);
  const isIncluded = new Set(entries.map(entryKey));

  function moveEntry(index: number, destination: number) {
    setEntries((current) => {
      const next = [...current];
      const [entry] = next.splice(index, 1);
      next.splice(destination, 0, entry);
      return next;
    });
  }

  return (
    <InformationDialog title={initial ? "编辑信息订阅" : "新建信息订阅"} description="可整组加入来源，也可单独加入节点。按下方顺序输出，重复节点采用第一次出现的位置。" onClose={onClose}>
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        void onSave({ name: name.trim(), markStale, entries });
      }}>
        <div className="space-y-1.5">
          <Label htmlFor="information-subscription-name">信息订阅名称</Label>
          <Input id="information-subscription-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={240} required />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="information-subscription-entry">加入来源或节点</Label>
          <div className="flex items-center gap-2">
            <select
              id="information-subscription-entry"
              className="h-10 min-w-0 flex-1 rounded-xl border border-field-border bg-field px-3 text-sm text-fg"
              value={selected}
              onChange={(event) => setSelected(event.target.value)}
            >
              <option value="">选择来源或节点</option>
              {entryOptions.map((entry) => (
                <option key={entryKey(entry)} value={entryKey(entry)} disabled={isIncluded.has(entryKey(entry))}>
                  {entryLabel(entry, sources)}
                </option>
              ))}
            </select>
            <Button type="button" variant="outline" disabled={busy || !currentChoice || isIncluded.has(selected) || entries.length >= 80} onClick={() => {
              if (!currentChoice) return;
              setEntries((current) => [...current, currentChoice]);
              setSelected("");
            }}>
              <Plus aria-hidden="true" />加入选项
            </Button>
          </div>
        </div>
        {entries.length > 0 && (
          <ol className="space-y-1">
            {entries.map((entry, index) => {
              const label = entryLabel(entry, sources);
              return (
                <li key={entryKey(entry)} className="flex items-center justify-between gap-2 rounded-lg border border-ink/10 px-2 py-1">
                  <span className="min-w-0 break-words text-sm">{label}</span>
                  <div className="flex shrink-0 items-center">
                    <IconButton variant="ghost" label={`上移 ${label}`} disabled={busy || index === 0} onClick={() => moveEntry(index, index - 1)}><ArrowUp aria-hidden="true" /></IconButton>
                    <IconButton variant="ghost" label={`下移 ${label}`} disabled={busy || index === entries.length - 1} onClick={() => moveEntry(index, index + 1)}><ArrowDown aria-hidden="true" /></IconButton>
                    <IconButton variant="ghost" label={`移除 ${label}`} disabled={busy} onClick={() => setEntries((current) => current.filter((item) => entryKey(item) !== entryKey(entry)))}><Trash2 aria-hidden="true" /></IconButton>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        <SwitchField label="在输出名称中标记过期" checked={markStale} onCheckedChange={setMarkStale} disabled={busy} />
        {feedback}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
          <Button type="submit" disabled={busy || !name.trim() || Array.from(name.trim()).length > 120}>
            {initial ? "保存信息订阅" : "创建信息订阅"}
          </Button>
        </DialogFooter>
      </form>
    </InformationDialog>
  );
}
