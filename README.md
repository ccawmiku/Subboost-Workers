# SubBoost CF Personal

[English](README.en.md) · [部署教程](docs/CLOUDFLARE_DEPLOY.md) · [订阅管理 API](docs/SUBSCRIPTION_API.md)

基于 [SubBoost](https://github.com/SubBoost/subboost) 的非官方 Cloudflare 改版。可视化导入订阅 URL、YAML 和节点链接，用代理组、规则、DNS 及多来源配置生成 Clash/Mihomo YAML。Cloudflare 版面向单管理员个人实例，由部署者管理账户、运行资源和订阅来源。

## 部署与使用

按[部署教程](docs/CLOUDFLARE_DEPLOY.md)创建 Worker、D1、Queue 和 Cloudflare Access 应用，并从 [wrangler.example.jsonc](local/wrangler.example.jsonc) 创建自己的配置。通过 Access 登录管理界面，添加来源和规则，再保存订阅并复制 YAML 地址。每实例最多 50 条订阅，每条最多 10 个来源和 500 个节点。查看[容量实测与适用范围](local/CLOUDFLARE_PERSONAL.md)和 [MCP 接入说明](docs/SUBSCRIPTION_API.md)。

- 管理路径验证 Access JWT。下载客户端使用带令牌的 YAML 链接，教程列出了所需的 Access Bypass 路径。
- D1 持久化订阅、设置和生成缓存。Queue 处理来源预览、刷新与 YAML 生成，Cron 定期调度。
- `APP_URL`、`CF_ACCESS_TEAM_DOMAIN`、`CF_ACCESS_AUD` 和 `CF_ACCESS_ALLOWED_EMAILS` 配置站点及 Access 身份。`ENCRYPTION_KEY` 以 Worker Secret 保存。可选 `PUBLIC_SUBSCRIPTION_ORIGIN` 统一下载链接的域名。
- 更换域名或升级时保留原 D1、加密密钥和下载路径。备份、应用 D1 迁移、从旧密码和 TOTP 切换的步骤见部署教程。

运行模块和数据流见 [Cloudflare 运行结构](local/cloudflare/README.md)。同一工作区保留原版的 Next.js、PostgreSQL、Prisma 和 [Docker Compose](local/docker-compose.yml) 自部署路径，部署原版可参考 [上游仓库](https://github.com/SubBoost/subboost)。

## 开发与验证

使用根目录 `package.json` 声明的 Node.js 版本，在仓库根目录运行：

```sh
npm ci
npm run lint
npm run test:coverage
npm run check:local-app
npm --workspace @subboost/local run cf:typecheck
npm --workspace @subboost/local run build:vinext
node local/scripts/verify-subscription-api.cjs
```

CI 验证自部署应用、Cloudflare 类型检查与 vinext 构建，并用 Miniflare 跑订阅 API 冒烟检查。[CI 配置](.github/workflows/ci.yml) · [贡献指南](docs/CONTRIBUTING.md)

## 上游与许可

本改版沿用上游 [GNU AGPL-3.0-only](LICENSE) 及作者声明。与上游的关系见 [NOTICE.md](NOTICE.md) 和[第三方许可](docs/THIRD_PARTY_NOTICES.md)。向网络用户提供改版服务时，设置 `NEXT_PUBLIC_SOURCE_REPOSITORY_URL` 指向实际运行版本的对应源码。
