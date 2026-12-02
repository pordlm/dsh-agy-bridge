# Antigravity 桥（官方 ACP 通道）

本插件把 DeepSeek Harness 与本机 **Antigravity CLI 的官方 `agy acp`** 连接起来。
DSH 会话派发一个 ACP prompt；桥只在对应 prompt 请求成功结束、且得到可交付的
assistant 最终文本时，才把回复交给原 DSH 会话。它不经过桌面应用私有 RPC，不反代
Google 上游模型接口，也不读取登录凭据。

## 数据流

1. **初始化**：`AcpClient` 以配置的 `agyExecutable`/`agyArgs` 启动本地子进程，
   通过 stdio 发送 ACP v1 的 `initialize`。客户端声明不提供 fs/terminal 能力。
2. **会话**：新任务 `session/new({cwd, mcpServers: []})`；续聊优先
   `session/resume`，仅在服务返回 method-not-found 且 `loadSession` 为真时回退
   `session/load`。加载期间回放的旧 user/assistant 消息全部忽略。
3. **模型与强度**：从 `configOptions` 按 `category: "model"` 和
   `category: "thought"` / `"thought_level"` 选择（也接受 id/name 回退；真实
   agy 1.5.14 使用 `thought_level`）。分组 `select` 的选项会展开为“组名 / 项名”，
   仍可用原来的项名选择。先设置 model，再设置 thought；每次都要求返回完整
   `configOptions`，且其中 `currentValue` 与请求值一致。派发前确认值保存在
   `confirmed`，之后服务通过 `config_option_update` 或 prompt 结果报告的实际值
   更新 `effective`；两者不一致时结果会分别显示。任何一步失败都停止派发；已经
   生效的前一步会保留在 job 的 `effective` 与 `configOptions` 快照里。
4. **附件**：`attachments` 是调用者显式给出的绝对文件路径。桥先做路径、类型、
   数量、单件/总字节校验，再按 `initialize` 声明的 `image`/`embeddedContext`
   读取并构造 ACP 内容块。未协商或类型未知时在读取内容前失败。`path_refs` 只
   生成 `[path_reference]` 文本块，不读取内容。
5. **一轮一 job**：job 在写入 prompt 前持久化；同 ACP 会话有 lock，只允许一个在途
   prompt。`session/prompt` 的 JSON-RPC 请求与通知按会话/请求关联；只有
   `agent_message_chunk` 的最终文本进入回复，thought/tool/只读进度不进入。
6. **完成判定**：`stopReason === "end_turn"` 且文本非空才是 `replied`。
   `refusal`、`max_tokens`、`cancelled`、空回复、未知 stopReason 都是失败，不唤醒。
7. **投递**：`replied` 后只通过 job 的固定 owner Agent 调用一次 `followup`。
   `wait` 进行中会抑制自动唤醒；`wait` 超时只返回 `wait_timeout`，不改变 job
   状态，之后仍可用 job_id 读取或再次等待。投递成功不会重复唤醒；投递结果未知时会重投，
   最多 3 次、可能重复唤醒同一回复；绝不重发 ACP session/prompt、绝不重跑 job。同一
   job 的并发等待者按计数抑制唤醒，最后一个等待者退出前不会提前唤醒。
8. **取消**：`antigravity_cancel` 先校验 job owner，再对在途 ACP prompt 发送
   `session/cancel`，短暂等待实际的 `session/prompt` 响应；状态由返回的
   `stopReason` 更新（通常 `cancelled` → `failed/cancelled`），不伪造回复、不重发。
   如果服务在窗口内没有结束，job 保持 `accepted`，记录 `cancelRequested`，之后
   仍可读取或等待。

## 状态与失败语义

- `not_sent`：可证明没有写入 prompt（spawn/initialize/session/config 失败，
  或 prompt 请求在写入前失败），可安全重试。
- `accepted`：prompt 请求已写入子进程，等待对应的 `session/prompt` 结束。
- `acceptance_unknown`：prompt 可能已送达但结果不明（传输中断、旧进程退出、
  插件在 prompt 期间重启）。**派发/session-prompt 层为一次性失败、可观测、不会自愈、不会自动重发**；
  保留 Bridge 侧 `state.locks`（`state.json`），避免同会话并发覆盖，需外层核对后决定是否重试或通过
  `antigravity_cancel` 显式解除 Bridge 侧占用（`acp_released_by_user` / `desktop_released_by_user`；注：原生 provider 账本 `native-sessions.json` 的 `inFlight` 仍受 `AGY_ACP_RESET_BUSY` 保护，不受 `antigravity_reset_session` 强制解除）。
- `lastInterrupt` 与 `wakeFailureCount`（可观测字段，无异常时省略）：
  - `lastInterrupt`：`{ at, phase: 'before_write' | 'after_write', code, message }`（`message` ≤ 500 字，不含正文），记录派发/恢复/关闭期间最近一次打断；
  - `wakeFailureCount`：记录 `maybeWake` 实际唤醒投递异常的累计次数（内存可读、尽力落盘；owner 暂未就绪时的 `pending` 正常轮询投递不计入，该轮询属既定投递等待而非派发自愈）。
- 面板能力 `capabilities()` / `refreshModels()` 思考强度兜底顺序：优先取 `model-catalog` 每模型的 `efforts`（输出 `modelEfforts`、`degradedModels`），当前模型未命中时顶层 `efforts` 按「目录 `entries[].efforts` → `config.efforts` → `['low']`」三级兜底；绝不清空列表，也不静默丢弃已选 `effort`。
- `failed`：请求已结束但没有可交付最终回复；不唤醒。
- `replied`：有最终回复，缓存在 job 上；等待超时也不会消费。

插件重启时：

- `creating`/`resuming`/`configuring` → `not_sent`（prompt 尚未发出）；
- `prompting` 或 `accepted` → `acceptance_unknown`（保留 lock）；
- `wakeState: "delivering"` → `delivery_unknown`（投递结果未知时会重投，最多 3 次、可能重复唤醒同一回复；绝不重发 ACP session/prompt、绝不重跑 job）；
- 旧版本桌面通道的 job → `failed/legacy_state`，不迁移、不重发。

## 桌面备用通道（显式）

ACP 是唯一缺省通道。`transport: "desktop"` 才进入桌面通道，且必须先在配置里
固定五元组目标（`pid`、`startedAt`、`hwnd`、`uri`）并 `desktop.enabled: true`：

1. **目标校验**：`lib/desktop.js` 起一个 `pwsh -File lib/uia-driver.ps1` 子进程，
   请求体只走 stdin（不拼 shell）。驱动核对进程存在、启动时间差 ≤2s、可执行文件
   路径、顶层 `Chrome_WidgetWin_1` 窗口、当前 Document 完整 URI 与唯一会话链接。
   任一不符即归一为 `desktop_target_unverified`（旧码见下文映射表）。
2. **派发前预检（两次只读）**：连续两次 `inspect`（间隔约 300ms，第二次独立、不带
   基线）都必须可写空闲：显式 `phase === "idle"`，或证据式推断——历史采集完整
   （`history.complete === true`）、无 Stop 控件、无权限卡、会话日志锚点存在。两次
   的回合列表与末条 assistant 文本必须逐字一致，否则 `desktop_not_idle`；采集不完整
   则 `desktop_history_incomplete`。**驱动的根 `complete`（稳定结束）不参与“能否派发”**，
   它只在写后用于回复归属。
3. **Send 前强制落盘**：用第二次预检快照冻结基线，并先把 `targetKey`、
   `desktopConversationId`、`phase: "prompting"` 写入状态文件；`save()` 失败即
   `not_sent / state_write_failed`，不进行任何窗口写入。
4. **一次写入、一次 Send**：`dispatch` 动作确认 composer 唯一且为空、写入后读回
   严格相等、再确认 URI 未漂移，才 Invoke 一次 Send。驱动返回
   `not_sent` / `acceptance_unknown` / `invoked`；`invoked` 只表示“发出过一次”，
   不表示应用已受理。`not_sent` 会落成可安全重试的失败；`acceptance_unknown`
   保留 job、不重发。
5. **归属**：`lib/desktop-attribution.js` 轮询判定——基线之后**第一条**用户气泡必须
   唯一匹配 dispatch 文本（不匹配即 `dispatch_not_observed`，不向更晚气泡搜索；
   同一增量里第二条匹配即 `duplicate_dispatch_turn`）；每次快照复验该锚点仍在原位
   且文本未变（被改写即 `baseline_diverged`）；本轮出现过 `busy`/`permission`；
   连续两次完整空闲快照逐字一致；只取该回合之后、下一条用户气泡之前的 assistant 段。
   旧正文、进度、超时、目标漂移、权限卡都不会唤醒。
6. **权限**：识别到权限卡时 job 保持 `accepted` + `permissionPending: true`，提示
   用户到窗口处理；桥不点任何 Allow/Deny。
7. **取消**：桌面通道没有已验证的 Stop 控件；取消只 abort 本地观察，
   返回 `cancelSent: false`、`stopControl: "unavailable"`。取消标记在每个 await 之后
   复查：取消先于最终页到达时，晚到页面不会被采纳为 `replied`，也不产生唤醒。
8. **提交边界与异常出口**：驱动维护 `none → pre_write → writing → written → invoking →
   invoked` 边界。Invoke 之后任何读数/观察异常（焦点探测失败、根树或文档消失、后置
   扫描抛错）都返回 `acceptance_unknown` + `invokeAttempted: true` + `invokeCount ≥ 1`
   并附 `diagnostics.dispatchBoundary`；只有边界尚未过 `invoking` 的失败才是
   `not_sent`。Bridge 对 `not_sent` 落成可重试失败，对 `acceptance_unknown` 保留 job、
   锁与不重发承诺。
