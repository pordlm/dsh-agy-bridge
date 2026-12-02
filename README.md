# Antigravity Bridge（`@pordlm/dsh-antigravity-bridge`）

把本机 Antigravity CLI（`agy`）的官方 `agy acp` 通道接进 DeepSeek Harness（DSH），让 `agy` 成为 DSH 里可派遣的任务执行体：
支持派任务、等回复、人工审批、并行隔离、headless 一次性执行、MCP 只读桥，以及将 `agy` 模型注册为原生 provider（另含显式 opt-in 的 Windows UIA 桌面备用通道）。
插件向 DSH 注册 **11 个** `antigravity_*` 工具；包名自 `0.6.1` 起为 `@pordlm/dsh-antigravity-bridge`（市场与迁移说明见 [docs/MARKETPLACE.md](docs/MARKETPLACE.md)、[docs/RENAME-MIGRATION.md](docs/RENAME-MIGRATION.md)）。

![权限卡片：DSH 侧栏里人工审批 Antigravity 的工具调用](assets/readme/panel-permission.png)
待审请求进入「全局待审」区，不绑定 DSH 会话；模型只能只读查看，允许一次/允许同类/允许全部/拒绝只能由人类点。

## 功能一览

- **持久 job 与唤醒**：任务以持久 job 追踪状态、缓存最终回复并在完成后自动唤醒归属 Agent；唤醒投递按 5s→20s→60s 退避重试，等待超时不丢状态，归属 Agent 持续离线时置 `wakeState='failed'` 与 `AGY_WAKE_AGENT_NOT_LIVE` 便于排查。
- **交互式权限卡片（`ask` / once / kind / all）**：`permissionPolicy: 'ask'` 将权限请求转交人工审批，支持允许一次、同类、全部与拒绝四档决策并写审计。
- **并发隔离与 `agyMaxConcurrentPrompts`**：可选 `per-instance` 独立数据目录与 `--process-per-session` 消除多宿主 `session/new` 冲突，支持全局并发上限。
- **`antigravity_run` headless 一次性执行**：直接运行 `agy --print --output-format stream-json` 返回文本与用量，不建 job、不写 state、不唤醒。
- **MCP server 与 `mcpServers` 注入**：向 ACP 会话同源透传经严格校验的 stdio `mcpServers`，并随包提供 fail-closed 只读 stdio MCP server。
- **原生 provider**：向 DSH 模型选择器注册原生 Gemini provider，通过 `agy acp` 执行纯文本增量多轮对话，与任务 job 独立。
- **桌面探测 / 桌面备用通道**：支持只读 UIA 窗口探测与 `pin` 固定，显式传 `transport="desktop"` 时走已固定窗口受控派发。

## 派遣与面板

Web 面板挂载于 DSH 侧栏，集成 CLI 状态与登录入口、模型目录刷新、桌面窗口探测及任务派遣表单，实时展示 job 阶段、权限记录与原生会话活动链。

![派遣表单：选择通道、模型与思考强度后派发任务](assets/readme/dispatch.png)
可选通道（ACP 默认 / 桌面备用）、模型、思考强度，支持 Host 路径引用与文件附件；可派遣、取消、刷新状态、读回回复。

## 三条入口

1. **任务工具（持久 job）**：通过 11 个 `antigravity_*` 工具派发、等待、读取或取消持久 job；`antigravity_run` 另提供无状态一次性 headless 执行。
2. **Web 面板（侧栏）**：与任务工具共用同一套 `Bridge`、job、owner 校验、附件 receipt 解析、取消与自动唤醒实现。
3. **原生 provider**：在 DSH 模型选择器中直接使用 `agy acp` 纯文本多轮能力，会话账本（`native-sessions.json`）与任务 job（`state.json`）分离管理。

## 安装与启用

1. 确保本机已安装 Antigravity CLI 且 `agy` 在 `PATH` 中可执行，或在配置中将 `agyExecutable` 设为绝对路径。
2. 作为 DSH bundle 安装后，`cordis.patch.yml` 注入 `antigravity-bridge`（主插件）与 `antigravity-bridge-preset`（配套零工具预设）两个条目。
3. 自 `0.5.1` 起，`package.json` 的 `files` 必须包含 `lib/uia-driver.ps1`，否则发布包缺少桌面 UIA 驱动（触发 `desktop_driver_missing`）。
4. 启用或更新 bundle 后需执行一次热重载（先关闭该 bundle 再重新开启），使最新配置与代码生效。
5. 宿主兼容 DSH `0.2.x`（含 `0.2.2-rc.5`）；`0.3.0-rc.x` 落在兼容带内但**未验证**，不代表支持 `0.3` 正式版（`engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh-llm"]` 同范围）。

