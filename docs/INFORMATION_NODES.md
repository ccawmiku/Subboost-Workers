# 信息节点

信息来源用 HTTP POST 提交已生成的完整名称。Worker 验证来源凭据并将最新状态保存到现有 D1。独立订阅按选定的来源、节点和顺序读取 D1。把它的 Provider 链接粘贴到原有订阅编辑器的 URL 来源中，之后沿用手动刷新和自动刷新。上报保留已配置的订阅刷新间隔，不发 Queue 消息，也不重建现有订阅。

## 创建与使用

1. 登录后，从主导航或移动端底部导航打开「信息节点」，创建来源，设置备注和有效期，再生成来源 Token。独立程序使用独立来源。
2. 在采集程序中配置上报地址和 Token，提交一批模拟名称，确认页面上的最近成功上报时间。
3. 创建信息订阅，按顺序选择整个来源或指定节点。单个来源内用节点顺序值排序。预览后生成订阅凭据并复制链接。管理页只在签发时返回明文 Token。
4. 将 Provider 链接作为普通 URL 来源导入，使用原有节点管理选择节点，再将节点加入手动选择组。建议将信息节点与真实节点放在不同的手动组，避免把展示节点或包含它的手动组用作实际流量目标。Mihomo 测速失败属于预期。
5. 轮换读凭据后，把客户端及普通 URL 来源里的旧链接更新为新链接。来源 Token 轮换后更新采集器配置即可。

同一订阅重复选中相同稳定身份时保留第一次出现的位置。不同节点的输出名称碰撞时，后续条目添加稳定 UUID 后缀，D1 保留原始名称。启用过期标记后，过期输出名称追加 `[已过期]`。关闭来源会从聚合输出排除其节点。刷新后，原有订阅会清除已不在来源中的引用。再次启用来源时，可按需重新将节点加入策略组。

| 格式 | 用途 |
| --- | --- |
| `provider` | JSON 形式的 YAML 1.2，由 `proxies` 组成。用于 SubBoost 普通导入和支持 VLESS 的 Clash/Mihomo provider。 |
| `config` | 单独的 Mihomo 配置，含手动展示组和 `MATCH,REJECT`。 |
| `vless` | Base64 封装的 VLESS URI 列表，供支持旧订阅格式的客户端读取。 |

所有新展示节点使用保留 DNS 后缀 `.invalid` 下的固定占位主机、TLS WebSocket 和稳定 UUID。报告程序只能提交 ID、名称、采样时间。Worker 的 `/information-only/*` 路径对包括 WebSocket 和测速在内的请求返回 HTTP 410，没有代理服务。核心生成器识别新展示形状及旧版占位形状，自动类型策略组排除这些节点。原版支持的手动组仍能显式引用展示节点。较旧的 Clash 版本可能无法解析 VLESS。

## v1 上报 API

`POST /api/information/v1/report/{sourceId}`

发送 `Authorization: Bearer <来源 Token>` 和 `Content-Type: application/json`。来源 ID 为管理页生成的 UUID。必须提供 `nodes` 数组，长度 1–20。每项字段如下。

| 字段 | 格式 |
| --- | --- |
| `id` | 1–64 个 ASCII 字母、数字、连字符和下划线，首字符为字母或数字。ID 区分大小写，在来源内唯一。 |
| `name` | 1–120 个 Unicode 码点。首尾空格、换行、控制字符、保留名称及双向控制符会被拒绝。 |
| `observedAt` | 采样时间，Unix epoch 毫秒整数。实时上报接受过去 48 小时及未来 5 分钟的偏差。 |

批次原子插入或更新。省略已有 ID 会保留该节点。同一 ID、时间和名称的重放返回成功，节点内容及其服务端确认时间保持原值。相同时间不同名称以及较旧的时间返回 `409`，整个批次都不会改写节点。并发批次由 D1 串行判定并落盘。发送方应记录采样时间，重试时沿用原值，正常报告下一次采样时再生成新时间。

