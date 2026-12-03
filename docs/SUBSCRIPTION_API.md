# AI 订阅接口

AI 可以执行与网页编辑器共用的操作，按最终 YAML 的生效顺序查看规则、预览改动并保存。网页能重新打开这条订阅，继续编辑或刷新。

## 创建密钥

在“账户设置 → API Key”中填写名称、选择只读或读写权限以及有效期，然后创建。完整密钥仅显示一次，数据库仅保存摘要。可随时在同一页面单条撤销或一键全部撤销。

认证头：`Authorization: Bearer <API_KEY>`。密钥只放在请求头，不放在 URL 中。如果部署在 Cloudflare Access 之后，自动化脚本需同时附带 Zero Trust Service Token 请求头（`CF-Access-Client-Id` 与 `CF-Access-Client-Secret`）；Service Token 不能访问账户管理或删除界面。

登录前端后可以点击“打开 AI 接口说明”，或用 API Key 读取 `GET /api/subscriptions/schema` 获取 OpenAPI 文档。

| 方法 | 路径 | 操作 |
| --- | --- | --- |
| GET | `/api/subscriptions` | 列出本账户订阅 |
| GET | `/api/subscriptions/:id` | 读取完整前端配置、节点和来源，响应头包含 ETag |
| GET | `/api/subscriptions/:id/edit` | 查看编辑器状态及规则的实际生效顺序，响应头包含 ETag |
| POST | `/api/subscriptions/:id/edit` | 预览或提交编辑动作，读写密钥专用，必须带 If-Match |
| PUT | `/api/subscriptions/:id` | 保存，读写密钥专用，必须带 If-Match |
| POST | `/api/subscriptions/:id/refresh` | 使用前端的节点刷新流程，读写密钥专用 |
| GET | `/api/subscriptions/:id/refresh?jobId=…` | 查询后台刷新任务 |

## 用编辑器操作修改订阅

1. GET `/api/subscriptions/:id/edit`，保留响应头中的 `ETag`。用 `editor.rules` 确认实际规则顺序及稳定的规则键，例如 `custom-rule:example`。`editor.storedRuleOrder` 是网页保存的顺序，可能包含暂时停用的规则。
2. POST 同一路径，带上 `If-Match` 和 JSON。用 `mode: "preview"` 检查 `editor`、`ruleChanges` 和 `ruleShadowWarnings`。规则变更包含修改前后的 1 起算位置，新增或删除的一端为 `null`。
3. 将 `mode` 改为 `"apply"`，重发相同的 `operations` 及 ETag。传入预览返回的 `previewHash` 可确认这次提交与预览一致。成功后用新的 ETag 进行下一次编辑。

以下预览把一条例外移到通用规则之前，并更新例外规则的目标。实际使用时把示例键替换成 GET 返回的规则键。

```json
{
  "mode": "preview",
  "operations": [
    { "action": "moveRules", "args": [["custom-rule:exception"], { "before": "custom-rule:general" }] },
    { "action": "updateCustomRule", "args": ["exception", { "target": "DIRECT" }] }
  ]
}
```

`moveRules` 支持 `before` 或 `after`，一次选中的多条规则保持它们目前的相对顺序。也可用 `setRuleOrder` 提交完整顺序。`MATCH` 固定在最后。预览提示当前可识别的 DOMAIN 和 DOMAIN-SUFFIX 遮蔽关系，规则集内容和其他谓词需要结合自身配置检查。

| 编辑范围 | 常用操作 |
| --- | --- |
| 自定义规则及内置规则 | `addCustomRule`、`addCustomRules`、`updateCustomRule`、`removeCustomRuleById`、`moveRules` |
| 规则集及内置规则目标 | `addModuleRules`、`updateModuleRule`、`moveModuleRule`、`removeModuleRule`、`restoreModuleRule`、`resetModuleRuleTarget` |
| 来源及节点 | `upsertSource`、`setSourceOrder`、`removeSource`、`parseSingleSource`、`parseMultipleSources`、`renameNode`、`setNodeOrder`、`restoreDeletedNode` |
| 策略组、筛选及中转 | `addCustomProxyGroup`、`updateProxyGroupAdvanced`、`setProxyGroupOrder`、`setNodeNameFilter`、`updateDialerProxyGroup` |
| 模板、基础 YAML 及监听 | `setTemplate`、`applyTemplateConfig`、`setDnsYaml`、`setTestInterval`、`setListenerPort`、`setGroupListener` |
| 订阅设置 | `setSubscription` 修改名称、自动刷新间隔与智能节点匹配 |

