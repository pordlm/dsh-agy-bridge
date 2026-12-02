# Antigravity Bridge（`@pordlm/dsh-antigravity-bridge`）

Connects DeepSeek Harness to the local Antigravity CLI through the official `agy acp` channel (with an opt-in Windows UIA desktop fallback).

> **插件市场展示名**：Antigravity Bridge。包名自 0.6.1 起为 `@pordlm/dsh-antigravity-bridge`（0.6.0 及更早为 `dsh-agy-bridge`）；市场条目、安装源与命名决策见 [docs/MARKETPLACE.md](docs/MARKETPLACE.md)，上线改名的步骤与 profile 同步清单见 [docs/RENAME-MIGRATION.md](docs/RENAME-MIGRATION.md)。

## 1. 项目定位与安全边界

`@pordlm/dsh-antigravity-bridge` 是一个 DeepSeek Harness（DSH）插件，用于将本机已安装的 Antigravity CLI 官方 `agy acp` 通道接入 DSH，并提供显式 opt-in 的 Windows 桌面备用通道。

安全与集成边界：

- 仅通过本机子进程调用官方 `agy acp` 协议接口（桌面通道仅在显式开启时通过 `lib/uia-driver.ps1` 只读/受控操作已固定窗口）。
- 不反代 Google 上游模型接口。
- 不调用 Antigravity 桌面应用的私有 RPC。
- 不读取、不缓存、不上传用户的登录凭据。

## 2. 三条入口

本插件提供三条面向不同使用方式的入口：

1. **任务工具（持久 job）**：通过 11 个 `antigravity_*` 工具向本机 ACP 子进程（或显式选择的桌面备用通道）派发任务，以持久 job 形式追踪状态、等待回复、读取结果或取消执行；`antigravity_run` 另提供不落 job 的一次性 headless 执行。
2. **Web 面板（侧栏）**：挂载在 DSH Web 侧栏，与任务工具共用同一套 job、owner、附件校验、取消与自动唤醒实现。
3. **原生 Gemini provider**：向 DSH 模型选择器注册原生 provider，直接使用 `agy acp` 的纯文本多轮能力；其会话状态与任务工具的 job 分开管理。

### 原生 provider 的两个硬边界

使用原生 Gemini provider 时，需注意以下两条硬边界：

1. **普通会话丢弃工具并明确告知**：ACP 协议本身没有客户端工具通道，无法由客户端把工具目录交给模型执行。普通会话中传入的 `tools` 会被丢弃，并在上下文中明确告知模型当前无可用工具，不会静默忽略。
2. **成员会话的承重工具默认硬拒**：对于成员会话中包含的承重工具——`claim_task`、`update_task`、`send_message`、`create_task`、`reassign_task` 以及 `agent_teams_*`、`team_task_*` 前缀工具——默认直接硬拒（抛出 `AGY_ACP_UNSUPPORTED_TOOLS`）并给出切换预设或改用任务工具的指引。
   - 仅当显式开启 `acpToolBridge: true` 时，才对 `claim_task` 与 `update_task` 两个调用做桥接翻译，其余工具不向模型渲染。
   - 仅当显式配置 `acpPermissionPolicy: 'allow_once'` 时，才会自动批准 ACP 发出的权限请求；默认 `'reject'` 会拒绝权限请求。
   - `permissionPolicy: 'ask'`（0.6.0，opt-in）把权限请求转成人工待审：请求进入该 job 的待审队列，模型只能通过只读的 `antigravity_permission`（`action="list"`）查看，批准/拒绝只能由人类在面板点击。120 秒内无决策（`permissionTimeoutMs`，`0` 关闭定时器）按拒绝处理，`decidedBy='timeout'`；`permissionPolicy` 保持 `'reject'`/`'allow_once'` 时行为与 0.5.7 完全一致。

## 3. 安装与启用

1. 确保本机已安装 Antigravity CLI，且 `agy` 可在 `PATH` 中直接执行，或在插件配置中将 `agyExecutable` 设为 `agy` 的绝对路径。
2. 作为 DSH bundle 安装后，插件会通过 `cordis.patch.yml` 注入两个条目：
   - `antigravity-bridge`：主插件，提供任务工具、Web 面板服务与原生 Gemini provider。
   - `antigravity-bridge-preset`：配套预设条目。
3. 打包说明：自 `0.5.1` 起，`package.json` 的 `files` 字段必须包含 `lib/uia-driver.ps1`，否则发布包会缺少桌面 UIA 驱动（触发 `desktop_driver_missing`）。
4. 启用或更新 bundle 后，需要执行一次热重载：先关闭一次该 bundle，再重新开启，使最新配置与代码生效。
5. 宿主兼容：**兼容 DSH 0.2.x（含 0.2.x 预发布，如 `0.2.2-rc.5`）**；`0.3.0-rc.x` 也落在兼容带内，但**未验证、不代表支持 0.3 正式版**。`engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh-llm"]` 保持**同范围**：`engines.dsh` 供市场/清单展示兼容性，`peerDependencies` 供安装校验。

`cordis.patch.yml` 注入结构示例（含可选 `desktop` 段）：

```yaml
- insert:
    - id: antigravity-bridge
      name: '@pordlm/dsh-antigravity-bridge'
      config:
        agyExecutable: 'agy'
        agyArgs:
          - 'acp'
        cwd: ''
        pollMs: 4000
        waitPollMs: 900
        defaultModel: ''
        defaultEffort: ''
        autoWake: true
        maxReplyChars: 20000
        maxAttachments: 10
        maxAttachmentBytes: 10485760
        maxTotalAttachmentBytes: 20971520
        permissionPolicy: 'reject'
        permissionTimeoutMs: 120000
        stateFile: ''
        modelProvider: true
        model: ''
        models: []
        efforts: []
        acpToolBridge: false
        acpPermissionPolicy: 'reject'
        inlineThought: true
        nativeActivityEnabled: true
        thoughtSummary: true
        agyIsolation: 'inherit'
        agyDataDir: ''
        agyDataLabel: ''
        agyProcessPerSession: false
        agyMaxConcurrentPrompts: 0
        agyDataGcRetain: 0
        headlessEnabled: true
        headlessTimeoutSec: 300
        headlessMaxConcurrent: 2
        agyPrintExecutable: ''
        agyPrintArgs: []
        agyPrintDataDir: ''
        mcpServers: []
        mcpScope: ''
        desktop:
          enabled: false
          target: null
    - id: antigravity-bridge-preset
      name: '@pordlm/dsh-antigravity-bridge/preset'
      config: {}
```

