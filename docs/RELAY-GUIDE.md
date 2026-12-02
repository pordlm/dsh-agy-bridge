# Antigravity 中继使用手册（RELAY GUIDE，0.5.6）

这是一份**自包含**的手册：给新会话里的操作者（人或 AI）直接照做，不必先读源码。
实现细节见 [DETAIL.md](DETAIL.md)，精简派单口径见 [RELAY-PLAYBOOK.md](RELAY-PLAYBOOK.md)（内容与本手册第 3～6 节一致）。

---

## 1. 它是什么

DSH 插件 `@pordlm/dsh-antigravity-bridge`（0.6.0 及更早叫 `dsh-agy-bridge`）把任务派给**本机 Antigravity（agy）**执行体，再把原文结果带回 DSH。

三条链路，按优先级：

| 链路 | 说明 | 何时用 |
|---|---|---|
| 中继（默认） | `antigravity_send` → 本机 `agy acp` 子进程 → 结果回传 | 默认都用这条 |
| ACP 直连成员 | AgentTeams 成员 provider 直接选 `antigravity-agy-acp` | 需要团队成员直接当执行体/审查体 |
| 原生 provider | 走 agy 自带的模型供应商 | 与本插件无关，仅说明模型来源 |

中继本身**不产生内容**：不总结、不改写、不替执行体跑测试。

---

## 2. 前置条件

- Windows（非 Windows 直接报 `cli_terminal_unsupported`；桌面通道还依赖 PowerShell UIA + `SendInput`）。
- DSH 已装、bundle 已启用（`plugin_manager` 里条目 id 为 `include:antigravity-bridge`）。
- 本机已安装官方 Antigravity CLI 并**登录**（面板「打开登录终端」；未登录时状态显示「未知（查不到）」）。
- 首次使用核对：`antigravity_config()`、`antigravity_list()` 都能正常返回。

---

## 3. 九个工具

| 工具 | 作用 | 关键点 |
|---|---|---|
| `antigravity_relay_brief` | 取结构化派单口径 | `role=implement\|review`，只读、不发网络 |
| `antigravity_send` | 派单 | `wait:true`；`timeout_sec` 300～600（上限 600）；只要 `path_refs`，不贴正文 |
| `antigravity_wait` | 等终态 | 用返回的 `job_id`；`mode:"progress"` 只看不阻塞 |
| `antigravity_read` | 查看 job | **超时后第一步**；读取不消费回复 |
| `antigravity_cancel` | 取消/解除占用 | 在途 ACP job 发送 `session/cancel`；已结束观察的 desktop job 只解除桥侧占用 |
| `antigravity_list` | 列本会话 job | 只列自己的，不暴露 Antigravity 历史 |
| `antigravity_config` | 看模型/强度/能力 | `transport:"desktop"` 查桌面通道；`conversation_id` 可续会话 |
| `antigravity_reset_session` | 手动重基线 | 不用重建对话即可清掉绑定；忙时 `AGY_ACP_RESET_BUSY` |
| `antigravity_desktop_pin` | 固定桌面窗口 | `pin` / `clear` / `status`；只读探测，不抢焦点 |

---

## 4. 标准派单流程

1. **取口径**：`antigravity_relay_brief({ role: 'implement' })`（审查用 `'review'`）。
2. **发送**：`antigravity_send({ message, path_refs:[绝对路径...], wait:true, timeout_sec:600, model, effort })`。
3. **等待**：未到终态就用 `job_id` 调 `antigravity_wait`。
4. **超时**：**绝不重发同一 prompt**。先 `antigravity_read({ job_id })` 看状态与已落盘内容，再决定继续等。
5. **回传**：原文搬运执行体输出，并标注**「执行体自报」**；测试数、退出码、文件变更一律原文，不代改。

### 四条硬纪律

1. 只搬运不代跑：不替执行体跑测试、不替它下结论、不替审查体改写 findings。
2. 超时先 read，绝不重发（重发＝重复 job、重复计费）。
3. 结果原文回传 + 「执行体自报」标注。
4. 不写正文：活动条目只放元数据，不放工具结果正文或文件内容；正文走 `path_refs`。

