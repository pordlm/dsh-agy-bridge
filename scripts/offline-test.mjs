/**
 * Offline regression suite for the official ACP bridge.
 *
 * Every scenario uses a fresh temporary state directory, the local mock ACP
 * agent, and synthetic files. It never starts the real Antigravity CLI, reads
 * a user file, or touches an account.
 *
 * Usage: node scripts/offline-test.mjs
 */

import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'
import { Bridge, agyDataFingerprint, defaultConfig, gcAgyDataDirs, rotateLogIfNeeded } from '../lib/bridge.js'
import { AcpClient, acpBackend, normalizeMcpServers, normalizePermissionDetail, pickModelOption, pickThoughtOption, restoreError } from '../lib/acp.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const mockPath = join(here, 'mock-agy-acp.mjs')

let failures = 0
const checks = []
function check(label, condition, detail = '') {
  checks.push({ label, condition, detail })
  if (condition) console.log(`PASS ${label}${detail ? ` — ${detail}` : ''}`)
  else {
    failures += 1
    console.log(`FAIL ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readEvents(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

class Harness {
  constructor(
    name,
    { mockArgs = [], stateSeed = null, autoWake = true, mountLlm = false, agyArgs = null, configExtras = {}, approval = null } = {},
  ) {
    this.name = name
    this.temp = mkdtempSync(join(tmpdir(), `ag-bridge-${name}-`))
    this.logPath = join(this.temp, 'events.jsonl')
    this.statePath = join(this.temp, 'state.json')
    if (stateSeed) writeFileSync(this.statePath, JSON.stringify(stateSeed, null, 2), 'utf8')
    this.wakes = []
    this.agents = new Map()
    this.cleanups = []
    const tools = new Map()
    // mountLlm: give apply() a minimal `llm` service plus ctx.get, so the real
    // plugin entry point (apply -> createAdapter -> resolveWorkspace) is what
    // gets exercised instead of a hand-built adapter.
    const adapters = new Map()
    const llm = {
      registerAdapter(providers, adapter) {
        const routes = Array.isArray(providers) ? providers : [providers]
        for (const route of routes) adapters.set(route, adapter)
        this.registered = routes
        return () => {
          for (const route of routes) adapters.delete(route)
        }
      },
    }
    this.llm = llm
    this.adapters = adapters
    const ctx = {
      logger: { warn: (line) => console.log(`WARN[${name}] ${line}`) },
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => tools.delete(definition.name)
        },
      },
      agents: {
        get: (id) => this.agents.get(String(id)),
        list: () => [...this.agents.values()],
      },
      on: () => () => {},
      effect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') this.cleanups.push(cleanup)
      },
    }
    if (mountLlm) {
      ctx.llm = llm
      ctx.get = (serviceName) => (serviceName === 'llm' ? llm : serviceName === 'approval' ? approval ?? undefined : undefined)
    }
    if (approval) {
      // Same shape the DSH approval service exposes: request() -> 'allowed-once' etc.
      ctx.approval = approval
      if (!ctx.get) ctx.get = (serviceName) => (serviceName === 'approval' ? approval : undefined)
    }
    apply(ctx, {
      agyExecutable: process.execPath,
      agyArgs: agyArgs ?? [
        mockPath,
        `--state=${this.statePath}`,
        `--log=${this.logPath}`,
        `--write-root=${this.temp}`,
        ...mockArgs,
      ],
      cwd: this.temp,
      stateFile: this.statePath,
      waitPollMs: 50,
      pollMs: 1000,
      autoWake,
      maxReplyChars: 20000,
      ...configExtras,
    })
    this.tools = tools
  }

  agent(id = 'agent-a') {
    let agent = this.agents.get(id)
    if (!agent) {
      agent = {
        id,
        followup: (message) => {
          this.wakes.push({ id, message })
        },
      }
      this.agents.set(id, agent)
    }
    return agent
  }

  async call(name, args, agentId = 'agent-a') {
    const tool = this.tools.get(name)
    if (!tool) throw new Error(`missing tool ${name}`)
    return tool.execute(args, { agent: this.agent(agentId) })
  }

  events() {
    return readEvents(this.logPath)
  }

  async close() {
    for (const cleanup of [...this.cleanups].reverse()) {
      try {
        await cleanup()
      } catch (error) {
        console.log(`WARN[${this.name}] cleanup: ${error?.message ?? error}`)
      }
    }
    await sleep(120)
    try {
      rmSync(this.temp, { recursive: true, force: true })
    } catch {
      // Windows may briefly hold the mock's cwd; test assertions already ran.
    }
  }
}

async function settle(harness, jobId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await harness.call('antigravity_read', { job_id: jobId })
    if (last.status === 'replied' || last.status === 'failed') return last
    await sleep(40)
  }
  return last
}

async function main() {
  // 0. Real agy 1.5.14 advertises model / thought_level / mode categories.
  {
    const realLike = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'auto',
        options: [{ value: 'auto', name: 'Auto' }],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
    ]
    check('real model category recognized', pickModelOption(realLike)?.id === 'model')
    check('real thought_level category recognized', pickThoughtOption(realLike)?.id === 'thought_level')
    check('real thought_level current value', pickThoughtOption(realLike)?.currentValue === 'medium')
  }

  // 1. New session, model + thought config, assistant text, one wake.
  {
    const harness = new Harness('new-session')
    try {
      const sent = await harness.call('antigravity_send', {
        message: 'reply with one line',
        model: 'Test Model A',
        effort: 'High',
      })
      check('new session accepted', sent.status === 'accepted', `${sent.jobId} ${sent.sessionId}`)
      check('new session effective model', sent.effective.model === 'test-model-a', sent.effective.model)
      check('new session effective effort', sent.effective.effort === 'high', sent.effective.effort)
      check('new session target kind', sent.targetKind === 'acp_session')
      const settled = await settle(harness, sent.jobId)
      check('new session replied', settled.status === 'replied', settled.status)
      check('reply text only from assistant chunks', settled.reply.startsWith('MOCK-REPLY:'), settled.reply)
      check('thought chunk excluded', !settled.reply.includes('THOUGHT-SHOULD-NOT-BE-REPLY'))
      const events = harness.events()
      const sets = events.filter((event) => event.event === 'set_config')
      check(
        'model applied before thought',
        sets.length === 2 && sets[0].configId === 'model' && sets[1].configId === 'thought',
        sets.map((event) => `${event.configId}=${event.value}`).join(','),
      )
      check('wake delivered once', harness.wakes.length === 1, String(harness.wakes.length))
      check(
        'wake message carries job and reply',
        harness.wakes[0]?.message?.content?.[0]?.text?.includes('MOCK-REPLY:'),
      )
      await harness.call('antigravity_read', { job_id: sent.jobId })
      check('read does not duplicate wake', harness.wakes.length === 1)
    } finally {
      await harness.close()
    }
  }

  // 2. Config listing and continuation with a different model/effort.
  {
    const harness = new Harness('resume')
    try {
      const listed = await harness.call('antigravity_config', {})
      check('config lists model and thought', listed.configOptions.length >= 2)
      check('config capability image', listed.capabilities.image === true)
      const resumed = await harness.call('antigravity_send', {
        conversation_id: listed.sessionId,
        message: 'continue here',
        model: 'test-model-b',
        effort: 'low',
      })
      check('continuation accepted', resumed.status === 'accepted', resumed.status)
      check('continuation keeps session id', resumed.sessionId === listed.sessionId)
      const settled = await settle(harness, resumed.jobId)
      check('continuation replied', settled.status === 'replied', settled.status)
      const events = harness.events()
      check('resume event observed', events.some((event) => event.event === 'session/resume' && event.found))
      check(
        'continuation model/effort applied',
        events.some((event) => event.event === 'set_config' && event.value === 'test-model-b') &&
          events.some((event) => event.event === 'set_config' && event.value === 'low'),
      )
      const after = await harness.call('antigravity_config', { conversation_id: listed.sessionId })
      check(
        'config read back after switch',
        after.configOptions.find((item) => item.id === 'model')?.currentValue === 'test-model-b' &&
          after.configOptions.find((item) => item.id === 'thought')?.currentValue === 'low',
      )
    } finally {
      await harness.close()
    }
  }

  // 3. Resume falls back to session/load when session/resume is not implemented.
  {
    const harness = new Harness('resume-load', { mockArgs: ['--no-resume'] })
    try {
      const listed = await harness.call('antigravity_config', {})
      const resumed = await harness.call('antigravity_send', {
        conversation_id: listed.sessionId,
        message: 'load this session',
      })
      const settled = await settle(harness, resumed.jobId)
      check('load fallback replied', settled.status === 'replied', settled.status)
      check('load fallback used session/load', harness.events().some((event) => event.event === 'session/load'))
      check(
        'load replay is not part of the reply',
        !settled.reply.includes('REPLAYED-OLD-ANSWER') && settled.reply.startsWith('MOCK-REPLY:'),
        settled.reply,
      )
    } finally {
      await harness.close()
    }
  }

  // 4. A model can succeed while a later thought value fails; report the
  //    applied model snapshot, send no prompt, and allow a safe retry.
  {
    const harness = new Harness('partial-config')
    try {
      const sent = await harness.call('antigravity_send', {
        message: 'must not be sent',
        model: 'test-model-b',
        effort: 'not-a-real-level',
      })
      check('partial config not sent', sent.status === 'not_sent', sent.status)
      check('partial config code', sent.code === 'unsupported_capability', sent.code)
      check('partial config keeps applied model', sent.effective.model === 'test-model-b', sent.effective.model)
      check(
        'partial config exposes snapshot',
        sent.configOptions.find((item) => item.id === 'model')?.currentValue === 'test-model-b',
      )
      check(
        'partial config sent no prompt',
        !harness.events().some((event) => event.event === 'prompt'),
      )
    } finally {
      await harness.close()
    }
  }

  // 5. Real attachment bytes and path-reference-only mode.
  {
    const harness = new Harness('attachments')
    const textPath = join(harness.temp, 'note.txt')
    const imagePath = join(harness.temp, 'pixel.png')
    const textBytes = Buffer.from('ATTACHMENT-TEXT-验证\n', 'utf8')
    const imageBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52,
    ])
    writeFileSync(textPath, textBytes)
    writeFileSync(imagePath, imageBytes)
    try {
      const sent = await harness.call('antigravity_send', {
        message: 'inspect the attachments',
        attachments: [textPath, imagePath],
      })
      check('attachment send accepted', sent.status === 'accepted', sent.status)
      check('attachment file mode', sent.fileMode === 'attachment', sent.fileMode)
      check('attachment metadata counted', sent.requested.attachments === 2)
      const settled = await settle(harness, sent.jobId)
      check('attachment reply', settled.status === 'replied', settled.status)
      const events = harness.events()
      const prompt = events.find((event) => event.event === 'prompt')
      check(
        'image bytes hash matches',
        prompt?.attachments?.some(
          (item) => item.kind === 'image' && item.sha256 === sha256(imageBytes),
        ) === true,
      )
      check(
        'embedded text bytes hash matches',
        prompt?.attachments?.some(
          (item) => item.kind === 'resource' && item.sha256 === sha256(textBytes),
        ) === true,
      )
      check(
        'reply reports attachment hashes',
        settled.reply.includes(sha256(imageBytes)) && settled.reply.includes(sha256(textBytes)),
      )

      const refSent = await harness.call('antigravity_send', {
        message: 'reference only',
        path_refs: [textPath],
      })
      const refSettled = await settle(harness, refSent.jobId)
      check('path reference replied', refSettled.status === 'replied', refSettled.status)
      check('path reference file mode', refSent.fileMode === 'path_reference', refSent.fileMode)
      const refPrompt = harness
        .events()
        .filter((event) => event.event === 'prompt')
        .at(-1)
      check('path reference in text', refPrompt?.text?.includes('[path_reference]') === true)
      check('path reference has no attachment bytes', !refPrompt?.attachments?.length)
    } finally {
      await harness.close()
    }
  }

  // 4. Capability rejection happens before any prompt or file read.
  {
    const harness = new Harness('no-image', { mockArgs: ['--no-image'] })
    const imagePath = join(harness.temp, 'pixel.png')
    writeFileSync(
      imagePath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
    )
    const jobsBefore = (await harness.call('antigravity_list', {})).jobs.length
    let error = null
    try {
      await harness.call('antigravity_send', { message: 'image', attachments: [imagePath] })
    } catch (caught) {
      error = caught
    }
    check('image rejected without capability', error?.code === 'unsupported_capability', error?.message)
    check('rejection created no job', (await harness.call('antigravity_list', {})).jobs.length === jobsBefore)
    check(
      'rejection sent no prompt',
      !harness.events().some((event) => event.event === 'prompt'),
    )
    await harness.close()
  }

  // 5. Permission request is visible and never auto-approved.
  {
    const harness = new Harness('permission')
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please write' })
      const settled = await settle(harness, sent.jobId)
      check('permission prompt failed', settled.status === 'failed', settled.status)
      check('permission failure code', settled.code === 'permission_denied', settled.code)
      check('permission event recorded', settled.permissions.length === 1)
      check(
        'permission decision is rejection',
        settled.permissions[0]?.decision === 'rejected',
        settled.permissions[0]?.decision,
      )
      check(
        'permission was not auto-approved',
        !harness.events().some(
          (event) =>
            event.event === 'permission_response' &&
            event.result?.outcome?.optionId === 'allow-once',
        ),
      )
      check('permission failure does not wake', harness.wakes.length === 0)
    } finally {
      await harness.close()
    }
  }

  // 6. Read-only progress hangs; wait times out; no wake and no resend.
  {
    const harness = new Harness('hang')
    try {
      const sent = await harness.call('antigravity_send', { message: 'HANG here' })
      check('hang accepted', sent.status === 'accepted', sent.status)
      const read = await harness.call('antigravity_read', { job_id: sent.jobId })
      check('read-only progress is not a reply', read.status === 'accepted' && read.reply === '', read.status)
      const waited = await harness.call('antigravity_wait', {
        job_id: sent.jobId,
        timeout_sec: 10,
      })
      check('wait timeout code', waited.code === 'wait_timeout', waited.code)
      check('wait timeout keeps status', waited.status === 'accepted', waited.status)
      check('wait timeout returns job id', waited.jobId === sent.jobId)
      check('timeout did not wake', harness.wakes.length === 0)
      const after = await harness.call('antigravity_read', { job_id: sent.jobId })
      check('job still queryable after timeout', after.status === 'accepted' && after.reply === '')
      const prompts = harness.events().filter((event) => event.event === 'prompt')
      check('timeout did not resend', prompts.length === 1, String(prompts.length))
    } finally {
      await harness.close()
    }
  }

  // 7. Successful prompt with wait=true suppresses the automatic wake.
  {
    const harness = new Harness('wait')
    try {
      const waited = await harness.call('antigravity_send', {
        message: 'wait for me',
        wait: true,
        timeout_sec: 10,
      })
      check('send wait replied', waited.status === 'replied', waited.status)
      check('send wait suppresses wake', waited.wakeState === 'suppressed', waited.wakeState)
      check('send wait delivered zero wakes', harness.wakes.length === 0)
    } finally {
      await harness.close()
    }
  }

  // 8. Empty and truncated prompts are not final replies and do not wake.
  {
    const harness = new Harness('stop-reasons')
    try {
      const empty = await harness.call('antigravity_send', { message: 'EMPTY answer' })
      const emptySettled = await settle(harness, empty.jobId)
      check('empty reply fails', emptySettled.status === 'failed' && emptySettled.code === 'empty_reply', emptySettled.code)
      const max = await harness.call('antigravity_send', { message: 'MAX tokens' })
      const maxSettled = await settle(harness, max.jobId)
      check('max_tokens fails', maxSettled.status === 'failed' && maxSettled.code === 'truncated', maxSettled.code)
      check('stop failures do not wake', harness.wakes.length === 0)
    } finally {
      await harness.close()
    }
  }

  // 9. Concurrency: one in-flight prompt per session, busy is explicit.
  {
    const harness = new Harness('busy')
    try {
      const listed = await harness.call('antigravity_config', {})
      const first = await harness.call('antigravity_send', {
        conversation_id: listed.sessionId,
        message: 'LATE:600 first',
      })
      let busy = null
      try {
        await harness.call('antigravity_send', {
          conversation_id: listed.sessionId,
          message: 'second',
        })
      } catch (error) {
        busy = error
      }
      check('same-session concurrency rejected', busy?.code === 'busy', busy?.message)
      const firstSettled = await settle(harness, first.jobId)
      check('first concurrency reply', firstSettled.status === 'replied', firstSettled.status)
      const second = await harness.call('antigravity_send', {
        conversation_id: listed.sessionId,
        message: 'after first',
      })
      const secondSettled = await settle(harness, second.jobId)
      check('session reusable after reply', secondSettled.status === 'replied', secondSettled.status)
      check(
        'only one prompt while busy',
        harness.events().filter((event) => event.event === 'prompt').length === 2,
      )
    } finally {
      await harness.close()
    }
  }

  // 10. Ownership and ambiguous legacy selector.
  {
    const harness = new Harness('ownership')
    try {
      const listed = await harness.call('antigravity_config', {})
      const first = await harness.call('antigravity_send', {
        conversation_id: listed.sessionId,
        message: 'owner only',
        wait: true,
        timeout_sec: 10,
      })
      check('owner sent', first.status === 'replied', first.status)
      let forbidden = null
      try {
        await harness.call('antigravity_read', { job_id: first.jobId }, 'agent-b')
      } catch (error) {
        forbidden = error
      }
      check('other agent cannot read job', forbidden?.code === 'forbidden', forbidden?.message)
      let forbiddenSend = null
      try {
        await harness.call(
          'antigravity_send',
          { conversation_id: listed.sessionId, message: 'hijack' },
          'agent-b',
        )
      } catch (error) {
        forbiddenSend = error
      }
      check('other agent cannot send into owned session', forbiddenSend?.code === 'forbidden')
      const second = await harness.call('antigravity_send', {
        conversation_id: listed.sessionId,
        message: 'second owner job',
        wait: true,
        timeout_sec: 10,
      })
      let ambiguous = null
      try {
        await harness.call('antigravity_read', { conversation_id: listed.sessionId })
      } catch (error) {
        ambiguous = error
      }
      check('two jobs make legacy selector ambiguous', ambiguous?.code === 'ambiguous_job', ambiguous?.message)
      check('job id still works', (await harness.call('antigravity_read', { job_id: second.jobId })).jobId === second.jobId)
    } finally {
      await harness.close()
    }
  }

  // 11. Unknown continuation fails before the prompt.
  {
    const harness = new Harness('unknown-session')
    try {
      const sent = await harness.call('antigravity_send', {
        conversation_id: 'missing-session',
        message: 'should not send',
      })
      const listed = await harness.call('antigravity_list', {})
      check('unknown session not sent', sent.status === 'not_sent' && sent.code === 'workspace_binding_unknown', `${sent.status}/${sent.code}`)
      check('unknown session job not_sent', listed.jobs[0]?.status === 'not_sent', listed.jobs[0]?.status)
      check('unknown session no prompt', !harness.events().some((event) => event.event === 'prompt'))
    } finally {
      await harness.close()
    }
  }

  // 12. Reload recovery never resends; pre-prompt work is not_sent.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-reload-'))
    const state = {
      version: 3,
      owners: { sess: 'agent-a' },
      locks: { sess: 'agj-prompting' },
      legacy: {},
      jobs: {
        'agj-prompting': {
          jobId: 'agj-prompting',
          ownerAgentId: 'agent-a',
          conversationId: 'sess',
          targetKind: 'acp_session',
          kind: 'continue',
          status: 'accepted',
          phase: 'prompting',
          code: '',
          message: '',
          requested: {
            model: '',
            effort: '',
            profile: '',
            title: '',
            pathRefs: [],
            attachments: 0,
            attachmentInfo: [],
          },
          effective: { model: '', effort: '', profile: '', source: '', verified: false },
          configOptions: [],
          permissions: [],
          title: '',
          reply: null,
          wakeState: 'none',
          wakeTries: 0,
          ack: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        'agj-creating': {
          jobId: 'agj-creating',
          ownerAgentId: 'agent-a',
          conversationId: '',
          targetKind: 'acp_session',
          kind: 'create',
          status: 'acceptance_unknown',
          phase: 'creating',
          code: '',
          message: '',
          requested: {
            model: '',
            effort: '',
            profile: '',
            title: '',
            pathRefs: [],
            attachments: 0,
            attachmentInfo: [],
          },
          effective: { model: '', effort: '', profile: '', source: '', verified: false },
          configOptions: [],
          permissions: [],
          title: '',
          reply: null,
          wakeState: 'none',
          wakeTries: 0,
          ack: '',
          createdAt: '2026-01-01T00:00:01.000Z',
          updatedAt: '2026-01-01T00:00:01.000Z',
        },
      },
    }
    const harness = new Harness('reload', { stateSeed: state })
    try {
      const prompting = await harness.call('antigravity_read', { job_id: 'agj-prompting' })
      check(
        'prompting recovery is acceptance_unknown',
        prompting.status === 'acceptance_unknown' &&
          prompting.code === 'dispatch_interrupted' &&
          prompting.wakeState === 'none',
        `${prompting.status}/${prompting.code}`,
      )
      const creating = await harness.call('antigravity_read', { job_id: 'agj-creating' })
      check(
        'pre-prompt recovery is not_sent',
        creating.status === 'not_sent' && creating.code === 'dispatch_interrupted_before_prompt',
        `${creating.status}/${creating.code}`,
      )
      check('recovery sent no prompt', !harness.events().some((event) => event.event === 'prompt'))
    } finally {
      await harness.close()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 12b. Old state versions stay readable, but are never dispatched or woken.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-legacy-'))
    const state = {
      version: 2,
      owners: {},
      locks: {},
      legacy: { conversations: { 'desktop-uuid': { pending: [] } } },
      jobs: {
        'agj-old': {
          jobId: 'agj-old',
          ownerAgentId: 'agent-a',
          conversationId: 'desktop-uuid',
          status: 'accepted',
          phase: 'prompting',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    }
    const harness = new Harness('legacy', { stateSeed: state })
    try {
      const read = await harness.call('antigravity_read', { job_id: 'agj-old' })
      check(
        'legacy job is failed read-only',
        read.status === 'failed' && read.code === 'legacy_state',
        `${read.status}/${read.code}`,
      )
      check('legacy job has schema-safe fields', read.targetKind === 'acp_session' && read.desktopConversationId === '')
      const listed = await harness.call('antigravity_list', {})
      check(
        'legacy job remains listable without prompting',
        listed.jobs.some((job) => job.jobId === 'agj-old' && job.status === 'failed'),
      )
      check('legacy job sent no prompt', !harness.events().some((event) => event.event === 'prompt'))
      check('legacy job did not wake', harness.wakes.length === 0)
    } finally {
      await harness.close()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 13. Effective write and completion receipt through the mock agent.
  {
    const harness = new Harness('write')
    const target = join(harness.temp, 'written.txt')
    try {
      const sent = await harness.call('antigravity_send', {
        message: `WRITE:${target}|hello from mock`,
      })
      check('write prompt accepted', sent.status === 'accepted', sent.status)
      const settled = await settle(harness, sent.jobId)
      check('write prompt replied', settled.status === 'replied', settled.status)
      check('write actually landed', readFileSync(target, 'utf8') === 'hello from mock')
      check(
        'write completion receipt',
        settled.reply === `WROTE ${sha256('hello from mock')}`,
        settled.reply,
      )
      check('write woke once', harness.wakes.length === 1, String(harness.wakes.length))
      const reread = await harness.call('antigravity_read', { job_id: sent.jobId })
      check('write reply is re-readable', reread.reply === settled.reply)
      check('write read does not wake again', harness.wakes.length === 1, String(harness.wakes.length))
    } finally {
      await harness.close()
    }
  }

  // 14. Input validation paths are rejected before any job.
  {
    const harness = new Harness('validation')
    try {
      let relative = null
      let missing = null
      let directory = null
      try {
        await harness.call('antigravity_send', { message: 'x', path_refs: ['relative.txt'] })
      } catch (error) {
        relative = error
      }
      try {
        await harness.call('antigravity_send', {
          message: 'x',
          attachments: [join(harness.temp, 'missing.txt')],
        })
      } catch (error) {
        missing = error
      }
      try {
        await harness.call('antigravity_send', { message: 'x', path_refs: [harness.temp] })
      } catch (error) {
        directory = error
      }
      check('relative path rejected', relative?.code === 'invalid_path')
      check('missing attachment rejected', missing?.code === 'invalid_path')
      check('directory reference rejected', directory?.code === 'invalid_path')
      check('validation created no jobs', (await harness.call('antigravity_list', {})).jobs.length === 0)
    } finally {
      await harness.close()
    }
  }

  // 15. Profile is explicitly unsupported, not silently ignored.
  {
    const harness = new Harness('profile')
    try {
      let error = null
      try {
        await harness.call('antigravity_send', { message: 'x', profile: 'work' })
      } catch (caught) {
        error = caught
      }
      check('profile rejected explicitly', error?.code === 'unsupported_capability', error?.message)
      check('profile created no job', (await harness.call('antigravity_list', {})).jobs.length === 0)
    } finally {
      await harness.close()
    }
  }

  // 16. List only shows the caller's jobs.
  {
    const harness = new Harness('list-owner')
    try {
      await harness.call('antigravity_send', { message: 'mine', wait: true, timeout_sec: 10 })
      const mine = await harness.call('antigravity_list', {})
      const other = await harness.call('antigravity_list', {}, 'agent-b')
      check('list shows own job', mine.jobs.length === 1)
      check('list hides other agent jobs', other.jobs.length === 0)
    } finally {
      await harness.close()
    }
  }

  // 17. Explicit cancel uses session/cancel and the actual stopReason.
  {
    const harness = new Harness('cancel')
    try {
      const sent = await harness.call('antigravity_send', { message: 'CANCEL-ME please stop' })
      check('cancel target accepted', sent.status === 'accepted', sent.status)
      const cancelled = await harness.call('antigravity_cancel', {
        job_id: sent.jobId,
        timeout_sec: 2,
      })
      check('cancel updated from stopReason', cancelled.status === 'failed' && cancelled.code === 'cancelled', `${cancelled.status}/${cancelled.code}`)
      check('cancel exposes actual stopReason', cancelled.stopReason === 'cancelled', cancelled.stopReason)
      check('cancel marked the request', cancelled.cancelRequested === true)
      check('cancel sent session/cancel', harness.events().some((event) => event.event === 'cancel'))
      check('cancel did not wake', harness.wakes.length === 0)
      let forbidden
      try {
        await harness.call('antigravity_cancel', { job_id: sent.jobId }, 'agent-b')
      } catch (error) {
        forbidden = error
      }
      check('other agent cannot cancel job', forbidden?.code === 'forbidden')
    } finally {
      await harness.close()
    }
  }

  // 18. Multiple waiters keep suppressing wake until the last one leaves.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-waiters-'))
    let wakes = 0
    const agent = { id: 'agent-a', followup: () => { wakes += 1 } }
    const bridge = new Bridge(
      { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } },
      defaultConfig({
        stateFile: join(temp, 'state.json'),
        backend: {},
        messageFactory: ({ content, source }) => ({ content, source }),
      }),
    )
    try {
      const { job } = bridge.beginSend({
        agentId: 'agent-a',
        message: 'waiters',
        requested: {},
      })
      bridge.markAccepted(job, {})
      bridge.beginWaiter(job.jobId)
      bridge.beginWaiter(job.jobId)
      check('two waiters counted', bridge.waiterCount(job.jobId) === 2)
      bridge.endWaiter(job.jobId)
      check('one waiter remains after first leaves', bridge.waiterCount(job.jobId) === 1)
      bridge.finishReply(job, { text: 'done', stopReason: 'end_turn' })
      check('first waiter did not allow wake', (await bridge.maybeWake(job)) === false)
      check('no wake while another waiter remains', wakes === 0)
      bridge.endWaiter(job.jobId)
      check('all waiters cleared', bridge.waiterCount(job.jobId) === 0)
      check('wake after last waiter', (await bridge.maybeWake(job)) === true)
      check('wake delivered once', wakes === 1)
    } finally {
      bridge.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 19. Concurrent completion/tick wake attempts deliver exactly once; a
  // followup that throws is never retried because it may already be queued.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-wake-once-'))
    const stateFile = join(temp, 'state.json')
    let wakes = 0
    let followupThrows = false
    const agent = {
      id: 'agent-a',
      followup: () => {
        wakes += 1
        if (followupThrows) throw new Error('followup may already be queued')
      },
    }
    const ctx = { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } }
    const config = defaultConfig({
      stateFile,
      backend: {},
      messageFactory: async ({ content, source }) => {
        await sleep(20)
        return { content, source }
      },
    })
    const bridge = new Bridge(ctx, config)
    try {
      const first = bridge.beginSend({ agentId: 'agent-a', message: 'wake once', requested: {} })
      bridge.markAccepted(first.job, {})
      bridge.completeJob(first.job, {
        text: 'one',
        stopReason: 'end_turn',
        tools: [],
        permissions: [],
      })
      await bridge.tick()
      await sleep(60)
      check('completion/tick overlap delivered once', wakes === 1, String(wakes))
      check('completion/tick overlap reaches delivered', first.job.wakeState === 'delivered', first.job.wakeState)

      const second = bridge.beginSend({ agentId: 'agent-a', message: 'wake throws', requested: {} })
      bridge.markAccepted(second.job, {})
      bridge.finishReply(second.job, { text: 'two', stopReason: 'end_turn' })
      followupThrows = true
      check('throwing wake is not reported delivered', (await bridge.maybeWake(second.job)) === false)
      // 0.6.2: a wake failure that did not reach the agent is retried with backoff,
      check('throwing wake stays retryable', second.job.wakeState === 'pending', second.job.wakeState)
      check('throwing wake persists pendingWake', second.job.pendingWake?.attempts === 1, JSON.stringify(second.job.pendingWake))
      const beforeRetry = wakes
      check('retry waits for its backoff', (await bridge.maybeWake(second.job)) === false)
      check('no followup before backoff elapses', wakes === beforeRetry, String(wakes))
      followupThrows = false
      second.job.pendingWake.nextAt = Date.now() - 1
      check('retry delivers the cached result', (await bridge.maybeWake(second.job)) === true)
      check('retry is marked wakeDeliveredVia=retry', second.job.wakeDeliveredVia === 'retry', second.job.wakeDeliveredVia)
      check('retry clears pendingWake', !second.job.pendingWake)
    } finally {
      bridge.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 20. Reload converts a persisted delivering wake to delivery_unknown and
  // never re-wakes a job that may already have entered followup.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-wake-reload-'))
    const stateFile = join(temp, 'state.json')
    let wakes = 0
    const agent = { id: 'agent-a', followup: () => { wakes += 1 } }
    const ctx = { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } }
    const config = defaultConfig({
      stateFile,
      backend: {},
      messageFactory: ({ content, source }) => ({ content, source }),
    })
    const first = new Bridge(ctx, config)
    let jobId
    try {
      const sent = first.beginSend({ agentId: 'agent-a', message: 'reload wake', requested: {} })
      jobId = sent.job.jobId
      first.markAccepted(sent.job, {})
      first.finishReply(sent.job, { text: 'three', stopReason: 'end_turn' })
    } finally {
      first.dispose()
    }
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'))
    raw.jobs[jobId].wakeState = 'delivering'
    writeFileSync(stateFile, JSON.stringify(raw, null, 2), 'utf8')
    const second = new Bridge(ctx, config)
    try {
      check('reload marks delivering unknown', second.job(jobId).wakeState === 'delivery_unknown', second.job(jobId).wakeState)
      await second.tick()
      check('reload does not re-wake', wakes === 0, String(wakes))
    } finally {
      second.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 20b. A wake checkpoint that cannot be persisted must block followup; after
  // the write path recovers the same pending job may wake exactly once.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-wake-checkpoint-'))
    const stateFile = join(temp, 'state.json')
    let wakes = 0
    const agent = { id: 'agent-a', followup: () => { wakes += 1 } }
    const ctx = { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } }
    const bridge = new Bridge(ctx, defaultConfig({
      stateFile,
      backend: {},
      messageFactory: ({ content, source }) => ({ content, source }),
    }))
    try {
      const sent = bridge.beginSend({ agentId: 'agent-a', message: 'checkpoint', requested: {} })
      bridge.markAccepted(sent.job, {})
      bridge.finishReply(sent.job, { text: 'checkpoint reply', stopReason: 'end_turn' })
      mkdirSync(`${stateFile}.tmp`)
      check('failed checkpoint blocks wake', (await bridge.maybeWake(sent.job)) === false)
      check('failed checkpoint keeps pending in memory', sent.job.wakeState === 'pending', sent.job.wakeState)
      check('failed checkpoint sends no followup', wakes === 0, String(wakes))
      const blockedDisk = JSON.parse(readFileSync(stateFile, 'utf8'))
      check('failed checkpoint leaves disk pending', blockedDisk.jobs[sent.job.jobId].wakeState === 'pending', blockedDisk.jobs[sent.job.jobId].wakeState)
      rmSync(`${stateFile}.tmp`, { recursive: true, force: true })
      check('wake succeeds after checkpoint recovers', (await bridge.maybeWake(sent.job)) === true)
      check('recovered checkpoint wakes once', wakes === 1, String(wakes))
      check('recovered checkpoint is delivered', sent.job.wakeState === 'delivered', sent.job.wakeState)
    } finally {
      bridge.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 20c. If the delivered marker cannot be persisted after followup, keep the
  // durable delivering checkpoint; reload must become delivery_unknown and
  // must not wake the same owner again.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-wake-post-'))
    const stateFile = join(temp, 'state.json')
    let wakes = 0
    const agent = { id: 'agent-a', followup: () => { wakes += 1 } }
    const ctx = { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } }
    const config = defaultConfig({
      stateFile,
      backend: {},
      messageFactory: ({ content, source }) => {
        // The checkpoint has already been written. Break the next state write
        // so followup succeeds but the delivered marker cannot be persisted.
        mkdirSync(`${stateFile}.tmp`)
        return { content, source }
      },
    })
    const first = new Bridge(ctx, config)
    let jobId
    try {
      const sent = first.beginSend({ agentId: 'agent-a', message: 'post-followup', requested: {} })
      jobId = sent.job.jobId
      first.markAccepted(sent.job, {})
      first.finishReply(sent.job, { text: 'post reply', stopReason: 'end_turn' })
      check('post-followup wake still delivers', (await first.maybeWake(sent.job)) === true)
      check('post-followup wake sends one followup', wakes === 1, String(wakes))
      check('failed delivered marker is unknown', sent.job.wakeState === 'delivery_unknown', sent.job.wakeState)
      const deliveredDisk = JSON.parse(readFileSync(stateFile, 'utf8'))
      check('failed delivered marker keeps disk delivering', deliveredDisk.jobs[jobId].wakeState === 'delivering', deliveredDisk.jobs[jobId].wakeState)
    } finally {
      first.dispose()
    }
    const second = new Bridge(ctx, config)
    try {
      check('reload after failed delivered marker is unknown', second.job(jobId).wakeState === 'delivery_unknown', second.job(jobId).wakeState)
      await second.tick()
      check('reload after failed delivered marker does not re-wake', wakes === 1, String(wakes))
    } finally {
      second.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 21. A session/prompt JSON-RPC error is acceptance-unknown, not a safe retry.
  {
    const harness = new Harness('prompt-reject')
    try {
      const sent = await harness.call('antigravity_send', { message: 'REJECT-PROMPT please' })
      check('prompt rejection was written once', sent.status === 'accepted', sent.status)
      const settled = await settle(harness, sent.jobId)
      check('prompt rejection is unknown', settled.status === 'acceptance_unknown', settled.status)
      check('prompt rejection code', settled.code === 'acceptance_unknown', settled.code)
      check('prompt rejection did not wake', harness.wakes.length === 0)
      const prompts = harness.events().filter((event) => event.event === 'prompt')
      check('prompt rejection was not resent', prompts.length === 1, String(prompts.length))
      const reread = await harness.call('antigravity_read', { job_id: sent.jobId })
      check('prompt rejection stays readable', reread.status === 'acceptance_unknown')
    } finally {
      await harness.close()
    }
  }

  // 22. The reproduced case: session/new succeeds, then the state file becomes
  // unwritable before session/prompt. The prompt must not be written, and the
  // job must remain a safe not_sent with its jobId and target.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-pre-prompt-save-'))
    const stateFile = join(temp, 'state.json')
    const mockStateFile = join(temp, 'mock-state.json')
    const logPath = join(temp, 'events.jsonl')
    const target = join(temp, 'pre-prompt-must-not-exist.txt')
    let wakes = 0
    const agent = { id: 'agent-a', followup: () => { wakes += 1 } }
    const ctx = { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } }
    const base = acpBackend(
      {
        agyExecutable: process.execPath,
        agyArgs: [
          mockPath,
          `--state=${mockStateFile}`,
          `--log=${logPath}`,
          `--write-root=${temp}`,
        ],
        cwd: temp,
      },
      { warn: () => {} },
    )
    let prompts = 0
    const backend = {
      ...base,
      createSession: async (options) => {
        const session = await base.createSession(options)
        mkdirSync(`${stateFile}.tmp`)
        return session
      },
      promptSession: (options) => {
        prompts += 1
        return base.promptSession(options)
      },
    }
    const bridge = new Bridge(
      ctx,
      defaultConfig({
        stateFile,
        backend,
        cwd: temp,
        waitPollMs: 50,
        messageFactory: ({ content, source }) => ({ content, source }),
      }),
    )
    let jobId
    try {
      const { job } = bridge.beginSend({ agentId: 'agent-a', message: 'pre-prompt', requested: {} })
      jobId = job.jobId
      await bridge.dispatch(job, {
        message: `WRITE:${target}|must not be written`,
        requested: {},
        attachments: [],
        cwd: temp,
      })
      check('pre-prompt save failure is not_sent', job.status === 'not_sent', job.status)
      check('pre-prompt save failure code', job.code === 'state_write_failed', job.code)
      check('pre-prompt save failure keeps jobId', job.jobId === jobId && job.jobId.startsWith('agj-'), job.jobId)
      check('pre-prompt save failure keeps target', job.conversationId !== '', job.conversationId)
      check('pre-prompt save failure sends no prompt', prompts === 0, String(prompts))
      check('pre-prompt save failure writes no file', !existsSync(target))
      check('pre-prompt save failure wakes nobody', wakes === 0, String(wakes))
      const events = readEvents(logPath)
      check('pre-prompt save failure did create the ACP session', events.some((event) => event.event === 'session_new'))
      check('pre-prompt save failure logged no prompt', !events.some((event) => event.event === 'prompt'))
      const blockedDisk = JSON.parse(readFileSync(stateFile, 'utf8'))
      check(
        'blocked disk did not record prompting',
        blockedDisk.jobs[jobId].phase !== 'prompting',
        blockedDisk.jobs[jobId].phase,
      )
      rmSync(`${stateFile}.tmp`, { recursive: true, force: true })
      const reloaded = new Bridge(
        ctx,
        defaultConfig({
          stateFile,
          backend: {},
          cwd: temp,
          waitPollMs: 50,
          messageFactory: ({ content, source }) => ({ content, source }),
        }),
      )
      try {
        const recovered = reloaded.job(jobId)
        check(
          'reload keeps unpublished request retryable',
          recovered.status === 'not_sent' && recovered.code === 'dispatch_interrupted_before_prompt',
          `${recovered.status}/${recovered.code}`,
        )
        check('reload did not resend the blocked request', prompts === 0, String(prompts))
        check('reload wrote no file', !existsSync(target))
        await reloaded.tick()
        check('tick did not resend the blocked request', prompts === 0, String(prompts))
      } finally {
        reloaded.dispose()
      }
    } finally {
      await base.close()
      await sleep(150)
      try {
        rmSync(temp, { recursive: true, force: true })
      } catch {
        // The mock may briefly hold its cwd on Windows; assertions already ran.
      }
    }
  }

  // 22b. If session/prompt was actually written but the following state commit
  // fails, a reload must classify it as acceptance_unknown, never not_sent, and
  // must not automatically send a second prompt.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-post-prompt-save-'))
    const stateFile = join(temp, 'state.json')
    const mockStateFile = join(temp, 'mock-state.json')
    const logPath = join(temp, 'events.jsonl')
    const target = join(temp, 'post-prompt-written.txt')
    let wakes = 0
    const agent = { id: 'agent-a', followup: () => { wakes += 1 } }
    const ctx = { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } }
    const base = acpBackend(
      {
        agyExecutable: process.execPath,
        agyArgs: [
          mockPath,
          `--state=${mockStateFile}`,
          `--log=${logPath}`,
          `--write-root=${temp}`,
        ],
        cwd: temp,
      },
      { warn: () => {} },
    )
    let prompts = 0
    const backend = {
      ...base,
      promptSession: (options) => {
        prompts += 1
        const promise = base.promptSession(options)
        mkdirSync(`${stateFile}.tmp`)
        return promise
      },
    }
    const bridge = new Bridge(
      ctx,
      defaultConfig({
        stateFile,
        backend,
        cwd: temp,
        waitPollMs: 50,
        messageFactory: ({ content, source }) => ({ content, source }),
      }),
    )
    let jobId
    try {
      const { job } = bridge.beginSend({ agentId: 'agent-a', message: 'post-prompt', requested: {} })
      jobId = job.jobId
      await bridge.dispatch(job, {
        message: `WRITE:${target}|sent before state commit`,
        requested: {},
        attachments: [],
        cwd: temp,
      })
      const deadline = Date.now() + 1500
      while (!existsSync(target) && Date.now() < deadline) await sleep(20)
      check('post-prompt save failure actually sent one prompt', prompts === 1, String(prompts))
      check('post-prompt save failure wrote the synthetic file', existsSync(target))
      const blockedDisk = JSON.parse(readFileSync(stateFile, 'utf8'))
      check(
        'post-prompt blocked disk keeps prompting intent',
        blockedDisk.jobs[jobId].phase === 'prompting',
        blockedDisk.jobs[jobId].phase,
      )
      rmSync(`${stateFile}.tmp`, { recursive: true, force: true })
      const reloaded = new Bridge(
        ctx,
        defaultConfig({
          stateFile,
          backend: {},
          cwd: temp,
          waitPollMs: 50,
          messageFactory: ({ content, source }) => ({ content, source }),
        }),
      )
      try {
        const recovered = reloaded.job(jobId)
        check(
          'reload after sent-but-uncommitted is acceptance_unknown',
          recovered.status === 'acceptance_unknown',
          recovered.status,
        )
        check('reload after sent-but-uncommitted uses dispatch_interrupted', recovered.code === 'dispatch_interrupted', recovered.code)
        const before = prompts
        await reloaded.tick()
        await sleep(30)
        check('reload after sent-but-uncommitted does not resend', prompts === before, String(prompts))
      } finally {
        reloaded.dispose()
      }
    } finally {
      await base.close()
      await sleep(150)
      try {
        rmSync(temp, { recursive: true, force: true })
      } catch {
        // The mock may briefly hold its cwd on Windows; assertions already ran.
      }
    }
  }

  // 22d. Continuation uses the same pre-prompt save gate: a failed state commit
  // after resume returns must not write session/prompt or leave a stale lock.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-continue-save-'))
    const stateFile = join(temp, 'state.json')
    let prompts = 0
    const backend = {
      resumeSession: async () => {
        mkdirSync(`${stateFile}.tmp`)
        return { sessionId: 'acp-existing', configOptions: [] }
      },
      promptSession: () => {
        prompts += 1
        return Promise.resolve({ stopReason: 'end_turn', text: 'unexpected' })
      },
    }
    const bridge = new Bridge(
      { agents: { get: () => undefined } },
      defaultConfig({
        stateFile,
        backend,
        cwd: temp,
        messageFactory: ({ content, source }) => ({ content, source }),
      }),
    )
    let jobId
    // This fixture represents a previously bound session, not a legacy unknown id.
    bridge.state.workspaces['acp-existing'] = temp
    try {
      const { job } = bridge.beginSend({
        agentId: 'agent-a',
        conversationId: 'acp-existing',
        message: 'continue blocked',
        requested: {},
      })
      jobId = job.jobId
      await bridge.dispatch(job, {
        message: 'continue blocked',
        requested: {},
        attachments: [],
        cwd: temp,
      })
      check('continue pre-prompt save failure is not_sent', job.status === 'not_sent', job.status)
      check('continue pre-prompt save failure code', job.code === 'state_write_failed', job.code)
      check('continue pre-prompt save failure sends no prompt', prompts === 0, String(prompts))
      check('continue pre-prompt save failure keeps target', job.conversationId === 'acp-existing')
      check(
        'continue pre-prompt save failure releases only its own lock',
        bridge.state.locks['acp-existing'] === undefined,
        bridge.state.locks['acp-existing'],
      )
      check('continue pre-prompt save failure keeps jobId', job.jobId === jobId)
    } finally {
      rmSync(`${stateFile}.tmp`, { recursive: true, force: true })
      bridge.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 22c. The pre-prompt failure path must only release the failing job's own
  // lock. A target that is already owned by another in-flight job stays locked.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-save-lock-guard-'))
    const stateFile = join(temp, 'state.json')
    const backend = {
      createSession: async () => {
        mkdirSync(`${stateFile}.tmp`)
        return { sessionId: 'acp-shared', configOptions: [] }
      },
    }
    const bridge = new Bridge(
      { agents: { get: () => undefined } },
      defaultConfig({
        stateFile,
        backend,
        cwd: temp,
        messageFactory: ({ content, source }) => ({ content, source }),
      }),
    )
    try {
      const first = bridge.beginSend({
        agentId: 'agent-a',
        conversationId: 'acp-shared',
        message: 'existing in-flight',
        requested: {},
      })
      const second = bridge.beginSend({ agentId: 'agent-a', message: 'new target collides', requested: {} })
      await bridge.dispatch(second.job, {
        message: 'new target collides',
        requested: {},
        attachments: [],
        cwd: temp,
      })
      check('colliding create save failure is not_sent', second.job.status === 'not_sent', second.job.status)
      check('colliding create save failure code', second.job.code === 'state_write_failed', second.job.code)
      check(
        'save failure keeps the other job lock',
        bridge.state.locks['acp-shared'] === first.job.jobId,
        bridge.state.locks['acp-shared'],
      )
      check('save failure did not change the other job owner', bridge.state.owners['acp-shared'] === 'agent-a')
      check('save failure did not wake', bridge.state.jobs[first.job.jobId].wakeState === 'none')
    } finally {
      rmSync(`${stateFile}.tmp`, { recursive: true, force: true })
      bridge.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }
// 23. A config-created ACP session is owned by the calling DSH agent. The
  // same agent may continue it; another agent cannot read or reconfigure it, and
  // a live prompt makes config resume refuse rather than replace its collector.
  {
    const harness = new Harness('r1-config-owner')
    try {
      const created = await harness.call('antigravity_config', {})
      check('config-created session', created.created === true && created.sessionId !== '')
      const continued = await harness.call('antigravity_send', {
        conversation_id: created.sessionId,
        message: 'owned continuation',
      })
      check('config-created session continues for its owner', continued.status === 'accepted' || continued.status === 'replied', continued.status)
      const reply = await settle(harness, continued.jobId)
      check('config-created continuation replied', reply.status === 'replied', reply.status)

      let crossOwner = null
      try {
        await harness.call('antigravity_config', { conversation_id: created.sessionId }, 'agent-b')
      } catch (error) {
        crossOwner = error
      }
      check('cross-owner config is forbidden', crossOwner?.code === 'forbidden', crossOwner?.code)

      const late = await harness.call('antigravity_send', {
        message: 'LATE:600',
        model: 'test-model-a',
      })
      let busy = null
      try {
        await harness.call('antigravity_config', { conversation_id: late.conversationId })
      } catch (error) {
        busy = error
      }
      check('config during active prompt is busy', busy?.code === 'busy', busy?.code)
      await harness.call('antigravity_cancel', { job_id: late.jobId })
    } finally {
      await harness.close()
    }
  }

  // 23b. The ACP client itself refuses resume/load while a prompt collector is
  // active, so a direct backend caller cannot silently replace it either.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-r1-active-'))
    const backend = acpBackend(
      {
        agyExecutable: process.execPath,
        agyArgs: [
          mockPath,
          `--state=${join(temp, 'mock-state.json')}`,
          `--log=${join(temp, 'events.jsonl')}`,
        ],
        cwd: temp,
      },
      { warn: () => {} },
    )
    try {
      const session = await backend.createSession({ cwd: temp })
      const prompt = backend.promptSession({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'HANG' }],
      })
      await sleep(120)
      let resumeError = null
      try {
        await backend.resumeSession({ sessionId: session.sessionId, cwd: temp })
      } catch (error) {
        resumeError = error
      }
      check('active prompt blocks direct resume', resumeError?.code === 'busy', resumeError?.code)
      await backend.cancelSession(session.sessionId)
      const result = await prompt
      check('direct active collector still completes after cancel', result.stopReason === 'cancelled', result.stopReason)
    } finally {
      await backend.close()
      await sleep(150)
      try {
        rmSync(temp, { recursive: true, force: true })
      } catch {
        // Windows may briefly hold the mock cwd; assertions already ran.
      }
    }
  }

  // 24. A real stdin failure after session/prompt was written is an unknown
  // outcome. Injected through AcpClient's transport error path: the job becomes
  // acceptance_unknown, keeps its lock, stays readable, and is never resent.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-r2-stdin-'))
    const stateFile = join(temp, 'state.json')
    const client = new AcpClient(
      {
        agyExecutable: process.execPath,
        agyArgs: [
          mockPath,
          `--state=${join(temp, 'mock-state.json')}`,
          `--log=${join(temp, 'events.jsonl')}`,
        ],
        cwd: temp,
      },
      { warn: () => {} },
    )
    const backend = {
      ready: () => client.ready(),
      createSession: ({ cwd }) => client.createSession({ cwd }),
      resumeSession: ({ sessionId, cwd }) => client.resumeSession({ sessionId, cwd }),
      setConfigOption: (sessionId, configId, value) =>
        client.setConfigOption(sessionId, configId, value),
      promptSession: (options) => client.promptSession(options),
      cancelSession: (sessionId) => client.cancelSession(sessionId),
      close: () => client.close(),
    }
    const wakes = []
    const agent = { id: 'agent-a', followup: (message) => wakes.push(message) }
    const bridge = new Bridge(
      { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } },
      defaultConfig({
        stateFile,
        backend,
        cwd: temp,
        waitPollMs: 50,
        messageFactory: ({ content, source }) => ({ content, source }),
      }),
    )
    try {
      const { job } = bridge.beginSend({
        agentId: 'agent-a',
        message: 'HANG',
        requested: {},
      })
      await bridge.dispatch(job, {
        message: 'HANG',
        requested: {},
        attachments: [],
        cwd: temp,
      })
      check('stdin-error prompt was accepted before failure', job.status === 'accepted', job.status)
      client.onStdinError(new Error('simulated EPIPE'), client.child)
      await sleep(120)
      const view = bridge.view(job)
      check('stdin error after receipt is acceptance_unknown', view.status === 'acceptance_unknown', view.status)
      check('stdin error keeps the lock', bridge.state.locks[view.conversationId] === job.jobId)
      let resend = null
      try {
        const second = bridge.beginSend({
          agentId: 'agent-a',
          conversationId: view.conversationId,
          message: 'must not resend',
          requested: {},
        })
        if (second.error) resend = second.error
      } catch (error) {
        resend = error
      }
      check('stdin error forbids automatic resend', resend?.code === 'busy', resend?.code)
      const reread = bridge.view(job)
      check('stdin error job remains queryable', reread.jobId === job.jobId && reread.reply === '')
      check('stdin error did not wake', wakes.length === 0, String(wakes.length))
    } finally {
      bridge.dispose()
      client.close()
      await sleep(150)
      try {
        rmSync(temp, { recursive: true, force: true })
      } catch {
        // Windows may briefly hold the mock cwd; assertions already ran.
      }
    }
  }

  // 25. A config_option_update during a prompt is the actual runtime state. It
  // must be persisted and reported separately from the pre-dispatch confirmation.
  {
    const harness = new Harness('r3-fallback')
    try {
      const sent = await harness.call('antigravity_send', {
        message: 'FALLBACK',
        model: 'test-model-a',
        effort: 'high',
      })
      const view = await settle(harness, sent.jobId)
      check('fallback reply completed', view.status === 'replied', view.status)
      check('fallback confirmed model', view.confirmed?.model === 'test-model-a', view.confirmed?.model)
      check('fallback confirmed effort', view.confirmed?.effort === 'high', view.confirmed?.effort)
      check('fallback actual model', view.effective?.model === 'auto', view.effective?.model)
      check('fallback actual effort', view.effective?.effort === 'medium', view.effective?.effort)
      check('fallback reply is the final assistant text', view.reply === 'FALLBACK-ACTUAL-REPLY', view.reply)
      check('fallback woke once', harness.wakes.length === 1, String(harness.wakes.length))
    } finally {
      await harness.close()
    }
  }

  // 25b. A failed completion still reports the latest actual config and does not
  // wake the original DSH session.
  {
    const harness = new Harness('r3-fallback-max')
    try {
      const sent = await harness.call('antigravity_send', {
        message: 'FALLBACK-MAX',
        model: 'test-model-a',
        effort: 'high',
      })
      const view = await settle(harness, sent.jobId)
      check('fallback max failed', view.status === 'failed' && view.code === 'truncated', `${view.status}/${view.code}`)
      check('fallback max actual model', view.effective?.model === 'auto', view.effective?.model)
      check('fallback max actual effort', view.effective?.effort === 'medium', view.effective?.effort)
      check('fallback max did not wake', harness.wakes.length === 0, String(harness.wakes.length))
    } finally {
      await harness.close()
    }
  }

  // 26. A set_config_option response without complete configOptions cannot be
  // confirmed; a stale currentValue is a real mismatch and must be reported from
  // the service snapshot, never from the old local cache.
  {
    const missing = new Harness('r4-missing-options', { mockArgs: ['--set-missing-options'] })
    try {
      const sent = await missing.call('antigravity_send', { message: 'no complete response', model: 'test-model-a' })
      check('missing config responses are not_sent', sent.status === 'not_sent', sent.status)
      check('missing config response code', sent.code === 'config_incomplete', sent.code)
      check('missing config response sent no prompt', missing.events().filter((event) => event.event === 'prompt').length === 0)
    } finally {
      await missing.close()
    }

    const mismatch = new Harness('r4-mismatch', { mockArgs: ['--set-mismatch'] })
    try {
      const sent = await mismatch.call('antigravity_send', { message: 'mismatch', model: 'test-model-a' })
      check('config mismatch is not_sent', sent.status === 'not_sent', sent.status)
      check('config mismatch code', sent.code === 'config_not_applied', sent.code)
      check('config mismatch reports actual snapshot', sent.effective?.model === 'auto', sent.effective?.model)
      check('config mismatch sent no prompt', mismatch.events().filter((event) => event.event === 'prompt').length === 0)
    } finally {
      await mismatch.close()
    }
  }

  // 27. Grouped select options are valid ACP values and must be flattened, not
  // rejected. The plain child display name still selects the grouped value.
  {
    const harness = new Harness('r5-grouped-options', { mockArgs: ['--grouped-options'] })
    try {
      const created = await harness.call('antigravity_config', {})
      const model = created.configOptions.find((option) => option.id === 'model')
      const names = (model?.options ?? []).map((option) => option.name)
      check('grouped model options are flattened', names.includes('Advanced / Test Model A'), names.join(','))
      const sent = await harness.call('antigravity_send', {
        message: 'grouped selection',
        model: 'Test Model A',
      })
      const view = await settle(harness, sent.jobId)
      check('grouped child name selects the value', view.effective?.model === 'test-model-a', view.effective?.model)
    } finally {
      await harness.close()
    }
  }

  // 28. Text attachments must be valid UTF-8. Invalid bytes are rejected before
  // any prompt is sent, rather than silently replaced with U+FFFD.
  {
    const harness = new Harness('r5-strict-utf8')
    try {
      const invalid = join(harness.temp, 'invalid.txt')
      writeFileSync(invalid, Buffer.from([0xc3, 0x28]))
      const sent = await harness.call('antigravity_send', {
        message: 'invalid utf8',
        attachments: [invalid],
      })
      check('invalid UTF-8 attachment is not_sent', sent.status === 'not_sent', sent.status)
      check('invalid UTF-8 attachment code', sent.code === 'invalid_attachment', sent.code)
      check('invalid UTF-8 attachment sent no prompt', harness.events().filter((event) => event.event === 'prompt').length === 0)
    } finally {
      await harness.close()
    }
  }

  // 29. Antigravity CLI login button rendering, click routing, unauthenticated
  // hint, unknown/acp_authenticate/terminal flows, and zero credential persistence.
  {
    const { createPanelComponent, createPanelController, createRemoteBridge } = await import('../client/panel.js')
    const { AntigravityBridgeService } = await import('../lib/web-remote.js')
    const { Bridge, defaultConfig } = await import('../lib/bridge.js')
    const { readFileSync: readDisk, existsSync: existsDisk } = await import('node:fs')

    const tempDir = join(tmpdir(), `ag-cli-login-${Date.now()}`)
    mkdirSync(tempDir, { recursive: true })
    const stateFile = join(tempDir, 'state.json')
    const launched = []
    let authMethods = [
      { id: 'oauth-personal', name: 'Log in with Google', description: 'Log in with your Google account' },
    ]
    let authenticateMode = 'fail' // 'fail' -> fallback to terminal, 'succeed' -> loggedin

    const mockBackend = {
      kind: 'acp',
      ready: async () => ({
        protocolVersion: 1,
        loadSession: false,
        promptCapabilities: {},
        authMethods,
      }),
      authStatus: async () => ({ status: authMethods.length ? 'unauthenticated' : 'loggedin' }),
      createSession: async () => {
        if (authMethods.length) throw Object.assign(new Error('Authentication required'), { data: { rpcCode: -32000 } })
        return { sessionId: 'login-status-probe' }
      },
      authenticate: async (methodId) => {
        if (authenticateMode === 'fail') throw new Error('No browser available')
        authMethods = []
        return { methodId }
      },
      close: () => {},
    }

    const config = defaultConfig({
      agyExecutable: 'agy.exe',
      agyArgs: ['acp', '--gemini-dir', tempDir],
      cliProbe: async () => ({ installation: 'available', executable: 'agy.exe', version: '1.5.14' }),
      cwd: tempDir,
      stateFile,
      backend: mockBackend,
      cliLoginLauncher: async (opts) => {
        launched.push(opts)
      },
    })
    const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
    const bridge = new Bridge({}, config, noopLogger)
    const service = new AntigravityBridgeService({ ctx: { get: () => undefined }, bridge, config })
    const fakeAgent = { id: 'agent-login-test', session: { id: 'sess-login-1' } }
    const remotePort = createRemoteBridge({
      antigravityBridge: {
        capabilities: () => service.capabilities(fakeAgent),
        dispatch: (req) => service.dispatch(fakeAgent, req),
        status: (req) => service.status(fakeAgent, req),
        reply: (req) => service.reply(fakeAgent, req),
        cancel: (req) => service.cancel(fakeAgent, req),
        authStatus: () => service.authStatus(fakeAgent),
        login: () => service.login(fakeAgent),
      },
    })

    // Render component with minimal React test double and verify button + unauthenticated hint
    function findNodes(node, pred, out = []) {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const item of node) findNodes(item, pred, out)
        return out
      }
      if (pred(node)) out.push(node)
      if (node.props && node.props.children !== undefined) findNodes(node.props.children, pred, out)
      return out
    }
    let currentState
    let stateSetter
    const fakeReact = {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useRef: (init) => ({ current: init }),
      useState: (init) => {
        if (currentState === undefined) currentState = typeof init === 'function' ? init() : init
        return [currentState, (next) => {
          currentState = typeof next === 'function' ? next(currentState) : next
          stateSetter?.(currentState)
        }]
      },
      useEffect: () => {},
    }
    const Panel = createPanelComponent({ React: fakeReact, bridge: remotePort })
    const initialTree = Panel({ sessionId: 'sess-login-1' })
    const loginBtns = findNodes(initialTree, (n) => n.type === 'button' && n.props?.['data-action'] === 'cli-login')
    check('panel renders CLI login button', loginBtns.length === 1 && loginBtns[0].props.children.join('') === '登录 Antigravity CLI')
    const refreshBtns = findNodes(initialTree, (n) => n.type === 'button' && n.props?.['data-action'] === 'cli-auth-refresh')
    check('panel renders CLI auth refresh button', refreshBtns.length === 1)

    // Controller flow: unauthenticated -> terminal fallback -> unknown (never fake loggedin) -> acp_authenticate -> loggedin
    const ctrl = createPanelController({ bridge: remotePort, sessionId: 'sess-login-1' })
    const st1 = await ctrl.refreshAuthStatus()
    check('unauthenticated CLI status detected', st1.authStatus === 'unauthenticated' && ctrl.getState().cliAuthStatus === 'unauthenticated')

    // Render with unauthenticated state to verify hint banner
    currentState = ctrl.getState()
    const unauthTree = Panel({ sessionId: 'sess-login-1' })
    const unauthHints = findNodes(unauthTree, (n) => n.props?.['data-auth-hint'] === 'unauthenticated')
    check('panel renders unauthenticated hint', unauthHints.length === 1)

    // Click routing: trigger login button onClick -> bridge.login -> terminal fallback
    const clickRes = await ctrl.loginCli()
    check('click routing invokes terminal fallback when authenticate fails', clickRes.flow === 'terminal' && launched.length === 1)
    check('rendered login button has onClick handler', typeof loginBtns[0].props.onClick === 'function')
    loginBtns[0].props.onClick()
    await new Promise((r) => setTimeout(r, 20))
    check('rendered button onClick routes to bridge.login', launched.length === 2)
    check('terminal fallback uses verified agy acp --login', launched[0]?.executable === 'agy.exe' && JSON.stringify(launched[0]?.args) === JSON.stringify(['acp', '--login', '--gemini-dir', tempDir]))
    check('terminal fallback keeps status unknown (never fakes loggedin)', ctrl.getState().cliAuthStatus === 'unknown')
    check('terminal fallback provides completion instructions', typeof ctrl.getState().cliAuthMessage === 'string' && ctrl.getState().cliAuthMessage.includes('acp --login'))

    // Official ACP authenticate path when supported & succeeds
    authenticateMode = 'succeed'
    const acpLoginRes = await ctrl.loginCli()
    check('official ACP authenticate succeeds and reports loggedin', acpLoginRes.flow === 'acp_authenticate' && ctrl.getState().cliAuthStatus === 'loggedin')

    // Unknown probe failure never fakes loggedin
    mockBackend.ready = async () => { throw new Error('spawn ENOENT') }
    const unknownRes = await ctrl.refreshAuthStatus()
    check('failed probe reports unknown, never loggedin', unknownRes.authStatus === 'unknown' && ctrl.getState().cliAuthStatus === 'unknown')

    // No credentials persisted to disk and permissionPolicy unchanged
    check('permissionPolicy remains reject', config.permissionPolicy === 'reject')
    const diskText = existsDisk(stateFile) ? readDisk(stateFile, 'utf8') : ''
    check('no credentials persisted on disk', !/(access_token|refresh_token|cookie|password|apiKey)/i.test(diskText))

    ctrl.dispose()
    bridge.dispose()
    rmSync(tempDir, { recursive: true, force: true })
  }

  // 30. Assembly coverage: the native model adapter is mounted by apply(), not
  // hand-built. This is the path round2-test's --live branch used to bypass
  // (Neon E2), so resolveWorkspace / provider id / cwd resolution are exercised
  // through the real plugin entry point.
  {
    const { PROVIDER_ID } = await import('../lib/model-catalog.js')
    const harness = new Harness('r2-assembly', { mountLlm: true })
    try {
      const adapter = harness.adapters.get(PROVIDER_ID)
      check('apply() registers a native adapter on the catalog route', adapter !== undefined, String(harness.llm.registered))

      // The catalog comes from the ACP configOptions the mock advertises; the
      // adapter under test is the one apply() mounted, with the resolveWorkspace
      // closure apply() built.
      const models = await adapter.listModels()
      const model = models[0]?.id
      check('apply-mounted adapter lists the ACP-driven catalog', models.length >= 1 && typeof model === 'string', models.map((m) => m.id).join(','))

      // The Host store is keyed by session id (that is what the plugin's
      // resolveWorkspace closure looks up), so register it under that key.
      const agent = { id: 'agent-assembly', session: { id: 'sess-assembly-1' } }
      harness.agents.set('sess-assembly-1', agent)
      const chunks = []
      const prepared = await adapter.prepareCall(PROVIDER_ID, model)
      for await (const chunk of prepared.stream({
        sessionId: 'sess-assembly-1',
        model,
        messages: [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'assembly hello' }] }],
      })) {
        chunks.push(chunk)
      }
      const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('')
      check('apply-mounted adapter streams through the real resolveWorkspace', text === 'MOCK-REPLY: assembly hello', JSON.stringify(text))
      const promptEvents = harness.events().filter((event) => event.event === 'prompt')
      check('assembly path used the Host workspace, not the plugin cwd', promptEvents.length === 1)

      // A Host session that does not exist must fail with its own code, not a
      // bare Error normalized to UNKNOWN.
      const ghost = await adapter.prepareCall(PROVIDER_ID, model)
      let ghostError = null
      try {
        for await (const _chunk of ghost.stream({
          sessionId: 'missing-session',
          model,
          messages: [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'hi' }] }],
        })) { /* drain */ }
      } catch (error) {
        ghostError = error
      }
      check('unknown Host session keeps workspace_session_unknown', ghostError?.code === 'workspace_session_unknown', ghostError?.code)
      check('unknown Host session carries a stable failure snapshot', ghostError?.failure?.code === 'workspace_session_unknown', JSON.stringify(ghostError?.failure))

      // Disposing the plugin must unregister the adapter through ctx.effect.
      for (const cleanup of [...harness.cleanups].reverse()) await cleanup()
      check('plugin cleanup unregisters the native adapter', harness.adapters.size === 0, String(harness.adapters.size))
    } finally {
      await harness.close()
    }
  }

  // 31. antigravity_reset_session resets only caller's own session, rejects when busy, and writes tombstone for next-turn rebaseline.
  {
    const { PROVIDER_ID } = await import('../lib/model-catalog.js')
    const harness = new Harness('r1-reset-session', { mountLlm: true })
    try {
      const adapter = harness.adapters.get(PROVIDER_ID)
      const models = await adapter.listModels()
      const model = models[0]?.id
      const agent = harness.agent('agent-reset')
      agent.session = { id: 'sess-reset-1' }
      harness.agents.set('sess-reset-1', agent)
      const turn1Chunks = []
      for await (const chunk of adapter.stream({
        sessionId: 'sess-reset-1',
        model,
        messages: [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'hello' }] }],
      })) {
        turn1Chunks.push(chunk)
      }
      check('reset-session turn 1 succeeded', turn1Chunks.at(-1)?.reason?.kind === 'stop')
      check('reset-session created binding', adapter.nativeSessions['sess-reset-1']?.rebaseline !== true)

      // Busy check: activeSessions blocks reset with AGY_ACP_RESET_BUSY (constraint-equivalent to AGY_ACP_ACCEPTANCE_UNKNOWN).
      adapter.activeSessions.add('sess-reset-1')
      let busyErr = null
      try {
        await harness.call('antigravity_reset_session', {}, 'agent-reset')
      } catch (error) {
        busyErr = error
      } finally {
        adapter.activeSessions.delete('sess-reset-1')
      }
      check('reset-session rejects busy session with AGY_ACP_RESET_BUSY and no-resend guard', busyErr?.code === 'AGY_ACP_RESET_BUSY' && /禁止重发同一 prompt/.test(busyErr?.message ?? ''), busyErr?.code)

      // Idle reset: succeeds, writes tombstone, closes liveSessions.
      const resetRes = await harness.call('antigravity_reset_session', {}, 'agent-reset')
      check('reset-session returns sessionId', resetRes.sessionId === 'sess-reset-1', resetRes.sessionId)
      check('reset-session reports hadBinding=true', resetRes.hadBinding === true)
      check('reset-session returns nextTurnBehavior', resetRes.nextTurnBehavior === 'rebaseline_new_session', resetRes.nextTurnBehavior)
      const tombstone = adapter.nativeSessions['sess-reset-1']
      check('reset-session writes tombstone', tombstone?.rebaseline === true && tombstone?.reasonCode === 'manual_reset' && typeof tombstone?.resetAt === 'number' && tombstone?.lastCommittedUserId === 'u1' && tombstone?.consecutiveRebaselines === 0)
      check('reset-session clears liveSessions', adapter.liveSessions.has('sess-reset-1') === false)

      // Next turn with multi-turn history after reset rebaselines instead of AGY_ACP_BINDING_UNKNOWN.
      const turn2Chunks = []
      for await (const chunk of adapter.stream({
        sessionId: 'sess-reset-1',
        model,
        messages: [
          { role: 'user', id: 'u1', content: [{ type: 'text', text: 'hello' }] },
          { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'MOCK-REPLY: hello' }] },
          { role: 'user', id: 'u2', content: [{ type: 'text', text: 'after reset' }] },
        ],
      })) {
        turn2Chunks.push(chunk)
      }
      check('post-reset multi-turn rebaselines cleanly', turn2Chunks.at(-1)?.reason?.kind === 'stop')

      // Unbound session without tombstone still throws AGY_ACP_BINDING_UNKNOWN.
      harness.agents.set('sess-unbound', { id: 'agent-unbound', session: { id: 'sess-unbound' } })
      let unboundErr = null
      try {
        for await (const _chunk of adapter.stream({
          sessionId: 'sess-unbound',
          model,
          messages: [
            { role: 'user', id: 'u1', content: [{ type: 'text', text: 'hello' }] },
            { role: 'assistant', id: 'a1', content: [{ type: 'text', text: 'prev' }] },
            { role: 'user', id: 'u2', content: [{ type: 'text', text: 'hi' }] },
          ],
        })) { /* drain */ }
      } catch (error) {
        unboundErr = error
      }
      check('unbound multi-turn without tombstone still throws AGY_ACP_BINDING_UNKNOWN', unboundErr?.code === 'AGY_ACP_BINDING_UNKNOWN', unboundErr?.code)

      // SYSTEM_CHANGED with trailing user triggers atomic rebaseline; non-user (tool-reply) tail still hard-rejects.
      const sysAgent = harness.agent('agent-sys-chg')
      sysAgent.session = { id: 'sess-sys-chg' }
      harness.agents.set('sess-sys-chg', sysAgent)
      for await (const _chunk of adapter.stream({
        sessionId: 'sess-sys-chg',
        model,
        system: 'sys-a',
        messages: [{ role: 'user', id: 'su1', content: [{ type: 'text', text: 'first' }] }],
      })) { /* drain */ }
      const sysRebaseChunks = []
      let sysRebaseErr = null
      try {
        for await (const chunk of adapter.stream({
          sessionId: 'sess-sys-chg',
          model,
          system: 'sys-b',
          messages: [
            { role: 'user', id: 'su1', content: [{ type: 'text', text: 'first' }] },
            { role: 'assistant', id: 'sa1', content: [{ type: 'text', text: 'MOCK-REPLY: first' }] },
            { role: 'user', id: 'su2', content: [{ type: 'text', text: 'second' }] },
          ],
        })) {
          sysRebaseChunks.push(chunk)
        }
      } catch (error) {
        sysRebaseErr = error
      }
      const sysAct = adapter.getNativeActivity('sess-sys-chg')
      check(
        'SYSTEM_CHANGED with trailing user auto-rebaselines cleanly',
        !sysRebaseErr && sysRebaseChunks.at(-1)?.reason?.kind === 'stop' && sysAct.rebaselines.some((r) => r.reason === 'AGY_ACP_SYSTEM_CHANGED'),
        sysRebaseErr?.code ?? JSON.stringify({ kind: sysRebaseChunks.at(-1)?.reason?.kind, rebaselines: sysAct.rebaselines }),
      )

      const { createAdapter } = await import('../lib/model-adapter.js')
      let stubNewCount = 0
      let stubPromptCount = 0
      const stubHandlers = []
      const stubOpts = [
        { id: 'choose-model', category: 'model', type: 'select', currentValue: 'm1', options: [{ group: 'all', options: [{ value: 'm1', name: 'm1' }] }] },
        { id: 'reason', category: 'thought_level', type: 'select', currentValue: 'low', options: [{ value: 'low', name: 'low' }] },
      ]
      const stubTransport = {
        closed: false,
        start() {},
        close() { this.closed = true },
        onNotification(fn) { stubHandlers.push(fn); return () => {} },
        onRequest() { return () => {} },
        async request(method, params, opts) {
          if (method === 'initialize') return { agentCapabilities: { sessionCapabilities: { resume: {} } } }
          if (method === 'session/new') {
            stubNewCount += 1
            return { sessionId: `stub-s-${stubNewCount}`, configOptions: stubOpts }
          }
          if (method === 'session/resume') return { configOptions: stubOpts }
          if (method === 'session/set_config_option') return { configOptions: stubOpts }
          if (method === 'session/prompt') {
            stubPromptCount += 1
            for (const fn of stubHandlers) {
              fn({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
            }
            opts?.onResponse?.()
            return { stopReason: 'end_turn' }
          }
          throw new Error(`unexpected ${method}`)
        },
      }
      const bridgeDir = mkdtempSync(join(tmpdir(), 'ag-off-sys-'))
      const toolAdapter = createAdapter({
        cwd: bridgeDir,
        acpToolBridge: true,
        nativeStateFile: join(bridgeDir, 'native-sessions.json'),
        transport: () => stubTransport,
      })
      const claimTools = [{ name: 'claim_task', description: 'claim', parameters: { type: 'object', properties: {} } }]
      for await (const _chunk of toolAdapter.stream({
        sessionId: 'sess-sys-tool',
        model: 'm1',
        system: 'sys-b',
        tools: claimTools,
        messages: [{ role: 'user', id: 'su1', content: [{ type: 'text', text: 'first' }] }],
      })) { /* drain */ }
      const beforeToolSid = toolAdapter.nativeSessions['sess-sys-tool']?.acpSessionId
      const newBefore = stubNewCount
      const promptBefore = stubPromptCount
      let sysNonUserErr = null
      try {
        for await (const _chunk of toolAdapter.stream({
          sessionId: 'sess-sys-tool',
          model: 'm1',
          system: 'sys-c',
          tools: claimTools,
          messages: [
            { role: 'user', id: 'su1', content: [{ type: 'text', text: 'first' }] },
            { role: 'assistant', id: 'sa1', content: [{ type: 'text', text: 'calling' }] },
            { role: 'tool', id: 'st1', toolCallId: 'tc-1', source: { kind: 'tool', callId: 'tc-1' }, isError: false, content: [{ type: 'text', text: '{"ok":true}' }] },
          ],
        })) { /* drain */ }
      } catch (error) {
        sysNonUserErr = error
      }
      toolAdapter.dispose()
      rmSync(bridgeDir, { recursive: true, force: true })
      check(
        'SYSTEM_CHANGED with non-user (tool-reply) tail still throws AGY_ACP_SYSTEM_CHANGED with 0 new/prompt',
        sysNonUserErr?.code === 'AGY_ACP_SYSTEM_CHANGED' && stubNewCount === newBefore && stubPromptCount === promptBefore && toolAdapter.nativeSessions['sess-sys-tool']?.acpSessionId === beforeToolSid,
        sysNonUserErr?.code ?? sysNonUserErr?.message ?? '',
      )
    } finally {
      await harness.close()
    }
  }

  // 32. Fault-tolerant model catalog, read-only refresh endpoint, and panel refresh tests.
  {
    const { runCatalogTests } = await import('./catalog-test.mjs')
    await runCatalogTests({ check })
  }

  // 33. Output schema verification across all registered tools.
  {
    const { runOutputCheck } = await import('./output-check.mjs')
    const result = await runOutputCheck({ quiet: true })
    check(
      'output-check validates every tool output against its declared schema',
      result.failures === 0,
      `tools=${result.tools.join(',')} failures=${result.failures}`,
    )
  }

  // 34. Interrupt observability (lastInterrupt / wakeFailureCount), dispose() lock release, and ACP acceptance_unknown cancel.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-interrupt-obs-'))
    const stateFile = join(temp, 'state.json')
    const agent = { id: 'agent-a', followup: () => { throw new Error('wake_boom') } }
    const ctx = { agents: { get: (id) => (String(id) === 'agent-a' ? agent : undefined) } }
    const bridge = new Bridge(ctx, defaultConfig({
      stateFile,
      backend: {},
      messageFactory: ({ content, source }) => ({ content, source }),
    }))
    try {
      const clean = bridge.beginSend({ agentId: 'agent-a', message: 'clean', requested: {} })
      const cleanView = bridge.view(clean.job)
      check(
        'clean job omits lastInterrupt and wakeFailureCount',
        !Object.hasOwn(cleanView, 'lastInterrupt') && !Object.hasOwn(cleanView, 'wakeFailureCount'),
      )

      const beforeFail = bridge.beginSend({ agentId: 'agent-a', message: 'before', requested: {} })
      bridge.failJob(beforeFail.job, Object.assign(new Error('bad_session'), { code: 'session_create_failed', phase: 'before_write' }))
      const beforeView = bridge.view(beforeFail.job)
      check(
        'before_write failJob records lastInterrupt with phase=before_write',
        beforeView.lastInterrupt?.phase === 'before_write' && beforeView.lastInterrupt?.code === 'session_create_failed',
      )

      const afterFail = bridge.beginSend({ agentId: 'agent-a', message: 'after', requested: {} })
      bridge.markAccepted(afterFail.job, { conversationId: 'conv-after-1' })
      bridge.failJob(afterFail.job, Object.assign(new Error('stream_cut'), { code: 'acp_exited' }))
      const afterView = bridge.view(afterFail.job)
      check(
        'after_write failJob records lastInterrupt with phase=after_write',
        afterView.lastInterrupt?.phase === 'after_write' && afterView.lastInterrupt?.code === 'acp_exited',
      )
      const cancelRes = await bridge.cancelJob(afterFail.job)
      check(
        'cancelJob releases ACP acceptance_unknown lock with acp_released_by_user',
        cancelRes.released === true &&
          cancelRes.settled === true &&
          afterFail.job.status === 'failed' &&
          afterFail.job.code === 'acp_released_by_user' &&
          !bridge.state.locks['conv-after-1'],
      )

      const wakeJob = bridge.beginSend({ agentId: 'agent-a', message: 'wake', requested: {} })
      bridge.markAccepted(wakeJob.job, {})
      bridge.finishReply(wakeJob.job, { text: 'done', stopReason: 'end_turn' })
      await bridge.maybeWake(wakeJob.job)
      const wakeView = bridge.view(wakeJob.job)
      check('maybeWake failure increments wakeFailureCount', wakeView.wakeFailureCount === 1, String(wakeView.wakeFailureCount))

      const creatingJob = bridge.beginSend({ agentId: 'agent-a', message: 'creating', requested: {} })
      const promptingJob = bridge.beginSend({ agentId: 'agent-a', message: 'prompting', requested: {} })
      bridge.markAccepted(promptingJob.job, { conversationId: 'conv-disp-1' })
      const idleUnknown = bridge.beginSend({ agentId: 'agent-a', message: 'idle-unknown', requested: {} })
      bridge.markAccepted(idleUnknown.job, { conversationId: 'conv-idle-1' })
      bridge.failJob(idleUnknown.job, Object.assign(new Error('late_cut'), { code: 'acp_exited' }))
      bridge.dispose()
      const disk = JSON.parse(readFileSync(stateFile, 'utf8'))
      check(
        'dispose persists before_write as not_sent and after_write (including idle acceptance_unknown) as failed/bridge_disposed and releases locks',
        disk.jobs[creatingJob.job.jobId].status === 'not_sent' &&
          disk.jobs[creatingJob.job.jobId].lastInterrupt?.phase === 'before_write' &&
          disk.jobs[promptingJob.job.jobId].status === 'failed' &&
          disk.jobs[promptingJob.job.jobId].code === 'bridge_disposed' &&
          disk.jobs[promptingJob.job.jobId].lastInterrupt?.phase === 'after_write' &&
          disk.jobs[idleUnknown.job.jobId].status === 'failed' &&
          disk.jobs[idleUnknown.job.jobId].code === 'bridge_disposed' &&
          disk.jobs[idleUnknown.job.jobId].lastInterrupt?.phase === 'after_write' &&
          !disk.locks['conv-disp-1'] &&
          !disk.locks['conv-idle-1'],
      )
    } finally {
      bridge.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 35. F2: cancelJob rejects in-flight configuring phase; dispose during createSession aborts dispatch before promptSession.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-cancel-race-'))
    const stateFile = join(temp, 'state.json')
    let promptCalls = 0
    let releaseCreate
    const createGate = new Promise((resolve) => { releaseCreate = resolve })
    const backend = {
      createSession: async () => {
        await createGate
        return { sessionId: 'conv-race-1', configOptions: [] }
      },
      promptSession: async () => {
        promptCalls += 1
        return { stopReason: 'end_turn', text: 'should-not-happen', tools: [], permissions: [] }
      },
    }
    const ctx = { agents: { get: () => undefined } }
    const bridge = new Bridge(ctx, defaultConfig({ stateFile, backend }))
    try {
      const cfgJob = bridge.beginSend({ agentId: 'agent-a', message: 'cfg', requested: {} })
      cfgJob.job.phase = 'configuring'
      const cfgCancel = await bridge.cancelJob(cfgJob.job)
      check(
        'cancelJob keeps in-flight configuring job as not_cancellable',
        cfgCancel.error?.code === 'not_cancellable' && cfgJob.job.status === 'acceptance_unknown',
      )

      const race = bridge.beginSend({ agentId: 'agent-a', message: 'race', requested: {} })
      const dispatchPromise = bridge.dispatch(race.job, { message: 'race', requested: {}, attachments: [], cwd: temp })
      await sleep(10)
      bridge.dispose()
      releaseCreate()
      await dispatchPromise
      const disk = JSON.parse(readFileSync(stateFile, 'utf8'))
      check(
        'dispose during createSession aborts dispatch before promptSession and releases locks',
        promptCalls === 0 &&
          disk.jobs[race.job.jobId].status === 'not_sent' &&
          !disk.locks['conv-race-1'],
      )
    } finally {
      bridge.dispose()
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 36. 0.6.0 concurrency isolation: defaults, validation, directory layout,
  // same-session serialization, the optional ceiling, GC, and the shared-data
  // conflict that motivated the whole feature.
  {
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-isolation-'))
    try {
      const stateFile = join(temp, 'a', 'state.json')
      const base = defaultConfig({ cwd: temp, stateFile })
      check(
        'isolation defaults keep the 0.5.7 argv and stay inherit',
        base.agyArgs.join(' ') === 'acp' && base.isolation.mode === 'inherit' && base.isolation.agyDataDir === '',
        base.agyArgs.join(' '),
      )
      for (const [label, bad] of [
        ['agyIsolation', { agyIsolation: 'shared' }],
        ['agyDataDir', { agyDataDir: 'relative/dir' }],
        ['agyDataLabel', { agyDataLabel: 'Bad Label' }],
        ['agyProcessPerSession', { agyProcessPerSession: 'yes' }],
        ['agyMaxConcurrentPrompts', { agyMaxConcurrentPrompts: 65 }],
        ['agyDataGcRetain', { agyDataGcRetain: 17 }],
      ]) {
        let message = ''
        try {
          defaultConfig({ cwd: temp, stateFile, ...bad })
        } catch (error) {
          message = String(error?.message ?? error)
        }
        check(`isolation rejects an invalid ${label}`, /^antigravity-bridge: agy/.test(message), message)
      }

      const per = defaultConfig({ cwd: temp, stateFile, agyIsolation: 'per-instance' })
      const expectedKey = `v1-${agyDataFingerprint(stateFile)}`
      const expectedDir = join(dirname(stateFile), 'agy-data', expectedKey)
      check(
        'per-instance appends --gemini-dir with a stable fingerprint key',
        per.agyArgs.join('|') === `acp|--gemini-dir|${expectedDir}` &&
          per.isolation.mode === 'per-instance' &&
          per.isolation.key === expectedKey,
        per.agyArgs.join(' '),
      )
      check(
        'per-instance dir exists and carries the managed marker',
        existsSync(join(per.isolation.agyDataDir, '.bridge-agy-data.json')),
      )
      check(
        'isolation dir stays inside the configured state directory (never the C: user profile)',
        resolve(per.isolation.agyDataDir).toLowerCase().startsWith(`${resolve(dirname(stateFile)).toLowerCase()}`) &&
          resolve(per.isolation.agyDataDir).toLowerCase().includes(`${join('', 'agy-data').toLowerCase()}`),
        per.isolation.agyDataDir,
      )
      const again = defaultConfig({ cwd: temp, stateFile, agyIsolation: 'per-instance', agyArgs: per.agyArgs.slice() })
      check(
        'repeated config never duplicates argv',
        again.agyArgs.length === 3 && again.isolation.agyDataDir === per.isolation.agyDataDir,
        again.agyArgs.join(' '),
      )
      const other = defaultConfig({ cwd: temp, stateFile: join(temp, 'b', 'state.json'), agyIsolation: 'per-instance' })
      check(
        'different state dirs get different fingerprints',
        other.isolation.fingerprint !== per.isolation.fingerprint,
        `${per.isolation.fingerprint} != ${other.isolation.fingerprint}`,
      )
      const labelled = defaultConfig({ cwd: temp, stateFile, agyIsolation: 'per-instance', agyDataLabel: 'member-a' })
      check(
        'agyDataLabel changes the key inside the allowed pattern',
        labelled.isolation.key === `member-a-${per.isolation.fingerprint}`,
        labelled.isolation.key,
      )
      const explicitDir = join(temp, 'explicit-data')
      const explicitCfg = defaultConfig({ cwd: temp, stateFile, agyIsolation: 'per-instance', agyDataDir: explicitDir })
      check(
        'an explicit agyDataDir wins over per-instance',
        explicitCfg.isolation.mode === 'explicit' &&
          explicitCfg.isolation.agyDataDir === resolve(explicitDir) &&
          explicitCfg.agyArgs.includes(resolve(explicitDir)),
        explicitCfg.isolation.agyDataDir,
      )
      // review R1: an automatic per-instance directory that cannot be created
      // must fail loudly — no silent fallback to `inherit`, no opt-out knob.
      const brokenState = join(temp, 'broken', 'state.json')
      mkdirSync(dirname(brokenState), { recursive: true })
      writeFileSync(join(dirname(brokenState), 'agy-data'), 'not a directory', 'utf8')
      let isolationError = null
      try {
        defaultConfig({ cwd: temp, stateFile: brokenState, agyIsolation: 'per-instance' })
      } catch (error) {
        isolationError = error
      }
      check(
        'an unusable per-instance data dir throws instead of falling back to inherit',
        isolationError?.code === 'AGY_ISOLATION_DIR_UNAVAILABLE' &&
          /agy 数据目录不可用/.test(String(isolationError?.message ?? '')),
        String(isolationError?.message ?? 'no error'),
      )
      const pps = defaultConfig({ cwd: temp, stateFile, agyProcessPerSession: true, agyArgs: ['acp', '--process-per-session'] })
      check(
        '--process-per-session is appended at most once',
        pps.agyArgs.filter((arg) => arg === '--process-per-session').length === 1,
        pps.agyArgs.join(' '),
      )

      // Same session stays serialized: the per-session lock is a different
      // mechanism from the process/state isolation and is never relaxed by it.
      const ctx = { agents: { get: () => undefined } }
      const stubBackend = { capabilities: async () => ({}), close() {} }
      const same = new Bridge(
        ctx,
        defaultConfig({ cwd: temp, stateFile: join(temp, 'same', 'state.json'), agyIsolation: 'per-instance', backend: stubBackend }),
      )
      try {
        const first = same.beginSend({ agentId: 'agent-a', conversationId: 'conv-1', message: 'first', requested: {} })
        const second = same.beginSend({ agentId: 'agent-a', conversationId: 'conv-1', message: 'second', requested: {} })
        check(
          'same session still refuses a concurrent second prompt with isolation on',
          Boolean(first.job) && second.error?.code === 'busy',
          second.error?.code ?? 'no error',
        )
      } finally {
        same.dispose()
      }

      const gateState = join(temp, 'gate', 'state.json')
      const gate = new Bridge(
        ctx,
        defaultConfig({ cwd: temp, stateFile: gateState, agyMaxConcurrentPrompts: 1, backend: stubBackend }),
      )
      try {
        const first = gate.beginSend({ agentId: 'agent-a', message: 'one', requested: {} })
        const second = gate.beginSend({ agentId: 'agent-b', message: 'two', requested: {} })
        const disk = existsSync(gateState) ? JSON.parse(readFileSync(gateState, 'utf8')) : { jobs: {} }
        check(
          'the optional ceiling refuses the second job without writing state',
          Boolean(first.job) &&
            second.error?.code === 'AGY_CONCURRENCY_LIMIT' &&
            Object.keys(disk.jobs ?? {}).length === 1,
          second.error?.message ?? 'no error',
        )
      } finally {
        gate.dispose()
      }

      // GC only touches its own marked directories, and only after 7 days.
      const gcState = join(temp, 'gc', 'state.json')
      const gcRoot = join(dirname(gcState), 'agy-data')
      const older = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000)
      const makeManaged = (name, createdAt, mtime = older) => {
        const dir = join(gcRoot, name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, '.bridge-agy-data.json'),
          JSON.stringify({ managedBy: 'dsh-agy-bridge', markerVersion: 1, createdAt, key: name, fingerprint: 'x', mode: 'per-instance' }),
          'utf8',
        )
        utimesSync(dir, mtime, mtime)
        return dir
      }
      const keepDir = makeManaged('v1-keep', '2026-11-01T00:00:00.000Z')
      const staleDir = makeManaged('v1-stale', '2026-10-01T00:00:00.000Z')
      const retainedDir = makeManaged('v1-retained', '2026-10-02T00:00:00.000Z')
      const freshDir = makeManaged('v1-fresh', '2026-09-01T00:00:00.000Z', new Date())
      const unmarkedDir = join(gcRoot, 'not-managed')
      mkdirSync(unmarkedDir, { recursive: true })
      const gcOutcome = gcAgyDataDirs({ stateFile: gcState, retain: 1, keepDir })
      check(
        'gc removes only stale managed dirs and never the current or unmarked ones',
        !existsSync(staleDir) &&
          existsSync(keepDir) &&
          existsSync(retainedDir) &&
          existsSync(freshDir) &&
          existsSync(unmarkedDir) &&
          gcOutcome.removed.length === 1,
        `removed=${gcOutcome.removed.join(',')} skipped=${gcOutcome.skipped.map((item) => item.reason).join(',')}`,
      )

      // Offline fixture: two live processes on the same agy data dir reproduce
      // the real `session/new Internal error`; per-instance dirs remove it.
      const sharedData = join(temp, 'shared-agy-data')
      const fakeArgs = (data) => [fileURLToPath(import.meta.url), '--fake-shared-acp', ...(data ? [`--data=${data}`] : [])]
      const sharedA = new Harness('share-a', { agyArgs: fakeArgs(sharedData), autoWake: false })
      const sharedB = new Harness('share-b', { agyArgs: fakeArgs(sharedData), autoWake: false })
      try {
        const shared = await Promise.allSettled([
          sharedA.call('antigravity_config', {}),
          sharedB.call('antigravity_config', {}),
        ])
        const conflicted = shared.filter(
          (item) => item.status === 'rejected' && /Internal error/i.test(String(item.reason?.message ?? item.reason)),
        )
        check(
          'shared agy data dir reproduces the session/new Internal error',
          conflicted.length === 2,
          `${conflicted.length}/2 conflicted`,
        )
      } finally {
        await sharedA.close()
        await sharedB.close()
      }

      const isoA = new Harness('iso-a', { agyArgs: fakeArgs(''), autoWake: false, configExtras: { agyIsolation: 'per-instance' } })
      const isoB = new Harness('iso-b', { agyArgs: fakeArgs(''), autoWake: false, configExtras: { agyIsolation: 'per-instance' } })
      try {
        const isolated = await Promise.allSettled([
          isoA.call('antigravity_config', {}),
          isoB.call('antigravity_config', {}),
        ])
        const created = isolated.filter(
          (item) => item.status === 'fulfilled' && String(item.value?.sessionId ?? '').startsWith('acp-'),
        )
        check(
          'per-instance isolation removes the session/new conflict',
          created.length === 2,
          `${created.length}/2 created`,
        )
        const reported = isolated[0].status === 'fulfilled' ? isolated[0].value?.isolation : null
        check(
          'antigravity_config reports the isolation object',
          Boolean(
            reported &&
              reported.mode === 'per-instance' &&
              String(reported.fingerprint).length === 12 &&
              String(reported.agyDataDir).includes('agy-data'),
          ),
          JSON.stringify(reported ?? null),
        )
        check(
          'the isolation dirs of two instances differ',
          Boolean(reported && reported.agyDataDir !== (isolated[1].value?.isolation?.agyDataDir ?? reported.agyDataDir)),
        )
      } finally {
        await isoA.close()
        await isoB.close()
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 26b. review t8 #5: a session living under another agyDataDir (hidden window /
  //      another application) must classify as unknown_session, not as a transport
  //      failure the caller might retry.
  {
    const hidden = restoreError('session/resume', 'acp-old', {
      data: { rpcCode: -32002 },
      message: 'session is hidden behind another application window and not accessible',
    })
    check(
      'a -32002 hidden/another-application session is unknown_session',
      hidden.code === 'unknown_session',
      String(hidden.code),
    )
    const plain = restoreError('session/resume', 'acp-old', {
      data: { rpcCode: -32602 },
      message: 'unknown session acp-old',
    })
    check('a -32602 unknown session stays unknown_session', plain.code === 'unknown_session', String(plain.code))
    const transport = restoreError('session/resume', 'acp-old', {
      data: { rpcCode: -32603 },
      message: 'stream closed',
    })
    check('a transport failure stays restore_failed', transport.code === 'restore_failed', String(transport.code))
  }

  // 27. Interactive permission queue (0.6.0): pending record, human decision,
  //     timeout, busy rejection, cancel and restart handling.
  {
    const { AntigravityBridgeService } = await import('../lib/web-remote.js')
    const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-perm-'))
    const statePath = join(temp, 'state.json')
    const jobId = 'job-perm-1'
    const sessionId = 'acp-sess-perm'
    const jobSeed = {
      jobId,
      ownerAgentId: 'agent-a',
      conversationId: sessionId,
      status: 'accepted',
      phase: 'waiting',
      wakeState: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      message: 'PERMISSION demo',
      reply: null,
    }
    const seed = (extra = {}) =>
      writeFileSync(
        statePath,
        JSON.stringify(
          { version: 3, jobs: { [jobId]: { ...jobSeed, ...extra } }, owners: {}, locks: {}, workspaces: {}, legacy: {} },
          null,
          2,
        ),
        'utf8',
      )
    const makeBridge = (extras = {}) =>
      new Bridge(
        { logger: { warn: (line) => console.log(`WARN[perm] ${line}`) }, effect: (fn) => fn() },
        defaultConfig({
          agyExecutable: process.execPath,
          agyArgs: [mockPath],
          cwd: temp,
          stateFile: statePath,
          permissionPolicy: 'ask',
          permissionTimeoutMs: 0,
          ...extras,
        }),
      )
    const request = () => ({
      sessionId,
      toolCallId: 'perm-tool',
      title: 'Write a synthetic file',
      kind: 'edit',
      status: 'pending',
      options: [
        { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
      ],
    })
    try {
      // 27a. Pending record + approval through the user-only panel RPC.
      seed()
      const bridge = makeBridge()
      const decidedPromise = bridge.handlePermissionRequest(request())
      const listed = bridge.listPermissions('agent-a')
      const pending = listed.pending[0]
      check('permission request enters the pending queue', Boolean(pending && pending.permissionId), String(listed.pending.length))
      check(
        'pending payload carries title/toolCallId/options/requestedAt',
        Boolean(
          pending &&
            pending.title === 'Write a synthetic file' &&
            pending.toolCallId === 'perm-tool' &&
            pending.options.length === 2 &&
            Number(pending.requestedAt) > 0,
        ),
        JSON.stringify(pending ?? null),
      )
      check('another owner sees no pending permission', bridge.listPermissions('agent-b').pending.length === 0)
      const service = new AntigravityBridgeService({ ctx: {}, bridge, config: bridge.config })
      // 0.6.5: permissionRespond takes a single request object; with no caller
      // identity available the requireOwner gate must fail closed.
      const foreign = await service.permissionRespond({ permissionId: pending.permissionId, decision: 'approved', requireOwner: true })
      check(
        'cross-owner decision is refused when requireOwner is set (no caller identity => fail closed)',
        foreign.ok === false && foreign.code === 'not_owner',
        JSON.stringify(foreign),
      )
      const approved = await service.permissionRespond({
        permissionId: pending.permissionId,
        decision: 'approved',
        optionId: 'allow-once',
      })
      const decision = await decidedPromise
      check('panel RPC approves the request', approved.ok === true && approved.decidedBy === 'panel', JSON.stringify(approved))
      check('approval resolves with the allow option', decision.decision === 'approved' && decision.optionId === 'allow-once', JSON.stringify(decision))
      check('job records the last decision', bridge.state.jobs[jobId].lastPermission?.decidedBy === 'panel')
      check('pending queue is empty after the decision', bridge.listPermissions('agent-a').pending.length === 0)
      const audit = readFileSync(join(temp, 'permission-audit.jsonl'), 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line))
      check('approval is audited', audit.some((line) => line.decision === 'approved' && line.decidedBy === 'panel'), String(audit.length))
      const twice = bridge.decidePermission({ permissionId: pending.permissionId, decision: 'approved' })
      check('deciding twice is rejected', twice.ok === false && twice.code === 'permission_not_pending', JSON.stringify(twice))

      // 27b. A second request while one is pending supersedes the old card (old -> cancelled).
      seed()
      const busyBridge = makeBridge()
      const first = busyBridge.handlePermissionRequest(request())
      const second = busyBridge.handlePermissionRequest(request())
      const superseded = await first
      check('new request supersedes old pending with cancelled', superseded.decision === 'cancelled' && superseded.decidedBy === 'superseded', JSON.stringify(superseded))
      check('second request becomes the active pendingPermission', busyBridge.listPermissions('agent-a').pending.length === 1)
      busyBridge.cancelPendingPermissions('cancel')
      const cancelled = await second
      check('cancel clears the pending queue', cancelled.decision === 'cancelled' && cancelled.decidedBy === 'cancel', JSON.stringify(cancelled))
      check('cancel records the decision', busyBridge.state.jobs[jobId].lastPermission?.decidedBy === 'cancel')

      // 27c. No decision → timeout rejection, still audited.
      seed()
      const timeoutBridge = makeBridge({ permissionTimeoutMs: 80 })
      const timed = await timeoutBridge.handlePermissionRequest(request())
      check('timeout rejects by default', timed.decision === 'rejected' && timed.decidedBy === 'timeout', JSON.stringify(timed))
      check('timeout is audited', stressAuditHas(temp, (line) => line.decidedBy === 'timeout'))

      // 27d. A restart cancels anything left pending instead of dropping it.
      seed({
        pendingPermission: {
          permissionId: 'perm-stale',
          jobId,
          sessionId,
          toolCallId: 'perm-tool',
          title: 'Write a synthetic file',
          kind: 'edit',
          options: [{ optionId: 'reject-once', kind: 'reject_once', name: 'Reject' }],
          requestedAt: Date.now(),
          expiresAt: 0,
        },
        permissionPending: true,
      })
      const reloaded = makeBridge()
      check('restart cancels the stale pending request', reloaded.listPermissions('agent-a').pending.length === 0)
      check(
        'restart marks the decision as restart',
        reloaded.state.jobs[jobId].lastPermission?.decidedBy === 'restart' &&
          reloaded.state.jobs[jobId].lastPermission?.decision === 'cancelled',
      )

      // 27e. review R2/R3: the panel RPC view must actually carry the card, with
      // the tool detail the card renders. Keys stay absent while nothing is
      // pending, so "missing" keeps meaning "no request".
      seed()
      const viewBridge = makeBridge()
      const viewService = new AntigravityBridgeService({ ctx: {}, bridge: viewBridge, config: viewBridge.config })
      const quiet = await viewService.status({ id: 'agent-a' }, { jobId })
      check(
        'view omits pendingPermission/lastPermission when nothing is pending',
        quiet.ok === true && !('pendingPermission' in quiet.view) && !('lastPermission' in quiet.view),
        JSON.stringify(Object.keys(quiet.view)),
      )
      const longCommand = 'x'.repeat(3000)
      const builtDetail = normalizePermissionDetail({
        content: [
          { type: 'text', text: 'Write a synthetic file' },
          { type: 'text', text: 'second line' },
        ],
        rawInput: { command: longCommand, cwd: 'D:\\work\\demo' },
        locations: [
          { path: 'D:\\work\\demo\\a.txt', line: 7 },
          { path: 'D:\\work\\demo\\b.txt' },
          { path: `${'y'.repeat(400)}.txt` },
        ],
      })
      check(
        'ACP builds a bounded tool detail for the card',
        builtDetail.command.length === 2000 &&
          builtDetail.cwd === 'D:\\work\\demo' &&
          builtDetail.locations.length === 3 &&
          builtDetail.locations[2].path.length === 300,
        JSON.stringify({ command: builtDetail.command.length, cwd: builtDetail.cwd, locations: builtDetail.locations.map((item) => item.path.length) }),
      )
      const detailPromise = viewBridge.handlePermissionRequest({ ...request(), detail: builtDetail })
      const liveView = await viewService.status({ id: 'agent-a' }, { jobId })
      check(
        'panel view exposes the pending permission card',
        liveView.ok === true && Boolean(liveView.view.pendingPermission?.permissionId),
        JSON.stringify(liveView.view.pendingPermission ?? null),
      )
      check(
        'pending card carries the command truncated to 2000 chars',
        liveView.view.pendingPermission?.detail?.command?.length === 2000,
        String(liveView.view.pendingPermission?.detail?.command?.length),
      )
      check(
        'pending card carries cwd and locations',
        liveView.view.pendingPermission?.detail?.cwd === 'D:\\work\\demo' &&
          liveView.view.pendingPermission?.detail?.locations?.[0]?.path === 'D:\\work\\demo\\a.txt' &&
          liveView.view.pendingPermission?.detail?.locations?.[0]?.line === 7 &&
          liveView.view.pendingPermission?.detail?.locations?.[1]?.path === 'D:\\work\\demo\\b.txt',
        JSON.stringify(liveView.view.pendingPermission?.detail ?? null),
      )
      check(
        'the card branch keys exist exactly while the request is pending',
        'pendingPermission' in liveView.view && !('lastPermission' in liveView.view),
      )
      viewBridge.decidePermission({ permissionId: liveView.view.pendingPermission.permissionId, decision: 'rejected' })
      await detailPromise
      const afterView = await viewService.status({ id: 'agent-a' }, { jobId })
      check(
        'decided request leaves the card and records lastPermission in the view',
        !('pendingPermission' in afterView.view) && afterView.view.lastPermission?.decidedBy === 'panel',
        JSON.stringify(afterView.view.lastPermission ?? null),
      )

      // 27f. review R4: the end of a turn must not leave the card waiting 120s.
      seed()
      const endBridge = makeBridge()
      const ending = endBridge.handlePermissionRequest(request())
      endBridge.completeJob(endBridge.state.jobs[jobId], { stopReason: 'end_turn', text: 'done' })
      const ended = await ending
      check(
        'ending the turn cancels its pending permission immediately',
        ended.decision === 'cancelled' && ended.decidedBy === 'turn_end',
        JSON.stringify(ended),
      )
      check(
        'turn end is audited and leaves no pending record',
        !endBridge.state.jobs[jobId].pendingPermission &&
          endBridge.state.jobs[jobId].lastPermission?.decidedBy === 'turn_end' &&
          endBridge.listPermissions('agent-a').pending.length === 0 &&
          stressAuditHas(temp, (line) => line.decidedBy === 'turn_end'),
      )

      // 27g. A finished job must never be offered as a live pending card.
      seed()
      const terminalBridge = makeBridge()
      const orphan = terminalBridge.handlePermissionRequest(request())
      terminalBridge.state.jobs[jobId].status = 'cancelled'
      check(
        'a cancelled job cannot keep a live pending permission',
        terminalBridge.listPermissions('agent-a').pending.length === 0,
        String(terminalBridge.listPermissions('agent-a').pending.length),
      )
      terminalBridge.cancelPendingPermissions('cancel')
      await orphan
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  // 28. The model-facing tool surface stays read-only, and the default policy
  //     keeps the 0.5.7 synchronous behaviour (no card at all).
  {
    const harness = new Harness('permission-policy', { configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 1500 } })
    try {
      const tool = harness.tools.get('antigravity_permission')
      check('antigravity_permission is registered', Boolean(tool))
      let approveBlocked = false
      try {
        await harness.call('antigravity_permission', { action: 'approve' })
      } catch (error) {
        approveBlocked = true
      }
      check('the model cannot approve through the tool', approveBlocked)
      const listed = await harness.call('antigravity_permission', { action: 'list' })
      check('list returns empty pending/recent', Array.isArray(listed.pending) && listed.pending.length === 0 && listed.recent.length === 0)
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      let pendingView = null
      for (let attempt = 0; attempt < 60; attempt += 1) {
        pendingView = await harness.call('antigravity_read', { job_id: sent.jobId })
        if (pendingView.pendingPermission) break
        await sleep(50)
      }
      check(
        'ask shows a pending card while the request waits',
        Boolean(pendingView && pendingView.pendingPermission && pendingView.pendingPermission.title),
        JSON.stringify({
          status: pendingView?.status,
          message: pendingView?.message,
          pending: pendingView?.pendingPermission ?? null,
        }),
      )
      const settled = await settle(harness, sent.jobId)
      const after = await harness.call('antigravity_read', { job_id: sent.jobId })
      check(
        'timeout resolves the job',
        ['failed', 'replied'].includes(after.status),
        `${settled.status} ${after.status}`,
      )
      check(
        'the timeout decision is visible on the view',
        after.lastPermission?.decidedBy === 'timeout',
        JSON.stringify(after.lastPermission ?? null),
      )
      check('no pending permission is left', !after.pendingPermission)
      const listedAfter = await harness.call('antigravity_list', { limit: 5 })
      const listedRow = (listedAfter.jobs ?? []).find((item) => item.jobId === sent.jobId)
      check(
        'antigravity_list exposes the last permission decision',
        listedRow?.lastPermission?.decidedBy === 'timeout' && !listedRow?.pendingPermission,
        JSON.stringify(listedRow?.lastPermission ?? null),
      )
    } finally {
      await harness.close()
    }
  }

  {
    const harness = new Harness('permission-parity')
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      const viewed = await harness.call('antigravity_read', { job_id: sent.jobId })
      check('policy reject never queues a card', !viewed.pendingPermission)
      await settle(harness, sent.jobId)
      const after = await harness.call('antigravity_read', { job_id: sent.jobId })
      check(
        'policy reject answers synchronously',
        after.lastPermission?.decidedBy === 'policy',
        JSON.stringify(after.lastPermission ?? null),
      )
    } finally {
      await harness.close()
    }
  }

  {
    // Waiting while a permission request is pending must not look like a silent hang.
    const harness = new Harness('permission-wait', {
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
    })
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      let pendingView = null
      for (let attempt = 0; attempt < 60; attempt += 1) {
        pendingView = await harness.call('antigravity_read', { job_id: sent.jobId })
        if (pendingView.pendingPermission) break
        await sleep(50)
      }
      check('wait scenario reaches a pending card', Boolean(pendingView?.pendingPermission))
      check(
        'pending count is visible to the agent view',
        (await harness.call('antigravity_permission', { action: 'list' })).pending.length === 1,
      )
      await harness.call('antigravity_cancel', { job_id: sent.jobId })
      const cancelled = await harness.call('antigravity_read', { job_id: sent.jobId })
      check(
        'cancel clears the pending card and records who cancelled',
        !cancelled.pendingPermission && cancelled.lastPermission?.decidedBy === 'cancel',
        JSON.stringify(cancelled.lastPermission ?? null),
      )
    } finally {
      await harness.close()
    }
  }

  // 29. 0.6.2 native approval: blocking tools ask the DSH approval UI instead of a
  //     permanent dock. allowed-once approves, rejected rejects, cancelled/unavailable
  //     leave the request pending with a text hint.
  {
    const calls = []
    const harness = new Harness('native-allowed', {
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
      approval: {
        request: async (params) => {
          calls.push(params)
          return 'allowed-once'
        },
      },
    })
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      let approvedLine = ''
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const read = await harness.call('antigravity_read', { job_id: sent.jobId })
        if (typeof read.markdown === 'string' && read.markdown.includes('已批准')) {
          approvedLine = read.markdown
          break
        }
        await sleep(50)
      }
      check('native approval approves through the DSH approval UI', approvedLine.includes('已批准'), approvedLine.slice(-120))
      check('the approval request names the bridge tool', calls[0]?.toolName === 'antigravity_permission', JSON.stringify(calls[0] ?? null))
      check(
        'the approval reason carries the command summary',
        typeof calls[0]?.reason === 'string' && calls[0].reason.startsWith('Antigravity 请求执行：'),
        JSON.stringify(calls[0]?.reason ?? null),
      )
      await settle(harness, sent.jobId)
      const after = await harness.call('antigravity_read', { job_id: sent.jobId })
      check(
        'an allowed-once decision is recorded as native-approval',
        after.lastPermission?.decidedBy === 'native-approval' && after.lastPermission?.decision === 'approved',
        JSON.stringify(after.lastPermission ?? null),
      )
      check('no pending card is left after the native approval', !after.pendingPermission)
    } finally {
      await harness.close()
    }
  }

  {
    const harness = new Harness('native-rejected', {
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
      approval: { request: async () => 'rejected' },
    })
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      for (let attempt = 0; attempt < 60; attempt += 1) {
        const read = await harness.call('antigravity_read', { job_id: sent.jobId })
        if (typeof read.markdown === 'string' && read.markdown.includes('已拒绝')) break
        await sleep(50)
      }
      await settle(harness, sent.jobId)
      const after = await harness.call('antigravity_read', { job_id: sent.jobId })
      check(
        'a rejected native decision is recorded with the reject option',
        after.lastPermission?.decision === 'rejected'
          && after.lastPermission?.decidedBy === 'native-approval'
          && String(after.lastPermission?.optionId ?? '').startsWith('reject'),
        JSON.stringify(after.lastPermission ?? null),
      )
    } finally {
      await harness.close()
    }
  }

  {
    const harness = new Harness('native-cancelled', {
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
      approval: { request: async () => 'cancelled' },
    })
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      let read
      for (let attempt = 0; attempt < 60; attempt += 1) {
        read = await harness.call('antigravity_read', { job_id: sent.jobId })
        if (read.pendingPermission) break
        await sleep(50)
      }
      check('cancelled/unavailable approval leaves the request pending', Boolean(read?.pendingPermission))
      check(
        'the fallback hint names the read-only tool',
        typeof read?.markdown === 'string' && read.markdown.includes('待审：') && read.markdown.includes('antigravity_permission'),
        String(read?.markdown ?? '').slice(-160),
      )
      check('no decision is written when approval is unavailable', !read?.lastPermission)
      await harness.call('antigravity_cancel', { job_id: sent.jobId })
    } finally {
      await harness.close()
    }
  }

  {
    // No approval service injected at all: the same hint path, never a throw.
    const harness = new Harness('native-missing', {
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
    })
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      let read
      for (let attempt = 0; attempt < 60; attempt += 1) {
        read = await harness.call('antigravity_read', { job_id: sent.jobId })
        if (read.pendingPermission) break
        await sleep(50)
      }
      check('missing approval service degrades to the text hint', Boolean(read?.pendingPermission) && read.markdown.includes('待审：'))
      await harness.call('antigravity_cancel', { job_id: sent.jobId })
    } finally {
      await harness.close()
    }
  }

  {
    // Session-level auto approval: no approval UI call at all, decidedBy='auto'.
    const dir = mkdtempSync(join(tmpdir(), 'agy-native-auto-'))
    try {
      const stateFile = join(dir, 'state.json')
      writeFileSync(stateFile, JSON.stringify({
        version: 3,
        jobs: {
          'job-auto-1': {
            jobId: 'job-auto-1',
            ownerAgentId: 'agent-a',
            conversationId: 'acp-sess-auto',
            status: 'accepted',
            phase: 'waiting',
            wakeState: 'pending',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            message: 'run',
          },
        },
        owners: {},
        locks: {},
        workspaces: {},
        legacy: {},
      }), 'utf8')
      const bridge = new Bridge(
        { logger: { warn: () => {} }, effect: (fn) => fn() },
        defaultConfig({
          agyExecutable: process.execPath,
          agyArgs: [mockPath],
          cwd: dir,
          stateFile,
          permissionPolicy: 'ask',
          permissionTimeoutMs: 0,
        }),
      )
      const turnedOn = bridge.setPermissionAuto({ agentId: 'agent-a', sessionId: 'acp-sess-auto', enabled: true })
      check('auto approval is switched on for the session', turnedOn.ok === true && turnedOn.enabled === true)
      const decided = await bridge.handlePermissionRequest({
        sessionId: 'acp-sess-auto',
        toolCallId: 'tool-auto',
        title: 'Run a command',
        kind: 'execute',
        options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }],
      })
      check(
        'auto approval answers allow_once without the approval UI',
        decided.decision === 'approved' && decided.decidedBy === 'auto' && decided.optionId === 'allow-once',
        JSON.stringify(decided),
      )
      check('auto approval leaves no pending request', (await bridge.listPermissions('agent-a')).pending.length === 0)
      await bridge.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  await runPermissionScopeCases()
  await runGlobalPermissionCases()
  await runPermissionBoundaryT31Cases()
  await runLogRotationCases()
  await runMcpCases()
}

/**
 * 0.6.2 scope semantics: decisions may widen auto-approval, and the widening
 * must stay inside its documented boundary — same job + same kind for `kind`,
 * same conversationId for `all`, never across sessions.
 */
async function runPermissionScopeCases() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-permission-scope-'))
  try {
    const stateFile = join(dir, 'state.json')
    const job = (jobId, conversationId) => ({
      jobId,
      ownerAgentId: 'agent-a',
      conversationId,
      status: 'accepted',
      phase: 'waiting',
      wakeState: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      message: 'scope probe',
    })
    writeFileSync(stateFile, JSON.stringify({
      version: 3,
      jobs: {
        'job-kind': job('job-kind', 'acp-conv-kind'),
        'job-all-a': job('job-all-a', 'acp-conv-all'),
        'job-all-b': job('job-all-b', 'acp-conv-all'),
        'job-other': job('job-other', 'acp-conv-other'),
      },
      owners: {},
      locks: {},
      workspaces: {},
      legacy: {},
    }), 'utf8')
    const bridge = new Bridge(
      { logger: { warn: () => {} }, effect: (fn) => fn() },
      defaultConfig({
        agyExecutable: process.execPath,
        agyArgs: [mockPath],
        cwd: dir,
        stateFile,
        permissionPolicy: 'ask',
        permissionTimeoutMs: 0,
      }),
    )
    const options = [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }]
    const waitPending = async (sessionId) => {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const pending = Object.values(bridge.state.jobs)
          .filter((item) => item.sessionId === sessionId || item.conversationId === sessionId)
          .map((item) => item.pendingPermission)
          .filter(Boolean)
        if (pending.length > 0) return pending[0]
        await sleep(10)
      }
      return null
    }

    // --- scope=kind: only the same kind in the same job is auto-approved ---
    const first = bridge.handlePermissionRequest({ sessionId: 'acp-conv-kind', toolCallId: 't1', title: 'run 1', kind: 'execute', options })
    const pendingOne = await waitPending('acp-conv-kind')
    check('scope=kind starts from a queued request', Boolean(pendingOne), String(pendingOne?.permissionId))
    const widened = bridge.decidePermission({ permissionId: pendingOne.permissionId, decision: 'approved', optionId: 'allow-once', scope: 'kind' })
    check('scope=kind decision approves normally', widened.ok === true && widened.scope === 'kind', JSON.stringify(widened))
    const firstAnswer = await first
    check('scope=kind answer carries decidedBy=panel', firstAnswer.decidedBy === 'panel' && firstAnswer.decision === 'approved', JSON.stringify(firstAnswer))
    const sameKind = await bridge.handlePermissionRequest({ sessionId: 'acp-conv-kind', toolCallId: 't2', title: 'run 2', kind: 'execute', options })
    check('scope=kind auto-approves a later request of the same kind', sameKind.decidedBy === 'auto' && sameKind.decision === 'approved', JSON.stringify(sameKind))
    const otherKind = bridge.handlePermissionRequest({ sessionId: 'acp-conv-kind', toolCallId: 't3', title: 'write', kind: 'fs_write', options })
    const otherKindPending = await waitPending('acp-conv-kind')
    check('scope=kind leaves other kinds queued for a human', Boolean(otherKindPending) && otherKindPending.kind === 'fs_write', String(otherKindPending?.kind))
    bridge.cancelPendingPermissions('test_cleanup')
    await otherKind

    // --- scope=all: the whole conversation is auto-approved, other sessions are not ---
    const allFirst = bridge.handlePermissionRequest({ sessionId: 'acp-conv-all', toolCallId: 'a1', title: 'run', kind: 'execute', options })
    const allPending = await waitPending('acp-conv-all')
    check('scope=all starts from a queued request', Boolean(allPending), String(allPending?.permissionId))
    const allWidened = bridge.decidePermission({ permissionId: allPending.permissionId, decision: 'approved', optionId: 'allow-once', scope: 'all' })
    check('scope=all decision approves with scope=all', allWidened.ok === true && allWidened.scope === 'all', JSON.stringify(allWidened))
    await allFirst
    const sameSession = await bridge.handlePermissionRequest({ sessionId: 'acp-conv-all', toolCallId: 'a2', title: 'write', kind: 'fs_write', options })
    check('scope=all auto-approves any later request in the same conversation', sameSession.decidedBy === 'auto', JSON.stringify(sameSession))
    const otherSession = bridge.handlePermissionRequest({ sessionId: 'acp-conv-other', toolCallId: 'o1', title: 'run', kind: 'execute', options })
    const otherSessionPending = await waitPending('acp-conv-other')
    check('scope=all never leaks into another conversation', Boolean(otherSessionPending), String(otherSessionPending?.permissionId))
    const listed = bridge.listPermissions('agent-a')
    check('cross-session request is still listed as pending', listed.pending.some((item) => item.kind === 'execute'), String(listed.pending.length))
    bridge.cancelPendingPermissions('test_cleanup')
    await otherSession

    // --- F2: terminal job clears permissionAuto; permissionAutoFor skips terminal jobs ---
    const jobAll = bridge.state.jobs['job-all-a']
    bridge.completeJob(jobAll, { stopReason: 'end_turn', text: 'done', tools: [], permissions: [] })
    check('completeJob clears job.permissionAuto', jobAll.permissionAuto === undefined, JSON.stringify(jobAll.permissionAuto))
    check('permissionAutoState is cleared once session jobs end', bridge.permissionAutoState('acp-conv-all').all === false, JSON.stringify(bridge.permissionAutoState('acp-conv-all')))
    const nextJobSameSession = bridge.state.jobs['job-all-b']
    // Even if a stale terminal job somehow retained permissionAuto.all, permissionAutoFor ignores terminal jobs
    jobAll.permissionAuto = { all: true, kinds: ['execute'] }
    check('permissionAutoFor ignores terminal jobs', bridge.permissionAutoFor(nextJobSameSession).all === false, JSON.stringify(bridge.permissionAutoFor(nextJobSameSession)))
    await bridge.cancelJob(nextJobSameSession)
    delete jobAll.permissionAuto

    // --- F4: long permission detail sets truncated: true ---
    const longCmd = 'echo ' + 'x'.repeat(3000)
    const truncReq = bridge.handlePermissionRequest({
      sessionId: 'acp-conv-kind',
      toolCallId: 't-trunc',
      title: 'Long cmd',
      kind: 'fs_read',
      detail: { command: longCmd },
      options,
    })
    const truncPending = await waitPending('acp-conv-kind')
    check('long permission detail command sets truncated=true', truncPending?.detail?.truncated === true, JSON.stringify(truncPending?.detail))
    bridge.cancelPendingPermissions('test_cleanup')
    await truncReq

    await bridge.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * 0.6.2 (t31): human-in-the-loop permission boundaries & structural wake budget.
 */
async function runPermissionBoundaryT31Cases() {
  console.log('\n== permission boundaries & wake budget (0.6.2 t31) ==')

  // 1) antigravity_wait approves inside the polling loop before short permissionTimeoutMs expires
  {
    let approvalCalls = 0
    const harness = new Harness('t31-wait-e2e', {
      approval: {
        async request() {
          approvalCalls += 1
          await sleep(40)
          return 'allowed-once'
        },
      },
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 400, waitPollMs: 50 },
    })
    try {
      const sent = await harness.call('antigravity_send', { message: 'PERMISSION please' })
      const waited = await harness.call('antigravity_wait', { job_id: sent.jobId, timeout_sec: 10 })
      check('antigravity_wait completes with replied after in-loop approval', waited.status === 'replied' && waited.code !== 'wait_timeout', JSON.stringify(waited))
      check('approval.request called once during antigravity_wait', approvalCalls === 1, String(approvalCalls))
      check('post-decision view in wait has no pendingPermission', !waited.pendingPermission)
      check('post-decision view in wait records native-approval', waited.lastPermission?.decision === 'approved' && waited.lastPermission?.decidedBy === 'native-approval', JSON.stringify(waited.lastPermission))
    } finally {
      await harness.close()
    }
  }

  // 2) optionId selection: allow_once vs allow_always only (never upgrade allowed-once to allow_always)
  {
    const dir = mkdtempSync(join(tmpdir(), 'agy-t31-option-'))
    try {
      const stateFile = join(dir, 'state.json')
      const jobId = 'job-t31-opt'
      const sessionId = 'acp-t31-opt'
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 3,
          jobs: {
            [jobId]: {
              jobId,
              ownerAgentId: 'agent-a',
              conversationId: sessionId,
              status: 'dispatched',
              phase: 'waiting',
              wakeState: 'pending',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              message: 'opt probe',
            },
          },
          owners: {},
          locks: {},
          workspaces: {},
          legacy: {},
        }),
        'utf8',
      )
      const bridge = new Bridge(
        { logger: { warn: () => {} }, effect: (fn) => fn() },
        defaultConfig({
          agyExecutable: process.execPath,
          agyArgs: [mockPath],
          cwd: dir,
          stateFile,
          permissionPolicy: 'ask',
          permissionTimeoutMs: 0,
        }),
      )
      // 2a: only allow_always + reject_once -> must NOT upgrade to allow_always
      const reqAlwaysOnly = bridge.handlePermissionRequest({
        sessionId,
        toolCallId: 'tc-always-only',
        title: 'Always only',
        kind: 'execute',
        options: [
          { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
        ],
      })
      const pendingAlways = bridge.listPermissions('agent-a').pending[0]
      check('always-only request is queued', Boolean(pendingAlways))
      const deniedUpgrade = bridge.decidePermission({
        permissionId: pendingAlways.permissionId,
        decision: 'approved',
        decidedBy: 'native-approval',
      })
      check('decidePermission refuses to upgrade allowed-once to allow_always', deniedUpgrade.ok === false && deniedUpgrade.code === 'permission_option_unavailable', JSON.stringify(deniedUpgrade))
      check('pendingPermission stays intact when allow_once is missing', bridge.listPermissions('agent-a').pending.length === 1)
      check('lastPermission is not written when allow_once is missing', !bridge.state.jobs[jobId].lastPermission)

      // 2b: with allow_once present, allow_once is explicitly chosen over allow_always
      const reqWithOnce = bridge.handlePermissionRequest({
        sessionId,
        toolCallId: 'tc-with-once',
        title: 'With once',
        kind: 'execute',
        options: [
          { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
          { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
        ],
      })
      const supersededOld = await reqAlwaysOnly
      check('new request supersedes always-only card as cancelled', supersededOld.decision === 'cancelled' && supersededOld.decidedBy === 'superseded', JSON.stringify(supersededOld))
      const pendingOnce = bridge.listPermissions('agent-a').pending[0]
      const okOnce = bridge.decidePermission({
        permissionId: pendingOnce.permissionId,
        decision: 'approved',
        decidedBy: 'native-approval',
      })
      check('decidePermission picks allow_once over allow_always', okOnce.ok === true && okOnce.optionId === 'allow-once', JSON.stringify(okOnce))
      const resolvedOnce = await reqWithOnce
      check('resolved outcome carries allow-once optionId', resolvedOnce.optionId === 'allow-once', JSON.stringify(resolvedOnce))
      await bridge.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 2c) antigravity_read with fake approval returning allowed-once on allow_always-only request returns fallback text + keeps pending
  {
    const dir = mkdtempSync(join(tmpdir(), 'agy-t31-always-mock-'))
    const alwaysMock = join(dir, 'always-mock.mjs')
    writeFileSync(
      alwaysMock,
      `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-always-only', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-always-only',
        toolCall: { toolCallId: 'tc-always', title: 'Needs allow_always', kind: 'execute' },
        options: [{ optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' }],
      },
    })
  }
})
`,
      'utf8',
    )
    const h = new Harness('t31-read-always-only', {
      agyArgs: [alwaysMock],
      approval: { async request() { return 'allowed-once' } },
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
    })
    try {
      const sent = await h.call('antigravity_send', { message: 'hello' })
      let listed
      for (let i = 0; i < 60; i += 1) {
        listed = await h.call('antigravity_permission', { action: 'list' })
        if (listed.pending.length > 0) break
        await sleep(30)
      }
      check('always-only mock queued a pending permission', listed?.pending?.length === 1)
      const res = await h.call('antigravity_read', { job_id: sent.jobId })
      check('read fallback when allow_once missing does not claim handled', res.markdown.includes('待审：') && !res.markdown.includes('已批准'), res.markdown)
      check('read fallback preserves pendingPermission', Boolean(res.pendingPermission))
      await h.call('antigravity_cancel', { job_id: sent.jobId })
    } finally {
      await h.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 3) Historical job permissionAuto does not take effect when config disables auto-approval
  {
    const dir = mkdtempSync(join(tmpdir(), 'agy-t31-config-auto-'))
    try {
      const stateFile = join(dir, 'state.json')
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 3,
          jobs: {
            'job-hist-auto': {
              jobId: 'job-hist-auto',
              ownerAgentId: 'agent-a',
              conversationId: 'acp-hist-auto',
              status: 'dispatched',
              phase: 'waiting',
              wakeState: 'pending',
              permissionAuto: { all: true, kinds: ['execute'] },
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              message: 'hist auto',
            },
          },
          owners: {},
          locks: {},
          workspaces: {},
          legacy: {},
        }),
        'utf8',
      )
      const bridge = new Bridge(
        { logger: { warn: () => {} }, effect: (fn) => fn() },
        defaultConfig({
          agyExecutable: process.execPath,
          agyArgs: [mockPath],
          cwd: dir,
          stateFile,
          permissionPolicy: 'ask',
          permissionAuto: false,
          permissionTimeoutMs: 0,
        }),
      )
      const req = bridge.handlePermissionRequest({
        sessionId: 'acp-hist-auto',
        toolCallId: 'tc-hist',
        title: 'Run command',
        kind: 'execute',
        options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' }],
      })
      const pending = bridge.listPermissions('agent-a').pending
      check('config permissionAuto=false forces historical auto job into queue', pending.length === 1, String(pending.length))
      bridge.cancelPendingPermissions('test_cleanup')
      await req
      await bridge.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 4) Structural wake reasons do not consume retry budget or write pendingWake.nextAt
  {
    const dir = mkdtempSync(join(tmpdir(), 'agy-t31-wake-struct-'))
    try {
      const stateFile = join(dir, 'state.json')
      writeFileSync(
        stateFile,
        JSON.stringify({
          version: 3,
          jobs: {
            'job-struct': {
              jobId: 'job-struct',
              ownerAgentId: 'agent-a',
              conversationId: 'acp-struct',
              status: 'replied',
              phase: 'replied',
              wakeState: 'pending',
              wakeFailureCount: 1,
              reply: 'done',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              message: 'struct probe',
            },
          },
          owners: {},
          locks: {},
          workspaces: {},
          legacy: {},
        }),
        'utf8',
      )
      const bridge = new Bridge(
        { logger: { warn: () => {} }, effect: (fn) => fn() },
        defaultConfig({
          agyExecutable: process.execPath,
          agyArgs: [mockPath],
          cwd: dir,
          stateFile,
          autoWake: false,
        }),
      )
      const job = bridge.state.jobs['job-struct']
      const woke = await bridge.maybeWake(job)
      check('autoWake=false maybeWake returns false', woke === false)
      check('autoWake=false does not increment wakeAttempts', Number(job.wakeAttempts ?? 0) === 0, String(job.wakeAttempts))
      check('autoWake=false does not write pendingWake.nextAt', !job.pendingWake?.nextAt, JSON.stringify(job.pendingWake))
      const skipped = bridge.scheduleWakeRetry(job, 'auto_wake_disabled')
      check('scheduleWakeRetry returns null for structural reason', skipped === null && !job.pendingWake?.nextAt)
      await bridge.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 5) Concurrent permissionId dedupe + read/wait post-decision view + read timeout preserves pending
  {
    let calls = 0
    const h = new Harness('t31-dedupe', {
      approval: {
        async request({ signal }) {
          calls += 1
          await sleep(40, signal)
          return 'allowed-once'
        },
      },
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
      stateSeed: {
        version: 3,
        jobs: {
          'job-dedupe': {
            jobId: 'job-dedupe',
            ownerAgentId: 'agent-a',
            conversationId: 'acp-dedupe',
            status: 'dispatched',
            phase: 'waiting',
            wakeState: 'pending',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            message: 'dedupe probe',
          },
        },
        owners: {},
        locks: {},
        workspaces: {},
        legacy: {},
      },
    })
    try {
      const agent = h.agent('agent-a')
      const readTool = h.tools.get('antigravity_read')
      const state = JSON.parse(readFileSync(h.statePath, 'utf8'))
      // Seed a pending permission in state? Note: decidePermission requires permissionWaiters entry.
      // So test read dedupe when approval is slow and aborted (preserves pending) + dedupe count:
      // Inject pendingPermission into state before Harness? Harness already loaded Bridge;
      // use a second Harness with stateSeed containing pendingPermission for dedupe of approval.request!
      await h.close()
    } finally {
      // cleaned up above
    }

    let dedupeCalls = 0
    const h2 = new Harness('t31-dedupe2', {
      approval: {
        async request({ signal }) {
          dedupeCalls += 1
          await sleep(60, signal)
          return 'unavailable'
        },
      },
      configExtras: { permissionPolicy: 'ask', permissionTimeoutMs: 0 },
    })
    try {
      const sent = await h2.call('antigravity_send', { message: 'PERMISSION please' })
      let listed
      for (let i = 0; i < 60; i += 1) {
        listed = await h2.call('antigravity_permission', { action: 'list' })
        if (listed.pending.length > 0) break
        await sleep(30)
      }
      check('dedupe test queued a live pendingPermission', listed?.pending?.length === 1)
      const [r1, r2] = await Promise.all([
        h2.call('antigravity_read', { job_id: sent.jobId }),
        h2.call('antigravity_read', { job_id: sent.jobId }),
      ])
      check('concurrent read on same permissionId invokes approval.request only once', dedupeCalls === 1, String(dedupeCalls))
      check('concurrent read returns identical markdown', r1.markdown === r2.markdown)
      check('read with unavailable/timeout preserves pendingPermission', Boolean(r1.pendingPermission))
      await h2.call('antigravity_cancel', { job_id: sent.jobId })
    } finally {
      await h2.close()
    }
  }
}

/**
 * 0.6.1: bounded diagnostic log. Rotation must fire by size, keep exactly the
 * configured number of rolled files, be switchable off (logMaxBytes=0), and a
 * failing rotation or write must never break the main flow.
 */
async function runGlobalPermissionCases() {
  // 0.6.3: the sidebar permission list is global (no DSH session binding) and a
  // panel decision may span owners, while requireOwner keeps the 0.6.2 semantics.
  const { AntigravityBridgeService } = await import('../lib/web-remote.js')
  const temp = mkdtempSync(join(tmpdir(), 'ag-bridge-global-perm-'))
  try {
    const statePath = join(temp, 'state.json')
    const now = new Date().toISOString()
    const jobs = {
      'job-a': {
        jobId: 'job-a', ownerAgentId: 'agent-a', conversationId: 'acp-conv-a',
        status: 'accepted', phase: 'waiting', wakeState: 'pending',
        createdAt: now, updatedAt: now, message: 'A', reply: null,
      },
      'job-b': {
        jobId: 'job-b', ownerAgentId: 'agent-b', conversationId: 'acp-conv-b',
        status: 'accepted', phase: 'waiting', wakeState: 'pending',
        createdAt: now, updatedAt: now, message: 'B', reply: null,
      },
    }
    writeFileSync(
      statePath,
      JSON.stringify({ version: 3, jobs, owners: {}, locks: {}, workspaces: {}, legacy: {} }, null, 2),
      'utf8',
    )
    const bridge = new Bridge(
      { logger: { warn: () => {} }, effect: (fn) => fn() },
      defaultConfig({
        agyExecutable: process.execPath,
        agyArgs: ['acp'],
        cwd: temp,
        stateFile: statePath,
        permissionPolicy: 'ask',
        permissionTimeoutMs: 0,
      }),
    )
    const request = (sessionId) => ({
      requestId: `rq-${sessionId}-${Math.random().toString(16).slice(2)}`,
      sessionId,
      toolCallId: `tc-${sessionId}`,
      title: 'Bash rm -rf build',
      kind: 'edit',
      detail: { command: 'rm -rf build', cwd: 'D:\\w' },
      options: [
        { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
      ],
    })
    const pendingA = bridge.handlePermissionRequest(request('acp-conv-a'))
    const pendingB = bridge.handlePermissionRequest(request('acp-conv-b'))
    const globalList = bridge.listPermissions(null)
    check('global pending list returns every owner', globalList.pending.length === 2, String(globalList.pending.length))
    check(
      'global pending items carry ownerAgentId/conversationId/createdAt',
      globalList.pending.every((item) => typeof item.ownerAgentId === 'string' && typeof item.conversationId === 'string' && Number(item.createdAt) > 0),
      JSON.stringify(globalList.pending.map((item) => [item.ownerAgentId, item.conversationId, item.createdAt])),
    )
    check('owner-scoped list still filters', bridge.listPermissions('agent-a').pending.length === 1)

    const service = new AntigravityBridgeService({ ctx: {}, bridge, config: bridge.config })
    const globalService = await service.permissionList({})
    check(
      'permissionList without a session is global',
      globalService.ok === true && globalService.global === true && globalService.pendingCount === 2,
      JSON.stringify({ ok: globalService.ok, global: globalService.global, count: globalService.pendingCount }),
    )
    const filtered = await service.permissionList({ sessionId: 'acp-conv-b' })
    check('permissionList still filters by session', filtered.pending.length === 1 && filtered.pending[0].conversationId === 'acp-conv-b')

    // 0.6.4: the panel must reach these RPCs with no agent binding at all. The
    // generated descriptors are what the Host uses to decide whether it can even
    // call the method, so assert the descriptors too (this is what produced
    // request_failed in 0.6.3).
    const { createRemoteInfo } = await import('../lib/web-remote.js')
    const descriptors = createRemoteInfo().descriptors
    const descriptorOf = (method) => descriptors.find((item) => item.method === method)
    const listDescriptor = descriptorOf('permissionList')
    const respondDescriptor = descriptorOf('permissionRespond')
    const autoDescriptor = descriptorOf('permissionAuto')
    check(
      'permissionList descriptor is global (no agent scope/lookup)',
      Boolean(listDescriptor) && listDescriptor.scope === undefined && listDescriptor.parameters.length === 1,
      JSON.stringify(listDescriptor?.scope ?? null),
    )
    check(
      'permissionRespond descriptor is global (no agent scope/lookup)',
      Boolean(respondDescriptor) && respondDescriptor.scope === undefined && respondDescriptor.parameters.length === 1,
      JSON.stringify(respondDescriptor?.scope ?? null),
    )
    check(
      'permissionAuto keeps the agent scope on purpose',
      Boolean(autoDescriptor) && autoDescriptor.scope?.context === 'agent' && autoDescriptor.parameters.length === 2,
      JSON.stringify(autoDescriptor?.scope ?? null),
    )
    const undefinedAgentList = await service.permissionList({})
    check(
      'permissionList works with no agent binding',
      undefinedAgentList.ok === true && undefinedAgentList.global === true && undefinedAgentList.callerAgentId === '',
      JSON.stringify({ ok: undefinedAgentList.ok, global: undefinedAgentList.global, caller: undefinedAgentList.callerAgentId }),
    )
    const undefinedAgentCount = undefinedAgentList.pendingCount

    const target = globalList.pending.find((item) => item.ownerAgentId === 'agent-b')
    // 0.6.5: single request object; scope='all' proves the panel grant reaches
    // the audit log with its real scope instead of the built-in default.
    const crossOwner = await service.permissionRespond({
      permissionId: target.permissionId,
      decision: 'approved',
      optionId: 'allow-once',
      scope: 'all',
    })
    check('cross-owner panel decision is allowed', crossOwner.ok === true && crossOwner.decidedBy === 'panel', JSON.stringify(crossOwner))
    check(
      'cross-owner decision reports the owner and conversation',
      crossOwner.ownerAgentId === 'agent-b' && crossOwner.conversationId === 'acp-conv-b',
      JSON.stringify({ owner: crossOwner.ownerAgentId, conversation: crossOwner.conversationId }),
    )
    check(
      'permissionList (no agent) reports the real global count',
      undefinedAgentCount === 2 && undefinedAgentList.pending.length === 2,
      String(undefinedAgentCount),
    )
    check(
      'cross-owner panel decision (no agent) succeeded',
      crossOwner.ok === true && crossOwner.decidedBy === 'panel' && crossOwner.decision === 'approved',
      JSON.stringify({ ok: crossOwner.ok, decidedBy: crossOwner.decidedBy, decision: crossOwner.decision }),
    )
    const audit = readFileSync(join(temp, 'permission-audit.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
    check(
      'cross-owner audit records panel + owner + conversation',
      audit.some((line) => line.decision === 'approved' && line.decidedBy === 'panel' && line.ownerAgentId === 'agent-b' && line.conversationId === 'acp-conv-b'),
      JSON.stringify(audit[audit.length - 1]),
    )
    // 0.6.5: the audit line must carry the grant scope and the caller identity.
    // The panel path has no caller, so callerAgentId is written as '' (present,
    // not missing) and an allowed-all grant must be recorded as scope='all'.
    const panelAudit = audit[audit.length - 1]
    check(
      'decision audit records scope and callerAgentId (panel path)',
      panelAudit?.scope === 'all' && panelAudit?.callerAgentId === '' && Object.hasOwn(panelAudit ?? {}, 'callerAgentId'),
      JSON.stringify({ scope: panelAudit?.scope, caller: panelAudit?.callerAgentId, keys: Object.keys(panelAudit ?? {}) }),
    )

    // 0.6.5 regression: the Typert gateway derives its SRC descriptor from the
    // parameter names, so a leading `agent` parameter silently makes a global RPC
    // require an agentId. Lock the signatures down (permissionAuto keeps agent).
    const formalsOf = (fn) => {
      const text = Function.prototype.toString.call(fn)
      const open = text.indexOf('(')
      const close = text.indexOf(')', open)
      return text.slice(open + 1, close)
    }
    const listFormals = formalsOf(AntigravityBridgeService.prototype.permissionList)
    const respondFormals = formalsOf(AntigravityBridgeService.prototype.permissionRespond)
    const autoFormals = formalsOf(AntigravityBridgeService.prototype.permissionAuto)
    check('permissionList has no agent formal parameter', !/\bagent\b/.test(listFormals), listFormals)
    check('permissionRespond has no agent formal parameter', !/\bagent\b/.test(respondFormals), respondFormals)
    check('permissionAuto keeps its agent formal parameter', /\bagent\b/.test(autoFormals), autoFormals)

    // acp-conv-a still holds a live card (never decided), and every panel caller
    // has no identity, so requireOwner must fail closed for it as well.
    const pendingAItem = bridge.listPermissions(null).pending.find((item) => item.conversationId === 'acp-conv-a')
    check('the requireOwner probe has a live pending request', Boolean(pendingAItem?.permissionId), JSON.stringify(pendingAItem ?? null))
    const strict = await service.permissionRespond({
      permissionId: pendingAItem.permissionId,
      decision: 'approved',
      optionId: 'allow-once',
      requireOwner: true,
    })
    check('requireOwner still refuses another owner', strict.ok === false && strict.code === 'not_owner', JSON.stringify(strict))
    bridge.cancelPendingPermissions('cancel')
    await Promise.allSettled([pendingA, pendingB])

    const indexSource = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
    check(
      'antigravity_permission keeps a list-only action',
      /action: \{\s*type: 'string',\s*enum: \['list'\]/.test(indexSource),
    )
    const toolNames = indexSource.match(/name: '(antigravity_[a-z_]+)'/g) ?? []
    check('the tool surface stays at 11 entries', toolNames.length === 11, String(toolNames.length))
    const bundle = readFileSync(new URL('../client/index.js', import.meta.url), 'utf8')
    check(
      'the bundle renders the global pending section',
      bundle.includes('global-pending-section') && bundle.includes('global-pending-count'),
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

async function runLogRotationCases() {
  console.log('\n== log rotation (0.6.1) ==')
  const dir = mkdtempSync(join(tmpdir(), 'agy-log-'))
  try {
    const file = join(dir, 'state.json.log')
    writeFileSync(file, 'x'.repeat(4096))
    check('rotation fires once the file is over logMaxBytes', rotateLogIfNeeded(file, 1024, 2) === true)
    check(
      'rotation moves the current file to .1 with its bytes intact',
      !existsSync(file) && statSync(`${file}.1`).size === 4096,
      `size=${existsSync(`${file}.1`) ? statSync(`${file}.1`).size : 'missing'}`,
    )
    for (let index = 0; index < 2; index += 1) {
      writeFileSync(file, `${index}`.repeat(2048))
      rotateLogIfNeeded(file, 1024, 2)
    }
    check(
      'rotation keeps exactly logKeep rolled files and no more',
      existsSync(`${file}.1`) && existsSync(`${file}.2`) && !existsSync(`${file}.3`),
    )

    const small = join(dir, 'small.log')
    writeFileSync(small, 'abc')
    check('a file under the limit is left untouched', rotateLogIfNeeded(small, 1024, 2) === false && existsSync(small))

    const off = join(dir, 'off.log')
    writeFileSync(off, 'q'.repeat(4096))
    check(
      'logMaxBytes=0 disables rotation entirely',
      rotateLogIfNeeded(off, 0, 2) === false && statSync(off).size === 4096,
    )

    const zero = join(dir, 'zero.log')
    writeFileSync(zero, 'q'.repeat(4096))
    check(
      'logKeep=0 truncates instead of keeping a rolled copy',
      rotateLogIfNeeded(zero, 1024, 0) === true && statSync(zero).size === 0 && !existsSync(`${zero}.1`),
    )

    check(
      'log rotation defaults are 10 MiB / 3 files',
      defaultConfig({}).logMaxBytes === 10 * 1024 * 1024 && defaultConfig({}).logKeep === 3,
    )
    check(
      'logMaxBytes accepts 0 (rotation off)',
      defaultConfig({ logMaxBytes: 0 }).logMaxBytes === 0,
    )
    let badMax = ''
    try {
      defaultConfig({ logMaxBytes: -1 })
    } catch (error) {
      badMax = String(error.message)
    }
    check('logMaxBytes rejects negative values', badMax.includes('logMaxBytes must be an integer from 0'), badMax)
    let badKeep = ''
    try {
      defaultConfig({ logKeep: 20 })
    } catch (error) {
      badKeep = String(error.message)
    }
    check('logKeep rejects values above 9', badKeep.includes('logKeep must be an integer from 0 to 9'), badKeep)

    // Bridge-level: repeated traces stay bounded, and a broken log path is
    // reported once instead of throwing out of trace().
    const bridgeDir = mkdtempSync(join(tmpdir(), 'agy-log-bridge-'))
    try {
      const stateFile = join(bridgeDir, 'state.json')
      const bridge = new Bridge(
        { logger: { warn() {}, info() {}, error() {} }, effect: (fn) => fn() },
        defaultConfig({
          agyExecutable: process.execPath,
          agyArgs: [mockPath],
          cwd: bridgeDir,
          stateFile,
          logMaxBytes: 512,
          logKeep: 2,
        }),
      )
      for (let index = 0; index < 40; index += 1) bridge.trace(`line ${index} ${'p'.repeat(96)}`)
      const log = `${stateFile}.log`
      check(
        'bridge trace rotates its own log under load',
        existsSync(`${log}.1`) && existsSync(log) && statSync(log).size <= 512 * 2,
        `size=${existsSync(log) ? statSync(log).size : 'missing'}`,
      )
      rmSync(log, { force: true })
      mkdirSync(log)
      let threw = ''
      try {
        bridge.trace('this write cannot succeed')
      } catch (error) {
        threw = String(error?.message ?? error)
      }
      check('a failing log write is swallowed, never thrown to the caller', threw === '', threw)
      bridge.dispose()
    } finally {
      rmSync(bridgeDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Minimal MCP stdio client for the offline handshake cases: one JSON-RPC
 * message per line, replies matched by id.
 */
async function mcpSession(command, { env = {}, messages = [] } = {}) {
  const { spawn } = await import('node:child_process')
  const child = spawn(command.executable, command.args, {
    cwd: command.cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const replies = []
  const stderr = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line !== '') replies.push(JSON.parse(line))
      index = buffer.indexOf('\n')
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => stderr.push(chunk))
  const closed = new Promise((resolve) => child.on('exit', (code) => resolve(code)))
  for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`)
  child.stdin.end()
  const code = await Promise.race([closed, sleep(4000).then(() => 'timeout')])
  if (code === 'timeout') child.kill()
  return { replies, stderr: stderr.join(''), code, byId: (id) => replies.find((item) => item.id === id) }
}

