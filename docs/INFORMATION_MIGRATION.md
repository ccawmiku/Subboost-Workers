# VPS 流量信息订阅迁移

迁移工具适用于 `vless-traffic-subscription` 的 `7d40d5b` 版本。导出读取旧 Worker 的 KV 快照或离线副本。导入通过现有 Cloudflare Access 管理接口创建两个独立来源和一个聚合订阅，再将新上报配置部署到各采集主机。旧 Worker 及其订阅凭据可以在验证期间继续使用。

## 原服务与迁移映射

| 原服务 | SubBoost |
| --- | --- |
| `TRAFFIC` KV 的 `node:huanayun` 与 `node:azure` | 各自独立的来源，节点 ID 保留为 `huanayun`、`azure`，输出顺序相同 |
| 快照 `epoch`、`usedBytes`、`sampledAt` | 校验导出包中的周期和累计值，在 SubBoost 保存完整名称和原采样时间 |
| 收到旧样本后最多约 12 小时视为有效 | 每个来源预设 43 200 秒。过期继续输出最后名称，状态标记位于后台和 `X-Information-Stale` 响应头 |
| `/provider` | 新订阅链接的 `provider`，格式为 Clash/Mihomo 的 `proxies` 列表 |
| `/sub` | 新订阅链接的 `config`，含一个手选组和 `MATCH,REJECT` |
| `/vless` | 新订阅链接的 `vless`，包含 Base64 编码的 VLESS 占位链接 |
| `/status` | 管理页和受 Access 保护的管理 API。旧接口在并行验证时仍可对照 |
| 占位 UUID 尾号 `0001`、`0002`，路径为 `/traffic-only/<id>` | 保留两条占位 UUID，新路径为 `/information-only/<uuid>`，服务器使用保留的 `.invalid` 域名 |
| 北京时间 00:00、06:00、12:00、18:00 推送 | 沿用原推送 timer，订阅保留 `profile-update-interval: 6` |

旧服务由公网网卡收发字节和原有 `xray-quota status` 分别产生统计。网卡与配额计数器发生重置时，原采集器继续从持久累计值计量，新的统计基准只通过人工更改 epoch 建立。迁移后的推送服务导入已安装的原采集器并调用一次 `sample()`，将同一采样快照送往新、旧接口。分钟级持久化、启动和关机检查点依旧由现有 unit 执行。采集器格式化名称时依旧按十进制 GB 截断到一位小数，超额显示 `0.0G`。SubBoost 只接收名称和采样时间。

原系统的真实 VLESS 配置和配额保护继续独立运行。Beszel 覆写钩子匹配的是实际代理端点，应继续引用真实节点。展示型节点被选作代理时会失败，自动测速、负载均衡和故障转移应排除这些节点。

## 1. 导出与演练

需要 Python 3.10+。先在仓库外建立权限受限的工作目录，备份旧受保护清单和每台采集主机上的 `config.json`、`state.json`。不要将这些文件加入 Git。

准备一份旧 Workers KV 命名空间的只读访问凭据。使用在线导出时，工具只发起两次读取，命名空间 ID 来自保护清单。

```bash
TOOL=local/scripts/information-migration/migrate.py
umask 077
MIGRATION_DIR="$(mktemp -d)"

python3 "$TOOL" export \
  --manifest "$LEGACY_MANIFEST" --account-id "$CF_ACCOUNT_ID" \
  --kv-token-file "$KV_READ_TOKEN_FILE" \
  --output "$MIGRATION_DIR/bundle.json"
```

使用离线导出时，从旧 KV 获取键 `node:huanayun` 与 `node:azure` 的原始 JSON 值，分别存为 `huanayun.json`、`azure.json`，再执行相同导出。

```bash
python3 "$TOOL" export --manifest "$LEGACY_MANIFEST" \
  --kv-directory "$KV_EXPORT_DIR" --output "$MIGRATION_DIR/bundle.json"

python3 "$TOOL" verify --bundle "$MIGRATION_DIR/bundle.json"
python3 "$TOOL" import --bundle "$MIGRATION_DIR/bundle.json" --dry-run
```

导出包只包含迁移所需的名称前缀、周期、流量基准、累计量、采样时间与顺序。SHA-256 可验证传输完整性，导入同时重新计算名称并验证各字段与包结构。导出缺失节点、周期不一致、累计值低于基准或采样时间超出时钟范围时停止。保留任意已归档的过期样本，避免依赖已经过四舍五入或截断的展示数字恢复计数。

## 2. 导入并验证初始值

确保新 SubBoost 实例已执行 D1 迁移，管理路径已启用 Access，机器上报及读取路径可达。为导入命令准备受保护的文件，内容是目标域上已登录人工管理员的 `CF_Authorization` Cookie 的值。使用短期会话和权限为 0600 的文件。以回环地址模拟时可以沿用项目开发环境的本地 Access 配置。