9. **返回时机**：`dispatch` 在唯一 Send 后立即返回 job（`jobId` + `accepted`），观察
  注册为 `activePrompts` 的后台 promise；只有显式 `wait` 按用户 `timeout_sec` 等待，
   超时只影响返回值，job 仍可 `read`/查询。
10. **生命周期**：`Bridge.dispose()` 先置 `closed`，再 `desktop.stop()`（abort 全部在途
    inspect、停止轮询），最后清 timer；`save()`/`maybeWake()` 在 closed 后直接拒绝。
   因此旧实例不会覆盖新实例的状态文件、不会释放新实例的锁、不会唤醒。晚到结果被丢弃。

能力公布：桌面通道 `models: []`、`efforts: []`、`attachments.native: false`，
`modelSelection/effortSelection: "unavailable_on_desktop"`；`conversation_id`、
`model`、`effort`、字节附件在派发前拒绝，只有 `path_refs` 可用。Web 侧
`capabilities` 把 `desktop` 公布为布尔、`target` 为脱敏后的固定目标，并在
`desktopCapabilities` 里给出同一组细节；两处读的是 `DesktopChannel.capabilities()`
的同一份返回，避免“enabled 了却显示 desktop:false”的错配。

证据等级：实现 + 离线替身测试（`scripts/desktop-test.mjs` 的脚本化驱动）已覆盖；其中
一条用例真的启动 `pwsh` 加载本包自带的 `lib/uia-driver.ps1`，用合成 UIA 场景文件走完
“两次预检 → 单次 Send → 超时不交付 → 窗口仍被锁”的跨进程链路。真实 Antigravity 窗口
只验证过只读 `inspect`，真实 Send、权限卡、生成中控件的语义仍未验证，驱动 README 的
“未确认控件语义”清单仍然有效。

## 权限

`permissionPolicy` 默认 `reject`，配置加载时只接受 `reject` 或 `allow_once`。
`reject` 从服务提供的选项中选 `reject_once`/`reject_always`，没有拒绝项时返回
`cancelled`。`allow_once` 仅在该 ACP session 有正在收集的 prompt 时，选择服务提供的
`kind=allow_once` 的 `optionId`；不会选择 `allow_always`，也不会自己构造批准选项。
每次决定记录 `requestId`、`toolCallId`、标题、kind、policy、decision 和 `optionId`，
进入 job 的 permissions/trace，并写入 ACP 日志。没有活跃 prompt 的请求不会自动批准。

`allow_once` 会自动批准 agent 本次请求的原生文件修改或命令，可能作用于项目外部；
工作区绑定决定任务起点，不是原生工具的文件系统沙箱。仅在明确授权这些操作时启用。
已部署验证包的 bundle patch 明确配置了 `allow_once`，因此活动 profile 没有显式配置行
也可出现批准；源码安全默认值仍为 `reject`，部署时需明确保留所需策略。

## 任务桥工作区与客户端文件探针

任务桥 send、Web 面板 dispatch、`antigravity_config` 共用 `lib/workspace.js`：优先读取
已安装 Host API `ctx.workingDirectory.get(agent.session)`，缺少该服务时才使用显式
`cwd` 配置；没有配置时拒绝以 DSH 进程启动目录冒充项目。对结果执行绝对路径、
realpath、目录与可访问性检查；失败返回 `workspace_unconfigured`、`workspace_invalid`
或 `workspace_unavailable`，不会发 `session/prompt`。不使用 `ensure()` 的自动回退。

`session/new.cwd` 使用该规范目录；job/status/list/面板显示 `workspaceRoot`。
ACP session→目录绑定持久化在 state.workspaces；续聊检查同一绑定，换根返回
`workspace_mismatch`，必须新建会话。旧状态中没有绑定的会话返回
`workspace_binding_unknown`，不推测旧目录。

agy 1.5.x 的本轮实测（精确版本 1.5.14）未调用客户端 fs：正常 `fs=false` 已能用原生
工具读写；独立 `fs=true` initialize 加真实安全 handler 后仍无
`fs/read_text_file` / `fs/write_text_file` 请求，原生 `read_file`/`write_file` 成功。
这只是该版本与两次读写任务的观察，不保证所有未来版本或任务行为。
完整协商快照、无请求事件数组、权限和磁盘核验在 `results/round1-live-probe.json`。

正常任务继续声明 `readTextFile=false` / `writeTextFile=false`，不提供生产文件回调。
`AcpClient` 保留显式 `fsProbeHandler` 能力开关和收到 fs 请求的只读 trace；仅传入真实
handler 时声明 true。独立脚本 `scripts/round1-live-probe.mjs` 使用
`scripts/fs-probe-handler.mjs`，校验活动 session、绑定目录、绝对路径、真实路径越界
（含 junction）、只读、UTF-8、64 KiB 上限、行范围；测试不开放该能力给普通任务。
未来版本若真的请求客户端 fs，需先完成生产集成与独立安全审查再启用。

修订后的 `scripts/round1-live-probe.mjs` 仅重复独立 fs=true 观察，保留首轮 Bridge job
证据。默认不传 `--gemini-dir`，由 CLI 使用自身用户目录（空的新目录没有登录态）；
运行它需授权 CLI 用户目录的 session/log 写入。可显式传
`--gemini-dir <绝对路径>` 或 `--gemini-dir=<绝对路径>`，该目录必须已存在且可访问/可写；
缺值、相对路径、不可用目录及共享验证/部署目录均在启动 ACP 前明确拒绝，不静默回退。
本轮默认目录实际不可访问，采用队长授权的 TEMP 登录数据副本完成验证，原件只读。
探针前后递归记录共享验证目录的文件名、大小和修改时间；完整快照、差异、协商、权限、
native 写入磁盘 marker 读回值保存在 `results/round2-live-probe.json`。
脚本不新建 Bridge job 或覆盖首轮 state；native marker 在读回核验后替换为完整证据 JSON。

## Web 面板与附件 receipt

`client/index.js` 是 DSH Web 客户端 bundle，注册在会话侧栏 slot
`sidebar.panellist`（0.6.2 起不再注册常驻 `conversation.composer.dock`：权限审批走 turn 内原生审批卡，无 turn 时退回最小文本提示）。Host 侧 `lib/web-remote.js` 用
`ctx.reflect.provide('antigravityBridge', service)` 暴露类型化方法
`capabilities`/`dispatch`/`status`/`reply`/`cancel`；这些方法都从 `agent` 取
owner，复用同一个 `Bridge`，因此面板和工具共享 owner、lock、job、附件校验、
取消和唤醒。

面板选择文件后调用 `ctx.fileUpload.upload(sessionId, File, name)`，把 receipt 放进
dispatch 请求。Host 端：

1. `fileUploads.resolve(agent, receiptId)` 校验 receipt 属于当前会话；
2. `attachments.fileHostPath(ref)` 取宿主路径（不是由客户端提供路径）；
3. 把路径作为 `attachments` 传给 `Bridge`，再按 ACP 能力读取并发送原始字节。

上传使用 `upload` 而不是 `uploadImage`，避免图片被重新编码。无效或跨会话 receipt
在 `beginSend` 之前返回 `attachment_receipt_invalid`，不会创建 job 或发送 prompt。
`path_refs` 仍是独立的“只读路径引用”选项，面板与文档都不会把它标成附件。Host
在正文末尾追加 `[path_reference]` 路径块；只包含准确路径，不读取文件内容。

同一 owner 的 `clientRequestId` 在 `dispatch` 首次 await 前登记；重复提交直接返回
同一 job/view（`reused=true`），不创建第二个 prompt。面板把该 ID 存为 `intentId`，
受理不明后重试仍用它，只有用户点“新意图”才清除。面板取消先看返回 view：未结束的
取消保持 `accepted`/`cancel_pending` 和 jobId 轮询；实际 `stopReason=cancelled`
才显示已取消；已 `replied` 则取缓存。状态业务失败保留错误码，历史权限记录不会
覆盖终态错误。

若 Host 未注册 `fileUploads`/`attachments`，面板读取
`capabilities.attachments.uploadReceipt=false`，只提供 Host 路径入口。活动 Web
profile 的启用/重载由队长部署；实现阶段只做构建与离线挂载/调用测试。

## 原生 Gemini provider

`lib/model-catalog.js` 通过单次 `session/new` 返回的 `configOptions` 发现模型列表，并在同一个 scratch 会话内轮询 `session/set_config_option` 探测每个模型的 effort（单模型独立超时默认 6000ms）。单模型超时或业务拒绝仅将该条目标记为 `degraded`（保留 `modelId`/`reason`/`timedOut`/`elapsedMs`/`message`），不中止整轮也不丢弃其余模型；死传输（`isClosed`/`closed`/子进程退出）立即中止并保留上次可用快照。`entries.length === 0` 绝不写盘；磁盘缓存仅作失败 fallback 读取，正常成功路径不先读盘。全成功 TTL 为 300s，存在 `degraded` 条目时走 30s 短退避；`resolveModel` 未命中且已过冷却窗时触发一次重探。Web 面板提供只读「刷新模型目录」按钮与 `refreshModels` Remote 端点（单飞 + 1s 频控，失败显式返回错误码；契约 8bis-d 建议 3000ms，实现取 1s 兼顾人工点击体验且单飞已保证不堆积会话）。连续重基线上限 `MAX_CONSECUTIVE_REBASELINES = 3`（契约建议 2，取 3 以避免合法纠偏轮被早断）。`antigravity_reset_session` 在会话活跃或 `inFlight` 时抛出 `AGY_ACP_RESET_BUSY`（与 `AGY_ACP_ACCEPTANCE_UNKNOWN` 约束等价，均禁止本轮重发同一 prompt，保留专用码便于调用方区分 reset 场景）。刷新保证 bridge 侧目录及面板模型列表即时新鲜，并会向宿主发出 `llm/models-updated` 事件；经核实 `@deepseek-ai/dsh-llm` 的 `listModels()` 后端无缓存，但宿主前端模型选择器 `@deepseek-ai/dsh-client-ui-model-selection` 按会话持有 `ModelDirectory` 内存快照，若主聊天模型选择器尚未更新，需在选择器中点重载或刷新页面。