async function runMcpCases() {
  {
    // 29. MCP bridge (0.6.0): config validation, verbatim injection into
    // session/new|resume|load, and the bundled read-only stdio server.
    const serverPath = join(here, '..', 'lib', 'mcp-server.mjs')
    const validServer = {
      name: 'bridge-status',
      command: process.execPath,
      args: [serverPath],
      env: [{ name: 'DSH_AGY_BRIDGE_STATE', value: '%STATE%' }],
    }
    const expectThrows = (label, raw, pattern) => {
      try {
        normalizeMcpServers(raw)
        check(label, false, '未抛错')
      } catch (error) {
        check(label, new RegExp(pattern).test(String(error?.message ?? '')), String(error?.message ?? ''))
      }
    }
    check(
      'mcp defaults stay an empty array',
      JSON.stringify(defaultConfig({ agyExecutable: process.execPath, agyArgs: ['acp'], cwd: here }).mcpServers) === '[]',
    )
    expectThrows('mcpServers must be an array', {}, '必须是数组')
    expectThrows('mcp name pattern is enforced', [{ ...validServer, name: 'bad name!' }], 'name 必须匹配')
    expectThrows('mcp command must be absolute', [{ ...validServer, command: 'node.exe' }], '绝对路径')
    expectThrows('mcp duplicate names are rejected', [validServer, validServer], '重复')
    expectThrows(
      'mcp env names outside DSH_AGY_BRIDGE_* are rejected',
      [{ ...validServer, env: [{ name: 'PATH', value: '/x' }] }],
      'DSH_AGY_BRIDGE_',
    )
    expectThrows(
      'mcp env values must be strings',
      [{ ...validServer, env: [{ name: 'DSH_AGY_BRIDGE_X', value: 1 }] }],
      'value 必须是字符串',
    )
    expectThrows(
      'mcp env references to undefined host variables fail loudly',
      [{ ...validServer, env: [{ name: 'DSH_AGY_BRIDGE_X', value: '${NOPE_NOT_SET}' }] }],
      '未定义的宿主环境变量 NOPE_NOT_SET',
    )
    expectThrows('mcp cwd must be absolute when present', [{ ...validServer, cwd: 'rel' }], 'cwd 必须是绝对路径')
    process.env.DSH_AGY_BRIDGE_HOST_DIR = 'D:/host-dir'
    const expanded = normalizeMcpServers([
      { ...validServer, env: [{ name: 'DSH_AGY_BRIDGE_STATE', value: '${DSH_AGY_BRIDGE_HOST_DIR}/state.json' }] },
    ])
    check(
      'mcp env values expand host variables without echoing them',
      expanded[0].env[0].value === 'D:/host-dir/state.json',
      expanded[0].env[0].value,
    )
    check('mcp normalization keeps the ACP stdio shape', Array.isArray(expanded[0].env) && typeof expanded[0].args[0] === 'string')

    // Injection: the mock records session/new params, so this proves the exact
    // payload the CLI receives (deep-equal, not just "non-empty").
    const configured = new Harness('mcp-inject', {
      configExtras: {
        mcpServers: [{ name: 'bridge-status', command: process.execPath, args: [serverPath], env: [] }],
        mcpScope: 'agent-a',
      },
    })
    try {
      const sent = await configured.call('antigravity_send', { message: 'MCP hello' })
      await settle(configured, sent.jobId)
      const sessionNew = configured.events().find((event) => event.event === 'session_new')
      check(
        'session/new receives the configured mcpServers verbatim',
        JSON.stringify(sessionNew?.params?.mcpServers) ===
          JSON.stringify([{ name: 'bridge-status', command: process.execPath, args: [serverPath], env: [] }]),
        JSON.stringify(sessionNew?.params?.mcpServers ?? null),
      )
      const cfg = await configured.call('antigravity_config', {})
      check('antigravity_config reports the injected servers', cfg.mcp?.count === 1 && cfg.mcp.servers[0].name === 'bridge-status')
      check('antigravity_config reports the scope', cfg.mcp?.scopeConfigured === true && cfg.mcp.scope === 'agent-a')
    } finally {
      await configured.close()
    }

    const plain = new Harness('mcp-parity')
    try {
      const sent = await plain.call('antigravity_send', { message: 'MCP parity' })
      await settle(plain, sent.jobId)
      const sessionNew = plain.events().find((event) => event.event === 'session_new')
      check(
        'default mcpServers stays an empty array in session/new',
        Array.isArray(sessionNew?.params?.mcpServers) && sessionNew.params.mcpServers.length === 0,
      )
      const cfg = await plain.call('antigravity_config', {})
      check('antigravity_config reports no MCP injection by default', cfg.mcp?.count === 0)
      check('antigravity_config warns the MCP server is not started', /未配置/.test(String(cfg.markdown)))
    } finally {
      await plain.close()
    }

    // Bundled read-only MCP server: handshake, allowlist, scope, structured errors.
    const mcpTemp = mkdtempSync(join(tmpdir(), 'ag-bridge-mcp-'))
    const mcpState = join(mcpTemp, 'state.json')
    writeFileSync(
      mcpState,
      JSON.stringify({
        version: 3,
        jobs: {
          'job-a': { jobId: 'job-a', ownerAgentId: 'agent-a', status: 'replied', title: 'A', reply: 'secret-a', createdAt: 'c1', updatedAt: 'u1' },
          'job-b': { jobId: 'job-b', ownerAgentId: 'agent-b', status: 'running', title: 'B', reply: 'secret-b', createdAt: 'c2', updatedAt: 'u2' },
        },
      }),
      'utf8',
    )
    const mcpCmd = { executable: process.execPath, args: [serverPath], cwd: mcpTemp }
    const fullAllow = 'bridge_status,bridge_list_jobs,bridge_read_job,bridge_relay_brief'
    try {
      const session = await mcpSession(mcpCmd, {
        env: { DSH_AGY_BRIDGE_STATE: mcpState, DSH_AGY_BRIDGE_MCP_SCOPE: 'agent-a', DSH_AGY_BRIDGE_MCP_TOOLS: fullAllow },
        messages: [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bridge_status', arguments: {} } },
          { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bridge_list_jobs', arguments: {} } },
          { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'bridge_read_job', arguments: { jobId: 'job-b', includeReply: true } } },
          { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'bridge_read_job', arguments: { jobId: 'job-a', includeReply: true } } },
          { jsonrpc: '2.0', id: 7, method: 'no/such/method' },
        ],
      })
      check('mcp server negotiated the client protocol version', session.byId(1)?.result?.protocolVersion === '2024-11-05')
      check(
        'mcp server advertises its identity and tools capability',
        session.byId(1)?.result?.serverInfo?.name === '@pordlm/dsh-antigravity-bridge-mcp' &&
          session.byId(1)?.result?.capabilities?.tools?.listChanged === false,
      )
      check('mcp tools/list exposes exactly the allowlisted tools', session.byId(2)?.result?.tools?.length === 4)
      const status = session.byId(3)?.result?.structuredContent
      check('mcp bridge_status is aggregate-only and read-only', status?.ok === true && status.jobs.total === 2 && status.jobs.byStatus.replied === 1)
      const listed = session.byId(4)?.result?.structuredContent
      check(
        'mcp bridge_list_jobs filters by deployment scope',
        listed?.ok === true && listed.jobs.length === 1 && listed.jobs[0].jobId === 'job-a',
        JSON.stringify(listed ?? null),
      )
      const foreign = session.byId(5)?.result
      check(
        'mcp bridge_read_job refuses a foreign owner with a structured error',
        foreign?.isError === true && foreign.structuredContent.code === 'not_owner',
        JSON.stringify(foreign?.structuredContent ?? null),
      )
      const own = session.byId(6)?.result?.structuredContent
      check('mcp bridge_read_job returns the scoped job and reply', own?.ok === true && own.job.reply === 'secret-a')
      check('mcp unknown method returns -32601', session.byId(7)?.error?.code === -32601)
      check('mcp server exits 0 on stdin EOF', session.code === 0, String(session.code))
      const acpSource = readFileSync(join(here, '..', 'lib', 'acp.js'), 'utf8')
      check(
        'session/new, session/resume and session/load all inject from the same source',
        (acpSource.match(/mcpServers: this\.mcpServersParam\(\)/g) ?? []).length === 3,
        String((acpSource.match(/mcpServers: this\.mcpServersParam\(\)/g) ?? []).length),
      )
      check('no hardcoded empty mcpServers array is left in the ACP client', !/mcpServers: \[\]/.test(acpSource))

      const fallback = await mcpSession(mcpCmd, {
        env: { DSH_AGY_BRIDGE_STATE: mcpState, DSH_AGY_BRIDGE_MCP_SCOPE: 'agent-a', DSH_AGY_BRIDGE_MCP_TOOLS: fullAllow },
        messages: [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }],
      })
      check(
        'mcp initialize never blindly echoes an unknown protocol version',
        fallback.byId(1)?.result?.protocolVersion === '2025-06-18',
        String(fallback.byId(1)?.result?.protocolVersion),
      )

      const denied = await mcpSession(mcpCmd, {
        env: { DSH_AGY_BRIDGE_STATE: mcpState },
        messages: [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bridge_list_jobs', arguments: {} } },
        ],
      })
      check(
        'mcp defaults to the aggregate-only allowlist',
        JSON.stringify(denied.byId(2)?.result?.tools?.map((tool) => tool.name)) ===
          JSON.stringify(['bridge_status', 'bridge_relay_brief']),
      )
      check(
        'mcp job tools are denied by default (fail-closed)',
        denied.byId(3)?.result?.isError === true && denied.byId(3).result.structuredContent.code === 'tool_disabled',
      )

      const corrupt = await mcpSession({ ...mcpCmd }, {
        env: { DSH_AGY_BRIDGE_STATE: join(mcpTemp, 'missing.json') },
        messages: [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bridge_status', arguments: {} } },
        ],
      })
      check(
        'mcp bridge_status reports state_unavailable instead of crashing',
        corrupt.byId(2)?.result?.structuredContent?.code === 'state_unavailable',
      )
    } finally {
      rmSync(mcpTemp, { recursive: true, force: true })
      delete process.env.DSH_AGY_BRIDGE_HOST_DIR
    }
  }
}