---

## 5. 模型与推理强度

- 角色默认（与 `antigravity_relay_brief` 完全一致）：

| role | model | effort |
|---|---|---|
| implement | `gemini-4-hydrogen` | `medium` |
| review | `gemini-4-neon` | `medium` |

- 可选模型以 `antigravity_config()` 的实时目录为准（如 `gemini-4-neon/carbon/argon/hydrogen`、`gemini-3.8-flash`、`claude-opus-5-5` 等，随账号变化）。
- 目录不会自动刷新：面板「刷新模型目录」或 `antigravity_config()` 重探；解析失败保留上次可用列表并标时间戳/错误码。
- 模型与强度**按会话保存**；中途换模型会报 `AGY_ACP_MODEL_CHANGED`（设计如此，新建会话再换）。

---

## 6. 绑定账本与自愈

中继把「DSH 会话 ↔ agy ACP 会话」记在 `native-sessions.json`，并校验每轮历史的 `role + id` 前缀。

**自动自愈（原子重基线）**：下列五码不再硬拒，而是关闭旧 ACP 会话、写墓碑、开新会话，**只发末尾连续 user 段**（前文不进入新会话）：

- `AGY_ACP_HISTORY_REPLAYED`（真重放，仍零派发硬拒）
- `AGY_ACP_HISTORY_MULTI_ASSISTANT`
- `AGY_ACP_HISTORY_TOOL_ORDER`
- `AGY_ACP_HISTORY_HASH_MISMATCH`
- `AGY_ACP_HISTORY_SHAPE`
- `AGY_ACP_SYSTEM_CHANGED`（system 提示词变化，0.5.3 起同样自愈）

约束：
- 只有**末尾是连续 user 消息**才重基线；末尾是工具回复轮则硬拒且零 prompt，提示发新消息或手动 `antigravity_reset_session`。
- 连续 3 次（`MAX_CONSECUTIVE_REBASELINES=3`）报 `AGY_ACP_REBASELINE_LIMIT_EXCEEDED`，需人工介入。
- 墓碑写在状态里（`rebaseline/resetAt/reasonCode/previousAcpSessionId/cwd/lastCommittedUserId/consecutiveRebaselines`），可用 `antigravity_config()`/`capabilities` 观察。

---

## 7. 错误码速查

| 码 | 含义 | 处置 |
|---|---|---|
| `AGY_ACP_ACCEPTANCE_UNKNOWN` | 上轮是否被受理未确认 | **禁止自动重发**；`antigravity_read` 查证或新建会话 |
| `AGY_ACP_BINDING_UNKNOWN` | 历史没有原生会话绑定 | 不重放历史；重基线或新建会话 |
| `AGY_ACP_UNSUPPORTED_HISTORY` | 历史形状不可发送 | 看自愈是否可用；否则手动 reset |
| `AGY_ACP_REBASELINE_LIMIT_EXCEEDED` | 连续重基线超限 | 停手，人工排查（模型/工作区/system 是否反复变） |
| `AGY_ACP_RESET_BUSY` | 手动重置时正忙 | **本轮不可重发**，等当前轮结束再试 |
| `AGY_ACP_SESSION_BUSY` | 同名会话正被占用 | 等当前 job 结束 |
| `AGY_ACP_MODEL_CHANGED` | 中途换模型 | 新建会话 |
| `AGY_ACP_WORKSPACE_MISMATCH` | 工作区与绑定不一致 | 新建会话/重基线；确认 `cwd` |
| `AGY_ACP_MESSAGE_ID_REQUIRED` | 增量消息缺 id 锚点 | 补 id 或新建会话 |
| `AGY_ACP_EMPTY_PROMPT` | 没有可发送的新增内容 | 补一条 user 消息 |
| `AGY_ACP_TIMEOUT` | 轮次超时 | read 后决定继续等，不重发 |
| `AGY_ACP_UNSUPPORTED_TOOLS` | 纯文本通道不允许工具调用 | 换零工具预设 |
| `desktop_disabled` | 桌面通道未启用 | 打开 `cordis.patch.yml` 的 desktop 段 |
| `desktop_target_not_configured` | 还没 pin 窗口 | `antigravity_desktop_pin({action:'pin'})` |
| `desktop_target_changed` / `desktop_target_unverified` | 窗口变了/校验不过 | 重新 pin；核对 pid/启动时间/URI |
| `desktop_reply_timeout` | 发出后没等到归属回复 | 到 Antigravity 里看，别重发 |
| `desktop_released_by_user` | 已解除桥侧占用 | 只代表桥侧释放，**不代表应用侧没收到** |

