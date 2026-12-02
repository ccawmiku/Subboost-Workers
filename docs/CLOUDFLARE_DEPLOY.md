# Cloudflare 部署指南

信息节点的安装、机器鉴权与旧服务迁移见 [信息节点指南](INFORMATION_NODES.md)。

[English](CLOUDFLARE_DEPLOY.en.md)

本指南部署你自己的 SubBoost CF Personal。每个实例使用一个 Worker、一个 D1 数据库和一个 Queue，并由 Cloudflare Access（Zero Trust）接管管理后台登录鉴权。仓库不包含任何现成账号、数据库或订阅。下面的命令在 PowerShell 中运行；macOS/Linux 用户将 `Copy-Item` 换成 `cp` 即可。

## 1. 准备

1. 注册并登录 [Cloudflare](https://dash.cloudflare.com/)，确认账号可以使用 [Workers](https://developers.cloudflare.com/workers/)、[D1](https://developers.cloudflare.com/d1/)、[Queues](https://developers.cloudflare.com/queues/) 和 [Cloudflare Access（Zero Trust）](https://developers.cloudflare.com/cloudflare-one/policies/access/)。免费额度与限制以 Cloudflare 当前文档为准。
2. 安装 Git 和本仓库 `package.json` 要求的 Node.js 版本。
3. 下载代码并安装依赖：

   ```powershell
   git clone https://github.com/ccawmiku/subboost-cf-private.git
   cd subboost-cf-private
   npm ci
   cd local
   npx wrangler login
   ```

## 2. 创建独立资源

将下例的 `subboost-my-instance` 换成你自己的唯一名称。Queue 名称需与配置文件一致。

```powershell
npx wrangler d1 create subboost-my-instance
npx wrangler queues create subboost-my-instance-jobs
Copy-Item wrangler.example.jsonc wrangler.production.jsonc
```

`d1 create` 会显示 `database_id`。编辑本机的 `wrangler.production.jsonc`，填入这个 ID，并把 Worker 名、D1 名、Queue 的生产者与消费者名称改为刚创建的资源。该文件已被 Git 忽略；模板中的全零 ID 无法部署。

在 Cloudflare 控制台找到你的自定义 HTTPS 域名或 `workers.dev` 子域（形如 `https://<Worker 名>.<你的子域>.workers.dev`）。如果计划同时绑定多个自定义域名（例如主域名与备用域名），可在 `routes` 中一并列出。

## 3. 配置 Cloudflare Access 与兼容性规则（核心）

本改版已移除本地密码、TOTP 与初始化令牌登录，改为由 Cloudflare Access + Worker 边界 RS256 JWT 双重校验统一鉴权。请按以下步骤在 **Cloudflare Zero Trust → Access → Applications** 中创建 Self-hosted Application：

1. **受保护域名**：添加你的管理域名（如使用主/备多域名，可将所有域名挂入同一 Application，或分别创建 Application 后将多个 AUD 用英文逗号填入 `CF_ACCESS_AUD`）。
2. **登录策略（Allow）**：仅允许管理员本人邮箱登录（例如 `Emails = owner@example.com`）。同时在 `wrangler.production.jsonc` 的 `vars` 中配置：
   - `CF_ACCESS_TEAM_DOMAIN`：`https://<你的团队名>.cloudflareaccess.com`
   - `CF_ACCESS_AUD`：Application AUD（多个 AUD 用英文逗号分隔）
   - `CF_ACCESS_ALLOWED_EMAILS`：允许的管理员邮箱（逗号分隔，建议与 Access 策略保持一致作为应用层纵深防御）
3. **为订阅交付和健康检查配置 Access Bypass**。为以下路径单独配置 Bypass，确保 Clash / Mihomo 继续拉取 YAML，部署脚本也能访问 Worker。
   - `/api/subscriptions/*/config.yaml`（兼容所有历史与现有订阅链接）
   - `/sub/*/config.yaml`（新短路径别名，可选使用）
   - `/api/health/live`（部署脚本用它验证 Worker 返回 `{"ok":true,"service":"subboost-local"}`）
   Worker 允许匿名拉取上述 YAML 和 liveness 路径。订阅管理接口及 `/api/health/ready` 继续由 Access 保护。
4. **可选：拆分公开订阅域名**：如希望界面与接口默认生成独立的公开订阅链接域名，可设置 `PUBLIC_SUBSCRIPTION_ORIGIN=https://sub.example.com`；即使设置，已部署的所有绑定域名上的 `/api/subscriptions/<token>/config.yaml` 与 `/sub/<token>/config.yaml` 仍同时有效。
5. **可选：自动化脚本与 AI API Key 双层鉴权**：在 Zero Trust 创建 **Service Token**，添加到 Access Service Auth 策略，并可将获准的 Client ID 填入 `CF_ACCESS_ALLOWED_SERVICE_TOKENS`。用脚本访问订阅管理接口时，发送 `CF-Access-Client-Id`、`CF-Access-Client-Secret` 和在“设置 → API Key”生成的 `Authorization: Bearer sbk_...`。Worker 会校验 Access JWT 和 API Key。`/api/health/ready` 只需有效的 Access 身份。账户设置需要人类管理员身份。

> 本地纯开发调试（仅 `localhost` / `127.0.0.1` / `[::1]` 回环地址）且未配置 `CF_ACCESS_TEAM_DOMAIN` 与 `CF_ACCESS_AUD` 时，可设置 `.dev.vars` 中的 `CF_ACCESS_DEV_BYPASS=true` 与 `CF_ACCESS_DEV_EMAIL=dev@example.com`；非回环主机名或生产环境会自动拒绝绕过（Fail-closed）。

## 4. 创建密钥并首次部署

把下面的地址换成**你自己的站点地址**。脚本会在被 Git 忽略的 `.production-secrets` 中生成 `ENCRYPTION_KEY` 与 `APP_URL`。文件已存在时脚本会拒绝覆盖，避免重置密钥后无法解密旧数据。

```powershell
node scripts/create-cloudflare-secrets.mjs production https://subboost-my-instance.YOUR-SUBDOMAIN.workers.dev
node scripts/deploy-cloudflare.mjs production --initial
node scripts/smoke-cloudflare.mjs production
```

`--initial` 只接受尚未初始化的 D1。部署脚本检查 `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` 与数据库状态、构建应用、应用迁移，再同时上传 Worker 和密钥。不要把 `.production-secrets`、`backup.key`、API Key 或真实订阅地址提交或发到 Issue。

部署完成后，直接通过浏览器访问站点并用 Cloudflare Access 登录即可自动关联/创建唯一管理员，无需设置本地密码或 `/login#setup-token=...`。

## 5. 从旧版密码 + TOTP 零停机切换清单

若已有运行中的旧版密码 + TOTP 实例，请严格按顺序平滑切换，确保现有订阅链接与已加密数据零丢失：

1. **先配 Access 与 Bypass**：在 Zero Trust 完成 Self-hosted Application 配置，并添加第 3 节的 Bypass 路径。部署新版前，用无 Cookie 请求验证旧订阅链接仍返回 YAML，并确认 `/api/health/live` 直接返回 Worker 的 JSON。
2. **补充 Access 环境变量**：在本地 `wrangler.production.jsonc` 填入 `CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD`、`CF_ACCESS_ALLOWED_EMAILS`（如有 API Key 自动化场景同时配置 Service Token 与 `CF_ACCESS_ALLOWED_SERVICE_TOKENS`）。**保留原 `ENCRYPTION_KEY` 不变**。
3. **发布新版并核验**：
   - 运行 `node scripts/deploy-cloudflare.mjs production`；
   - 浏览器 Access 登录管理界面，确认已有订阅列表、节点配置与“设置 → Cloudflare Access / API Key”状态正常；
   - 使用未携带 Cookie 的客户端拉取已有 `/api/subscriptions/<token>/config.yaml` 与新别名 `/sub/<token>/config.yaml`，确认均为 `200`；
   - 若使用了自动化 API Key，设置 `SUBBOOST_API_KEY`、`CF_ACCESS_CLIENT_ID`、`CF_ACCESS_CLIENT_SECRET` 运行 `node scripts/smoke-cloudflare.mjs production`；
   - 确认旧接口 `POST /api/auth/login`、`POST /api/auth/totp` 已返回 `410 GONE`。
4. **清理废弃 Secret（可选）**：确认一切稳定后再移除 Cloudflare Worker 中已废弃的旧 Secret：`JWT_SECRET`、`AUTH_PEPPER`、`LOCAL_SETUP_TOKEN`（如 `npx wrangler secret delete JWT_SECRET --config wrangler.production.jsonc`）。**严禁删除或修改 `ENCRYPTION_KEY`**。

## 6. 更新、备份与上游同步维护指南

### 日常更新与离线备份验证

```powershell
git pull --ff-only
npm ci
cd local
node scripts/deploy-cloudflare.mjs production
node scripts/smoke-cloudflare.mjs production
```

更新命令会先导出生产 D1，生成加密备份，并用 Node.js SQLite 在内存中完整恢复、执行完整性检查；通过后才应用迁移与部署。备份文件保存在 `local/backups/`，备份密钥保存在当前用户目录的 `.subboost-cf-personal/backup.key`。**两者必须一起离线保存**，同时私下备份 `.production-secrets`（含 `ENCRYPTION_KEY`）。升级前请阅读 Git 差异，尤其是 D1 迁移；更换 `ENCRYPTION_KEY` 会使已有的加密数据无法读取。

### 上游 `SubBoost/subboost` 同步与合并建议

为最小化上游更新后的合并冲突，本仓库采用分层隔离设计：

- **上游核心零改动区**：`packages/core/`、`packages/server-core/` 与 `packages/ui/` 保持与上游一致；
- **Cloudflare 运行时隔离层**：Worker 入口、Access RS256 校验、D1 Prisma 适配、YAML 缓存直写、Queue 任务与 Cron 全部集中在 `local/cloudflare/`，并通过 [local/vite.config.ts](../local/vite.config.ts) 在构建期替换 `@local/lib/{prisma,rate-limit,source-import,source-import-jobs,yaml-delivery,yaml-jobs,manual-refresh,subscription-atomic,auth-mode,rule-catalog,auth}`；
- **最小化前端/路由覆盖**：保留上游 `local/app/api/auth/login` 与 `local/app/api/setup/admin` 结构不变（在 Worker 边界统一拦截为 `410 GONE`），Access 设置页收敛在独立组件 [CloudflareAccessCard](../local/src/components/cloudflare-access-card.tsx)。

合入上游新版时的标准核查流程：

1. 将上游 `upstream/main` 合并到开发分支后，重点检查 `local/src/lib/*` 是否新增依赖节点环境的模块或 Prisma 模型字段（如有需要，在 `local/cloudflare/prisma.ts` 与 `local/cloudflare/migrations/` 补充对应 D1 迁移，并在 `local/cloudflare/` 新增适配实现）；
2. 若改动了 `local/wrangler.jsonc` 绑定，`npm --workspace @subboost/local run cf:typecheck` 会按需自动执行 `cf:types` 重新生成 `local/cloudflare/worker-configuration.d.ts`（已加入 `.gitignore`，无需提交到 Git）；
3. 按顺序运行完整本地校验（不触及线上部署）：

   ```powershell
   npm run lint
   npm --workspace @subboost/local run cf:typecheck
   npm run check:local-app
   npm --workspace @subboost/local run build:vinext
   node local/scripts/verify-subscription-api.cjs
   npm run test:coverage
   ```

## 7. 常见情况

- **导入来源显示 403：**源站可能拒绝 Worker 的请求。首页会在已入队的来源导入返回 403 时，尝试由当前浏览器跨域读取 HTTPS 来源；只有源站允许跨域时才有效。后台自动刷新仍由 Worker 执行，因此这类来源需要源站允许 Worker 请求，或改用可从 Worker 访问的订阅地址。
- **公开 YAML 暂时返回 503：**Queue 可能正在生成或重试（新建或修改包含确定节点/Proxy Provider 的订阅时会直接写入 D1 YAML 缓存，一般立即可用；需要远程拉取节点池时由 Queue 异步填充）。已有旧缓存时，生成失败仍会返回 `200` 并附带 `X-SubBoost-Stale: 1`。
- **Access 登录后提示 401/403：**核对 `CF_ACCESS_TEAM_DOMAIN` 是否为完整的 `https://<team>.cloudflareaccess.com`（不含尾斜杠与路径）、`CF_ACCESS_AUD` 是否包含当前域名对应 Application AUD，以及 `CF_ACCESS_ALLOWED_EMAILS` 是否包含当前登录邮箱。
- **要新增或更换自定义域名：**先在 Cloudflare 为 Worker 绑定新域名并在 Access Application 中覆盖新域名与 Bypass 路径；若同步修改默认对外域名，更新 `wrangler.production.jsonc` 中的 `APP_URL`（或 `PUBLIC_SUBSCRIPTION_ORIGIN`）后重新部署，无需重置任何订阅 Token。

## 8. 开源和分享

本改版基于 [SubBoost 原版](https://github.com/SubBoost/subboost)，继续遵循仓库根目录的 [AGPL-3.0-only](../LICENSE)。如果你再次修改并向他人提供网络服务，请保留许可证与原作者声明，并在运行中的界面提供**你实际部署版本**的对应源码地址。默认界面指向本仓库；发布你自己的修改版时，把 `NEXT_PUBLIC_SOURCE_REPOSITORY_URL` 设置为你的公开源码仓库地址并重新构建部署。详见 [改版声明](../NOTICE.md)。