`desktop.enabled` 默认为 `false`（opt-in）。部署时如需允许桌面备用通道，可在 `cordis.patch.yml` 设为 `enabled: true`、`target: null`（再通过运行期 pin 固定目标窗口）。

### 并发隔离（0.6.0，opt-in，默认与 0.5.7 完全一致）

同一台机器上多个 DSH 宿主 / 多个成员同时用 `agy` 时，`agy` 默认数据目录是**共享**的：两个进程同时 `session/new` 会撞上同一份会话状态，表现为 `Internal error`（0.5.7 无法自愈，只能人工重试或串行）。0.6.0 提供可选的**目录隔离**（layer B，每实例一份数据目录）与可选的**按会话起进程**（layer A，`--process-per-session`）：

| 配置键 | 默认 | 说明 |
| --- | --- | --- |
| `agyIsolation` | `'inherit'` | 仅接受 `'inherit' \| 'per-instance'`；其它值启动即报配置错误。 |
| `agyDataDir` | `''` | 显式数据目录（绝对路径），优先级高于 `per-instance`；不可创建时启动失败并给出 `AGY_ISOLATION_DIR_UNAVAILABLE`。自动 `per-instance` 目录创建失败同样抛该错误（fail-closed，不降级）。 |
| `agyDataLabel` | `''` | 目录名标签，必须匹配 `^[a-z0-9-]{0,24}$`，便于在 `agy-data/` 下区分宿主/成员。 |
| `agyProcessPerSession` | `false` | 打开后追加 `--process-per-session`，只隔离**同一进程内**多会话的状态，**不**放宽同一会话的串行约束。 |
| `agyMaxConcurrentPrompts` | `0`（不限） | 全局 ACP 并发上限；超出直接拒绝（`AGY_CONCURRENCY_LIMIT`），不排队、不自动重发。 |
| `agyDataGcRetain` | `0`（不清理） | 保留最近 N 个受管目录；只清理本插件创建、且超过 7 天未改动的目录。 |
| `logMaxBytes` | `10485760`（10 MiB） | `<stateFile>.log` 大小阈值，超过后在写入前轮转；`0` 关闭轮转（0.6.1）。 |
| `logKeep` | `3` | 最多保留几个滚动日志（`.log.1`…`.log.N`，0..9）；`0` = 只截断不保留（0.6.1）。 |

目录布局：`<state.json 所在目录>/agy-data/<label|v1>-<sha256(状态目录) 前 12 位>/`，同一状态目录重启复用同一 key，不同宿主/不同 `stateFile` 互不冲突；目录内 `.bridge-agy-data.json` 是受管标记，GC 只碰带标记的目录，绝不删用户自建目录或显式指定的 `agyDataDir`。默认部署（`DSH_HOME=D:\dsh-home`）生成 `D:\dsh-home\antigravity-bridge\agy-data\…`，不会写进 C 盘用户目录。

```yaml
agyIsolation: 'per-instance'
agyDataLabel: 'host-a'
agyProcessPerSession: false
agyMaxConcurrentPrompts: 0
agyDataGcRetain: 4
```

`antigravity_config` 的输出新增 `isolation` 对象（`mode` / `agyDataDir` / `fingerprint` / `processPerSession` / `maxConcurrentPrompts` / `managedDirCount` / `gcRetain` / `lastGc`），可直接确认当前实例实际使用了哪个目录；启动日志会打印 `agy-isolation mode=… dir=… fingerprint=… processPerSession=… argv=…`，每个 job 派发另有一行 `agy-isolation event=dispatch job=… mode=… key=…`，可据此在日志里区分 layer A 与 layer B。

### Headless 配置（0.6.0）

| 配置键 | 默认 | 说明 |
| --- | --- | --- |
| `headlessEnabled` | `true` | 关闭后 `antigravity_run` 直接返回 `AGY_HEADLESS_DISABLED`，不 spawn。 |
| `headlessTimeoutSec` | `300` | 默认 `--print-timeout`（秒），下限 1、上限 1800；单次调用可用 `timeout_sec` 覆盖。 |
| `headlessMaxConcurrent` | `2` | 同时进行的 headless 子进程上限；超出直接拒绝（`AGY_CONCURRENCY_LIMIT`，`details.scope='headless'`）。 |
| `agyPrintExecutable` | `''`（跟随 `agyExecutable`） | 覆盖 headless 用的可执行文件，便于测试/多版本。 |
| `agyPrintArgs` | `[]` | 追加到 headless argv **最前面**的固定参数；不得含 `--gemini-dir` / `--app-data-dir` / `--process-per-session` / `--worker` / `--dangerously-skip-permissions`。 |
| `agyPrintDataDir` | `''`（工具专用默认目录） | `--print` 运行时的数据目录；显式设置时会在 spawn 前预检可写性。 |

### MCP 配置（0.6.0）

| 配置键 | 默认 | 说明 |
| --- | --- | --- |
| `mcpServers` | `[]` | 透传给 agy 的 stdio MCP server 列表（`session/new`/`resume`/`load` 同源），元素形状见 §4.3；非法配置在解析期报 `AGY_MCP_CONFIG_INVALID`。 |
| `mcpScope` | `''` | 同仓 stdio MCP server 的 owner 过滤（`^[a-zA-Z0-9._-]{1,64}$`）；空 = 只给聚合工具，job 明细工具需要它 + 显式白名单。 |

## 4. 工具清单（11 个）

插件向 DSH 注册以下 11 个工具：

