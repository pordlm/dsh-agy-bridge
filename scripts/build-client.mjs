#!/usr/bin/env node
/**
 * Reproducible builder for the DSH Web client bundle `client/index.js`.
 *
 * Why this exists
 * ---------------
 * `client/index.js` is not hand-written source. It is a *generated* artifact that
 * embeds three things into one IIFE that the DSH Web client module loader accepts:
 *
 *   1. `client/locale.js`  -> `localeApi`  (typed locale namespace, zh + en)
 *   2. `client/panel.js`   -> `panelApi`   (controller + React view + sidebar page)
 *   3. the typed Remote descriptors from `lib/web-remote.js` (`createRemoteInfo()`),
 *      serialized into the `TYPERT_REMOTE` literal that the Host mounts with
 *      `ctx.remote.$mount(...)`.
 *
 * Before this script the bundle was re-synchronised by hand ("手工逐字同步"), which
 * silently lost content: the 0.5.7 artifact shipped without the `desktopDetect`
 * Remote descriptor (and without the panel code that calls it) long after both had
 * landed in the sources. This script makes the artifact reproducible and adds a
 * drift gate so that can not happen again.
 *
 * Usage
 * -----
 *   node scripts/build-client.mjs              # write client/index.js when it drifted
 *   node scripts/build-client.mjs --check      # gate: exit 1 + drift location, never writes
 *   node scripts/build-client.mjs --print      # write the bundle to stdout
 *   node scripts/build-client.mjs --root <dir> # build another checkout (tests)
 *
 * The output is deterministic: no timestamps, no absolute paths, stable key order.
 * Two consecutive runs produce byte-identical files.
 *
 * Dependencies: Node built-ins plus this repository's `lib/web-remote.js` only.
 * Do not add a bundler: the sources are plain ES modules with no npm deps.
 */

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT_REL = 'client/index.js'
const LOCALE_REL = 'client/locale.js'
const PANEL_REL = 'client/panel.js'
const REMOTE_REL = 'lib/web-remote.js'

/**
 * Names the entry needs from `panelApi` / `localeApi`, in the order they have
 * always been exposed by the generated bundle.
 *
 * This list is explicit (not "every export") on purpose: the bundle is a closed
 * scope, so the returned object is the *public surface of the artifact*. Adding a
 * new export to panel.js is safe; adding one the entry must reach means adding the
 * name here (the build fails loudly if a listed name is missing, and warns when a
 * new export is neither listed nor acknowledged below).
 */
const LOCALE_API_NAMES = [
  'PANEL_NAMESPACE',
  'DICTIONARIES',
  'LOCALE_KEYS',
  'createTranslator',
  'registerLocale',
  'bindTranslator',
]

const PANEL_API_NAMES = [
  'PANEL_SLOT',
  'PANEL_ID',
  'PANEL_ORDER',
  'DEFAULT_POLL_MS',
  'MAX_PATH_REFS',
  'MAX_MESSAGE_CHARS',
  'HOST_TO_PHASE',
  'TERMINAL_PHASES',
  'readErrorCode',
  'createUnavailableBridge',
  'resolveNamespace',
  'resolveHolder',
  'isRemoteEnvelope',
  'decodeRemoteResult',
  'createRemoteBridge',
  'isAbsoluteHostPath',
  'createPanelController',
  'phaseTextKey',
  'PANEL_STYLES',
  'createPanelComponent',
  'SIDEBAR_COPY',
  'SIDEBAR_STYLES',
  'createSidebarIcon',
  'createSidebarPage',
  'PANEL_REGISTRATION',
]

/**
 * Exports that intentionally stay private to the bundle scope (only used inside
 * panel.js, or exported for direct unit tests that import panel.js itself).
 * Keeping the list explicit avoids a permanent "new export" warning at baseline.
 */
