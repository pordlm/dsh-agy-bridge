/** Headless one-shot execution: `agy --print= … --output-format stream-json`.
 *
 * Contract (Neon §3 / REV2 §8.1 SOL-02, agy 1.5.14 实测):
 *   - argv 顶层绝不出现 `--gemini-dir` / `--app-data-dir` / `--process-per-session` / `--worker`
 *     以及 `--dangerously-skip-permissions`；
 *   - `--print-timeout` 必须带单位（`300s`），默认 300s、上限 1800s；
 *   - 提示二选一：位置参数（`--print=<message>`，短消息）或 `--input-format stream-json` 的
 *     stdin 单行 NDJSON（写完即 end，触发 EOF）；两者不得混用；
 *   - 结束判定唯一证据是 `result` 事件且 `subtype === 'success'`，其余一律 failed；
 *   - 不写 state、不建 job、不唤醒、不重试。
 */

import { spawn } from 'node:child_process'
import { existsSync, copyFileSync, mkdirSync, mkdtempSync, accessSync, constants as fsConstants, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  HEADLESS_KILL_GRACE_MS,
  defaultPrintDataDir,
  headlessChildEnv,
  headlessError,
  redactArgv,
} from './config-normalizer.js'

const MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const STDERR_TAIL_CHARS = 2000
const SHORT_MESSAGE_CHARS = 4000
const MAX_EVENT_SAMPLES = 20

const RESUME_COPY_PATTERN = /^(?:conversations?|sessions?|.*\.(?:db|sqlite|sqlite3)(?:-wal|-shm)?)$/i

function warn(logger, message) {
  try {
    logger?.warn?.(message)
  } catch {
    /* logging must never break a run */
  }
}

/** Decides positional vs stdin transport and builds the full argv (without the executable). */
export function buildHeadlessArgv({
  message,
  model = '',
  effort = '',
  mode = '',
  sandbox = false,
  addDirs = [],
  schemaPath = '',
  timeoutSec,
  conversationId = '',
  printArgs = [],
}) {
  const text = String(message ?? '')
  const positional = text.length <= SHORT_MESSAGE_CHARS && !/[\r\n"]/.test(text)
  const argv = [...printArgs]
  argv.push(positional ? `--print=${text}` : '--print=')
  if (!positional) argv.push('--input-format', 'stream-json')
  argv.push('--output-format', 'stream-json')
  if (model) argv.push('--model', String(model))
  if (effort) argv.push('--effort', String(effort))
  if (mode) argv.push('--mode', String(mode))
  if (sandbox) argv.push('--sandbox')
  if (conversationId) argv.push('--conversation', String(conversationId))
  for (const dir of addDirs) argv.push('--add-dir', String(dir))
  if (schemaPath) argv.push('--json-schema', String(schemaPath))
  argv.push(`--print-timeout=${Math.trunc(timeoutSec)}s`)
  const stdinPayload = positional ? '' : `${JSON.stringify(userMessageFrame(text))}\n`
  return { argv, stdinPayload, transport: positional ? 'positional' : 'stdin' }
}

/** The single NDJSON frame written to stdin for the stdin transport. */
export function userMessageFrame(message) {
  return { type: 'user', message: { role: 'user', content: [{ type: 'text', text: String(message ?? '') }] } }
}

/** Preflight: the agy print mode has no data-dir flag, so the default directory must already
 *  be writable or every run dies with `installation_id: Access is denied`. */
export function preflightDataDir(dataDir, { mkdir = true } = {}) {
  const dir = dataDir && String(dataDir).trim() ? String(dataDir).trim() : defaultPrintDataDir()
  if (!isAbsolute(dir)) {
    throw headlessError('AGY_HEADLESS_DATA_DIR_UNAVAILABLE', `agy 数据目录必须是绝对路径：${dir}`)
  }
  try {
    if (!existsSync(dir)) {
      if (!mkdir) throw new Error('missing')
      mkdirSync(dir, { recursive: true })
    }
    accessSync(dir, fsConstants.W_OK)
    const logDir = join(dir, 'log')
    if (!existsSync(logDir) && mkdir) mkdirSync(logDir, { recursive: true })
    if (existsSync(logDir)) accessSync(logDir, fsConstants.W_OK)
  } catch {
    throw headlessError(
      'AGY_HEADLESS_DATA_DIR_UNAVAILABLE',
      `agy 数据目录不可写：${dir}（顶层 print 命令没有 --gemini-dir，无法改目录；请设置可写的 HOME/USERPROFILE 或修正该目录 ACL）`,
    )
  }
  return dir
}

/** Copies only conversation data into a throw-away HOME so `--conversation` can resume
 *  without writing the shared agy state directory. Returns `{ home, cleanup }`. */
export function prepareResumeHome(dataDir) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-agy-headless-'))
  const target = join(root, '.gemini', 'antigravity-cli')
  mkdirSync(target, { recursive: true })
  let copied = 0
  try {
    for (const entry of readdirSync(dataDir)) {
      if (!RESUME_COPY_PATTERN.test(entry)) continue
      const from = join(dataDir, entry)
      let stat
      try {
        stat = statSync(from)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      copyFileSync(from, join(target, basename(entry)))
      copied += 1
    }
  } catch {
    /* a missing/broken source dir simply yields an empty copy */
  }
  return {
    home: root,
    copied,
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    },
  }
}