```yaml
- insert:
    - id: antigravity-bridge
      name: '@pordlm/dsh-antigravity-bridge'
      config:
        agyExecutable: 'agy'
        agyArgs: ['acp']
        permissionPolicy: 'reject'
        agyIsolation: 'inherit'
        headlessEnabled: true
        mcpServers: []
        desktop: { enabled: false, target: null }
    - id: antigravity-bridge-preset
      name: '@pordlm/dsh-antigravity-bridge/preset'
      config: {}
```

## 配置

| 核心键 | 默认值 | 说明 |
| --- | --- | --- |
| `agyExecutable` / `agyArgs` / `cwd` / `stateFile` | `'agy'` / `['acp']` / `''` / `''` | CLI 路径、默认子命令、工作区回退目录与状态文件路径（绑定 `machine.json`）。 |
| `pollMs` / `waitPollMs` / `autoWake` / `maxReplyChars` | `4000` / `900` / `true` / `20000` | 唤醒轮询（ms）、等待轮询（ms）、完成自动唤醒开关与回复最大字符数。 |
| `maxAttachments` / `maxAttachmentBytes` / `maxTotalAttachmentBytes` | `10` / `10485760` / `20971520` | 附件数量上限、单文件上限（10 MiB）与总字节上限（20 MiB）。 |
| `defaultModel` / `defaultEffort` / `modelProvider` / `model` / `models` / `efforts` | `''` / `''` / `true` / `''` / `[]` / `[]` | 任务默认模型/强度、原生 provider 开关、静态模型项与兜底强度列表。 |
| `permissionPolicy` / `permissionTimeoutMs` / `acpToolBridge` / `acpPermissionPolicy` | `'reject'` / `120000` / `false` / `'reject'` | 任务桥权限策略与待审超时（ms，`0` 关闭）、原生工具桥与原生权限策略。 |
| `inlineThought` / `nativeActivityEnabled` / `thoughtSummary` / `logMaxBytes` / `logKeep` / `desktop.enabled` / `desktop.target` | `true` / `true` / `true` / `10485760` / `3` / `false` / `null` | 内联思考、侧栏活动链、思考概况、`<stateFile>.log` 轮转（10 MiB / 保留 3 份）及桌面通道开关与目标。 |

| 并发隔离键 | 默认值 | 说明 |
| --- | --- | --- |
| `agyIsolation` | `'inherit'` | 仅接受 `'inherit' \| 'per-instance'`；目录不可写时 fail-closed 报 `AGY_ISOLATION_DIR_UNAVAILABLE`。 |
| `agyDataDir` | `''` | 显式数据目录（绝对路径），优先级高于 `per-instance`，不参与 GC。 |
| `agyDataLabel` | `''` | 受管目录标签（`^[a-z0-9-]{0,24}$`），落 `<stateDir>/agy-data/<label\|v1>-<sha256前12位>/`。 |
| `agyProcessPerSession` | `false` | 追加 `--process-per-session` 隔离同进程内多会话状态，不放宽同会话串行约束。 |
| `agyMaxConcurrentPrompts` | `0`（不限） | 全局在途 ACP 并发上限；超出直接拒绝（`AGY_CONCURRENCY_LIMIT`），不排队。 |
| `agyDataGcRetain` | `0`（不清理） | 保留最近 N 个带 `.bridge-agy-data.json` 标记且超 7 天未改动的受管目录。 |