const KNOWINGLY_NOT_REEXPORTED = new Set([
  'NATIVE_POLL_MS',
  'NATIVE_HIDDEN_POLL_MS',
  'resolveEffortCapability',
  'createCliStatusController',
  'cliReasonTextKey',
  'createCliSectionComponent',
])

/**
 * Entry glue: everything that is neither panel.js, locale.js nor the Remote
 * descriptors. This is the single source of truth for the bundle entry; edit it
 * here (never in client/index.js) when the registration wiring changes.
 */
const ENTRY_TEMPLATE = `      function __reviveRemote(value) {
        if (Array.isArray(value)) return value.map(__reviveRemote);
        if (value && typeof value === "object") {
          if (value.__codec) {
            var schema = value.jsonSchema;
            return {
              mode: "strict",
              typeSymbol: value.typeSymbol,
              create: function () {
                return {
                  parse: function (v) { return v; },
                  safeParse: function (v) { return { success: true, data: v }; },
                  toJSON: function () { return schema; },
                };
              },
              jsonSchema: schema,
            };
          }
          var out = {};
          for (var key in value) out[key] = __reviveRemote(value[key]);
          return out;
        }
        return value;
      }
      var TYPERT_REMOTE = __reviveRemote(__TYPERT_REMOTE_JSON__);
      return {
        name: __PACKAGE_NAME__,
        inject: ['slots', 'locale', 'remote'],
        apply: function apply(ctx) {
          ctx.effect(function () {
            var dispose = ctx.locale.register(localeApi.PANEL_NAMESPACE, {
              zh: Object.assign({}, localeApi.DICTIONARIES.zh, panelApi.SIDEBAR_COPY.zh),
              en: Object.assign({}, localeApi.DICTIONARIES.en, panelApi.SIDEBAR_COPY.en),
            });
            return typeof dispose === 'function' ? dispose : function () {};
          });
          ctx.effect(function () {
            var disposed = false;
            var unmount = null;
            if (!ctx.remote || typeof ctx.remote.$mount !== "function") {
              return function () {};
            }
            Promise.resolve(ctx.remote.$mount(TYPERT_REMOTE)).then(function (result) {
              if (disposed) { if (typeof result === 'function') result(); return; }
              unmount = typeof result === 'function' ? result : null;
            }, function () { /* mount failures surface as remote_unavailable */ });
            return function () {
              disposed = true;
              if (unmount) { unmount(); unmount = null; }
            };
          });
          var bridge = panelApi.createRemoteBridge(ctx, "antigravityBridge");
          var translate = localeApi.bindTranslator(ctx);
          var getUploader = function () { return ctx.get('fileUpload'); };
          var Panel = panelApi.createPanelComponent({ React: React, translate: translate, bridge: bridge, getUploader: getUploader });
          var SidebarIcon = panelApi.createSidebarIcon(React);
          var SidebarPage = panelApi.createSidebarPage({
            React: React, translate: translate, Panel: Panel, bridge: bridge,
            retainSession: function (sessionId) {
              var sessions = ctx.get('sessions');
              if (!sessions || !sessions.retain) throw new Error('scope_unavailable');
              return sessions.retain(sessionId, { source: 'antigravityBridgePanel' });
            },
          });
          ctx.slots.inject('main', function () {
            return ctx.slots.inject(panelApi.PANEL_SLOT, function () {
              var stopMain = ctx.slots.register({ name: 'main', key: panelApi.PANEL_ID }, SidebarPage);
              var stopIcon;
              try {
                stopIcon = ctx.slots.register(Object.assign({}, panelApi.PANEL_REGISTRATION, {
                  label: function () { return 'Antigravity'; },
                }), SidebarIcon);
              } catch (error) {
                stopMain();
                throw error;
              }
              return function () { stopIcon(); stopMain(); };
            });
          });
        },
      };
`

