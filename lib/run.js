/** Tool-facing orchestration for `antigravity_run` (headless one-shot).
 *
 * Responsibilities kept here (instead of `lib/headless.js`) so the runner stays a pure
 * "spawn + parse" unit that the offline gate can exercise with a fake agy:
 *   - parameter validation + clamps (message/timeout/cwd/add_dirs/schema),
 *   - the module-level concurrency ceiling (`headlessMaxConcurrent`, default 2),
 *   - `--dry-run` rendering (redacted argv + truncated stdin preview, no spawn),
 *   - optional `allow_resume` sandboxing (throw-away HOME copied from the agy data dir).
 */

import { existsSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import {
  HEADLESS_MAX_TIMEOUT_SEC,
  HEADLESS_MIN_TIMEOUT_SEC,
  headlessChildEnv,
  headlessError,
  redactArgv,
  redactValue,
} from './config-normalizer.js'
import { buildHeadlessArgv, materializeSchema, preflightDataDir, prepareResumeHome, runHeadlessOnce } from './headless.js'

export const MAX_MESSAGE_CHARS = 200_000
export const MAX_ADD_DIRS = 8
export const EFFORT_VALUES = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max'])
export const MODE_VALUES = Object.freeze(['accept-edits', 'auto', 'plan'])

let activeRuns = 0

/** Test-only introspection (the offline gate asserts the counter is released again). */
export function activeHeadlessRuns() {
  return activeRuns
}

function asBoolean(value, fallback = false, name = 'value') {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw headlessError('invalid_request', `${name} 必须是布尔值`)
  return value
}

function asAbsoluteDir(value, name) {
  const text = String(value ?? '').trim()
  if (!text) throw headlessError('invalid_request', `${name} 不能为空`)
  const abs = resolve(text)
  if (!isAbsolute(text)) throw headlessError('invalid_request', `${name} 必须是绝对路径：${text}`)
  if (!existsSync(abs) || !statSync(abs).isDirectory()) {
    throw headlessError('invalid_request', `${name} 不是已存在的目录：${abs}`)
  }
  return abs
}

/** Validates the raw tool arguments and returns the normalized run plan. */
export function normalizeRunParams(args = {}, config = {}) {
  const message = String(args.message ?? '')
  if (!message.trim()) throw headlessError('invalid_request', 'message 不能为空')
  if (message.length > MAX_MESSAGE_CHARS) {
    throw headlessError('invalid_request', `message 超过 ${MAX_MESSAGE_CHARS} 字符上限`)
  }
  const model = args.model === undefined || args.model === null ? '' : String(args.model).trim()
  const effort = args.effort === undefined || args.effort === null ? '' : String(args.effort).trim()
  if (effort && !EFFORT_VALUES.includes(effort)) {
    throw headlessError('invalid_request', `effort 只支持 ${EFFORT_VALUES.join('/')}`)
  }
  const mode = args.mode === undefined || args.mode === null ? '' : String(args.mode).trim()
  if (mode && !MODE_VALUES.includes(mode)) {
    throw headlessError('invalid_request', `mode 只支持 ${MODE_VALUES.join('/')}`)
  }
  const requested = args.timeout_sec === undefined || args.timeout_sec === null ? undefined : args.timeout_sec
  let timeoutSec = Number(config.timeoutSec ?? 300)
  if (requested !== undefined) {
    if (!Number.isInteger(requested) || requested < HEADLESS_MIN_TIMEOUT_SEC || requested > HEADLESS_MAX_TIMEOUT_SEC) {
      throw headlessError(
        'invalid_request',
        `timeout_sec 必须是 ${HEADLESS_MIN_TIMEOUT_SEC}..${HEADLESS_MAX_TIMEOUT_SEC} 的整数`,
      )
    }
    timeoutSec = requested
  }
  const cwd = args.cwd ? asAbsoluteDir(args.cwd, 'cwd') : ''
  const rawAddDirs = args.add_dirs === undefined || args.add_dirs === null ? [] : args.add_dirs
  if (!Array.isArray(rawAddDirs)) throw headlessError('invalid_request', 'add_dirs 必须是字符串数组')
  if (rawAddDirs.length > MAX_ADD_DIRS) throw headlessError('invalid_request', `add_dirs 最多 ${MAX_ADD_DIRS} 个`)
  const addDirs = rawAddDirs.map((entry, index) => asAbsoluteDir(entry, `add_dirs[${index}]`))
  const sandbox = asBoolean(args.sandbox, false, 'sandbox')
  const includeEvents = asBoolean(args.include_events, false, 'include_events')
  const dryRun = asBoolean(args.dry_run, false, 'dry_run')
  const allowResume = asBoolean(args.allow_resume, false, 'allow_resume')
  const conversationId = args.conversation_id === undefined || args.conversation_id === null
    ? ''
    : String(args.conversation_id).trim()
  if (allowResume && !conversationId) {
    throw headlessError('invalid_request', 'allow_resume=true 时必须提供 conversation_id（agy --conversation 是续写）')
  }
  if (!allowResume && conversationId) {
    throw headlessError('invalid_request', 'conversation_id 需要同时设置 allow_resume=true（本版不默认续写会话）')
  }
  return {
    message,
    model,
    effort,
    mode,
    timeoutSec,
    cwd,
    addDirs,
    sandbox,
    includeEvents,
    dryRun,
    allowResume,
    conversationId,
    schema: args.schema,
    schemaPath: args.schema_path ? String(args.schema_path) : '',
  }
}

function renderDryRun({ plan, argv, stdinPayload, dataDir, dropped, cwd }) {
  const lines = [
    'headless dry-run（未 spawn，以下仅为将要执行的命令）',
    `executable: ${plan.executable}`,
    `cwd: ${cwd || '(继承桥进程)'}`,
    `dataDir: ${dataDir}`,
    `transport: ${plan.transport}`,
    `timeout: ${plan.timeoutSec}s（桥侧硬杀 ${plan.timeoutSec + 5}s）`,
    `argv: ${JSON.stringify(redactArgv(argv))}`,
    `stdin: ${stdinPayload ? redactValue(stdinPayload.trim(), 200) : '(位置参数模式，不写 stdin)'}`,
  ]
  if (dropped.length) lines.push(`env 已过滤: ${dropped.join(', ')}`)
  return lines.join('\n')
}

/** Executes one headless turn with the tool-level contracts applied. */
export async function runHeadlessTool({ config, args, signal, logger }) {
  if (!config.enabled) {
    throw headlessError('AGY_HEADLESS_DISABLED', 'headless 已被配置关闭（headlessEnabled=false）')
  }
  const params = normalizeRunParams(args, config)
  if (activeRuns >= config.maxConcurrent) {
    const error = headlessError(
      'AGY_CONCURRENCY_LIMIT',
      `headless 并发已达上限 ${config.maxConcurrent}；本请求未派发，可安全重试。`,
    )
    error.details = { scope: 'headless', limit: config.maxConcurrent }
    throw error
  }
  const dataDir = preflightDataDir(config.dataDir)
  const schemaArtifact = materializeSchema({ schema: params.schema, schemaPath: params.schemaPath }, { stateDir: dirname(dataDir) })
  const { argv, stdinPayload, transport } = buildHeadlessArgv({
    message: params.message,
    model: params.model,
    effort: params.effort,
    mode: params.mode,
    sandbox: params.sandbox,
    addDirs: params.addDirs,
    schemaPath: schemaArtifact.path,
    timeoutSec: params.timeoutSec,
    conversationId: params.conversationId,
    printArgs: config.args,
  })
  const cwd = params.cwd || process.cwd()
  const { env, dropped } = headlessChildEnv()
  const plan = {
    argv,
    stdinPayload,
    transport,
    timeoutMs: params.timeoutSec * 1000,
    cwd,
    env,
    schema: params.schema ? Boolean(params.schema) || Boolean(params.schemaPath) : Boolean(params.schemaPath),
  }
  const resume = params.allowResume ? prepareResumeHome(dataDir) : null
  try {
    if (params.dryRun) {
      return {
        ok: true,
        markdown: renderDryRun({
          plan: { ...plan, executable: config.executable, timeoutSec: params.timeoutSec },
          argv,
          stdinPayload,
          dataDir,
          dropped,
          cwd,
        }),
        dryRun: true,
        argv: redactArgv(argv),
        stdinPreview: stdinPayload ? redactValue(stdinPayload.trim(), 200) : '',
        transport,
        timeoutSec: params.timeoutSec,
        dataDir,
        delivery: 'not_started',
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        eventCount: 0,
        events: [],
        truncated: false,
        code: '',
        sessionId: '',
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      }
    }
    activeRuns += 1
    try {
      const result = await runHeadlessOnce({
        config: { ...config, executable: config.executable },
        plan: { ...plan, home: resume?.home ?? '' },
        logger,
        signal,
      })
      const events = params.includeEvents ? result.events : []
      const markdown = result.ok
        ? String(result.markdown ?? '').trim() || '(agy 没有输出文本)'
        : `headless 失败：${result.code} — ${result.error}\n\nstderr: ${result.stderrTail || '(空)'}`
      return {
        ...result,
        events,
        markdown,
        dataDir,
        resumeCopied: resume?.copied ?? 0,
      }
    } finally {
      activeRuns -= 1
    }
  } finally {
    schemaArtifact.cleanup()
    resume?.cleanup()
  }
}