| 工具名 | 作用 |
| --- | --- |
| `antigravity_send` | 向本机 `agy acp`（或显式 `transport="desktop"`）派发任务并创建持久 job；ACP 支持新建/续聊、模型、推理强度与附件。 |
| `antigravity_wait` | 按 job ID 阻塞等待最终回复；等待超时不会丢失状态或消费回复，后续仍可读取或继续等待。 |
| `antigravity_read` | 非阻塞读取指定 job 的当前状态、权限记录与已缓存的最终回复。 |
| `antigravity_list` | 列出当前 DSH 会话归属的 bridge job 元数据，不暴露其他会话记录。 |
| `antigravity_permission` | **只读**查看全局待审权限请求与最近决策（`action="list"`）。它不提供 approve/reject/allow_always：批准与拒绝只能由人类在面板上点击完成。 |
| `antigravity_run` | Headless 一次性执行：直接跑 `agy --print --output-format stream-json` 并返回最终文本/用量，不建 job、不写 state、不唤醒成员；只认 `result(subtype=success)` 为成功，`--dry-run` 只打印脱敏后的 argv 与 stdin 预览。 |
| `antigravity_cancel` | 校验 job owner 后向在途 ACP 请求发送取消指令；对于已无活动观察的 `acceptance_unknown`/`accepted`/`prompting` 桌面 job，可解除桥侧窗口锁（`desktop_released_by_user`）。 |
| `antigravity_config` | 查询 ACP 可用的模型、推理强度选项与能力信息，不发送 prompt。 |
| `antigravity_relay_brief` | 面向中继角色的静态口径查询（`role=implement` 或 `role=review`），不创建 job、不发起任何网络或子进程请求。 |
| `antigravity_reset_session` | 重置调用方当前 DSH 会话的原生 ACP 绑定并写重基线墓碑，下一轮以末尾用户输入重建 ACP 会话；不删用户会话、不重启 `agy`、不动 job 列表；只清调用方自身 `session.id`；会话活跃或 `inFlight` 时拒绝（`AGY_ACP_RESET_BUSY`，本轮不可重发同一 prompt）。 |
| `antigravity_desktop_pin` | 支持 `action=pin\|clear\|status`；只读 UIA 探测（不抢焦点、不点控件，`status` 不写盘）；`config.desktop.enabled=false` 时也可用，但桌面派发仍需 opt-in。 |

### 4.0 诊断日志轮转（0.6.1）

`<stateFile>.log` 的 trace 行现在按大小轮转：`logMaxBytes`（默认 `10485760` = 10 MiB，`0` 关闭轮转）超过阈值时在**写入前**把当前文件滚成 `.log.1`、`.log.2` …，最多保留 `logKeep` 个（默认 `3`，范围 0..9；`0` 表示不保留、直接截断当前文件）。轮转失败（文件被占用、权限不足）只写一次 stderr 并继续追加到当前文件，**不会影响派发/唤醒主流程**；`trace()` 自身的任何 IO 异常同样只告警一次。日志仍只含时间戳与阶段/错误码行，不写回复正文与文件内容。轮转按「先 rename 再 append」实现；**多个 DSH 实例共享同一 state 目录并同时轮转时属 best-effort**（可能互相 ENOENT、丢一条已滚动旧日志），不会抛错、不影响派发/唤醒。

### 4.1 权限审批（`permissionPolicy: 'ask'`，0.6.0 opt-in；0.6.2 改为原生审批优先）

- **主路径：DSH 自带审批 UI**（0.6.2）。`antigravity_wait` / `antigravity_send(wait=true)` 在轮询循环内每约 1s 检查 `pendingPermission`，一出现即调用 `ctx.approval.request({ agent, toolName: 'antigravity_permission', reason: 'Antigravity 请求执行：<命令摘要>', signal })`（不必等 180s 超时）：返回 `allowed-once` → 桥侧显式选 `kind === 'allow_once'`（`lastPermission.decidedBy='native-approval'`；若对端只提供 `allow_always` 而无 `allow_once`，**绝不**降级升级为 `allow_always`，不写决策并输出兜底提示+记 finding）；`rejected` → `reject_once`；`cancelled` / `unavailable` / `approval` 服务缺失 → **不写决策**，仅在工具输出追加一行「待审：<命令摘要>（可用 antigravity_permission list 查看；在审批 UI 允许后继续）」。`antigravity_read` 在约 30s 预算内（内置 25s 审批预算）若未获决只放弃本次等待，**保留** `pendingPermission` 给下一次 `wait`/`send`；决定后 `wait`/`read` 会重新读取 job 并返回最新视图。
- **turn 外只兜底**：`approval.request()` 在 agent 未打开的 turn 里调用会抛 `approval.request() outside an open turn`；此时同样只返回上面那行提示，不做任何常驻 UI。
- **生命周期、撤旧卡与并发去重**：`session/request_permission` 到达 → 生成 `permissionId` 挂到该 job 的待审队列（新请求取代旧卡时旧 pending 立即置 `cancelled` / `decidedBy='superseded'`，旧审批弹窗同步中止）；同一 `permissionId` 并发只允许一个在途审批，重复调用幂等返回同一结果；决策回写 ACP（`selected` / `cancelled`）。无决策时 `permissionTimeoutMs`（默认 `120000`，`0` = 不限时）到期按拒绝处理（`decidedBy='timeout'`）；每次决策写入 `<stateDir>/permission-audit.jsonl`（超 5 MB 轮转），并在 `lastPermission` 留痕。
- **幂等与授权边界**：同一 `permissionId` 只生效一次，第二方拿到 `permission_not_pending` 按已决处理；模型侧仍只有只读 `antigravity_permission`（`action="list"`），批准/拒绝只来自 DSH 审批 UI 或 Host 的人工入口。`permissionPolicy` 为 `'reject'`/`'allow_once'` 时不产生任何待审，行为与 0.5.7 一致。
- **自动审批（会话级 + 配置复核）**：打开后新的权限请求不调用审批 UI，直接 `allow_once`（不降级 `allow_always`）且 `decidedBy='auto'`；请求到达时会按当前配置（`permissionPolicy === 'ask'` 且 `permissionAuto !== false`）复核，关闭配置或关闭会话自动审批后历史 job 不再生效，请求直接进入待审队列。「同类」仅在当前 job 内生效，job 进入终态（完成/失败/取消）时自动清除 `permissionAuto`；「全部 = 本会话生命周期，可在侧栏随时关闭」（点击侧栏面板的「关闭自动」按钮调用 `permissionAuto({ sessionId, enabled: false })`）。
- **重载与取消**：重载/退出把所有 pending 置 `cancelled`（`decidedBy='restart'`/`'shutdown'`）；取消 job 立即清掉该 job 的待审请求。
- **待审列表是全局的（0.6.3）**：侧栏 Antigravity 面板一打开就调用 `permissionList` 拉取**全局**待审（不带 `sessionId`），不依赖 `useSessions` 是否返回会话——即使下拉里只有「—」，待审卡片照常显示。每张卡片显示 `permissionId`、标题/命令摘要、`createdAt`/`expiresAt`、**DSH 会话 id**（owner）与 **ACP conversationId**（缺失显示 `—`），并提供「允许一次 / 允许同类 / 允许全部 / 拒绝」四个按钮（走 `permissionRespond`）。`permissionRespond` 默认允许人类面板跨 owner 决策（审计仍记录 `decidedBy='panel'` 与 owner/conversation），只有显式传 `requireOwner: true` 才保持 0.6.2 的「跨 owner 一律拒绝」语义；`permissionAuto` 仍按会话生效。
- **待审 RPC 不依赖 agent 绑定（0.6.4）**：`permissionList` / `permissionRespond` 在 remote 描述符里是**全局方法**（没有 `scope:{context:'agent'}`，参数只有 `request`），因此面板在「未选择任何 DSH 会话」时也能取到真实待审条数并完成决策，不会再出现 `request_failed`；0.6.5 起这两个方法的**签名只保留 `request`**（不再是 `(agent, request)`）：Typert 网关按形参名推断 SRC 描述符，保留 `agent` 会让网关重新要求 `agentId`（这正是 0.6.3 的 `request_failed` 来源）；因此 `callerAgentId` 恒为空字符串，`requireOwner: true` 在没有调用方身份时**一律拒绝（fail-closed）**。决策审计记录 `decidedBy='panel'`、`ownerAgentId`/`conversationId`，以及本次授权的 `scope`（`once`/`kind`/`all`）与 `callerAgentId`（面板路径写空串而不是缺字段）。`permissionAuto` 仍保留 `(agent, request)`，保持 agent 作用域（只在选定会话后由面板调用，模型侧仍无工具可达）。
- **前端改动必须重新生成 bundle**：面板文案在 `client/panel.js` / `client/locale.js`，改完要跑 `node scripts/build-client.mjs`，否则 `node scripts/build-client.mjs --check` 会在门禁里报漂移。

