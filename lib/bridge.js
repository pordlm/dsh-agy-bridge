/**
 * The bridge state machine for the official `agy acp` route and the explicit
 * desktop fallback.
 *
 * One `job` is one prompt from one DSH session into one ACP session or one
 * pinned Antigravity desktop window. The job is persisted before the request
 * is written, so a crash or an ambiguous transport outcome can never become a
 * second write. Replies are cached on the job and are readable even after a
 * wait timeout.
 *
 * ACP is the default and the only backend the model tools use unless the caller
 * asks for `transport: 'desktop'`. The desktop path goes through the bundled
 * UIA driver (`./desktop.js`); there is no desktop app RPC, no Google endpoint
 * proxy, no credential read, and no network client here.
 */

import { createHash, randomUUID } from 'node:crypto'
import { probeCli, loginArgs, launchLoginTerminal } from './cli-probe.js'
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { acpBackend, normalizeMcpServers, pickModelOption, pickThoughtOption, resolveConfigValue, summarizeOptions } from './acp.js'
import { normalizeHeadlessConfig } from './config-normalizer.js'
import { attachmentInfo, inspectAttachments, readAttachmentBlocks } from './attachments.js'
import { canonicalWorkspace, assertWorkspaceBinding } from './workspace.js'
import { DESKTOP_TRANSPORT, DesktopChannel, defaultDesktopConfig } from './desktop.js'
import { defaultStateDir, getMachineId, quarantineFile, readMachineId, stampMachineId } from './machine-identity.js'

const STATE_VERSION = 3
const TERMINAL_STATUSES = new Set(['not_sent', 'replied', 'failed'])
// 0.6.2: bounded self-healing for wake delivery. Only the already-received
// reply text is re-delivered; no ACP prompt/session is ever re-sent.
const WAKE_RETRY_DELAYS = [5000, 20000, 60000]
const WAKE_RETRY_MAX = WAKE_RETRY_DELAYS.length
// 0.6.5: an owner Agent that never comes back (closed session, another window's
// agent id) must not keep a replied job in wakeState='pending' forever: the tick
// would re-open the registry lookup and rewrite state.json every pollMs. After
// ~75 polls (≈5 min at pollMs=4000) the wake is stopped as failed and stays
// observable instead of burning the disk.
const WAKE_AGENT_MISS_LIMIT = 75
const WAKE_FALLBACK_CODES = new Set([
  'AGENT_NAME_NOT_FOUND',
  'CONTINUATION_UNAVAILABLE',
  'ACTIVATION_CLOSING',
  'INPUT_CLOSED',
  'DRAINING',
])
const MAX_ACTIVITY_PER_JOB = 20
const ACTIVITY_KINDS = new Set(['execute', 'edit', 'read', 'other'])

// 0.6.0 concurrency isolation. All defaults keep 0.5.7 behaviour exactly: no
// extra argv, no extra directory, no concurrency ceiling.
const AGY_ISOLATION_MODES = new Set(['inherit', 'per-instance'])
const AGY_DATA_DIR_NAME = 'agy-data'
const AGY_DATA_MARKER = '.bridge-agy-data.json'
const AGY_DATA_MARKER_KIND = 'dsh-agy-bridge'
const AGY_DATA_MARKER_VERSION = 1
const AGY_DATA_LABEL_PATTERN = /^[a-z0-9-]{0,24}$/
const AGY_DATA_GC_STALE_MS = 7 * 24 * 60 * 60 * 1000
const AGY_DATA_GC_FIRST_DELAY_MS = 60 * 1000
const AGY_DATA_GC_INTERVAL_MS = 6 * 60 * 60 * 1000
const AGY_MAX_CONCURRENT_PROMPTS_MAX = 64
/** Interactive permission card timings (0.6.0). */
const PERMISSION_TIMEOUT_MS_DEFAULT = 120000
const PERMISSION_TIMEOUT_MS_MAX = 600000
const PERMISSION_AUDIT_MAX_BYTES = 5 * 1024 * 1024
const PERMISSION_AUDIT_FILE = 'permission-audit.jsonl'
// review R3: the card shows what the tool would do. Bounds are enforced here as
// well as in lib/acp.js because a pending record is persisted in state.json and
// can also arrive from a bridge restored mid-turn.
const PERMISSION_DETAIL_TEXT_MAX = 2000
const PERMISSION_DETAIL_PATH_MAX = 300
const PERMISSION_DETAIL_LOCATIONS_MAX = 5

// 0.6.1 diagnostics log rotation. `<stateFile>.log` used to grow without bound
// (a plain tick wrote ~34 MB/h against a long history of rejected wakes). The
// rotation happens *before* the append, keeps `logKeep` rolled files next to it
// and is best effort: a failing rotation only costs one stderr line.
const LOG_MAX_BYTES_DEFAULT = 10 * 1024 * 1024
const LOG_MAX_BYTES_LIMIT = 1024 * 1024 * 1024
const LOG_KEEP_DEFAULT = 3
const LOG_KEEP_MAX = 9

function hasPermissionDetail(detail) {
  if (!detail || typeof detail !== 'object') return false
  return typeof detail.command === 'string' || typeof detail.text === 'string' ||
    typeof detail.cwd === 'string' || Array.isArray(detail.locations)
}

function sanitizePermissionDetail(detail) {
  const source = detail && typeof detail === 'object' ? detail : {}
  const out = {}
  let truncated = false
  if (typeof source.command === 'string' && source.command !== '') {
    if (source.command.length > PERMISSION_DETAIL_TEXT_MAX) truncated = true
    out.command = source.command.slice(0, PERMISSION_DETAIL_TEXT_MAX)
  }
  if (typeof source.cwd === 'string' && source.cwd !== '') {
    if (source.cwd.length > PERMISSION_DETAIL_PATH_MAX) truncated = true
    out.cwd = source.cwd.slice(0, PERMISSION_DETAIL_PATH_MAX)
  }
  if (typeof source.text === 'string' && source.text !== '') {
    if (source.text.length > PERMISSION_DETAIL_TEXT_MAX) truncated = true
    out.text = source.text.slice(0, PERMISSION_DETAIL_TEXT_MAX)
  }
  if (Array.isArray(source.locations)) {
    const locations = []
    for (const item of source.locations) {
      if (!item || typeof item.path !== 'string' || item.path === '') continue
      if (item.path.length > PERMISSION_DETAIL_PATH_MAX) truncated = true
      const entry = { path: item.path.slice(0, PERMISSION_DETAIL_PATH_MAX) }
      if (Number.isSafeInteger(item.line) && item.line > 0) entry.line = item.line
      locations.push(entry)
      if (locations.length >= PERMISSION_DETAIL_LOCATIONS_MAX) {
        if (source.locations.length > PERMISSION_DETAIL_LOCATIONS_MAX) truncated = true
        break
      }
    }
    if (locations.length > 0) out.locations = locations
  }
  if (truncated) out.truncated = true
  return out
}
const AGY_DATA_GC_RETAIN_MAX = 16
/** 0.6.0 MCP scope: an ownerAgentId filter for the read-only MCP server. */
const MCP_SCOPE_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/

/**
 * `mcpScope` is a deployment-level filter for the bundled read-only MCP server;
 * the bridge only validates it so a typo fails at startup instead of silently
 * narrowing (or not narrowing) what the MCP server exposes.
 */
function validateMcpScope(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') throw new Error('antigravity-bridge: mcpScope must be a string')
  const trimmed = value.trim()
  if (trimmed === '') return ''
  if (!MCP_SCOPE_PATTERN.test(trimmed)) {
    throw new Error('antigravity-bridge: mcpScope must match ^[a-zA-Z0-9._-]{1,64}$')
  }
  return trimmed
}

function normalizeActivityEvent(event) {
  if (!event || typeof event !== 'object') return null
  const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : String(event.toolCallId ?? '')
  const rawKind = typeof event.kind === 'string' ? event.kind : String(event.kind ?? '')
  const kind = ACTIVITY_KINDS.has(rawKind) ? rawKind : 'unknown'
  const title = (typeof event.title === 'string' ? event.title : String(event.title ?? '')).slice(0, 200)
  const status = (typeof event.status === 'string' ? event.status : String(event.status ?? '')).slice(0, 200)
  if (toolCallId === '' && title === '' && status === '' && kind === 'unknown') return null
  return { toolCallId, kind, title, status }
}

function activityOf(job) {
  return Array.isArray(job?.activity) ? job.activity : []
}

const MAX_THOUGHTS_PER_JOB = 20
const MAX_THOUGHT_CHARS = 200
const MAX_INTERRUPT_MESSAGE_CHARS = 500

function makeInterrupt(phase, code, message) {
  return {
    at: nowIso(),
    phase: phase === 'before_write' ? 'before_write' : 'after_write',
    code: String(code || 'interrupted'),
    message: String(message ?? '').slice(0, MAX_INTERRUPT_MESSAGE_CHARS),
  }
}

function normalizeInterrupt(value) {
  if (!value || typeof value !== 'object') return null
  if (!value.at || !value.code) return null
  return {
    at: String(value.at),
    phase: value.phase === 'before_write' ? 'before_write' : 'after_write',
    code: String(value.code),
    message: String(value.message ?? '').slice(0, MAX_INTERRUPT_MESSAGE_CHARS),
  }
}

