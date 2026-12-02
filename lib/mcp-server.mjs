#!/usr/bin/env node
/**
 * Read-only MCP server for @pordlm/dsh-antigravity-bridge (0.6.1).
 *
 * Transport: stdio, one JSON-RPC 2.0 message per line (NDJSON). stdout carries
 * protocol messages only; diagnostics go to stderr (enable with
 * DSH_AGY_BRIDGE_MCP_DEBUG=1).
 *
 * Capability boundary:
 * - Read-only view of `state.json` (never written, never a job is created).
 * - No DSH team semantics: no send_message / claim_task / update_task and no
 *   way to drive the bridge (no send/wait/cancel).
 * - Scope + allowlist are deployment-controlled environment variables; the
 *   model cannot widen them through any tool.
 *
 * Environment (only these are read):
 *   DSH_AGY_BRIDGE_STATE      absolute path to state.json (default: same
 *                             resolution as the bridge: DSH_HOME, else LOCALAPPDATA)
 *   DSH_AGY_BRIDGE_MCP_SCOPE  ownerAgentId filter; empty = aggregate only
 *   DSH_AGY_BRIDGE_MCP_TOOLS  comma separated allowlist; default
 *                             "bridge_status,bridge_relay_brief"
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const SERVER_NAME = '@pordlm/dsh-antigravity-bridge-mcp'
export const SERVER_VERSION = '0.6.6'
export const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-06-18']
export const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
export const DEFAULT_TOOLS = ['bridge_status', 'bridge_relay_brief']
export const JOB_TOOLS = ['bridge_list_jobs', 'bridge_read_job']
export const MAX_MESSAGE_BYTES = 1024 * 1024
export const MAX_LIST_LIMIT = 50
export const STATE_CACHE_MS = 1000

const debugEnabled = process.env.DSH_AGY_BRIDGE_MCP_DEBUG === '1'
function debug(line) {
  if (debugEnabled) process.stderr.write(`[mcp-server] ${line}\n`)
}

/** Mirror of the bridge's default state path resolution (single source of truth). */
export function defaultStatePath() {
  if (typeof process.env.DSH_AGY_BRIDGE_STATE === 'string' && process.env.DSH_AGY_BRIDGE_STATE.trim() !== '') {
    return process.env.DSH_AGY_BRIDGE_STATE.trim()
  }
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.trim() !== '') {
    return join(home, 'antigravity-bridge', 'state.json')
  }
  const local = process.env.LOCALAPPDATA
  if (typeof local === 'string' && local.trim() !== '') {
    return join(local, 'dsh', 'antigravity-bridge', 'state.json')
  }
  return join(process.cwd(), 'antigravity-bridge', 'state.json')
}

export function parseToolAllowlist(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return [...DEFAULT_TOOLS]
  const names = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  return names.length > 0 ? [...new Set(names)] : [...DEFAULT_TOOLS]
}

const RELAY_BRIEF = {
  implement:
    '角色：实现执行体（implement）。要点：只做契约内的改动；先读依赖结果与现有实现再动手；' +
    '改动必须附带可复现的验证命令；不 commit/tag/push，除非用户另行授权；' +
    '遇到需要用户决策的权限/授权动作，停下来说明，不要自行放宽。',
  review:
    '角色：独立审查体（review）。要点：只审不写；逐条对照 acceptance 与 verify 给出 pass/needs_revision；' +
    'findings 要带 file/line 与 requiredFix；不要替实现者修代码；verdict 非 pass 必须使任务失败。',
}

export function relayBrief(role) {
  const key = role === 'review' ? 'review' : 'implement'
  return { role: key, brief: RELAY_BRIEF[key] }
}

function sha16(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

export class StateReader {
  constructor(statePath, { cacheMs = STATE_CACHE_MS } = {}) {
    this.statePath = statePath
    this.cacheMs = cacheMs
    this.cachedKey = ''
    this.cachedAt = 0
    this.cachedValue = null
  }

  read() {
    if (!existsSync(this.statePath)) return { ok: false, code: 'state_unavailable', detail: 'state.json 不存在' }
    let stat
    try {
      stat = statSync(this.statePath)
    } catch (error) {
      return { ok: false, code: 'state_unavailable', detail: String(error?.code ?? error) }
    }
    const key = `${stat.mtimeMs}:${stat.size}`
    if (this.cachedValue && key === this.cachedKey && Date.now() - this.cachedAt < this.cacheMs) {
      return this.cachedValue
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(this.statePath, 'utf8'))
    } catch {
      return { ok: false, code: 'state_unavailable', detail: 'state.json 无法解析' }
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.jobs !== 'object' || parsed.jobs === null) {
      return { ok: false, code: 'state_unavailable', detail: 'state.json 结构不符合预期' }
    }
    const value = { ok: true, state: parsed }
    this.cachedKey = key
    this.cachedAt = Date.now()
    this.cachedValue = value
    return value
  }
}

function jobRows(state) {
  return Object.values(state.jobs ?? {}).filter((job) => job && typeof job === 'object')
}