成功返回 `200` 和 `{"updated":1,"unchanged":0,"reportedAt":1796126400000}`。错误返回 JSON `{"code":"STALE_REPORT","error":"…"}`，可按 `code` 处理。

| HTTP | 机器可读代码 |
| --- | --- |
| 400 | `INVALID_REQUEST`，请求字段、JSON 或样本非法。 |
| 401 | `INVALID_TOKEN`，凭据不属于该来源、已撤销或来源被禁用。 |
| 405 | `METHOD_NOT_ALLOWED`，查看 `Allow`。 |
| 409 | `STALE_REPORT`、`NODE_LIMIT`，或仅管理员导入可触发的 `IDENTITY_CONFLICT`。 |
| 413 | `PAYLOAD_TOO_LARGE` 或 `BATCH_LIMIT`，24 KiB 或 20 节点。 |
| 415 | `UNSUPPORTED_MEDIA_TYPE`，发送 JSON。 |
| 429 | `RATE_LIMITED`，等待 `Retry-After` 指定的秒数。 |
| 503 | `UNAVAILABLE`，可在退避后重试。 |

### 调用示例

`REPORT_URL` 和 `REPORT_TOKEN` 从程序的受保护运行配置读入。执行时关闭命令跟踪，HTTP 客户端不跟随重定向。示例使用模拟名称。

**Bash / curl**

```bash
observed_at="$(($(date +%s) * 1000))"
printf '{"nodes":[{"id":"test-1","name":"模拟 · 剩余 635.4 GB","observedAt":%s}]}' "$observed_at" |
  curl --silent --show-error --fail-with-body --proto '=https' --max-time 20 \
    --header "Authorization: Bearer $REPORT_TOKEN" --header 'Content-Type: application/json' \
    --data-binary @- "$REPORT_URL"
```

**Python**

```python
import json
import os
import time
import urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

payload = {"nodes": [{"id": "test-1", "name": "模拟 · 剩余 635.4 GB", "observedAt": time.time_ns() // 1_000_000}]}
request = urllib.request.Request(
    os.environ["REPORT_URL"], data=json.dumps(payload).encode(), method="POST",
    headers={"Authorization": "Bearer " + os.environ["REPORT_TOKEN"], "Content-Type": "application/json"},
)
with urllib.request.build_opener(NoRedirect()).open(request, timeout=20) as response:
    print(json.load(response))
```

**JavaScript (Node.js)**

