import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ draft: "60", setter: vi.fn(), effect: undefined as (() => void) | undefined,
  input: undefined as any, button: undefined as any, toggle: undefined as any, save: vi.fn(), share: vi.fn() }));
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useState: () => [mock.draft, mock.setter], useEffect: (effect: () => void) => { mock.effect = effect; } }));
vi.mock("@subboost/ui/store/config-store", () => ({ useConfigStore: () => ({ testInterval: 300, setTestInterval: mock.save, sharedHealthChecks: true, setSharedHealthChecks: mock.share }) }));
vi.mock("@subboost/ui/components/ui/button", () => ({ Button: (props: any) => { mock.button = props; return null; } }));
vi.mock("@subboost/ui/components/ui/input", () => ({ Input: (props: any) => { mock.input = props; return null; } }));
vi.mock("@subboost/ui/components/ui/switch-field", () => ({ SwitchField: (props: any) => { mock.toggle = props; return null; } }));
import { HealthCheckSettings } from "./health-check-settings";
describe("global health settings", () => {
  it("saves a valid interval and keeps the shared switch explicitly global", () => {
    mock.draft = "60"; renderToStaticMarkup(React.createElement(HealthCheckSettings)); mock.effect?.();
    expect(mock.setter).toHaveBeenCalledWith("300");
    mock.input.onChange({ target: { value: "30" } }); expect(mock.setter).toHaveBeenCalledWith("30");
    mock.button.onClick(); expect(mock.save).toHaveBeenCalledWith(60);
    mock.toggle.onCheckedChange(false); expect(mock.share).toHaveBeenCalledWith(false);
    expect(mock.toggle.label).toContain("全局");
    for (const value of ["-1", "1.5", "", "x", "9007199254740992", "300"]) {
      mock.draft = value; renderToStaticMarkup(React.createElement(HealthCheckSettings)); expect(mock.button.disabled).toBe(true);
    }
  });
});