| Headless 键 | 默认值 | 说明 |
| --- | --- | --- |
| `headlessEnabled` | `true` | 关闭后 `antigravity_run` 直接返回 `AGY_HEADLESS_DISABLED`，不 spawn。 |
| `headlessTimeoutSec` | `300` | 默认 `--print-timeout`（秒，1..1800），单次调用可用 `timeout_sec` 覆盖。 |
| `headlessMaxConcurrent` | `2` | 同时进行的 headless 子进程上限；超出返回 `AGY_CONCURRENCY_LIMIT`（`details.scope='headless'`）。 |
| `agyPrintExecutable` | `''` | 覆盖 headless 可执行文件（空则跟随 `agyExecutable`）。 |
| `agyPrintArgs` | `[]` | 前置固定参数；严禁含 `--gemini-dir`/`--app-data-dir`/`--process-per-session`/`--worker`/`--dangerously-skip-permissions`。 |
| `agyPrintDataDir` | `''` | `--print` 运行时数据目录（空则用工具专用默认目录），spawn 前预检可写性。 |

| MCP 键 | 默认值 | 说明 |
| --- | --- | --- |
| `mcpServers` | `[]` | 透传给 `agy` 的 stdio MCP server 列表；解析期非法报 `AGY_MCP_CONFIG_INVALID`（不回显 env 值）。 |
| `mcpScope` | `''` | 同仓只读 MCP server 的 owner 过滤（`^[a-zA-Z0-9._-]{1,64}$`）；空则仅启用聚合工具。 |

## 工具清单（11 个）

| 工具名 | 作用 |
| --- | --- |
| `antigravity_send` | 向 `agy acp`（或显式 `transport="desktop"`）派发任务并创建持久 job，ACP 支持新建/续聊、模型、强度与附件。 |
| `antigravity_wait` | 按 job ID 阻塞等待最终回复（支持 progress 模式）；等待超时不丢状态、不消费回复。 |
| `antigravity_read` | 非阻塞读取指定 job 的当前状态、权限记录与已缓存的最终回复。 |
| `antigravity_list` | 列出当前 DSH 会话归属的 bridge job 元数据，不暴露其他会话记录。 |
| `antigravity_permission` | **只读**查看全局待审权限请求与最近决策（`action="list"`），不提供批准或拒绝入口。 |
| `antigravity_run` | Headless 一次性执行 `agy --print --output-format stream-json`，只认 `result(subtype=success)`，支持 `--dry-run`。 |
| `antigravity_cancel` | 校验 owner 后取消在途 ACP 请求，或解除已无活动观察的桌面窗口锁（`desktop_released_by_user`）。 |
| `antigravity_config` | 只读查询 ACP 可用模型、推理强度、能力与 `isolation` 对象，不发送 prompt。 |
| `antigravity_relay_brief` | 查询面向中继角色的静态口径（`role=implement` 或 `role=review`），不建 job、无网络或子进程请求。 |
| `antigravity_reset_session` | 重置当前 DSH 会话的原生 ACP 绑定并写重基线墓碑；活跃或 `inFlight` 时拒绝（`AGY_ACP_RESET_BUSY`）。 |
| `antigravity_desktop_pin` | 支持 `action=pin\|clear\|status` 的只读 UIA 窗口探测与固定，不抢焦点、不点击控件。 |

## 权限审批

- `permissionPolicy` 三档为 `reject`（默认）、`allow_once`（仅选 `allow_once`，绝不升级 `allow_always`）、`ask`。`ask` 把权限请求转人工：主路径在 turn 内调 DSH 原生审批 UI（`decidedBy='native-approval'`），兜底由只读 `antigravity_permission`（`action="list"`）查看；侧栏全局待审四按钮走 `permissionRespond` 对应 `once` / `kind`（当前 job 内生效，终态清除） / `all`（本会话生效，可随时关闭） / `reject`。
- `permissionTimeoutMs` 默认 `120000`（`0` 关闭），超时按拒绝且 `decidedBy='timeout'`；审计写 `permission-audit.jsonl`（超 5 MB 轮转）；重载/退出/取消 job 时 pending 作废（`restart`/`shutdown`/`cancel`）；全局 RPC 签名只保留 `(request)`，`requireOwner: true` 无调用方身份时一律 fail-closed 拒绝。细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## Headless 一次性执行

