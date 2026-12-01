# 改名为 `@pordlm/dsh-antigravity-bridge`：一次性迁移清单

> 状态：**0.6.1 已在仓库内执行改名**——只改「模块标识链」（包名 / junction 名 / profile 里的依赖与 bundle 条目 / `REMOTE_PACKAGE` 等引用了包名的字符串）；`entryId`、`include id`、`preset id`、状态目录、`agy-data` 受管标记、`machine.json` 位置、`DSH_AGY_BRIDGE_*` 前缀**全部不变**。仓库改动不影响已部署实例；部署侧切换（junction 与 profile）在部署任务里按 §3 一次做完。
> 命名决策见 [MARKETPLACE.md](MARKETPLACE.md) §5。

## 0. 一条铁律

改名只有一条链需要动，**而且必须原子地一起动**：

```
package.json#name  ==  node_modules/<junction 名>  ==  profile package.json 的 dependencies 键
                   ==  dsh.profile.bundles 里的条目  ==  cordis.patch.yml 的 insert.name
```

任何一处漏改，结局只有两种：

- `dsh.profile.bundles` 里的名字被当作包名去 `node_modules/<name>` 解析 → `cannot resolve profile bundle`；
- 插件 bundle patch 的 `insert.name` 从 profile 目录解析不到包 → `ERR_MODULE_NOT_FOUND`。

只想改一半（例如先换 junction 不换 bundles）**一定加载不到模块**。磁盘状态（状态目录、机器身份、`agy-data`、`DSH_AGY_BRIDGE_*` 前缀、preset id）与这条链无关，改它们只会让已部署实例读不到历史 job，见 §2。

## 1. 已执行的改动（包名链，0.6.1 仓库内）

| 文件 | 现在 |
| --- | --- |
| `package.json:2` | `"name": "@pordlm/dsh-antigravity-bridge"` |
| `package.json:8-15` | `github.com/pordlm/dsh-antigravity-bridge`（repository / homepage / bugs） |
| `cordis.patch.yml:3` / `:26` | `name: '@pordlm/dsh-antigravity-bridge'` / `'@pordlm/dsh-antigravity-bridge/preset'`（`id:` 未动） |
| `lib/index.js:22` | `export const name = '@pordlm/dsh-antigravity-bridge'` |
| `lib/index.js:28` | `plugins: [{ name: '@pordlm/dsh-antigravity-bridge/preset/tool-scope' }]` |
| `lib/web-remote.js:60` | `REMOTE_PACKAGE = '@pordlm/dsh-antigravity-bridge'`（面板与 remote 注册 id 同源） |
| `lib/acp.js:549` | `clientInfo.name = '@pordlm/dsh-antigravity-bridge'`（只影响 agy 侧日志） |
| `lib/model-adapter.js:1816` | `clientInfo.name = '@pordlm/dsh-antigravity-bridge-model'` |
| `lib/mcp-server.mjs` | `SERVER_NAME = '@pordlm/dsh-antigravity-bridge-mcp'`、`SERVER_VERSION = '0.6.1'` |
| `client/index.js` | 生成物：`id`/`name` 由 `package.json#name` 派生，已用 `node scripts/build-client.mjs` 重新生成（不要手改） |
| `scripts/build-portable.mjs:122/124` | 产物名 `pordlm-dsh-antigravity-bridge-<version>.zip`、内层目录同名（scope 安全化的 slug） |
| `scripts/ui-model-integration.test.mjs` | `loaded.id` / `mounts[0].package` / preset 名断言与新包名一致 |

改完必须跑：`node scripts/build-client.mjs --check`、`node scripts/schema-check.mjs`、`node scripts/output-check.mjs`、`node scripts/machine-identity-test.mjs`、`node scripts/tool-call-bridge-test.mjs`、`node scripts/offline-test.mjs`、`node scripts/ui-gate.mjs`、`node scripts/build-portable.mjs --verify-only`。

## 2. 明确不改（已部署实例的磁盘与公开身份）

| 标识 | 现值 | 为什么不改 |
| --- | --- | --- |
| `cordis.patch.yml` 的 `insert.id` | `antigravity-bridge`、`antigravity-bridge-preset` | profile 内 include 键；改了要连带改 profile 的 include 列表与 `plugin_manager` 关闭/开启目标 |
| 状态目录 | `D:\dsh-home\antigravity-bridge\` | 已部署实例的 job、锁、审计都在这里 |
| 机器身份 | `D:\dsh-home\.dsh-agy-bridge\machine.json` | `machineId` 参与 owner 校验与异机隔离 |
| `agy-data` 受管标记 / 目录 | `AGY_DATA_MARKER_KIND = 'dsh-agy-bridge'`、`agy-data/v1-<fingerprint12>` | 改了旧目录不再受管，GC 认不出，`--gemini-dir` 也会换目录 |
| 环境变量前缀 | `DSH_AGY_BRIDGE_STATE`、`DSH_AGY_BRIDGE_MCP_*` | 改了打断既有用户配置与 MCP 客户端 |
| preset id / preset 名 / tool-scope 名 | `antigravity-acp-text`、`antigravity-bridge-text-preset`、`antigravity-bridge-zero-tools` | 公开标识，改名会让已有会话切不回来 |
| 面板 slot 键 / i18n 命名空间 | `PANEL_ID = 'antigravity-bridge'`、`PANEL_NAMESPACE = 'antigravity-bridge'` | 改了要清缓存重启，收益低于风险 |
| 桌面固定目标 | `D:\dsh-home\.dsh-antigravity-bridge\desktop-target.json` | 已是新名，无需改 |

**一句话**：只有「`package.json#name` / junction 名 / profile 的 dependencies 与 bundles 条目 / 引用包名的字符串」变；状态目录、机器身份、`agy-data`、标记、`DSH_AGY_BRIDGE_*` 前缀与 preset id 全部不动——已部署实例升级后仍读同一份状态。