---

## 8. 桌面备用通道

默认 `desktop: { enabled: true, target: null }`——通道存在，但没固定窗口前不写任何东西。

```text
antigravity_desktop_pin({ action: 'status' })   # 看候选/当前 pin
antigravity_desktop_pin({ action: 'pin' })      # 校验后固定（pid→启动时间→exe→hwnd→URI→侧栏唯一）
antigravity_send({ transport: 'desktop', message: '...', path_refs: [...] })
```

限制（桌面通道现状，0.6.1 未变）：
- 不支持 `model`/`effort`、不支持原生附件；只认 `path_refs`。
- 真机**只验证了单轮**：pin → 键盘注入 → 读回 → 点 Send → 归属交付（回复「好的」）；多轮、权限卡、多窗口、模型切换未验证。
- busy 状态应用不暴露，归属靠「新 user 回合锚点 + 其后 assistant 回合 + 两次空闲快照一致」的启发式。
- 不能程序化启动 Antigravity（`exit 9`、无日志），必须由用户先打开窗口。
- `antigravity_cancel` 对已结束观察的 desktop job 只能解除桥侧占用（清锁），不会撤回应用侧已发生的操作。
- 面板「Antigravity CLI 状态」卡片里有「识别本地 Antigravity」按钮（只读探测，不写 `desktop-target.json`）。

---

## 9. 状态文件、机器身份与隐私

目录：`<DSH_HOME>/antigravity-bridge/`（本机为 `D:\dsh-home\antigravity-bridge`）。

| 文件 | 内容 | 说明 |
|---|---|---|
| `machine.json` | `machineId`（uuid v4） | 首次启动生成；损坏会改名 `.corrupt-<ts>` 后重建 |
| `state.json` | job/锁/墓碑 | 带 `machineId`；**异机文件整份隔离**为 `state.foreign-<id>-<ts>.json`，内存从空开始 |
| `native-sessions.json` | 会话绑定账本 | 同样按 machineId 隔离；无 machineId 的旧文件按 legacy 采用并补写 id |
| `desktop-target.json` | 运行期窗口 pin | 校验失败/异机→隔离，发送报 `desktop_target_not_configured` |
| `permission-audit.jsonl` | 权限决策审计 | 0.6.0 起每次决策追加一行；>5 MB 轮转为 `permission-audit.<ts>.jsonl`。 |
| `state.json.log` | 调试日志 | 0.6.1 起按大小轮转：默认 10 MiB、保留 3 个（`logMaxBytes` / `logKeep` 可调，`logMaxBytes: 0` 关闭）；多实例共享同一 state 目录时轮转为 **best-effort** |
| `agy-data/<label\|v1>-<fp12>/` | 受管 agy 数据目录（0.6.0 opt-in） | 仅 `agyIsolation: 'per-instance'` 时生成；内含 `.bridge-agy-data.json` 标记；`agyDataGcRetain` 只在无在途 job 时清理 >7 天的受管目录，显式 `agyDataDir` 永不参与 GC |

隐私规则：
- **便携包不含任何个人数据**：打包器有白名单 + 黑名单（`machine.json`/`state.json`/`native-sessions.json`/`desktop-target.json`/`*.bak`/`*.tmp`/`*.foreign-*`/`*.corrupt-*` 一律不得入包）；`--verify-only` 会点名违规文件并非 0 退出。
- 换机时旧数据只会被隔离（rename），不会被删除；删不删由人决定。
- 状态隔离是「不误用别人数据」，不是加密：文件仍是明文，注意目录权限。