- 执行 `agy --print --output-format stream-json`（短消息用 `--print=<文本>`，长消息/含换行走 stdin 单行 JSON + EOF；附 `--print-timeout <n>s`，宽限 5s 后强杀），永不透传 acp 专属开关；只认 `result(subtype=success)` 为成功。
- 不建 job、不写 state（`state.json`/`native-sessions.json`）、不唤醒、不自动重试；丢弃 `DSH_*` 与凭据类环境变量（`*KEY*`/`*TOKEN*`/`*SECRET*`/`*PASSWORD*`/`*CREDENTIAL*`/`*AUTH*`）；默认不碰 `~/.gemini/antigravity-cli`（`allow_resume: true` + `conversation_id` 才复制到临时 HOME）；`headlessMaxConcurrent` 默认 `2`；`--dry-run` 只打印脱敏 argv 与 stdin 预览。细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## MCP 双向桥

- **注入方向（bridge → agy）**：`session/new|resume|load` 同源透传 stdio `mcpServers`；解析期严格校验（`name` 唯一、`command`/`cwd` 绝对路径、`args` ≤32、`env` 仅限 `DSH_AGY_BRIDGE_*` 且支持 `${VAR}` 展开，报错不回显值）。只有部署者能写在 `cordis.patch.yml`，原生模型路由不注入（固定传 `[]`）。
- **同仓只读 stdio server**：`node lib/mcp-server.mjs`（`pnpm run mcp-server`）提供 `bridge_status`、`bridge_list_jobs`、`bridge_read_job`、`bridge_relay_brief` 4 个只读工具；fail-closed 白名单默认只启用 `bridge_status,bridge_relay_brief`（job 明细需 `DSH_AGY_BRIDGE_MCP_TOOLS` 全量替换白名单 + `mcpScope`），无写操作、无团队工具。细节见 [docs/MCP-SERVER.md](docs/MCP-SERVER.md)。

## 桌面备用通道 v1

- 只有显式传 `transport="desktop"` 才启用，ACP 仍是默认通道且失败绝不自动切换；`desktop.enabled` 默认 `false`；运行期 pin（`desktop-target.json`）优先于静态 `config.desktop.target`；面板呈「未启用 / 未配置窗口（`desktop_target_not_configured`） / 已固定可选」三态，含只读「识别本地 Antigravity」探测。
- 身份校验链：`pid` → 启动时间（`±2s`）→ 可执行文件白名单 → `hwnd` → 唯一 `http(s)` Document URI → 唯一 session link（多候选报 `desktop_target_ambiguous`）；不支持模型/强度（`effective.source='desktop_window_current'`）、原生附件（仅接受 `path_refs`）与 `conversation_id`（提前报 `unsupported_capability`）。单轮真机已验证（含 `antigravity_cancel` 释锁），多轮/权限卡/多窗口/模型切换未验证。细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 原生 provider、多轮与活动链

- **模型目录与增量多轮**：单次 scratch 会话探测模型与 `effort`（单模型超时 `6000ms` 标 `degraded`），全成功 TTL `300s`、`degraded` 走 `30s` 短退避，空结果不落盘，面板支持只读单飞刷新；续聊只发末条 assistant 后的连续 `user` 段，绝不重放历史。
- **失配重基线与思考隔离**：历史校验拆分五类 `AGY_ACP_HISTORY_*` 失配码（无绑定无墓碑报 `AGY_ACP_BINDING_UNKNOWN`）；`system` 变化、末尾含新 `user` 的失配或 `antigravity_reset_session` 写墓碑原子重基线（前文不进新会话），重基线上限 `3`（`MAX_CONSECUTIVE_REBASELINES`）。侧栏按 `sessionId` 展示原生活动链；思考不进模型上下文或账本，文件正文 `params.update.content` 不落盘。细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 边界与安全

- **四条安全边界**：① 仅通过本机子进程调用官方 `agy acp` 协议接口（桌面通道仅在显式开启时经 `lib/uia-driver.ps1` 只读/受控操作已固定窗口）；② 不反代 Google 上游模型接口；③ 不调用 Antigravity 桌面应用的私有 RPC；④ 不读取、不缓存、不上传用户的登录凭据（外来机器状态按 `machine.json` 改名隔离为 `*.foreign-*`，绝不删除）。
- **原生 provider 两个硬边界**：① 无客户端工具通道，普通会话传入的 `tools` 被丢弃并在上下文明确告知模型无可用工具；② 成员会话承重工具（`claim_task`/`update_task`/`send_message`/`create_task`/`reassign_task` 及 `agent_teams_*`/`team_task_*`）默认报 `AGY_ACP_UNSUPPORTED_TOOLS`，`acpToolBridge` 只桥接 `claim_task`/`update_task`，`acpPermissionPolicy` 默认 `'reject'`（仅 `'allow_once'` 自动批准单次权限）。
- **MCP 授权边界**：配置 server = 授权其执行任意代码，只有部署者能写在 `cordis.patch.yml`，Web 面板与模型工具均不可修改。