### 4.2 Headless 一次性执行（`antigravity_run`，0.6.0）

- **命令形状**：`agy` 顶层命令固定带 `--print`（短消息写成参数 `--print=<文本>`，长消息或含换行/引号时改成 `--print=` + `--input-format stream-json`，stdin 只写一行 user frame 后立即 EOF）与 `--output-format stream-json`；两者不混用。超时以带单位的形式透传 `--print-timeout <n>s`（默认 300s，上限 1800s），工具超时始终大于它，进程在宽限 5s 后强杀。
- **永不透传 acp 专属开关**：`--gemini-dir` / `--app-data-dir` / `--process-per-session` / `--worker` / `--dangerously-skip-permissions` 一律不进入 headless 命令（agy 1.5.14 只把前三个放在 `acp` 子命令上；配置 `agyPrintArgs` 里出现它们会在启动时直接报错）。
- **结束判定**：只有 `result` 事件的 `subtype === 'success'` 才算成功；其余一律 failed（不看 `proc.exited`/`is_error`）。流式 JSON 的分片、单行 ≥ 8 MB、EOF 半行截断、非 JSON 行都有明确的成功/失败与错误码（见 §9）。成功时 `ok=true` 同时给出 `result`、`usage`、`sessionId`、`events` 摘要。
- **无副作用**：不建 job、不写 `state.json`/`native-sessions.json`、不唤醒成员、不重试（可能已交付的请求绝不自动重发）。子进程环境丢弃所有 `DSH_*` 与凭据类变量（`*KEY*`/`*TOKEN*`/`*SECRET*`/`*PASSWORD*`/`*CREDENTIAL*`/`*AUTH*`）。
- **数据目录与续写**：默认不碰真实 `~/.gemini/antigravity-cli`；配置了 `agyPrintDataDir`（或走 `--dry-run` 之外的 `allow_resume`）时使用工具专用目录，`allow_resume: true` + `conversation_id` 才把会话数据复制到临时 HOME 并透传 `--conversation <id>`；数据目录不可写会在 spawn 前返回 `AGY_HEADLESS_DATA_DIR_UNAVAILABLE`。并发上限 `headlessMaxConcurrent`（默认 2）超出时返回 `AGY_CONCURRENCY_LIMIT`（`details.scope='headless'`），不排队。
- **dry-run**：`--dry-run`（参数 `dry_run: true`）只打印脱敏后的 argv 与截断的 stdin 预览，不 spawn。

### 4.3 MCP 双向桥 MVP（0.6.0，默认关闭）

**方向 1 · 注入（bridge → agy）**：`session/new`、`session/resume`、`session/load` 原先把 `mcpServers` 写死为 `[]`，现在改为「配置注入」——三处同一来源，逐字透传 ACP v1 的 stdio 形状。

server 单独使用说明（启动、客户端配置、白名单全量替换、scope 语义、已知限制）见 [docs/MCP-SERVER.md](docs/MCP-SERVER.md)。

```yaml
antigravity-bridge:
  mcpServers: []       # 默认空数组 = 与 0.5.7 逐字节一致
  mcpScope: ""         # 只读 server 的 owner 过滤；空 = 只给聚合
```

```yaml
mcpServers:
  - name: bridge-status                                         # ^[a-zA-Z0-9._-]{1,64}$，唯一
    command: C:/Program Files/nodejs/node.exe                   # 必须绝对路径
    args: ["D:/lnu-seat/antigravity-bridge/plugin/dsh-antigravity-bridge/lib/mcp-server.mjs"]
    env:
      - name: DSH_AGY_BRIDGE_STATE
        value: "${DSH_HOME}/antigravity-bridge/state.json"      # 支持 ${VAR}/$VAR 引用宿主变量
```

- **校验严格**：`name` 唯一且匹配模式；`command` 必须绝对路径；`args` ≤ 32 个字符串；`env` 只允许 `DSH_AGY_BRIDGE_*`（≤ 16 项，值 ≤ 4096 字符），`PATH`/`NODE_OPTIONS`/`NODE_PATH`/`LD_PRELOAD`/`DYLD_*`/`GEMINI*`/`GOOGLE*`/其它 `DSH_*` 一律拒绝；可选 `cwd` 也必须是绝对路径。任何非法都在**配置解析期**以 `AGY_MCP_CONFIG_INVALID: …` 失败，报错只给字段路径与变量名，**从不回显 env 值**。
- **信任边界**：`mcpServers` 只能由部署者写在 `cordis.patch.yml`；面板与 agent 工具都改不了它。配置一个 MCP server 等于授权它执行任意代码——这正是 `user-actions.md:11` 的 user-only 授权动作，模型不能自配。
- **运行期失败**：MCP server 起不来时 `session/new` 的错误按 agy 原样抛出（错误码用 agy 的），消息附 `mcpServers` 的 name 列表（不含 env 值）；`AGY_MCP_CONFIG_INVALID` 只用于配置解析阶段。
- **模型路由不注入**：原生 model adapter / model-catalog 仍用空数组（`mcpServers: []`，有门禁断言），所以配置 MCP 不会改变模型路由行为。