function tail(text, max = STDERR_TAIL_CHARS) {
  const value = String(text ?? '')
  return value.length <= max ? value : value.slice(value.length - max)
}

/** Streams NDJSON from `child.stdout`, collecting the pieces the tool contract exposes. */
export function createStreamCollector({ schema = null, maxOutputBytes = MAX_OUTPUT_BYTES } = {}) {
  const state = {
    buffer: '',
    rawBytes: 0,
    lines: 0,
    badLines: 0,
    truncated: false,
    tooLarge: false,
    resultEvent: null,
    assistantText: '',
    sessionId: '',
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    events: [],
    eventCount: 0,
  }
  const pushEvent = (event) => {
    state.eventCount += 1
    if (state.events.length < MAX_EVENT_SAMPLES) {
      state.events.push({
        type: String(event?.type ?? ''),
        subtype: String(event?.subtype ?? ''),
        at: Date.now(),
      })
    }
  }
  const absorb = (event) => {
    pushEvent(event)
    if (event?.session_id) state.sessionId = String(event.session_id)
    if (event?.usage && typeof event.usage === 'object') {
      state.usage = {
        inputTokens: Number(event.usage.input_tokens ?? 0) || 0,
        outputTokens: Number(event.usage.output_tokens ?? 0) || 0,
        totalTokens: Number(event.usage.total_tokens ?? 0) || 0,
      }
    }
    if (event?.type === 'assistant' && Array.isArray(event?.message?.content)) {
      for (const part of event.message.content) {
        if (part?.type === 'text' && typeof part.text === 'string') state.assistantText += part.text
      }
    }
    if (event?.type === 'result') state.resultEvent = event
  }
  const handleLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    state.lines += 1
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      state.badLines += 1
      return
    }
    absorb(parsed)
  }
  return {
    state,
    feed(chunk) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      state.rawBytes += buffer.length
      if (state.rawBytes > maxOutputBytes) state.truncated = true
      state.buffer += buffer.toString('utf8')
      // Guard against a single unbounded line (mock/agy could stream a multi-MB blob).
      while (true) {
        const index = state.buffer.indexOf('\n')
        if (index === -1) break
        if (index > MAX_LINE_BYTES) {
          state.tooLarge = true
          state.buffer = ''
          return
        }
        handleLine(state.buffer.slice(0, index))
        state.buffer = state.buffer.slice(index + 1)
      }
      if (state.buffer.length > MAX_LINE_BYTES) {
        state.tooLarge = true
        state.buffer = ''
      }
    },
    end() {
      if (state.buffer.trim()) handleLine(state.buffer)
      state.buffer = ''
      const event = state.resultEvent
      const ok = Boolean(event) && String(event?.subtype ?? '') === 'success'
      const rawResult = ok ? String(event?.result ?? '') : ''
      let result = rawResult
      let structured
      if (ok && schema && rawResult) {
        try {
          structured = JSON.parse(rawResult)
        } catch {
          structured = undefined
        }
      }
      const text = ok ? rawResult || state.assistantText : state.assistantText
      return {
        ok,
        subtype: String(event?.subtype ?? ''),
        hasResult: Boolean(event),
        result: result.slice(0, maxOutputBytes),
        structured,
        text: text.slice(0, maxOutputBytes),
        truncated: state.truncated || text.length > maxOutputBytes,
        sessionId: state.sessionId,
        usage: state.usage,
        eventCount: state.eventCount,
        events: state.events,
        badLines: state.badLines,
        tooLarge: state.tooLarge,
      }
    },
  }
}

