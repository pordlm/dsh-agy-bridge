/** Config normalization + redaction helpers for the headless (`antigravity_run`) surface.
 *
 * Kept dependency-free (node builtins only) because it is imported both by `lib/bridge.js`
 * (config validation) and by the offline gate scripts.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

/** Defaults for the headless surface. Every value keeps 0.5.7 behaviour unless opted in. */
export const HEADLESS_DEFAULTS = Object.freeze({
  headlessEnabled: true,
  headlessTimeoutSec: 300,
  headlessMaxConcurrent: 2,
  agyPrintExecutable: '',
  agyPrintArgs: Object.freeze([]),
  agyPrintDataDir: '',
})

/** Timeout envelope. The tool registration budget is derived from MAX so the host never
 *  cuts the bridge off before `--print-timeout` can expire. */
export const HEADLESS_MIN_TIMEOUT_SEC = 1
export const HEADLESS_MAX_TIMEOUT_SEC = 1800
export const HEADLESS_TOOL_GRACE_MS = 30_000
export const HEADLESS_KILL_GRACE_MS = 5_000

/** Arguments that only exist on the `agy acp` subcommand; the top-level print command must
 *  never receive them (agy 1.5.14 rejects/ignores them and the run silently misbehaves). */
export const FORBIDDEN_TOP_LEVEL_FLAGS = Object.freeze([
  '--gemini-dir',
  '--app-data-dir',
  '--process-per-session',
  '--worker',
  '--dangerously-skip-permissions',
])

/** Environment keys that must not be inherited by the headless child: DSH-owned variables
 *  and anything that looks like a credential. */
const SENSITIVE_ENV_PATTERN = /^(?:DSH_.*|.*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH).*)$/i

function makeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function headlessError(code, message) {
  return makeError(code, message)
}

/** Default data directory used by the `agy` print mode (top-level command has no dir flag). */
export function defaultPrintDataDir(home = homedir()) {
  return join(home, '.gemini', 'antigravity-cli')
}

/** Detects a flag in an argv array, accepting both `--flag` and `--flag=value` forms. */
export function findForbiddenFlag(argv) {
  for (const entry of argv) {
    const name = String(entry).split('=')[0]
    if (FORBIDDEN_TOP_LEVEL_FLAGS.includes(name)) return name
  }
  return ''
}

/** Validates + derives the headless config block. Throws `antigravity-bridge: …` errors so
 *  `defaultConfig()` can surface them like every other config problem. */
export function normalizeHeadlessConfig(raw = {}) {
  const enabled = raw.headlessEnabled ?? HEADLESS_DEFAULTS.headlessEnabled
  if (typeof enabled !== 'boolean') {
    throw makeError('invalid_config', 'antigravity-bridge: headlessEnabled must be a boolean')
  }
  const timeoutSec = raw.headlessTimeoutSec ?? HEADLESS_DEFAULTS.headlessTimeoutSec
  if (!Number.isSafeInteger(timeoutSec) || timeoutSec < HEADLESS_MIN_TIMEOUT_SEC || timeoutSec > HEADLESS_MAX_TIMEOUT_SEC) {
    throw makeError(
      'invalid_config',
      `antigravity-bridge: headlessTimeoutSec must be an integer from ${HEADLESS_MIN_TIMEOUT_SEC} to ${HEADLESS_MAX_TIMEOUT_SEC}`,
    )
  }
  const maxConcurrent = raw.headlessMaxConcurrent ?? HEADLESS_DEFAULTS.headlessMaxConcurrent
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) {
    throw makeError('invalid_config', 'antigravity-bridge: headlessMaxConcurrent must be an integer from 1 to 8')
  }
  const executable = raw.agyPrintExecutable ?? HEADLESS_DEFAULTS.agyPrintExecutable
  if (typeof executable !== 'string') {
    throw makeError('invalid_config', 'antigravity-bridge: agyPrintExecutable must be a string')
  }
  const args = raw.agyPrintArgs ?? HEADLESS_DEFAULTS.agyPrintArgs
  if (!Array.isArray(args) || args.some((entry) => typeof entry !== 'string')) {
    throw makeError('invalid_config', 'antigravity-bridge: agyPrintArgs must be an array of strings')
  }
  const forbidden = findForbiddenFlag(args)
  if (forbidden) {
    throw makeError(
      'invalid_config',
      `antigravity-bridge: agyPrintArgs must not contain ${forbidden}（agy 1.5.14 顶层 print 命令没有该参数）`,
    )
  }
  const dataDir = raw.agyPrintDataDir ?? HEADLESS_DEFAULTS.agyPrintDataDir
  if (typeof dataDir !== 'string') {
    throw makeError('invalid_config', 'antigravity-bridge: agyPrintDataDir must be a string')
  }
  return Object.freeze({
    enabled,
    timeoutSec,
    maxConcurrent,
    executable: executable || String(raw.agyExecutable ?? 'agy'),
    args: Object.freeze([...args]),
    dataDir: dataDir || '',
  })
}

/** Child environment: inherit the shell env, but never DSH-owned variables or credentials.
 *  Returns `{ env, dropped }` where `dropped` holds the key names (never the values). */
export function headlessChildEnv(baseEnv = process.env) {
  const env = {}
  const dropped = []
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value !== 'string') continue
    if (SENSITIVE_ENV_PATTERN.test(key)) {
      dropped.push(key)
      continue
    }
    env[key] = value
  }
  dropped.sort()
  return { env, dropped }
}

/** Redacts a single value for logs / dry-run output: long text is clipped, and credential-ish
 *  values are replaced outright. Never returns a full secret. */
export function redactValue(value, max = 80) {
  const text = String(value ?? '')
  if (!text) return ''
  if (SENSITIVE_ENV_PATTERN.test(text) && /[=:]/.test(text)) return '<redacted>'
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(8, Math.floor(max / 2)))}…<${text.length} chars>`
}

/** Redacts an argv array for dry-run / diagnostics: the prompt payload is clipped, flags are
 *  printed verbatim (they never carry credentials). */
export function redactArgv(argv, { messageMax = 40 } = {}) {
  return (argv || []).map((entry) => {
    const text = String(entry)
    if (text.startsWith('--print=') && text.length > '--print='.length) {
      return `--print=${redactValue(text.slice('--print='.length), messageMax)}`
    }
    return text
  })
}