```javascript
const response = await fetch(process.env.REPORT_URL, {
  method: "POST",
  redirect: "error",
  signal: AbortSignal.timeout(20_000),
  headers: {
    Authorization: `Bearer ${process.env.REPORT_TOKEN}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    nodes: [{ id: "test-1", name: "模拟 · 剩余 635.4 GB", observedAt: Date.now() }],
  }),
});
const result = await response.json();
if (!response.ok) throw new Error(result.code);
console.log(result);
```

### 读取与管理

- `GET|HEAD /api/information/v1/subscriptions/{id}/{provider|config|vless}?key=<读 Token>` 支持非交互客户端。凭据错误返回 `401`，聚合实际超过 120 节点返回 `409 OUTPUT_LIMIT`。成功响应包含 `X-Information-Stale` 和 `profile-update-interval: 6`。
- 管理接口根路径为 `/api/information/admin`。浏览器使用管理员 Access JWT，写操作需通过同源校验。自动化可通过 `Authorization: Bearer <API_KEY>` 查看清单和预览；读写 Key 还可创建和编辑来源及订阅、调整节点顺序、导入快照和签发 Token。删除、撤销和清理需要管理员 Access 会话。GET 根路径列出资源。用 `POST /sources` 和 `POST /subscriptions` 创建，`PATCH|DELETE /{sources|subscriptions}/{id}` 编辑或删除，`POST|DELETE /{sources|subscriptions}/{id}/token` 签发或撤销。
- 来源字段为 `name`、`note`、`enabled`、`ttlSeconds`。订阅字段为 `name`、`markStale`、`entries`，其中每项为 `{sourceId, nodeId?}`。节点管理允许 `PATCH|DELETE /sources/{id}/nodes/{nodeId}`。PATCH 的 `position` 为 0–9999。订阅预览为 `GET /subscriptions/{id}/preview`。
- 管理员迁移入口 `POST /sources/{id}/import` 可导入 48 小时之前的数据和已知旧版稳定标识。见旧版迁移文档。删除单个节点后保留墓碑保护最近已删除状态，迟到的数据不能复活该节点。更晚的采样可以重新上报它。停用旧采集程序后可在管理页清理超过 48 小时的已删除节点。删除来源会清理该来源所属节点和订阅选择项。

## 时间、存储及资源预算

迁移 `0013_information_nodes.sql` 只增加四张表，分别保存来源、节点、聚合订阅和按顺序选择的条目。节点表主键为 `(source_id,id)`，全局唯一 UUID 用于匹配展示节点，凭据只保留 256 位随机明文的 SHA-256 摘要。来源只记录累计限额窗口和最后状态，节点只保留最新快照。节点记录首次创建、采样、服务端确认和最近状态变化时间。数据有效期可设 5 分钟至 30 天，默认 12 小时。到期按采样时间和有效期计算，不写入假样本或零值。

每实例最多 20 个来源、20 个聚合订阅。每来源最多 40 个节点（含未清理的墓碑），每订阅最多 80 个选择条目、120 个输出节点。原有普通订阅的 100 节点和 10 来源限制继续适用。每来源最多 12 次/UTC 分钟、48 次/UTC 日，已鉴权但未通过校验的请求也占额度。超限响应不会无限写入日志。

正常机器上报两个 D1 调用（一个原子计数、一个批事务），批事务至多写入 20 个节点及两次来源状态。每个公开读取一个 D1 SELECT。以上是路径和语句预算，D1 实际计费还包含索引维护和扫描。两个来源每天分别上报 4 次，合计新增 8 个 Worker 请求、16 次 D1 调用，两个来源各上报一个变化节点时为约 32 次表行修改、另计索引。正常订阅轮询额外增加一次 Worker 请求和一次 SELECT。内部刷新渲染调用 D1，原有 Queue 继续按设置处理刷新。

本地 Miniflare D1 通过语句元数据测得下表。两来源每 6 小时报一个变化节点，按实测约每天 48 个 D1 写入行单位。公开读和普通订阅刷新另计。

| 本地操作 | SQL 语句 | D1 行读取 | D1 行写入 |
| --- | ---: | ---: | ---: |
| 首次上报 1 个节点 | 4 | 8 | 6 |
| 原样重放 | 4 | 14 | 3 |
| 在已有 1 个节点时上报 20 个新节点 | 4 | 87 | 63 |
| 读取 21 个节点的 Provider | 1 | 45 | 0 |

截至 2026-12-01，官方免费计划列出 Workers 每日 100,000 请求及 HTTP 每请求 10 ms CPU，D1 每日 500 万行读取、10 万行写入，单库 500 MB，共 5 GB，单次调用 50 个 D1 查询；Queues 每日 10,000 个标准操作。使用本地 Wrangler、Workerd 和 D1 验证了跨来源、聚合及多节点刷新路径。Wrangler dry-run 的压缩 Worker 为 2,470.19 KiB，含 63 个静态资源。本地模拟的 CPU、行扫描、账单和边缘 Access 规则无法代替 staging 仪表板的结果。额度和产品策略可调整。 [Workers](https://developers.cloudflare.com/workers/platform/limits/) · [D1 限制](https://developers.cloudflare.com/d1/platform/limits/) · [D1 定价](https://developers.cloudflare.com/d1/platform/pricing/) · [Queues](https://developers.cloudflare.com/queues/platform/pricing/)

## 安装、升级与 Cloudflare Access

沿用现有 [Cloudflare 部署流程](CLOUDFLARE_DEPLOY.md)，将 `local/wrangler.example.jsonc` 配成隔离的 staging Worker、D1、Queue，设置 `APP_URL` 为实际管理入口的 HTTPS origin。若订阅读取使用另一域名，配置 `PUBLIC_SUBSCRIPTION_ORIGIN`。两个 origin 都指向此实例，内部导入和刷新按这两个精确 origin 匹配，复用同一个渲染器，避开 Worker 同区自调用限制。其他同实例普通成品订阅链接不能作为输入，以免递归刷新。生产升级前用原有加密备份和恢复验证流程，沿用部署脚本自动应用迁移。

先在隔离的 staging 中执行已配置的部署脚本。首次部署按原指南准备 staging Secrets 和空 D1。以下是已有 staging 的升级命令。

```bash
npm ci
(cd local && node scripts/deploy-cloudflare.mjs staging)
(cd local && node scripts/smoke-cloudflare.mjs staging "$SUBBOOST_STAGING_ORIGIN")
```

按本页配置 Access 后，用模拟来源上报，生成链接并在 staging 的普通订阅中刷新。核对策略组引用、无登录下载和边缘使用量。正式升级按原指南将同一版本用于现有 production 配置，部署脚本先备份再应用 D1 迁移。GitHub Actions 的 `subboost-cloudflare` 产物包含构建后的 Worker、静态资源、迁移 SQL、配置示例、迁移程序和许可文件。构建中保留界面源码入口，发布时可用 `NEXT_PUBLIC_SOURCE_REPOSITORY_URL` 指向对应版本源码。

在原有 Access 管理应用中保留登录及管理员白名单，保护 `/dashboard/information-nodes` 和 `/api/information/admin/*`。给报告与公开读取分别建路径更具体的自托管应用并启用 Bypass 策略。若订阅读取域名独立，只在该域放行订阅路径。保留现有普通订阅的 Access 例外。

| 路径 | 边缘策略 |
| --- | --- |
| `<APP_URL>/api/information/v1/report/*` | Bypass，Worker 验证来源 Bearer Token。 |
| `<PUBLIC_SUBSCRIPTION_ORIGIN>/api/information/v1/subscriptions/*/provider` | Bypass，Worker 验证读 Token。 |
| 同域 `/api/information/v1/subscriptions/*/config` 和 `/api/information/v1/subscriptions/*/vless` | Bypass，Worker 验证读 Token。 |
| 管理页 | 原有管理员 Access 规则。 |
| `/api/information/admin` 及 `/api/information/admin/*` | 默认使用管理员 Access 规则。若允许只用 API Key 的自动化，可单独设置路径例外。Worker 继续校验浏览器会话或指定操作所需的 Key 权限。 |

客户端把读 Token 放在查询字符串。部署脚本保留关闭 Workers 请求调用日志及自动追踪的设置。若使用 Cloudflare Logpush、外部 WAF 或自建反代，排除这些路由的完整请求 URL 与请求头，避免将凭据写入外部系统。缓存规则应尊重 `private, no-store`。绕过范围和优先级见官方路径规则。 [Cloudflare Access 应用路径](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)

## 排查与回滚

- 机器请求收到登录页或 302 时，核对对应域名上的 Access 应用路径及优先级。先在 staging 使用无凭据请求，机器路由预期 401 JSON，管理路由仍然要求登录。
- 返回 `STALE_REPORT` 时检查机器时钟和采样时间，或者确认更晚的一次报告已成功。状态为过期时检查采集器是否仍在上报，历史名称继续提供。普通订阅仍显示旧名称时，确认 URL 正确并运行原有刷新。
- 误入真实流量组时，移除展示节点以及间接包含它的展示专用组。独立配置以 REJECT 为默认规则。链接泄露时轮换相应凭据，并更新使用该链接的客户端或采集器。
- 回滚 Worker 到升级前的版本即可恢复旧路径，新增 D1 表是可保留的独立数据。若要恢复数据库，使用已验证的加密备份恢复到独立 D1 并切换配置。不要在需要回滚或核对期间删除旧服务或计数状态。
- 旧版数据导出、导入、并行验证和采集器切换见 [迁移文档](INFORMATION_MIGRATION.md)。
