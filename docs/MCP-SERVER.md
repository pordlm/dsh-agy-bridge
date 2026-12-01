# MCP Server 使用说明（0.6.0）

`lib/mcp-server.mjs` 是随插件发布的**只读** stdio MCP server，用标准 JSON-RPC 2.0 暴露 bridge 的观测面，供 Claude Desktop、Cursor 或任意 MCP 客户端读取 job 状态；它只读一个 `state.json`，**从不写状态、不建 job、不派发/取消任务**。

## 1. 启动

```powershell
# 直接跑（默认读取 DSH_AGY_BRIDGE_STATE → $DSH_HOME/antigravity-bridge/state.json → LOCALAPPDATA/dsh/antigravity-bridge/state.json）
node D:/lnu-seat/antigravity-bridge/plugin/dsh-antigravity-bridge/lib/mcp-server.mjs
```

客户端配置（以 Claude Desktop 的 `mcpServers` 为例；command 必须是绝对路径，Windows 上建议用正斜杠或双反斜杠）：

```json
{
  "mcpServers": {
    "dsh-antigravity-bridge": {
      "command": "C:/Program Files/nodejs/node.exe",
      "args": ["D:/lnu-seat/antigravity-bridge/plugin/dsh-antigravity-bridge/lib/mcp-server.mjs"],
      "env": {
        "DSH_AGY_BRIDGE_STATE": "D:/dsh-home/antigravity-bridge/state.json",
        "DSH_AGY_BRIDGE_MCP_TOOLS": "bridge_status,bridge_relay_brief,bridge_list_jobs,bridge_read_job",
        "DSH_AGY_BRIDGE_MCP_SCOPE": "<ownerAgentId>"
      }
    }
  }
}
```

不配 `DSH_AGY_BRIDGE_STATE` 时按上面的顺序回退，与插件自身的 `stateFile` 默认值一致（`DSH_HOME` 优先生效）。

## 2. 协议

- 传输：stdin/stdout，**一行一条** JSON-RPC 2.0 消息；单条 > 1 MB → `-32600`，进程不崩。
- `initialize`：客户端 `protocolVersion` ∈ `{2024-11-05, 2025-06-18}` 才回显该版本，否则统一回 `2025-06-18`（不盲目回显）。
- `notifications/*`：一律不应答（含 `notifications/initialized`）。
- 错误码：未知方法 `-32601`；`tools/call` 参数非法 `-32602`；内部异常 `-32603`；非 JSON / `jsonrpc !== '2.0'` / 批量数组 → `-32600`。
- 退出：stdin EOF 正常退出 0；`SIGTERM` / `SIGINT` 立即退出。

## 3. 工具（4 个，全部只读）

| 工具 | 默认 | 返回 |
| --- | --- | --- |
| `bridge_status` | 启用 | 聚合：job 计数/状态分布、`machineIdShort`、`isolation`（mode/dir/processPerSession/并发上限）、权限待审计数 |
| `bridge_relay_brief` | 启用 | 静态中继口径（`role=implement` 或 `role=review`），不读状态 |
| `bridge_list_jobs` | 需白名单 | 当前 `mcpScope` 归属的 job 元数据（≤ 50 条，不含回复正文） |
| `bridge_read_job` | 需白名单 | 单个 job 的状态/权限记录，`include_reply: true` 时附已缓存回复 |

`bridge_status` 在 `state.json` 缺失/损坏时返回 `{ok: false, code: 'state_unavailable'}`，**不崩进程**。

## 4. 白名单是「全量替换」

`DSH_AGY_BRIDGE_MCP_TOOLS` 一旦设置，就**完全替换**启用集合，而不是在原集合上追加：

- `DSH_AGY_BRIDGE_MCP_TOOLS` 未设置或为空 → 只启用 `bridge_status`、`bridge_relay_brief`。
- 想同时用聚合和 job 明细，必须把四个都写全：`bridge_status,bridge_relay_brief,bridge_list_jobs,bridge_read_job`。
- 只写 `bridge_list_jobs,bridge_read_job` 会把 `bridge_status` **关掉**，客户端看到的是 `tool_disabled`，很容易误判成故障。
- `tools/list` 只列出当前启用的工具。

## 5. scope 语义

- `DSH_AGY_BRIDGE_MCP_SCOPE` 等于某个 job 的 `ownerAgentId`（即发起该 job 的 DSH agent id）。
- 未配置 scope 时调用 job 明细工具 → `scope_required`；job 不属于该 scope → `not_owner`。
- 未启用（不在白名单）→ `tool_disabled`。
- 三个工具都是**读**：不写 `state.json`、不建 job、不派发/取消，也不提供任何 DSH 团队工具（`send_message` / `claim_task` / `update_task` 故意不在——那需要 DSH 侧协议，属 roadmap）。

## 6. 已知限制

- **只读、只覆盖 stdio**：没有 HTTP/SSE transport，没有任何写操作，也不把 MCP server 当成 DSH 工具注册。
- **不跟随日志轮转**：`<stateFile>.log`（bridge 派发/隔离/GC 的 trace）0.6.0 不轮转，长期运行会持续增长，需要人工截断；`permission-audit.jsonl` 有 5 MB 轮转。
- **状态缓存 1 秒**：`StateReader` 按 `mtime + size` 缓存，刚结束的 job 最多延迟 1 秒可见。
- **不做历史回溯**：只读当前 `state.json`，不遍历用户目录、不读其他宿主的状态文件。

## 7. 安全边界

- server 进程只接受宿主传入的 `DSH_AGY_BRIDGE_*` 环境变量；不读取、不回显 `state.json` 之外的任何文件。
- 注入方向（`mcpServers` 配置）是**部署者**的 user-only 动作：面板与 agent 工具都改不了它，模型不能自配 MCP server。
- 发布包内的路径：`docs/MCP-SERVER.md` 与 `lib/mcp-server.mjs` 都在 `package.json` 的 `files` 白名单里。