**方向 2 · 同仓只读 stdio server**：`node lib/mcp-server.mjs`（`package.json` 里也有 `pnpm run mcp-server`）。JSON-RPC 2.0、一行一条 JSON、stdout 只写协议消息。

| 工具 | 输入 | 语义 |
| --- | --- | --- |
| `bridge_status` | `{}` | 只读聚合：`version`、job 计数（total/pending/byStatus）、`isolation.mode`、`permission.{policy,pending}`、`machineId` 前 8 位 |
| `bridge_list_jobs` | `{limit?, status?}` | 只读列表（≤ 50），只返回 `ownerAgentId === mcpScope` 的 job；未配 scope → `scope_required` |
| `bridge_read_job` | `{jobId, includeReply?}` | 只读单条；跨 scope → `not_owner`；`reply` 默认不返回 |
| `bridge_relay_brief` | `{role:'implement'\|'review'}` | 纯静态口径文本 |

- **fail-closed 白名单**：默认只启用 `bridge_status,bridge_relay_brief`；job 明细工具必须由部署者显式放进 `DSH_AGY_BRIDGE_MCP_TOOLS` 白名单，且要配 `mcpScope` 才会返回数据，否则 `tool_disabled` / `scope_required`。`tools/list` 只列已启用的工具。
- **只读、无 DSH 团队语义**：不写 `state.json`、不建 job、不派发/取消、不暴露 `send_message`/`claim_task`/`update_task` 一类工具；不遍历用户目录，只读一个 state 文件（mtime 1s 缓存）。
- **协议细节**：`initialize` 不盲目回显版本（客户端版本 ∈ `{2024-11-05, 2025-06-18}` 才回该版本，否则回 `2025-06-18`）；`notifications/*` 不应答；未知方法 `-32601`、参数非法 `-32602`、内部错误 `-32603`；单条消息 > 1 MB 或批量数组 → `-32600`；stdin EOF 正常退出 0，SIGTERM 立即退出；`state.json` 缺失/损坏时 `bridge_status` 回 `{ok:false, code:'state_unavailable'}` 而不是崩溃。
- **不在 MVP 内**：HTTP/SSE transport、写操作、团队工具面（需要 DSH 侧协议）、把 MCP server 当 DSH 工具注册。

## 5. 桌面备用通道 v1

- **定位与优先级**：ACP 仍是唯一默认通道，失败的 ACP 任务绝不自动切换到桌面；`desktop` 必须显式传 `transport="desktop"`。未配置时默认 `config.desktop.enabled=false`（opt-in）；部署配置可写 `enabled: true`、`target: null`。运行期 pin（`stateFile` 同目录 `desktop-target.json`，原子写）优先级高于静态 `config.desktop.target`。
- **面板三态**：
  - `enabled=false`：显示「桌面备用（未启用）」且禁用；
  - `enabled=true` 且无 pin/target：显示「桌面备用（未配置窗口）」（`desktop_target_not_configured`），禁止派发；
  - 已固定目标后：可选「桌面（备用，仅显式选择）」。
- **机器身份隔离与面板探测**：`state.json`、`native-sessions.json`、`desktop-target.json` 均绑定 `<stateDir>/machine.json` 本机 UUID，外来机器文件只改名隔离（`*.foreign-*`）绝不删除；CLI 状态卡按钮行提供只读「识别本地 Antigravity」按钮（`desktopDetect`），不写盘、不抢焦点。
- **身份校验链**：`pid` → 进程启动时间（`±2s`）→ 可执行文件白名单 → `hwnd` 顶层窗口 → 唯一 `http(s)` Document URI → 唯一侧栏/窗口 session link（忽略 query/fragment 对比）。多候选且未指定 `hwnd` 时拒绝猜测，返回 `desktop_target_ambiguous` 与候选列表。
- **能力边界**：不支持切换模型与思考强度（使用窗口当前设置，回执 `effective.source='desktop_window_current'`）；不支持原生附件，仅接受 `path_refs` 绝对路径引用块；不接受 `conversation_id`。在 `transport="desktop"` 下传入 `model`、`effort`、`conversation_id` 或原生 `attachments` 时，在 `inspect` 与 `dispatch` 之前即返回 `unsupported_capability`（驱动调用 0 次）。
- **错误码归一**：统一使用 `desktop_disabled`、`desktop_target_changed`（含 `detail.driftField`）、`desktop_target_unverified`、`desktop_permission_pending`；保留 `desktop_target_ambiguous`、`desktop_driver_missing`、`state_write_failed`。
- **真机验证状态**：
  - **已验证（单轮）**：pin / 键盘注入写入 / 读回 / 点击 Send / 归属交付（2026-11-25 真机，应用回复「好的」）；以及 `antigravity_cancel` 解除 `acceptance_unknown` 锁后立即再发（回复「已解锁」）。
  - **未验证**：多轮连续对话、权限卡人工确认、多窗口选择与模型切换。
- **窗口锁解除与风险**：`acceptance_unknown` 的桌面 job 会继续占用窗口锁 `state.locks[desktopLockKey]` 以防并发重发。调用 `antigravity_cancel` 可解除桥侧锁（置 `status='cancelled'`、`code='desktop_released_by_user'`、`released: true`），但**只解除桥侧占用，不代表应用侧没收到该轮，请人工确认**；仍有活动观察的在途桌面 job 不走此释放路径，仍保持既有在途取消/不可取消语义。

## 6. 模型目录与刷新

