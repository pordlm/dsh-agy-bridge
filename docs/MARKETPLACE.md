# 上架材料：Antigravity Bridge

> 更新：2026-12-01（0.6.1，已选定 @pordlm scope）。本文是「上架准备」的唯一口径：包名决策、展示信息、安装源、索引条目草案、还差什么。
> 改名的代码改动清单与 profile 同步步骤见 [RENAME-MIGRATION.md](RENAME-MIGRATION.md)。

## 1. 结论先行

- **展示名（市场里给人看的）**：`Antigravity Bridge`。0.6.0 起 README/文档按这个品牌写。
- **npm 包名**：`@pordlm/dsh-antigravity-bridge`（0.6.1 已按用户决策改用 @pordlm scope；`dsh-antigravity-bridge` 裸名在 npm 上被 qvsix 占用，发布前需确认 @pordlm 账号权限）。打包产物为 `dist/pordlm-dsh-antigravity-bridge-0.6.1.zip`。
- **不改代码也能上架**：能。市场条目可以用「展示名 + GitHub 源（tag 归档 tarball）+ 本地目录」安装，不依赖 npm 包名；`entryId`、`include id`、`preset id`、状态目录、`REMOTE_PACKAGE` 全部保持 0.6.0 原值，已部署实例零影响。
- **唯一阻塞点**：目标 npm 名 `dsh-antigravity-bridge` **已被第三方占用**（见 §4），按既定口径「已被占用停手上报，不擅自改用 @scope」——命名决策需要用户拍板，见 §5。

## 2. 展示信息（可直接粘进市场条目）

**一句话描述（中文，≤60 字）**
> 把本机 Antigravity（agy）接到 DeepSeek Harness：交互式权限卡片、Headless 一次性执行、MCP 桥，以及独立的原生 agy 模型通道。

**一句话描述（英文，≤140 字符）**
> Connect a local Antigravity (agy) agent to DeepSeek Harness: permission cards, headless one-shot runs, an MCP bridge, and a native agy model route.

**卖点（条目要点，按重要性排序）**

1. **三条入口**：ACP 任务工具（`antigravity_send/read/wait/cancel/list`）、Web 面板（挂载到会话 slot，带附件上传）、独立的原生 agy 模型 Provider（不经 Google 上游反代）。
2. **交互式权限卡片**（`permissionPolicy: 'ask'`，opt-in）：ACP `session/request_permission` 进待审队列，人类在面板点「允许一次/拒绝」，默认 120s 超时拒绝并留审计；模型侧只有**只读**的 `antigravity_permission`，批准只能由人做。
3. **Headless 一次性执行**：`antigravity_run` 直接 `agy --print --output-format stream-json`，不建 job、不写状态、不唤醒成员；成功判定只认 `result.subtype === 'success'`。
4. **MCP 双向桥（MVP，默认关闭）**：配置侧把 `mcpServers` 注入 ACP 会话（严格校验、env 白名单 `${VAR}` 展开），工具侧提供同仓只读 stdio MCP server（`node lib/mcp-server.mjs`）。
5. **并发隔离**：多宿主共用默认数据目录必现的 `session/new Internal error` 用 per-instance `agy-data` 目录解决（opt-in）；另有并发上限、GC、审计。
6. **安全边界**：只走官方 `agy acp` 子进程；不反代 Google 上游、不读登录凭据、桌面通道只对显式固定的窗口做受控 UIA 操作。

**关键词**：`dsh`、`deepseek-harness`、`dsh-plugin`、`antigravity`、`agy`、`acp`、`agent`、`mcp`、`headless`（已写入 `package.json#keywords`）。

**图标**：`icon.svg`（`package.json#exports` 里以 `./icon` 暴露）。

## 3. 安装源要求

市场条目/文档里给出的安装方式必须按下面的顺序，**npm 发布前不要写 `npm i dsh-antigravity-bridge`**（该名字不属于我们）。

```bash
# A. GitHub 源（推荐，发布 tag 后可用）
npm i "github:pordlm/dsh-antigravity-bridge#v0.6.1" --install-links

# B. 本地目录 / 便携包（离线环境）
node scripts/build-portable.mjs            # 产出 dist/pordlm-dsh-antigravity-bridge-0.6.1.zip
# 解压后把 package/ 目录作为插件源安装（或 junction 到 profile 的 node_modules）

# C. 已部署实例的日常更新（本机）
#    junction: D:\dsh-home\profiles\web\node_modules\dsh-agy-bridge
#    → D:\lnu-seat\antigravity-bridge\desktop-staging\verification\releases\web-local-0.3.0\package
```

要求（写进条目）：

- DSH ≥ 0.2.0-0（`engines.dsh`），Node ≥ 22。
- 本机已安装并登录 **Antigravity CLI**（`agy` 在 PATH，或配置 `agyExecutable`）。
- 必须重启 DSH 或执行热重载后，`antigravity_*` 11 个工具与面板才出现（`cordis.patch.yml` 两个 `insert` 都生效）。
- 首次使用建议先跑 `antigravity_config`（只读）确认 `capabilities`、`isolation`、`mcp` 三段输出，再 `antigravity_send`。

## 4. npm 名称可用性（2026-12-01 实测）

