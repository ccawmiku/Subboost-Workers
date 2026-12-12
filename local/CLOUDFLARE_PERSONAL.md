# Cloudflare 个人版

信息节点的 Access 路径和部署验证见 [信息节点指南](../docs/INFORMATION_NODES.md)。

此版本运行在一个 Cloudflare Worker、一个 D1 数据库和一个 Queue 上，并通过 Cloudflare Access（Zero Trust）接管管理身份验证。每条订阅最多 100 个节点，个人实例最多 20 条订阅，每条最多 10 个来源。保存配置的请求最大 1 MiB，导入的单个来源最大 512 KiB。自动任务每 5 分钟检查一次；实际刷新间隔由订阅设置决定。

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

如需在冒烟脚本中验证订阅 API Key（以及受 Access 保护的就绪接口），可设置 `SUBBOOST_API_KEY`（及可选 `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`）。部署脚本会隐藏本地 `.dev.vars` 后构建，使用 JSONC 解析器读取目标配置文件并检查 `CF_ACCESS_TEAM_DOMAIN` 与 `CF_ACCESS_AUD`，执行 D1 迁移后发布 Worker。更新正式实例前，脚本会自动创建加密 D1 备份并在独立本地 SQLite 数据库中恢复验证。首次安装使用 `production --initial`，且要求 D1 为空。`wrangler.staging.jsonc` 和 `wrangler.production.jsonc` 保存各自资源 ID 与 Access 变量，已被 Git 忽略；Worker 密钥（如 `ENCRYPTION_KEY`）由 Cloudflare Secret 管理，不写入仓库。

## YAML 与规则缓存

新建或编辑订阅时，若节点或 Proxy Provider 可直接在保存阶段生成合法配置，系统会将结果直接写入 D1 `SubscriptionYamlCache`，保存后即可立即下载；仅当配置依赖远程来源拉取或命中尺寸边界时回退到 Queue 异步生成。

公开订阅通过 `/api/subscriptions/<token>/config.yaml` 或 `/sub/<token>/config.yaml`（`GET`/`HEAD`）由 Worker 入口直接从 D1 交付（支持可选 `PUBLIC_SUBSCRIPTION_ORIGIN` 指定生成链接的对外域名），并在单 Isolate 内使用内存滑动窗口限流与 15 分钟节流的异步 `lastAccessedAt` 更新，避免每次拉取订阅触发 D1 写放大。第一次生成尚未完成时返回 `503 PREPARING` 和 `Retry-After`。后台生成失败时，已有版本继续以 `200` 提供，并带 `X-SubBoost-Stale: 1`；没有旧版本时返回 `503 GENERATION_FAILED`，同时给出下一次重试秒数。

规则索引和中国规则候选结果也保存在 D1，并通过 `RuleCatalogCache` 锁键避免 Cron 与多 Isolate 重复合成，Queue 分批下载上游规则文件后再合成候选结果，避免触及免费 Worker 的子请求上限。首次预热前候选接口可能短暂返回 `503`；缓存建立后，刷新失败会继续提供旧结果。

## Access 鉴权与备份

管理面板通过 Cloudflare Access 登录。Worker 使用 RS256 JWKS 校验 JWT，优先读取 `Cf-Access-Jwt-Assertion` 请求头，也接受 `CF_Authorization` Cookie。浏览器写操作始终校验同源。订阅管理接口支持单独使用 `sbk_...` API Key。若域名受 Cloudflare Access 保护，为订阅 API 配置路径例外后，Worker 仍校验有效期、撤销状态和读写权限。API Key 支持在账户设置页单条或一键撤销。旧版 `/api/auth/login`、`/api/auth/password`、`/api/auth/totp`、`/api/setup/admin` 与 HTTP Cron 入口返回 `410 GONE`。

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
