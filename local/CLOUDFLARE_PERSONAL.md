# Cloudflare 个人版

信息节点的 Access 路径和部署验证见 [信息节点指南](../docs/INFORMATION_NODES.md)。

此版本运行在一个 Cloudflare Worker、一个 D1 数据库和一个 Queue 上，并通过 Cloudflare Access（Zero Trust）接管管理身份验证。每条订阅最多 500 个节点，个人实例最多 50 条订阅，每条最多 10 个来源。保存配置的请求最大 1 MiB，导入的单个来源最大 512 KiB。自动任务每 5 分钟检查一次；实际刷新间隔由订阅设置决定。

首次安装请从 [公开部署指南](../docs/CLOUDFLARE_DEPLOY.md) 开始。下文是已有实例的运维备注。

当来源站点对 Worker 返回 HTTP 403 时，首页会尝试由当前浏览器直连读取该来源。该回退仅适用于 HTTPS、允许当前站点跨域读取的来源，且限制响应为 512 KiB；若浏览器也无法读取，仍显示原始 403。后台自动刷新仍由 Worker 发起，因此被源站拦截的来源无法靠浏览器回退自动更新，需要源站允许 Worker 请求或使用可由 Worker 访问的订阅地址。

## 部署

安装依赖并登录 Wrangler 后，从 `local` 目录运行：

```powershell
node scripts/deploy-cloudflare.mjs staging
node scripts/smoke-cloudflare.mjs staging https://YOUR-STAGING-SITE
node scripts/deploy-cloudflare.mjs production
node scripts/smoke-cloudflare.mjs production https://YOUR-PRODUCTION-SITE
```

如需在冒烟脚本中验证MCP 令牌（以及受 Access 保护的就绪接口），可设置 `SUBBOOST_MCP_TOKEN`（及可选 `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`）。部署脚本会隐藏本地 `.dev.vars` 后构建，使用 JSONC 解析器读取目标配置文件并检查 `CF_ACCESS_TEAM_DOMAIN` 与 `CF_ACCESS_AUD`，执行 D1 迁移后发布 Worker。更新正式实例前，脚本会自动创建加密 D1 备份并在独立本地 SQLite 数据库中恢复验证。首次安装使用 `production --initial`，且要求 D1 为空。`wrangler.staging.jsonc` 和 `wrangler.production.jsonc` 保存各自资源 ID 与 Access 变量，已被 Git 忽略；Worker 密钥（如 `ENCRYPTION_KEY`）由 Cloudflare Secret 管理，不写入仓库。

## YAML 与规则缓存

新建或编辑订阅时，若节点或 Proxy Provider 可直接在保存阶段生成合法配置，系统会将结果直接写入 D1 `SubscriptionYamlCache`，保存后即可立即下载；仅当配置依赖远程来源拉取或命中尺寸边界时回退到 Queue 异步生成。

公开订阅通过 `/api/subscriptions/<token>/config.yaml` 或 `/sub/<token>/config.yaml`（`GET`/`HEAD`）由 Worker 入口直接从 D1 交付（支持可选 `PUBLIC_SUBSCRIPTION_ORIGIN` 指定生成链接的对外域名），并在单 Isolate 内使用内存滑动窗口限流与 15 分钟节流的异步 `lastAccessedAt` 更新，避免每次拉取订阅触发 D1 写放大。第一次生成尚未完成时返回 `503 PREPARING` 和 `Retry-After`。后台生成失败时，已有版本继续以 `200` 提供，并带 `X-SubBoost-Stale: 1`；没有旧版本时返回 `503 GENERATION_FAILED`，同时给出下一次重试秒数。

规则索引和中国规则候选结果也保存在 D1，并通过 `RuleCatalogCache` 锁键避免 Cron 与多 Isolate 重复合成，Queue 分批下载上游规则文件后再合成候选结果，避免触及免费 Worker 的子请求上限。首次预热前候选接口可能短暂返回 `503`；缓存建立后，刷新失败会继续提供旧结果。

## Access 鉴权与备份