| 候选名 | 状态 | 证据 |
| --- | --- | --- |
| `dsh-antigravity-bridge` | **已占用** | registry `HTTP 200`；owner `qvsix`，版本 0.2.0（2026-09-22 首发），仓库 `github.com/qvsix/dsh-antigravity-bridge`，做的是「导入本地 Antigravity SQLite 会话」，与本插件不是同一功能 |
| `dsh-agy-bridge` | 可用 | `HTTP 404`；也是当前 `package.json#name` |
| `@pordlm/dsh-antigravity-bridge` | 包名可用（scope 归属待确认） | `HTTP 404`；`@pordlm` scope 需先用 `npm whoami` 确认账号能发布 |
| `dsh-antigravity-acp` | 已占用 | `HTTP 200` |
| `dsh-antigravity-bridge-plus` | 可用 | `HTTP 404`（不推荐：加法后缀在市场上像 fork） |
| `antigravity-bridge-dsh` | 可用 | `HTTP 404`（不推荐：与 DSH 的命名习惯相反） |

复核命令（任何人可重跑）：

```bash
npm view dsh-antigravity-bridge version --json     # 或 curl -I https://registry.npmjs.org/<name>
```

## 5. 命名决策（待用户拍板，三选一）

| 选项 | 做法 | 代价 |
| --- | --- | --- |
| **A. 保持 `dsh-agy-bridge`** | 不改 `package.json#name`；市场用展示名「Antigravity Bridge」；先发 GitHub tag + 便携包 | 包名与展示名不一致；用户搜 `antigravity` 命中率靠 keywords 补 |
| **B. 改用 `@pordlm/dsh-antigravity-bridge`** | 名字里带 antigravity 且不与他人冲突；需确认 npm 账号/scope | 安装命令更长；profile 的 junction/index 名要跟着变（见 RENAME-MIGRATION） |
| **C. 换一个免费的非 scope 名** | 例如 `dsh-antigravity-acp`（已占）之外的候选 | 需要重新起名、重新验证，收益最低 |

**决策（2026-12-01，用户拍板）**：采用 **B —— `@pordlm/dsh-antigravity-bridge`**（0.6.1 起生效）。原因：裸名 `dsh-antigravity-bridge` 在 npm 上已被 qvsix 占用，scope 名可直接发布且与 GitHub 仓库同名；代价是安装要写完整 scope（市场条目里的展示名仍是「Antigravity Bridge」）。发布前置条件：当前 npm 账号必须有 `@pordlm` scope 的写入权限。

## 6. 索引条目草案

```json
{
  "displayName": "Antigravity Bridge",
  "packageName": "@pordlm/dsh-antigravity-bridge",
  "version": "0.6.1",
  "oneLiner": "把本机 Antigravity（agy）接到 DeepSeek Harness：权限卡片、Headless、MCP 桥与原生 agy 模型通道。",
  "oneLinerEn": "Connect a local Antigravity (agy) agent to DeepSeek Harness: permission cards, headless runs, an MCP bridge, and a native agy model route.",
  "source": { "type": "github", "repo": "pordlm/dsh-antigravity-bridge", "ref": "v0.6.0" },
  "entry": "dsh-agy-bridge",
  "preset": "antigravity-bridge-preset",
  "icon": "icon.svg",
  "tags": ["antigravity", "agy", "acp", "mcp", "headless", "permission-cards", "windows-desktop"],
  "requires": { "dsh": ">=0.2.0-0", "node": ">=22", "external": ["Antigravity CLI (agy) installed & signed in"] },
  "tools": ["antigravity_send", "antigravity_cancel", "antigravity_config", "antigravity_wait", "antigravity_read", "antigravity_list", "antigravity_permission", "antigravity_run", "antigravity_relay_brief", "antigravity_reset_session", "antigravity_desktop_pin"],
  "docs": { "readme": "README.md", "changelog": "CHANGELOG.md", "mcp": "docs/MCP-SERVER.md" }
}
```

## 7. 上架还差什么（按顺序）

1. **（用户）命名决策**：A/B/C 选一个（§5）。选 A 则跳过 2–4。
2. **（若选 B）改包名**：按 RENAME-MIGRATION.md 的替换表一次性改，并同步 profile（junction/index 名、`include id`、`preset id`、状态目录迁移）。
3. **（若选 B）发布 npm**：`npm login` → `npm publish --access public`（scope 需先在 npm 建好）。
4. **（若选 B）验证 npm 安装**：干净 DSH profile 里 `npm i @pordlm/dsh-antigravity-bridge` → 重启 → 11 工具 + 面板可用。
5. **GitHub 源（A/B 都需要）**：打 tag `v0.6.1`、上传 `dist/pordlm-dsh-antigravity-bridge-0.6.1.zip` 与 SHA256、确认 `files` 白名单打包内容（不含 `notes/`、`scripts/`、`tmp-*`）。
6. **市场索引条目**：提交 §6 草案，附 README/CHANGELOG 链接与截图（面板权限卡片、Headless 输出）。
7. **发布说明**：0.6.1 改名与日志轮转 + 0.6.0 四大特性 + 升级提示（默认行为不变；`permissionPolicy:'ask'`/`agyIsolation`/`mcpServers` 均为 opt-in；0.6.0 → 0.6.1 无状态迁移）。

## 8. 不该写进市场条目的东西

- 不要写「支持 Google 上游代理/账号池」——本插件不反代上游、不提供凭据。
- 不要承诺自动批准权限——授权边界设计如此（模型侧无 approve，面板只有人类可点）。
- 不要在 npm 上以 `dsh-antigravity-bridge` 名义发布——该名属于 qvsix。