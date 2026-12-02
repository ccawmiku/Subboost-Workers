# Cloudflare 运行结构

信息节点在 Worker 入口直接接收上报和交付聚合订阅，管理复用 Access，刷新复用原有 Queue。接口及预算见 [信息节点指南](../../docs/INFORMATION_NODES.md)。

面向新用户的完整步骤见 [Cloudflare 部署指南](../../docs/CLOUDFLARE_DEPLOY.md)。此目录包含 Cloudflare Worker 入口、Cloudflare Access JWT 校验、D1 迁移和 Queue 任务实现。Next.js/PostgreSQL 代码仍在 `local/` 中，用于保留原版自部署路径；Cloudflare 个人版使用单管理员、一个 D1 数据库、一个 Queue 和每五分钟触发的 Cron。

当前对齐上游 SubBoost v2.12.0。后续同步时保持本目录与 [local/vite.config.ts](../vite.config.ts) 的运行时模块替换（`prisma`, `rate-limit`, `source-import`, `source-import-jobs`, `source-tunnel-settings`, `yaml-delivery`, `yaml-jobs`, `manual-refresh`, `subscription-atomic`, `auth-mode`, `rule-catalog`, `auth`），类型定义通过 `cf:typecheck`（自动调用 `wrangler types cloudflare/worker-configuration.d.ts` 并加入 `.gitignore`）按需生成与检查。CI 同时检查原版应用、Cloudflare TypeScript/ESLint、Miniflare 端到端接口与 `vinext` 构建。

## 请求流

- **入口与鉴权**。`fast-yaml.ts` 匿名交付 `/api/subscriptions/:token/config.yaml` 与 `/sub/:token/config.yaml` 的 `GET` 和 `HEAD` 请求。Worker 为管理路径验证 Access RS256 JWT，并对浏览器写操作执行同源检查。自动化订阅管理还要验证 `Authorization: Bearer sbk_...`。已退役的密码、TOTP 和 HTTP Cron 路径返回 `410 GONE`。
- **日志**。Worker 保留结构化应用日志，并关闭会采集完整请求 URL 的 Workers 调用日志和自动追踪。YAML 交付路径不记录请求级应用日志。
- **D1 存储与适配**：`prisma.ts` 提供受控的 D1 SQL 适配，支持 `in`/`notIn`/`not`/`gt`/`gte`/`lt`/`lte`、多列排序与原生原子批处理（`subscription-atomic.ts`）。`local/cloudflare/migrations/` 为权威 D1 表结构源。
- **Queue 后台任务**：处理来源预览（导入输入与结果在 D1 中加密）、订阅刷新、YAML 生成（支持创建/更新时直写预构建缓存）和规则索引分批拉取合成（避免触及免费 Worker 子请求上限）。
- **额度约束**：每条订阅最多 100 个节点；个人实例最多 20 条订阅，每条最多 10 个来源。单个来源最多读取 512 KiB，保存配置请求最大 1 MiB。

公开 YAML 首次生成时可能返回 `503 PREPARING` 与 `Retry-After`。生成失败但有旧缓存时会继续交付旧版，并返回 `X-SubBoost-Stale: 1`。Workers 模式的来源返回 HTTP 403 时，编辑页可尝试由浏览器读取允许跨域的 HTTPS 来源，并提示此次尝试的结果。定时刷新使用保存时为每个来源选择的方式。

### 订阅源 Tunnel

在账户设置填写路由器拉取服务的 HTTPS 地址、Access Service Token 和路由器密钥。保存时使用现有 `ENCRYPTION_KEY` 加密凭据，设置读取接口只返回地址和配置状态。在编辑订阅时，可在节点数旁为 URL 来源选择 Workers 或 Tunnel。保存后应用于手动刷新和定时刷新，省略该字段的旧订阅默认使用 Workers。

OpenWrt 中转脚本位于 `router-relay/`。服务只监听回环地址，使用预登记的完整 HTTPS 网址和已校验的公网 IPv4 地址。调用只传网址的 SHA-256 摘要。上游响应限制为 512 KiB，每次请求最长 7 秒，拒绝重定向。供应商更换链接或 IP 后要更新路由器上的受保护登记。通过独立的 Access Service Auth 应用和仅接受该应用 JWT 的 Tunnel 公网主机名发布。恢复直拉可在订阅编辑页切回 Workers，再按需在设置页清除 Tunnel 配置。

路由器需安装 curl 和 libcurl 8.4.0 或更新版本。中转服务启动时会检查版本，因为从 8.4.0 起，curl 才能在下载过程中对未知长度的响应执行大小限制。

## 配置边界

- 订阅列表、详情、保存与重置链接接口默认根据实际 Request URL 的 origin 生成下载网址（亦可配置 `PUBLIC_SUBSCRIPTION_ORIGIN` 指定统一公开订阅域，无请求上下文的后台任务回退 `APP_URL`）。更换域名或挂载多域名均无需重置订阅 Token；在 Access Application 中保持各自定义域名的 `/api/subscriptions/*/config.yaml`（与 `/sub/*/config.yaml`）处于 Bypass 即可保持现有订阅链接兼容。
- `wrangler.example.jsonc` 是可公开的模板。`wrangler.production.jsonc` 和 `wrangler.staging.jsonc` 是每个部署者自己的本地配置，已被 Git 忽略；构建与部署脚本使用 `read-jsonc.mjs` 解析 JSONC 注释与尾逗号。`ENCRYPTION_KEY` 等敏感密钥属于 Worker Secrets，不能写入公开配置。

运行额度、D1 存储和 Queue 操作限制可能变化，请查阅 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[D1 限制](https://developers.cloudflare.com/d1/platform/limits/) 与 [Queues 定价](https://developers.cloudflare.com/queues/platform/pricing/)。