/** Resolves the raw schema input into a temp file (inline object) or validates a path. */
export function materializeSchema({ schema, schemaPath }, { stateDir }) {
  if (schema && schemaPath) {
    throw headlessError('invalid_request', 'schema 与 schema_path 只能二选一')
  }
  if (!schema && !schemaPath) return { path: '', cleanup: () => {} }
  if (schemaPath) {
    const abs = resolve(String(schemaPath))
    if (!isAbsolute(abs) || !existsSync(abs)) {
      throw headlessError('invalid_request', `schema_path 必须是存在的绝对路径：${schemaPath}`)
    }
    const stat = statSync(abs)
    if (stat.size > 256 * 1024) {
      throw headlessError('AGY_HEADLESS_SCHEMA_UNSUPPORTED', 'schema 文件不能超过 256KB')
    }
    return { path: abs, cleanup: () => {} }
  }
  const text = JSON.stringify(schema)
  if (text.length > 256 * 1024) {
    throw headlessError('AGY_HEADLESS_SCHEMA_UNSUPPORTED', '内联 schema 序列化后不能超过 256KB')
  }
  if (/"\$ref"\s*:\s*"https?:/i.test(text)) {
    throw headlessError('AGY_HEADLESS_SCHEMA_UNSUPPORTED', 'schema 不允许远程 $ref 引用')
  }
  const dir = join(stateDir || tmpdir(), 'tmp')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `headless-${randomUUID()}.schema.json`)
  writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 })
  return {
    path: file,
    cleanup() {
      try {
        rmSync(file, { force: true })
      } catch {
        /* best effort */
      }
    },
  }
}

/** Kills a child process tree on Windows without ever matching by process name. */
export function killTree(child, logger) {
  if (!child || child.exitCode !== null) return
  try {
    child.kill()
  } catch {
    /* already gone */
  }
  const pid = child.pid
  if (!pid) return
  const timer = setTimeout(() => {
    if (child.exitCode !== null) return
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
    } catch {
      warn(logger, `antigravity-bridge: headless 清理子进程失败 pid=${pid}`)
    }
  }, 2000)
  timer.unref?.()
}