```bash
python3 "$TOOL" import --bundle "$MIGRATION_DIR/bundle.json" \
  --origin "$SUBBOOST_ADMIN_ORIGIN" --access-session "$ACCESS_SESSION_FILE" \
  --receipt "$MIGRATION_DIR/receipt.secret.json" --apply

python3 "$TOOL" verify --bundle "$MIGRATION_DIR/bundle.json" \
  --access-session "$ACCESS_SESSION_FILE" \
  --receipt "$MIGRATION_DIR/receipt.secret.json"
```

导入按步骤保存回执。连接中断时，用同一个导出包、订阅名称和回执重试。工具利用迁移备注和订阅名称恢复已创建的对象。导入完成前不要编辑这些对象。单个回执仅允许一个导入进程。如果异常停止留下 `receipt.secret.json.lock`，先确认对应进程结束再移除锁文件。旧身份在一个 SubBoost 实例中只分配一次，因此同一迁移应持续使用同一回执。

回执含有来源 Token 以及 `provider`、`config` 和 `vless` 三种读取链接。工具只打印操作结果。CLI 核对管理区的节点名称、采样时间、有效期，以及三种订阅的顺序、占位地址、UUID 和过期响应头。导入之后再进行凭据轮换时，应更新离线保存的对应链接和采集配置。

## 3. 逐台切换推送

使用每台采集主机上当前的受保护配置和状态生成新推送配置。先省略 `--output` 检查统计值和文件，再指定一个新文件写入新配置。示例中的 `LEGACY_CONFIG` 与 `LEGACY_STATE` 可以指向对应主机的受保护副本。在另一台机器上执行时，使用它自己的文件并将节点 ID 改为 `azure`。

```bash
python3 "$TOOL" collector-config --bundle "$MIGRATION_DIR/bundle.json" \
  --receipt "$MIGRATION_DIR/receipt.secret.json" --node huanayun \
  --legacy-config "$LEGACY_CONFIG" --legacy-state "$LEGACY_STATE" \
  --mode dual --output "$MIGRATION_DIR/huanayun.secret.json"
```

通过受信渠道将配置和 `local/scripts/information-migration` 目录复制到对应主机的受保护临时目录。在采集主机上先检查再启用新 push drop-in。脚本会核对已安装的原采集器版本和 unit，确认当前状态与导出周期一致。安装会触发 `daemon-reload`；采样与推送 timer 保持原定计划。

```bash
sudo sh install-collector.sh --dry-run ./huanayun.secret.json
sudo sh install-collector.sh --install ./huanayun.secret.json
sudo systemctl start vless-traffic-push.service
sudo journalctl -u vless-traffic-push.service -n 12
systemctl list-timers 'vless-traffic-*'
```

日志通过 `destinations.legacy` 和 `destinations.subboost` 分别记录本次推送状态，不包含凭据或订阅 URL。若一端失败，另一端仍尝试投递。收到 409 时先核对服务器时间和观察时间，避免将旧采样重新包装成新值。收到 401 时核对来源状态和对应 Token。收到 302 时检查机器上报路径的 Access 应用与路由，采集器不会将凭据随重定向发送。

在一次两台主机均成功推送后，比对新旧状态与三种订阅。KV 在不同位置可存在短暂传播延迟，旧接口较新端落后时稍后重试。

```bash
python3 "$TOOL" verify --bundle "$MIGRATION_DIR/bundle.json" \
  --access-session "$ACCESS_SESSION_FILE" --receipt "$MIGRATION_DIR/receipt.secret.json" \
  --legacy-manifest "$LEGACY_MANIFEST"
```

让采集器在双推模式经历至少一个计划周期。通过原有 SubBoost 编辑器把已有 URL 替换为新的 `provider` URL，保留来源记录、智能匹配设置和原策略组。刷新后检查两个节点的位置、选中状态及策略组引用。已单独使用旧 `/sub` 或 `/vless` 的客户端可以各自更换到新 `config` 或 `vless` 链接。独立展示配置的新手选组称为「信息节点（不可连接）」。新订阅使用独立凭据，旧链接在旧服务仍运行并继续收到双推时保持可用。

## 4. 收尾与回滚

完成新旧并行验收后，可以为两台采集器分别生成 `--mode subboost` 配置并重跑安装步骤，以停止旧上报。旧端会按照原 12 小时规则保留并标记最后快照。关闭旧 Worker 属于独立的部署操作，迁移工具没有停用接口。

如需回滚，每台主机移除本次增加的 drop-in 并触发一次旧版推送。该命令继续使用原配置、原 state、原推送 Token 和正在运行的 timer。

```bash
sudo sh install-collector.sh --rollback
sudo systemctl start vless-traffic-push.service
```

恢复客户端原订阅链接，在 SubBoost 内替换回原 URL 后刷新并检查策略组。保留原服务凭据直至回滚窗口关闭。旧 Worker 必须继续可达，恢复旧版推送才会成功。计数过程中已写入 state 的新数据要保留。历史备份用于灾难恢复，正常回滚无需恢复旧 state。