---

## 10. 部署与验证（改完代码后）

1. 备份现网包：`package.backup-<ts>`。
2. 同步 `lib/ client/ locale/ docs/ preset/ package.json` 到加载目录（本机为 junction `D:\dsh-home\profiles\web\node_modules\dsh-agy-bridge` → `desktop-staging\verification\releases\web-local-0.3.0\package`）。注意 0.6.1 起仓库包名是 `@pordlm/dsh-antigravity-bridge`，**部署目录的 junction 名与 profile 里的 include id 仍是旧的**，改名切换要按 [RENAME-MIGRATION.md](RENAME-MIGRATION.md) §profile 一起做。
3. 逐文件 SHA256 对比，必须全 MATCH（`cordis.patch.yml` 属部署 patch，差异保留）。
4. `plugin_manager` 关闭再开启 `include:antigravity-bridge`（会热重载两次 applied）。
5. 便宜工具验证：`antigravity_relay_brief` / `antigravity_config`。
6. 请用户刷新面板再验 UI。

十六条门禁（全 EXIT=0 才算绿；计数以脚本输出为准）：

```powershell
node scripts/build-client.mjs --check            # bundle 漂移门禁（不写盘）
node scripts/machine-identity-test.mjs      # 11
node scripts/offline-test.mjs               # 462（含并发隔离、原生审批/自动审批、t31 人机边界、全局权限 RPC 签名回归、MCP 注入/同仓 server、日志轮转）
node scripts/headless-test.mjs              # 53（假 agy --print：argv 形状/超时/截断/环境过滤/续写）
node scripts/round2-test.mjs                # 21  （加 --live 才连真机）
node scripts/tool-call-bridge-test.mjs      # 64
node scripts/desktop-test.mjs               # 61
node scripts/catalog-test.mjs               # PASS
node scripts/wake-member-test.mjs           # 17（含唤醒失败退避重试/重启补投/结构性原因不消耗预算/不重发 prompt）
node scripts/thought-test.mjs               # 8
node scripts/schema-check.mjs               # 11
node scripts/output-check.mjs                  # 11/11 tools（84 checks）
node scripts/wait-progress-test.mjs            # PASS
node scripts/tool-scope-test.mjs               # PASS
node scripts/ui-gate.mjs                       # 10 pass / 1 known
node scripts/build-portable.mjs --verify-only  # ENTRIES=38 VERSION=0.6.6
```

打包：`node scripts/build-portable.mjs` → `dist/pordlm-dsh-antigravity-bridge-0.6.5.zip`（36 条目，含 LICENSE / `lib/uia-driver.ps1` / CHANGELOG）。

---

## 11. 常见故障

- **侧栏面板看不到待审卡片**：0.6.3 起待审列表是**全局**的（不依赖 DSH 会话绑定），面板打开即调 `permissionList`（不带 sessionId），卡片同时显示 DSH 会话 id 与 ACP conversationId；若仍为空，用只读工具 `antigravity_permission`（`action="list"`）核对服务端待审数量。0.6.4 起 `permissionList`/`permissionRespond` 是**全局 RPC**（描述符不带 agent 作用域），无会话绑定时也可调用；若出现 `request_failed`，说明部署的仍是 0.6.3 之前的 bundle，重装即可。**0.6.5 起这两个方法的签名只有 `request`**（不再有 `agent` 形参）：Typert 网关按形参名推断 SRC 描述符，留着 `agent` 会让全局方法在网关侧重新要求 `agentId`；`permissionAuto` 仍保留 `(agent, request)`。决策审计仍记录 owner 与对话 id，并新增本次授权的 `scope`（`once`/`kind`/`all`）与 `callerAgentId`（面板路径为空串）。

