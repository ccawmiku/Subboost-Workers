import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import SettingsPage from "../../../local/app/dashboard/settings/page";
import { AccountQuota } from "../../../local/src/components/account-quota";
import { quotaNumber } from "../../../local/src/lib/account-usage";

const h = vi.hoisted(() => ({
  state: [] as unknown[], i: 0, current: {} as object | null, fetchUser: vi.fn(),
  refresh: null as null | (() => void),
}));
vi.mock("react", async original => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const i = h.i++;
    if (!(i in h.state)) h.state[i] = initial;
    return [h.state[i], (next: unknown) => { h.state[i] = next; }];
  },
  useEffect: (fn: () => void) => fn(),
}));
vi.mock("@subboost/ui/store/user-store", () => ({ useUserStore: () => h }));
vi.mock("@local/components/api-key-settings", () => ({ ApiKeySettings: () => null }));
vi.mock("@local/components/source-tunnel-settings-card", () => ({ SourceTunnelSettingsCard: () => null }));
vi.mock("@subboost/ui/components/ui/button", () => ({
  Button: ({ onClick, children }: any) => { if (onClick) h.refresh = onClick; return children; },
}));
function render(Component: typeof AccountQuota) {
  h.i = 0;
  return renderToStaticMarkup(createElement(Component));
}
function createStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    dump: () => store,
  };
}
afterEach(() => { h.state = []; vi.unstubAllGlobals(); vi.useRealTimers(); });

it("loads account identity, quota and retry information and handles failed responses", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch",fetcher);
  Object.assign(h,{user:null});
  render(SettingsPage);
  expect(fetcher).not.toHaveBeenCalled();
  Object.assign(h,{user:{}});
  const meta = { cloudflareAccess:true,logoutUrl:"/cdn-cgi/access/logout",user:{email:"owner@example.test"} };
  const usage = { subscriptions:1, subscriptionLimit:50, nodeLimit:500,
    yamlFailures:[{name:"one"},{name:"two",lastError:"failure",nextRetryAt:"later"}] };
  fetcher.mockResolvedValueOnce(Response.json(usage)).mockResolvedValueOnce(Response.json(meta));
  render(SettingsPage);
  await vi.waitFor(()=>expect(h.state[0]).toEqual(usage));
  fetcher.mockResolvedValueOnce(new Response(null,{status:500})).mockResolvedValueOnce(new Response(null,{status:500}));
  const html = render(SettingsPage);
  expect(html).toContain("待安排");
  expect(html).toContain("owner@example.test");
  await vi.waitFor(()=>expect(h.state[0]).toBeNull());
  fetcher.mockResolvedValueOnce(Response.json(usage)).mockResolvedValueOnce(Response.json({}));
  render(SettingsPage);
  await vi.waitFor(()=>expect(h.state[1]).toEqual({cloudflareAccess:false,email:null,logoutUrl:null}));
  fetcher.mockRejectedValue(new Error("offline"));
  render(SettingsPage);
  await vi.waitFor(()=>expect(h.state[0]).toBeNull());
});

it("loads an account snapshot on mount, displays unavailable values and keeps stale data on errors",async () => {
  const storage = createStorage();
  vi.stubGlobal("localStorage", storage);
  const metrics = [null,0,99,240].map((value,i)=>({id:i,product:"Workers",name:"requests",unit:"count",value,limit:100,period:"day"}));
  const data = { status:"partial", day:"2026-12-13", fetchedAt:Date.now(), message:"partial", metrics:[...metrics,
    {id:4,product:"Workers",value:1200,limit:null,unit:"ms",note:"cpu"},
    {id:5,product:"D1",value:1000,limit:5e9,unit:"bytes",period:"storage"}] };
  let resolveFirst!: (value: Response) => void;
  const fetcher = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFirst = resolve; }))
    .mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(new Response(null,{status:503}))
    .mockResolvedValue(Response.json(data));
  vi.stubGlobal("fetch",fetcher);
  render(AccountQuota);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenLastCalledWith("/api/usage/account",{cache:"no-store"});
  h.refresh!();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(render(AccountQuota)).toContain("正在读取");
  resolveFirst(Response.json(data));
  await vi.waitFor(()=>expect(h.state[0]).toEqual(data));
  await vi.waitFor(()=>expect(h.state[1]).toBe(false));
  expect(storage.dump().get("subboost:account-quota-cache:v1")).toBe(JSON.stringify(data));
  const html = render(AccountQuota);
  expect(html).toContain("240.0%");
  expect(html).toContain("暂无数据");
  expect(html).toContain("partial");
  await vi.waitFor(()=>expect(h.state[1]).toBe(false));
  h.refresh!();
  await vi.waitFor(()=>expect(h.state[2]).toBe(true));
  expect(fetcher).toHaveBeenLastCalledWith("/api/usage/account?refresh=1",{cache:"no-store"});
  expect(render(AccountQuota)).toContain("读取失败");
  await vi.waitFor(()=>expect(h.state[1]).toBe(false));
  expect(quotaNumber(500,"bytes")).toBe("500 B");
  expect(quotaNumber(5e6,"bytes")).toBe("5.0 MB");
  expect(quotaNumber(5e6,"count")).toBe("5.0m");
  expect(quotaNumber(1.1,"gbs")).toContain("1.1");
});

it("reuses cached account quota within 30 minutes and refreshes when expired or forced", async () => {
  vi.useFakeTimers();
  const baseTime = new Date("2026-12-13T10:00:00Z").getTime();
  vi.setSystemTime(baseTime);
  const cached = {
    status: "ok", day: "2026-12-13", fetchedAt: baseTime - 29 * 60_000,
    metrics: [{ id: "w", product: "Workers", name: "requests", unit: "count", value: 12, limit: 100, period: "day" }],
  };
  const storage = createStorage({ "subboost:account-quota-cache:v1": JSON.stringify(cached) });
  const fetcher = vi.fn().mockResolvedValue(Response.json({ ...cached, fetchedAt: baseTime + 2 * 60_000 }));
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("fetch", fetcher);

  render(AccountQuota);
  expect(h.state[0]).toEqual(cached);
  expect(fetcher).not.toHaveBeenCalled();

  h.refresh!();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith("/api/usage/account?refresh=1", { cache: "no-store" }));

  vi.setSystemTime(baseTime + 2 * 60_000);
  storage.setItem("subboost:account-quota-cache:v1", JSON.stringify({ ...cached, fetchedAt: baseTime - 29 * 60_000 }));
  fetcher.mockClear();
  render(AccountQuota);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith("/api/usage/account", { cache: "no-store" }));

  storage.setItem("subboost:account-quota-cache:v1", "{bad-json");
  fetcher.mockClear();
  render(AccountQuota);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith("/api/usage/account", { cache: "no-store" }));

  storage.setItem("subboost:account-quota-cache:v1", JSON.stringify({ nope: true }));
  fetcher.mockClear();
  render(AccountQuota);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledWith("/api/usage/account", { cache: "no-store" }));
});