- 显式 model 必须是 ACP 原值；`GenerateOptions.model` 是必填项，本实现选择 explicit-only，不提供虚拟 default alias。旧 `config.model` 不覆盖请求。effort 省略时取首次选定模型后 CLI currentValue；显式 low 后省略恢复保存基线。每轮 model → thought setter 的完整响应及最终组合回读必须一致；不可用档位错误含 provider/model/requested/available。
- 同一 DSH session 的 transport 与 ACP session 可复用；native-sessions.json（`stateFile` 同目录）保存 DSH id、canonical cwd、ACP id、model、system hash、稳定消息 id/hash、assistant digest、baseline、pending turnKey 与最终结果。持久 pending 先于 prompt。历史前缀必须精确多出上轮 assistant 与一个新 user，assistant digest 必须与已确认输出相同。重复/编辑/丢失历史、无 id、工作区改变、system 改变均零 prompt 拒绝。无 sessionId 仅允许隔离单轮。
- 重启后按 initialize `sessionCapabilities.resume` 的存在优先 resume，其次 `loadSession`；均无则明确失败，不新建替代。load 的历史回放不计入本轮。受理不明持久为 acceptance_unknown，不自动重发。disposal 关闭自有 transports。
- 恢复失败按真实原因分三类，不再一律伪造成「会话不存在」：`restore_unsupported`（方法未实现 / 能力未声明）、`restore_failed`（连接中断、服务拒绝等其余原因，消息保留原文）、`unknown_session`（服务明确回 -32602 unknown session；-32002 且消息含 `hidden` / `another application` / `not accessible` 同样归入 `unknown_session`）。`lib/acp.js` 的 `restoreError()` 负责分类，桥层的空 sessionId 回退同样记为 `restore_failed`。
- 死连接必须可判定地淘汰：`AcpStdioTransport` 暴露 `isClosed`（子进程已退出或已 close），适配器在复用前用 `isDeadTransport()` 判定，失效条目立即从 `liveSessions` 删除，下一轮在新连接上重新 initialize + resume；不会因为一条断掉的连接让同名 key 永久 `AGY_ACP_EXITED`。
- 每轮在 transport 上注册的 notification/request 监听器由 disposer 成对移除（`finally` 中 detach），反复 create/dispose 后监听器数量回到 0 基线。
- 清理阶段自身抛错不再阻断解锁：`finally` 中的落盘与关连接走 `safeSave()`/`safeClose()`，异常经 `onCleanupError({step, error})` 记录（未注入时 `process.emitWarning`），受理状态降级为可重试的 `acceptance_unknown`，不会把后续请求永久卡在 `AGY_ACP_SESSION_BUSY`。
- system 能力存在时 new/resume/load 发送 `systemPrompt:{mode:'append',content:[text]}`；未声明时只在首轮 user 前缀传递（明确语义降级，账本 systemTransport=user-prefix）。不发送未声明 override。developer 明确拒绝。
- 非承重工具目录被丢弃并把 `NO_TOOLS_NOTICE` 追加到 `systemText` 末尾；承重工具（`claim_task`/`update_task`/`send_message`/`create_task`/`reassign_task` 及 `agent_teams_`、`team_task_` 前缀）仍硬拒绝且零 prompt；工具历史与 `tool`/`developer` 角色仍拒绝；非文本内容仍拒绝。原生权限请求取消；fs=false。`NO_RETRY_POLICY.maxRetries=0` 保留。通知只收集绑定 session 在 prompt 与 response 之间的正文；旧 config update 不覆盖之后的完整 setter response。
- 模型聊天与任务面板独立，不共享 job/唤醒。真实 ctx.llm 两轮证据及全部回归见 [round2-impl.md](../../../results/round2-impl.md)。`scripts/round2-test.mjs --live` 现在经真实插件入口 `apply(ctx)` 装配（providers/resolveWorkspace/注册与卸载都由插件的 `ctx.effect` 完成），不再手工 `new AgyAcpAdapter`；`scripts/offline-test.mjs` 场景 30 另用注入的 `llm` 服务覆盖同一装配层，作为离线替代证据。
- 只读刷新与探针边界：`scripts/catalog-live-probe.mjs` 输出的 `sharedDiff` 是**排除式过滤**结果（`isAuthOrConfigPath` 排除了 `brain/**`、`*.log`、`*.db-wal`、`*.db-shm` 等运行时产物），存在**假阴性**（被排除路径若被改写不会出现在 `sharedDiff` 中），不能单独作为「未写共享 gemini 目录」的证据；且默认 `AGY_GEMINI_DIR` 指向共享 `agy-data` 目录（探针内部虽复制到临时目录再启动 `agy`，默认配置下仍需组合证据）。「刷新端点只读」的正确证据组合为：`promptCallsDuringRefresh=0`（或探针 `promptCount=0`）+ `native-sessions.json` 内容与 `mtime` 前后未变 + 在临时 `gemini-dir` 副本上跑探针；`sharedDiff`/`sharedDiffRaw` 仅作辅助信号。
- 纠偏轮实测（`scripts/correction-turn-live-probe.mjs`，`LIVE_CORRECTION_TEXT_MATCH`）：真实 `agy` ACP 已验证触发 `TOOL_BRIDGE_CORRECTION`，但 standalone 探针无法取得宿主会话落库文本（`adapter.lastResult.text` 与 `yield` 同源不能作为比对对象），故实测输出 `BLOCKED`。因 `BLOCKED` 与 `A` 同属不引入纠偏处置，当前保持「不计入已确认回复、不置全局 `dirty`、不强杀 `agy` 子进程」。
- 中断轮次语义（实测）：`stopReason=cancelled` 的轮次会把 stopReason 与已收到的正文写入账本并把 `inFlight` 置空，不会留下 pending 卡住后续轮次；若该轮没有产出任何正文，下一轮会在派发前以 `AGY_ACP_UNSUPPORTED_HISTORY` 失败关闭（不重放、不重发），恢复方式是新建 DSH 会话；若取消前 CLI 已流出正文，则同一绑定可继续使用。

### AGY_ACP_SYSTEM_CHANGED 自愈重基线

- **触发条件**：已有绑定的连续多轮中检测到 `systemText` sha256 变化（`previous.systemHash !== systemHash`，含老账本缺失 `systemHash` 的情况）、末尾存在可发送的连续 `user` 段（非工具回复轮），且连续重基线次数 `consecutiveRebaselines <= MAX_CONSECUTIVE_REBASELINES`（`3`）。
- **原子动作顺序**：与 `HISTORY_*` 五码共用同一重基线块——① 关闭并删除 `liveSessions` 连接 → ② 写入 `{ rebaseline: true, reasonCode: 'AGY_ACP_SYSTEM_CHANGED', ... }` 墓碑并将 `previous` 置 `null` → ③ 重读 `baselineEffort` → ④ 清空 `bridgeCalls` / `nativeActivity` → ⑤ 通过 `session/new` 重建 ACP 会话。
- **代价与硬边界**：**前文不进入新会话（新会话只收到末尾连续 `user` 段）**；连续重基线超过 3 次抛出 `AGY_ACP_REBASELINE_LIMIT_EXCEEDED`（零 prompt、保留原绑定）；若末尾非 `user`（工具回复轮，或末尾无新增 user），仍硬拒抛出 `AGY_ACP_SYSTEM_CHANGED`，不新建会话、不发 prompt、不删绑定；纯 `assistant` 收尾更早由 `planRequest` 以 `AGY_ACP_UNSUPPORTED_HISTORY` 拦截，不会走到本分支。

### 机器身份与状态隔离

- **机器身份文件**：`<stateDir>/machine.json`（`stateDir = dirname(config.stateFile)`；未配置 `stateFile` 时回落到 `process.env.DSH_HOME/.dsh-agy-bridge` 或 `homedir()/.dsh-agy-bridge`），内容为 `{ id: "<uuid-v4>", createdAt: "<ISO>" }`，采用临时文件 + `renameSync` 原子写；若 `machine.json` 损坏则只改名为 `machine.json.corrupt-<yyyyMMddHHmmss>`（绝不删除）后重建。
- **外来状态隔离命名与不可删除**：`state.json`、`native-sessions.json`、`desktop-target.json` 读取时若发现 `machineId` 与本机不一致，立即调用 `quarantineFile` 改名为 `<basename>.foreign-<foreignId前8位>-<yyyyMMddHHmmss><ext>`（绝不删除，遇到 `EBUSY`/`EPERM` 重试 3×200ms），记录 `state_foreign_machine_quarantined`（仅含文件名、前 8 位与新文件名，不打印文件内容），并以空状态/未配置启动。
- **legacy 升级**：无 `machineId` 的既有旧状态文件按原样正常加载，下一次写入时自动补写本机 `machineId`。
- **便携包白名单与隐私边界**：`scripts/build-portable.mjs` 仅打包 `lib/**`、`client/**`、`locale/**`、`preset/**`、`docs/**`、`CHANGELOG.md`、`README.md`、`LICENSE`（若存在）、`icon.svg`、`cordis.patch.yml`、`package.json`；任何运行期状态/身份/密钥/数据库/日志（`state.json`、`native-sessions.json`、`desktop-target.json`、`machine.json`、`*.foreign-*.json`、`*.corrupt-*`、`*.bak*`、`*.log`、`tmp-*`、`results/**`、`node_modules`、`.env`、`*.pem`、`*.key`、`*.sqlite`、`*.db`）均被拒绝打包，确保便携包**不含任何运行期状态或个人数据**。
- **桌面探测只读**：面板「识别本地 Antigravity」按钮调用 `desktopDetect` RPC（内部 `action: 'inspect'` 不带 `target`），仅返回候选标题、`pid`、`hwnd`、`documentUriCount` 与 `isForeground`，绝不写入 `desktop-target.json`、不固定窗口、不抢焦点。
- **已知限制（catalog 缓存）**：`native-sessions.json.catalog.json` 为非敏感共享模型缓存，含公开模型目录、无会话/绑定/路径，故不绑 `machineId`（换机失效换不来隐私收益）。