## 3. profile 同步清单（部署时做，§0 的四件套 + junction）

本机 profile：`D:\dsh-home\profiles\web`。

| 位置 | 现在 | 改后 |
| --- | --- | --- |
| `node_modules` junction 名 | `…\node_modules\dsh-agy-bridge` | `…\node_modules\@pordlm\dsh-antigravity-bridge`（**删旧建新**，指向同一 `package/` 目录；scope 名需要 `@pordlm` 目录） |
| profile `package.json` 的 `dependencies` 键 | `"dsh-agy-bridge": "link:…/releases/web-local-0.3.0/package"` | `"@pordlm/dsh-antigravity-bridge": "link:…/releases/web-local-0.3.0/package"`（**指向同一个 `package/`**） |
| profile `package.json` 的 `dsh.profile.bundles` 条目 | `"dsh-agy-bridge"` | `"@pordlm/dsh-antigravity-bridge"` |
| profile 侧 `cordis.patch.yml`（仅当 profile 覆盖了 id） | `antigravity-bridge` / `antigravity-bridge-preset` | 与插件自带的 `cordis.patch.yml` `id:` 保持一致（0.6.1 两边都没改，通常无需动） |
| 已部署的 bundle | `desktop-staging/verification/releases/web-local-*/package` | 重新打包后换 junction 目标（包内 `name` 已是新名） |
| 状态目录 / 机器身份 / `agy-data` / `DSH_AGY_BRIDGE_*` / preset id | 见 §2 | **不变** |

> `dsh.profile.bundles` 里的字符串会被直接当作包名去 `node_modules/<name>` 解析；插件 bundle patch 的 `insert.name` 也要能从 profile 目录解析到包。因此上表前三行必须和包内 `name` 一起改，缺一即加载失败。

## 4. 验证（部署后）

1. **换 junction**：建 `node_modules\@pordlm\dsh-antigravity-bridge` 指向同一 `package/`，删掉旧 `node_modules\dsh-agy-bridge`（或先改名保留备份）。
2. **改 profile `package.json`**：`dependencies` 键与 `dsh.profile.bundles` 条目同时改成新名（§3 前两行）。
3. **预检解析**：在 profile 目录执行
   ```powershell
   cd D:\dsh-home\profiles\web
   node -e "console.log(require.resolve('@pordlm/dsh-antigravity-bridge/package.json'))"
   ```
   能打印 `…\package\package.json` 才算通过；或启动 DSH 后看日志里 `antigravity-bridge: mcp-inject …` / 工具注册日志，不应出现 `cannot resolve profile bundle` / `ERR_MODULE_NOT_FOUND`。
4. **重启 DSH**（或 `antigravity_reset_session` 后重开面板），确认插件仍从 `cordis.patch.yml` 注册、工具仍是 11 个。
5. **验状态未变**：`antigravity_config` 的 `state` 仍指向 `D:\dsh-home\antigravity-bridge\state.json`、`isolation.dir` 未变；`antigravity_list` 能看到改名前的历史 job；面板能开、权限卡片能出。

## 5. 回滚

只回滚**包名链**，状态目录不涉及：

- `package.json#name` 改回 `dsh-agy-bridge`，重新 `node scripts/build-client.mjs`；
- `node_modules` junction 改回 `dsh-agy-bridge`；
- profile `package.json` 的 `dependencies` 键与 `dsh.profile.bundles` 条目改回 `dsh-agy-bridge`；
- `cordis.patch.yml` 两行 `name:` 改回旧名（`id:` 本来就没动）；
- 代码级整体回滚用 `git checkout -- .`（本任务没有提交，改名应在专门分支上做）。

状态（`D:\dsh-home\antigravity-bridge\`、`.dsh-agy-bridge\`、`agy-data\`）**无需回滚**——本次改名从未碰它们。

## 6. 已知不做的事（0.6.0 / 0.6.1 决议，不是遗漏）

- 不改 `preset id`、`PRESET_ID`、`PANEL_NAMESPACE`：已部署实例与会话的公开标识，改动收益低于风险。
- 不改 `entryId` / `include id` / 状态目录 / `AGY_DATA_MARKER_KIND`：同上，且 §0 的原子链只约束包名。
- 不改 `include id` 的兼容策略：0.6.1 直接保持旧 id（不新增新 id 的 insert），避免双注册；若将来要改 id，需单独评估 profile 覆盖与 `plugin_manager` 目标，**不在本文范围内**。
- 不搬状态目录（0.6.1 决议）：那属于另一件需要单独授权的高风险变更；本次只改模块标识，§4 已说明无数据迁移步骤。