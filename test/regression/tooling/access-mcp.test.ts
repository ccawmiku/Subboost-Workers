import { afterEach, expect, it, vi } from "vitest";
import { invokeTool } from "../../../local/scripts/mcp-client.mjs";

const config = vi.hoisted(() => ({routes:[{custom_domain:true,pattern:"test.example"}]}));
vi.mock("../../../local/scripts/read-jsonc.mjs",()=>({readJsoncFile:()=>config}));
const argv = process.argv;
afterEach(()=>{ process.argv=argv; vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });

it("handles tool results and fails closed on transport and protocol errors",async()=>{
  const fetcher = vi.fn();
  vi.stubGlobal("fetch",fetcher);
  for (const body of [{},{result:{isError:true}}]) {
    fetcher.mockResolvedValueOnce(Response.json(body));
    await expect(invokeTool("https://test.example",{},"ping")).rejects.toThrow("operation failed");
  }
  fetcher.mockResolvedValueOnce(new Response(null,{status:401}));
  await expect(invokeTool("https://test.example",{},"ping")).rejects.toThrow("401");
  fetcher.mockResolvedValueOnce(Response.json({result:{content:[{text:'{"status":200}'}]}}));
  expect(await invokeTool("https://test.example",{},"list_subscriptions",{})).toEqual({status:200});
});

async function check(args:string[],mode:string) {
  process.argv=["node","access",...args];
  let applied=false;
  const fetcher=vi.fn(async (url:string,options:RequestInit)=>{
    const login=()=>new Response(null,{status:302,headers:{location:"https://team.cloudflareaccess.com/login"}});
    if (url.includes("api.cloudflare.com")) {
      if (mode==="api-error") return new Response(null,{status:403});
      if (mode==="reject") return Response.json({success:false});
      applied=true;
      return Response.json({success:true,result:mode==="no-id"?{}:{id:"created"}});
    }
    if (!url.endsWith("/mcp")) return mode==="exposed"?new Response():login();
    if (mode==="bad" || (applied && mode==="rollback")) return new Response();
    if (mode==="ok" || (applied && mode==="apply")) return new Response(null,{status:401,headers:{"www-authenticate":"Bearer SubBoost"}});
    return login();
  });
  vi.stubGlobal("fetch",fetcher);
  vi.stubGlobal("setTimeout",(callback:()=>void)=>callback());
  vi.spyOn(console,"log").mockImplementation(()=>{});
  await import("../../../local/scripts/access-mcp.mjs");
  return fetcher;
}
it.each(["ok","plan","apply"])("validates protected routes for %s",async mode=>{
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID","a".repeat(32)); vi.stubEnv("CF_ACCESS_CONFIG_TOKEN","test");
  const calls=await check(mode==="apply"?["test","--apply"]:["test"],mode);
  expect(calls.mock.calls.filter(([,opts])=>opts.method==="POST").length).toBe(mode==="apply"?3:1);
});
it.each(["bad","exposed","rollback","reject","no-id","api-error","missing","args"])("rejects unsafe deployment %s",async mode=>{
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID","a".repeat(32)); vi.stubEnv("CF_ACCESS_CONFIG_TOKEN",mode==="missing"?"":"test");
  await expect(check(mode==="args"?[]:["test","--apply"],mode)).rejects.toThrow();
  if(mode==="rollback") expect(vi.mocked(fetch).mock.calls.at(-1)?.[1]?.method).toBe("DELETE");
});