## 并发隔离（0.6.0）

- **两层问题分开解决**：layer A 是「同一 `agy` 进程内多会话」的状态串扰，lever 是 `--process-per-session`（`agyProcessPerSession`）；layer B 是「多个宿主进程共用一个 `agy` 数据目录」，lever 是每实例独立 `--gemini-dir`（`agyIsolation: 'per-instance'` / 显式 `agyDataDir`）。0.5.7 两者都没有，因此两人同时 `session/new` 必现 `Internal error`（假 ACP 夹具 `scripts/offline-test.mjs --fake-shared-acp` 复现：共享目录 2/2 冲突，`per-instance` 2/2 成功）。
- **目录与指纹**：`resolveIsolationPlan(config)` 计算 `<dirname(stateFile)>/agy-data/<label|v1>-<fingerprint12>/`，其中 `fingerprint12 = sha256(realpath(dirname(stateFile)).toLowerCase())[0:12]`；同一状态目录重启复用同一 key，不同宿主/不同 `stateFile` 自然分开。自动目录写入 `.bridge-agy-data.json`（`{managedBy, markerVersion, createdAt, key, fingerprint, mode}`），**显式 `agyDataDir` 不写标记、永不参与 GC**。
- **失败语义**：显式目录与自动 `per-instance` 目录创建失败**都**抛 `AGY_ISOLATION_DIR_UNAVAILABLE`（配置错误，fail-closed，不静默降级为 `inherit`）；确实不需要隔离时必须显式写 `agyIsolation: 'inherit'`。
- **argv 只追加不改写**：已有 `--gemini-dir` / `--process-per-session` 时不重复追加；其它 `agyArgs` 原样保留，默认（`inherit` + 关闭）argv 仍是 `['acp']`，与 0.5.7 逐字一致。
- **并发上限**：`agyMaxConcurrentPrompts`（0 = 不限，1..64）在 `Bridge.beginSend` 派发前统计非终态 ACP job；达到上限直接返回 `AGY_CONCURRENCY_LIMIT`，**不创建 job、不写状态、不排队、不重发**。它与每会话锁是两个机制：同一会话的第二条 prompt 仍然命中 `busy`（`AGY_ACP_SESSION_BUSY`），即使 `per-instance` 已开启（离线回归有专项断言）。
- **GC**：`agyDataGcRetain`（0 = 关闭）在 `Bridge.start()` 后 60s 首次运行、之后每 6h，timer 全部 `unref` 并在 `dispose()` 清理；仅扫描 `<stateDir>/agy-data/` 下**带受管标记**的目录，排除当前 key，只在目录 `mtime` 超过 7 天时删除（`rename` 到 `<dir>.deleting-<ts>` 再递归删除，`EBUSY/EPERM` 只记录 skip）；有在途 job 或 `processPerSession` 时整轮跳过（日志 `agy-data-gc-skip reason=…`）。
- **可观测**：`antigravity_config` 输出 `isolation` 对象；启动日志 `agy-isolation mode=… dir=… fingerprint=… processPerSession=… argv=…`；派发日志 `agy-isolation event=dispatch job=… mode=… key=…`；GC 日志 `agy-data-gc removed=… skipped=… retain=…`。
- **cancel 与待批权限**：0.5.7/t3 的权限应答是**同步**的（`acpPermissionPolicy` 在收到 `session/request_permission` 时立即答复 reject/allow_once），不存在「跨轮悬挂的待批队列」，因此 `cancelJob` 无需额外清理；t4 引入可挂起的权限卡片后，`cancelJob` 的 ACP 分支会**先撤销该 job 的 pending 权限请求**（`cancelPendingPermissions`，审计 `decidedBy='cancel'`），再发送 `session/cancel`，不会留下等待人类批准的悬挂状态。

### 诊断日志轮转（0.6.1）

- **落点不变**：仍是 `<stateFile>.log`，一次 `trace()` 一次 `appendFileSync`，内容只含 `nowIso()` 与调用方给的行（阶段、错误码、job id、isolation/GC 事件），不含回复正文或文件内容。
- **轮转**：`trace()` 在追加前调用 `rotateLogIfNeeded(file, logMaxBytes, logKeep)`：`logMaxBytes = 0` 直接不轮转；`logKeep = 0` 把当前文件截断为空；否则删掉最旧的 `.log.<keep>`，把 `.log.i` 依次改名为 `.log.i+1`，再把 `.log` 改成 `.log.1`。改名丢失（ENOENT）不算失败，其它异常照常上抛给 `trace()` 的 catch。
- **失败语义**：轮转抛错 → 写一次 stderr（`日志轮转失败（cause），继续写当前文件。`）后继续追加；`appendFileSync` 抛错 → 写一次 stderr（`写诊断日志失败（cause），本次已跳过。`）。每进程只提示一次（`this.logWarned`），避免日志风暴，且**绝不把异常抛给派发/唤醒调用方**。
- **验证**：`scripts/offline-test.mjs` 的 «log rotation (0.6.1)» 一节覆盖触发、保留数量、`0` 关闭、`logKeep=0` 截断、非法值拒绝、Bridge 自身轮转与写失败不抛。

### 权限审批（0.6.0 `ask`；0.6.2 原生审批优先）

- **主路径（0.6.2）**：阻塞型工具（`antigravity_send` / `antigravity_wait` / `antigravity_read`）在返回前检查 `bridge.view(job).pendingPermission`，有则在当前 turn 内调用 `ctx.approval.request({ agent, toolName: 'antigravity_permission', reason: 'Antigravity 请求执行：<摘要>', signal })`。`allowed-once` → `decidePermission({ decision:'approved', decidedBy:'native-approval' })`（选 `allow_once` 选项）；`rejected` → `reject_once`；`cancelled`/`unavailable`/服务缺失/抛错（含 `approval.request() outside an open turn`）→ **不写决策**，只在 markdown 追加 `待审：<摘要>（可用 antigravity_permission list 查看；在审批 UI 允许后继续）`。决策方法 `decidePermission` 只接受 `decidedBy` 为 `'native-approval'` 或 `'panel'`，并有 `permission_not_pending` 幂等短路。
- **为什么不做常驻 UI**：`approval.request()` 要求 agent turn 打开；turn 外只能兜底文本，因此常驻 composer dock 被放弃（0.6.2 改向）。
- **自动审批**：`job.permissionAuto = { all, kinds }`（会话级，存 job 记录）；`handlePermissionRequest` 命中 `all` 或同类 `kinds` 时**不经过审批 UI**，直接返回 `{ decision:'approved', decidedBy:'auto', optionId:<allow*> }` 并写 `lastPermission`+审计。`decidePermission({ scope:'kind'|'all' })` 在批准时把该 kind / 全会话加进 `permissionAuto`（`permission_scope_invalid` 校验非法 scope）。
- **RPC**：面板/Host 侧只读接口 `permissionList({ sessionId })` 与开关 `permissionAuto({ sessionId, enabled })`；模型工具仍只有 `antigravity_permission list`，跨 owner `not_owner`。

### 权限队列与审计（0.6.0 起）

- **状态机**：`session/request_permission` → `Bridge.handlePermissionRequest` 以 `sessionId` 定位 job（`jobForSession`）→ 生成 `permissionId` 并写 `job.pendingPermission`（`title` / `toolCallId` / `kind` / `options` / `requestedAt` / `expiresAt`）→ 返回 Promise 给 ACP 客户端；`decidePermission`（面板 RPC `permissionRespond`）或超时/取消/重启调用 `finishPermission` 收尾，写 `job.lastPermission` 与审计。无 job 时立即 `rejected`（`decidedBy='no_job'`）；同 job 已有 pending 时新请求立即 `rejected`（`decidedBy='busy_pending'`）。
- **授权边界（DSH user-actions.md:11）**：模型侧只有只读工具 `antigravity_permission`（`action='list'`，schema 不接受 approve/reject/allow_always）；决策入口只有面板 RPC `permissionRespond`（owner 校验，跨 owner `not_owner`）。`acpPermissionPolicy` 仍只允许 `reject|allow_once`，模型路由永不出卡片。
- **超时与审计**：`permissionTimeoutMs`（默认 `120000`，`0` = 不设定时器，上限 `600000`）到期按拒绝处理，`decidedBy='timeout'`；每次决策追加到 `<stateDir>/permission-audit.jsonl`（>5 MB 轮转为 `permission-audit.<ts>.jsonl`），内容含 `permissionId/jobId/sessionId/decision/decidedBy/optionId/at`。
- **重载/退出/取消**：`cancelStalePermissions()` 把加载时的 pending 置 `cancelled`（`decidedBy='restart'`），`dispose()` 置 `cancelled`（`decidedBy='shutdown'`），`cancelJob` 置 `cancelled`（`decidedBy='cancel'`）——一律留痕，不静默丢弃。
- **视图**：`antigravity_read`/`antigravity_list` 在存在时返回 `pendingPermission` 与 `lastPermission`（无则字段缺席）；`antigravity_wait` 超时遇 pending 时返回 `permissionPending` 与 `pendingCount`，提示「等人类在面板决定」。面板卡片显示标题/工具/选项/到期时间，并禁用重复点击。