| 现象 | 原因 | 处置 |
|---|---|---|
| `EBUSY ... conversation_summaries.db` | agy 子进程未真正退出就删临时目录 | 0.5.4 已修（等 exit→SIGKILL→`taskkill /PID /T /F`→重试）；仍复现时按日志里的 PID 精确处理，**禁止按进程名杀** |
| job 卡 `acceptance_unknown` 且占锁 | 上一轮受理未确认 | 0.5.4 起桌面 job、0.5.7 起 ACP `acceptance_unknown` job 均可通过 `antigravity_cancel` 解除桥侧占用（`desktop_released_by_user` / `acp_released_by_user`） |
| 面板模型目录消失/报错 | 探测失败 | 重试「刷新模型目录」；解析失败会保留上次列表 |
| 桌面发送一直 `desktop_target_unverified` | 窗口重建/URI 带 query 差异 | 重新 `pin`；确认会话页与侧栏 URI 归一后一致 |
| `state.json.log` 过大 | 0.6.1 前未轮转；轮转只按大小、不按时间 | 0.6.1 起默认 10 MiB 轮转、保留 3 个（`logMaxBytes`/`logKeep` 可调，`logMaxBytes: 0` 关闭）；老实例升级后仍建议先截断一次历史大文件 |
| 唤醒/派发被打断（`502` / `ACP session/new: Internal error` / `unexpected end of JSON input`） | 上游网关、唤醒层截断或并发共用同一 `--gemini-dir` | 核对 `lastInterrupt` / `wakeFailureCount` 后由外层显式重试；多成员并发时先排查是否共用 `--gemini-dir` |
| `ACP session/new: Internal error` 两人同时必现 | 两个宿主进程共用 agy 默认数据目录 | 0.6.0 起给每个实例配 `agyIsolation: 'per-instance'`（或各自的绝对 `agyDataDir`）；`antigravity_config` 的 `isolation.agyDataDir` 可确认实际目录 |
| `session/resume` 报 `-32002` 或「not found / not accessible」 | 会话在 agy 侧已不可达：换了 `agyDataDir`/`agyDataLabel`、清了 `agy-data` 目录，或用旧数据目录的账本去 resume | acp 层把 -32002 + `session not found`/`not accessible` 归为 `unknown_session`（`restoreError`），插件只能新建会话重跑；切换数据目录后 `native-sessions.json` 里的旧账本不可恢复 |
| `antigravity_run` 报 `AGY_HEADLESS_EXIT_NONZERO` / `BAD_OUTPUT` | `agy --print` 非零退出、没有 `result(subtype=success)`，或 stream-json 被截断 | 看 `stderrTail`/`events`；先用 `--dry-run` 核对 argv 与提示通道（位置参数 vs stdin），不要拿半截输出当结果 |
| `antigravity_run` 报 `AGY_HEADLESS_TIMEOUT` | 超过 `--print-timeout`（默认 300s，+5s 宽限后强杀） | 调大 `timeout_sec`（≤1800s）；进程已终止，重试前先确认对端是否已开始执行 |
| `AGY_CONCURRENCY_LIMIT` | 达到 `agyMaxConcurrentPrompts` 上限 | 本请求未派发，可安全重试；需真正并行时调大上限或分实例部署 |
| 面板出现「待审权限」卡片 | 配置了 `permissionPolicy: 'ask'`，agy 发出 `session/request_permission` | 由人类在面板点「允许一次 / 拒绝」；模型只能用 `antigravity_permission`（`action=list`）查看，不能批准。无决策 `permissionTimeoutMs`（默认 120s）后按拒绝处理并写 `permission-audit.jsonl` |
| `permission_not_pending` / `not_owner` | 权限请求已超时/已处理，或不属于当前 DSH 会话 | 重新打开面板确认；跨会话绝不能代答 |
| `AGY_MCP_CONFIG_INVALID: …` | `mcpServers`/`mcpScope` 配置非法（名字、绝对路径、env 白名单、参数上限） | 按报错字段路径改 `cordis.patch.yml`；报错只给变量名，不回显 env 值；`mcpServers` 属 user-only 配置，模型/面板都改不了 |
| MCP server 起不来 / `session/new` 失败 | 注入的 `command` 不存在或 `args` 指向的脚本路径错 | 用 `antigravity_config` 的 `mcp` 输出核对 name/command/argsCount；agy 侧错误原样保留，命令里不要放相对路径 |
| 同仓 MCP server 返回 `tool_disabled` / `scope_required` / `not_owner` | 默认 fail-closed：job 明细工具需 `DSH_AGY_BRIDGE_MCP_TOOLS` 白名单 + `DSH_AGY_BRIDGE_MCP_SCOPE`，且 job 必须属于该 scope | 显式配置白名单与 scope；聚合工具 `bridge_status`/`bridge_relay_brief` 始终可用 |
| `bridge_status` 返回 `state_unavailable` | state 文件缺失/损坏，或 `DSH_AGY_BRIDGE_STATE` 指向错 | 核对 `DSH_AGY_BRIDGE_STATE`（默认 `$DSH_HOME/antigravity-bridge/state.json`）；server 只读、不会创建状态文件 |