function publicJob(job) {
  return {
    jobId: String(job.jobId ?? ''),
    status: String(job.status ?? ''),
    transport: String(job.transport ?? 'acp'),
    title: String(job.title ?? ''),
    createdAt: String(job.createdAt ?? ''),
    updatedAt: String(job.updatedAt ?? ''),
  }
}

export function createServer({ statePath = defaultStatePath(), scope = '', allowlist = null } = {}) {
  const reader = new StateReader(statePath)
  const allowed = new Set(allowlist ?? parseToolAllowlist(process.env.DSH_AGY_BRIDGE_MCP_TOOLS))
  const agentScope = typeof scope === 'string' ? scope.trim() : ''

  function toolDefs() {
    const defs = {
      bridge_status: {
        name: 'bridge_status',
        description: '只读聚合：桥的 job 计数、隔离模式、权限策略与机器指纹前缀。不含 job 明细。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      bridge_list_jobs: {
        name: 'bridge_list_jobs',
        description:
          '只读列出 job（按部署者配置的 mcpScope 过滤；未配置 scope 时回 scope_required）。不派发、不取消、不改状态。',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'number', description: `最多返回条数（1-${MAX_LIST_LIMIT}，默认 20）` },
            status: { type: 'string', description: '按 job 状态过滤（如 queued/running/replied/failed）' },
          },
          additionalProperties: false,
        },
      },
      bridge_read_job: {
        name: 'bridge_read_job',
        description: '只读读取单个 job；reply 默认不返回，includeReply 需要显式 true。跨 scope 一律拒绝。',
        inputSchema: {
          type: 'object',
          properties: {
            jobId: { type: 'string' },
            includeReply: { type: 'boolean', description: '默认 false；true 时返回 reply 文本' },
          },
          required: ['jobId'],
          additionalProperties: false,
        },
      },
      bridge_relay_brief: {
        name: 'bridge_relay_brief',
        description: '返回 relay 派单口径（纯静态文本，implement 或 review）。',
        inputSchema: {
          type: 'object',
          properties: { role: { type: 'string', enum: ['implement', 'review'] } },
          required: ['role'],
          additionalProperties: false,
        },
      },
    }
    return Object.values(defs).filter((tool) => allowed.has(tool.name))
  }

  function structuredError(code, message, extra = {}) {
    return { ok: false, code, message, ...extra }
  }

  function callTool(name, args) {
    switch (name) {
      case 'bridge_status': {
        const read = reader.read()
        if (!read.ok) return structuredError(read.code, 'state.json 不可用', { detail: read.detail })
        const state = read.state
        const jobs = jobRows(state)
        const byStatus = {}
        for (const job of jobs) {
          const status = String(job.status ?? 'unknown')
          byStatus[status] = (byStatus[status] ?? 0) + 1
        }
        const pending = jobs.filter((job) => ['queued', 'running', 'accepted', 'acceptance_unknown'].includes(String(job.status ?? ''))).length
        return {
          ok: true,
          version: Number(state.version ?? 0),
          jobs: { total: jobs.length, pending, byStatus },
          isolation: { mode: String(state.config?.agyIsolation?.mode ?? state.isolation?.mode ?? 'inherit') },
          permission: {
            policy: String(state.config?.permissionPolicy ?? 'reject'),
            pending: jobs.filter((job) => job.pendingPermission).length,
          },
          machineIdShort: String(state.machineId ?? '').slice(0, 8),
        }
      }
      case 'bridge_list_jobs': {
        if (agentScope === '') return structuredError('scope_required', '未配置 mcpScope；只读 job 明细分组不可用')
        const read = reader.read()
        if (!read.ok) return structuredError(read.code, 'state.json 不可用', { detail: read.detail })
        const requested = Number(args?.limit ?? 20)
        const limit = Number.isSafeInteger(requested) ? Math.min(Math.max(requested, 1), MAX_LIST_LIMIT) : 20
        const status = typeof args?.status === 'string' ? args.status : ''
        const rows = jobRows(read.state)
          .filter((job) => String(job.ownerAgentId ?? '') === agentScope)
          .filter((job) => (status === '' ? true : String(job.status ?? '') === status))
          .map(publicJob)
          .slice(0, limit)
        return { ok: true, jobs: rows }
      }
      case 'bridge_read_job': {
        if (agentScope === '') return structuredError('scope_required', '未配置 mcpScope；只读 job 详情不可用')
        const jobId = typeof args?.jobId === 'string' ? args.jobId : ''
        if (jobId === '') return structuredError('invalid_params', 'jobId 必须是非空字符串')
        const read = reader.read()
        if (!read.ok) return structuredError(read.code, 'state.json 不可用', { detail: read.detail })
        const job = read.state.jobs?.[jobId]
        if (!job || typeof job !== 'object') return structuredError('job_not_found', 'job 不存在')
        if (String(job.ownerAgentId ?? '') !== agentScope) return structuredError('not_owner', 'job 不属于配置的 scope')
        const view = {
          ...publicJob(job),
          phase: String(job.phase ?? ''),
          wakeState: String(job.wakeState ?? ''),
          acpSessionId: String(job.conversationId ?? ''),
        }
        if (args?.includeReply === true) view.reply = String(job.reply ?? '')
        return { ok: true, job: view }
      }
      case 'bridge_relay_brief':
        return { ok: true, ...relayBrief(args?.role) }
      default:
        return structuredError('tool_disabled', `工具 ${name} 未在部署白名单中启用`)
    }
  }

  function rpcResult(id, result) {
    return { jsonrpc: '2.0', id, result }
  }

  function rpcError(id, code, message, data) {
    return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }
  }

  function handle(message) {
    const id = message.id ?? null
    const method = message.method
    if (method === 'initialize') {
      const requested = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : ''
      const version = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION
      return rpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      })
    }
    if (method === 'ping') return rpcResult(id, {})
    if (method === 'tools/list') {
      return rpcResult(id, { tools: toolDefs().map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
    }
    if (method === 'tools/call') {
      const name = typeof message.params?.name === 'string' ? message.params.name : ''
      const known = ['bridge_status', 'bridge_list_jobs', 'bridge_read_job', 'bridge_relay_brief'].includes(name)
      if (!known) return rpcError(id, -32602, `未知工具 ${name || '(空)'}`)
      if (!allowed.has(name)) {
        const disabled = structuredError('tool_disabled', `工具 ${name} 未在部署白名单中启用`)
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(disabled) }],
          structuredContent: disabled,
          isError: true,
        })
      }
      const args = message.params?.arguments ?? {}
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return rpcError(id, -32602, 'arguments 必须是对象')
      }
      let outcome
      try {
        outcome = callTool(name, args)
      } catch (error) {
        debug(`tool ${name} failed: ${error?.message ?? error}`)
        return rpcError(id, -32603, `工具 ${name} 内部错误`, { code: 'internal_error' })
      }
      const ok = outcome.ok === true
      const result = {
        content: [{ type: 'text', text: JSON.stringify(outcome) }],
        structuredContent: outcome,
        ...(ok ? {} : { isError: true }),
      }
      debug(`tool ${name} ok=${ok}`)
      return rpcResult(id, result)
    }
    if (typeof method === 'string' && method.startsWith('notifications/')) return null
    return rpcError(id, -32601, `未实现的方法 ${method ?? '(空)'}`)
  }

  function handleLine(line) {
    const trimmed = line.trim()
    if (trimmed === '') return null
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_MESSAGE_BYTES) {
      return rpcError(null, -32600, '单条消息超过 1MB')
    }
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      return rpcError(null, -32600, 'JSON 解析失败')
    }
    if (Array.isArray(message)) return rpcError(null, -32600, '不支持批量请求')
    if (!message || typeof message !== 'object') return rpcError(null, -32600, '消息必须是 JSON 对象')
    if (message.jsonrpc !== '2.0') return rpcError(message.id ?? null, -32600, 'jsonrpc 必须是 "2.0"')
    return handle(message)
  }

  return { handleLine, toolDefs, callTool, statePath, scope: agentScope, allowlist: [...allowed] }
}

