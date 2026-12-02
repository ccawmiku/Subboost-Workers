# 信息节点交付清单

开发基础为 `cloudflare-free` 的 `b55da70`，旧服务调查基准为 `7d40d5b`。

- [x] 获取目标分支和旧服务源码。
- [x] 核对原版节点解析、智能匹配、策略组和订阅刷新链路。
- [x] D1 迁移、来源和订阅管理、分离凭据、上报限额、并发和数据有效期。
- [x] 独立订阅、展示占位节点、内部导入和刷新、策略组及去重回归。
- [x] 复用 Settings 和原有组件的桌面及移动管理页。
- [x] 迁移私有旧配置和 KV、保留采集状态、并行核对及回滚。
- [x] API、Access、部署及免费额度文档。
- [x] Worker、D1、原版回归、迁移、Playwright、类型、Lint 和构建。
  - Vitest 387 个文件、3,172 项通过，行覆盖率 98.33%，分支覆盖率 96.32%。本地 Playwright 5 项、迁移 Python 7 项、旧 Worker 15 项和旧采集器与部署脚本 19 项通过。Next.js 与 Vinext 构建、Wrangler dry-run、类型、Lint 及 npm audit 通过。
- [x] 保存独立开发分支与本地提交。
- [x] 向个人仓库 `cloudflare-free` 提交 [PR #27](https://github.com/ccawmiku/Subboost-Workers/pull/27)。

## 调研基准与约束

- 上游 SubBoost `2832bcf` 提供解析、智能匹配、来源管理、规则和策略组；本分支仍以目标仓库 `b55da70` 为实现基准。
- 查明原 Worker 有三个订阅格式和一个状态端点。旧计数由 VPS 原模块维护，迁移保留原计数文件、单位、统计基准、定时器、checkpoint 和配额保护。
- 安装、模拟测试和构建均以本地资源运行。远端 Worker、D1、VPS 和旧服务的变更由运维切换流程另行执行。