管理面板通过 Cloudflare Access 登录。Worker 使用 RS256 JWKS 校验 JWT，优先读取 `Cf-Access-Jwt-Assertion` 请求头，也接受 `CF_Authorization` Cookie。浏览器写操作始终校验同源。Agent 通过 /api/subscriptions/mcp 管理订阅，独立令牌只在 Access 后台签发。旧版 `/api/auth/login`、`/api/auth/password`、`/api/auth/totp`、`/api/setup/admin` 与 HTTP Cron 入口返回 `410 GONE`。

加密备份位于 `local/backups/`，密钥位于当前用户目录的 `.subboost-cf-personal/backup.key`。两者都不进入 Git。离线验证指定备份：

```powershell
node scripts/cloudflare-backup.mjs test-restore backups/<backup-file>.sbak
```

恢复生产数据时，应先用此命令确认备份可读，再解密到仓库外的临时 SQL 文件：

```powershell
node scripts/cloudflare-backup.mjs decrypt backups/<backup-file>.sbak "$env:TEMP\subboost-recovery.sql"
```

在 Cloudflare 新建一个 D1 数据库，用 `wrangler d1 execute <新数据库名> --remote --file "$env:TEMP\subboost-recovery.sql"` 导入，更新 `wrangler.production.jsonc` 的数据库 ID，并重新部署。确认新实例后删除临时 SQL。旧库可以保留供核对。必须同时保存备份文件、`backup.key` 与 `ENCRYPTION_KEY`，否则无法解密数据库备份与已加密字段。

账户设置中的资源概览显示应用内部的订阅、YAML、导入和规则缓存状态。Cloudflare 请求、Queue 操作及 D1 读写的实际免费额度用量以 Cloudflare 控制台为准。

## 升级说明

账户页保留 Cloudflare Access 注销入口。Worker 停用本地管理员登录与局域网来源开关，历史放行设置不再生效。MCP 在已有订阅路径例外下使用独立令牌，其他后台请求仍需有效 Access 身份。

## 2026-12-13 容量验证

普通订阅采用每实例 50 条、每条 500 个节点的应用保护值。每条仍限 10 个来源，保存请求上限为 1 MiB，单个来源读取上限为 512 KiB。信息聚合订阅另有独立计数和输出约束。以实际最先达到的限制为准。

| 环境 | 模拟负载 | 结果 |
| --- | --- | --- |
| 临时远端 Worker | 简单 SS 节点、默认配置，调用仓库 YAML 生成器 | 500 个节点约 14.5 万字符。5,000 个节点能生成约 143 万字符，超过当前 1,000,000 字节 YAML 缓存保护值 |
| 临时远端 Worker | 用项目加解密实现重复解密并解析 50 份各 500 个节点的数据，含三个附加字段 | 能读出 25,000 个节点。此项未连接远端 D1 |
| 本地 Miniflare、D1、生产构建 | MCP 连续写入 50 条、每条 500 个节点，再逐条下载 YAML 和读取列表 | 50 份均可立即下载，列表计数正确。第 51 条和 501 个节点的请求均被拒绝 |

两个临时 Worker 均已删除，未绑定生产数据。远端没有取得可用的分档 CPU 统计或付费计划证明。这些结果不能证明每次调用都满足 10 ms。复杂规则、长节点、加密膨胀、自动刷新频率和其他项目的共享用量都会影响可用容量。单份最大配置与最高条数不保证能同时达到。实际按 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[D1 限制](https://developers.cloudflare.com/d1/platform/limits/) 和 [Queues 计费](https://developers.cloudflare.com/queues/platform/pricing/) 评估。以 50 条每 12 小时刷新一次估算，一天约 100 次刷新。若都设为 6 分钟，一天会产生 12,000 次刷新需求，已超过免费队列每日 10,000 次操作数，即使只算写入。

从仓库根目录复验完整应用边界，不接触正式数据。

```powershell
npm --prefix local run build:vinext
$env:SUBBOOST_VERIFY_CAPACITY = "1"
node local/scripts/verify-subscription-api.cjs
```