/** stream entry: read NDJSON from stdin, write NDJSON to stdout, exit 0 on EOF. */
export function serve({ input = process.stdin, output = process.stdout, server = createServer() } = {}) {
  let buffer = ''
  let closed = false
  const write = (payload) => {
    if (!payload) return
    output.write(`${JSON.stringify(payload)}\n`)
  }
  input.setEncoding('utf8')
  input.on('data', (chunk) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      try {
        write(server.handleLine(line))
      } catch (error) {
        write({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(error?.message ?? error) } })
      }
      index = buffer.indexOf('\n')
    }
  })
  input.on('end', () => {
    if (buffer.trim() !== '') {
      try {
        write(server.handleLine(buffer))
      } catch {
        // EOF on a partial line: nothing sensible can be answered.
      }
      buffer = ''
    }
    closed = true
    output.end?.()
  })
  const stop = () => {
    if (closed) return
    closed = true
    try {
      output.end?.()
    } catch {
      // stdout may already be gone when the parent is killed.
    }
  }
  process.once('SIGTERM', () => {
    stop()
    process.exit(0)
  })
  process.once('SIGINT', stop)
  return { stop }
}

function main() {
  const allowlist = parseToolAllowlist(process.env.DSH_AGY_BRIDGE_MCP_TOOLS)
  const scope = typeof process.env.DSH_AGY_BRIDGE_MCP_SCOPE === 'string' ? process.env.DSH_AGY_BRIDGE_MCP_SCOPE : ''
  const server = createServer({ statePath: defaultStatePath(), scope, allowlist })
  debug(`state=${server.statePath} scope=${server.scope || '-'} tools=${server.allowlist.join(',')}`)
  serve({ server })
}

const entry = process.argv[1] ? pathToFileURL(resolvePath(process.argv[1])).href : ''
const isMain = entry !== '' && import.meta.url === entry
if (isMain || process.env.DSH_AGY_BRIDGE_MCP_AUTOSTART === '1') main()

export default { createServer, serve, defaultStatePath, parseToolAllowlist, relayBrief }
