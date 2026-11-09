"use client";

import * as React from "react";
import { Button } from "@subboost/ui/components/ui/button";
import { FormField } from "@subboost/ui/components/ui/form-field";
import { Input } from "@subboost/ui/components/ui/input";
import { SwitchField } from "@subboost/ui/components/ui/switch-field";
import { useConfigStore } from "@subboost/ui/store/config-store";

export function HealthCheckSettings() {
  const { testInterval, setTestInterval, sharedHealthChecks, setSharedHealthChecks } = useConfigStore();
  const [draft, setDraft] = React.useState(String(testInterval));
  React.useEffect(() => setDraft(String(testInterval)), [testInterval]);
  const valid = /^\d+$/.test(draft.trim()) && Number.isSafeInteger(Number(draft));
  return (
    <div className="space-y-3 rounded-xl border border-ink/10 p-3">
      <FormField label="全局检测间隔（秒）" description="未单独设置间隔的代理组沿用此值；0 表示关闭定时检测。"
        error={valid ? undefined : "请输入大于或等于 0 的整数秒数"}>
        <div className="flex gap-2">
          <Input value={draft} onChange={(event) => setDraft(event.target.value)} inputMode="numeric" className="h-8 text-xs" />
          <Button variant="outline" size="sm" disabled={!valid || Number(draft) === testInterval}
            onClick={() => setTestInterval(Number(draft))}>保存</Button>
        </div>
      </FormField>
      <SwitchField label="共享健康检查（全局）" checked={sharedHealthChecks}
        onCheckedChange={setSharedHealthChecks} appearance="plain" density="compact"
        description="仅合并成员、检测地址和间隔等设置完全相同的自动选择组，减少重复检测。" />
    </div>
  );
}