## MCP 双向桥（0.6.0，默认关闭）

### 注入方向（bridge → agy）

- **单一来源**：`AcpClient.mcpServersParam()` 深拷贝 `this.mcpServers`，`session/new`、`session/resume`、`session/load` 三处调用它（此前都是字面量 `[]`）。任何一处改动都必须经过 `setMcpServers()`，避免三处再次漂移；`scripts/offline-test.mjs` 用源码断言锁住「恰好 3 处调用、0 处字面量」。
- **形状**：ACP v1 stdio `{ name, command, args?, env?: [{name,value}], cwd? }`。`env` 在配置里既可写数组（推荐）也可写对象，`normalizeMcpServers` 统一成数组并按 `process.env` 展开 `${VAR}` / `$VAR`。
- **校验（配置解析期，`lib/acp.js:normalizeMcpServers`）**：列表 ≤8；`name` 匹配 `^[a-zA-Z0-9._-]{1,64}$` 且唯一；`command` 与可选 `cwd` 必须是绝对路径；`args` ≤32 个字符串、每个 ≤4096 字符且不含 NUL；`env` ≤16 项、名字匹配 `^[A-Za-z_][A-Za-z0-9_]*$`、值 ≤4096，**只允许 `DSH_AGY_BRIDGE_*`**（`PATH`/`NODE_OPTIONS`/`NODE_PATH`/`LD_PRELOAD`/`DYLD_*`/`GEMINI*`/`GOOGLE*`/其它 `DSH_*` 一律拒绝）。违规抛 `Error('AGY_MCP_CONFIG_INVALID: …')`，消息只含字段路径与变量名——**env 值永不进入报错或日志**（`antigravity_config` 也只回 `envNames`）。
- **信任边界**：`mcpServers` 只有部署者能通过 `cordis.patch.yml` 写入；Web 面板与 agent 工具都无法修改（配置一个 server = 授权它执行任意代码，属 `user-actions.md:11` 的 user-only 动作）。
- **与模型路由分离**：`lib/model-adapter.js` 与 `lib/model-catalog.js` 仍传 `mcpServers: []`，`scripts/tool-call-bridge-test.mjs` 有断言；因此配置 MCP 不会改变原生 provider 行为，也不会让模型路由间接拿到 MCP 工具。
- **运行期失败**：server 起不来时 `session/new` 的错误原样来自 agy（错误码用 agy 的），消息里只附 server 的 `name` 列表；`AGY_MCP_CONFIG_INVALID` 只在配置解析阶段出现。

### 服务端方向（同仓只读 stdio server）

- 入口 `lib/mcp-server.mjs`（`node lib/mcp-server.mjs`，或 `package.json` 的 `mcp-server` 脚本）。传输为换行分隔 JSON（NDJSON），stdout 只写协议消息，日志一律走 stderr。
- **状态来源**：`DSH_AGY_BRIDGE_STATE` → `$DSH_HOME/antigravity-bridge/state.json` → `LOCALAPPDATA/dsh/antigravity-bridge/state.json`；`StateReader` 按 `mtime+size` 做 1 秒缓存，只读、不写。缺失/损坏时 `bridge_status` 返回 `{ok:false, code:'state_unavailable'}`，进程不崩。
- **工具与 fail-closed**：默认启用 `bridge_status`、`bridge_relay_brief`；`bridge_list_jobs`、`bridge_read_job` 必须在 `DSH_AGY_BRIDGE_MCP_TOOLS` 白名单里，且配置了 `DSH_AGY_BRIDGE_MCP_SCOPE`（= job 的 `ownerAgentId`）才返回数据，否则 `tool_disabled` / `scope_required`；跨 scope 一律 `not_owner`。`tools/list` 只列已启用工具。这四个工具**都不写状态、不建 job、不派发/取消**，也不提供任何 DSH 团队工具（`send_message`/`claim_task`/`update_task` 故意缺席——那需要 DSH 侧协议，属 roadmap）。
- **协议细节**：`initialize` 只在客户端版本 ∈ {`2024-11-05`,`2025-06-18`} 时回显该版本，否则回 `2025-06-18`；`notifications/*` 一律不应答（含 `notifications/initialized`）；未知方法 `-32601`、`tools/call` 参数非法 `-32602`、内部异常 `-32603`、非 JSON / `jsonrpc!=='2.0'` / 批量数组 / 单行 >1 MB → `-32600`；stdin EOF 正常退出 0，`SIGTERM`/`SIGINT` 立即退出。
- **不在 MVP 内**：HTTP/SSE transport、任何写操作、把 MCP server 当 DSH 工具注册、团队协议面（规划文档 `notes/PLAN-0.6-2026-12-01.md` 只存在于源码仓，发布包不含 `notes/`）。

## 桌面备用通道（Desktop Fallback v1）

1. **定位与边界**：`desktop` 通道默认关闭（未配置时由默认值 `defaultDesktopConfig().enabled=false` 保证 opt-in；部署需在 `cordis.patch.yml` 手动加 `desktop` 段）；ACP 仍是唯一默认通道，且失败的 ACP 任务绝不自动切换到 `desktop`。显式选择 `transport="desktop"` 时不支持切换模型或思考强度（仅使用窗口当前设置），不支持原生文件附件（仅接受 `path_refs` 绝对路径引用块），也不接受 `conversation_id`。
2. **窗口固定与校验链**：`antigravity_desktop_pin`（`action: 'pin' | 'clear' | 'status'`）及 Web RPC `desktopPin` / `desktopStatus` 复用 `DesktopChannel.discover` / `pin` / `statusSnapshot`，通过 `lib/uia-driver.ps1` 的只读 `probe_window` 执行六步身份校验：`pid` → 进程启动时间（±2s）→ 可执行文件白名单 → `hwnd` 顶层窗口校验 → 唯一 `http(s)` Document URI → 唯一侧栏/窗口 session link。候选 >1 且未指定 `hwnd` 时拒绝猜测，返回 `desktop_target_ambiguous` 与候选列表。
3. **运行期 pin 落盘**：`desktop-target.json` 保存在 `dirname(config.stateFile)`（未配置时回落 `~/.dsh-antigravity-bridge/desktop-target.json`），采用临时文件 + `renameSync` 原子写（失败返回 `state_write_failed`）；文件缺失或 JSON/schema 损坏时记录 `logger.warn` 并降级为未配置。优先级：**运行期 pin > 静态 `config.desktop.target`**；`clearPin()` 后回退到静态配置。
4. **错误码对照表（旧 → 新，全仓统一）**：

| 旧码 / 原语义 | 归一新码 | 阶段 | 可否自动重试 |
| --- | --- | --- | --- |
| `unsupported_capability`（`web-remote` `enabled=false`） | `desktop_disabled` | 派发/探测前 | 否（需先启用配置） |
| `uri_mismatch` / `target_mismatch` / `process_not_found` / `window_not_found` / `desktop_document_unverified` / `targetKey` 变化 | `desktop_target_changed`（附 `detail.driftField ∈ {pid, startedAt, hwnd, uri}`） | `probe_window` / `inspect` / `preflight` | 否（需重新固定窗口） |
| `session_link_ambiguous` / `desktop_session_ambiguous` / `session_link_not_found` / `desktop_session_unverified` | `desktop_target_unverified` | `probe_window` / `inspect` | 否（需检查窗口/重新固定） |
| `permission_prompt` / `awaiting_permission` | `desktop_permission_pending` | 观察期 | 否（需用户在窗口处理权限后查询） |
| 保留码：`desktop_target_ambiguous` / `desktop_driver_missing` / `state_write_failed` / `unsupported_capability` | 原样保留 | 配置 / 能力边界 | 否 |

5. **回执与能力边界**：`transport="desktop"` 时，回执 `effective` 固定为 `{ model: null, effort: null, profile: '', source: 'desktop_window_current', verified: false, summary: '实际：使用窗口当前设置（桌面通道不切换模型与思考强度）' }`。若在 `transport="desktop"` 下传入 `model` / `effort` / `conversation_id` / 原生 `attachments`，在 `inspect` 与 `dispatch` 之前即返回 `unsupported_capability`（驱动调用次数 = 0）。
6. **三级验收矩阵**：
   - **(a) Mock / 替身级（已完成）**：`AGUIA_FAKE_SCENARIO` + `fakeDriver` 验证 `probe_window`、`desktop-target.json` 原子写与损坏容错、工具/RPC 接线、错误码归一、`effective.source` 与能力边界、面板三态与错误可见。无法证明真实 Antigravity Electron 窗口的 UIA 树结构与焦点行为。
   - **(b)(c) 真机联调（单轮已验证，其余待测）**：已验证单轮：pin / 键盘写入 / 读回 / 点 Send / 归属交付（2026-11-25 真机，回复「好的」）；多轮、权限卡、多窗口、模型切换仍未验证。
