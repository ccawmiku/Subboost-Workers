"use client";

import * as React from "react";
import type { EditingSubscriptionLoaderOptions } from "./editing-subscription-types";
import { useConfigStore } from "@subboost/ui/store/config-store";
import { initialState } from "@subboost/ui/store/config-store/definitions";
import { captureAuthConfigHandoff } from "@subboost/ui/store/config-store/auth-handoff";
import { toast } from "@subboost/ui/components/ui/toaster";
import { markDraftSaved } from "./unsaved-prompt";
import { hydrateSubscriptionEditor } from "./subscription-editor-state";

export function useEditingSubscriptionLoader({
  editSubscriptionId,
  hasEditingSubscription = false,
  userId,
  authChecked = true,
  loadSubscription,
  loginHref = "/login",
  setCopied,
  setEditingSubscription,
  setStoreSources,
  setSubscriptionName,
  setSubscriptionUrl,
}: EditingSubscriptionLoaderOptions): boolean {
  const [isLoadingEditingSubscription, setIsLoadingEditingSubscription] = React.useState(false);
  const previousEditId = React.useRef<string | null>(null);

  // 编辑状态以网址为准：网址没有 editSubscriptionId 时，丢弃其它页面留下的编辑记录，
  // 让保存走新建，同时保留当前配置（例如刚从模板库应用的模板）。
  // 同一页面内退出编辑由下方加载逻辑处理，那里会一并重置配置。
  React.useEffect(() => {
    if (editSubscriptionId || !hasEditingSubscription || previousEditId.current) return;
    setEditingSubscription(null);
    setSubscriptionName("");
    setSubscriptionUrl("");
    setCopied(false);
  }, [
    editSubscriptionId,
    hasEditingSubscription,
    setCopied,
    setEditingSubscription,
    setSubscriptionName,
    setSubscriptionUrl,
  ]);

  // 从“我的订阅”跳转回来时，加载订阅详情到首页编辑器
  React.useEffect(() => {
    if (!editSubscriptionId) {
      if (previousEditId.current) {
        useConfigStore.getState().reset();
        useConfigStore.getState().generateConfig();
        setEditingSubscription(null);
        setSubscriptionName("");
        setSubscriptionUrl("");
        setCopied(false);
      }
      previousEditId.current = null;
      setIsLoadingEditingSubscription(false);
      return;
    }
    if (!authChecked) return;
    previousEditId.current = editSubscriptionId;

    let cancelled = false;
    let revision = useConfigStore.getState().draftRevision;
    const isCurrent = () => !cancelled && useConfigStore.getState().draftRevision === revision;
    const run = async () => {
      setIsLoadingEditingSubscription(true);
      try {
        if (!loadSubscription) {
          throw new Error("当前应用未配置订阅加载接口");
        }
        const res = await loadSubscription(editSubscriptionId);
        if (!isCurrent()) return;
        if (res.status === 401) {
          captureAuthConfigHandoff(useConfigStore.getState());
          window.location.href = loginHref;
          return;
        }

        const data = (await res.json()) as unknown;
        if (!isCurrent()) return;
        if (!res.ok) {
          const err = (data as { error?: string })?.error || "加载订阅失败";
          throw new Error(err);
        }

        const sub = (data as { subscription?: any })?.subscription;
        if (!sub?.id || !sub?.token) {
          throw new Error("订阅数据不完整");
        }

        const editor = hydrateSubscriptionEditor(sub, () => {
          toast({
            title: "节点来源信息缺失",
            description: "该订阅包含多条订阅链接，但当前记录未标明每个节点来自哪条链接。建议分别点击每条订阅右侧 ✅ 重新导入一次，以建立正确的替换关系。",
            variant: "warning",
          });
        });
        const cfg = sub.config && typeof sub.config === "object" ? sub.config : {};
        useConfigStore.getState().reset();
        revision = useConfigStore.getState().draftRevision;
        if (editor.sources !== initialState.sources) setStoreSources(editor.sources);
        useConfigStore.setState((state) => ({
          ...state,
          ...editor,
          ruleOrder: editor.ruleOrder === initialState.ruleOrder ? state.ruleOrder : editor.ruleOrder,
          proxyGroupOrder: editor.proxyGroupOrder === initialState.proxyGroupOrder ? state.proxyGroupOrder : editor.proxyGroupOrder,
          draftRevision: revision,
        }));

        useConfigStore.getState().generateConfig();

        if (!cancelled) {
          const autoUpdateInterval =
            typeof sub.autoUpdateInterval === "number" &&
            Number.isFinite(sub.autoUpdateInterval) &&
            sub.autoUpdateInterval > 0
              ? Math.round(sub.autoUpdateInterval)
              : null;
          setEditingSubscription({
            id: sub.id,
            ...(typeof sub.updatedAt === "string" ? { updatedAt: sub.updatedAt } : {}),
            token: sub.token,
            name: sub.name || "未命名订阅",
            autoUpdateInterval,
            smartNodeMatchingEnabled: (cfg as any).smartNodeMatchingEnabled !== false,
          });
          markDraftSaved();
          setSubscriptionName(sub.name || "");
          setSubscriptionUrl("");
          setCopied(false);
        }
      } finally {
        if (!cancelled) setIsLoadingEditingSubscription(false);
      }
    };

    run().catch((e) => {
      if (isCurrent()) {
        console.error(e);
        toast({
          title: e instanceof Error ? e.message : "加载订阅失败",
          variant: "destructive",
        });
        setEditingSubscription(null);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [authChecked, userId, editSubscriptionId, loadSubscription, loginHref, setCopied, setEditingSubscription, setStoreSources, setSubscriptionName, setSubscriptionUrl]);

  return isLoadingEditingSubscription;
}