function stressAuditHas(dir, predicate) {
  try {
    const lines = readFileSync(join(dir, 'permission-audit.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    return lines.some(predicate)
  } catch {
    return false
  }
}

/**
 * A deliberately conflict-prone fake ACP agent used only by case 36.
 *
 * It models what the real CLI does with one shared SQLite state directory: two
 * live processes that both run `session/new` against the same directory fail.
 * With one directory per instance the same calls succeed, which is exactly the
 * behaviour 0.6.0 promises and 0.5.7 could not.
 */
async function runFakeSharedAcp() {
  const argValue = (name, fallback = '') => {
    const eq = process.argv.find((item) => item.startsWith(`--${name}=`))
    if (eq) return eq.slice(`--${name}=`.length)
    const at = process.argv.indexOf(`--${name}`)
    return at >= 0 && process.argv[at + 1] && !process.argv[at + 1].startsWith('--') ? process.argv[at + 1] : fallback
  }
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const dataDir = argValue('gemini-dir', '') || argValue('data', '')
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (message.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {} },
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
          },
          authMethods: [],
        },
      })
      continue
    }
    if (message.method === 'session/new') {
      mkdirSync(dataDir, { recursive: true })
      const claims = join(dataDir, 'session-new.jsonl')
      appendFileSync(claims, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`)
      await sleep(250)
      const strangers = readFileSync(claims, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((item) => JSON.parse(item))
        .filter((item) => item.pid !== process.pid && alive(item.pid))
      if (strangers.length > 0) {
        send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32603, message: 'Internal error', data: { reason: 'shared-data-dir-contention' } },
        })
        continue
      }
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: `acp-${process.pid}-${Date.now()}`, configOptions: [] } })
      continue
    }
    if (message.id !== undefined) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } })
    }
  }
}

if (process.argv.includes('--fake-shared-acp')) {
  await runFakeSharedAcp()
} else {
  await main()
  console.log(`\n${checks.filter((item) => item.condition).length}/${checks.length} checks passed`)
  process.exitCode = failures === 0 ? 0 : 1
}