## 错误码

| 错误码 | 触发条件与处置 |
| --- | --- |
| `AGY_ACP_ACCEPTANCE_UNKNOWN` | prompt 写出后中断，对端是否受理不明；**禁止自动重发**，先核对对端实际状态再决定是否新建会话。 |
| `AGY_ACP_UNSUPPORTED_TOOLS` / `AGY_ACP_PERMISSION_REQUIRED` | 成员会话含未放行承重工具（或不支持的工具历史/角色），或默认 `'reject'` 拒批权限；切零工具预设、改用 `antigravity_send` 或按需调整配置。 |
| `AGY_ACP_SESSION_BUSY` / `AGY_ACP_RESET_BUSY` | 同会话已有请求在途，或活跃/`inFlight` 时调 `antigravity_reset_session`；等待当前轮结束，勿重发同一 prompt。 |
| `AGY_ACP_BINDING_UNKNOWN` / `AGY_ACP_WORKSPACE_MISMATCH` / `AGY_ACP_SYSTEM_CHANGED` / `AGY_ACP_REBASELINE_LIMIT_EXCEEDED` | 无绑定无墓碑导入、工作区变更、`system` 变化（末尾无新 `user` 硬拒）或连续重基线超上限 `3`；需新建 DSH 会话。 |
| `AGY_ACP_HISTORY_REPLAYED` / `AGY_ACP_HISTORY_MULTI_ASSISTANT` / `AGY_ACP_HISTORY_TOOL_ORDER` / `AGY_ACP_HISTORY_HASH_MISMATCH` / `AGY_ACP_HISTORY_SHAPE` | 五类多轮历史失配（真重放、多 assistant、工具顺序、hash 失配、形状不符），清洁态零 prompt 硬拒；必要时重置或新建会话。 |
| `permission_not_pending` / `not_owner` / `AGY_WAKE_AGENT_NOT_LIVE` | 待审已处理/超时、`requireOwner: true` 归属校验拒绝，或归属 Agent 离线满 75 次轮询停止唤醒（仍可 `antigravity_read` 取回）。 |
| `AGY_CONCURRENCY_LIMIT` / `AGY_ISOLATION_DIR_UNAVAILABLE` / `AGY_MCP_CONFIG_INVALID` | 达 `agyMaxConcurrentPrompts`/`headlessMaxConcurrent` 上限（未派发）、隔离目录不可写（fail-closed）或 MCP 配置解析非法。 |
| `desktop_disabled` / `desktop_target_not_configured` / `desktop_target_changed` / `desktop_target_unverified` / `desktop_target_ambiguous` / `desktop_permission_pending` / `desktop_driver_missing` / `desktop_released_by_user` / `state_write_failed` / `unsupported_capability` | 桌面未启用、未配窗口、目标漂移（含 `driftField`）、校验未过、多候选歧义、权限等待、缺驱动、人工释锁、写状态失败或参数不支持。 |
| `AGY_HEADLESS_DISABLED` / `AGY_HEADLESS_TIMEOUT` / `AGY_HEADLESS_EXIT_NONZERO` / `AGY_HEADLESS_BAD_OUTPUT` / `AGY_HEADLESS_OUTPUT_TOO_LARGE` / `AGY_HEADLESS_SPAWN_FAILED` / `AGY_HEADLESS_ABORTED` / `AGY_HEADLESS_DATA_DIR_UNAVAILABLE` / `AGY_HEADLESS_BAD_ARGS` | Headless 关闭、超时强杀、非零退出、无 `success`/流截断、单行 ≥8 MB、启动失败/中止、数据目录不可写或 `allow_resume`/schema（≤256 KB）非法。 |

## 已知限制