function thoughtOf(job) {
  return Array.isArray(job?.thoughts) ? job.thoughts : []
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function clampText(text, limit) {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字符）`
}

function nowIso() {
  return new Date().toISOString()
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function defaultStatePath() {
  const home = process.env.DSH_HOME || join(process.env.LOCALAPPDATA || process.cwd(), 'dsh')
  return join(home, 'antigravity-bridge', 'state.json')
}

function stateFilePath(stateFile) {
  return typeof stateFile === 'string' && stateFile.trim() !== '' ? stateFile.trim() : defaultStatePath()
}

/** Real (symlink-resolved) directory that holds state.json; used for the fingerprint. */
function realStateDir(stateFile) {
  const dir = dirname(stateFilePath(stateFile))
  try {
    return realpathSync.native ? realpathSync.native(dir) : realpathSync(dir)
  } catch {
    return resolve(dir)
  }
}

/**
 * Stable 12-hex fingerprint of the state directory. Two hosts with different
 * `stateFile` never share a key; a restart on the same directory reuses it.
 */
export function agyDataFingerprint(stateFile) {
  return createHash('sha256').update(realStateDir(stateFile).toLowerCase()).digest('hex').slice(0, 12)
}

/** `<label|v1>-<fingerprint>`: readable, stable, no member names, no user name. */
export function agyIsolationKey(label, fingerprint) {
  return `${label === '' ? 'v1' : label}-${fingerprint}`
}

/**
 * Pure plan for one config: which agy data dir 0.6.0 would use. It performs no
 * filesystem writes, so tests and `antigravity_config` can describe the plan
 * even when the directory is not there yet.
 */
export function resolveIsolationPlan(config) {
  const stateFile = config?.stateFile
  const fingerprint = agyDataFingerprint(stateFile)
  const label = typeof config?.agyDataLabel === 'string' ? config.agyDataLabel : ''
  const key = agyIsolationKey(label, fingerprint)
  const explicit = typeof config?.agyDataDir === 'string' ? config.agyDataDir.trim() : ''
  if (explicit !== '') return { mode: 'explicit', dataDir: resolve(explicit), fingerprint, key }
  if (config?.agyIsolation === 'per-instance') {
    return {
      mode: 'per-instance',
      dataDir: join(dirname(stateFilePath(stateFile)), AGY_DATA_DIR_NAME, key),
      fingerprint,
      key,
    }
  }
  return { mode: 'inherit', dataDir: '', fingerprint, key }
}

function readAgyDataMarker(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, AGY_DATA_MARKER), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Only a directory this bridge created and labelled is ever collected. */
export function isManagedAgyDataDir(dir) {
  const marker = readAgyDataMarker(dir)
  return Boolean(marker && marker.managedBy === AGY_DATA_MARKER_KIND)
}

function writeAgyDataMarker(dir, plan) {
  const file = join(dir, AGY_DATA_MARKER)
  const existing = readAgyDataMarker(dir)
  const createdAt =
    existing && existing.managedBy === AGY_DATA_MARKER_KIND && typeof existing.createdAt === 'string' && existing.createdAt !== ''
      ? existing.createdAt
      : nowIso()
  const body = {
    managedBy: AGY_DATA_MARKER_KIND,
    markerVersion: AGY_DATA_MARKER_VERSION,
    createdAt,
    key: plan.key,
    fingerprint: plan.fingerprint,
    mode: plan.mode,
  }
  if (
    existing &&
    existing.managedBy === body.managedBy &&
    existing.createdAt === body.createdAt &&
    existing.key === body.key &&
    existing.fingerprint === body.fingerprint &&
    existing.mode === body.mode
  ) {
    return body
  }
  writeFileSync(file, JSON.stringify(body, null, 2), 'utf8')
  return body
}

export function countManagedAgyDataDirs(stateFile) {
  const root = join(dirname(stateFilePath(stateFile)), AGY_DATA_DIR_NAME)
  try {
    return readdirSync(root).filter((name) => isManagedAgyDataDir(join(root, name))).length
  } catch {
    return 0
  }
}

/**
 * Delete stale managed agy data directories. Never touches unmarked dirs, the
 * current key, or anything younger than seven days; a rename is the only way a
 * directory is ever removed (Windows may hold `-wal`/`-shm` handles).
 */
export function gcAgyDataDirs({ stateFile, retain, keepDir = '', now = Date.now() } = {}) {
  const removed = []
  const skipped = []
  if (!Number.isSafeInteger(retain) || retain <= 0) return { removed, skipped }
  const root = join(dirname(stateFilePath(stateFile)), AGY_DATA_DIR_NAME)
  let names = []
  try {
    names = readdirSync(root)
  } catch {
    return { removed, skipped }
  }
  const keepReal = keepDir ? resolve(keepDir).toLowerCase() : ''
  const managed = []
  for (const name of names) {
    const dir = join(root, name)
    if (!isManagedAgyDataDir(dir)) continue
    if (keepReal !== '' && resolve(dir).toLowerCase() === keepReal) continue
    let stat = null
    try {
      stat = statSync(dir)
    } catch {
      skipped.push({ dir: name, reason: 'stat_failed' })
      continue
    }
    const marker = readAgyDataMarker(dir)
    managed.push({
      name,
      dir,
      createdAt: typeof marker?.createdAt === 'string' ? marker.createdAt : '',
      mtimeMs: stat.mtimeMs,
    })
  }
  managed.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
  for (const item of managed.slice(retain)) {
    if (now - item.mtimeMs < AGY_DATA_GC_STALE_MS) {
      skipped.push({ dir: item.name, reason: 'recent' })
      continue
    }
    const trash = `${item.dir}.deleting-${now}`
    try {
      renameSync(item.dir, trash)
    } catch (error) {
      skipped.push({ dir: item.name, reason: error?.code || 'rename_failed' })
      continue
    }
    try {
      rmSync(trash, { recursive: true, force: true })
    } catch (error) {
      skipped.push({ dir: item.name, reason: error?.code || 'rm_failed' })
      continue
    }
    removed.push(item.name)
  }
  return { removed, skipped }
}

/**
 * Rotate `<stateFile>.log` when it reached `maxBytes`, keeping at most
 * `keep` rolled files (`.1` = newest). Returns true when a rotation happened.
 *
 * 0.6.1: this runs *before* the append so a single trace can never push the
 * file past the limit and leave the rolled set oversized. Callers treat any
 * throw as "rotation failed, keep logging to the current file".
 */
export function rotateLogIfNeeded(file, maxBytes, keep) {
  const limit = Number.isSafeInteger(maxBytes) ? maxBytes : 0
  const count = Number.isSafeInteger(keep) && keep > 0 ? Math.min(keep, LOG_KEEP_MAX) : LOG_KEEP_DEFAULT
  if (limit <= 0) return false
  if (Number.isSafeInteger(keep) && keep === 0) {
    // keep=0 means "never keep a rolled copy": truncate instead of rotating.
    let size = 0
    try {
      size = statSync(file).size
    } catch (cause) {
      if (cause?.code === 'ENOENT') return false
      throw cause
    }
    if (size < limit) return false
    writeFileSync(file, '', 'utf8')
    return true
  }
  let size = 0
  try {
    size = statSync(file).size
  } catch (cause) {
    if (cause?.code === 'ENOENT') return false
    throw cause
  }
  if (size < limit) return false
  try {
    rmSync(`${file}.${count}`, { force: true })
  } catch {
    // A missing/locked oldest file must not block the shift below.
  }
  for (let index = count - 1; index >= 1; index -= 1) {
    try {
      renameSync(`${file}.${index}`, `${file}.${index + 1}`)
    } catch (cause) {
      if (cause?.code !== 'ENOENT') throw cause
    }
  }
  renameSync(file, `${file}.1`)
  return true
}

/**
 * Resolve, create and expose the agy data directory, then append the two
 * opt-in argv flags. Both explicit and automatic directories are fail-closed:
 * a directory that cannot be created throws `AGY_ISOLATION_DIR_UNAVAILABLE`
 * instead of silently falling back to `inherit` (review R1, 0.6.0).
 */
function prepareIsolation(config) {
  const plan = resolveIsolationPlan(config)
  const state = {
    mode: plan.mode,
    agyDataDir: '',
    fingerprint: plan.fingerprint,
    key: plan.key,
    processPerSession: config.agyProcessPerSession === true,
    maxConcurrentPrompts: Number.isSafeInteger(config.agyMaxConcurrentPrompts) ? config.agyMaxConcurrentPrompts : 0,
    managedDirCount: 0,
    gcRetain: Number.isSafeInteger(config.agyDataGcRetain) ? config.agyDataGcRetain : 0,
    lastGc: { at: '', removed: 0 },
  }
  if (plan.mode !== 'inherit') {
    try {
      mkdirSync(plan.dataDir, { recursive: true })
      if (plan.mode === 'per-instance') writeAgyDataMarker(plan.dataDir, plan)
      state.agyDataDir = plan.dataDir
    } catch (cause) {
      const message = `agy 数据目录不可用：${plan.dataDir}（${cause?.code ?? cause?.message ?? cause}）`
      // review R1: an automatic (per-instance) directory must not silently fall
      // back to `inherit` — that would quietly drop the isolation the operator
      // asked for and re-open the shared-directory contention 0.6.0 fixes. Both
      // automatic and explicit directories fail the same way, and there is no
      // knob that can loosen this.
      throw Object.assign(new Error(`AGY_ISOLATION_DIR_UNAVAILABLE ${message}`), {
        code: 'AGY_ISOLATION_DIR_UNAVAILABLE',
      })
    }
  }
  state.managedDirCount = state.agyDataDir === '' ? 0 : countManagedAgyDataDirs(config.stateFile)
  // Append only: an existing --gemini-dir / --process-per-session is respected.
  const args = Array.isArray(config.agyArgs) ? config.agyArgs.slice() : []
  if (state.agyDataDir !== '' && !args.includes('--gemini-dir')) args.push('--gemini-dir', state.agyDataDir)
  if (state.processPerSession && !args.includes('--process-per-session')) args.push('--process-per-session')
  config.agyArgs = args
  return state
}

export function defaultConfig(raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const config = {
    agyExecutable: 'agy',
    agyArgs: ['acp'],
    cwd: process.cwd(),
    pollMs: 4000,
    waitPollMs: 900,
    defaultModel: '',
    defaultEffort: '',
    autoWake: true,
    maxReplyChars: 20000,
    maxAttachments: 10,
    maxAttachmentBytes: 10 * 1024 * 1024,
    maxTotalAttachmentBytes: 20 * 1024 * 1024,
    permissionPolicy: 'reject',
    permissionAuto: input.permissionAuto !== false,
    permissionTimeoutMs: input.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS_DEFAULT,
    logMaxBytes: input.logMaxBytes ?? LOG_MAX_BYTES_DEFAULT,
    logKeep: input.logKeep ?? LOG_KEEP_DEFAULT,
    thoughtSummary: input.thoughtSummary !== false,
    inlineThought: input.inlineThought !== false,
    nativeActivityEnabled: input.nativeActivityEnabled !== false,
    acpToolBridge: input.acpToolBridge === true,
    acpPermissionPolicy: input.acpPermissionPolicy ?? 'reject',
    wakeAgent: '',
    workspaceConfigured: typeof input.cwd === 'string' && input.cwd.trim() !== '',
    // 0.6.0 concurrency isolation; all six defaults reproduce 0.5.7 exactly.
    agyIsolation: 'inherit',
    agyDataDir: '',
    agyDataLabel: '',
    agyDataGcRetain: 0,
    agyProcessPerSession: false,
    agyMaxConcurrentPrompts: 0,
    // 0.6.0 headless (antigravity_run); defaults reproduce 0.5.7 (tool exists but inert until called).
    headlessEnabled: true,
    headlessTimeoutSec: 300,
    headlessMaxConcurrent: 2,
    agyPrintExecutable: '',
    agyPrintArgs: [],
    agyPrintDataDir: '',
    // 0.6.0 MCP bridge (inject only); defaults reproduce 0.5.7 (`mcpServers: []`).
    mcpServers: [],
    mcpScope: '',
    stateFile: '',
    ...input,
  }
  if (input.acpToolBridge !== undefined && typeof input.acpToolBridge !== 'boolean') {
    throw new Error('antigravity-bridge: acpToolBridge must be a boolean when set')
  }
  config.acpToolBridge = input.acpToolBridge === true
  if (input.nativeActivityEnabled !== undefined && typeof input.nativeActivityEnabled !== 'boolean') {
    throw new Error('antigravity-bridge: nativeActivityEnabled must be a boolean')
  }
  config.nativeActivityEnabled = input.nativeActivityEnabled !== false
  if (input.inlineThought !== undefined && typeof input.inlineThought !== 'boolean') {
    throw new Error('antigravity-bridge: inlineThought must be a boolean')
  }
  config.inlineThought = input.inlineThought !== false
  if (
    input.acpPermissionPolicy !== undefined &&
    input.acpPermissionPolicy !== 'reject' &&
    input.acpPermissionPolicy !== 'allow_once'
  ) {
    throw new Error('antigravity-bridge: acpPermissionPolicy must be "reject" or "allow_once" when set')
  }
  config.acpPermissionPolicy = input.acpPermissionPolicy ?? 'reject'
  if (typeof config.agyExecutable !== 'string' || config.agyExecutable.trim() === '') {
    throw new Error('antigravity-bridge: agyExecutable must be a non-empty path')
  }
  if (
    !Array.isArray(config.agyArgs) ||
    config.agyArgs.length === 0 ||
    config.agyArgs.some((arg) => typeof arg !== 'string')
  ) {
    throw new Error('antigravity-bridge: agyArgs must be a non-empty string array')
  }
  if (typeof config.cwd !== 'string' || config.cwd.trim() === '') {
    throw new Error('antigravity-bridge: cwd must be a non-empty path')
  }
  if (!Number.isSafeInteger(config.pollMs) || config.pollMs < 1000 || config.pollMs > 120000) {
    throw new Error('antigravity-bridge: pollMs must be an integer from 1000 to 120000')
  }
  if (
    !Number.isSafeInteger(config.waitPollMs) ||
    config.waitPollMs < 50 ||
    config.waitPollMs > 10000
  ) {
    throw new Error('antigravity-bridge: waitPollMs must be an integer from 50 to 10000')
  }
  if (typeof config.defaultModel !== 'string') {
    throw new Error('antigravity-bridge: defaultModel must be a string')
  }
  if (typeof config.defaultEffort !== 'string') {
    throw new Error('antigravity-bridge: defaultEffort must be a string')
  }
  if (typeof config.autoWake !== 'boolean') {
    throw new Error('antigravity-bridge: autoWake must be a boolean')
  }
  if (
    !Number.isSafeInteger(config.maxReplyChars) ||
    config.maxReplyChars < 500 ||
    config.maxReplyChars > 200000
  ) {
    throw new Error('antigravity-bridge: maxReplyChars must be an integer from 500 to 200000')
  }
  if (
    !Number.isSafeInteger(config.maxAttachments) ||
    config.maxAttachments < 0 ||
    config.maxAttachments > 50
  ) {
    throw new Error('antigravity-bridge: maxAttachments must be an integer from 0 to 50')
  }
  if (
    !Number.isSafeInteger(config.maxAttachmentBytes) ||
    config.maxAttachmentBytes < 1024 ||
    config.maxAttachmentBytes > 100 * 1024 * 1024
  ) {
    throw new Error('antigravity-bridge: maxAttachmentBytes must be 1024..104857600')
  }
  if (
    !Number.isSafeInteger(config.maxTotalAttachmentBytes) ||
    config.maxTotalAttachmentBytes < config.maxAttachmentBytes ||
    config.maxTotalAttachmentBytes > 200 * 1024 * 1024
  ) {
    throw new Error('antigravity-bridge: maxTotalAttachmentBytes must be >= maxAttachmentBytes')
  }
  if (!['reject', 'allow_once', 'ask'].includes(config.permissionPolicy)) {
    throw new Error('antigravity-bridge: permissionPolicy must be "reject", "allow_once" or "ask"')
  }
  if (input.permissionAuto !== undefined && typeof input.permissionAuto !== 'boolean') {
    throw new Error('antigravity-bridge: permissionAuto must be a boolean')
  }
  if (
    input.permissionTimeoutMs !== undefined &&
    (!Number.isSafeInteger(input.permissionTimeoutMs) ||
      input.permissionTimeoutMs < 0 ||
      input.permissionTimeoutMs > PERMISSION_TIMEOUT_MS_MAX)
  ) {
    throw new Error(
      `antigravity-bridge: permissionTimeoutMs must be an integer from 0 to ${PERMISSION_TIMEOUT_MS_MAX}`,
    )
  }
  if (
    input.logMaxBytes !== undefined &&
    (!Number.isSafeInteger(input.logMaxBytes) ||
      input.logMaxBytes < 0 ||
      input.logMaxBytes > LOG_MAX_BYTES_LIMIT)
  ) {
    throw new Error(
      `antigravity-bridge: logMaxBytes must be an integer from 0 to ${LOG_MAX_BYTES_LIMIT} (0 disables rotation)`,
    )
  }
  if (
    input.logKeep !== undefined &&
    (!Number.isSafeInteger(input.logKeep) || input.logKeep < 0 || input.logKeep > LOG_KEEP_MAX)
  ) {
    throw new Error(`antigravity-bridge: logKeep must be an integer from 0 to ${LOG_KEEP_MAX}`)
  }
  config.logMaxBytes = Number.isSafeInteger(input.logMaxBytes) ? input.logMaxBytes : LOG_MAX_BYTES_DEFAULT
  config.logKeep = Number.isSafeInteger(input.logKeep) ? input.logKeep : LOG_KEEP_DEFAULT
  if (typeof config.thoughtSummary !== 'boolean') {
    throw new Error('antigravity-bridge: thoughtSummary must be a boolean')
  }
  if (typeof config.wakeAgent !== 'string' || (input.wakeAgent !== undefined && config.wakeAgent.trim() === '')) {
    throw new Error('antigravity-bridge: wakeAgent must be a non-empty string when provided')
  }
  config.wakeAgent = config.wakeAgent.trim()
  if (config.backend !== undefined && (config.backend === null || typeof config.backend !== 'object')) {
    throw new Error('antigravity-bridge: backend must be an object when provided')
  }
  if (config.messageFactory !== undefined && typeof config.messageFactory !== 'function') {
    throw new Error('antigravity-bridge: messageFactory must be a function when provided')
  }
  if (config.cliLoginLauncher !== undefined && typeof config.cliLoginLauncher !== 'function') {
    throw new Error('antigravity-bridge: cliLoginLauncher must be a function when provided')
  }
  if (config.desktop === undefined) {
    config.desktop = defaultDesktopConfig()
  } else if (config.desktop === null || typeof config.desktop !== 'object' || Array.isArray(config.desktop)) {
    throw new Error('antigravity-bridge: desktop must be an object when provided')
  } else {
    config.desktop = { ...defaultDesktopConfig(), ...config.desktop }
  }
  if (typeof config.desktop.enabled !== 'boolean') {
    throw new Error('antigravity-bridge: desktop.enabled must be a boolean')
  }
  for (const key of ['driverPath', 'powershell']) {
    if (typeof config.desktop[key] !== 'string') {
      throw new Error(`antigravity-bridge: desktop.${key} must be a string`)
    }
  }
  if (
    !Number.isSafeInteger(config.desktop.timeoutMs) ||
    config.desktop.timeoutMs < 1000 ||
    config.desktop.timeoutMs > 120000
  ) {
    throw new Error('antigravity-bridge: desktop.timeoutMs must be an integer from 1000 to 120000')
  }
  if (!Number.isSafeInteger(config.desktop.pollMs) || config.desktop.pollMs < 100 || config.desktop.pollMs > 120000) {
    throw new Error('antigravity-bridge: desktop.pollMs must be an integer from 100 to 120000')
  }
  if (
    !Number.isSafeInteger(config.desktop.replyTimeoutMs) ||
    config.desktop.replyTimeoutMs < 1000 ||
    config.desktop.replyTimeoutMs > 3600000
  ) {
    throw new Error('antigravity-bridge: desktop.replyTimeoutMs must be an integer from 1000 to 3600000')
  }
  if (config.desktop.target !== null && config.desktop.target !== undefined) {
    if (typeof config.desktop.target !== 'object' || Array.isArray(config.desktop.target)) {
      throw new Error('antigravity-bridge: desktop.target must be an object when provided')
    }
  }
  if (config.desktop.driver !== undefined && (config.desktop.driver === null || typeof config.desktop.driver.run !== 'function')) {
    throw new Error('antigravity-bridge: desktop.driver must expose run(request) when provided')
  }
  if (
    config.desktop.env !== null &&
    config.desktop.env !== undefined &&
    (typeof config.desktop.env !== 'object' || Array.isArray(config.desktop.env))
  ) {
    throw new Error('antigravity-bridge: desktop.env must be an object of environment overrides when provided')
  }
  config.stateFile =
    typeof config.stateFile === 'string' && config.stateFile !== ''
      ? config.stateFile
      : defaultStatePath()
  config.isolation = validateIsolation(config)
  // 0.6.0 headless surface: validated/normalized here so the tool only sees a frozen block.
  config.headless = normalizeHeadlessConfig(config)
  // 0.6.0 MCP injection: validated once, copied verbatim into session/new|resume|load.
  config.mcpServers = normalizeMcpServers(config.mcpServers)
  config.mcpScope = validateMcpScope(config.mcpScope)
  return config
}

/**
 * Validate the six isolation keys, then create/expose the data directory and
 * append argv. Runs after stateFile is known because the fingerprint is derived
 * from the state directory.
 */
function validateIsolation(config) {
  const mode = config.agyIsolation === undefined ? 'inherit' : config.agyIsolation
  if (typeof mode !== 'string' || !AGY_ISOLATION_MODES.has(mode)) {
    throw new Error('antigravity-bridge: agyIsolation must be "inherit" or "per-instance"')
  }
  config.agyIsolation = mode
  const dataDir = config.agyDataDir === undefined ? '' : config.agyDataDir
  if (typeof dataDir !== 'string') {
    throw new Error('antigravity-bridge: agyDataDir must be a string path')
  }
  if (dataDir.trim() !== '' && !isAbsolute(dataDir.trim())) {
    throw new Error('antigravity-bridge: agyDataDir must be an absolute path')
  }
  config.agyDataDir = dataDir.trim()
  const label = config.agyDataLabel === undefined ? '' : config.agyDataLabel
  if (typeof label !== 'string' || !AGY_DATA_LABEL_PATTERN.test(label)) {
    throw new Error('antigravity-bridge: agyDataLabel must match ^[a-z0-9-]{0,24}$')
  }
  config.agyDataLabel = label
  const perSession = config.agyProcessPerSession === undefined ? false : config.agyProcessPerSession
  if (typeof perSession !== 'boolean') {
    throw new Error('antigravity-bridge: agyProcessPerSession must be a boolean')
  }
  config.agyProcessPerSession = perSession
  const maxConcurrent = config.agyMaxConcurrentPrompts === undefined ? 0 : config.agyMaxConcurrentPrompts
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 0 || maxConcurrent > AGY_MAX_CONCURRENT_PROMPTS_MAX) {
    throw new Error('antigravity-bridge: agyMaxConcurrentPrompts must be an integer from 0 to 64')
  }
  config.agyMaxConcurrentPrompts = maxConcurrent
  const gcRetain = config.agyDataGcRetain === undefined ? 0 : config.agyDataGcRetain
  if (!Number.isSafeInteger(gcRetain) || gcRetain < 0 || gcRetain > AGY_DATA_GC_RETAIN_MAX) {
    throw new Error('antigravity-bridge: agyDataGcRetain must be an integer from 0 to 16')
  }
  config.agyDataGcRetain = gcRetain
  return prepareIsolation(config)
}

function emptyState() {
  return { version: STATE_VERSION, jobs: {}, owners: {}, locks: {}, workspaces: {}, legacy: {} }
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function loadState(file, logger, machineId = '', quarantinedOut = null) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger?.warn?.(`antigravity-bridge: state file unreadable, starting empty: ${error?.message ?? error}`)
    }
    return machineId ? stampMachineId(emptyState(), machineId) : emptyState()
  }
  if (!parsed || typeof parsed !== 'object') {
    return machineId ? stampMachineId(emptyState(), machineId) : emptyState()
  }
  const foreignId = readMachineId(parsed)
  if (machineId && foreignId && foreignId !== machineId) {
    const q = quarantineFile(file, { foreignId, logger })
    if (Array.isArray(quarantinedOut)) {
      quarantinedOut.push({
        file: basename(file),
        renamedTo: q.renamedTo ? basename(q.renamedTo) : '',
        foreignMachineId: foreignId.slice(0, 8),
        at: q.at,
      })
    }
    return stampMachineId(emptyState(), machineId)
  }
  return {
    version: STATE_VERSION,
    jobs: objectOrEmpty(parsed.jobs),
    owners: objectOrEmpty(parsed.owners),
    workspaces: objectOrEmpty(parsed.workspaces),
    locks: objectOrEmpty(parsed.locks),
    legacy:
      Number(parsed.version) === STATE_VERSION
        ? objectOrEmpty(parsed.legacy)
        : objectOrEmpty(parsed.conversations),
    ...(machineId ? { machineId } : {}),
    loadedVersion: Number(parsed.version) || 0,
  }
}

function saveState(file, state, logger) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    const writable = { ...state }
    delete writable.loadedVersion
    writeFileSync(tmp, JSON.stringify(writable, null, 2), 'utf8')
    renameSync(tmp, file)
    return true
  } catch (error) {
    logger?.warn?.(`antigravity-bridge: could not write state file: ${error?.message ?? error}`)
    return false
  }
}

function defaultRequested() {
  return {
    model: '',
    effort: '',
    profile: '',
    title: '',
    pathRefs: [],
    attachments: 0,
    attachmentInfo: [],
  }
}

function defaultEffective() {
  return { model: '', effort: '', profile: '', source: '', verified: false }
}

function requestedOf(job) {
  const value = job?.requested && typeof job.requested === 'object' ? job.requested : {}
  return {
    ...defaultRequested(),
    ...value,
    pathRefs: Array.isArray(value.pathRefs) ? value.pathRefs : [],
    attachmentInfo: Array.isArray(value.attachmentInfo) ? value.attachmentInfo : [],
  }
}

function effectiveFromOptions(options, verified = false) {
  const model = pickModelOption(options)
  const thought = pickThoughtOption(options)
  return {
    model: model?.currentValue ?? '',
    effort: thought?.currentValue ?? '',
    profile: '',
    source: model || thought ? 'acp_current' : 'acp_default',
    verified: verified && Boolean(model || thought),
  }
}

/**
 * Read the service's actual complete config snapshot from an ACP error. The
 * current AcpError carries it in `data.configOptions`; older shapes put it on
 * `error.configOptions` or under the raw JSON-RPC `error.data`.
 */
function errorConfigSnapshot(error) {
  if (Array.isArray(error?.data?.configOptions)) return error.data.configOptions
  if (Array.isArray(error?.data?.data?.configOptions)) return error.data.data.configOptions
  if (Array.isArray(error?.configOptions)) return error.configOptions
  return null
}

function fileModeOf(requested) {
  const refs = Array.isArray(requested.pathRefs) && requested.pathRefs.length > 0
  const files = Array.isArray(requested.attachments)
    ? requested.attachments.length > 0
    : Number(requested.attachments ?? 0) > 0
  if (refs && files) return 'attachment+path_reference'
  if (files) return 'attachment'
  if (refs) return 'path_reference'
  return ''
}

export class Bridge {
  constructor(ctx, config, logger) {
    this.ctx = ctx
    this.config = config
    this.logger = logger
    this.logWarned = false
    const stateDir = typeof config.stateFile === 'string' && config.stateFile.trim() !== ''
      ? dirname(config.stateFile.trim())
      : defaultStateDir()
    this.machineId = getMachineId(stateDir, logger)
    this.quarantined = []
    this.state = loadState(config.stateFile, logger, this.machineId, this.quarantined)
    if (config?.isolation?.mode === 'per-instance' && config?.isolation?.agyDataDir === '') {
      // 0.6.0 review R1: no silent degrade path exists any more; a directory that
      // was requested but not created fails config resolution (prepareIsolation),
      // so reaching this state means the mode was explicitly switched off.
      logger?.warn?.('antigravity-bridge: agyIsolation=per-instance 但没有可用数据目录；isolation 未生效。')
    }
    this.backend = config.backend ?? acpBackend(config, logger)
    // Ask-policy permission requests must reach this bridge from every client
    // built off this config object, including lazily created ones.
    if (config.permissionPolicy === 'ask') {
      config.permissionDecider = (request) => this.handlePermissionRequest(request)
    }
    this.permissionWaiters = new Map()
    if (this.backend && typeof this.backend === 'object') {
      // Only consulted by lib/acp.js when permissionPolicy === 'ask'.
      this.backend.permissionDecider = (request) => this.handlePermissionRequest(request)
      if (typeof this.backend.setPermissionDecider === 'function') {
        this.backend.setPermissionDecider((request) => this.handlePermissionRequest(request))
      }
    }
    this.cancelStalePermissions()
    this.waiters = new Map()
    this.activePrompts = new Map()
    // Synchronous per-session reservation for config/create-resume. It is set
    // before the first backend await so a send cannot slip through the gap.
    this.reservations = new Map()
    this.waking = new Set()
    this.realWakeFailureJobs = new Set()
    this.agents = new Map()
    this.timer = null
    this.isolationTimer = null
    this.ticking = false
    // Set by dispose(); a closed Bridge must never write, wake or adopt a late
    // observation from a channel that outlived it.
    this.closed = false
    this.wakeAbort = new AbortController()
    this._messageFactory = null
    this.desktop = new DesktopChannel({ bridge: this, config: this.config, logger })
    this.recover()
  }

  /** Keep the live Agent around so a wake does not depend on the registry. */
  remember(agent) {
    if (agent && typeof agent.followup === 'function' && agent.id) this.agents.set(String(agent.id), agent)
    return agent
  }

  /** Drop a disposed Agent so a stale handle is never used for a wake. */
  forget(agentId) {
    if (agentId) this.agents.delete(String(agentId))
  }

  agentOf(agentId) {
    if (!agentId) return undefined
    const held = this.agents.get(String(agentId))
    if (held) return held
    try {
      const found = this.ctx.agents.get(agentId)
      if (found) {
        this.remember(found)
        return this.agents.get(String(agentId)) || found
      }
      this.trace(`lookup-miss agent=${agentId} reason=registry-empty`)
    } catch (error) {
      this.trace(`lookup-error agent=${agentId} error=${error?.message ?? error}`)
    }
    return undefined
  }

  save() {
    // A disposed instance must not rewrite a state file another Bridge may
    // already own (reload/restart races).
    if (this.closed) return false
    return saveState(this.config.stateFile, this.state, this.logger)
  }

  /** Append one diagnostic line; never include reply text or file contents. */
  trace(line) {
    const file = `${this.config.stateFile}.log`
    try {
      mkdirSync(dirname(file), { recursive: true })
      const maxBytes = Number.isSafeInteger(this.config.logMaxBytes) ? this.config.logMaxBytes : 0
      if (maxBytes > 0) {
        try {
          rotateLogIfNeeded(file, maxBytes, this.config.logKeep)
        } catch (cause) {
          // A failing rotation must not stop the line from being written.
          this.warnLogOnce(`日志轮转失败（${cause?.code || cause?.message || cause}），继续写当前文件。`)
        }
      }
      appendFileSync(file, `${nowIso()} ${line}\n`, 'utf8')
    } catch (cause) {
      // Diagnostics must never break a wake attempt.
      this.warnLogOnce(`写诊断日志失败（${cause?.code || cause?.message || cause}），本次已跳过。`)
    }
  }

  /** One stderr line per process for diagnostics failures, never per call. */
  warnLogOnce(message) {
    if (this.logWarned === true) return
    this.logWarned = true
    try {
      process.stderr.write(`antigravity-bridge: ${message}\n`)
    } catch {
      // stderr itself is unavailable; nothing else to do.
    }
  }

  /** After a reload, no request that might have reached ACP is ever retried. */
  recover() {
    let dirty = false
    const oldState = Number(this.state.loadedVersion) > 0 && Number(this.state.loadedVersion) < STATE_VERSION
    for (const job of Object.values(this.state.jobs)) {
      if (!job || typeof job !== 'object') continue
      // A persisted "delivering" may already have entered followup before the
      // process stopped. Never replay it, including for an already-replied job.
      if (job.wakeState === 'delivering') {
        job.wakeState = 'delivery_unknown'
        job.updatedAt = nowIso()
        dirty = true
      }
      if (oldState && !TERMINAL_STATUSES.has(job.status) && job.status !== 'cancelled') {
        job.legacy = true
        job.status = 'failed'
        job.phase = 'terminal'
        job.code = 'legacy_state'
        job.message = '这是旧版桌面通道留下的任务；当前通道不重放，也不会自动重发。'
        job.updatedAt = nowIso()
        this.releaseLock(job)
        dirty = true
        continue
      }
      if (TERMINAL_STATUSES.has(job.status) || job.status === 'cancelled') {
        this.releaseLock(job)
        continue
      }
      const desktop = job.transport === DESKTOP_TRANSPORT
      if (['creating', 'resuming', 'configuring', 'reserving'].includes(job.phase)) {
        job.status = 'not_sent'
        job.phase = 'terminal'
        job.code = 'dispatch_interrupted_before_prompt'
        job.message = desktop
          ? '插件在桌面 Send 之前重启；请求没有发出，可安全重试。'
          : '插件在 ACP prompt 发出前重启；请求没有发送，可安全重试。'
        job.lastInterrupt = makeInterrupt('before_write', job.code, job.message)
        job.updatedAt = nowIso()
        this.releaseLock(job)
        dirty = true
        continue
      }
      if (['prompting', 'dispatching'].includes(job.phase) || job.status === 'accepted') {
        job.status = 'acceptance_unknown'
        job.phase = 'idle'
        job.code = 'dispatch_interrupted'
        job.message = desktop
          ? '插件在桌面观察进行中重启；无法证明本轮是否完成，也不会自动重发。可按 job_id 查询，或在 Antigravity 窗口中人工核对。'
          : '插件在 ACP prompt 进行中重启；无法证明请求是否完成，也不会自动重发。请人工核对，或按 job_id 读取。'
        job.lastInterrupt = makeInterrupt('after_write', job.code, job.message)
        job.updatedAt = nowIso()
        dirty = true
      }
    }
    for (const [conversationId, jobId] of Object.entries(this.state.locks)) {
      const job = this.state.jobs[jobId]
      if (!job || TERMINAL_STATUSES.has(job.status) || job.status === 'cancelled') {
        delete this.state.locks[conversationId]
        dirty = true
      }
    }
    if (dirty) this.save()
  }

  job(jobId) {
    return this.state.jobs[jobId] ?? null
  }

  /**
   * A wake may only go out while this Bridge is still the live owner of the
   * exact job object it started with. After an await the instance may have
   * been disposed, or a reload may have replaced the state file with another
   * instance's records; in both cases the persisted "delivering" checkpoint
   * must stay as it is (a restart maps it to delivery_unknown) instead of
   * being turned back into a retryable "pending" by the stale instance.
   */
  stillOwns(job) {
    if (!job || this.closed) return false
    return this.job(job.jobId) === job
  }

  jobs(agentId) {
    const id = String(agentId)
    return Object.values(this.state.jobs)
      .filter((job) => String(job.ownerAgentId) === id)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  }

  /** Jobs are invisible to every DSH session except their fixed owner. */
  resolveJob({ jobId = '', conversationId = '', agentId = '' } = {}) {
    if (jobId) {
      const job = this.job(jobId)
      if (!job) return { error: { code: 'job_not_found', message: `没有这个 job：${jobId}` } }
      if (String(job.ownerAgentId) !== String(agentId)) {
        return { error: { code: 'forbidden', message: '这个 job 属于另一个 DSH 会话，不能读取或等待。' } }
      }
      return { job }
    }
    const id = String(conversationId ?? '').trim()
    if (id === '') {
      return { error: { code: 'invalid_request', message: '需要 job_id 或 conversation_id。' } }
    }
    const owned = this.jobs(agentId).filter(
      (job) =>
        job.conversationId === id ||
        job.desktopConversationId === id ||
        job.desktopLockKey === id ||
        (typeof job.targetKey === 'string' && job.targetKey === id),
    )
    if (owned.length === 0) {
      return {
        error: {
          code: 'job_not_found',
          message: `当前会话没有与 ${id} 关联的 job（ACP 会话或桌面会话）。请用 job_id。`,
        },
      }
    }
    if (owned.length > 1) {
      return {
        error: {
          code: 'ambiguous_job',
          message: `会话 ${id} 有 ${owned.length} 个 job，请用 job_id 指定：${owned
            .map((job) => job.jobId)
            .join('、')}`,
        },
      }
    }
    return { job: owned[0] }
  }

  /** True if this ACP session already has a live prompt in this process. */
  promptActive(sessionId) {
    for (const value of this.activePrompts.values()) {
      if (value?.sessionId === sessionId) return true
    }
    return false
  }

  /**
   * Inspect one ACP session without sending a prompt. A new session becomes
   * owned by the caller. Resuming a session owned by another DSH session, or one
   * with a live prompt/lock, is refused before any ACP request.
   */
  async configSession({ agentId, conversationId = '', cwd }) {
    cwd = canonicalWorkspace(cwd)
    const id = String(conversationId ?? '').trim()
    if (id && this.state.owners[id] && String(this.state.owners[id]) !== String(agentId)) return { error: { code: 'forbidden', message: 'Session belongs to another owner.' } }
    if (id) assertWorkspaceBinding(this.state.workspaces[id], cwd)
    let reservation = null
    let claimedOwner = false
    let claimedId = ''
    if (id !== '') {
      if (this.reservations.has(id)) {
        return {
          error: {
            code: 'busy',
            message: `ACP 会话 ${id} 正在被另一个操作恢复或配置；不并发替换。`,
          },
        }
      }
      const activeJobId = this.state.locks[id]
      const active = activeJobId ? this.job(activeJobId) : null
      if (
        (activeJobId && active && !TERMINAL_STATUSES.has(active.status)) ||
        this.promptActive(id)
      ) {
        return {
          error: {
            code: 'busy',
            message: `ACP 会话 ${id} 还有未结束的 prompt；拒绝恢复或替换活动回复收集器。`,
          },
        }
      }
      const owner = this.state.owners[id]
      if (owner && String(owner) !== String(agentId)) {
        return {
          error: {
            code: 'forbidden',
            message: `ACP 会话 ${id} 已属于另一个 DSH 会话；不能读取或修改它的配置。`,
          },
        }
      }
      // Claim both the reservation and (for an unowned session) the owner
      // before the first await. beginSend checks the same reservation.
      reservation = { token: `cfg-${randomUUID()}`, agentId: String(agentId) }
      this.reservations.set(id, reservation)
      if (!owner) {
        this.state.owners[id] = String(agentId)
        claimedOwner = true
        claimedId = id
      }
      if (!this.save()) {
        this.releaseReservation(id, reservation.token)
        if (claimedOwner && !this.state.locks[id]) delete this.state.owners[id]
        throw Object.assign(new Error(`状态文件无法写入，无法登记会话归属：${this.config.stateFile}`), {
          code: 'state_write_failed',
          phase: 'before_write',
        })
      }
    }

    let session = null
    try {
      const capabilities = await this.backend.ready()
      session =
        id === ''
          ? await this.backend.createSession({ cwd })
          : await this.backend.resumeSession({ sessionId: id, cwd })
      const sessionId = String(session?.sessionId ?? '')
      if (sessionId === '') {
        throw Object.assign(new Error(id === '' ? 'ACP 没有返回 sessionId。' : `无法恢复 ACP 会话 ${id}（后端没有返回 sessionId）。`), {
          code: id === '' ? 'session_create_failed' : 'restore_failed',
          phase: 'before_write',
        })
      }
      if (id !== '' && sessionId !== id) {
        throw Object.assign(new Error(`ACP 恢复了不同的会话 ${sessionId}，不是 ${id}；没有继续。`), {
          code: 'session_mismatch',
          phase: 'before_write',
        })
      }
      this.state.workspaces[sessionId] = cwd
      if (!this.state.owners[sessionId]) {
        this.state.owners[sessionId] = String(agentId)
        claimedOwner = true
        claimedId = sessionId
      }
      if (!this.save()) {
        throw Object.assign(new Error(`状态文件无法写入，无法登记会话归属：${this.config.stateFile}`), {
          code: 'state_write_failed',
          phase: 'before_write',
        })
      }
      return {
        sessionId,
        workspaceRoot: cwd,
        configOptions: summarizeOptions(session.configOptions ?? []),
        capabilities,
        created: id === '',
      }
    } catch (error) {
      if (
        claimedOwner &&
        claimedId &&
        !this.state.locks[claimedId] &&
        String(this.state.owners[claimedId]) === String(agentId)
      ) {
        delete this.state.owners[claimedId]
        this.save()
      }
      throw error
    } finally {
      if (reservation) this.releaseReservation(id, reservation.token)
    }
  }

  releaseReservation(sessionId, token) {
    const held = this.reservations.get(sessionId)
    if (!held || held.token !== token) return false
    this.reservations.delete(sessionId)
    return true
  }

  /**
   * Reserve the target and persist the job before any backend await. For ACP a
   * new conversation gets its lock after `session/new`; a desktop job is pinned
   * to one verified window, so its lock exists from the first byte.
   */
  beginSend({
    agentId,
    conversationId = '',
    message,
    requested,
    title = '',
    clientRequestId = '',
    transport = 'acp',
    workspaceRoot = '',
    wakeAgent = '',
  }) {
    const wanted = transport === DESKTOP_TRANSPORT ? DESKTOP_TRANSPORT : 'acp'
    const id = wanted === DESKTOP_TRANSPORT ? '' : String(conversationId ?? '').trim()
    // Optional global ceiling. It only ever refuses a new ACP job; it never
    // relaxes the per-session lock below, because those are different problems.
    const limit = this.config.agyMaxConcurrentPrompts
    if (wanted === 'acp' && Number.isSafeInteger(limit) && limit > 0 && this.activeAcpJobCount() >= limit) {
      return {
        error: {
          code: 'AGY_CONCURRENCY_LIMIT',
          message: `并发 ACP 任务已达上限 ${limit}；本请求未派发、可安全重试。`,
        },
      }
    }
    if (wanted === DESKTOP_TRANSPORT && String(conversationId ?? '').trim() !== '') {
      return {
        error: {
          code: 'invalid_request',
          message: '桌面通道不接受 conversation_id：它始终写入已固定的桌面会话。',
        },
      }
    }
    let desktop = null
    if (wanted === DESKTOP_TRANSPORT) {
      try {
        desktop = this.desktop.jobFields()
      } catch (error) {
        return { error: { code: error?.code ?? 'desktop_unavailable', message: error?.message ?? String(error) } }
      }
    }
    const lockKey = wanted === DESKTOP_TRANSPORT ? desktop.desktopLockKey : id
    if (lockKey !== '') {
      if (this.reservations.has(lockKey)) {
        return {
          error: {
            code: 'busy',
            message:
              wanted === DESKTOP_TRANSPORT
                ? '这个桌面会话正在被另一个操作确认；不并发写入。'
                : `ACP 会话 ${lockKey} 正在被另一个操作恢复或配置；不并发写入。`,
          },
        }
      }
      const activeJobId = this.state.locks[lockKey]
      if (activeJobId) {
        const active = this.job(activeJobId)
        if (active && !TERMINAL_STATUSES.has(active.status)) {
          return {
            error: {
              code: 'busy',
              message:
                wanted === DESKTOP_TRANSPORT
                  ? `这个桌面会话还有未结束的任务 ${activeJobId}（${active.status}）。先等待或读取它，不并发写入。`
                  : `ACP 会话 ${lockKey} 还有未结束的 prompt ${activeJobId}（${active.status}）。先等待或读取它，不并发写入。`,
            },
          }
        }
        delete this.state.locks[lockKey]
      }
      const owner = this.state.owners[lockKey]
      if (owner && String(owner) !== String(agentId)) {
        return {
          error: {
            code: 'forbidden',
            message:
              wanted === DESKTOP_TRANSPORT
                ? '这个桌面会话已属于另一个 DSH 会话；不接管陌生会话。'
                : `ACP 会话 ${lockKey} 已属于另一个 DSH 会话；不接管陌生会话。`,
          },
        }
      }
    }

    const jobId = `agj-${randomUUID()}`
    const job = {
      jobId,
      ownerAgentId: String(agentId),
      clientRequestId: String(clientRequestId ?? ''),
      transport: wanted,
      workspaceRoot,
      conversationId: id,
      desktopConversationId: '',
      desktopLockKey: wanted === DESKTOP_TRANSPORT ? desktop.desktopLockKey : '',
      targetKey: '',
      target: wanted === DESKTOP_TRANSPORT ? desktop.target : null,
      targetKind: wanted === DESKTOP_TRANSPORT ? 'desktop_window' : 'acp_session',
      kind: wanted === DESKTOP_TRANSPORT ? DESKTOP_TRANSPORT : id === '' ? 'create' : 'continue',
      status: 'acceptance_unknown',
      phase: wanted === DESKTOP_TRANSPORT ? 'dispatching' : id === '' ? 'creating' : 'resuming',
      code: 'dispatching',
      message:
        wanted === DESKTOP_TRANSPORT
          ? '请求正在核对固定的桌面窗口并派发；在收到 UIA Send 结果前状态保持未知。'
          : '请求正在建立 ACP 会话并派发；在收到 prompt 受理证据前状态保持未知。',
      requested: { ...defaultRequested(), ...(requested ?? {}) },
      effective: defaultEffective(),
      confirmed: defaultEffective(),
      configOptions: [],
      permissions: [],
      permissionPending: false,
      title: String(title ?? ''),
      reply: null,
      wakeState: 'none',
      wakeTries: 0,
      wakeFailureCount: 0,
      wakeAgent: String(wakeAgent ?? '').trim(),
      wakeDeliveredVia: '',
      lastInterrupt: null,
      ack: '',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    this.state.jobs[jobId] = job
    if (lockKey !== '') {
      if (!this.state.owners[lockKey]) this.state.owners[lockKey] = String(agentId)
      this.state.locks[lockKey] = jobId
    }
    this.save()
    this.traceIsolation('dispatch', jobId)
    return { job }
  }

  /**
   * ACP jobs that still hold the shared agy process. Terminal and cancelled
   * jobs are not counted; desktop jobs are pinned to one window and never are.
   */
  activeAcpJobCount() {
    let count = 0
    for (const job of Object.values(this.state?.jobs ?? {})) {
      if (!job || typeof job !== 'object') continue
      if (job.transport === DESKTOP_TRANSPORT) continue
      if (TERMINAL_STATUSES.has(job.status) || job.status === 'cancelled') continue
      count += 1
    }
    return count
  }

  /** Job currently holding this ACP session, or null. */
  jobForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    for (const job of Object.values(this.state?.jobs ?? {})) {
      if (!job || job.conversationId !== sessionId) continue
      if (TERMINAL_STATUSES.has(job.status) || job.status === 'cancelled') continue
      return job
    }
    return null
  }

  jobByPermissionId(permissionId) {
    for (const job of Object.values(this.state?.jobs ?? {})) {
      if (job?.pendingPermission?.permissionId === permissionId) return job
    }
    return null
  }

  /**
   * Auto-approval record for one job (0.6.2).
   *
   * The sidebar permission panel can widen a single decision into "same kind for this job"
   * or "everything in this session". The kinds list lives on the job that was
   * decided; the `all` flag is session-scoped, so it is resolved by scanning the
   * non-terminal jobs that share this conversationId. Both stay on job records inside
   * state.json - never in the global plugin config.
   */
  permissionAutoFor(job) {
    const own = job?.permissionAuto && typeof job.permissionAuto === 'object' ? job.permissionAuto : null
    const kinds = own && Array.isArray(own.kinds) ? own.kinds.filter((item) => typeof item === 'string' && item !== '') : []
    let all = own?.all === true
    if (!all && job?.conversationId) {
      for (const other of Object.values(this.state?.jobs ?? {})) {
        if (!other || other.conversationId !== job.conversationId) continue
        if (TERMINAL_STATUSES.has(other.status) || other.status === 'cancelled') continue
        if (other.permissionAuto?.all === true) {
          all = true
          break
        }
      }
    }
    return { all, kinds: [...new Set(kinds)] }
  }

  /** Widen the current job's auto-approval scope after a human decision. */
  extendPermissionAuto(job, { scope, kind }) {
    if (!job) return
    const current = job.permissionAuto && typeof job.permissionAuto === 'object'
      ? job.permissionAuto
      : { all: false, kinds: [] }
    const kinds = Array.isArray(current.kinds) ? [...current.kinds] : []
    if (scope === 'all') {
      job.permissionAuto = { all: true, kinds }
    } else if (scope === 'kind') {
      const value = typeof kind === 'string' ? kind : ''
      if (value !== '' && !kinds.includes(value)) kinds.push(value)
      job.permissionAuto = { all: current.all === true, kinds }
    }
    job.permissionAutoAt = nowIso()
    this.save()
    this.trace(`permission-auto job=${job.jobId} scope=${scope} all=${job.permissionAuto.all === true} kinds=${JSON.stringify(job.permissionAuto.kinds ?? [])}`)
  }

  /**
   * Interactive permission queue (0.6.0). Only reachable when
   * permissionPolicy === 'ask'; every other policy is answered synchronously in
   * lib/acp.js, exactly like 0.5.7.
   */
  handlePermissionRequest(request) {
    const job = this.jobForSession(request.sessionId)
    if (!job) return Promise.resolve({ decision: 'rejected', optionId: '', decidedBy: 'no_job' })

    // 0.6.2: an auto-approval scope set from the dock answers new requests without
    // showing a card. Only `allow_once` (or the first allow*) is used, mirroring the
    // single-click "同意一次" path.
    const configAllowsAuto =
      this.config.permissionPolicy === 'ask' &&
      this.config.permissionAuto !== false
    const auto = configAllowsAuto ? this.permissionAutoFor(job) : { all: false, kinds: [] }
    const requestKind = String(request.kind ?? '')
    if (auto.all || auto.kinds.includes(requestKind)) {
      const options = Array.isArray(request.options) ? request.options : []
      const allow =
        options.find((item) => item?.kind === 'allow_once' && typeof item.optionId === 'string' && item.optionId !== '') ??
        null
      if (allow) {
        const permissionId = `perm-${randomUUID()}`
        job.lastPermission = {
          permissionId,
          title: String(request.title ?? ''),
          decision: 'approved',
          decidedBy: 'auto',
          optionId: String(allow.optionId),
          decidedAt: nowIso(),
        }
        this.save()
        this.auditPermission({
          permissionId,
          jobId: job.jobId,
          ownerAgentId: String(job.ownerAgentId ?? ''),
          conversationId: String(job.conversationId ?? ''),
          sessionId: String(request.sessionId ?? job.conversationId ?? ''),
          title: String(request.title ?? ''),
          decision: 'approved',
          decidedBy: 'auto',
          optionId: String(allow.optionId),
          scope: auto.all ? 'all' : 'kind',
          callerAgentId: '',
        })
        this.trace(`permission-pending-auto job=${job.jobId} permissionId=${permissionId} kind=${JSON.stringify(requestKind)} optionId=${allow.optionId}`)
        return Promise.resolve({ decision: 'approved', optionId: String(allow.optionId), decidedBy: 'auto' })
      }
    }
    if (job.pendingPermission) {
      this.finishPermission(job.pendingPermission.permissionId, {
        decision: 'cancelled',
        optionId: '',
        decidedBy: 'superseded',
      })
    }
    const permissionId = `perm-${randomUUID()}`
    const timeoutMs = Number(this.config.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS_DEFAULT)
    const nowMs = Date.now()
    job.pendingPermission = {
      permissionId,
      jobId: job.jobId,
      sessionId: request.sessionId,
      toolCallId: String(request.toolCallId ?? ''),
      title: String(request.title ?? ''),
      kind: String(request.kind ?? ''),
      options: Array.isArray(request.options)
        ? request.options
            .slice(0, 8)
            .filter((item) => item && typeof item.optionId === 'string' && item.optionId !== '')
            .map((item) => ({ optionId: item.optionId, kind: String(item.kind ?? ''), name: String(item.name ?? '') }))
        : [],
      requestedAt: nowMs,
      expiresAt: timeoutMs > 0 ? nowMs + timeoutMs : 0,
      ...(hasPermissionDetail(request.detail) ? { detail: sanitizePermissionDetail(request.detail) } : {}),
    }
    job.permissionPending = true
    this.save()
    this.trace(
      `permission-pending job=${job.jobId} permissionId=${permissionId} toolCallId=${job.pendingPermission.toolCallId} title=${JSON.stringify(job.pendingPermission.title)} timeoutMs=${timeoutMs}`,
    )
    return new Promise((resolve) => {
      const entry = { job, resolve, timer: null }
      this.permissionWaiters.set(permissionId, entry)
      if (timeoutMs > 0) {
        entry.timer = setTimeout(
          () => this.finishPermission(permissionId, { decision: 'rejected', optionId: '', decidedBy: 'timeout' }),
          timeoutMs,
        )
        entry.timer.unref?.()
      }
    })
  }

  /** Resolve one pending permission exactly once (panel / timeout / cancel / restart). */
  finishPermission(permissionId, { decision, optionId = '', decidedBy = 'panel', scope = 'once', callerAgentId = '' }) {
    const entry = this.permissionWaiters.get(permissionId)
    if (entry?.timer) clearTimeout(entry.timer)
    this.permissionWaiters.delete(permissionId)
    const job = entry?.job ?? this.jobByPermissionId(permissionId)
    const pending = job?.pendingPermission?.permissionId === permissionId ? job.pendingPermission : null
    if (job && pending) {
      job.pendingPermission = null
      job.permissionPending = false
      job.lastPermission = {
        permissionId,
        title: pending.title,
        decision,
        decidedBy,
        optionId: String(optionId ?? ''),
        decidedAt: nowIso(),
      }
      this.save()
    }
    this.auditPermission({
      permissionId,
      jobId: job?.jobId ?? '',
      ownerAgentId: String(job?.ownerAgentId ?? ''),
      conversationId: String(job?.conversationId ?? ''),
      sessionId: pending?.sessionId ?? job?.conversationId ?? '',
      title: pending?.title ?? '',
      decision,
      decidedBy,
      optionId: String(optionId ?? ''),
      // 0.6.5: the audit line must say how far the grant reached (once/kind/all)
      // and who asked for it. The panel path has no caller identity, so the field
      // is written as an explicit empty string instead of being omitted.
      scope: scope === 'kind' || scope === 'all' ? scope : 'once',
      callerAgentId: String(callerAgentId ?? ''),
    })
    if (entry) entry.resolve({ decision, optionId: String(optionId ?? ''), decidedBy })
    return Boolean(entry)
  }

  /** Human decision entry point (panel RPC). Never reachable from the model. */
  decidePermission({ permissionId, decision, optionId, scope = 'once', decidedBy = 'panel', callerAgentId = '' } = {}) {
    const wanted = String(permissionId ?? '')
    const job = this.jobByPermissionId(wanted)
    if (!job || !this.permissionWaiters.has(wanted)) {
      return { ok: false, code: 'permission_not_pending', message: '该权限请求不存在或已结束（可能已超时/被取消）。' }
    }
    const pending = job.pendingPermission
    if (decision !== 'approved' && decision !== 'rejected') {
      return { ok: false, code: 'permission_decision_invalid', message: 'decision 只能是 approved 或 rejected。' }
    }
    if (scope !== 'once' && scope !== 'kind' && scope !== 'all') {
      return { ok: false, code: 'permission_scope_invalid', message: 'scope 只能是 once、kind 或 all。' }
    }
    let picked = ''
    if (decision === 'approved') {
      const allow =
        (optionId && pending.options.find((item) => item.optionId === optionId && item.kind.startsWith('allow'))) ||
        (!optionId && pending.options.find((item) => item.kind === 'allow_once'))
      if (!allow) {
        return {
          ok: false,
          code: 'permission_option_unavailable',
          message: 'agy 本次没有提供 allow_once 选项，不得降级为 allow_always。',
        }
      }
      picked = allow.optionId
    } else {
      const reject =
        (optionId && pending.options.find((item) => item.optionId === optionId && item.kind.startsWith('reject'))) ||
        pending.options.find((item) => item.kind === 'reject_once') ||
        pending.options.find((item) => item.kind.startsWith('reject'))
      picked = reject?.optionId ?? ''
    }
    const requestedKind = String(pending.kind ?? '')
    const source = decidedBy === 'native-approval' ? 'native-approval' : 'panel'
    this.finishPermission(wanted, { decision, optionId: picked, decidedBy: source, scope, callerAgentId })
    // "同意同类" / "同意所有" widen only future requests; the decision above is unchanged.
    if (decision === 'approved' && scope !== 'once') {
      this.extendPermissionAuto(job, { scope, kind: requestedKind })
    }
    return { ok: true, permissionId: wanted, decision, optionId: picked, scope }
  }

  /**
   * Read-only view for the agent tool and the panel (never a decision).
   *
   * 0.6.3: an empty/absent agentId means "all owners" (global pending). The
   * sidebar panel uses this so a card is still shown when no DSH session is
   * selected; every item carries the owning DSH agent id and its ACP
   * conversationId so the card can name both.
   */
  listPermissions(agentId) {
    const owner = String(agentId ?? '')
    const scoped = owner !== ''
    const pending = []
    const recent = []
    for (const job of Object.values(this.state?.jobs ?? {})) {
      if (!job) continue
      if (scoped && job.ownerAgentId !== owner) continue
      // review R4: a job that already ended cannot own a live pending request.
      // Ignoring terminal jobs keeps a stale record from being shown (and later
      // "decided") after the turn it belonged to is over.
      const ended = TERMINAL_STATUSES.has(job.status) || job.status === 'cancelled'
      if (!ended && job.pendingPermission) {
        pending.push({
          ...job.pendingPermission,
          ownerAgentId: String(job.ownerAgentId ?? ''),
          conversationId: String(job.conversationId ?? ''),
          createdAt: job.pendingPermission.requestedAt ?? 0,
        })
      }
      if (job.lastPermission) recent.push({ ...job.lastPermission, jobId: job.jobId })
    }
    pending.sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0))
    recent.sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt)))
    return { pending, recent: recent.slice(0, 5) }
  }

  /** Read-only auto-approval state for the sidebar permission panel (session scope). */
  permissionAutoState(sessionId) {
    const session = String(sessionId ?? '')
    const kinds = []
    let all = false
    for (const job of Object.values(this.state?.jobs ?? {})) {
      if (!job || job.conversationId !== session) continue
      if (TERMINAL_STATUSES.has(job.status) || job.status === 'cancelled') continue
      if (job.permissionAuto?.all === true) all = true
      if (Array.isArray(job.permissionAuto?.kinds)) {
        for (const kind of job.permissionAuto.kinds) {
          if (typeof kind === 'string' && kind !== '' && !kinds.includes(kind)) kinds.push(kind)
        }
      }
    }
    return { all, kinds }
  }

  /**
   * Session-level auto-approval switch (sidebar permission panel, 0.6.2).
   *
   * Persisted on the job record of the owning session - never in the global
   * plugin config, so switching it on cannot silently change behaviour for any
   * other session or for a later process without a job.
   */
  setPermissionAuto({ agentId, sessionId, enabled } = {}) {
    const session = String(sessionId ?? '')
    const owner = String(agentId ?? '')
    if (session === '') return { ok: false, code: 'session_unknown', message: 'sessionId 不能为空。' }
    let job = null
    for (const candidate of Object.values(this.state?.jobs ?? {})) {
      if (!candidate || candidate.conversationId !== session) continue
      if (String(candidate.ownerAgentId ?? '') !== owner) continue
      if (TERMINAL_STATUSES.has(candidate.status) || candidate.status === 'cancelled') continue
      if (!job) job = candidate
    }
    if (!job) {
      return { ok: false, code: 'not_found', message: '当前会话没有进行中的 Antigravity job，无法切换自动审批。' }
    }
    if (enabled === true) {
      const current = job.permissionAuto && typeof job.permissionAuto === 'object'
        ? job.permissionAuto
        : { all: false, kinds: [] }
      job.permissionAuto = { all: true, kinds: Array.isArray(current.kinds) ? current.kinds : [] }
      job.permissionAutoAt = nowIso()
    } else {
      const now = nowIso()
      for (const candidate of Object.values(this.state?.jobs ?? {})) {
        if (!candidate || candidate.conversationId !== session) continue
        if (String(candidate.ownerAgentId ?? '') !== owner) continue
        if (candidate.permissionAuto) {
          candidate.permissionAuto = { all: false, kinds: [] }
          candidate.permissionAutoAt = now
        }
      }
      job.permissionAuto = { all: false, kinds: [] }
      job.permissionAutoAt = now
    }
    this.save()
    this.trace(`permission-auto-toggle job=${job.jobId} enabled=${enabled === true}`)
    return { ok: true, enabled: enabled === true, sessionId: session }
  }

  cancelPendingPermissions(decidedBy = 'cancelled') {
    for (const permissionId of [...this.permissionWaiters.keys()]) {
      this.finishPermission(permissionId, { decision: 'cancelled', optionId: '', decidedBy })
    }
  }

  /** Anything still pending on disk belongs to a previous process: cancel it. */
  cancelStalePermissions() {
    let changed = false
    for (const job of Object.values(this.state?.jobs ?? {})) {
      if (!job?.pendingPermission) continue
      job.lastPermission = {
        permissionId: job.pendingPermission.permissionId,
        title: job.pendingPermission.title,
        decision: 'cancelled',
        decidedBy: 'restart',
        optionId: '',
        decidedAt: nowIso(),
      }
      job.pendingPermission = null
      job.permissionPending = false
      changed = true
    }
    if (changed) this.save()
  }

  /** Append-only audit; rotated once it grows past 5 MB. */
  auditPermission(record) {
    try {
      const file = join(dirname(this.config.stateFile), PERMISSION_AUDIT_FILE)
      try {
        if (statSync(file).size > PERMISSION_AUDIT_MAX_BYTES) {
          renameSync(file, `${file}.${Date.now()}`)
        }
      } catch {
        // Missing file: nothing to rotate.
      }
      appendFileSync(file, `${JSON.stringify({ at: nowIso(), ...record })}\n`)
    } catch {
      // Auditing must never break a permission decision.
    }
  }

  /**
   * One line per dispatch so a log can tell layer A (same-process sessions,
   * `--process-per-session`) from layer B (separate agy data directories).
   */
  traceIsolation(event, jobId = '') {
    const iso = this.config?.isolation
    if (!iso || (iso.mode === 'inherit' && iso.processPerSession !== true)) return
    this.trace(
      `agy-isolation event=${event}${jobId ? ` job=${jobId}` : ''} mode=${iso.mode} key=${iso.key || '-'} dir=${
        iso.agyDataDir || '-'
      } fingerprint=${iso.fingerprint || '-'} processPerSession=${iso.processPerSession === true} limit=${
        iso.maxConcurrentPrompts ?? 0
      }`,
    )
  }

  attachConversation(job, conversationId) {
    if (!conversationId || job.conversationId === conversationId) return
    job.conversationId = conversationId
    job.targetKind = 'acp_session'
    if (!this.state.owners[conversationId]) this.state.owners[conversationId] = job.ownerAgentId
    const lock = this.state.locks[conversationId]
    if (!lock || lock === job.jobId) this.state.locks[conversationId] = job.jobId
  }

  releaseLock(job) {
    const key = job?.desktopLockKey || job?.conversationId
    if (!key) return
    if (this.state.locks[key] === job.jobId) delete this.state.locks[key]
  }

  /** The ACP prompt request was written to the child process. */
  markAccepted(job, result = {}) {
    if (!job || TERMINAL_STATUSES.has(job.status)) return job
    if (result.conversationId) this.attachConversation(job, result.conversationId)
    job.status = 'accepted'
    job.phase = 'prompting'
    job.code = String(result.code ?? '')
    job.message = String(result.message ?? 'ACP prompt 已发出，等待对应请求结束。')
    job.ack = String(result.ackEvidence ?? result.ack ?? '')
    job.updatedAt = nowIso()
    this.save()
    return job
  }

  /** The request may have been delivered; it is never retried automatically. */
  markAcceptanceUnknown(job, result = {}) {
    if (!job || TERMINAL_STATUSES.has(job.status)) return job
    if (result.conversationId) this.attachConversation(job, result.conversationId)
    job.status = 'acceptance_unknown'
    job.phase = 'idle'
    job.code = String(result.code ?? 'acceptance_unknown')
    job.message = String(
      result.message ??
        '无法证明 ACP prompt 已受理或已结束；为避免重复发送不会自动重试。请先确认 Antigravity 中是否出现该请求。',
    )
    if (result.effective?.model) job.effective = { ...job.effective, ...result.effective }
    if (Array.isArray(result.configOptions)) job.configOptions = result.configOptions
    job.updatedAt = nowIso()
    this.save()
    return job
  }

  markFailure(job, status, { code = 'failed', message = '', effective, configOptions } = {}) {
    if (!job) return job
    job.status = status
    job.phase = 'terminal'
    job.code = code
    job.message = message
    if (effective) job.effective = { ...job.effective, ...effective }
    if (Array.isArray(configOptions)) job.configOptions = configOptions
    delete job.permissionAuto
    job.updatedAt = nowIso()
    this.releaseLock(job)
    this.save()
    return job
  }

  finishReply(job, reply) {
    if (!job || TERMINAL_STATUSES.has(job.status)) return job
    job.status = 'replied'
    job.phase = 'terminal'
    job.code = ''
    job.message = ''
    delete job.permissionAuto
    job.reply = {
      text: reply.text,
      tools: Array.isArray(reply.tools) ? reply.tools.slice() : [],
      stopReason: reply.stopReason,
      permissions: Array.isArray(reply.permissions) ? reply.permissions.slice() : [],
      at: nowIso(),
    }
    job.permissions = job.reply.permissions
    if (!job.wakeState || job.wakeState === 'none') job.wakeState = 'pending'
    job.updatedAt = nowIso()
    this.releaseLock(job)
    this.save()
    return job
  }

  async messageFactory() {
    if (this._messageFactory) return this._messageFactory
    const injected = this.config.messageFactory
    if (typeof injected === 'function') {
      this._messageFactory = injected
      return injected
    }
    try {
      const module = await import('@deepseek-ai/dsh-llm')
      if (typeof module.createUserMessage === 'function') {
        this._messageFactory = module.createUserMessage
        return this._messageFactory
      }
    } catch {
      // The offline harness has no DSH node_modules. The local shape below is
      // the same frozen user message DSH accepts; production resolves the real
      // helper first.
    }
    this._messageFactory = ({ content, source }) =>
      Object.freeze({
        id: randomUUID(),
        role: 'user',
        content,
        source,
      })
    return this._messageFactory
  }

  recordPermission(job, event) {
    if (!job) return
    job.permissions = Array.isArray(job.permissions) ? job.permissions : []
    job.permissions.push(event)
    // Synchronous policies (reject / allow_once) never queue a request, but the
    // most recent decision must still be visible next to the job.
    if (String(event?.policy ?? '') !== 'ask') {
      job.lastPermission = {
        permissionId: '',
        title: String(event?.title ?? ''),
        decision: String(event?.decision ?? ''),
        decidedBy: String(event?.decidedBy || 'policy'),
        optionId: String(event?.optionId ?? ''),
        decidedAt: nowIso(),
      }
    }
    const label = event.title || event.kind || event.toolCallId || 'unknown tool'
    job.message = `Antigravity 请求权限：${label}；policy=${event.policy ?? 'reject'}，${event.decision}，optionId=${event.optionId ?? ''}。`
    this.trace(`permission job=${job.jobId} ${JSON.stringify(event)}`)
    job.updatedAt = nowIso()
    this.save()
  }

  /**
   * Record a complete config snapshot reported after dispatch (notification or
   * prompt result). This is the actual value and must not be overwritten by a
   * stale pre-dispatch cache.
   */
  applyActualConfig(job, options, source) {
    if (!job || !Array.isArray(options) || options.length === 0) return false
    job.configOptions = summarizeOptions(options)
    job.effective = {
      ...job.effective,
      ...effectiveFromOptions(options),
      source,
      verified: false,
    }
    job.updatedAt = nowIso()
    this.save()
    return true
  }

  async applyRequestedConfig(session, requested) {
    let options = Array.isArray(session.configOptions) ? session.configOptions : []
    try {
      if (requested.profile) {
        throw Object.assign(new Error('ACP 通道没有 profile 配置项；没有派发。'), {
          code: 'unsupported_capability',
          phase: 'before_write',
        })
      }
      const modelOption = pickModelOption(options)
      const thoughtOption = pickThoughtOption(options)
      if (requested.model && !modelOption) {
        throw Object.assign(
          new Error(`Antigravity 没有返回 model 配置项，不能选择模型“${requested.model}”；没有派发。`),
          { code: 'unsupported_capability', phase: 'before_write' },
        )
      }
      if (requested.effort && !thoughtOption) {
        throw Object.assign(
          new Error(`Antigravity 没有返回 thought 配置项，不能选择思考强度“${requested.effort}”；没有派发。`),
          { code: 'unsupported_capability', phase: 'before_write' },
        )
      }

      let effective = effectiveFromOptions(options)
      if (requested.model) {
        const value = resolveConfigValue(modelOption, requested.model)
        const result = await this.backend.setConfigOption(session.sessionId, modelOption.id, value)
        if (!Array.isArray(result?.configOptions) || result.configOptions.length === 0) {
          throw Object.assign(
            new Error(`ACP 的 set_config_option 没有返回完整 configOptions，不能确认模型 ${value}；已停止派发。`),
            {
              code: 'config_incomplete',
              phase: 'before_write',
              configOptions: summarizeOptions(options),
            },
          )
        }
        options = result.configOptions
        session.configOptions = options
        const after = pickModelOption(options)
        if (!after || after.currentValue !== value) {
          throw Object.assign(
            new Error(`ACP 没有确认模型 ${modelOption.id}=${value}；已停止派发。`),
            {
              code: 'config_not_applied',
              phase: 'before_write',
              configOptions: summarizeOptions(options),
            },
          )
        }
        effective = {
          ...effectiveFromOptions(options),
          source: 'acp_set_config_option',
          verified: true,
        }
      }
      if (requested.effort) {
        const currentThought = pickThoughtOption(options)
        if (!currentThought) {
          throw Object.assign(new Error('ACP 更新配置后不再返回 thought 选项；没有派发。'), {
            code: 'config_not_applied',
            phase: 'before_write',
            configOptions: summarizeOptions(options),
          })
        }
        const value = resolveConfigValue(currentThought, requested.effort)
        const result = await this.backend.setConfigOption(session.sessionId, currentThought.id, value)
        if (!Array.isArray(result?.configOptions) || result.configOptions.length === 0) {
          throw Object.assign(
            new Error(`ACP 的 set_config_option 没有返回完整 configOptions，不能确认思考强度 ${value}；已停止派发。`),
            {
              code: 'config_incomplete',
              phase: 'before_write',
              configOptions: summarizeOptions(options),
            },
          )
        }
        options = result.configOptions
        session.configOptions = options
        const after = pickThoughtOption(options)
        if (!after || after.currentValue !== value) {
          throw Object.assign(
            new Error(`ACP 没有确认思考强度 ${currentThought.id}=${value}；已停止派发。`),
            {
              code: 'config_not_applied',
              phase: 'before_write',
              configOptions: summarizeOptions(options),
            },
          )
        }
        effective = {
          ...effectiveFromOptions(options),
          source: 'acp_set_config_option',
          verified: true,
        }
      }
      return {
        effective,
        confirmed: { ...effective },
        configOptions: summarizeOptions(options),
      }
    } catch (error) {
      // A later option can fail after an earlier one was applied. Prefer the
      // service's complete snapshot on the error (AcpError.data.configOptions)
      // over the older pre-dispatch cache.
      const snapshot = errorConfigSnapshot(error) ?? summarizeOptions(options)
      session.configOptions = snapshot
      error.configOptions = snapshot
      throw error
    }
  }

  /**
   * Perform the one prompt this job stands for. `dispatch` returns once the
   * prompt request is on the wire; completion is handled by the ACP promise.
   */
  isDispatchAborted(job) {
    return Boolean(this.closed || !job || TERMINAL_STATUSES.has(job.status) || job.cancelRequested === true)
  }

  stopAbortedDispatch(job) {
    if (this.closed || !job || TERMINAL_STATUSES.has(job.status)) return job
    return this.markFailure(job, 'not_sent', {
      code: 'cancelled',
      message: '任务在派发前已取消，不会再发送 prompt。',
    })
  }

  async dispatch(job, { message, requested, attachments = [], cwd }) {
    if (job?.transport === DESKTOP_TRANSPORT) {
      // The desktop channel owns its own pre-write checks, the single UIA Send
      // and the observation loop; results come back through the same helpers.
      try {
        return await this.desktop.dispatch(job, { message, requested })
      } catch (error) {
        const beforeWrite = error?.phase === 'before_write' || error?.phase === 'rejected'
        if (beforeWrite) {
          // Nothing reached the app: terminal not_sent, safe to retry explicitly.
          const code = error?.code ?? 'desktop_not_sent'
          const message = error?.message ?? String(error)
          job.lastInterrupt = makeInterrupt('before_write', code, message)
          this.markFailure(job, 'not_sent', { code, message })
          throw error
        }
        // Something may have reached the app: keep it queryable, never resend.
        const code = error?.code ?? 'desktop_acceptance_unknown'
        const message = error?.message ?? String(error)
        job.lastInterrupt = makeInterrupt('after_write', code, message)
        this.markAcceptanceUnknown(job, { code, message })
        return job
      }
    }
    let session = null
    try {
      cwd = canonicalWorkspace(job.workspaceRoot || cwd)
      if (job.workspaceRoot && cwd !== job.workspaceRoot) assertWorkspaceBinding(job.workspaceRoot, cwd)
      if (job.kind !== 'create') assertWorkspaceBinding(this.state.workspaces[job.conversationId], cwd)
      job.workspaceRoot = cwd
      if (job.kind === 'create') {
        job.phase = 'creating'
        this.save()
        session = await this.backend.createSession({ cwd })
        if (this.isDispatchAborted(job)) return this.stopAbortedDispatch(job)
        if (!session?.sessionId) {
          throw Object.assign(new Error('ACP session/new 没有返回 sessionId；没有派发。'), {
            code: 'session_create_failed',
            phase: 'before_write',
          })
        }
        this.attachConversation(job, session.sessionId)
        this.state.workspaces[session.sessionId] = cwd
      } else {
        job.phase = 'resuming'
        this.save()
        session = await this.backend.resumeSession({ sessionId: job.conversationId, cwd })
        if (this.isDispatchAborted(job)) return this.stopAbortedDispatch(job)
        if (!session?.sessionId) {
          // The backend already distinguishes restore_unsupported /
          // restore_failed / unknown_session when it throws; this only covers a
          // backend that returns an empty session instead of throwing.
          throw Object.assign(new Error(`无法恢复 ACP 会话 ${job.conversationId}（后端没有返回 sessionId）；没有派发。`), {
            code: 'restore_failed',
            phase: 'before_write',
          })
        }
      }

      job.phase = 'configuring'
      this.save()
      const applied = await this.applyRequestedConfig(session, requested)
      if (this.isDispatchAborted(job)) return this.stopAbortedDispatch(job)
      job.effective = applied.effective
      job.confirmed = applied.confirmed
      job.configOptions = applied.configOptions

      // Build the complete prompt (including attachments) before committing
      // the in-flight intent. A job that cannot persist its target and
      // "prompting" phase must not write session/prompt at all.
      const prompt = [{ type: 'text', text: message }]
      if (attachments.length > 0) {
        try {
          // Tool callers pass already-inspected descriptors. The Web Host passes
          // absolute host paths from DSH receipts; inspect those against the
          // negotiated prompt capabilities before reading any bytes.
          const promptCaps =
            typeof attachments[0] === 'string'
              ? (await this.backend.capabilities())?.promptCapabilities ?? {}
              : null
          if (this.isDispatchAborted(job)) return this.stopAbortedDispatch(job)
          const descriptors =
            typeof attachments[0] === 'string'
              ? inspectAttachments(attachments, promptCaps, this.config)
              : attachments
          prompt.push(...readAttachmentBlocks(descriptors, this.config))
        } catch (error) {
          error.phase = error.phase ?? 'before_write'
          throw error
        }
      }
      job.phase = 'prompting'
      if (!this.save()) {
        throw Object.assign(
          new Error(`状态文件无法写入，ACP prompt 未发送：${this.config.stateFile}`),
          { code: 'state_write_failed', phase: 'before_write' },
        )
      }

      let promptPromise
      try {
        promptPromise = this.backend.promptSession({
          sessionId: job.conversationId,
          prompt,
          onPermission: (event) => this.recordPermission(job, event),
          onConfigUpdate: (options) =>
            this.applyActualConfig(job, options, 'acp_config_notification'),
          onToolEvent: (event) => this.recordActivity(job, event),
          ...(this.config.thoughtSummary === false ? {} : { onThought: (event) => this.recordThought(job, event) }),
        })
      } catch (error) {
        throw error
      }
      this.activePrompts.set(job.jobId, { promise: promptPromise, sessionId: job.conversationId })
      this.markAccepted(job, {
        ackEvidence: 'acp_session_prompt',
        message: 'ACP prompt 请求已写入本机 agy acp 子进程，等待对应的 session/prompt 结束。',
      })
      promptPromise.then(
        (result) => this.completeJob(job, result),
        (error) => this.failJob(job, error),
      )
      return job
    } catch (error) {
      const snapshot =
        errorConfigSnapshot(error) ??
        (session ? summarizeOptions(session.configOptions) : null)
      if (snapshot) {
        job.configOptions = snapshot
        job.effective = {
          ...job.effective,
          ...effectiveFromOptions(snapshot),
          source: 'acp_error_snapshot',
          verified: false,
        }
        error.configOptions = snapshot
      }
      this.failJob(job, error)
      return job
    }
  }

  completeJob(job, result) {
    this.activePrompts.delete(job?.jobId)
    // review R4: a pending permission belongs to the turn that asked for it. Once
    // the prompt ends, answer it as cancelled immediately (audited, lastPermission
    // recorded) instead of letting the ACP client wait for the 120s timeout.
    if (job?.pendingPermission?.permissionId) {
      this.finishPermission(job.pendingPermission.permissionId, {
        decision: 'cancelled',
        optionId: '',
        decidedBy: 'turn_end',
      })
    }
    if (!job || TERMINAL_STATUSES.has(job.status)) {
      if (job?.permissionAuto) {
        delete job.permissionAuto
        this.save()
      }
      return job
    }
    const permissions = Array.isArray(result?.permissions) ? result.permissions : job.permissions
    job.permissions = permissions
    const stopReason = String(result?.stopReason ?? '')
    job.stopReason = stopReason
    // The prompt result may carry the complete post-prompt configuration; it is
    // newer than the pre-dispatch confirmation and must be the reported actual.
    this.applyActualConfig(job, result?.configOptions, 'acp_prompt_result')
    const text = typeof result?.text === 'string' ? result.text : ''
    if (stopReason === 'end_turn' && text.trim() !== '') {
      this.finishReply(job, {
        text,
        tools: result.tools,
        stopReason,
        permissions,
      })
      void this.maybeWake(job).catch((error) => {
        this.logger?.warn?.(`antigravity-bridge: wake failed: ${error?.message ?? error}`)
      })
      return job
    }
    if (stopReason === 'end_turn') {
      return this.markFailure(job, 'failed', {
        code: 'empty_reply',
        message: 'ACP prompt 以 end_turn 结束，但没有可交付的 assistant 文本；没有唤醒。',
        configOptions: job.configOptions,
      })
    }
    if (stopReason === 'refusal') {
      const denied = permissions.length > 0
      return this.markFailure(job, 'failed', {
        code: denied ? 'permission_denied' : 'refusal',
        message: denied
          ? 'ACP prompt 因权限请求未获授权而拒绝；桥没有自动批准，也没有唤醒。'
          : 'ACP prompt 以 refusal 结束；没有唤醒。',
        configOptions: job.configOptions,
      })
    }
    if (stopReason === 'max_tokens') {
      return this.markFailure(job, 'failed', {
        code: 'truncated',
        message: 'ACP prompt 以 max_tokens 结束，内容可能被截断；不当作最终回复，也不唤醒。',
        configOptions: job.configOptions,
      })
    }
    if (stopReason === 'cancelled') {
      return this.markFailure(job, 'failed', {
        code: 'cancelled',
        message: 'ACP prompt 被取消；没有唤醒。',
        configOptions: job.configOptions,
      })
    }
    return this.markFailure(job, 'failed', {
      code: `stop_${stopReason || 'unknown'}`,
      message: `ACP prompt 以未支持的 stopReason“${stopReason || '空'}”结束；没有唤醒。`,
      configOptions: job.configOptions,
    })
  }

  failJob(job, error) {
    this.activePrompts.delete(job?.jobId)
    if (!job || TERMINAL_STATUSES.has(job.status)) return job
    const code = String(error?.code ?? 'acp_error')
    const message = String(error?.message ?? error)
    const snapshot = errorConfigSnapshot(error)
    if (snapshot) this.applyActualConfig(job, snapshot, 'acp_error_snapshot')
    if (error?.phase === 'before_write' || error?.phase === 'rejected') {
      job.lastInterrupt = makeInterrupt('before_write', code, message)
      return this.markFailure(job, 'not_sent', {
        code,
        message: `请求没有派发：${message}`,
        configOptions: snapshot ?? job.configOptions,
      })
    }
    job.lastInterrupt = makeInterrupt('after_write', code, message)
    return this.markAcceptanceUnknown(job, {
      code: 'acceptance_unknown',
      message: `ACP prompt 的结果不明，不会自动重发：${message}`,
      effective: job.effective,
      configOptions: snapshot ?? job.configOptions,
    })
  }

  // 仅保留最近 20 条，超限时最旧条目被挤出（在途项也可能被挤出）；面板 status 原样显示 ACP 英文值，本地化留待后续任务。
  recordActivity(job, event) {
    if (!job) return
    const normalized = normalizeActivityEvent(event)
    if (!normalized) return
    if (!Array.isArray(job.activity)) job.activity = []
    if (normalized.toolCallId !== '') {
      const index = job.activity.findIndex((e) => e.toolCallId === normalized.toolCallId)
      if (index >= 0) {
        const prev = job.activity[index]
        job.activity[index] = {
          toolCallId: normalized.toolCallId,
          kind: normalized.kind !== 'unknown' ? normalized.kind : prev.kind,
          title: normalized.title || prev.title,
          status: normalized.status || prev.status,
        }
      } else {
        job.activity.push(normalized)
        if (job.activity.length > MAX_ACTIVITY_PER_JOB) {
          job.activity = job.activity.slice(-MAX_ACTIVITY_PER_JOB)
        }
      }
    } else {
      job.activity.push(normalized)
      if (job.activity.length > MAX_ACTIVITY_PER_JOB) {
        job.activity = job.activity.slice(-MAX_ACTIVITY_PER_JOB)
      }
    }
    try {
      this.save()
    } catch {
      // Keep existing save tolerance; never throw from diagnostic activity hook.
    }
  }

  recordThought(job, event) {
    if (!job || this.config?.thoughtSummary === false) return
    const text = String(event?.text ?? event?.summary ?? '').trim().slice(0, MAX_THOUGHT_CHARS)
    if (text === '') return
    if (!Array.isArray(job.thoughts)) job.thoughts = []
    const last = job.thoughts[job.thoughts.length - 1]
    if (last && last.text === text) return
    job.thoughts.push({ text })
    if (job.thoughts.length > MAX_THOUGHTS_PER_JOB) {
      job.thoughts = job.thoughts.slice(-MAX_THOUGHTS_PER_JOB)
    }
    try {
      this.save()
    } catch {
      // Keep existing save tolerance; never throw from diagnostic thought hook.
    }
  }

  view(job) {
    const isDesktop = job.transport === DESKTOP_TRANSPORT
    const acpId = typeof job.conversationId === 'string' ? job.conversationId : ''
    const desktopId = typeof job.desktopConversationId === 'string' ? job.desktopConversationId : ''
    const lastInterrupt = normalizeInterrupt(job.lastInterrupt)
    const wakeFailureCount = Number(job.wakeFailureCount ?? 0)
    return {
      jobId: String(job.jobId ?? ''),
      workspaceRoot: String(job.workspaceRoot ?? ''),
      clientRequestId: String(job.clientRequestId ?? ''),
      transport: isDesktop ? DESKTOP_TRANSPORT : 'acp',
      conversationId: isDesktop ? '' : acpId,
      sessionId: isDesktop ? '' : acpId,
      desktopConversationId: desktopId,
      targetKind: isDesktop ? 'desktop_window' : 'acp_session',
      permissionPending: job.permissionPending === true,
      pendingPermission: job.pendingPermission ? { ...job.pendingPermission, options: (job.pendingPermission.options ?? []).map((item) => ({ ...item })) } : null,
      lastPermission: job.lastPermission ? { ...job.lastPermission } : null,
      status: String(job.status ?? 'failed'),
      code: String(job.code ?? ''),
      message: String(job.message ?? ''),
      reply: typeof job.reply?.text === 'string' ? job.reply.text : '',
      tools: Array.isArray(job.reply?.tools) ? job.reply.tools : [],
      permissions: Array.isArray(job.permissions) ? job.permissions : [],
      activity: activityOf(job).map((e) => ({ ...e })),
      thoughts: thoughtOf(job).map((e) => ({ text: String(e?.text ?? '') })),
      wakeState: String(job.wakeState ?? 'none'),
      wakeAgent: String(job.wakeAgent ?? ''),
      wakeDeliveredVia: String(job.wakeDeliveredVia ?? ''),
      stopReason: String(job.stopReason ?? ''),
      cancelRequested: job.cancelRequested === true,
      runStatus: String(job.status ?? 'failed'),
      requested: requestedOf(job),
      effective: { ...defaultEffective(), ...(job.effective ?? {}) },
      confirmed: { ...defaultEffective(), ...(job.confirmed ?? {}) },
      configOptions: Array.isArray(job.configOptions) ? job.configOptions : [],
      fileMode: fileModeOf(requestedOf(job)),
      title: String(job.title ?? ''),
      ack: String(job.ack ?? ''),
      createdAt: String(job.createdAt ?? ''),
      updatedAt: String(job.updatedAt ?? ''),
      ...(lastInterrupt ? { lastInterrupt } : {}),
      ...(wakeFailureCount > 0 ? { wakeFailureCount } : {}),
      ...(Number(job.wakeAttempts ?? 0) > 0 ? { wakeAttempts: Number(job.wakeAttempts ?? 0) } : {}),
      ...(job.pendingWake
        ? {
            pendingWake: {
              jobId: String(job.pendingWake.jobId ?? job.jobId ?? ''),
              attempts: Number(job.pendingWake.attempts ?? 0),
              nextAt: Number(job.pendingWake.nextAt ?? 0),
              lastError: String(job.pendingWake.lastError ?? ''),
              gaveUp: job.pendingWake.gaveUp === true,
            },
          }
        : {}),
    }
  }

  wakeText(job) {
    const tools = job.reply?.tools?.length ? `\n（本轮工具：${job.reply.tools.join('、')}）` : ''
    const label = job.title ? `「${job.title}」` : ''
    const target =
      job.transport === DESKTOP_TRANSPORT
        ? `桌面会话 ${job.desktopConversationId || job.desktopLockKey || job.targetKey || '（固定窗口）'}`
        : `ACP 会话 ${job.conversationId}`
    return (
      `[Antigravity 回复] job ${job.jobId} · ${target}${label} 已完成并回复：\n\n` +
      clampText(job.reply?.text ?? '', this.config.maxReplyChars) +
      tools
    )
  }

  wakeSignal() {
    return this.wakeAbort.signal
  }

  async resolveWakeAgent(job, live) {
    const targetName = String(job?.wakeAgent ?? '').trim()
    if (targetName === '') {
      return { agent: live, targetId: '', via: 'followup', subagents: null }
    }
    const signal = this.wakeSignal()
    const subagents = typeof this.ctx?.get === 'function' ? this.ctx.get('subagents') : this.ctx?.subagents
    if (subagents && typeof subagents.resolveName === 'function' && typeof subagents.sendMessage === 'function') {
      try {
        const targetId = await subagents.resolveName(live, targetName, signal)
        if (targetId) {
          return { agent: live, targetId: String(targetId), via: 'subagents', subagents }
        }
      } catch (error) {
        if (error?.name === 'AbortError' || signal.aborted) {
          return { agent: live, targetId: '', via: 'aborted', subagents: null }
        }
        this.trace(
          `wake-resolve-failed job=${job.jobId} wakeAgent=${targetName} error=${error?.code ?? error?.message ?? error}`,
        )
      }
    }
    const fallbackAgent = this.agentOf(targetName) || live
    return { agent: fallbackAgent, targetId: '', via: 'followup', subagents: null }
  }

  /**
   * Deliver one wake through the owning Agent or configured AgentTeams member.
   * A reply stays readable with the job id even when the session is gone.
   */
  /**
   * 0.6.2: bounded wake retry. `wakeOnce` keeps the 0.5.7 delivery semantics
   * byte-for-byte; this wrapper only decides whether a failed attempt may be
   * replayed later with the already-received reply text.
   */
  async maybeWake(job) {
    if (job.pendingWake && Number(job.pendingWake.nextAt ?? 0) > Date.now()) {
      this.trace(`wake-retry-wait job=${job.jobId} nextAt=${job.pendingWake.nextAt}`)
      return false
    }
    const attemptsBefore = Number(job.pendingWake?.attempts ?? job.wakeAttempts ?? 0)
    const delivered = await this.wakeOnce(job)
    const realFailure = this.realWakeFailureJobs.delete(job.jobId)
    if (delivered) {
      if (attemptsBefore > 0) {
        job.wakeAttempts = attemptsBefore
        job.wakeDeliveredVia = 'retry'
        job.updatedAt = nowIso()
        this.trace(`wake-retried job=${job.jobId} attempts=${attemptsBefore} via=${job.wakeDeliveredVia}`)
      }
      if (job.pendingWake) {
        job.pendingWake = null
        this.save()
      }
      return true
    }
    // A failure that left the wake non-terminal may be retried: the reply is
    // already cached, so a retry only re-delivers text (never a prompt).
    // Only real delivery failures consume the retry budget; structural skips
    // (autoWake=false, owner not yet restored, active waiter) must not.
    const failedBeforeSend = job.wakeState === 'pending' && Number(job.wakeFailureCount ?? 0) > 0
    const unknownOutcome = job.wakeState === 'delivery_unknown'
    if (!this.closed && realFailure && (failedBeforeSend || unknownOutcome)) {
      this.scheduleWakeRetry(job, job.wakeLastError ?? job.lastInterrupt?.message ?? job.lastInterrupt?.code ?? 'wake_failed')
    }
    return false
  }

  /**
   * Persist a retryable wake failure. Backoff is 5s → 20s → 60s; after the
   * third retry the job stops in wakeState='failed' with the original
   * lastInterrupt untouched.
   */
  scheduleWakeRetry(job, reason) {
    const structuralReasons = new Set(['auto_wake_disabled', 'owner_missing', 'waiter_active', 'closed'])
    if (
      this.closed ||
      !this.config.autoWake ||
      this.waiterCount(job.jobId) > 0 ||
      !this.agentOf(job.ownerAgentId) ||
      structuralReasons.has(String(reason ?? ''))
    ) {
      this.trace(`wake-retry-skipped job=${job.jobId} reason=${String(reason ?? 'structural')}`)
      return null
    }
    const attempts = Number(job.pendingWake?.attempts ?? job.wakeAttempts ?? 0) + 1
    const lastError = String(reason ?? 'wake_failed').slice(0, 200)
    job.wakeAttempts = Math.min(attempts, WAKE_RETRY_MAX)
    if (attempts > WAKE_RETRY_MAX) {
      job.wakeState = 'failed'
      job.pendingWake = { jobId: job.jobId, attempts: WAKE_RETRY_MAX, nextAt: 0, lastError, gaveUp: true }
      job.updatedAt = nowIso()
      this.save()
      this.trace(`wake-retry-exhausted job=${job.jobId} attempts=${attempts} error=${lastError}`)
      return job.pendingWake
    }
    job.wakeState = 'pending'
    job.pendingWake = {
      jobId: job.jobId,
      attempts,
      nextAt: Date.now() + WAKE_RETRY_DELAYS[attempts - 1],
      lastError,
    }
    job.updatedAt = nowIso()
    this.save()
    this.trace(`wake-retry-scheduled job=${job.jobId} attempts=${attempts} nextAt=${job.pendingWake.nextAt} error=${lastError}`)
    return job.pendingWake
  }

  async wakeOnce(job) {
    if (this.closed) return false
    if (!this.config.autoWake) return false
    if (job.status !== 'replied') return false
    if (this.waiterCount(job.jobId) > 0) return false
    // Only a persisted pending wake may start. A concurrent caller therefore
    // sees "delivering" and leaves the single delivery to its owner.
    if (job.wakeState !== 'pending') {
      this.trace(`wake-rejected job=${job.jobId} state=${job.wakeState} reason=already_triggered`)
      return false
    }
    if (this.waking.has(job.jobId)) return false
    this.realWakeFailureJobs.delete(job.jobId)
    this.waking.add(job.jobId)
    try {
      job.wakeState = 'delivering'
      job.updatedAt = nowIso()
      // The delivery checkpoint must be durable before followup. Otherwise a
      // restart would read an older "pending" state and wake the same DSH
      // session twice after this process already delivered once.
      if (!this.save()) {
        job.wakeState = 'pending'
        job.updatedAt = nowIso()
        this.trace(`wake-checkpoint-failed job=${job.jobId} agent=${job.ownerAgentId}`)
        return false
      }
      const live = this.agentOf(job.ownerAgentId)
      if (!live) {
        job.wakeState = 'pending'
        job.wakeTries = Number(job.wakeTries ?? 0) + 1
        job.updatedAt = nowIso()
        if (job.wakeTries >= WAKE_AGENT_MISS_LIMIT) {
          job.wakeState = 'failed'
          job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
          job.wakeLastError = 'agent_not_live'
          job.lastInterrupt = makeInterrupt(
            'before_write',
            'AGY_WAKE_AGENT_NOT_LIVE',
            `owner agent ${String(job.ownerAgentId || '').slice(0, 64)} not live after ${job.wakeTries} polls`,
          )
          this.realWakeFailureJobs.add(job.jobId)
          this.trace(`wake-give-up job=${job.jobId} agent=${job.ownerAgentId} tries=${job.wakeTries} reason=agent_not_live`)
          this.save()
          return false
        }
        this.save()
        if (job.wakeTries % 15 === 1) {
          this.trace(`wake-pending job=${job.jobId} agent=${job.ownerAgentId} tries=${job.wakeTries}`)
        }
        return false
      }
      const target = await this.resolveWakeAgent(job, live)
      if (target.via === 'aborted' || this.wakeSignal().aborted) {
        this.trace(`wake-abandoned job=${job.jobId} reason=signal_aborted`)
        return false
      }
      if (!this.stillOwns(job)) {
        this.trace(`wake-abandoned job=${job.jobId} reason=disposed_after_resolve`)
        return false
      }
      const text = this.wakeText(job)
      if (target.via === 'subagents') {
        try {
          await target.subagents.sendMessage(live, target.targetId, [{ type: 'text', text }], { signal: this.wakeSignal() })
          job.wakeDeliveredVia = 'subagents'
        } catch (error) {
          if (error?.name === 'AbortError' || this.wakeSignal().aborted) {
            this.trace(`wake-abandoned job=${job.jobId} reason=signal_aborted`)
            return false
          }
          job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
          // DSH sendMessage uses steer inbox acceptance semantics: errors outside the
          // pre-acceptance refusal allowlist may occur after queuing (no fallback).
          // 投递结果未知时会重投，最多 3 次、可能重复唤醒同一回复；绝不重发 ACP prompt、绝不重跑 job。
          const errCode = typeof error?.code === 'string' ? error.code : ''
          let fallbackAgent = null
          if (errCode === 'UNAUTHORIZED') {
            if (String(live?.id ?? '') === String(target.targetId ?? '')) {
              fallbackAgent = live
            } else {
              job.wakeState = 'delivery_unknown'
              job.wakeTries = Number(job.wakeTries ?? 0) + 1
              job.updatedAt = nowIso()
              this.save()
              this.realWakeFailureJobs.add(job.jobId)
              this.trace(`wake-forbidden job=${job.jobId} target=${target.targetId} reason=cross_tree_or_unknown_id`)
              return false
            }
          } else if (!WAKE_FALLBACK_CODES.has(errCode)) {
            job.wakeState = 'delivery_unknown'
            job.wakeTries = Number(job.wakeTries ?? 0) + 1
            job.wakeLastError = errCode || String(error?.message ?? 'unknown')
            job.updatedAt = nowIso()
            this.save()
            this.realWakeFailureJobs.add(job.jobId)
            this.trace(`wake-unknown job=${job.jobId} target=${target.targetId} code=${errCode || 'unknown'}`)
            return false
          } else {
            fallbackAgent = this.agentOf(target.targetId) || this.agentOf(job.wakeAgent) || live
          }
          this.trace(
            `wake-subagents-failed job=${job.jobId} target=${target.targetId} error=${error?.code ?? error?.message ?? error}`,
          )
          let createUserMessage
          try {
            createUserMessage = await this.messageFactory()
          } catch (factoryErr) {
            if (!this.stillOwns(job)) {
              this.trace(`wake-abandoned job=${job.jobId} error=${factoryErr?.message ?? factoryErr}`)
              return false
            }
            job.wakeState = 'pending'
            job.wakeTries = Number(job.wakeTries ?? 0) + 1
            job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
            job.wakeLastError = String(factoryErr?.code ?? factoryErr?.message ?? factoryErr ?? 'factory_failed')
            job.updatedAt = nowIso()
            this.save()
            this.realWakeFailureJobs.add(job.jobId)
            this.trace(`wake-factory-failed job=${job.jobId} error=${factoryErr?.message ?? factoryErr}`)
            return false
          }
          if (!this.stillOwns(job)) {
            this.trace(`wake-abandoned job=${job.jobId} reason=disposed_before_fallback_followup`)
            return false
          }
          let fallbackMessage
          try {
            fallbackMessage = createUserMessage({
              content: [{ type: 'text', text }],
              source: { kind: 'user' },
            })
          } catch (msgErr) {
            if (!this.stillOwns(job)) {
              this.trace(`wake-abandoned job=${job.jobId} error=${msgErr?.message ?? msgErr}`)
              return false
            }
            job.wakeState = 'pending'
            job.wakeTries = Number(job.wakeTries ?? 0) + 1
            job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
            job.wakeLastError = String(msgErr?.code ?? msgErr?.message ?? msgErr ?? 'message_failed')
            job.updatedAt = nowIso()
            this.save()
            this.realWakeFailureJobs.add(job.jobId)
            this.trace(`wake-message-failed job=${job.jobId} error=${msgErr?.message ?? msgErr}`)
            return false
          }
          if (!this.stillOwns(job)) {
            this.trace(`wake-abandoned job=${job.jobId} reason=disposed_before_fallback_followup`)
            return false
          }
          try {
            fallbackAgent.followup(fallbackMessage)
            job.wakeDeliveredVia = 'followup'
          } catch (followupErr) {
            job.wakeState = 'delivery_unknown'
            job.wakeTries = Number(job.wakeTries ?? 0) + 1
            job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
            job.wakeLastError = String(followupErr?.code ?? followupErr?.message ?? followupErr ?? 'unknown')
            job.updatedAt = nowIso()
            this.save()
            this.realWakeFailureJobs.add(job.jobId)
            this.trace(`wake-unknown job=${job.jobId} agent=${job.wakeAgent || job.ownerAgentId} error=${followupErr?.message ?? followupErr}`)
            return false
          }
        }
      } else {
        let createUserMessage
        try {
          createUserMessage = await this.messageFactory()
        } catch (error) {
          if (!this.stillOwns(job)) {
            // The instance went away while the factory was pending. Leave the
            // durable "delivering" checkpoint untouched: it must never become an
            // auto-retryable "pending" wake from a dead instance.
            this.trace(`wake-abandoned job=${job.jobId} error=${error?.message ?? error}`)
            return false
          }
          job.wakeState = 'pending'
          job.wakeTries = Number(job.wakeTries ?? 0) + 1
          job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
          job.wakeLastError = String(error?.code ?? error?.message ?? error ?? 'factory_failed')
          job.updatedAt = nowIso()
          this.save()
          this.realWakeFailureJobs.add(job.jobId)
          this.trace(`wake-factory-failed job=${job.jobId} error=${error?.message ?? error}`)
          return false
        }
        if (!this.stillOwns(job)) {
          // Re-checked after the await and before any message is built: a
          // disposed/replaced instance must not deliver, and must not rewrite a
          // "delivering" checkpoint into something a restart would retry.
          this.trace(`wake-abandoned job=${job.jobId} reason=disposed_after_factory`)
          return false
        }
        let message
        try {
          message = createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'user' },
          })
        } catch (error) {
          if (!this.stillOwns(job)) {
            this.trace(`wake-abandoned job=${job.jobId} error=${error?.message ?? error}`)
            return false
          }
          job.wakeState = 'pending'
          job.wakeTries = Number(job.wakeTries ?? 0) + 1
          job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
          job.wakeLastError = String(error?.code ?? error?.message ?? error ?? 'message_failed')
          job.updatedAt = nowIso()
          this.save()
          this.realWakeFailureJobs.add(job.jobId)
          this.trace(`wake-message-failed job=${job.jobId} error=${error?.message ?? error}`)
          return false
        }
        if (!this.stillOwns(job)) {
          this.trace(`wake-abandoned job=${job.jobId} reason=disposed_before_followup`)
          return false
        }
        try {
          target.agent.followup(message)
          job.wakeDeliveredVia = 'followup'
        } catch (error) {
          // followup may have queued the message before throwing. Retrying could
          // wake the same session twice, so leave the outcome explicitly unknown.
          job.wakeState = 'delivery_unknown'
          job.wakeTries = Number(job.wakeTries ?? 0) + 1
          job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
          job.wakeLastError = String(error?.code ?? error?.message ?? error ?? 'unknown')
          job.updatedAt = nowIso()
          this.save()
          this.realWakeFailureJobs.add(job.jobId)
          this.trace(`wake-unknown job=${job.jobId} agent=${job.ownerAgentId} error=${error?.message ?? error}`)
          return false
        }
      }
      job.wakeState = 'delivered'
      job.updatedAt = nowIso()
      // followup has already happened. If the delivered marker cannot be
      // persisted, keep the durable "delivering" checkpoint as the recovery
      // signal and never retry: restart maps it to delivery_unknown.
      if (!this.save()) {
        job.wakeState = 'delivery_unknown'
        job.wakeFailureCount = Number(job.wakeFailureCount ?? 0) + 1
        job.updatedAt = nowIso()
        this.trace(`wake-delivered-persist-failed job=${job.jobId} agent=${job.ownerAgentId}`)
      }
      return true
    } finally {
      this.waking.delete(job.jobId)
    }
  }

  /** Count waiters per job so one waiter leaving cannot suppress another. */
  beginWaiter(jobId) {
    const key = String(jobId)
    this.waiters.set(key, (this.waiters.get(key) ?? 0) + 1)
  }

  endWaiter(jobId) {
    const key = String(jobId)
    const count = this.waiters.get(key) ?? 0
    if (count <= 1) this.waiters.delete(key)
    else this.waiters.set(key, count - 1)
  }

  waiterCount(jobId) {
    return this.waiters.get(String(jobId)) ?? 0
  }

  /**
   * ACP sends session/cancel and waits for the actual stopReason. Desktop has no
   * verified Stop control, so cancel only stops local observation: the app may
   * still be generating and this is reported as such.
   */
  async cancelJob(job, { timeoutMs = 10000 } = {}) {
    if (!job) return { job, cancelSent: false, settled: false }
    if (TERMINAL_STATUSES.has(job.status)) {
      if (job.permissionAuto) {
        delete job.permissionAuto
        this.save()
      }
      return { job, cancelSent: false, settled: true }
    }
    // A cancelled job must never leave a card waiting for a human answer.
    if (job.pendingPermission?.permissionId) {
      this.finishPermission(job.pendingPermission.permissionId, {
        decision: 'cancelled',
        optionId: '',
        decidedBy: 'cancel',
      })
    }
    const active = this.activePrompts.get(job.jobId)
    if (!active) {
      if (
        job.transport === DESKTOP_TRANSPORT &&
        !this.desktop?.controllers?.has(job.jobId) &&
        (job.status === 'acceptance_unknown' || job.status === 'accepted' || job.status === 'prompting')
      ) {
        const releaseNote = '只解除桥侧占用，不代表应用侧没收到该轮，请人工确认'
        job.status = 'cancelled'
        job.phase = 'cancelled'
        job.code = 'desktop_released_by_user'
        job.message = releaseNote
        delete job.permissionAuto
        job.detail = {
          ...(job.detail && typeof job.detail === 'object' ? job.detail : {}),
          releaseNote,
        }
        job.updatedAt = nowIso()
        this.releaseLock(job)
        this.save()
        return {
          job,
          cancelSent: false,
          released: true,
          settled: true,
          stopControl: 'unavailable',
          message: releaseNote,
        }
      }
      const inFlightPhase = ['creating', 'resuming', 'configuring', 'prompting', 'dispatching'].includes(job.phase)
      const wakeInFlight =
        this.waking.has(job.jobId) || job.wakeState === 'delivering' || job.wakeState === 'pending'
      if (
        job.transport !== DESKTOP_TRANSPORT &&
        job.status === 'acceptance_unknown' &&
        !inFlightPhase &&
        !wakeInFlight
      ) {
        const releaseNote = '只解除桥侧占用，不代表对端未执行，请人工确认'
        job.status = 'failed'
        job.phase = 'terminal'
        job.code = 'acp_released_by_user'
        job.message = releaseNote
        delete job.permissionAuto
        job.detail = {
          ...(job.detail && typeof job.detail === 'object' ? job.detail : {}),
          releaseNote,
        }
        job.updatedAt = nowIso()
        this.releaseLock(job)
        this.save()
        return {
          job,
          cancelSent: false,
          released: true,
          settled: true,
          message: releaseNote,
        }
      }
      return {
        job,
        cancelSent: false,
        settled: false,
        stopControl: job.transport === DESKTOP_TRANSPORT ? 'unavailable' : undefined,
        error: {
          code: 'not_cancellable',
          message:
            job.transport === DESKTOP_TRANSPORT
              ? '这个桌面 job 当前没有在途观察，无法停止本地轮询。'
              : '这个 job 当前没有在途 ACP prompt，无法发送 session/cancel。',
        },
      }
    }
    job.cancelRequested = true
    job.message =
      job.transport === DESKTOP_TRANSPORT
        ? '已停止本地观察；桌面驱动没有经过验证的 Stop 控件，应用端生成可能仍在继续。'
        : '已发送 session/cancel；等待 ACP 返回实际 stopReason。'
    job.updatedAt = nowIso()
    this.save()
    if (job.transport === DESKTOP_TRANSPORT) {
      this.desktop.cancel(job)
      const settledDesktop = await Promise.race([
        active.promise.then(
          () => true,
          () => true,
        ),
        sleep(Math.max(100, Number(timeoutMs) || 10000)).then(() => false),
      ])
      return { job, cancelSent: false, stopControl: 'unavailable', settled: settledDesktop }
    }
    try {
      this.backend.cancelSession(job.conversationId)
    } catch (error) {
      return {
        job,
        cancelSent: false,
        settled: false,
        error: {
          code: 'cancel_failed',
          message: `发送 session/cancel 失败：${error?.message ?? error}`,
        },
      }
    }
    const settled = await Promise.race([
      active.promise.then(
        () => true,
        () => true,
      ),
      sleep(Math.max(100, Number(timeoutMs) || 10000)).then(() => false),
    ])
    return { job, cancelSent: true, settled }
  }

  /** Blocking wait; a timeout leaves the job and its cached state untouched. */
  async waitFor(job, { timeoutMs = 180000, signal, onPendingPermission } = {}) {
    this.beginWaiter(job.jobId)
    const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 1000)
    const triedPermissions = new Set()
    let approvalLine = ''
    try {
      for (;;) {
        if (job.status === 'replied') {
          if (job.wakeState !== 'delivered') {
            job.wakeState = 'suppressed'
            job.updatedAt = nowIso()
            this.save()
          }
          return { timedOut: false, replied: true, ...(approvalLine ? { approvalLine } : {}) }
        }
        if (TERMINAL_STATUSES.has(job.status)) {
          return { timedOut: false, ...(approvalLine ? { approvalLine } : {}) }
        }
        const pending = typeof onPendingPermission === 'function' ? this.view(job)?.pendingPermission ?? null : null
        if (pending && pending.permissionId && !triedPermissions.has(pending.permissionId)) {
          triedPermissions.add(pending.permissionId)
          const line = await onPendingPermission(pending)
          if (typeof line === 'string' && line !== '') approvalLine = line
          continue
        }
        if (Date.now() >= deadline) {
          return { timedOut: true, ...(approvalLine ? { approvalLine } : {}) }
        }
        const pollMs = typeof onPendingPermission === 'function'
          ? Math.min(this.config.waitPollMs, 1000)
          : this.config.waitPollMs
        try {
          await sleep(Math.min(pollMs, Math.max(50, deadline - Date.now())), signal)
        } catch {
          return { timedOut: false, interrupted: true, ...(approvalLine ? { approvalLine } : {}) }
        }
      }
    } finally {
      this.endWaiter(job.jobId)
    }
  }

  /** Non-blocking read. It never starts a backend call. */
  readJob(job) {
    return this.view(job)
  }

  listJobs(agentId, limit = 10) {
    return this.jobs(agentId)
      .slice(0, Math.max(1, Math.min(50, limit)))
      .map((job) => {
        const isDesktop = job.transport === DESKTOP_TRANSPORT
        const lastInterrupt = normalizeInterrupt(job.lastInterrupt)
        const wakeFailureCount = Number(job.wakeFailureCount ?? 0)
        return {
          jobId: String(job.jobId ?? ''),
          clientRequestId: String(job.clientRequestId ?? ''),
          transport: isDesktop ? DESKTOP_TRANSPORT : 'acp',
          conversationId: isDesktop ? '' : typeof job.conversationId === 'string' ? job.conversationId : '',
          sessionId: isDesktop ? '' : typeof job.conversationId === 'string' ? job.conversationId : '',
          desktopConversationId: isDesktop ? String(job.desktopConversationId ?? '') : '',
          targetKind: isDesktop ? 'desktop_window' : 'acp_session',
          title: String(job.title ?? ''),
          status: String(job.status ?? 'failed'),
          code: String(job.code ?? ''),
          wakeState: String(job.wakeState ?? 'none'),
          createdAt: String(job.createdAt ?? ''),
          updatedAt: String(job.updatedAt ?? ''),
          ...(lastInterrupt ? { lastInterrupt } : {}),
          ...(wakeFailureCount > 0 ? { wakeFailureCount } : {}),
      ...(Number(job.wakeAttempts ?? 0) > 0 ? { wakeAttempts: Number(job.wakeAttempts ?? 0) } : {}),
      ...(job.pendingWake
        ? {
            pendingWake: {
              jobId: String(job.pendingWake.jobId ?? job.jobId ?? ''),
              attempts: Number(job.pendingWake.attempts ?? 0),
              nextAt: Number(job.pendingWake.nextAt ?? 0),
              lastError: String(job.pendingWake.lastError ?? ''),
              gaveUp: job.pendingWake.gaveUp === true,
            },
          }
        : {}),
          ...(job.pendingPermission
            ? {
                pendingPermission: {
                  permissionId: String(job.pendingPermission.permissionId ?? ''),
                  title: String(job.pendingPermission.title ?? ''),
                  toolCallId: String(job.pendingPermission.toolCallId ?? ''),
                  kind: String(job.pendingPermission.kind ?? ''),
                  requestedAt: Number(job.pendingPermission.requestedAt ?? 0),
                  expiresAt: Number(job.pendingPermission.expiresAt ?? 0),
                },
              }
            : {}),
          ...(job.lastPermission
            ? {
                lastPermission: {
                  permissionId: String(job.lastPermission.permissionId ?? ''),
                  title: String(job.lastPermission.title ?? ''),
                  decision: String(job.lastPermission.decision ?? ''),
                  decidedBy: String(job.lastPermission.decidedBy ?? ''),
                  optionId: String(job.lastPermission.optionId ?? ''),
                  decidedAt: String(job.lastPermission.decidedAt ?? ''),
                },
              }
            : {}),
        }
      })
  }

  /**
   * Wake pending replies. Desktop rounds own their observation loop, so this
   * pass only re-delivers completed replies (never polls the app itself).
   */
  async tick() {
    if (this.ticking) return
    this.ticking = true
    try {
      for (const job of Object.values(this.state.jobs)) {
        if (!job || typeof job !== 'object') continue
        if (job.status !== 'replied') continue
        // Only a job that still owes a wake needs a pass. Terminal wake states
        // (delivered / suppressed / failed) used to be re-examined every pollMs
        // and produced one `wake-rejected … already_triggered` trace line each,
        // which was the bulk of the ~34 MB/h log growth.
        if (job.wakeState !== 'pending') continue
        await this.maybeWake(job)
      }
    } catch (error) {
      this.logger?.warn?.(`antigravity-bridge: watcher pass failed: ${error?.message ?? error}`)
    } finally {
      this.ticking = false
    }
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), this.config.pollMs)
    this.timer.unref?.()
    this.scheduleIsolationGc()
  }

  /**
   * Data-directory GC: once 60s after start, then every 6h. Timers are
   * unref'd so they never keep the host alive, and dispose() clears them.
   */
  scheduleIsolationGc() {
    const retain = this.config?.isolation?.gcRetain ?? 0
    if (retain <= 0 || this.isolationTimer) return
    this.isolationTimer = setTimeout(() => {
      this.isolationTimer = null
      this.runIsolationGc()
      if (this.closed || (this.config?.isolation?.gcRetain ?? 0) <= 0) return
      if (this.isolationTimer) return
      this.isolationTimer = setInterval(() => this.runIsolationGc(), AGY_DATA_GC_INTERVAL_MS)
      this.isolationTimer.unref?.()
    }, AGY_DATA_GC_FIRST_DELAY_MS)
    this.isolationTimer.unref?.()
  }

  /**
   * Remove stale managed agy data directories. Never runs while a job is alive
   * or while agy workers cannot be attributed to a directory.
   */
  runIsolationGc(now = Date.now()) {
    const iso = this.config?.isolation
    if (this.closed || !iso || !(iso.gcRetain > 0)) return { removed: [], skipped: [] }
    if (this.activeAcpJobCount() > 0) {
      this.trace('agy-data-gc-skip reason=job-active')
      return { removed: [], skipped: [{ reason: 'job-active' }] }
    }
    if (iso.processPerSession === true) {
      this.trace('agy-data-gc-skip reason=process-per-session')
      return { removed: [], skipped: [{ reason: 'process-per-session' }] }
    }
    const outcome = gcAgyDataDirs({
      stateFile: this.config.stateFile,
      retain: iso.gcRetain,
      keepDir: iso.agyDataDir,
      now,
    })
    iso.lastGc = { at: nowIso(), removed: outcome.removed.length }
    iso.managedDirCount = countManagedAgyDataDirs(this.config.stateFile)
    this.trace(
      `agy-data-gc removed=${outcome.removed.length ? outcome.removed.join(',') : '-'} skipped=${
        outcome.skipped.length
      } retain=${iso.gcRetain}`,
    )
    return outcome
  }

  /**
   * Probe Antigravity CLI authentication status on-demand without reading any
   * credential files or starting persistent polling.
   */
  async cliAuthStatus() {
    if (this.closed) return { ok: false, status: 'unknown', code: 'bridge_closed', authMethods: [] }
    const installation = this.config.cliProbe ? await this.config.cliProbe(this.config) : await probeCli(this.config)
    if (installation.installation !== 'available') return { ...installation, ok: false, status: 'unknown', authMethods: [] }
    try { loginArgs(this.config) } catch (error) { return { ...installation, ok: false, status: 'unknown', code: error.code, message: `CLI 数据目录未配置或不可用，无法确认可写性；不会使用默认账户目录。${error.message}`, authMethods: [] } }
    const useInjected = this.config.backend !== undefined
    const client = useInjected ? this.backend : acpBackend(this.config, {})
    let authMethods = []
    try {
      const caps = await client.ready()
      authMethods = Array.isArray(caps?.authMethods) ? caps.authMethods : []
      // agy 1.5.14 advertises the SAME authentication menu AND accepts
      // session/new for both known-login and empty data. Neither proves auth.
      // A protocol backend may provide a separately verified status operation;
      // the official current backend does not, so remain honest and unknown.
      if (typeof client.authStatus === 'function') {
        const verified = await client.authStatus()
        if (verified?.status === 'loggedin' || verified?.status === 'unauthenticated') return { ...installation, ...verified, authMethods }
      }
      if (typeof client.createSession === 'function') await client.createSession({ cwd: this.config.cwd })
      return { ...installation, ok: true, status: 'unknown', code: 'auth_status_unknown', authMethods, message: 'CLI 可用；当前协议不能可靠区分已登录与未登录。请在登录终端完成授权后自行确认，静默检测不发送模型请求。' }
    } catch (error) {
      const required = error?.data?.rpcCode === -32000 && /authenticat(?:ion|e).*required|not authenticated|not logged in|unauthenticated/i.test(error.message || '')
      const denied = /access is denied|permission denied/i.test(error?.message || '')
      return { ...installation, installation: denied ? 'unusable' : installation.installation, ok: false, status: required ? 'unauthenticated' : 'unknown', code: denied ? 'cli_data_unavailable' : error?.code || 'auth_probe_failed', message: denied ? 'CLI 数据目录不可写（installation_id / Access is denied）；请检查桥配置的数据目录权限。' : required ? 'Antigravity CLI 需要登录。' : '无法通过 ACP session/new 确认登录状态。', authMethods }
    } finally {
      if (!useInjected) { try { client.close?.() } catch {} }
    }
  }

  async cliLogin() {
    if (this.closed) return { ok: false, status: 'unknown', flow: 'none', code: 'bridge_closed' }
    const probe = await this.cliAuthStatus()
    if (probe.installation !== 'available') return { ...probe, flow: 'none' }
    if (probe.status === 'loggedin') return { ...probe, flow: 'already_logged_in', message: 'Antigravity CLI 已登录。' }
    if (probe.status === 'unauthenticated' && probe.authMethods?.length) {
      const client = this.config.backend !== undefined ? this.backend : acpBackend(this.config, {})
      try {
        await client.ready()
        await client.authenticate(probe.authMethods[0].id)
        const recheck = await this.cliAuthStatus()
        if (recheck.status === 'loggedin') return { ...recheck, flow: 'acp_authenticate', message: '已通过官方 ACP 认证完成登录。' }
      } catch {} finally { if (this.config.backend === undefined) client.close?.() }
    }
    try {
      const args = loginArgs(this.config)
      const terminal = await (this.config.cliLoginLauncher || launchLoginTerminal)({ executable: this.config.agyExecutable, args, cwd: this.config.cwd })
      return { ok: true, installation: 'available', status: 'unknown', flow: 'terminal', terminalPid: terminal?.pid, message: '已打开可见终端运行 agy acp --login（沿用桥的数据目录）。请完成后点击“刷新登录状态”。' }
    } catch (error) {
      return { ok: false, status: 'unknown', flow: 'terminal', code: error?.code || 'cli_login_spawn_failed', message: error?.message || '无法打开登录终端。' }
    }
  }
  dispose() {
    if (!this.closed) {
      let dirty = false
      for (const job of Object.values(this.state?.jobs ?? {})) {
        if (!job || typeof job !== 'object' || TERMINAL_STATUSES.has(job.status) || job.status === 'cancelled') continue
        if (['creating', 'resuming', 'configuring', 'reserving'].includes(job.phase)) {
          job.status = 'not_sent'
          job.phase = 'terminal'
          job.code = 'dispatch_interrupted_before_prompt'
          job.message = '桥在派发前关闭/重载；请求没有发送，可安全重试。'
          job.lastInterrupt = makeInterrupt('before_write', 'bridge_disposed', job.message)
          job.updatedAt = nowIso()
          this.releaseLock(job)
          dirty = true
        } else {
          job.status = 'failed'
          job.phase = 'terminal'
          job.code = 'bridge_disposed'
          job.message = '桥在任务运行中或未确认状态下关闭/重载；无法证明对端是否已执行，不会自动重发，请人工核对后再决定是否重试。'
          job.lastInterrupt = makeInterrupt('after_write', 'bridge_disposed', job.message)
          job.updatedAt = nowIso()
          this.releaseLock(job)
          dirty = true
        }
      }
      if (dirty) this.save()
    }
    // Invalidate this instance before tearing down channels: a late observation
    // must not commit, release a lock or wake after dispose.
    this.closed = true
    try {
      this.wakeAbort?.abort()
    } catch {}
    try {
      this.desktop?.stop()
    } catch {
      // Stopping observation is best-effort; the closed flag is the guard.
    }
    this.cancelPendingPermissions('shutdown')
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.isolationTimer) {
      clearTimeout(this.isolationTimer)
      clearInterval(this.isolationTimer)
      this.isolationTimer = null
    }
    try {
      this.backend.close?.()
    } catch {
      // The child may already be gone.
    }
  }
}

export { attachmentInfo }