OpenAPI 的 `components.schemas.EditorOperation` 描述全部动作及其参数。要让高级分组的可选值恢复继承，可在更新动作中给相应字段传 `null`。刷新间隔以秒为单位，沿用网页的间隔限制。来源内容修改后，可在同一批次执行 `parseSingleSource`。对于需要由订阅刷新流程处理的来源，保存后调用已有的 `/refresh` 路径。网页草稿的撤销、重做和剪贴板仅作用于当前浏览器会话。

每批最多 20 个动作，请求体最多 1 MiB。按提交的顺序执行整批操作，任一动作失败时保留已保存的版本。预览不写入订阅。只读密钥可读取编辑器状态，预览或提交均需要读写密钥。对没有实际变化的修改，保留原版本。编辑接口不增加数据库表，也沿用现有 Access 和 YAML 缓存流程。

## 兼容接口 PUT

1. GET 订阅详情，保存响应中的完整 `subscription.config` 和 `ETag`。
2. 在该 config 中仅修改需要的字段，保留其他配置、稳定组 ID 和节点来源信息。
3. PUT `{"config": 修改后的完整config}`，请求头带 `Content-Type: application/json` 和 `If-Match: 刚才的ETag`。也可以单独修改 `name`、`autoUpdateInterval` 等前端已有字段。
4. 保存后重新 GET，确认修改。若订阅配置不依赖远程拉取且生成尺寸未超限，保存时会同步写入 D1 YAML 缓存并立即可读；其余情况继续通过队列生成。

`config` 与前端保存方式相同，是完整对象替换，不是递归合并。不要只提交一个局部 config；未打算修改的字段必须保留。

缺少版本头返回 **428**。前端、自动刷新或其他客户端已修改记录时返回 **409**，此时重新读取并评估差异，不应自动覆盖新版本。无效配置返回 **400**，不会覆盖旧配置。失效或撤销的密钥返回 **401**，只读密钥执行写操作返回 **403**。前端配置编辑页也会提交读取时的版本，避免覆盖 AI 的更新。

## 直连失败后使用中转

中转配置新增 `preserveDirect: true`：原 VPS 节点保留原连接方式，为该中转创建独立节点副本，直接供故障切换等组引用。新建中转组默认启用；已有旧式配置可通过“切换为独立中转节点”一次性转换。

分流组成员通过 `{"kind":"dialer","id":"中转组ID","target":"落地节点名"}` 引用具体中转节点；省略 target 的旧引用会自动展开为该组所有中转节点。故障回退组先放原 VPS 节点，再放中转线路成员。保留用于选择入口的中转组，故障切换组直接引用带有 `dialer-proxy` 的落地节点副本，不再额外生成“· 中转线路”组。循环依赖会在生成和保存时拒绝。

`proxyGroupAdvanced.<内置组ID>.testInterval`、`customProxyGroups[].advanced.testInterval` 和 `dialerProxyGroups[].testInterval` 为各组独立检测间隔，单位秒；省略则继承全局，0 关闭定时检测。自动选择、故障回退、负载均衡均支持。故障回退使用主动检测，直连恢复后可重新优先使用直连；既有连接不会被强制迁移。通过 proxy-provider 的 `use` 引入的节点，其健康检查仍由订阅集自身设置控制。

## 开发验证

正常更新流程会应用新的 API Key 数据库迁移，保留部署脚本的备份步骤。验证无需创建生产密钥或修改线上订阅：

```powershell
npm --workspace @subboost/local run build:vinext
node local/scripts/verify-subscription-api.cjs
```

脚本在隔离的 Workers/D1 实例中验证 Cloudflare Access、API Key 权限、规则预览、版本保护及最终 YAML 顺序。Playwright 覆盖桌面和移动网页在 AI 编辑后重新打开、调整顺序及保存的流程。

Mihomo 实际切换测试可通过 `SUBBOOST_MIHOMO_PATH` 指向本机内核，再运行 `packages/core/src/generator/mihomo-dialer.integration.test.ts`。测试仅使用本机模拟代理，验证直连失败后的中转与恢复后的回切。
