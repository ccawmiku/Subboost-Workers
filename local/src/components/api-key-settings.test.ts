import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  index: 0,
  values: {} as Record<number, unknown>,
  setters: [] as ReturnType<typeof vi.fn>[],
  effects: [] as Array<() => void>,
  buttons: [] as any[],
  inputs: [] as any[],
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = state.index++;
    const set = vi.fn();
    state.setters[index] = set;
    return [index in state.values ? state.values[index] : initial, set];
  },
  useEffect: (effect: () => void) => {
    state.effects.push(effect);
  },
  useCallback: (callback: unknown) => callback,
}));
vi.mock("@subboost/ui/components/ui/button", () => ({
  Button: (props: any) => {
    state.buttons.push(props);
    return React.createElement("button", null, props.children);
  },
}));
vi.mock("@subboost/ui/components/ui/input", () => ({
  Input: (props: any) => {
    state.inputs.push(props);
    return null;
  },
}));
import { ApiKeySettings } from "./api-key-settings";

const metadata = { id: "key-1", name: "Assistant", prefix: "sbk_example", permission: "mcp-read", expiresAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null };
const response = (body: unknown, ok = true) => ({ ok, json: async () => body });
function render(values: Record<number, unknown> = {}, active = true) {
  state.index = 0;
  state.values = values;
  state.setters = [];
  state.effects = [];
  state.buttons = [];
  state.inputs = [];
  const tree = ApiKeySettings({ active });
  return { tree, html: renderToStaticMarkup(tree) };
}
function elements(value: any): any[] {
  if (!React.isValidElement(value)) return [];
  const element = value as React.ReactElement<{ children?: React.ReactNode }>;
  return [element, ...React.Children.toArray(element.props.children).flatMap(elements)];
}

describe("API Key account controls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads metadata for a signed-in account and clears secrets when inactive", async () => {
    const fetcher = vi.fn().mockResolvedValue(response({ keys: [metadata] }));
    vi.stubGlobal("fetch", fetcher);
    render();
    state.effects[0]();
    await vi.waitFor(() => expect(state.setters[0]).toHaveBeenCalledWith([metadata]));
    render({}, false);
    state.effects[0]();
    expect(state.setters[4]).toHaveBeenCalledWith("");
    expect(state.buttons.find((button) => button.children === "创建 MCP 令牌").disabled).toBe(true);
    fetcher.mockRejectedValueOnce(new Error("offline"));
    render();
    state.effects[0]();
    await vi.waitFor(() => expect(state.setters[6]).toHaveBeenCalledWith(expect.stringContaining("加载")));
  });

  it("creates a scoped expiring key, shows it once, and refreshes metadata", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ key: "test-only-secret" })).mockResolvedValueOnce(response({ keys: [metadata] }));
    vi.stubGlobal("fetch", fetcher);
    const { tree } = render({ 1: "Assistant", 2: "mcp-read", 3: "30" });
    state.inputs[0].onChange({ target: { value: "New name" } });
    expect(state.setters[1]).toHaveBeenCalledWith("New name");
    const selects = elements(tree).filter((element) => element.type === "select");
    selects[0].props.onChange({ target: { value: "7" } });
    expect(state.setters[3]).toHaveBeenCalledWith("7");
    selects[1].props.onChange({ target: { value: "mcp-edit" } });
    expect(state.setters[2]).toHaveBeenCalledWith("mcp-edit");
    state.buttons.find((button) => button.children === "创建 MCP 令牌").onClick();
    await vi.waitFor(() => expect(state.setters[5]).toHaveBeenLastCalledWith(false));
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ name: "Assistant", permission: "mcp-read", expiresInDays: 30 });
    expect(state.setters[4]).toHaveBeenCalledWith("test-only-secret");
    expect(state.setters[0]).toHaveBeenCalledWith([metadata]);
  });

  it("copies and hides the one-time secret and reports clipboard errors", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { html } = render({
      0: [metadata, { ...metadata, id: "second", permission: "mcp-edit" }, { ...metadata, id: "third", permission: "mcp" }, { ...metadata, id: "fourth", permission: "write" }],
      4: "test-only-secret",
      6: "visible error",
    });
    expect(html).toContain("只读 · 脱敏");
    expect(html).toContain("脱敏读写");
    expect(html).toContain("完整权限");
    expect(html).toContain("旧密钥 · 已停用");
    expect(html).toContain("visible error");
    state.buttons.find((button) => button.children === "复制密钥").onClick();
    await vi.waitFor(() => expect(state.setters[7]).toHaveBeenCalledWith(true));
    state.buttons.find((button) => button.children === "已保存，隐藏").onClick();
    expect(state.setters[4]).toHaveBeenCalledWith("");
    writeText.mockRejectedValueOnce(new Error("denied"));
    state.buttons.find((button) => button.children === "复制密钥").onClick();
    await vi.waitFor(() => expect(state.setters[6]).toHaveBeenCalledWith(expect.stringContaining("复制失败")));
    render({ 4: "test-only-secret", 7: true });
    expect(state.buttons.some((button) => button.children === "已复制")).toBe(true);
  });

  it("revokes single or all keys, removes transient secrets, and handles failures", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({})).mockResolvedValueOnce(response({ keys: [] }));
    vi.stubGlobal("fetch", fetcher);
    render({ 0: [metadata], 4: "test-only-secret" });
    state.buttons.find((button) => button.children === "撤销").onClick();
    await vi.waitFor(() => expect(state.setters[5]).toHaveBeenLastCalledWith(false));
    expect(fetcher.mock.calls[0]).toEqual(["/api/settings/api-keys/key-1", { method: "DELETE" }]);
    expect(state.setters[4]).toHaveBeenCalledWith("");

    fetcher.mockResolvedValueOnce(response({})).mockResolvedValueOnce(response({ keys: [] }));
    render({ 0: [metadata], 4: "test-only-secret" });
    state.buttons.find((button) => button.children === "全部撤销").onClick();
    await vi.waitFor(() => expect(state.setters[5]).toHaveBeenLastCalledWith(false));
    expect(fetcher.mock.calls[2]).toEqual(["/api/settings/api-keys", { method: "DELETE" }]);

    fetcher.mockResolvedValueOnce(response({}, false));
    render({ 0: [metadata] });
    state.buttons.find((button) => button.children === "全部撤销").onClick();
    await vi.waitFor(() => expect(state.setters[6]).toHaveBeenCalledWith(expect.stringContaining("撤销失败")));

    fetcher.mockResolvedValueOnce(response({}, false));
    render({ 0: [metadata] });
    state.buttons.find((button) => button.children === "撤销").onClick();
    await vi.waitFor(() => expect(state.setters[6]).toHaveBeenCalledWith(expect.stringContaining("撤销失败")));

    fetcher.mockResolvedValueOnce(response({ error: "name rejected" }, false));
    render({ 1: "AI" });
    state.buttons.find((button) => button.children === "创建 MCP 令牌").onClick();
    await vi.waitFor(() => expect(state.setters[6]).toHaveBeenCalledWith("name rejected"));
  });
});