- **实时发现与降级**：`lib/model-catalog.js` 通过单次 `session/new` 返回的 `configOptions` 获取模型清单，并在同一 scratch 会话内轮询 `set_config_option` 补齐 `effort`（单模型超时默认 `6000ms`）。单模型超时或失败仅将其标记为 `degraded`（保留 `reason`/`timedOut`/`elapsedMs`/`message`），不拖垮整个目录。
- **TTL 与缓存边界**：全成功 TTL 为 `300s`，存在 `degraded` 条目时走 `30s` 短退避；`entries.length === 0` 绝不写盘；磁盘快照仅作失败 fallback；`resolveModel` 未命中且已过冷却窗时触发重探。
- **面板刷新与宿主缓存边界**：Web 面板顶部 CLI 状态卡片按钮行（`.antigravity-cli-status__actions`）提供「刷新模型目录」按钮，调用只读 `refreshModels` 端点（单飞 + 频控，不触发 `session/prompt`，不改当前会话/模型/effort）；成功显示模型数与耗时，失败保留上次列表并标注「上次可用 HH:mm:ss」与错误码。面板思考强度（`effort`）跟随当前选中模型的目录探测结果（`modelEfforts` / `degradedModels`），未命中或目录降级时按 `config.efforts → ['low']` 兜底，不支持或降级时给出明确提示且不清空列表、不静默丢弃已选强度。注意：宿主前端模型选择器（`dsh-client-ui-model-selection`）按会话持有 `ModelDirectory` 内存快照，刷新只保证 bridge 侧与本面板即时新鲜，主聊天模型选择器若未更新需重开面板或刷新页面。

## 7. 多轮语义与绑定账本

原生 Gemini provider 通过持久账本维护 DSH 会话与 ACP 会话的绑定关系，并严格执行增量发送规则：

- **只发增量，绝不重放历史**：续聊时只发送最后一条 assistant 消息之后的连续 user 段，不会把整段历史重新发给 ACP。
- **五类失配拆码与真重放硬拒**：历史校验将不匹配拆分为 `AGY_ACP_HISTORY_REPLAYED`（真重放/重复历史，清洁态零 prompt 硬拒）、`AGY_ACP_HISTORY_MULTI_ASSISTANT`（多 assistant 段）、`AGY_ACP_HISTORY_TOOL_ORDER`（工具顺序或未完成轮次）、`AGY_ACP_HISTORY_HASH_MISMATCH`（历史摘要失配）、`AGY_ACP_HISTORY_SHAPE`（历史形状不符）；既无绑定也无墓碑的多轮导入直接拒绝（`AGY_ACP_BINDING_UNKNOWN`）。
- **重基线墓碑与上限**：当 `system` 提示词变化或历史失配且末尾存在新增 `user` 输入时（以及调用 `antigravity_reset_session` 后），会写入墓碑 `{ rebaseline, resetAt, reasonCode, ... }` 并执行原子重基线（关闭并删除 `liveSessions` → `previous = null` → 重读 `baselineEffort` → 清空 `bridgeCalls`/`nativeActivity` → 通过 `session/new` 只发末尾连续 `user` 段，**前文不进入新会话**）。连续重基线上限 `MAX_CONSECUTIVE_REBASELINES = 3`，超限抛出 `AGY_ACP_REBASELINE_LIMIT_EXCEEDED`。

## 8. 活动链与思考链

原生会话运行期间，ACP 推送的工具操作事件与思考摘要会经过隔离处理：

- **侧栏活动链**：开启 `nativeActivityEnabled` 后，侧栏会按 `sessionId` 展示该原生会话的操作链与思考摘要，便于观测 `agy` 内部执行进度。
- **内联思考与上下文隔离**：`inlineThought` 控制是否将思考摘要作为 `reasoning` 块内联显示在对话流中。思考内容**绝不回灌到模型上下文**，也不会进入多轮账本历史；离线回归中包含跨轮 `SECRET` 探针验证该隔离性。
- **正文脱敏不落库**：ACP 事件中的 `params.update.content`（文件正文）一律不写入持久化状态文件或活动记录，防止将文件内容落盘。

## 9. 错误码