7. **披露原文（Disclosure）**：
   - **中文**：已验证单轮：pin / 键盘写入 / 读回 / 点 Send / 归属交付（2026-11-25 真机，回复「好的」）；多轮、权限卡、多窗口、模型切换仍未验证。
   - **English**: Single-round live desktop flow has been verified: pin / keyboard input / readback / Send click / attribution delivery (2026-11-25 live run, reply "好的"); multi-turn, permission cards, multi-window selection, and model switching remain unverified.
   - **窗口锁与解除语义**：`acceptance_unknown` 状态的桌面 job 会继续占用窗口锁（`state.locks[desktopLockKey]`）以防并发重发。若观察已结束且需要重新向同一窗口发送，可调用 `antigravity_cancel` 解除桥侧锁（置 `status='cancelled'`、`code='desktop_released_by_user'`），但**只解除桥侧占用，不代表应用侧没收到该轮，请人工确认**。
   - **现场处置记录**：2026-11-25 真机联调曾出现 `acceptance_unknown` job 占用窗口锁导致无法重发，队长手工修改 `state.json` 解锁（备份 `state.json.bak-20261125-0020`）；随后由 `cancelJob` 的桌面释放路径补齐该缺口。
8. **面板行为与排障**：
   - 通道选择器呈三态：`enabled=false` 显示「桌面备用（未启用）」且禁用；`enabled=true && target=null` 显示「桌面备用（未配置窗口）」并提示 `desktop_target_not_configured`；已固定后可选「桌面（备用，仅显式选择）」。
   - 选中 `desktop` 后，模型与思考强度下拉框置灰并显示「使用窗口当前设置」，隐藏原生文件上传区并保留 `path_refs`。
   - 顶部 CLI 卡片提供「固定当前窗口」（出现 `desktop_target_changed`/`desktop_target_unverified` 漂移时切换为「重新固定窗口」）；多候选时提供 `hwnd` 候选列表选择；所有桌面错误通过 `data-testid="desktop-error"` + `data-error-code` 展示。

## 安装与配置

插件用 `cordis.patch.yml` 的两个 `insert` 行部署：`@pordlm/dsh-antigravity-bridge`（任务桥 +
Web 服务）和 `@pordlm/dsh-antigravity-bridge/preset`（零工具
`antigravity-acp-text` 预设）。可用 profile `cordis.patch.yml` 或 bundle 安装，
再由 `dsh --profile <name> --dump-config` 检查合成配置。运行时保存自身配置必须走
`ctx.get('configEditor').edit(entry, ...)`，不能直接改写活动 profile。活动 Web
profile 的启用是部署步骤，不由实现阶段执行。

宿主 `peerDependencies["@deepseek-ai/dsh-llm"]` 采用逐 minor/patch 预发布分支
`>=0.2.0-0 || >=0.2.1-0 || >=0.2.2-0 || >=0.3.0-0`，避免默认 `node-semver`（npm/pnpm 安装校验）因跨 minor 预发布元组不匹配而误报 `ERESOLVE`。
本插件仍只支持 DSH `0.2.x`（`0.3.0-rc.x` 通过仅属兼容带，不代表支持 `0.3` 正式版）；后续若出现新的宿主 minor 线（`0.x.0`）或新的 patch 预发布线（如 `0.2.3-rc.x`），需同步补充 `|| >=0.x.0-0` / `|| >=0.2.3-0` 分支。
`engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh-llm"]` 保持同范围，读取方包括 awesome-dsh-plugin `scripts/lib/release-manifest.mjs:19`（`engines.dsh ?? dsh.engines.dsh`）与 `scripts/probe-npm.mjs:111`，以及 dsh-market `src/discovery-compatibility.ts:191/208/304-305`（`engine` 声明）。
该字段只影响兼容性展示/校验；npm/pnpm 安装校验看 `peerDependencies`，不会因 `engines.dsh` 存在而让 `0.2.2-rc.5` 安装失败；DSH 安装器自身是否读取 `engines.dsh` 目前未证明。

## Harness 加载约束与部署预检

工具 schema 必须遵守当前 Harness 的 JSON-schema 子集（由
`@deepseek-ai/dsh-tools/lib/types/json-schema.js` 的 `assertSupportedJsonSchema` 校验）：

- 约束关键字只允许 `type`、`oneOf`、`properties`、`required`、`additionalProperties`、
  `items`、`enum`、`const`；注解只允许 `description`、`title`、`default`、`examples`。
- `type` 必须是单个字符串；不要写类型数组。可空字符串用
  `oneOf: [{ type: 'string' }, { type: 'null' }]`；可空对象也用对象分支与 null 分支。
- `minimum` / `maximum` 等其余关键字不在此子集中。需要范围限制时在执行期校验或夹取，
  并在描述中说明默认值与边界，不能只删 schema 约束而遗漏运行时限制。

Round1 部署暴露了两个 schema 来源位置与一组范围关键字问题：

| 位置 | 历史违规 | 热修写法 |
| --- | --- | --- |
| `lib/index.js` 的 `desktop.target` | `type: ['object', 'null']` | `oneOf` 包含完整 object schema 与 `{ type: 'null' }` |
| `lib/web-remote.js` 的 `profile` / `model` / `effort` | `type: ['string', 'null']` | `nullableStringSchema()` 返回 string/null 的 `oneOf` |
| `lib/index.js` 的四处 `timeout_sec` / `limit` schema | `minimum` / `maximum` | 删除不支持的关键字；保留执行期已有 `Math.min` / `Math.max` 夹取 |

错误示例是 `schema.properties.desktop.properties.target.type must be a single type string
(type arrays are not supported)`。工具 schema 不合 Harness 子集会导致整站插件加载失败：
本插件的所有 `antigravity_*` 工具与面板都无法加载。修一处后必须重新跑完整预检，不能
把第一处报错修好就当其余 schema 已通过。

另一个加载约束是服务注入：[lib/index.js](../lib/index.js) 必须声明
`export const inject = ['tools', 'agents', 'workingDirectory']`。
[lib/workspace.js](../lib/workspace.js) 读取 `ctx.workingDirectory.get(agent.session)`；
Cordis Context 会按 inject 检查服务访问，缺少声明会报
`cannot get property "workingDirectory" without inject`，即使工作区服务实际已安装也一样。
`ctx.workingDirectory ?? ctx.get?.('workingDirectory')` 的空值回退不能绕过前一次属性访问
的注入检查。新增服务依赖时，必须同步维护 inject；schema 预检的 stub 不验证这项约束。

在插件根目录执行：

```powershell
node --check lib/index.js
node scripts/schema-check.mjs
node scripts/offline-test.mjs
```

`scripts/schema-check.mjs` 是部署前必跑的 pre-flight：stub ctx 调 `apply()` → 收集
`tools.register(def)` → 用 Harness 自己的 `assertSupportedJsonSchema` 检查
`def.parameters` 与存在的 `def.output.schema`。它不启动真实 ACP；现有 selftest/offline
业务测试不覆盖真实 Host 注册时的 schema 拒绝路径。可用 `--validator <绝对路径>` 或
`DSH_JSON_SCHEMA_VALIDATOR` 指定 validator；否则在本机 DSH 安装中自动发现。

部署后用 `plugin_manager({ action: 'set_bundle', target: '@pordlm/dsh-antigravity-bridge',
enabled: false })`，再对同一 target 设置 `enabled: true`，即可在同一 DSH 进程中热重载，
无需重启；确认返回 `application: "applied"`。预检不会自行部署或重载。
两次现场失败、热修和真实验证见 [Round1 部署记录](../../../results/deploy-round1.md)。

## 安全边界

- 仅使用 Antigravity 自带的外部入口 `agy acp`，没有私有桌面 RPC、没有上游代理、
  没有凭据读取。
- 为 ACP agent 不提供 fs/terminal 客户端能力；agent 请求文件或终端时返回
  JSON-RPC method-not-found。
- 只有 `attachments` 列出的路径会被读取；`path_refs` 不读取。
- 状态文件只保存 job 元数据、请求参数和回复文本；不保存附件内容或凭据。
- 不自动修改 DSH 活动配置、Antigravity 安装或真实桌面会话。
- Headless（`antigravity_run`）：只把用户请求的文本作为 argv 参数或一行 stdin JSON 传给 `agy --print`，
  不读取任何文件、不携带 DSH 私有变量（`DSH_*` 与凭据类变量在子进程环境中被剔除），
  不接受 `--dangerously-skip-permissions`、`--worker` 或 acp 专属的目录/进程开关。

## Headless 一次性执行（`antigravity_run`，0.6.0）

- **入口与实现**：工具在 `lib/index.js` 注册，参数规约在 `lib/run.js`，命令拼装/流式解析/超时与
  清理在 `lib/headless.js`，配置校验在 `lib/config-normalizer.js`。不经过 `Bridge`，因此不建 job、
  不写 `state.json`/`native-sessions.json`、不占会话锁、不唤醒成员。
- **提示通道**：短提示用 `--print=<文本>`；含换行或超过 4000 字符时改为 `--print=` +
  `--input-format stream-json`，stdin 只写一行 `{"type":"user","message":{...}}` 后立即 `end()`（EOF）。
  两条通道互斥，`--output-format stream-json` 始终存在，`--print-timeout` 始终带单位（如 `300s`）。
- **结束判定**：唯一证据是 `result` 事件 `subtype === 'success'`；没有该事件、subtype 不是 success、
  非零退出、`is_error` 都判 failed（错误码分别按是否非零退出归类）。解析器按行增量解析 8 MB 上限，
  记录非 JSON 行计数，EOF 残留半行按截断处理。
- **超时**：`timeout_sec`（默认 `headlessTimeoutSec=300`，上限 1800）→ `--print-timeout <n>s`；
  工具自身在 `n+5s` 后强杀进程树（kill → 2s 后 `taskkill /T /F`），并返回 `AGY_HEADLESS_TIMEOUT`。