> **关于唤醒/派发被打断（如 `unexpected end of JSON input` / `502` / `ACP session/new: Internal error`）**：
> 若打断发生在派发返回前，插件侧只会在上层 job 中留下一次可观测的失败记录（含 `lastInterrupt` 与内存可读/尽力落盘的 `wakeFailureCount`）。**在派发 / `session/prompt` 层，失败是一次性的、可观测的、不会自愈**（仅唤醒投递在 owner 暂未就绪时保留既有 `pending` 轮询，不代表派发自愈或已恢复），需要外层（成员唤醒、队长或用户）核对后显式重试或先排查上游（多成员并发时优先排查是否共用同一个 `--gemini-dir`）。插件刻意绝不自动重发 `session/prompt`，因为在传输或进程中断后无法证明对端 agent 没有执行该轮请求，这是不可突破的安全边界。另：`antigravity_cancel` 仅释放 Bridge 侧 `state.locks`（`state.json`），与原生 provider 账本（`native-sessions.json`，遇 `inFlight` 仍报 `AGY_ACP_RESET_BUSY`）相互独立。

---

## 12. 版本与索引

- 当前版本 **0.6.1**：包名 `@pordlm/dsh-antigravity-bridge`，便携包 `pordlm-dsh-antigravity-bridge-0.6.1.zip`（36 条目）；0.6.1 的日志轮转 / 死代码清理 / 包名改动**只在仓库内**，未 commit、未发布 npm、未新建 GitHub Release。
- 上个已发布版本 **0.5.7**：tag `v0.5.7`、Release 链接 https://github.com/pordlm/dsh-agy-bridge/releases/tag/v0.5.7 ，便携包 `dsh-agy-bridge-0.5.7.zip`。
- 上一个发布 **v0.5.5**：commit `47b71ae`、tag 对象 `2c33a07`、Release 链接 https://github.com/pordlm/dsh-agy-bridge/releases/tag/v0.5.5 。
- 上一个发布 **v0.5.4**：commit `761db7a`、tag 对象 `a24ad09`、`dsh-agy-bridge-0.5.4.zip`（255,692 B，SHA256 `9b9b4bf996ac72586551579d8be9110960ecfab6f0310bdae49759c0fb1a5ab0`）。

| 文件 | 作用 |
|---|---|
| `lib/index.js` | 工具定义与装配 |
| `lib/bridge.js` | job 生命周期、锁、状态持久化 |
| `lib/acp.js` | ACP 传输与协议事件 |
| `lib/model-adapter.js` | 绑定账本、自愈重基线、子进程生命周期 |
| `lib/model-catalog.js` | 模型目录探测与缓存 |
| `lib/desktop.js` / `lib/desktop-attribution.js` / `lib/uia-driver.ps1` | 桌面通道与归属 |
| `lib/web-remote.js` / `client/panel.js` | 面板与只读 RPC |
| `scripts/*-test.mjs` | 十六条门禁 |
| `scripts/build-portable.mjs` | 便携包白名单打包/校验 |