const HEADER = `/* GENERATED FILE - do not edit by hand.
 * Regenerate with: node scripts/build-client.mjs
 * Sources: ${LOCALE_REL} + ${PANEL_REL} + the Remote descriptors from ${REMOTE_REL}.
 * Gate: node scripts/build-client.mjs --check exits non-zero on any drift.
 */`

const MODULE_WRAPPERS = {
  locale: { rel: LOCALE_REL, api: 'localeApi' },
  panel: { rel: PANEL_REL, api: 'panelApi' },
}

/** Relative specifier -> the bundle-local API object it resolves to. */
const MODULE_IMPORT_TARGETS = {
  './locale.js': 'localeApi',
  './panel.js': 'panelApi',
}

/** Named imports always come from the locale module, whichever module embeds them. */
const LOCALE_MODULE_API = 'localeApi'

/**
 * Serialize the typed Remote descriptors the way `__reviveRemote` expects.
 *
 * Codec objects carry a live `create()` function and `mode: 'strict'`; the runtime
 * reviver rebuilds both, so the literal only needs a marker plus the serializable
 * fields (`__codec`, `typeSymbol`, `jsonSchema`). Dropping `mode` from the payload
 * keeps the artifact small and is behavior-preserving: `strictCodec` is the only
 * codec mode web-remote.js produces.
 */
function codecReplacer(_key, value) {
  if (value && typeof value === 'object' && value.mode === 'strict' && typeof value.typeSymbol === 'string') {
    return { __codec: true, typeSymbol: value.typeSymbol, jsonSchema: value.jsonSchema }
  }
  return value
}

function fail(message) {
  const error = new Error(message)
  error.bundleBuild = true
  throw error
}

/**
 * Turn one ES module into the body of an IIFE that returns its public names.
 *
 * Only the module syntax that the plugin actually uses is supported, and anything
 * else fails loudly instead of silently shipping a broken bundle:
 *   - `export const|let|var|function|async function|class ...` -> `...`
 *   - `import { a, b as c } from './locale.js'`                -> `var a = localeApi.a; var c = localeApi.b;`
 *   - `export default`, `export *`, `export { ... } from`, bare `import x from`,
 *     dynamic `import(...)` of a relative path -> hard error.
 */
function transformModule(source, { rel, api, exportNames }) {
  if (source.includes('\r\n')) fail(`${rel}: CRLF line endings are not supported; normalize to LF`)
  if (source.startsWith('\uFEFF')) fail(`${rel}: unexpected BOM`)

  const lines = source.split('\n')
  const out = []
  const declared = new Set()
  const exported = []

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const at = index + 1

    if (/^\s*export\s+default\b/.test(line)) fail(`${rel}:${at}: \`export default\` is not supported by this builder`)
    if (/^\s*export\s+\*/.test(line)) fail(`${rel}:${at}: \`export * ...\` is not supported by this builder`)
    if (/^\s*export\s*\{/.test(line)) fail(`${rel}:${at}: \`export { ... }\` re-exports are not supported by this builder`)

    const importMatch = /^import\s+(.+?)\s+from\s+'([^']+)';?\s*$/.exec(line)
    if (importMatch) {
      const clause = importMatch[1]
      const specifier = importMatch[2]
      const target = MODULE_IMPORT_TARGETS[specifier]
      if (!target) {
        fail(`${rel}:${at}: only named imports from ${Object.keys(MODULE_IMPORT_TARGETS).join(' / ')} are supported, got '${specifier}'`)
      }
      const named = /^\{([^}]*)\}$/.exec(clause.trim())
      if (!named) {
        fail(`${rel}:${at}: only named imports are supported, got \`${clause}\``)
      }
      const bindings = []
      for (const raw of named[1].split(',')) {
        const spec = raw.trim()
        if (!spec) continue
        const parts = spec.split(/\s+as\s+/)
        const imported = parts[0].trim()
        const local = (parts[1] || imported).trim()
        bindings.push(`var ${local} = ${target}.${imported};`)
      }
      if (bindings.length === 0) fail(`${rel}:${at}: empty import list`)
      out.push(bindings.join(' '))
      continue
    }

    if (/^\s*import\b/.test(line)) {
      fail(`${rel}:${at}: unsupported import form: \`${line.trim()}\``)
    }

    const exportMatch = /^export\s+(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (exportMatch) {
      declared.add(exportMatch[2])
      exported.push(exportMatch[2])
      out.push(line.slice('export '.length))
      continue
    }

    if (/^export\s/.test(line)) {
      fail(`${rel}:${at}: unsupported export form: \`${line.trim()}\``)
    }

    const declMatch = /^(?:async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (declMatch) declared.add(declMatch[1])

    out.push(line)
  }

  for (const name of exportNames) {
    if (!declared.has(name)) {
      fail(`${rel}: the bundle API list expects \`${name}\`, but ${rel} does not declare it`)
    }
  }

  const unhandled = exported.filter((name) => !exportNames.includes(name) && !KNOWINGLY_NOT_REEXPORTED.has(name))
  if (unhandled.length > 0) {
    process.stderr.write(
      `WARN ${rel}: export(s) not reachable from the bundle API: ${unhandled.join(', ')}\n`
      + '     Add them to the API list in scripts/build-client.mjs when the entry needs them.\n',
    )
  }

  const body = out.join('\n')
  return `${body}        return { ${exportNames.join(', ')} };`
}

