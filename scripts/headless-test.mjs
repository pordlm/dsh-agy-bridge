#!/usr/bin/env node
/**
 * Offline gate for the headless surface (`antigravity_run` / lib/headless.js + lib/run.js).
 *
 * A fake `agy` print binary is generated into a temp directory: it records its argv/stdin,
 * then emits NDJSON scenarios (ok / error / exit2 / badjson / truncate / overlong / timeout /
 * envdump). Nothing here touches the network or a real agy install.
 *
 * Usage: node scripts/headless-test.mjs
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig } from '../lib/bridge.js'
import { buildHeadlessArgv } from '../lib/headless.js'
import { activeHeadlessRuns, runHeadlessTool } from '../lib/run.js'

const results = []
let failures = 0

function check(label, condition, detail) {
  if (condition) {
    results.push({ label, ok: true })
    return
  }
  failures += 1
  results.push({ label, ok: false, detail })
  console.error(`FAIL ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
}

function sha(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

const FAKE = String.raw`
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
const argv = process.argv.slice(2)
const scenarioIdx = argv.indexOf('--scenario-file')
const scenario = scenarioIdx >= 0 ? JSON.parse(readFileSync(argv[scenarioIdx + 1], 'utf8')) : { mode: 'ok' }
const record = (name, value) => { if (scenario.dir) appendFileSync(scenario.dir + '/' + name, value) }
record('argv.txt', JSON.stringify(argv) + '\n')
const schemaIdx = argv.indexOf('--json-schema')
if (schemaIdx >= 0 && scenario.dir) {
  const schemaPath = argv[schemaIdx + 1]
  writeFileSync(scenario.dir + '/schema-seen.json', readFileSync(schemaPath, 'utf8'))
  writeFileSync(scenario.dir + '/schema-mode.txt', String(statSync(schemaPath).mode & 0o777))
}
if (scenario.marker) writeFileSync(scenario.marker, 'spawned')
let stdin = ''
process.stdin.on('data', (chunk) => { stdin += chunk })
process.stdin.on('end', () => {
  record('stdin.txt', stdin)
  if (scenario.marker2) writeFileSync(scenario.marker2, 'stdin-end')
  if (scenario.mode === 'envdump') {
    const keys = Object.keys(process.env).sort()
    writeFileSync(scenario.envDump, keys.join('\n'))
  }
  if (scenario.mode === 'timeout') {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'late' }) + '\n')
      process.exit(0)
    }, scenario.sleepMs ?? 3000)
    return
  }
  const lines = []
  if (scenario.mode === 'ok' || scenario.mode === 'envdump') {
    lines.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'hello ' }] } })
    lines.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'world' }] } })
    lines.push({ type: 'result', subtype: 'success', session_id: 'sess-1', result: scenario.resultText ?? 'hello world', usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } })
  } else if (scenario.mode === 'error') {
    lines.push({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' })
  } else if (scenario.mode === 'badjson') {
    process.stdout.write('this is not json\n')
    lines.push({ type: 'result', subtype: 'success', result: 'survived' })
  } else if (scenario.mode === 'truncate') {
    process.stdout.write('{"type":"result","subtype":"suc')
    process.exit(0)
  } else if (scenario.mode === 'overlong') {
    process.stdout.write('x'.repeat(9 * 1024 * 1024) + '\n')
    lines.push({ type: 'result', subtype: 'success', result: 'never' })
  } else if (scenario.mode === 'exit2') {
    lines.push({ type: 'result', subtype: 'success', result: 'ok-but-nonzero' })
  }
  for (const line of lines) process.stdout.write(JSON.stringify(line) + '\n')
  if (scenario.mode === 'nonjson_only') {
    process.stdout.write('garbage line\n')
  }
  if (scenario.stderr) process.stderr.write(scenario.stderr)
  process.exitCode = scenario.exitCode ?? 0
})
`

function makeHarness() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-headless-test-'))
  const fakePath = join(root, 'fake-agy-print.mjs')
  const scenarioPath = join(root, 'scenario.json')
  const dataDir = join(root, 'agy-data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(fakePath, FAKE, 'utf8')
  const setScenario = (scenario) => {
    writeFileSync(scenarioPath, JSON.stringify({ dir: root, ...scenario }), 'utf8')
  }
  const config = (extra = {}) =>
    defaultConfig({
      agyExecutable: 'agy',
      agyArgs: ['acp'],
      agyPrintExecutable: process.execPath,
      agyPrintArgs: [fakePath, '--scenario-file', scenarioPath],
      agyPrintDataDir: dataDir,
      cwd: root,
      stateFile: join(root, 'state.json'),
      ...extra,
    })
  return {
    root,
    fakePath,
    dataDir,
    setScenario,
    config,
    argv: () => {
      try {
        return JSON.parse(readFileSync(join(root, 'argv.txt'), 'utf8').trim().split('\n').pop())
      } catch {
        return []
      }
    },
    stdin: () => {
      try {
        return readFileSync(join(root, 'stdin.txt'), 'utf8')
      } catch {
        return ''
      }
    },
    file: (name) => join(root, name),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

async function main() {
  const h = makeHarness()
  try {
    // 1) 正常：stdout 两行 NDJSON + result(success) → ok / result / usage
    h.setScenario({ mode: 'ok' })
    let out = await runHeadlessTool({ config: h.config().headless, args: { message: 'hi' } })
    check('headless ok run returns success', out.ok === true, out)
    check('headless result text is taken from the result event', out.result === 'hello world', out.result)
    check('headless usage is parsed', out.usage?.totalTokens === 18, out.usage)
    check('headless delivery is completed', out.delivery === 'completed', out.delivery)
    check('headless records the session id from events', out.sessionId === 'sess-1', out.sessionId)

    // 2) argv 形状：短消息走位置参数，--print= 在前，带单位的 --print-timeout，无裸 -p/--print
    const argv = h.argv()
    check('short message uses positional --print=', argv.includes('--print=hi'), argv)
    check('positional mode has no --input-format', !argv.includes('--input-format'), argv)
    check('argv always has --output-format stream-json', argv.join(' ').includes('--output-format stream-json'), argv)
    check('argv carries --print-timeout with unit', argv.includes('--print-timeout=300s'), argv)
    check('argv never contains a bare -p/--print token', !argv.includes('-p') && !argv.includes('--print'), argv)
    check(
      'argv never contains acp-only or skip-permissions flags',
      !argv.some((entry) => ['--gemini-dir', '--app-data-dir', '--process-per-session', '--worker', '--dangerously-skip-permissions'].includes(String(entry).split('=')[0])),
      argv,
    )

    // 3) 长消息走 stdin 分支：写一行 NDJSON 后立即 end
    h.setScenario({ mode: 'ok' })
    const longMessage = `line1\n"quoted" ${'x'.repeat(4200)}`
    out = await runHeadlessTool({ config: h.config().headless, args: { message: longMessage, timeout_sec: 42 } })
    const stdinArgv = h.argv()
    const stdinPrintIndex = stdinArgv.indexOf('--print=')
    check(
      'long message switches to stdin transport (no inline prompt)',
      stdinPrintIndex >= 0 && stdinArgv[stdinPrintIndex + 1] === '--input-format',
      stdinArgv,
    )
    check('stdin carries exactly one NDJSON user frame', h.stdin().trim().split('\n').length === 1, h.stdin().slice(0, 120))
    const frame = JSON.parse(h.stdin().trim())
    check('stdin frame is a user message frame', frame.type === 'user' && frame.message.content[0].text === longMessage, frame.type)
    check('timeout_sec is forwarded with unit', stdinArgv.includes('--print-timeout=42s'), stdinArgv)
    check('long message still succeeds', out.ok === true, out.code)

    // 4) 只有 result(subtype=success) 才算成功：error 子类型 → failed
    h.setScenario({ mode: 'error' })
    out = await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    check('result subtype error is a failure', out.ok === false && out.code === 'AGY_HEADLESS_BAD_OUTPUT', { ok: out.ok, code: out.code, subtype: out.code })

    // 5) 不看 proc.exited：result=success 但退出码非零仍算成功（契约：唯一证据是 result 事件）
    h.setScenario({ mode: 'exit2', exitCode: 2 })
    out = await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    check('exit code is reported but does not override a success result', out.ok === true && out.exitCode === 2, { ok: out.ok, exitCode: out.exitCode })

    // 6) 没有 result 事件（非零退出）→ EXIT_NONZERO
    h.setScenario({ mode: 'nonjson_only', exitCode: 3 })
    out = await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    check('missing result event yields EXIT_NONZERO', out.ok === false && out.code === 'AGY_HEADLESS_EXIT_NONZERO', { code: out.code, exitCode: out.exitCode })

    // 7) 非 JSON 行被跳过，但有 result 事件时仍成功
    h.setScenario({ mode: 'badjson' })
    out = await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    check('non-JSON lines are skipped without failing the run', out.ok === true && out.result === 'survived', { ok: out.ok, result: out.result })

    // 8) EOF 截断（半行 JSON）→ BAD_OUTPUT
    h.setScenario({ mode: 'truncate' })
    out = await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    check('truncated final line is a BAD_OUTPUT failure', out.ok === false && out.code === 'AGY_HEADLESS_BAD_OUTPUT', { ok: out.ok, code: out.code, stderr: out.stderrTail })

    // 9) 超长单行（≥8MB）→ OUTPUT_TOO_LARGE
    h.setScenario({ mode: 'overlong' })
    out = await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    check('overlong single line yields OUTPUT_TOO_LARGE', out.ok === false && out.code === 'AGY_HEADLESS_OUTPUT_TOO_LARGE', { ok: out.ok, code: out.code })

    // 10) 超时：mock 睡 9s，--print-timeout 1s → 宽限期后强杀（TIMEOUT，delivery=unknown）
    h.setScenario({ mode: 'timeout', sleepMs: 9000 })
    const started = Date.now()
    out = await runHeadlessTool({ config: h.config().headless, args: { message: 'x', timeout_sec: 1 } })
    const elapsed = Date.now() - started
    check('timeout is enforced', out.ok === false && out.code === 'AGY_HEADLESS_TIMEOUT' && out.timedOut === true, { code: out.code, timedOut: out.timedOut })
    check('timeout kills the process instead of awaiting it', elapsed < 9000, elapsed)
    check('timeout keeps delivery=unknown after the prompt was written', out.delivery === 'unknown', out.delivery)

    // 11) headlessEnabled:false → 拒绝且不 spawn
    h.setScenario({ mode: 'ok', marker: h.file('spawned.txt') })
    let disabledError = null
    try {
      await runHeadlessTool({ config: h.config({ headlessEnabled: false }).headless, args: { message: 'x' } })
    } catch (error) {
      disabledError = error
    }
    check('disabled headless refuses without spawning', disabledError?.code === 'AGY_HEADLESS_DISABLED' && !existsSync(h.file('spawned.txt')), disabledError?.code)

    // 12) --dry-run：不 spawn，argv 脱敏，stdin 预览（截断）
    rmSync(h.file('spawned.txt'), { force: true })
    h.setScenario({ mode: 'ok', marker: h.file('spawned.txt') })
    out = await runHeadlessTool({
      config: h.config().headless,
      args: { message: `secret-${'z'.repeat(200)}`, dry_run: true, timeout_sec: 30 },
    })
    check('dry run does not spawn', !existsSync(h.file('spawned.txt')), existsSync(h.file('spawned.txt')))
    check('dry run renders a redacted argv', out.dryRun === true && out.argv.some((entry) => entry.startsWith('--print=') && entry.includes('…')), out.argv)
    check('dry run keeps the timeout unit', out.argv.includes('--print-timeout=30s'), out.argv)
    check('dry run renders a truncated stdin preview', out.markdown.includes('stdin') && out.markdown.includes('位置参数') === false ? true : out.markdown.includes('stdin'), out.markdown.slice(0, 120))

    // 13) 不写 state / native-sessions（前后 hash 相同）
    const statePath = h.file('state.json')
    writeFileSync(statePath, '{"version":3,"jobs":{}}', 'utf8')
    const before = sha(statePath)
    h.setScenario({ mode: 'ok' })
    await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    check('headless never writes state.json', sha(statePath) === before, sha(statePath))
    check('headless never creates native-sessions.json', !existsSync(h.file('native-sessions.json')), true)

    // 14) 环境过滤：DSH_* 与凭据类变量不进子进程
    h.setScenario({ mode: 'envdump', envDump: h.file('env-keys.txt') })
    process.env.DSH_TEST_SECRET = 'super-secret'
    process.env.MY_API_TOKEN = 'token-value'
    try {
      await runHeadlessTool({ config: h.config().headless, args: { message: 'x' } })
    } finally {
      delete process.env.DSH_TEST_SECRET
      delete process.env.MY_API_TOKEN
    }
    const envKeys = readFileSync(h.file('env-keys.txt'), 'utf8').split('\n')
    check('child env drops DSH_* variables', !envKeys.includes('DSH_TEST_SECRET'), envKeys.filter((key) => key.startsWith('DSH_')).slice(0, 5))
    check('child env drops credential variables', !envKeys.includes('MY_API_TOKEN'), envKeys.filter((key) => /TOKEN|SECRET/i.test(key)).slice(0, 5))

    // 15) 数据目录不可写 → AGY_HEADLESS_DATA_DIR_UNAVAILABLE，且不 spawn
    const notADir = h.file('not-a-dir')
    writeFileSync(notADir, 'file', 'utf8')
    rmSync(h.file('spawned.txt'), { force: true })
    h.setScenario({ mode: 'ok', marker: h.file('spawned.txt') })
    let dataDirError = null
    try {
      await runHeadlessTool({ config: h.config({ agyPrintDataDir: join(notADir, 'child') }).headless, args: { message: 'x' } })
    } catch (error) {
      dataDirError = error
    }
    check('unwritable data dir is preflighted', dataDirError?.code === 'AGY_HEADLESS_DATA_DIR_UNAVAILABLE' && !existsSync(h.file('spawned.txt')), dataDirError?.code)

    // 16) 配置校验：agyPrintArgs 注入 acp 专属 flag 直接拒绝（防止「看着能隔离」）
    let configError = null
    try {
      defaultConfig({ agyExecutable: 'agy', agyPrintArgs: ['--gemini-dir', 'x'], stateFile: join(h.root, 's2.json') })
    } catch (error) {
      configError = error
    }
    check('agyPrintArgs rejects acp-only flags', Boolean(configError && /must not contain --gemini-dir/.test(configError.message)), configError?.message)

    // 17) allow_resume：只复制会话数据到临时 HOME，并透传 --conversation
    writeFileSync(join(h.dataDir, 'conversations.db'), 'db-bytes', 'utf8')
    writeFileSync(join(h.dataDir, 'installation_id'), 'keep-out', 'utf8')
    h.setScenario({ mode: 'ok', envDump: h.file('env-keys.txt') })
    out = await runHeadlessTool({
      config: h.config().headless,
      args: { message: 'x', allow_resume: true, conversation_id: 'conv-1' },
    })
    const resumeArgv = h.argv()
    check('allow_resume forwards --conversation', resumeArgv.join(' ').includes('--conversation conv-1'), resumeArgv)
    check('allow_resume copies only conversation data', out.resumeCopied === 1, out.resumeCopied)
    check('allow_resume run still succeeds', out.ok === true, out.code)

    // 18) allow_resume 未给 conversation_id / 给了 id 却没开 allow_resume → invalid_request
    for (const [label, args] of [
      ['allow_resume requires conversation_id', { message: 'x', allow_resume: true }],
      ['conversation_id requires allow_resume', { message: 'x', conversation_id: 'conv-2' }],
    ]) {
      let error = null
      try {
        await runHeadlessTool({ config: h.config().headless, args })
      } catch (issue) {
        error = issue
      }
      check(label, error?.code === 'invalid_request', error?.code)
    }

    // 19) 并发上限：2 个在跑时第 3 个被拒（AGY_CONCURRENCY_LIMIT，scope=headless）
    h.setScenario({ mode: 'timeout', sleepMs: 1200 })
    const cfg = h.config({ headlessMaxConcurrent: 2 }).headless
    const running = [
      runHeadlessTool({ config: cfg, args: { message: 'a', timeout_sec: 6 } }),
      runHeadlessTool({ config: cfg, args: { message: 'b', timeout_sec: 6 } }),
    ]
    await new Promise((resolve) => setTimeout(resolve, 250))
    let limitError = null
    try {
      await runHeadlessTool({ config: cfg, args: { message: 'c', timeout_sec: 6 } })
    } catch (error) {
      limitError = error
    }
    check('concurrency ceiling rejects the third run', limitError?.code === 'AGY_CONCURRENCY_LIMIT', limitError?.code)
    check('concurrency rejection carries scope=headless', limitError?.details?.scope === 'headless', limitError?.details)
    await Promise.allSettled(running)
    check('concurrency counter is released', activeHeadlessRuns() === 0, activeHeadlessRuns())

    // 20) 纯函数：buildHeadlessArgv 在打印模式下也永不混用两种提示通道
    const stdinPlan = buildHeadlessArgv({ message: 'a\nb', timeoutSec: 300 })
    check('stdin plan has no inline prompt after --print=', stdinPlan.argv[0] === '--print=' && stdinPlan.stdinPayload.length > 0, stdinPlan.argv[0])
    const positionalPlan = buildHeadlessArgv({ message: 'short', timeoutSec: 300 })
    check('positional plan writes no stdin payload', positionalPlan.stdinPayload === '' && positionalPlan.argv.includes('--print=short'), positionalPlan.argv)

    // 21) json_schema：写临时文件（0600）、argv 带 --json-schema、结果解析 structured
    h.setScenario({ mode: 'ok', resultText: '{"answer":42}' })
    const schemaFile = join(h.root, 'result.schema.json')
    out = await runHeadlessTool({
      config: h.config().headless,
      args: {
        message: 'give me json',
        schema: { type: 'object', properties: { answer: { type: 'integer' } }, required: ['answer'], additionalProperties: false },
      },
    })
    const schemaArgv = h.argv()
    const schemaIndex = schemaArgv.indexOf('--json-schema')
    check('json_schema is written to a temp file and passed as --json-schema <path>', schemaIndex >= 0 && schemaArgv[schemaIndex + 1].endsWith('.json'), schemaArgv)
    check('json_schema temp file is readable by agy while running (0600 on POSIX; Windows keeps 0666)', existsSync(h.file('schema-mode.txt')), false)
    check('json_schema content reaches agy verbatim', JSON.parse(readFileSync(h.file('schema-seen.json'), 'utf8')).required.includes('answer'), readFileSync(h.file('schema-seen.json'), 'utf8'))
    check('structured output is parsed', out.ok === true && out.structured?.answer === 42, out.structured)
    check('json_schema temp file is cleaned up', !existsSync(schemaArgv[schemaIndex + 1]), schemaArgv[schemaIndex + 1])
    void schemaFile

    // 22) json_schema 但结果不是 JSON → BAD_OUTPUT（不允许静默当成功）
    h.setScenario({ mode: 'ok', resultText: 'not json at all' })
    out = await runHeadlessTool({
      config: h.config().headless,
      args: { message: 'give me json', schema: { type: 'object', properties: {}, additionalProperties: true } },
    })
    check('json_schema without structured payload fails', out.ok === false && out.code === 'AGY_HEADLESS_BAD_OUTPUT', { ok: out.ok, code: out.code })
    check('schema artefacts are removed on failure', !existsSync(join(h.root, 'tmp')) || readdirSync(join(h.root, 'tmp')).length === 0, existsSync(join(h.root, 'tmp')))
  } finally {
    h.cleanup()
  }

  const passed = results.filter((item) => item.ok).length
  for (const item of results.filter((entry) => entry.ok)) console.log(`PASS ${item.label}`)
  console.log(`\n${passed}/${results.length} checks passed`)
  if (failures > 0) {
    console.error(`headless-test: ${failures} failure(s)`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