/** Runs one headless turn. Never retries, never writes state, never becomes a job. */
export async function runHeadlessOnce({ config, plan, logger, signal, onSpawn }) {
  const startedAt = Date.now()
  const childEnv = { ...plan.env }
  if (plan.home) {
    childEnv.HOME = plan.home
    childEnv.USERPROFILE = plan.home
  }
  const child = spawn(config.executable, plan.argv, {
    cwd: plan.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  onSpawn?.(child)
  const collector = createStreamCollector({ schema: plan.schema })
  let stderr = ''
  child.stdout?.on('data', (chunk) => collector.feed(chunk))
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
    if (stderr.length > 64_000) stderr = stderr.slice(-32_000)
  })

  let wrote = false
  let timedOut = false
  let aborted = false
  const killAt = setTimeout(() => {
    timedOut = true
    killTree(child, logger)
  }, Math.max(1000, plan.timeoutMs + HEADLESS_KILL_GRACE_MS))
  killAt.unref?.()

  if (plan.stdinPayload) {
    try {
      child.stdin.write(plan.stdinPayload)
      child.stdin.end()
      wrote = true
    } catch {
      wrote = false
    }
  } else {
    // Even the positional prompt closes stdin immediately: `agy --print` exits on EOF,
    // and a caller that keeps the pipe open would otherwise hang the run forever.
    try {
      child.stdin?.end()
      wrote = true
    } catch {
      /* the child may already be gone */
    }
  }

  const onAbort = () => {
    aborted = true
    killTree(child, logger)
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }

  const exit = await new Promise((settle) => {
    child.on('error', (error) => settle({ spawnError: error, code: null, signal: null }))
    child.on('close', (code, sig) => settle({ spawnError: null, code, signal: sig }))
  })
  clearTimeout(killAt)
  signal?.removeEventListener?.('abort', onAbort)

  const parsed = collector.end()
  const durationMs = Date.now() - startedAt
  const base = {
    exitCode: exit.code ?? (exit.spawnError ? -1 : null),
    timedOut,
    aborted,
    durationMs,
    stderrTail: tail(stderr),
    delivery: wrote ? 'unknown' : 'not_started',
    eventCount: parsed.eventCount,
    events: parsed.events,
    usage: parsed.usage,
    sessionId: parsed.sessionId,
    truncated: parsed.truncated,
    transport: plan.transport,
    argv: redactArgv(plan.argv),
  }
  if (exit.spawnError) {
    return { ...base, ok: false, code: 'AGY_HEADLESS_SPAWN_FAILED', error: String(exit.spawnError.message || exit.spawnError) }
  }
  if (aborted) return { ...base, ok: false, code: 'AGY_HEADLESS_ABORTED', error: '调用方中止了本次 headless 执行' }
  if (parsed.tooLarge) {
    return { ...base, ok: false, code: 'AGY_HEADLESS_OUTPUT_TOO_LARGE', error: 'stream-json 单行超过 8MB，已放弃本次结果' }
  }
  if (timedOut) {
    return { ...base, ok: false, code: 'AGY_HEADLESS_TIMEOUT', error: `agy 未在 ${Math.round(plan.timeoutMs / 1000)}s 内结束，子进程已终止` }
  }
  if (!parsed.ok) {
    const code = base.exitCode && base.exitCode !== 0 ? 'AGY_HEADLESS_EXIT_NONZERO' : 'AGY_HEADLESS_BAD_OUTPUT'
    const error =
      code === 'AGY_HEADLESS_EXIT_NONZERO'
        ? `agy 退出码 ${base.exitCode}，且没有 result(subtype=success) 事件`
        : parsed.hasResult
          ? `result 事件 subtype=${parsed.subtype || '(空)'} 不是 success`
          : '没有 result 事件（stream-json 可能被截断或未输出）'
    return {
      ...base,
      ok: false,
      code,
      error,
      result: parsed.result,
      structured: parsed.structured,
      markdown: parsed.text,
    }
  }
  const structured = parsed.structured
  const structuredMismatch = plan.schema && structured === undefined
  if (structuredMismatch) {
    return {
      ...base,
      ok: false,
      code: 'AGY_HEADLESS_BAD_OUTPUT',
      error: 'result 文本不是合法 JSON，无法按 --json-schema 解析',
      result: parsed.result,
      markdown: parsed.text,
    }
  }
  return {
    ...base,
    ok: true,
    code: '',
    error: '',
    delivery: 'completed',
    result: parsed.result,
    structured,
    markdown: parsed.text,
  }
}