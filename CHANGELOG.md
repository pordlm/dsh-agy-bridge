# Changelog

All notable changes to `@pordlm/dsh-antigravity-bridge` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.6.6] - 2026-12-03

### Changed

- **README 重写**：开头直接讲「把本机 gy 接进 DSH」与七项能力，新增两张面板截图（ssets/readme/panel-permission.png、ssets/readme/dispatch.png），把「边界与安全」整节后移，事实一条未删。
- package.json 的 iles 增加 ssets/readme/*.png，截图随 npm 包与便携包分发；便携包条目数 36 → 38。

### Notes

- 纯文档与打包改动，运行时行为与 0.6.5 完全一致（无 lib/、client/ 变更）。
## [0.6.5] - 2026-12-02

### Fixed

- **全局权限 RPC 被 Typert SRC 描述符要求 `agentId`**：`permissionList` / `permissionRespond` 的**签名去掉 `agent` 形参**（只保留 `request`）。Typert 网关按形参名推断 SRC 描述符，带 `agent` 会让 0.6.4 的全局方法在网关侧重新要求 `agentId`，面板在「未选择 DSH 会话」时又退回 `request_failed`。`permissionAuto` 仍保留 `(agent, request)`（会话级开关，只由面板在选定会话后调用）。新增回归：读取方法源码字符串断言这两个方法的形参里不出现 `agent`、而 `permissionAuto` 仍含 `agent`，避免以后被 SRC 推断再咬。
- **`requireOwner` 在无调用方身份时 fail-closed**：面板路径没有 agent 身份，传 `requireOwner: true` 的请求一律按 `not_owner` 拒绝（返回体带 `ownerAgentId`），不会因为「无法比较」而放行。
- **决策审计补 `scope` 与 `callerAgentId`**：`permission-audit.jsonl` 的每条决策现在记录本次授权范围（`once` / `kind` / `all`；自动审批记为命中的 `all`/`kind`）与调用方（面板路径写空字符串而不是缺字段），`decidedBy='panel'` + `ownerAgentId`/`conversationId` 不变。
- **补 10 个面板中文文案**：`desktop.detect` / `desktop.detecting` / `desktop.detectDisabled` / `desktop.detectNone` / `desktop.detectFound` / `desktop.detectFailed`、`permission.approveOnce`、`sidebar.chooseSession`、`nativeActivity.localDerivedNote` / `nativeActivity.truncated`（中英各 10 条，`client/index.js` 已用 `node scripts/build-client.mjs` 重新生成）。
- **唤醒等待者永不回来的 owner 时不再无限轮询**：`wakeOnce` 的 `!live` 分支原先只把 job 留在 `wakeState='pending'` 并每 `pollMs` 重试一次（实测两个 11 月遗留 job 各累积 12–14 万次尝试，并在每次尝试时重写 9 MB 的 `state.json`）。现在累计 75 次轮询（默认 `pollMs=4000` 约 5 分钟）后置 `wakeState='failed'`、写 `lastInterrupt.code='AGY_WAKE_AGENT_NOT_LIVE'` 并停止重试；回复仍可用 `antigravity_read` 按 jobId 读取。新增 `wake-member-test` 回归用例（75 次后停止、之后 5 次不再增长、落盘一致）。
- **心跳只处理真正欠唤醒的 job**：`tick()` 原先对每个 `replied` job 都调一次 `maybeWake`，已投递/已抑制的 job 每 4 秒各写一行 `wake-rejected … already_triggered`（`state.json.log` 约 34 MB/h 的主要来源）。现在只处理 `wakeState === 'pending'` 的 job；实测重载后 12 秒内日志增量为 0 字节、`state.json` 不再被每轮重写。

### Changed

- 未改动 `permissionPolicy` 默认值、工具面（仍 11 个，模型侧仍只有 `antigravity_permission` 的 `action='list'`）与 `permissionAuto` 的 agent 作用域。
## [0.6.4] - 2026-12-02

### Fixed

- 侧栏面板在**未选择任何 DSH 会话**时调用 `permissionList`/`permissionRespond` 返回 `request_failed`：这两个 RPC 之前生成的描述符仍是 agent 作用域（`scope:{context:'agent',wire:'agentId'}` + 参数含 `lookup:'agent'`），Host 解析不到 agent 时在进入方法体前就失败。现在它们是**全局 RPC**（无 agent 绑定，参数只剩 `request`），面板无会话绑定时也能取到真实待审条数并完成决策；方法签名仍为 `(agent, request)`，对空 agent 容忍（`callerAgentId` 为空字符串）。
- 决策审计继续记录 `decidedBy='panel'` 与 `ownerAgentId`/`conversationId`；`permissionAuto` 保持 agent 作用域（只由面板在选定会话时调用，模型侧仍不可达）。

## [0.6.3] - 2026-12-02

### Changed

- 侧栏 Antigravity 面板的**待审列表改为全局**：打开即调用 `permissionList`（不带 `sessionId`），不再依赖 `useSessions` 是否返回会话；即使会话下拉只有「—」，待审卡片照常显示，并新增「暂无可用会话」提示而不遮挡列表。
- 待审卡片显示 `permissionId`、标题/命令摘要、`createdAt`/`expiresAt`、**DSH 会话 id** 与 **ACP conversationId**（缺失显示 `—`），并提供「允许一次 / 允许同类 / 允许全部 / 拒绝」四个按钮。
- `permissionRespond` 允许人类面板跨 owner 决策（审计记录 `decidedBy='panel'` 与 owner/conversation），仅在显式传 `requireOwner: true` 时保持「跨 owner 一律拒绝」；`pendingCount` 与全局列表一致。

## [0.6.2] - 2026-12-02

### Changed
- **权限审批改为原生审批优先**：阻塞型工具（`antigravity_send` / `antigravity_wait` / `antigravity_read`）在 turn 内通过 `ctx.approval.request()` 让 DSH 自带审批 UI 决策，`lastPermission.decidedBy='native-approval'`；turn 外或审批服务缺失时只输出「待审：…」提示行。取消常驻 composer dock 方案（t22 改向）。
- 会话级自动审批改为桥侧直接 `allow_once`（`decidedBy='auto'`），不再依赖面板 RPC。
- 新增只读 RPC `permissionList` / `permissionAuto`（面板/Host 用，模型不可达）与可选的 `scope`（once/kind/all）决策扩展。

- **唤醒投递失败可自愈（0.6.2）**：唤醒投递失败后按 5s → 20s → 60s 指数退避自动重试，最多 3 次（`wakeAttempts`），成功时 `wakeDeliveredVia='retry'`；未送达的唤醒落盘为 `pendingWake`（`jobId`/`attempts`/`nextAt`/`lastError`），插件重启或下一轮 tick 补投一次，成功后清除；三次仍失败停在 `wakeState='failed'`（`lastInterrupt` 保留原始原因）。重试只重投已缓存的回复文本，**绝不重发 ACP session/prompt、绝不重跑 job**。`antigravity_read` 显示重试次数/待补投计划/最近错误，`antigravity_list` 支持 `wake_failed: true` 筛出唤醒失败的 job。

### Fixed
- `antigravity_cancel` 输出 schema 缺 `permissions[].decidedBy` / `optionId`，真机报 `value.permissions[0].decidedBy is not a declared property`；read/wait/list/cancel 四个 schema 已与真实写入形状对齐（含 `pendingPermission.detail`）。
- **人机边界修复（t31）**：
  - `antigravity_wait` / `antigravity_send(wait=true)` 在轮询循环内每约 1s 即时触发 `applyNativeApproval`，不等 `wait` 返回才审批导致 `permissionTimeoutMs` 先超时；决定后 `wait`/`read` 重新读 job 返回最新视图。
  - `allowed-once` 显式只选 `kind === 'allow_once'`，无 `allow_once` 时不再降级为 `allow_always`，改为走兜底提示并记录 `allow_once_missing_no_upgrade` finding。
  - `handlePermissionRequest` 按当前配置复核自动审批（`permissionPolicy === 'ask'` 且 `permissionAuto !== false`），关闭后历史 job 不再生效并进入队列；`setPermissionAuto({ enabled: false })` 同步清理同会话历史 job。
  - 同一 `permissionId` 并发审批幂等去重；新请求取代旧卡时旧 pending 立即置 `cancelled`（`decidedBy='superseded'`）；`antigravity_read` 内置 25s 审批预算，超时只放弃本次等待并保留 `pendingPermission`。
  - `scheduleWakeRetry` / `maybeWake` 仅对真实投递失败计数，结构性原因（`autoWake` 关闭、owner 未恢复、active waiter）不消耗 3 次重试预算也不写 `pendingWake.nextAt`。

## [0.6.1] - 2026-12-01

### Changed

- **包名改为 `@pordlm/dsh-antigravity-bridge`（0.6.1）**：`package.json#name`、`cordis.patch.yml` 的插件 `name`、`lib/index.js` 的 `export const name` 与 preset 引用、`REMOTE_PACKAGE`（面板 Typert 包名）、ACP/模型路由的 `clientInfo.name`、MCP `serverInfo.name`、仓库 URL 与文档品牌统一到新名；`entryId`/`include id`/`preset id`/`DSH_AGY_BRIDGE_*`/`agy-data` 受管标记/状态目录/`machine.json` 位置**全部保持不变**，已部署实例升级时不迁移状态文件；迁移与同步清单见 [docs/RENAME-MIGRATION.md](docs/RENAME-MIGRATION.md)。便携包名随之变为 `dist/pordlm-dsh-antigravity-bridge-0.6.1.zip`。
- **`<stateFile>.log` 按大小轮转（0.6.1）**：新增 `logMaxBytes`（默认 `10485760` = 10 MiB，`0` 关闭）与 `logKeep`（默认 `3`，0..9；`0` = 只截断不保留）两个配置项；超阈值时在写入前把 `.log` 滚成 `.log.1`…`.log.N`，只保留最新的 N 个；轮转/写入失败只告警一次（stderr），绝不影响派发与唤醒。日志内容仍是阶段与错误码行，不含回复正文。

### Removed

- **死代码清理（0.6.1）**：删除 `isolation.error` 相关的两处死分支（`lib/bridge.js` 构造函数告警、`lib/index.js` 的 markdown 与 `isolation` 输出展开）以及 `prepareIsolation` 的陈旧 JSDoc（其语义在 0.6.0 已改为 fail-closed）；`isolation.error` 字段保留为空/缺席以维持输出结构兼容。

## [0.6.0] - 2026-12-01

### Added
- **MCP 双向桥 MVP（0.6.0，默认关闭）**：方向一——`mcpServers` / `mcpScope` 两个新配置项，`session/new`/`session/resume`/`session/load` 从同一处取 MCP 列表（此前三处写死 `[]`），形状是 ACP v1 stdio（`{name,command,args,env:[{name,value}],cwd?}`）；配置在解析期严格校验（名字 `^[a-zA-Z0-9._-]{1,64}$` 且唯一、`command`/`cwd` 绝对路径、`args` ≤32、`env` ≤16 且只允许 `DSH_AGY_BRIDGE_*` 并支持 `${VAR}` 展开、禁用 `PATH`/`NODE_OPTIONS`/`LD_PRELOAD`/`DYLD_*`/`GEMINI*`/`GOOGLE*`/其它 `DSH_*`），非法配置报 `AGY_MCP_CONFIG_INVALID` 且只回显字段路径与变量名（从不回显 env 值）；`mcpServers` 只能由部署者写在 `cordis.patch.yml`，面板与 agent 工具都改不了（user-only 授权边界），原生模型路由仍不注入（`mcpServers: []` 有门禁断言）。方向二——同仓只读 stdio MCP server `node lib/mcp-server.mjs`（JSON-RPC 2.0 一行一条、`initialize` 不盲目回显版本、未知方法 `-32601`、参数非法 `-32602`、单条 >1 MB → `-32600`、EOF 退出 0）：默认只开 `bridge_status`/`bridge_relay_brief`，`bridge_list_jobs`/`bridge_read_job` 需显式加入 `DSH_AGY_BRIDGE_MCP_TOOLS` 白名单并配置 `mcpScope`（未配 → `scope_required`、跨 owner → `not_owner`、未启用 → `tool_disabled`）；不写 `state.json`、不建 job、不派发/取消、不提供任何 DSH 团队工具。`antigravity_config` 新增 `mcp` 输出（只给 name/command/argsCount/envNames/scope，不含 env 值）。离线回归 326→358 例（含「mock 抛回的 `session/new.params.mcpServers` 等于配置」的注入证明与 server 协议/白名单/scope 用例），工具桥门禁 63→64 例（新增「MCP 注入不进入原生模型路由」）。
- **Headless 一次性执行（0.6.0）**：新增工具 `antigravity_run`（工具数 10→11），直接跑 `agy --print --output-format stream-json` 并返回最终文本/用量/sessionId/事件摘要，不建 job、不写 `state.json`/`native-sessions.json`、不唤醒成员、不自动重发。命令固定使用 `--print`（短提示走 `--print=<文本>`，长/含换行提示改 `--print=` + `--input-format stream-json`，stdin 写一行 user frame 后立即 EOF，两者不混用），超时以带单位的 `--print-timeout <n>s` 透传（默认 300s、上限 1800s，进程在 +5s 宽限后强杀）；永不向顶层命令传 `--gemini-dir`/`--app-data-dir`/`--process-per-session`/`--worker`/`--dangerously-skip-permissions`（`agyPrintArgs` 出现即在启动时报配置错误）。结束判定唯一依据 `result` 事件 `subtype === 'success'`（不看 `proc.exited`/`is_error`），并覆盖 stream-json 分片、8 MB 超长单行、EOF 半行截断与非 JSON 行；`--dry-run` 打印脱敏 argv 与截断 stdin 预览；子进程环境丢弃 `DSH_*` 与凭据类变量；`allow_resume`+`conversation_id` 才把会话数据复制到临时 HOME 并透传 `--conversation`；数据目录不可写会在 spawn 前返回 `AGY_HEADLESS_DATA_DIR_UNAVAILABLE`；并发上限 `headlessMaxConcurrent`（默认 2）超出返回 `AGY_CONCURRENCY_LIMIT`（`details.scope='headless'`）。新增离线门禁 `scripts/headless-test.mjs`（53 例，假 `agy --print`）。
- **交互式权限卡片（0.6.0，opt-in `permissionPolicy: 'ask'`）**：ACP `session/request_permission` 不再只能按全局策略同步答复，而是进入该 job 的待审队列（`permissionId` / `title` / `toolCallId` / `kind` / `options` / `requestedAt` / `expiresAt`），由人类在 Web 面板点击「允许一次 / 拒绝」决策，经新 RPC `permissionRespond` 回写 ACP。模型侧只新增**只读**工具 `antigravity_permission`（`action="list"`，工具数 9→10），批准/拒绝只能由人类面板触发，跨 owner 一律 `not_owner`；同一 job 同时只有一个 pending，重复请求按 `busy_pending` 拒绝。无决策时 `permissionTimeoutMs`（默认 `120000`，`0` = 不设定时器）到期按拒绝处理（`decidedBy='timeout'`）；重载/退出/取消把 pending 置 `cancelled`（`decidedBy='restart'|'shutdown'|'cancel'`），并在 `<stateDir>/permission-audit.jsonl` 留审计（>5 MB 轮转）。`antigravity_read`/`list` 新增 `pendingPermission`/`lastPermission` 字段，`antigravity_wait` 超时遇 pending 时返回 `permissionPending`+`pendingCount` 提示。默认 `permissionPolicy: 'reject'` 时行为与 0.5.7 完全一致；离线回归 296→326 例（同意/拒绝/超时/取消、模型不可批准、跨 owner 拒绝）。
- **并发隔离（0.6.0，opt-in）**：`agyIsolation: 'per-instance'` 为每个实例生成独立 `agy` 数据目录（`<state.json 目录>/agy-data/<label|v1>-<fingerprint12>/`，含 `.bridge-agy-data.json` 受管标记），解决多宿主共用默认目录时两人同时 `session/new` 必现 `Internal error` 的问题；`agyDataDir`（绝对路径，优先于 per-instance）、`agyDataLabel`（`^[a-z0-9-]{0,24}$`）、`agyProcessPerSession`（追加 `--process-per-session`，仅隔离同进程内会话状态）、`agyMaxConcurrentPrompts`（默认 0 = 不限，超出返回 `AGY_CONCURRENCY_LIMIT`，不排队不重发）、`agyDataGcRetain`（默认 0 = 不清理；只清理受管且 >7 天未改的目录，job 在途或开启 `--process-per-session` 时跳过）。`antigravity_config` 新增 `isolation` 输出对象，启动日志与 job 派发日志新增 `agy-isolation …` 行以区分目录层与进程层隔离。默认值全部复刻 0.5.7：argv 仍为 `['acp']`，不建目录、不限并发。离线回归新增 22 例（296 例全通过），其中假 ACP 夹具复现共享目录冲突并在 `per-instance` 下消除。

- **client bundle 构建脚本（0.6.0）**：新增 `scripts/build-client.mjs`，从 `client/locale.js`、`client/panel.js` 与 `lib/web-remote.js` 的 Remote 描述符生成 `client/index.js`，幂等（连续两次生成字节一致），`--check` 漂移检测可直接挂门禁（不一致时非零退出并打印 unified hunk 位置，`--print` 预览、`--root` 指定其它检出目录），取代 0.5.7 的手工逐字同步；同时补回 0.5.7 手工同步时丢失的 `desktopDetect`（桌面探测）功能与描述符。
- **工具面汇总**：`antigravity_*` 工具 9 → 11（新增只读 `antigravity_permission` 与 `antigravity_run`），`scripts/output-check.mjs` 的 `REQUIRED_TOOLS` 同步到 11 项，README §4 工具表与门禁口径一致。

### Changed
- **上架准备：市场展示名「Antigravity Bridge」**：新增 [docs/MARKETPLACE.md](docs/MARKETPLACE.md)（展示名、一句话描述、安装源要求、市场索引条目草案、npm 名称可用性矩阵与命名决策）与 [docs/RENAME-MIGRATION.md](docs/RENAME-MIGRATION.md)（改名时需要原子切换的代码行、profile 字段与状态目录迁移步骤）；README 标题与首段改用展示名并链接两份文档，`package.json` 补充面向市场的 `description` 与 `keywords`。**包名仍是 `dsh-agy-bridge`**，`entryId`/`include id`/`preset id`/状态目录/`REMOTE_PACKAGE` 一律未改，已部署实例行为与 0.6.0 交付物不受影响。

### Known issues
- 目标 npm 包名 `dsh-antigravity-bridge` 已被第三方占用（owner `qvsix`，2026-09-22 发布 0.2.0，功能是导入本地 Antigravity SQLite 会话），npm 无法以该名发布；候选名可用性与三选一决策见 `docs/MARKETPLACE.md` §4–§5。

## [0.5.7] - 2026-11-30

### Fixed
- **面板思考强度按模型目录动态呈现**：`lib/web-remote.js` 的 `capabilities()` 与 `refreshModels()` 优先从 `model-catalog` 读取每模型的 `efforts`（新增 `modelEfforts` / `degradedModels`，顶层 `efforts` 按「目录优先 → `config.efforts` → `['low']`」三级兜底）；`client/panel.js` 渲染与 `setEffort()` 校验改为同源，切换模型时自动联动对应强度档位（`low / medium / high / xhigh`），不支持或探测降级时显示明确提示且不清空列表、不静默丢弃已选强度。
- **桥重载/关闭不再导致旧 job 永久占锁**：`Bridge.dispose()` 在关闭前记录中断信息并结束在途任务，同时为无在途观察的 ACP `acceptance_unknown` job 补齐 `antigravity_cancel` 显式解除桥侧锁路径（`acp_released_by_user`，只释放桥侧占用、不重发）。

### Added
- **打断与唤醒失败可观测字段**：在 `Bridge` job 记录与 `antigravity_read` / `antigravity_list` / Web 视图中按需暴露 `lastInterrupt`（`{ at, phase: 'before_write' | 'after_write', code, message }`）与 `wakeFailureCount`，无异常时省略；同步在 `antigravity_relay_brief` 与文档中明确「失败一次性、可观测、不自愈、需外层重试，插件不自动重发 `session/prompt`」。

### Changed
- 版本号 `0.5.6` → `0.5.7`；工具数保持 9 个，`peerDependencies` 与 `engines` 不变。

## [0.5.6] - 2026-11-26

### Fixed
- 补充 `engines.dsh`（与 `peerDependencies["@deepseek-ai/dsh-llm"]` 同范围 `>=0.2.0-0 || >=0.2.1-0 || >=0.2.2-0 || >=0.3.0-0`）：市场与清单侧优先/直接读取 `engines.dsh`（awesome-dsh-plugin 的 `scripts/lib/release-manifest.mjs:19`、npm 采集 `scripts/probe-npm.mjs:111`；dsh-market 的 `src/discovery-compatibility.ts:208`），此前缺少该字段时市场索引侧兼容性显示为未知，而 `peerDependencies` 仅用于安装侧 ERESOLVE 校验，两者口径不一致。

### Changed
- 版本号 `0.5.5` → `0.5.6`；再次声明仍只支持 DSH `0.2.x`（`0.3.0-rc.x` 属兼容带，不代表支持 `0.3` 正式版）。

## [0.5.5] - 2026-11-26

### Fixed
- `peerDependencies["@deepseek-ai/dsh-llm"]` 由 `>=0.2.1-rc.4` 改为逐 minor/patch 预发布分支 `>=0.2.0-0 || >=0.2.1-0 || >=0.2.2-0 || >=0.3.0-0`（`0.2.0`–`0.2.2` 三条 patch 线；未来 `0.2.3-rc.x` 需再补 `|| >=0.2.3-0`）；旧范围在默认 semver（npm/pnpm 安装校验）下不匹配预发布宿主 `0.2.2-rc.5`，会触发 ERESOLVE/peer 警告。

### Changed
- 版本号 `0.5.4` → `0.5.5`；明确仍只支持 DSH `0.2.x`（`0.3.0-rc.x` 通过属兼容带，不代表支持 `0.3` 正式版）。

## [0.5.4] - 2026-11-25

### Added
- **机器身份与状态隔离**：新增 `lib/machine-identity.js`（`<stateDir>/machine.json` 原子生成与损坏隔离），接入 `state.json`、`native-sessions.json`、`desktop-target.json` 三处状态，外来 `machineId` 文件只改名隔离（`*.foreign-*`）不删除，legacy 文件自动补写。
- **便携包白名单构建**：新增 `scripts/build-portable.mjs`（支持 `--verify-only` 与输出 `dist/dsh-agy-bridge-<version>.zip`），严格按白名单打包并拒绝运行期状态、密钥与数据库文件。
- **桌面只读探测按钮**：`lib/web-remote.js` 新增 `desktopDetect` 只读 RPC，`client/panel.js` CLI 状态卡新增「识别本地 Antigravity」按钮与中英 locale 文案。

### Fixed
- **live 收尾 EBUSY**：`AcpStdioTransport.close()` 改为异步等待子进程退出（3s 超时强杀/Windows `taskkill /T /F` 兜底），并在 `adapter.dispose()` / `ctx.effect` 中透传等待。

## [0.5.3] - 2026-11-25

### Changed
- **`AGY_ACP_SYSTEM_CHANGED` 自愈重基线**：`systemText` 摘要变化且末尾存在新增连续 `user` 输入时，复用原子重基线机制自愈重建会话（新会话只收到末尾连续 `user` 段，**前文不进入新会话**）；连续重基线超过 `MAX_CONSECUTIVE_REBASELINES = 3` 抛出 `AGY_ACP_REBASELINE_LIMIT_EXCEEDED`；工具回复轮等末尾无新增 user 的形状仍硬拒并保留原绑定（纯 `assistant` 收尾由 `planRequest` 前置拦截为 `UNSUPPORTED_HISTORY`）。

## [0.5.2] - 2026-11-25

### Added
- **绑定账本与重基线重置**：新增 `antigravity_reset_session` 工具（活跃/inFlight 时返回 `AGY_ACP_RESET_BUSY`），写入重基线墓碑并支持原子重基线；设置 `MAX_CONSECUTIVE_REBASELINES = 3` 上限。
- **五类历史失配拆码**：将历史校验拆分为 `AGY_ACP_HISTORY_REPLAYED`、`AGY_ACP_HISTORY_MULTI_ASSISTANT`、`AGY_ACP_HISTORY_TOOL_ORDER`、`AGY_ACP_HISTORY_HASH_MISMATCH`、`AGY_ACP_HISTORY_SHAPE`，无绑定无墓碑多轮导入拒绝为 `AGY_ACP_BINDING_UNKNOWN`。
- **模型目录容错与刷新**：单次 `session/new` + scratch 会话补齐 effort（单模型超时默认 `6000ms`），单模型失败仅标 `degraded`；全成功 TTL `300s`、存在降级走 `30s` 退避；Web 面板 CLI 卡片按钮行新增「刷新模型目录」按钮与只读 `refreshModels` 端点。
- **桌面备用通道 v1**：新增 `antigravity_desktop_pin` 工具（`action=pin|clear|status`）与 `desktopStatus`/`desktopPin` Remote 方法；支持面板三态、运行期 `desktop-target.json` 原子写、六步只读身份校验、`effective.source='desktop_window_current'`、键盘注入与轮询读回、无 `busy` 归属交付及 `antigravity_cancel` 解除 `acceptance_unknown` 窗口锁（`desktop_released_by_user`）。
- **真机验证里程碑**：2026-11-25 完成桌面通道单轮真机验证（pin / 键盘注入 / 读回 / 点击 Send / 归属交付，回复「好的」；cancel 解锁后立即再发回复「已解锁」）。

### Changed
- 工具面扩展至 **9 个**（全部通过 DSH JSON Schema 子集预检）。
- 桌面错误码全仓归一为 `desktop_disabled`、`desktop_target_changed`、`desktop_target_unverified`、`desktop_permission_pending`。
- 校准 `lib/desktop.js` `capabilities().evidence` 与 `docs/DETAIL.md` 真机披露口径。

### Fixed
- 修复面板「刷新模型目录」失败时误清空旧列表与挤动三列布局的问题，改为保留旧列表并标注上次可用时间。
- 修复桌面驱动会话链接对比对 query 敏感及 `pid-only` 选窗未过滤无 Document 窗口的问题。
- 修复 `ValuePattern.SetValue` 在 Electron 富文本框静默无效及写后重扫竞态导致的 `readback_mismatch` / 未清空问题。
- 修复桌面 `acceptance_unknown` job 长期占用窗口锁导致无法再发的问题。

## [0.5.1] - 未发布（内部版本，随 0.5.2 一并发布）

### Fixed
- 修复 `package.json` 的 `files` 打包清单遗漏 `lib/uia-driver.ps1` 的问题（避免打包发布时触发 `desktop_driver_missing`）。

## [0.5.0] - 未发布（内部版本起点，随 0.5.2 一并发布）

### Added
- 0.5.x 内部版本起点（工作树版本号，未单独发布、无独立 tag/Release），开启绑定账本与模型目录改造。

### Fixed
- 修复重放时跳过 assistant reasoning 块、内联思考隔离及面板文案与样式打磨（来自未打 tag 提交 `6a9bb56`）。

