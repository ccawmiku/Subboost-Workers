# SubBoost Cloudflare 个人版 — Copilot 与 Agents 仓库规范

## 仓库定位与分支约定
- 本仓库基于上游 `SubBoost/subboost` 维护 Cloudflare Workers + D1 + Cloudflare Access 个人部署版。
- 默认分支为 `cloudflare-free`，日常开发与特性集成分支为 `dev`。
- Cloudflare Workers 运行时、D1/Prisma 适配与相关单元测试集中在 `local/cloudflare/` 目录。

## 核心架构与安全红线
1. **订阅链接兼容性（方案 2）**
   - `/api/subscriptions/<token>/config.yaml` 与 `/sub/<token>/config.yaml` 必须保持公开只读（线上由 Cloudflare Access Bypass 规则放行），确保现有客户端订阅链接零改动继续可用。
   - 所有管理端页面与管理 API 必须受 Cloudflare Access 身份校验保护，严禁回退到本地密码 / TOTP 登录或绕过鉴权检查。
2. **Cloudflare Workers 运行时规范**
   - 统一使用 ES Modules Worker 导出规范，严禁已弃用的 `addEventListener("fetch")` 语法。
   - 严禁对无界流或大响应执行全内存缓冲（如 `await response.text()`、`response.arrayBuffer()`），必须保持 Streams 流式传输。
   - 严禁硬编码密钥、Token 或凭据；严禁使用 `Math.random()` 生成安全随机 Token（必须使用 Web Crypto `crypto.randomUUID()` / `crypto.getRandomValues()`）。
   - 异步后台任务必须通过 `ctx.waitUntil()` 绑定生命周期；严禁在模块全局变量中保存可变请求上下文。
   - 保留结构化应用日志。订阅 Token 位于 URL 路径中，所以关闭 `observability.logs.invocation_logs` 与 `observability.traces.enabled`，公开 YAML 路径也不记录请求日志。
3. **禁止触碰线上部署**
   - 严禁在 CI、测试或自动化审查任务中调用 `wrangler deploy`、`deploy-cloudflare.mjs` 或改动线上 Cloudflare D1 / Secrets。
4. **上游合并友好度**
   - Cloudflare 定制逻辑应尽量隔离在 `local/cloudflare/**` 与部署文档/配置中，减少对上游 `packages/**` 与共享业务层的侵入。

## PR 审查规范（适用 Automations 与 Copilot Sessions）
- **语言要求**：所有审查意见、报告标题与摘要一律使用**中文**（专有名词、路径、代码符号可保留英文）。
- **定位准确**：尽量引用具体文件路径、符号名与行号，区分「阻塞风险 / 高危问题」与「建议优化项」。
- **只审不批**：自动化审查与自定义审查 Agent **仅发表评审评论供人工参考，绝不代为批准（APPROVE）、合并 PR 或推送任何代码改动**。

## 常用校验命令
- 代码规范检查：`npm run lint`
- 全量覆盖率测试：`npm run test:coverage`
- Cloudflare 运行时单测：`npx vitest run local/cloudflare/`
- 本地应用检查：`npm run check:local-app`
- Workers 类型检查：`npm --workspace @subboost/local run cf:typecheck`
- Vinext 构建检查：`npm --workspace @subboost/local run build:vinext`
- 订阅接口兼容性验证：`node local/scripts/verify-subscription-api.cjs`