function buildBundle({ packageName, localeSource, panelSource, remoteInfo }) {
  const localeBody = transformModule(localeSource, { ...MODULE_WRAPPERS.locale, exportNames: LOCALE_API_NAMES })
  const panelBody = transformModule(panelSource, { ...MODULE_WRAPPERS.panel, exportNames: PANEL_API_NAMES })
  
  if (!remoteInfo || !Array.isArray(remoteInfo.descriptors)) {
    fail(`${REMOTE_REL}: createRemoteInfo() did not return a descriptors array`)
  }
  const remoteJson = JSON.stringify(remoteInfo, codecReplacer)

  const entry = ENTRY_TEMPLATE
    .replace('__TYPERT_REMOTE_JSON__', () => remoteJson)
    .replace('__PACKAGE_NAME__', () => JSON.stringify(packageName))

  return `${HEADER}
(function () {
  'use strict';
  if (typeof window === 'undefined' || !window.__ModuleLoader__) return;
  window.__ModuleLoader__.load({
    id: ${JSON.stringify(packageName)},
    factory: function factory(require) {
      var React = require('react');
      var localeApi = (function () {
${localeBody}
      })();
      var panelApi = (function () {
${panelBody}
      })();
${entry}    },
  });
})();
`
}

function clip(text, max = 160) {
  const value = text.length > max ? `${text.slice(0, max)}…` : text
  return JSON.stringify(value)
}

/**
 * Longest strictly-increasing subsequence over `values`; returns the chosen indices.
 * Used to keep the patience anchors in document order, so nested ranges stay tidy.
 */
function longestIncreasing(values) {
  const tails = []
  const previous = new Array(values.length).fill(-1)
  for (let i = 0; i < values.length; i += 1) {
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (values[tails[middle]] < values[i]) low = middle + 1
      else high = middle
    }
    if (low > 0) previous[i] = tails[low - 1]
    tails[low] = i
  }
  const picked = []
  let cursor = tails.length > 0 ? tails[tails.length - 1] : -1
  while (cursor >= 0) {
    picked.push(cursor)
    cursor = previous[cursor]
  }
  return picked.reverse()
}

/**
 * Unique-line anchors shared by both sides (patience diff). Anchors are the lines
 * that appear exactly once in each side, so they are stable places to resynchronise.
 */