| 错误码 | 触发条件 | 处置方式 |
| --- | --- | --- |
| `AGY_ACP_UNSUPPORTED_TOOLS` | 成员会话包含承重工具且未通过 `acpToolBridge` 放行，或出现不支持的工具历史/角色。 | 切换到零工具预设、改用 `antigravity_send` 任务工具，或按需开启 `acpToolBridge`。 |
| `AGY_ACP_ACCEPTANCE_UNKNOWN` | prompt 已写入子进程后发生传输中断、子进程退出或插件重启，无法确认对端是否已受理。 | **禁止自动重发**。先确认对端会话实际状态，再由用户决定是否新建会话。 |
| `AGY_ACP_SESSION_BUSY` | 同一 DSH 会话已有原生请求在途。 | 等待当前请求完成，勿并发发送。 |
| `AGY_ACP_BINDING_UNKNOWN` | 既无有效绑定也无重基线墓碑的多轮历史导入。 | 新建 DSH 会话。 |
| `AGY_ACP_SYSTEM_CHANGED` | 同一绑定的多轮会话中，system 提示词内容与首轮记录的摘要不一致。 | 可自愈：末尾有新增 `user` 输入时自动重基线（前文不进入新会话）；末尾非 `user` 或连续重基线超 3 次才报错。 |
| `AGY_ACP_WORKSPACE_MISMATCH` | 绑定的工作区路径发生变化。 | 新建 DSH 会话，不跨项目沿用 ACP 上下文。 |
| `AGY_ACP_RESET_BUSY` | 调用 `antigravity_reset_session` 时会话仍活跃或处于 `inFlight`。 | 等待当前轮次结束后再重置，本轮不可重发同一 prompt。 |
| `AGY_ACP_HISTORY_REPLAYED` / `AGY_ACP_HISTORY_MULTI_ASSISTANT` / `AGY_ACP_HISTORY_TOOL_ORDER` / `AGY_ACP_HISTORY_HASH_MISMATCH` / `AGY_ACP_HISTORY_SHAPE` | 五类多轮历史失配（真重放、多 assistant、工具顺序、hash 失配、形状不符）；清洁态零 prompt 硬拒。 | 勿重放或篡改历史；必要时调用 `antigravity_reset_session` 或新建会话。 |
| `AGY_ACP_REBASELINE_LIMIT_EXCEEDED` | 连续重基线次数超过 `MAX_CONSECUTIVE_REBASELINES`（`3`）。 | 新建 DSH 会话。 |
| `AGY_ACP_PERMISSION_REQUIRED` | ACP 发出权限请求但当前策略拒绝批准（默认 `'reject'`）。 | 评估风险后按需调整 `acpPermissionPolicy` 或改走其他方式。 |
| `permission_not_pending` / `not_owner` | 权限卡片（`permissionPolicy: 'ask'`）相关：请求已被处理/超时；`not_owner` 只在调用方显式要求 `requireOwner: true` 时出现。 | 重新打开侧栏面板确认全局待审（不再要求 DSH 会话绑定）；需要严格归属校验时才传 `requireOwner`。 |
| `AGY_CONCURRENCY_LIMIT` | 已到 `agyMaxConcurrentPrompts` 上限（默认 0 = 不限）。 | 本请求**未派发**、可安全重试；不要自动重发同一 prompt，等前者结束再发。 |
| `AGY_ISOLATION_DIR_UNAVAILABLE` | 隔离数据目录无法创建/不可写：显式 `agyDataDir` 与自动 `per-instance` 目录**都**抛此错（fail-closed，不降级为 `inherit`）。 | 修正路径或权限；确实不需要隔离时显式改为 `agyIsolation: 'inherit'`。 |
| `desktop_disabled` / `desktop_target_changed` / `desktop_target_unverified` / `desktop_target_ambiguous` / `desktop_permission_pending` / `desktop_driver_missing` / `desktop_released_by_user` | 桌面通道未启用、目标漂移（含 `driftField`）、校验未通过、多候选歧义、权限等待、缺驱动或已人工释放锁。 | 按提示启用配置、重新 `pin`、在桌面窗口处理权限或人工确认后重试。 |
| `AGY_HEADLESS_DISABLED` | `headlessEnabled: false` 时调用 `antigravity_run`。 | 显式开启配置后再用，或改走 `antigravity_send`。 |
| `AGY_HEADLESS_TIMEOUT` | `agy --print` 未在 `--print-timeout`（+5s 宽限）内结束，子进程被强杀。 | 缩短任务或调大 `timeout_sec`（≤1800s）；进程已终止，可安全重试，但先确认对端是否已开始执行。 |
| `AGY_HEADLESS_EXIT_NONZERO` | 子进程非零退出且没有 `result(subtype=success)` 事件。 | 查看 `stderrTail` 与 `events`，修正参数或环境后重试。 |
| `AGY_HEADLESS_BAD_OUTPUT` | 没有 success 结果、`result.subtype` 不是 success，或 stream-json 被截断/无法解析。 | 视为失败，不要用半截输出；必要时加 `--dry-run` 核对 argv。 |
| `AGY_HEADLESS_OUTPUT_TOO_LARGE` | stream-json 单行 ≥ 8 MB。 | 缩小输出（限制 diff/日志），或改用 `antigravity_send` 分任务。 |
| `AGY_HEADLESS_SPAWN_FAILED` / `AGY_HEADLESS_ABORTED` | 子进程无法启动 / 调用方中止。 | 检查 `agyPrintExecutable`；中止后不要自动重发。 |
| `AGY_HEADLESS_DATA_DIR_UNAVAILABLE` | 数据目录（`agyPrintDataDir` 或临时 HOME）不可创建/不可写。 | 修正路径或权限；失败发生在 spawn 之前，未派发任何请求。 |
| `AGY_HEADLESS_BAD_ARGS` | `allow_resume` 与 `conversation_id` 未成对出现，或 schema 内容非法/过大。 | 两者必须同时给；schema 上限 256 KB 且不得引用远程 `$ref`。 |

## 10. 已知限制

1. **工具桥覆盖范围有限**：开启 `acpToolBridge` 后只翻译 `claim_task` 与 `update_task` 两个调用，其余 DSH 工具不提供给 Gemini。
2. **思考内容仅为摘要**：`agy` 推送的思考事件只有简短摘要句子，不是完整推理过程。
3. **桌面通道仅单轮真机验证**：多轮连续对话、权限卡、多窗口选择与模型切换尚未经过真机验证。
4. **`ui-gate` 存在 1 条既有失败**：`scripts/ui-model-integration.test.mjs:872` 的 slot 断言存在 1 条既有失败，与插件功能无关。
5. **成员会话开局失败无法自愈**：成员会话一旦在开局阶段失败，不会在原会话内自动恢复，需新建会话重新开始。
6. **派发/session-prompt 层失败不自愈（安全边界）**：当上游网关、唤醒层或本地 `agy` 子进程在派发返回前被打断时，插件只在对应 job 中留下一次可观测的失败记录（`lastInterrupt` / 内存可读并尽力落盘的 `wakeFailureCount`），在派发 / `session/prompt` 层属于一次性失败、不会自愈（唤醒投递是唯一例外：0.6.2 起失败后按 5s → 20s → 60s 退避自动重试最多 3 次，仍未送达则停在 `wakeState` 为 `failed` 并保留 `pendingWake`，重启/下一轮 tick 只补投一次；重试只重投已缓存的回复文本，不会重发 `session/prompt`），需由外层（调用方、队长或用户）核对状态后显式重试。插件绝不自动重发 `session/prompt`，因为中断后无法证明对端 agent 未执行该请求。另：`antigravity_cancel` 仅释放 Bridge 侧 `state.locks`（`state.json`），与原生 provider 账本（`native-sessions.json`）相互独立。
7. **MCP 只覆盖 stdio + 只读聚合**：0.6.0 的 MCP 桥只有「配置注入」与同仓只读 server（`bridge_status` / `bridge_relay_brief`，job 明细需显式白名单 + `mcpScope`）；不支持 HTTP/SSE transport、写操作，也不把 MCP server 当 DSH 工具注册，更不提供任何 DSH 团队工具（`send_message`/`claim_task`/`update_task` 是故意不在的）。原生模型路由仍不注入 `mcpServers`。
9. **暂不支持按日期轮转**：派发/隔离/GC 的 trace 行追加写入 `<stateFile>.log`（与 `state.json` 同目录）。0.6.1 起按大小轮转（`logMaxBytes` 默认 10 MiB、`logKeep` 默认 3，`logMaxBytes: 0` 可关闭），但**没有按天/按小时轮转**，也没有压缩：想按时间归档仍需人工处理。
10. **切换 `agyDataDir` 后旧数据目录下的 native session 不可恢复**：`native-sessions.json` 里记录的是旧数据目录下的会话账本，换目录（或改 `agyDataLabel`）后这些会话在 agy 侧不可达；`session/resume` 失败错误码与消息可能不同于 `-32002`，需要按 §9 的 ACP 错误表核对后重建会话。
11. **原生审批卡片摘要限制（Sol-②，已知限制）**：DSH 原生审批卡片仅展示约 240 字命令摘要、无完整参数/文件详情（Host 卡片字段限制，不改协议）；**详情看面板 / `antigravity_permission` list**。
8. **并发隔离只解决目录争用，不改变会话串行**：`agyIsolation` / `agyDataDir` 解决的是多宿主共用数据目录导致的 `session/new` 冲突；同一会话连续两条 prompt 仍然串行（第二条返回 `busy`），`agyProcessPerSession` 只是把同一进程内的会话状态分开，不会放宽该约束。`agyDataGcRetain` 的 GC 也只在没有在途 job、且未开启 `--process-per-session` 时运行。
12. **唤醒等待者已消失的会话时只重试约 5 分钟**：`replied` job 的 owner Agent 若一直不在线（例如原会话已关闭、或 job 来自另一个窗口的 agent id），0.6.5 起累计 75 次轮询（默认 `pollMs=4000`）后置 `wakeState='failed'`、`lastInterrupt.code='AGY_WAKE_AGENT_NOT_LIVE'` 并停止重试，避免每 4 秒重写 `state.json` 的无限循环；回复仍可用 `antigravity_read` 按 jobId 取回，重新唤醒需外层再次调用或手工重投。