1. **工具桥覆盖范围有限**：开启 `acpToolBridge` 后只翻译 `claim_task` 与 `update_task`，其余 DSH 工具不提供给 Gemini。
2. **思考内容仅为摘要**：`agy` 推送的思考事件只有简短摘要句子，不是完整推理过程。
3. **桌面通道仅单轮真机验证**：多轮连续对话、权限卡、多窗口选择与模型切换尚未经过真机验证。
4. **`ui-gate` 存在 1 条既有失败**：`scripts/ui-model-integration.test.mjs:872` 的 slot 断言存在 1 条既有失败，与插件功能无关。
5. **成员会话开局失败无法自愈**：成员会话一旦在开局阶段失败，不会在原会话内自动恢复，需新建会话重新开始。
6. **派发/`session/prompt` 层失败不自愈**：中断仅记 `lastInterrupt`/`wakeFailureCount`，绝不自动重发 `session/prompt`（仅唤醒投递按 5s→20s→60s 退避重试最多 3 次重投缓存回复，仍失败置 `wakeState='failed'` 保留 `pendingWake`，重启/下轮 tick 补投一次）；`antigravity_cancel` 仅释放 `state.locks`，与 `native-sessions.json` 独立。
7. **MCP 只覆盖 stdio + 只读聚合**：仅支持配置注入与同仓只读 server（明细需白名单 + `mcpScope`），不支持 HTTP/SSE、写操作、注册为 DSH 工具或团队工具（`send_message`/`claim_task`/`update_task`），原生模型路由不注入 `mcpServers`。
8. **并发隔离只解决目录争用，不改变会话串行**：`agyIsolation`/`agyDataDir` 消除多宿主 `session/new` 冲突，同会话连续 prompt 仍串行（返回 `busy`），`agyProcessPerSession` 不放宽该约束；GC 仅在无在途 job 且未开启 `--process-per-session` 时运行。
9. **暂不支持按日期轮转**：`<stateFile>.log` 按大小轮转（`logMaxBytes` 默认 10 MiB、`logKeep` 默认 3，`0` 关闭），无按天/按小时轮转或压缩。
10. **切换 `agyDataDir` 后旧数据目录下的 native session 不可恢复**：`native-sessions.json` 绑定旧目录（或旧 `agyDataLabel`），换目录后 `session/resume` 不可达（错误码可能异于 `-32002`），需核对错误表后重建会话。
11. **原生审批卡片摘要限制**：DSH 原生审批卡片仅展示约 240 字命令摘要、无完整参数/文件详情（Host 字段限制），详情看面板或 `antigravity_permission`（`action="list"`）。
12. **唤醒等待者已消失的会话时只重试约 5 分钟**：`replied` job 的 owner Agent 持续离线满 75 次轮询（默认 `pollMs=4000`）后置 `wakeState='failed'`、`lastInterrupt.code='AGY_WAKE_AGENT_NOT_LIVE'` 停止重试，仍可用 `antigravity_read` 按 `jobId` 取回。

## 测试与验证

自动化验证均离线可复现（基于 `scripts/mock-agy-acp.mjs` 与 `AGUIA_FAKE_SCENARIO` 替身驱动；`npm run isolation-test` 为 `offline-test` 别名）。**改前端源码（`client/locale.js`、`client/panel.js`、`lib/web-remote.js`）后必须运行 `node scripts/build-client.mjs` 重建 `client/index.js` bundle**。基线：`offline-test` **462** 例、`headless-test` **53** 例、`tool-call-bridge-test` **64** 例、`desktop-test` **61** 例、`machine-identity-test` **11** 例、`output-check` **11 个工具 / 79 项检查**、`ui-gate` **10 pass / 1 既有失败**。

```powershell
node scripts/build-client.mjs --check
node scripts/offline-test.mjs
node scripts/headless-test.mjs
node scripts/schema-check.mjs
node scripts/output-check.mjs
node scripts/machine-identity-test.mjs
node scripts/tool-call-bridge-test.mjs
node scripts/desktop-test.mjs
node scripts/catalog-test.mjs
node scripts/round2-test.mjs
node scripts/thought-test.mjs
node scripts/wake-member-test.mjs
node scripts/wait-progress-test.mjs
node scripts/tool-scope-test.mjs
node scripts/ui-gate.mjs
node scripts/build-portable.mjs --verify-only
```

## 版本与 License

当前版本：**`0.6.6`**。完整变更历史见 [CHANGELOG.md](CHANGELOG.md)。MIT License。

Copyright (c) 2026 pordlm