function sharedAnchors(a, b) {
  const count = (lines) => {
    const seen = new Map()
    for (const line of lines) seen.set(line, (seen.get(line) ?? 0) + 1)
    return seen
  }
  const aCount = count(a)
  const bCount = count(b)
  const bIndex = new Map()
  for (let j = 0; j < b.length; j += 1) {
    if (bCount.get(b[j]) === 1) bIndex.set(b[j], j)
  }
  const pairs = []
  for (let i = 0; i < a.length; i += 1) {
    if (aCount.get(a[i]) !== 1) continue
    const j = bIndex.get(a[i])
    if (j !== undefined) pairs.push([i, j])
  }
  if (pairs.length === 0) return []
  return longestIncreasing(pairs.map((pair) => pair[1])).map((index) => pairs[index])
}

/**
 * Line diff for the gate report: common prefix/suffix are trimmed, unique shared
 * lines anchor the alignment, and only the gaps between anchors become hunks.
 * A depth cap keeps a pathological mismatch from recursing forever.
 */
function lineHunks(expectedLines, actualLines) {
  const hunks = []
  const emit = (oldStart, oldLines, newStart, newLines) => {
    hunks.push({ oldStart, oldLines, newStart, newLines })
  }

  const walk = (a, aOffset, b, bOffset, depth) => {
    let prefix = 0
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
    let suffix = 0
    while (suffix < a.length - prefix && suffix < b.length - prefix
      && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1

    const left = a.slice(prefix, a.length - suffix)
    const right = b.slice(prefix, b.length - suffix)
    const oldStart = aOffset + prefix + 1
    const newStart = bOffset + prefix + 1
    if (left.length === 0 && right.length === 0) return
    if (left.length === 0 || right.length === 0) return emit(oldStart, left, newStart, right)

    const anchors = depth >= 24 ? [] : sharedAnchors(left, right)
    if (anchors.length === 0) return emit(oldStart, left, newStart, right)
    let oldCursor = 0
    let newCursor = 0
    for (const [oldAnchor, newAnchor] of anchors) {
      if (oldAnchor > oldCursor || newAnchor > newCursor) {
        walk(
          left.slice(oldCursor, oldAnchor),
          aOffset + prefix + oldCursor,
          right.slice(newCursor, newAnchor),
          bOffset + prefix + newCursor,
          depth + 1,
        )
      }
      oldCursor = oldAnchor + 1
      newCursor = newAnchor + 1
    }
    if (oldCursor < left.length || newCursor < right.length) {
      walk(
        left.slice(oldCursor),
        aOffset + prefix + oldCursor,
        right.slice(newCursor),
        bOffset + prefix + newCursor,
        depth + 1,
      )
    }
  }

  walk(expectedLines, 0, actualLines, 0, 0)
  return hunks
}

/**
 * Human-readable drift report. The patch reads in fix direction: `-` is the line
 * currently on disk, `+` is what `node scripts/build-client.mjs` will write, and
 * the hunk headers are `@@ -<disk line> +<generated line> @@`.
 */
function describeDrift(expected, actual) {
  const expectedLines = expected.split('\n')
  const actualLines = actual.replace(/\r\n?/g, '\n').split('\n')
  const hunks = lineHunks(actualLines, expectedLines)
  const changed = hunks.reduce((total, hunk) => total + hunk.oldLines.length + hunk.newLines.length, 0)
  const report = [
    `DRIFT ${OUTPUT_REL}: generated bundle is stale `
      + `(${hunks.length} hunk(s), ${changed} changed line(s); on disk ${actualLines.length} lines, generated ${expectedLines.length} lines).`,
  ]
  if (/\r\n?/.test(actual)) report.push('  (on-disk file has CRLF line endings; compared as LF here)')
  if (hunks.length === 0) {
    report.push('  content matches line-for-line but the bytes differ: check line endings or a trailing newline.')
  }
  const maxHunks = 6
  const maxLinesPerSide = 4
  for (const hunk of hunks.slice(0, maxHunks)) {
    report.push(`  @@ -${hunk.oldStart},${hunk.oldLines.length} +${hunk.newStart},${hunk.newLines.length} @@`)
    for (const line of hunk.oldLines.slice(0, maxLinesPerSide)) report.push(`  - ${clip(line)}`)
    if (hunk.oldLines.length > maxLinesPerSide) report.push(`  - … ${hunk.oldLines.length - maxLinesPerSide} more line(s)`)
    for (const line of hunk.newLines.slice(0, maxLinesPerSide)) report.push(`  + ${clip(line)}`)
    if (hunk.newLines.length > maxLinesPerSide) report.push(`  + … ${hunk.newLines.length - maxLinesPerSide} more line(s)`)
  }
  if (hunks.length > maxHunks) report.push(`  … ${hunks.length - maxHunks} more hunk(s) not shown`)
  report.push(`  Fix: node scripts/build-client.mjs  (writes ${OUTPUT_REL} from its sources)`)
  return report.join('\n')
}

function parseArgs(argv) {
  const options = { check: false, print: false, root: DEFAULT_ROOT }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') options.check = true
    else if (arg === '--print') options.print = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--root') {
      const value = argv[i + 1]
      if (!value) fail('--root requires a directory')
      options.root = resolve(value)
      i += 1
    } else fail(`unknown argument: ${arg}`)
  }
  return options
}