- **副作用与审计**：`--dry-run` 只渲染脱敏 argv 与截断的 stdin 预览；`allow_resume: true` + `conversation_id`
  才把数据目录里的会话文件复制到临时 HOME 并透传 `--conversation`，运行结束删除临时 HOME。
- **并发**：`headlessMaxConcurrent`（默认 2）只限制 headless 子进程数，与 ACP 的
  `agyMaxConcurrentPrompts` 独立；超出直接拒绝（`AGY_CONCURRENCY_LIMIT`，`details.scope='headless'`）。

## Antigravity CLI 登录入口（Web 面板按需授权）

- **入口位置**：
  - 面板 UI 与控制器：`client/panel.js`（及打包产物 `client/index.js`），多语言文案见 `locale/zh.json`、`locale/en.json`；提供「登录 Antigravity CLI」与「刷新登录状态」按钮。
  - 宿主 Remote 路由：`lib/web-remote.js` 新增 `authStatus`、`login` 两个方法，沿用现有会话级 `AntigravityBridgeService` 鉴权链路；**不**向智能体暴露代授权工具。
  - 宿主桥与 ACP 客户端：`lib/bridge.js`（`cliAuthStatus`、`cliLogin`）与 `lib/acp.js`（`AcpClient.authenticate`）。
- **真实入口查证证据（`agy.exe` 1.5.14 只读核实）**：
  - `agy.exe --help` 无 `login` / `auth` 子命令。
  - `agy.exe help acp` 明确提供 `--login`：`Log in with Google interactively, then exit (ACP terminal auth)`。
  - 2026-11-22 对已知已登录数据的 TEMP 不透明副本与全新空 TEMP 实测：两边 `initialize.authMethods` 都是同一组四种方式（`oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`），两边 `session/new` 都成功。它们均没有登录态判别力，不能据此标记已登录或未登录。
  - `agy.exe` 内置 ACP 协议方法 `authenticate`（参数 `{ methodId }`）及交互终端入口 `agy acp --login`。
- **执行流程**：
  1. 按需执行真实 `--version`。分别报告 `available`（路径与版本）、`missing`（禁用登录按钮并提供 https://antigravity.google/download 与 `agy --version`）或 `unusable`（版本执行或数据目录失败的具体原因）。
  2. 静默检测只做 ACP initialize/session/new，不发 prompt、不定时轮询。当前 1.5.14 无可靠登录态判据，返回 `unknown`；authMethods 为空、非空和 session/new 成功均不视为认证证明。`models` / `agents` 在两种隔离数据上均 exit 1，也无判别力。
  3. 用户点击登录，用 Windows PowerShell `Start-Process -WindowStyle Normal` 真开独立可见控制台；控制台使用参数数组调用官方 CLI。沿用桥 `agyArgs` 的全部数据目录参数，插入 `--login`；缺失/非绝对数据目录时提前报 `cli_data_directory_required`，不会偷偷使用默认账户目录。
  4. 登录输出只留在官方终端，不通过桥捕获、日志、state 或前端。用户完成授权后点刷新；若协议仍无判别力，继续诚实显示未知并解释真实路径。没有增加可能计费的自动验证请求。
- **隐私**：插件不读取凭据文件、不存储/上传凭据。官方 CLI 本身会管理其配置数据，这是官方登录的一部分；插件不会复制登录输出。验收 TEMP 复制为单独授权的不透明测试，非产品运行行为。
- **离线夹具与真实差异**：旧第29组使用可注入 backend 的独立 `authStatus` 模拟可判别后端，只覆盖 UI/路由/认证回查，不作为 agy 1.5.14 真机已登录证据。独立 login-entry 测试强制验证官方当前无此方法时两种 authMethods 均保持 unknown。
- **实测证据**：可见 PowerShell PID 38992、窗口句柄 11210388，子 conhost 73176、agy 81924；仅按自有 PID 树终止。共享 CLI 数据 919→919、元数据零变化，TEMP 已删除。完整对照表与测试见 `results/login-entry.md`（工作区仓库根）。
## 界面文案与技术证据

面板侧栏默认只展示面向用户的结论与下一步动作（如 `cli.unknownReason`、`cli.probeFailed`、`cli.bridgeMessage`、`nativeActivity.localDerivedNote`），不把协议字段、原始错误码或内部探测细节直接暴露在主界面，以减少阅读干扰并避免误导。登录态为何显示「未知（查不到）」的技术依据保留在本文档「Antigravity CLI 登录入口」一节与 `results/login-entry.md`：在 `agy` 1.5.x 的静默检测中，已登录与未登录两种状态的 `initialize.authMethods` 完全一致、`session/new` 均返回成功，且 `agy models` / `agy agents` 均非 0 退出，因此协议层无可靠判据，面板（`cli.unknownReasonProtocol`）绝不代为断言已登录。探测失败、CLI 附加提示与面板错误行均已移除前端 `{detail}` 与原始错误码拼接，完整的原始 detail、错误码及协议返回可在 Host/ACP 日志与对应工具返回值中排查（仅 `cli.dataDirError` 保留路径/权限相关的 `{detail}` 以便定位目录问题）。原生会话活动流中本地派生的 `updatedAt`、`source`、`truncated` 字段语义同样记录在本文档「原生工具事件语义」一节，界面仅作面向用户的人话说明。

## 已知限制

- 真实账户、真实 `agy` ACP 会话与 Antigravity 桌面 UUID 的互通**未验证**。ACP
  sessionId 与桌面 UUID 是两个命名空间；不要把桌面 UUID 传给
  `conversation_id`。
- `agy` 不在 PATH 时需要配置绝对路径；未在本工作区对真实账户做冒烟测试。
- `profile` 没有对应的 ACP 配置项，显式传入会 `unsupported_capability`。
- `title` 只是桥的本地标签，ACP 没有标题字段，不会写入 Antigravity。
- 会话恢复依赖服务实现 `session/resume` 或声明 `session/load`；两者都没有时会
  明确拒绝续聊，而不是偷偷新建会话。
- 附件只接受 png/jpeg/gif/webp 与一组常见文本扩展名；文本必须是严格 UTF-8、
  可解码且不含 NUL 的内容，否则在派发前拒绝。面板上传必须由当前 Host 的
  `fileUploads` 服务解析 receipt；服务缺失时明确退回 Host 路径附件。
- Web 面板和原生 provider 的 Host/Client、类型化 Remote、真实 AgentLoop 已用安装
  版本 DSH 离线验证；活动 Web profile 中的页面实际挂载需在队长部署后验收，本实现
  没有启用或重载活动 profile。
- 原生会话（`antigravity-agy-acp`）的活动链依赖面板本地轮询（默认 2500ms，页面隐藏时降频为 10000ms），非 ACP 推送。
- 桌面通道的“真实窗口 Send”未验证：驱动只在 Antigravity 2.34.0 上做过只读
  `inspect`（目标五元组与唯一会话链接），真实 Send 按钮、UIA 写入回读、权限卡与
  生成中控件语义仍是驱动 README 列出的未确认项。因此桌面通道默认关闭，需要显式
  配置与显式 `transport`，且模型/强度/字节附件在桌面通道不可用。

## 诊断与验证

```powershell
node --check lib/index.js
node --check lib/bridge.js
node scripts/schema-check.mjs   # 部署前必跑：工具 parameters/output.schema 子集校验
node scripts/selftest.mjs       # 只启动本地 mock ACP
node scripts/offline-test.mjs   # 离线回归（固定用例数以脚本输出为准）
node --test scripts/ui-model-integration.test.mjs   # 面板上传/Remote/真实 AgentLoop
node --test scripts/round2-test.mjs                 # ACP 适配器离线用例（含 --live 真实 CLI 分支）
node --test scripts/round3-test.mjs                 # 原生工具事件结构化 / 正文白名单 / 不发 tool-call
node --test scripts/desktop-test.mjs                # 桌面通道：脚本化驱动，不触碰真实窗口
```

## 原生工具事件语义（Round3.a）

agy 在 ACP 会话内**自己执行**原生工具（execute/edit/read 等），并将其结果以 `session/update`
的 `tool_call` / `tool_call_update` 通知回放。插件对这些事件的立场是「只观测、不代执行」：

- `lib/acp.js` 的 `normalizeToolEvent(sessionUpdate, update, kindOf)` 把它们投影成结构化事件
  `{toolCallId, kind, title, status, sessionUpdate}`；`normalizeToolKind()` 把 kind 归一化为
  `execute | edit | read | other`。规则分三种情况：update 带**非空** kind → 归一化（任何未知非空值，
  含将来新增的 kind，折进 `other`）；update **不带** kind → 先按 `content.kind` / `content.type`
  兜底，再按 `toolCallId` 继承该次调用此前出现过的类别；确实没有依据时保持 `unknown`，
  **不伪造成 `other`**（否则同一次 `execute` 调用会被后续只有 status 的 update 降级，
  让按事件流判断「发生过 execute 类操作」的消费方读到假信号）。任何情况下事件都不丢。
  `unknown` 不参与继承。
- 结构化事件与旧的 `[kind:title]` 标签**并存**：旧标签数组
  （`agent_message_chunk` 之外的 `tools` 字段）仍按 `kind:title` 拼接并去重，任务桥回复里的
  「本轮工具：…」继续由它渲染，历史行为不变。
- 正文白名单只放行 `agent_message_chunk` 且 `content.type === 'text'` 的文本。工具标题、
  `agent_thought_chunk`、图片/资源链接等非文本 content 一律不进正文，只计入
  `diagnostics = {toolEvents, thoughtChunks, nonTextMessageChunks, otherUpdates, toolCallbackErrors, lastToolCallbackError}`。
  注入的 `onToolEvent` 回调抛错时只累加 `toolCallbackErrors` 并记下最后一条错误消息，
  绝不让异常中断协议处理、也不静默丢弃。