## 11. 测试与验证

本仓库的自动化验证均**离线可复现**，使用本地假 ACP 对端 `scripts/mock-agy-acp.mjs` 与 `AGUIA_FAKE_SCENARIO` 替身驱动，不需要连接外网。

在插件根目录执行：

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

> `package.json` 里的 `npm run isolation-test` 是 `node scripts/offline-test.mjs` 的别名（历史上并发隔离用例曾计划独立成 `scripts/isolation-test.mjs`，最终并入 offline 套件；库里没有这个独立文件），保留别名是为了不打断既有入口。

> **改前端必须重新生成 bundle。** `client/index.js` 是生成产物，不要手工编辑：它由 `client/locale.js` + `client/panel.js` + `lib/web-remote.js` 中的 Remote 描述符拼装而成。改完这些源码后运行 `node scripts/build-client.mjs` 重新生成；`node scripts/build-client.mjs --check` 只校验不写盘，bundle 与源不一致时以非零退出并打印漂移 hunk（行号 + 前后内容），可直接挂进门禁，避免再次出现「源码改了、产物没同步」的手工遗漏。

各脚本职责与当前基线：

- `scripts/build-client.mjs`：Web 客户端 bundle 生成器与漂移门禁。`node scripts/build-client.mjs` 生成 `client/index.js`，幂等（连续两次生成字节完全一致、只依赖 Node 内置与仓内模块）；`--check` 只比对不写盘，漂移时退出码 1 并给出 hunk 位置；`--print` 输出到 stdout；`--root <dir>` 可对另一份检出执行同一套校验。
- `scripts/offline-test.mjs`：462 例离线回归测试（含 MCP 注入、同仓 server 协议与日志轮转用例），覆盖协议交互、多轮语义、权限策略与权限卡片、附件校验、思考隔离、状态恢复与并发隔离（默认值/非法值/目录布局/同会话串行/并发上限/GC，以及共享数据目录复现 `session/new` 冲突、`per-instance` 消除冲突的假 ACP 夹具）。
- `scripts/headless-test.mjs`：53 例离线测试，用假 `agy --print` 覆盖 headless 的 argv 形状（`--print=` / stdin 二选一、`--print-timeout` 带单位、拒绝 acp 专属开关）、success/error/退出码判定、非 JSON 行、EOF 截断、8 MB 超长行、超时强杀、`--dry-run` 脱敏、不写 state、环境变量过滤、数据目录预检、`allow_resume` 复制与会话透传、并发上限与计数器释放。
- `scripts/schema-check.mjs`：DSH 工具 JSON Schema 子集预检，校验全部 11 个已注册工具的参数与输出 schema。
- `scripts/output-check.mjs`：用真实 `AntigravityBridgeService` 驱动 11 个工具的输出 schema 与渲染（含 headless dry-run 与权限只读面），断言每个工具都命中它自己的 outputSchema（11 个工具 / 79 项检查）。
- `scripts/machine-identity-test.mjs`：机器身份（`machine.json`）落盘位置、回落目录与 `machineId` 稳定性的 11 个 `node:test` 用例。
- `scripts/tool-call-bridge-test.mjs`：64 例工具桥专项测试（含「MCP 注入不进入原生模型路由」断言），覆盖 `claim_task` 与 `update_task` 的翻译、拒绝对照与边界行为。
- `scripts/desktop-test.mjs`：61 例桌面备用通道离线测试，覆盖 ACP 默认路径、opt-in、`pin`/`discover`、键盘注入与读回、无 `busy` 归属交付及 `cancel` 解锁。
- `scripts/catalog-test.mjs`：模型目录容错、只读 `refreshModels` 端点与面板刷新按钮专项测试。
- `scripts/round2-test.mjs`：原生 Gemini provider 多轮装配、恢复分类、清理容错与纠偏行为回归测试。
- `scripts/thought-test.mjs`：思考摘要收集、隔离与防泄漏专项测试。
- `scripts/wake-member-test.mjs`：成员会话唤醒投递与隔离专项测试。
- `scripts/wait-progress-test.mjs`：`antigravity_wait` 的 progress 模式（当前状态/已等待时长/最近活动条数夹取）专项测试。
- `scripts/tool-scope-test.mjs`：preset 工具白名单（`tool-scope`）过滤与 `not_found`/`forbidden` 语义专项测试。
- `scripts/ui-gate.mjs`：Web 客户端 bundle 挂载与集成测试门禁（10 pass / 1 既有 slot 断言）。
- `scripts/mock-agy-acp.mjs`：离线测试使用的假 ACP 对端，模拟标准 ACP 响应、事件推送与异常场景。

## 12. 版本与变更

当前版本：**`0.6.5`**。完整变更历史见 [CHANGELOG.md](CHANGELOG.md)。

## 13. License

MIT License

Copyright (c) 2026 pordlm