function hash16(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex').slice(0, 16)
}

const USAGE = `Usage: node scripts/build-client.mjs [--check] [--print] [--root <dir>]

  (no flags)   regenerate client/index.js when it drifted from its sources
  --check      never write; exit 1 when client/index.js is stale, printing drift lines
  --print      write the generated bundle to stdout instead of touching the file
  --root <dir> build another checkout (default: this plugin's root)
`

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(USAGE)
    return 0
  }

  const read = (rel) => readFileSync(join(options.root, rel), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  const packageName = String(pkg.name || '')
  if (!packageName) fail('package.json: missing package name')

  const { createRemoteInfo } = await import(pathToFileURL(join(options.root, REMOTE_REL)).href)
  const generated = buildBundle({
    packageName,
    localeSource: read(LOCALE_REL),
    panelSource: read(PANEL_REL),
    remoteInfo: createRemoteInfo(),
  })

  if (options.print) {
    process.stdout.write(generated)
    return 0
  }

  const outputPath = join(options.root, OUTPUT_REL)
  let current
  try {
    current = readFileSync(outputPath, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    current = null
  }

  if (current === generated) {
    console.log(`CLIENT_BUNDLE_OK ${OUTPUT_REL} bytes=${Buffer.byteLength(generated)} sha256_16=${hash16(generated)}`)
    return 0
  }

  // A checkout with core.autocrlf=true can hand the bundle back with CRLF while the
  // content is identical. That is not bundle drift: report it, keep the gate green.
  if (current !== null && current.replace(/\r\n?/g, '\n') === generated) {
    console.log(`CLIENT_BUNDLE_OK ${OUTPUT_REL} bytes=${Buffer.byteLength(generated)} sha256_16=${hash16(generated)}`)
    if (!options.check) process.stderr.write(`NOTE ${OUTPUT_REL}: on-disk file uses CRLF line endings; content matches the sources.\n`)
    return 0
  }

  if (options.check) {
    process.stderr.write(`${current === null ? `MISSING ${OUTPUT_REL}: not generated yet.\n` : ''}`)
    process.stderr.write(`${describeDrift(generated, current ?? '')}\n`)
    return 1
  }

  writeFileSync(outputPath, generated, 'utf8')
  console.log(`WROTE ${OUTPUT_REL} bytes=${Buffer.byteLength(generated)}`)
  return 0
}

try {
  process.exitCode = await main()
} catch (error) {
  if (error && error.bundleBuild) {
    process.stderr.write(`BUILD_FAILED ${error.message}\n`)
    process.exitCode = 2
  } else {
    throw error
  }
}