- 这些事件**绝不**转成 DSH 的 `tool-call` / `tool-call-delta` chunk：工具已被 agy 执行过一次，
  再交给 DSH 会二次执行。模型侧只产生 `block-start{blockType:'text'}`、`text-delta`、
  `block-end{block:{type:'text'}}`、`finish` 四种 chunk；结构化事件仅通过可选的
  `onToolEvents({sessionId, events, diagnostics})` 诊断回调送出，不进入模型上下文。
- 本轮不改账本格式、不改 `planRequest` 的工具/工具历史拒绝策略，也不引入 MCP。
  回归见 `scripts/round3-test.mjs`（9 例，t23 后新增 kind 继承与回调错误计数）与
  [round3a-impl.md](../../../results/round3a-impl.md)。
- 活动流（`data-activity-region`）只保留最近 20 条，超出时丢弃最早的（在途条目也可能被挤出）。
- 活动流 `status` 原样显示 ACP 英文值（`pending` / `in_progress` / `completed` / `failed`），未做中英本地化，属已知限制。
- t2 只读探针只能证明 `tool_call` 与 `tool_call_update` 至少一类存在（落库日志无法区分各自计数，bridge 按 `toolCallId` 合并、`reply.tools` 按 `kind:title` 去重），不声称两类各自都存在。
- 原生会话活动账本中的 `updatedAt`、`source`、`truncated` 均为插件侧本地派生字段，而非 ACP 协议原生字段。

### 思考概况（agent_thought_chunk）

- **数据来源**：ACP `session/update` 的 `agent_thought_chunk` 通知，仅提取 `content.type === 'text'` 的短句 `text`（Gemini 侧不提供完整思维链，只推送简短思考概况）。
- **通道隔离**：`lib/acp.js` 通过独立的 `thoughts` 数组与 `onThought` 回调收集（不进入 `state.text`、不进入 `state.tools`）；`lib/bridge.js` 将其持久化到 `job.thoughts`（最多 20 条、每条 ≤ 200 字符，连续相同文本去重），仅由 `lib/web-remote.js` 的 `activity()` 只读透出到面板一行「思考概况：…」。**永不进入 assistant 正文、不进多轮账本历史、不进模型上下文、`lib/model-adapter.js:1005-1007` 只计数，且不参与 `systemHash`（`lib/model-adapter.js:910`）计算**。
- **配置开关**：插件配置项 `thoughtSummary`（布尔值，**默认 `true`**）。原因：短句概况信息量有限，但能直观说明 CLI 当前在做什么；设为 `false` 时既不注册 `onThought` 回调、也不收集/落盘 `job.thoughts`，面板亦不渲染该行。

### 显式完成触发：投递给 AgentTeams 成员

- **入口与签名**（DSH `@deepseek-ai/dsh-subagent/lib/index.js`）：
  - `ctx.subagents.resolveName(caller, name, signal)`（`:3072-3079`）：传入同一个实例级 `AbortSignal`；`lead` 解析为树根，路径名解析失败抛 `SubagentError('AGENT_NAME_NOT_FOUND')`。
  - `ctx.subagents.sendMessage(sender, targetId, content, { signal })`（`:3102-3104`、`:1692-1760`、`:2239`）：传入同一个实例级 `AbortSignal`；`dispose()` 时调用 `wakeAbort.abort()`，取消时记录 `wake-abandoned reason=signal_aborted`。要求 `sender` 与 `targetId` 属于同一活跃 subagent tree，且 `sender.id !== targetId`；`sender === targetId` 或目标在树外均抛 `UNAUTHORIZED`。
  - `ctx.subagents.namesOf(agent)`（`:3054-3056`）、`ctx.agents.get(id)`（活跃 Agent 注册表）；不使用 `ctx.agentTeams`（任务板服务，不负责成员消息投递）。
- **降级路径**：当 `ctx.subagents` 在运行时不可用，或 `resolveName` / `sendMessage` 抛出白名单错误码（`AGENT_NAME_NOT_FOUND` / `CONTINUATION_UNAVAILABLE` / `ACTIVATION_CLOSING` / `INPUT_CLOSED` / `DRAINING`）时，降级为直接对目标（或 owner）Agent 调用 `followup(createUserMessage(...))` 并记录 `wakeDeliveredVia = 'followup'`。`UNAUTHORIZED` 仅在 `sender.id === targetId` 时降级 `followup`，树外或未知 id 一律拒绝并记录 `wake-forbidden`（置 `delivery_unknown`）。**这是降级路径，边界：不经过 subagent tree 校验、失败只记 trace**。
- **忙碌排队语义**：目标成员正在执行其它任务时不拒绝——DSH inbox 语义为「运行中的成员在下一步收到，空闲成员开启新一轮」；排队上限与丢弃策略由 DSH 负责，本插件不做额外队列、不做拒绝、不做重试。
- **幂等**：同一 job 只能触发一次，复用 `job.wakeState` 单一状态机（`pending → delivering → delivered`）与 `clientRequestId` 账本；`wakeState !== 'pending'` 时拒绝投递并记录 `wake-rejected job=<id> state=<wakeState> reason=already_triggered`。
- **触发方边界**：所有投递逻辑仅在 DSH 内的 `lib/bridge.js` 执行；`lib/acp.js` 只做 ACP 协议解码，零 DSH 工具或 Agent 调用。

## 已知限制：会话允许的 DSH 工具无法交给 Gemini（Round3.b 已关闭）

**能力状态：未实现、未实测、不可用。** Gemini 在 DSH 内只能用自己的原生工具（execute/edit/read，走
agy 权限批准），不能调用当前 DSH 会话注册的工具。

关闭依据（两条实测证伪，证据见 [round3-probe.md](../../../results/round3-probe.md)、
[design-round3.md](../../../results/design-round3.md)）：

1. **协议层没有通道**：ACP 规范里 Agent→Client 只有 `session/update` 的 `tool_call` /
   `tool_call_update` 与 `session/request_permission`，不存在「客户端把工具交给 agent 执行」的方法；
   官方 ACP 服务器实现（`@deepseek-ai/dsh-acp`）同样没有。因此只能绕 MCP。
2. **MCP 两条路都不通**：`session/new.mcpServers` 会被 agy 解析并调度（其日志出现
   `Preloading 1 MCP servers of the session`），但我们的 stdio 服务器在观察窗口内**从未收到**
   `initialize` / `tools/list`（行分帧与 Content-Length 分帧都试过）；`agy mcp add` 不接受
   `--gemini-dir`，默认目录写入被 `Access is denied`，`GEMINI_DIR` 环境变量无效。

因此本插件对「工具调用」只做**观测**：见上一节的工具事件语义（`toolEvents` / `diagnostics`），
生产侧不接线 `onToolEvents`，事件不进模型上下文、也不代执行。需要把任务交给 Gemini 时，走
`antigravity_send` 的 `path_refs` / 附件（任务桥），不要期待它在 DSH 会话里调工具。

### 档二：按会话类型分流工具目录（已实现）

- **判据**：`lib/model-adapter.js` 导出 `LOAD_BEARING_TOOLS`（`claim_task`、`update_task`、`send_message`、`create_task`、`reassign_task`）、`LOAD_BEARING_TOOL_PREFIXES`（`agent_teams_`、`team_task_`）及判定函数 `isLoadBearingTool(name)`。
- **普通会话（只含非承重工具）**：`planRequest` 接受请求并丢弃 `tools` 目录，将逐字稳定的 `NO_TOOLS_NOTICE`（中英双语、零动态内容）追加到 `systemText` 末尾（因此首轮 `session/new` 的 `systemPrompt` 与 `user-prefix` 两条路径均带声明），并返回 `droppedTools` 与 `loadBearingTools: []`。
- **成员会话（含承重工具）**：仍硬拒绝并抛出 `AGY_ACP_UNSUPPORTED_TOOLS`，错误消息列出承重工具名并给出两条指引——切到零工具预设 `antigravity-acp-text`（Agent 预设「Antigravity ACP 纯文本多轮」），或改用 `antigravity_send` 任务桥。
- **既有拒绝逻辑不变**：`toolHistory`、消息角色 `'tool'` / `'developer'` 的拒绝条件与错误码均保持原样。
- **跨轮稳定性**：`NO_TOOLS_NOTICE` 零动态内容（不拼接工具个数或名称），`systemHash`（`lib/model-adapter.js:910`）在工具数量变化时仍跨轮一致，第二轮不会触发 `AGY_ACP_SYSTEM_CHANGED`。
- **能力边界不变**：Gemini 仍然不能执行 DSH 工具调用（Round3.b 结论不变），档二只是「接受纯文本会话」而不是「打通工具执行」。
- **回归入口**：`node scripts/tool-scope-test.mjs`（新增）+ `node scripts/round2-test.mjs`、`node scripts/offline-test.mjs`。
- **已知限制**：`isLoadBearingTool` 判定**大小写敏感**，且只读 `tool?.name`；非标准工具条目（缺 `name`，或 `name` 是大小写变体如 `TEAM_TASK_CREATE`）不会命中承重规则，会按非承重被丢弃。换用其它团队实现时须同步更新前缀列表。

`scripts/mock-agy-acp.mjs` 是本地 ACP v1 替身：支持 `--no-image`、
`--no-embedded`、`--no-resume`、持久会话、权限请求、挂起、写入合成文件等；
所有输出只落在临时目录。`ag_steps.py`/`probe_dump.py` 是旧的桌面 SQLite 排查
脚本，不属于 ACP 通道。