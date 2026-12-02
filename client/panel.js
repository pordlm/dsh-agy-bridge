/**
 * Panel logic for the Antigravity bridge (staging).
 *
 * Split in two so both halves can be reasoned about (and tested) without a browser:
 *   createPanelController(...)  plain state machine: one click -> one dispatch, status
 *                               polling that stops on session change / close, explicit
 *                               capability gating, no text ever leaves except message.
 *   createPanelComponent(...)   thin React view (call with the host's `require('react')`)
 *                               mounted for the selected Session in the sidebar page.
 *
 * The panel is a *client* of the local bridge. It never talks to a model upstream;
 * DSH supplies the Agent scope for bridge calls.
 */

import { createTranslator } from './locale.js';

export const PANEL_SLOT = 'sidebar.panellist';
export const PANEL_ID = 'antigravity-bridge';
export const PANEL_ORDER = 31;
export const DEFAULT_POLL_MS = 1500;
export const NATIVE_POLL_MS = 2500;
export const NATIVE_HIDDEN_POLL_MS = 10000;
export const MAX_PATH_REFS = 8;
export const MAX_MESSAGE_CHARS = 100000;

const HOST_TO_PHASE = {
  pending: 'pending',
  accepted: 'accepted',
  acceptance_unknown: 'acceptance_unknown',
  replied: 'replied',
  failed: 'failed',
  cancelled: 'cancelled',
  not_sent: 'not_sent',
  busy: 'busy',
};

const TERMINAL_PHASES = new Set(['replied', 'failed', 'cancelled', 'not_sent']);

function readErrorCode(error) {
  if (error && typeof error.code === 'string' && error.code !== '') return error.code;
  if (error && error.data && typeof error.data.code === 'string') return error.data.code;
  return 'request_failed';
}

export function createUnavailableBridge(reason = 'remote_unavailable') {
  const reject = async () => {
    const error = new Error(reason);
    error.code = reason;
    throw error;
  };
  return {
    available: false,
    reason,
    capabilities: reject,
    dispatch: reject,
    status: reject,
    reply: reject,
    cancel: reject,
    permissionRespond: reject,
    permissionList: reject,
    permissionAuto: reject,
    activity: reject,
    nativeActivity: reject,
    authStatus: reject,
    login: reject,
    refreshModels: reject,
    desktopStatus: reject,
    desktopPin: reject,
    desktopDetect: reject,
  };
}

/**
 * Resolve one mounted Remote namespace.
 *
 * The Gateway registers every mounted namespace as its own Cordis service
 * (`remote.<namespace>`); it is also reachable as `remote[namespace]` on plain
 * objects. Resolution is retried on every call because `$mount` is asynchronous:
 * the panel may render before the namespace fiber has started.
 */
function resolveNamespace(source, namespace) {
  if (!source) return null;
  try {
    // A Cordis Context throws on un-injected property reads. Only plain
    // fixtures use the direct shape; resolve service access from the caller.
    const service = typeof source.get === 'function'
      ? source.get(`remote.${namespace}`)
      : source[namespace];
    return service && typeof service.dispatch === 'function' ? service : null;
  } catch {
    return null;
  }
}

/**
 * Pick the context a Remote call must be read through.
 *
 * Identity on the Host comes from the *access site*: Cordis hands out traceable
 * service proxies whose `ctx` is the context that read them, and the Gateway client
 * derives the caller identity from exactly that context. Reading
 * `remote.<namespace>` from the plugin root therefore produces a submission without
 * an agent (`expected 2 argument(s), got 1`); reading it from the session-scoped
 * context produces one request with the right agent id.
 *
 * `session` is only a selector for that context - it is never sent as an RPC
 * argument. Without a `sessions` service (plain-object test doubles) the source is
 * used as-is; with one, a missing scope rejects instead of silently falling back to
 * the root context.
 */
function resolveHolder(source, session) {
  if (!source) return null;
  if (typeof session !== 'string' || session === '') return source;
  if (typeof source.get !== 'function') return source;
  let sessions = null;
  try {
    sessions = source.get('sessions');
  } catch {
    sessions = null;
  }
  if (!sessions || typeof sessions.scope !== 'function') return source;
  const scoped = sessions.scope(session);
  if (!scoped) {
    const error = new Error('scope_unavailable');
    error.code = 'scope_unavailable';
    throw error;
  }
  return scoped;
}

/**
 * Recognize the Client Gateway's RemoteResult envelope.
 *
 * A real Gateway call resolves to `{ ok: true, value }` on success and
 * `{ ok: false, error }` on failure, while the Host's own business results also
 * use `ok`. The envelope is therefore identified structurally: the success form
 * is exactly the two-key object `{ ok, value }`, and the failure form carries an
 * `Error`.
 */
function isRemoteEnvelope(result) {
  if (!result || typeof result !== 'object' || result.ok !== true) return false;
  const keys = Object.keys(result);
  return keys.length === 2 && keys.includes('value');
}

/**
 * Unwrap the Gateway envelope at the single Remote entry point.
 *
 * The controller speaks the Host contract (`{ ok, status, jobId, ... }`), not the
 * transport contract. Unwrapping `value` keeps the inner business `ok`/`status`
 * intact, and an outer Remote failure (for example `cross_session_denied`, or
 * `gateway/cancelled`) becomes a thrown Error whose `code` the controller already
 * surfaces as the job error.
 */
function decodeRemoteResult(result) {
  if (result && typeof result === 'object' && result.ok === false && result.error instanceof Error) {
    const error = result.error;
    if (typeof error.code !== 'string' || error.code === '') error.code = 'remote_failure';
    throw error;
  }
  return isRemoteEnvelope(result) ? result.value : result;
}

/**
 * Wrap a mounted remote namespace (`remote.<namespace>` service, or `ctx`) in the
 * flat port the controller consumes. The namespace - and the context it is read
 * through - is resolved on every call: `$mount` is asynchronous, a session scope may
 * not exist yet, and a cached proxy would pin the identity of whichever context read
 * it first. A call made before the mount settled rejects with `remote_unavailable`
 * instead of doing nothing silently.
 */
export function createRemoteBridge(source, namespace = 'antigravityBridge') {
  const unavailable = createUnavailableBridge();
  const invoke = (name, args, options) => {
    try {
      const holder = resolveHolder(source, options && options.session);
      const ns = resolveNamespace(holder, namespace);
      if (!ns) return unavailable[name]();
      return Promise.resolve(ns[name](...args)).then(decodeRemoteResult);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return {
    get available() {
      return resolveNamespace(source, namespace) !== null;
    },
    capabilities: (options) => invoke('capabilities', [], options),
    dispatch: (payload, options) => invoke('dispatch', [payload], options),
    status: (jobId, options) => invoke('status', [{ jobId }], options),
    reply: (jobId, options) => invoke('reply', [{ jobId }], options),
    cancel: (jobId, options) => invoke('cancel', [{ jobId }], options),
    permissionRespond: (payload, options) => invoke('permissionRespond', [payload || {}], options),
    permissionList: (payload, options) => invoke('permissionList', [payload || {}], options),
    permissionAuto: (payload, options) => invoke('permissionAuto', [payload || {}], options),
    activity: (jobId, options) => invoke('activity', [{ jobId }], options),
    nativeActivity: (sessionId, options) => invoke('nativeActivity', [{ sessionId }], options),
    authStatus: (options) => invoke('authStatus', [], options),
    login: (options) => invoke('login', [], options),
    refreshModels: (options) => invoke('refreshModels', [], options),
    desktopStatus: (payload, options) => invoke('desktopStatus', [payload || {}], options),
    desktopPin: (payload, options) => invoke('desktopPin', [payload || {}], options),
    desktopDetect: (payload, options) => invoke('desktopDetect', [payload || {}], options),
  };
}

export function isAbsoluteHostPath(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text === '' || text.includes('\u0000')) return false;
  return /^[a-zA-Z]:[\\/]/.test(text) || text.startsWith('\\\\');
}

export function resolveEffortCapability(capabilities, model) {
  const selected = typeof model === 'string' ? model : '';
  const map = capabilities && capabilities.modelEfforts;
  const degraded =
    selected !== '' && Array.isArray(capabilities && capabilities.degradedModels) && capabilities.degradedModels.includes(selected);
  if (selected !== '' && map && typeof map === 'object' && Object.hasOwn(map, selected)) {
    const list = Array.isArray(map[selected]) ? map[selected] : [];
    return { efforts: list, modelKnown: true, degraded };
  }
  return {
    efforts: capabilities && Array.isArray(capabilities.efforts) ? capabilities.efforts : [],
    modelKnown: false,
    degraded,
  };
}

export function createPanelController(options = {}) {
  const {
    bridge,
    sessionId = null,
    pollMs = DEFAULT_POLL_MS,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (handle) => clearTimeout(handle),
    limits = {},
    uploader = null,
    getUploader = () => uploader,
  } = options;
  if (!bridge) throw new TypeError('createPanelController requires a bridge port');
  const maxPathRefs = limits.maxPathRefs ?? MAX_PATH_REFS;
  const maxMessageChars = limits.maxMessageChars ?? MAX_MESSAGE_CHARS;
  const maxFiles = limits.maxFiles ?? 10;

  const listeners = new Set();
  let boundSession = sessionId || null;
  let inFlight = null;
  let inFlightGeneration = -1;
  let timer = null;
  let timerGeneration = -1;
  let timerJobId = null;
  let nativeTimer = null;
  let nativeTimerGeneration = -1;
  let nativeTimerSessionId = null;
  let disposed = false;
  let requestSeq = 0;
  /**
   * Bumped on every session change. Asynchronous work captures it before an await
   * and drops its result when the value moved, so a reply that belongs to the old
   * conversation can never be rendered inside the new one.
   */
  let sessionGeneration = 0;

  let state = {
    collapsed: false,
    sessionId: boundSession,
    sessionReady: Boolean(boundSession),
    bridgeAvailable: bridge.available !== false,
    capabilities: null,
    capabilitiesError: null,
    transport: 'acp',
    model: '',
    effort: '',
    pathRefs: [],
    files: [],
    uploading: false,
    message: '',
    busy: false,
    phase: 'idle',
    intentId: null,
    intentRequest: null,
    jobId: null,
    view: null,
    permissionBusy: false,
    permissionError: null,
    decidedPermission: null,
    permissionListPending: [],
    permissionPendingCount: 0,
    permissionAuto: { all: false, kinds: [] },
    selectedPermissionId: null,
    permissionAutoBusy: false,
    replyText: null,
    replyAvailable: false,
    activityJobId: '',
    activitySource: 'none',
    activityTruncated: false,
    activityEvents: [],
    activityPhase: 'idle',
    activityError: '',
    thoughts: [],
    thoughtSummaryEnabled: true,
    error: null,
    notice: null,
    cliAuthStatus: 'unknown',
    cliInstallation: 'unknown',
    cliExecutable: '',
    cliVersion: '',
    cliAuthMessage: null,
    cliAuthFlow: null,
    refreshingModels: false,
    modelsRefreshMeta: null,
    modelsLastSuccessAt: null,
    modelsStale: false,
    modelsRefreshError: null,
    pinningDesktop: false,
    detectingDesktop: false,
    desktopDetectResult: null,
    desktopDetectError: null,
    desktopPinTarget: null,
    desktopPinnedAt: '',
    desktopCandidates: [],
    desktopSelectedHwnd: '',
    desktopError: null,
  };

  function snapshot() {
    return Object.freeze({
      ...state,
      pathRefs: Object.freeze([...state.pathRefs]),
      files: Object.freeze(state.files.map((entry) => Object.freeze({ ...entry }))),
      activityEvents: Object.freeze(state.activityEvents.map((entry) => Object.freeze({ ...entry }))),
      thoughts: Object.freeze(state.thoughts.map((entry) => Object.freeze({ ...entry }))),
      permissionListPending: Object.freeze([...state.permissionListPending]),
      permissionAuto: Object.freeze({
        all: Boolean(state.permissionAuto && state.permissionAuto.all),
        kinds: Object.freeze([...((state.permissionAuto && state.permissionAuto.kinds) || [])]),
      }),
      capabilities: state.capabilities ? Object.freeze({ ...state.capabilities }) : null,
    });
  }

  function emit() {
    const view = snapshot();
    for (const listener of listeners) listener(view);
  }

  function patch(next) {
    state = { ...state, ...next };
    emit();
  }

  function bridgeUp() {
    return !disposed && bridge.available !== false;
  }

  /**
   * Clear the polling timer. When `expect` is given the timer is only cleared if it
   * still belongs to that generation/job: a late reply for conversation A must not
   * cancel the timer that keeps conversation B reading its own final answer.
   */
  function stopPoll(expect) {
    if (timer === null) return;
    if (expect && (expect.generation !== timerGeneration || expect.jobId !== timerJobId)) return;
    clearTimer(timer);
    timer = null;
    timerGeneration = -1;
    timerJobId = null;
  }

  function schedulePoll() {
    stopPoll();
    if (disposed || state.collapsed || !state.jobId || !state.sessionReady) return;
    if (TERMINAL_PHASES.has(state.phase)) return;
    if (!bridgeUp()) return;
    const jobAtSchedule = state.jobId;
    const generationAtSchedule = sessionGeneration;
    timerGeneration = generationAtSchedule;
    timerJobId = jobAtSchedule;
    timer = setTimer(() => {
      timer = null;
      timerGeneration = -1;
      timerJobId = null;
      if (disposed || state.collapsed) return;
      if (sessionGeneration !== generationAtSchedule) return;
      if (state.jobId !== jobAtSchedule) return;
      void tick();
    }, pollMs);
  }

  function stopNativePoll(expect) {
    if (nativeTimer === null) return;
    if (expect && (expect.generation !== nativeTimerGeneration || expect.sessionId !== nativeTimerSessionId)) return;
    clearTimer(nativeTimer);
    nativeTimer = null;
    nativeTimerGeneration = -1;
    nativeTimerSessionId = null;
  }

  function isPageHidden() {
    return typeof document !== 'undefined' && document !== null && document.hidden === true;
  }

  // Known limitation: native ACP session activity relies on local single-shot polling
  // (NATIVE_POLL_MS = 2500ms, or NATIVE_HIDDEN_POLL_MS = 10000ms when document.hidden === true),
  // rather than ACP server push.
  function scheduleNativePoll() {
    stopNativePoll();
    if (disposed || state.collapsed || state.jobId || !state.sessionReady || !state.sessionId) return;
    if (!bridgeUp() || typeof bridge.nativeActivity !== 'function') return;
    const sessionAtSchedule = state.sessionId;
    const generationAtSchedule = sessionGeneration;
    const delay = isPageHidden() ? NATIVE_HIDDEN_POLL_MS : NATIVE_POLL_MS;
    nativeTimerGeneration = generationAtSchedule;
    nativeTimerSessionId = sessionAtSchedule;
    nativeTimer = setTimer(() => {
      nativeTimer = null;
      nativeTimerGeneration = -1;
      nativeTimerSessionId = null;
      if (disposed || state.collapsed || state.jobId || !state.sessionReady) return;
      if (sessionGeneration !== generationAtSchedule || state.sessionId !== sessionAtSchedule) return;
      void nativeTick(generationAtSchedule, sessionAtSchedule);
    }, delay);
  }

  async function nativeTick(generation, session) {
    await fetchNativeActivity(generation, session);
    if (disposed || state.collapsed || state.jobId || !state.sessionReady) return;
    if (generation !== sessionGeneration || state.sessionId !== session) return;
    scheduleNativePoll();
  }

  async function tick() {
    if (disposed || !state.jobId) return;
    const generation = sessionGeneration;
    const jobId = state.jobId;
    const session = state.sessionId;
    try {
      const result = await bridge.status(jobId, { session });
      if (disposed || generation !== sessionGeneration || state.jobId !== jobId) return;
      const view = result && result.view ? result.view : null;
      if (result && result.ok === false) {
        // A business failure is not a state update: keep the error code and the
        // last readable view, and keep observing only when the job can still move.
        patch({
          view: view || state.view,
          error: result.code || 'status_failed',
          notice: result.message || 'status_failed',
        });
        if (view && TERMINAL_PHASES.has(HOST_TO_PHASE[view.state] || 'unknown')) stopPoll();
        else schedulePoll();
        return;
      }
      const hostState = view && view.state ? view.state : 'accepted';
      const terminal = TERMINAL_PHASES.has(HOST_TO_PHASE[hostState] || 'unknown');
      const actualCancel = Boolean(view && view.stopReason === 'cancelled');
      const detailPhase =
        !terminal && view && view.detail && view.detail.phase === 'permission' ? 'permission' : null;
      const phase = actualCancel
        ? 'cancelled'
        : detailPhase || HOST_TO_PHASE[hostState] || 'unknown';
      patch({
        view,
        phase,
        error: terminal && !actualCancel && view && view.code ? view.code : null,
        notice: result && result.warning ? result.warning : null,
      });
      void fetchActivity(generation, jobId);
      void fetchPermissionList(generation, session);
      if (phase === 'replied') {
        await fetchReply(generation, jobId);
        if (disposed || generation !== sessionGeneration || state.jobId !== jobId) return;
        stopPoll({ generation, jobId });
        return;
      }
      if (TERMINAL_PHASES.has(phase)) {
        stopPoll();
        return;
      }
      schedulePoll();
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.jobId !== jobId) return;
      patch({ error: readErrorCode(error), notice: 'status_unavailable' });
      schedulePoll();
    }
  }

  async function fetchReply(generation = sessionGeneration, jobId = state.jobId) {
    if (!jobId) return;
    const session = state.sessionId;
    try {
      const result = await bridge.reply(jobId, { session });
      if (disposed || generation !== sessionGeneration || state.jobId !== jobId) return;
      patch({
        replyAvailable: Boolean(result && result.available),
        replyText: result && result.available ? result.text : null,
        notice: result && result.warning ? result.warning : null,
      });
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.jobId !== jobId) return;
      patch({ error: readErrorCode(error) });
    }
  }

  async function fetchActivity(generation = sessionGeneration, jobId = state.jobId) {
    if (!jobId || disposed || typeof bridge.activity !== 'function') return;
    const session = state.sessionId;
    if (state.activityJobId !== jobId) {
      patch({
        activityJobId: jobId,
        activitySource: 'job',
        activityTruncated: false,
        activityEvents: [],
        thoughts: [],
        activityPhase: 'checking',
        activityError: '',
      });
    }
    try {
      const result = await bridge.activity(jobId, { session });
      if (disposed || generation !== sessionGeneration || state.jobId !== jobId) return;
      if (result && result.ok === false) {
        patch({
          activityJobId: jobId,
          activitySource: 'job',
          activityTruncated: false,
          activityEvents: [],
          thoughts: [],
          activityPhase: 'error',
          activityError: result.message || result.code || 'activity_failed',
        });
        return;
      }
      const events = Array.isArray(result && result.events)
        ? result.events.map((ev) => ({
            toolCallId: String(ev && ev.toolCallId !== undefined ? ev.toolCallId : ''),
            kind: ['execute', 'edit', 'read', 'other'].includes(ev && ev.kind) ? ev.kind : 'unknown',
            title: String(ev && ev.title !== undefined ? ev.title : ''),
            status: String(ev && ev.status !== undefined ? ev.status : ''),
          }))
        : [];
      const thoughts = Array.isArray(result && result.thoughts)
        ? result.thoughts.map((it) => ({ text: String(it && it.text !== undefined ? it.text : '') }))
        : [];
      const thoughtSummaryEnabled = result && typeof result.thoughtSummaryEnabled === 'boolean'
        ? result.thoughtSummaryEnabled
        : true;
      patch({
        activityJobId: jobId,
        activitySource: 'job',
        activityTruncated: false,
        activityEvents: events,
        activityPhase: 'ready',
        activityError: '',
        thoughts,
        thoughtSummaryEnabled,
      });
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.jobId !== jobId) return;
      patch({
        activityJobId: jobId,
        activitySource: 'job',
        activityTruncated: false,
        activityEvents: [],
        thoughts: [],
        activityPhase: 'error',
        activityError: (error && error.message) || readErrorCode(error),
      });
    }
  }

  async function fetchNativeActivity(generation = sessionGeneration, session = state.sessionId) {
    if (disposed || !session || state.jobId || typeof bridge.nativeActivity !== 'function') return;
    try {
      const result = await bridge.nativeActivity(session, { session });
      if (disposed || generation !== sessionGeneration || state.jobId || state.sessionId !== session) return;
      if (result && result.ok === false) {
        patch({
          activityJobId: '',
          activitySource: 'session',
          activityTruncated: false,
          activityPhase: 'error',
          activityError: result.message || result.code || 'activity_failed',
        });
        return;
      }
      const events = Array.isArray(result && result.events)
        ? result.events.map((ev) => ({
            toolCallId: String(ev && ev.toolCallId !== undefined ? ev.toolCallId : ''),
            kind: ['execute', 'edit', 'read', 'other'].includes(ev && ev.kind) ? ev.kind : 'unknown',
            title: String(ev && ev.title !== undefined ? ev.title : ''),
            status: String(ev && ev.status !== undefined ? ev.status : ''),
          }))
        : [];
      const thoughts = Array.isArray(result && result.thoughts)
        ? result.thoughts.map((it) => ({ text: String(it && it.text !== undefined ? it.text : '') }))
        : [];
      const thoughtSummaryEnabled = result && typeof result.thoughtSummaryEnabled === 'boolean'
        ? result.thoughtSummaryEnabled
        : true;
      patch({
        activityJobId: '',
        activitySource: 'session',
        activityTruncated: Boolean(result && result.truncated),
        activityEvents: events,
        activityPhase: events.length > 0 || thoughts.length > 0 ? 'ready' : 'idle',
        activityError: '',
        thoughts,
        thoughtSummaryEnabled,
      });
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.jobId || state.sessionId !== session) return;
      patch({
        activityJobId: '',
        activitySource: 'session',
        activityTruncated: false,
        activityPhase: 'error',
        activityError: (error && error.message) || readErrorCode(error),
      });
    }
  }

  async function refreshCapabilities() {
    const available = bridgeUp();
    if (!available) {
      patch({ bridgeAvailable: false, capabilitiesError: 'remote_unavailable' });
      return null;
    }
    if (!state.sessionReady) {
      patch({ capabilities: null, capabilitiesError: null });
      return null;
    }
    const generation = sessionGeneration;
    const session = state.sessionId;
    try {
      const result = await bridge.capabilities({ session });
      // A late answer for the previous conversation must not overwrite the
      // options of the conversation the user is looking at now.
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) return null;
      const capabilities = result && result.capabilities ? result.capabilities : null;
      const transports = capabilities && Array.isArray(capabilities.transports) ? capabilities.transports : [];
      const transport = transports.includes(state.transport) ? state.transport : transports[0] || 'acp';
      const hasModels = capabilities && Array.isArray(capabilities.models) && capabilities.models.length > 0;
      patch({
        capabilities,
        capabilitiesError: null,
        transport,
        bridgeAvailable: true,
        desktopPinTarget: (capabilities && capabilities.target) || null,
        ...(hasModels ? { modelsLastSuccessAt: state.modelsLastSuccessAt ?? now(), modelsStale: false } : {}),
      });
      if (!state.jobId && session) {
        void fetchNativeActivity(generation, session);
        scheduleNativePoll();
      }
      if (session) {
        void fetchPermissionList(generation, session);
      }
      return capabilities;
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) return null;
      patch({ capabilitiesError: readErrorCode(error), capabilities: null, bridgeAvailable: bridgeUp() });
      return null;
    }
  }

  function freezeRequest(payload) {
    return Object.freeze({
      ...payload,
      pathRefs: Object.freeze([...payload.pathRefs]),
      attachments: Object.freeze([...payload.attachments]),
    });
  }

  function dispatch() {
    // Only a submission for the *same* generation may share the in-flight promise.
    // A submission for the new conversation must start on its own so it can receive
    // its own job id instead of the previous conversation's.
    if (inFlight && inFlightGeneration === sessionGeneration) return inFlight;
    if (disposed) return Promise.resolve({ ok: false, code: 'disposed' });
    if (!state.sessionReady) {
      patch({ error: 'session_unknown' });
      return Promise.resolve({ ok: false, code: 'session_unknown' });
    }
    if (state.busy) return Promise.resolve({ ok: false, code: 'busy' });
    if (state.uploading) return Promise.resolve({ ok: false, code: 'upload_pending' });
    if (state.message.trim() === '') {
      patch({ error: 'bad_request', notice: 'empty_message' });
      return Promise.resolve({ ok: false, code: 'bad_request' });
    }
    if (state.message.length > maxMessageChars) {
      patch({ error: 'message_too_long', notice: 'message_too_long' });
      return Promise.resolve({ ok: false, code: 'message_too_long' });
    }
    if (!bridgeUp()) {
      patch({ bridgeAvailable: false, error: 'remote_unavailable' });
      return Promise.resolve({ ok: false, code: 'remote_unavailable' });
    }
    if (state.transport === 'desktop') {
      const desktopEnabled = Boolean(state.capabilities && state.capabilities.desktop === true);
      const desktopTarget = state.desktopPinTarget || (state.capabilities && state.capabilities.target) || null;
      if (!desktopEnabled) {
        patch({ error: 'desktop_disabled', desktopError: { code: 'desktop_disabled', message: 'desktop_disabled', driftField: '' } });
        return Promise.resolve({ ok: false, code: 'desktop_disabled' });
      }
      if (!desktopTarget) {
        patch({
          error: 'desktop_target_not_configured',
          desktopError: { code: 'desktop_target_not_configured', message: 'desktop_target_not_configured', driftField: '' },
        });
        return Promise.resolve({ ok: false, code: 'desktop_target_not_configured' });
      }
    }

    // The intent id survives an ambiguous acceptance: pressing Dispatch again
    // observes the same Host job instead of producing a second prompt. A new
    // intent is a separate, explicit user action (newIntent()).
    const requestId = state.intentId || `crid_${now().toString(36)}_${++requestSeq}`;
    const generation = sessionGeneration;
    const sessionAtDispatch = state.sessionId;
    // Once an intent exists its request snapshot is immutable: retrying the
    // same intent (including after a lost acknowledgement) must not turn edited
    // local fields into a different request. Only newIntent() starts over.
    const isDesktop = state.transport === 'desktop';
    const payload =
      state.intentId && state.intentRequest
        ? state.intentRequest
        : freezeRequest({
            clientRequestId: requestId,
            message: state.message,
            transport: state.transport,
            model: isDesktop ? null : state.model || null,
            effort: isDesktop ? null : state.effort || null,
            pathRefs: [...state.pathRefs],
            attachments: isDesktop ? [] : state.files.map((entry) => entry.receiptId),
          });
    patch({
      busy: true,
      intentId: requestId,
      intentRequest: payload,
      error: null,
      notice: requestId === state.intentId && state.phase === 'acceptance_unknown' ? 'intent_kept' : null,
      phase: 'pending',
      replyText: null,
      replyAvailable: false,
    });

    inFlightGeneration = generation;
    inFlight = (async () => {
      const stillCurrent = () =>
        !disposed && generation === sessionGeneration && state.sessionId === sessionAtDispatch;
      try {
        const result = await bridge.dispatch(payload, { session: sessionAtDispatch });
        if (!stillCurrent()) {
          // The user moved to another conversation while this dispatch was in
          // flight. The job stays owned by the original session on the Host; the new
          // conversation must not adopt its id or its reply.
          return { ok: false, code: 'stale_session' };
        }
        if (!result || result.ok !== true) {
          const code = (result && result.code) || 'not_sent';
          const notSent = Boolean(result && result.status === 'not_sent');
          const isDesktopErr = typeof code === 'string' && code.startsWith('desktop_');
          patch({
            busy: false,
            phase: notSent ? 'not_sent' : 'unknown',
            intentId: notSent ? null : requestId,
            intentRequest: notSent ? null : payload,
            jobId: (result && result.jobId) || null,
            error: code,
            ...(isDesktopErr
              ? {
                  desktopError: {
                    code,
                    message: (result && result.message) || code,
                    driftField: (result && result.detail && result.detail.driftField) || '',
                  },
                }
              : {}),
          });
          return { ok: false, code, jobId: (result && result.jobId) || null };
        }
        const phase = HOST_TO_PHASE[result.status] || 'accepted';
        // Only an explicit new intent may change the request identity. In
        // particular reused/accepted/acceptance_unknown must keep the same id, or
        // a transport retry would silently become a second prompt. The uploaded
        // receipts are still cleared once the Host accepted this dispatch; a
        // retry for a not-sent job keeps them for the same deliberate retry.
        const keepIntent = result.status !== 'not_sent';
        const nextJobId = result.jobId || null;
        const resetActivity = Boolean(nextJobId && state.activityJobId !== nextJobId);
        patch({
          busy: false,
          intentId: keepIntent ? requestId : null,
          intentRequest: keepIntent ? payload : null,
          jobId: nextJobId,
          phase,
          view: result.view || null,
          files: result.status === 'not_sent' ? state.files : [],
          ...(resetActivity
            ? {
                activityJobId: nextJobId,
                activitySource: 'job',
                activityTruncated: false,
                activityEvents: [],
                thoughts: [],
                activityPhase: 'idle',
                activityError: '',
              }
            : {}),
        });
        if (result.jobId) {
          stopNativePoll();
          schedulePoll();
        }
        return { ok: true, jobId: result.jobId, phase };
      } catch (error) {
        if (!stillCurrent()) return { ok: false, code: 'stale_session' };
        const code = readErrorCode(error);
        patch({ busy: false, error: code, phase: code === 'not_sent' ? 'not_sent' : 'acceptance_unknown' });
        return { ok: false, code };
      } finally {
        // A late finish for the previous generation must not clear the submission
        // that the new conversation already started.
        if (inFlightGeneration === generation) {
          inFlight = null;
          inFlightGeneration = -1;
        }
      }
    })();
    return inFlight;
  }

  function cancel() {
    if (!state.jobId || !bridgeUp()) return Promise.resolve({ ok: false, code: 'no_job' });
    const generation = sessionGeneration;
    const jobId = state.jobId;
    const session = state.sessionId;
    return (async () => {
      try {
        const result = await bridge.cancel(jobId, { session });
        if (disposed || generation !== sessionGeneration || state.jobId !== jobId) {
          return { ok: false, code: 'stale_session' };
        }
        if (result && result.ok === false) {
          patch({ error: result.code || 'cancel_failed', view: result.view || state.view });
          return { ok: false, code: result.code || 'cancel_failed' };
        }
        const view = result && result.view ? result.view : null;
        const hostState = view && view.state ? view.state : '';
        const actualCancel = Boolean(view && view.stopReason === 'cancelled');
        if (actualCancel) {
          stopPoll({ generation, jobId });
          patch({ view, phase: 'cancelled', notice: 'cancelled', error: null });
          return { ok: true, phase: 'cancelled' };
        }
        if (hostState === 'replied') {
          patch({ view, phase: 'replied', notice: 'cancel_already_replied' });
          await fetchReply(generation, jobId);
          // The reply fetch can outlive the conversation. Re-check both the
          // generation and the job before touching the timer: a slow reply for A
          // must not stop the poll that belongs to B. The scoped stopPoll is a
          // second guard in case the timer was replaced while awaiting.
          if (disposed || generation !== sessionGeneration || state.jobId !== jobId) {
            return { ok: false, code: 'stale_session' };
          }
          stopPoll({ generation, jobId });
          return { ok: true, phase: 'replied' };
        }
        if (hostState === 'failed' || hostState === 'not_sent') {
          stopPoll({ generation, jobId });
          patch({
            view,
            phase: HOST_TO_PHASE[hostState] || 'failed',
            error: view && view.code ? view.code : 'cancel_failed',
          });
          return { ok: true, phase: hostState };
        }
        // session/cancel was accepted but the prompt has not settled yet. Keep the
        // job id and polling: only the actual cancelled stopReason may render the
        // cancelled state.
        patch({ view, phase: HOST_TO_PHASE[hostState] || 'accepted', notice: 'cancel_pending' });
        schedulePoll();
        return { ok: true, phase: 'cancel_pending' };
      } catch (error) {
        if (disposed || generation !== sessionGeneration || state.jobId !== jobId) {
          return { ok: false, code: 'stale_session' };
        }
        const code = readErrorCode(error);
        patch({ error: code });
        return { ok: false, code };
      }
    })();
  }

  function setSession(next) {
    const value = next || null;
    if (value === boundSession) return false;
    boundSession = value;
    // Invalidate every in-flight read/dispatch started for the previous session.
    sessionGeneration += 1;
    stopPoll();
    stopNativePoll();
    patch({
      sessionId: value,
      sessionReady: Boolean(value),
      // Inputs and pickers belong to the conversation. Clearing them is
      // deliberate: no draft cache is kept, so the first submission in the new
      // conversation can never carry the previous conversation's text, paths,
      // transport, model or effort.
      message: '',
      pathRefs: [],
      files: [],
      uploading: false,
      transport: 'acp',
      model: '',
      effort: '',
      capabilities: null,
      capabilitiesError: null,
      bridgeAvailable: bridge.available !== false,
      jobId: null,
      view: null,
      phase: 'idle',
      intentId: null,
      intentRequest: null,
      busy: false,
      replyText: null,
      replyAvailable: false,
      activityJobId: '',
      activitySource: 'none',
      activityTruncated: false,
      activityEvents: [],
      activityPhase: 'idle',
      activityError: '',
      thoughts: [],
      thoughtSummaryEnabled: true,
      error: null,
      notice: null,
      cliAuthStatus: 'unknown',
      cliAuthMessage: null,
      cliAuthFlow: null,
      permissionBusy: false,
      permissionError: null,
      decidedPermission: null,
      permissionListPending: [],
      permissionPendingCount: 0,
      permissionAuto: { all: false, kinds: [] },
      selectedPermissionId: null,
      permissionAutoBusy: false,
    });
    if (value && !state.collapsed) scheduleNativePoll();
    return true;
  }

  function setCollapsed(collapsed) {
    if (state.collapsed === collapsed) return;
    if (collapsed) {
      stopPoll();
      stopNativePoll();
    }
    patch({ collapsed });
    if (!collapsed) {
      schedulePoll();
      scheduleNativePoll();
    }
  }

  function newIntent() {
    stopNativePoll();
    patch({
      intentId: null,
      intentRequest: null,
      notice: 'new_intent',
      replyText: null,
      replyAvailable: false,
      activityJobId: '',
      activitySource: 'none',
      activityTruncated: false,
      activityEvents: [],
      activityPhase: 'idle',
      activityError: '',
      thoughts: [],
      thoughtSummaryEnabled: true,
    });
    return true;
  }

  function setMessage(message) {
    patch({ message: typeof message === 'string' ? message : '' });
  }

  function setTransport(transport) {
    const transports = state.capabilities && Array.isArray(state.capabilities.transports) ? state.capabilities.transports : ['acp'];
    if (!transports.includes(transport)) {
      const code = transport === 'desktop' ? 'desktop_disabled' : 'unsupported_capability';
      patch({
        error: code,
        notice: 'transport',
        ...(transport === 'desktop' ? { desktopError: { code: 'desktop_disabled', message: 'desktop_disabled', driftField: '' } } : {}),
      });
      return false;
    }
    const desktopTarget = state.desktopPinTarget || (state.capabilities && state.capabilities.target) || null;
    if (transport === 'desktop' && !desktopTarget) {
      patch({
        transport,
        desktopError: { code: 'desktop_target_not_configured', message: 'desktop_target_not_configured', driftField: '' },
      });
      return true;
    }
    patch({
      transport,
      ...(transport === 'acp' &&
      state.desktopError &&
      (state.desktopError.code === 'desktop_disabled' || state.desktopError.code === 'desktop_target_not_configured')
        ? { desktopError: null }
        : {}),
    });
    return true;
  }

  function setModel(model) {
    const caps = state.capabilities;
    const models = caps ? caps.models : null;
    const value = typeof model === 'string' ? model : '';
    if (value !== '' && (!Array.isArray(models) || !models.includes(value))) {
      patch({ error: 'unsupported_capability', notice: 'model' });
      return false;
    }
    patch({ model: value });
    if (
      value !== '' &&
      !state.refreshingModels &&
      typeof bridge.refreshModels === 'function' &&
      (!caps ||
        !caps.modelEfforts ||
        !Object.hasOwn(caps.modelEfforts, value) ||
        (Array.isArray(caps.degradedModels) && caps.degradedModels.includes(value)))
    ) {
      void refreshModels();
    }
    return true;
  }

  function setEffort(effort) {
    const { efforts } = resolveEffortCapability(state.capabilities, state.model);
    const value = typeof effort === 'string' ? effort : '';
    if (value !== '' && !efforts.includes(value)) {
      patch({ error: 'unsupported_capability', notice: 'effort' });
      return false;
    }
    patch({ effort: value });
    return true;
  }

  function addPathRef(path) {
    if (!isAbsoluteHostPath(path)) {
      patch({ error: 'bad_request', notice: 'path_not_absolute' });
      return false;
    }
    if (state.pathRefs.length >= maxPathRefs) {
      patch({ error: 'bad_request', notice: 'too_many_paths' });
      return false;
    }
    const value = path.trim();
    if (state.pathRefs.includes(value)) return true;
    patch({ pathRefs: [...state.pathRefs, value] });
    return true;
  }

  function removePathRef(path) {
    patch({ pathRefs: state.pathRefs.filter((entry) => entry !== path) });
  }

  /**
   * Upload browser-selected files through the DSH session upload service. The
   * bytes are stored by DSH under this exact session; only the receipt id is
   * sent with the dispatch. The Host resolves that receipt with the calling
   * agent, so a receipt from another session cannot be relayed.
   */
  async function addFiles(fileList) {
    const uploader = getUploader();
    if (!uploader || typeof uploader.upload !== 'function') {
      patch({ error: 'unsupported_capability', notice: 'upload' });
      return { ok: false, code: 'unsupported_capability' };
    }
    if (!state.sessionId) {
      patch({ error: 'session_unknown' });
      return { ok: false, code: 'session_unknown' };
    }
    const files = Array.from(fileList || []).filter((file) => file && typeof file.name === 'string');
    if (files.length === 0) return { ok: true, added: 0 };
    if (state.uploading) return { ok: false, code: 'busy' };
    if (state.files.length + files.length > maxFiles) {
      patch({ error: 'bad_request', notice: 'too_many_files' });
      return { ok: false, code: 'bad_request' };
    }
    const generation = sessionGeneration;
    const session = state.sessionId;
    patch({ uploading: true, error: null, notice: 'uploading' });
    const added = [];
    try {
      for (const file of files) {
        const raw = await uploader.upload(session, file, file.name);
        if (disposed || generation !== sessionGeneration || state.sessionId !== session) {
          return { ok: false, code: 'stale_session' };
        }
        if (raw && raw.ok === false) throw new Error(raw.error || 'upload_failed');
        const value = raw && raw.value !== undefined ? raw.value : raw;
        if (!value || typeof value.receiptId !== 'string' || value.receiptId === '') {
          throw new Error('upload_receipt_missing');
        }
        if (state.files.some((entry) => entry.receiptId === value.receiptId)) continue;
        const info = value.file || {};
        added.push({
          receiptId: value.receiptId,
          name: typeof info.name === 'string' ? info.name : file.name,
          bytes:
            typeof info.bytes === 'number'
              ? info.bytes
              : typeof file.size === 'number'
                ? file.size
                : null,
        });
      }
      if (added.length > 0) patch({ files: [...state.files, ...added], uploading: false, notice: null });
      else patch({ uploading: false, notice: null });
      return { ok: true, added: added.length };
    } catch (error) {
      if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
      patch({ uploading: false, error: readErrorCode(error) || 'upload_failed', notice: 'upload_failed' });
      return { ok: false, code: 'upload_failed' };
    }
  }

  function removeFile(receiptId) {
    patch({ files: state.files.filter((entry) => entry.receiptId !== receiptId) });
  }

  function refresh() {
    void fetchPermissionList();
    if (!state.jobId) return Promise.resolve({ ok: false, code: 'no_job' });
    return tick();
  }

  // 0.6.3: the pending list is global - it no longer depends on the session the
  // panel was opened with (a sidebar with no selectable session still shows it).
  async function fetchPermissionList(generation = sessionGeneration, session = state.sessionId) {
    if (disposed || !bridgeUp() || typeof bridge.permissionList !== 'function') return null;
    try {
      const result = await bridge.permissionList({}, session ? { session } : undefined);
      if (disposed || generation !== sessionGeneration) return null;
      if (!result || result.ok === false) return null;
      const pending = Array.isArray(result.pending) ? result.pending : [];
      const pendingCount = Number.isFinite(result.pendingCount) ? result.pendingCount : pending.length;
      const auto = result.auto && typeof result.auto === 'object'
        ? {
            all: result.auto.all === true,
            kinds: Array.isArray(result.auto.kinds) ? result.auto.kinds.filter((k) => typeof k === 'string' && k !== '') : [],
          }
        : { all: false, kinds: [] };
      const stillSelected =
        state.selectedPermissionId && pending.some((item) => item && item.permissionId === state.selectedPermissionId);
      const selectedPermissionId = stillSelected
        ? state.selectedPermissionId
        : (pending[0] && pending[0].permissionId) || null;
      patch({
        permissionListPending: pending,
        permissionPendingCount: pendingCount,
        permissionAuto: auto,
        selectedPermissionId,
      });
      return result;
    } catch {
      return null;
    }
  }

  function selectPermission(permissionId) {
    const nextId = typeof permissionId === 'string' && permissionId !== '' ? permissionId : null;
    if (nextId === state.selectedPermissionId) return;
    patch({ selectedPermissionId: nextId });
  }

  async function disablePermissionAuto() {
    if (disposed || !state.sessionId || !bridgeUp() || typeof bridge.permissionAuto !== 'function') {
      return { ok: false, code: 'remote_unavailable' };
    }
    const generation = sessionGeneration;
    const session = state.sessionId;
    patch({ permissionAutoBusy: true, permissionError: null });
    try {
      const result = await bridge.permissionAuto({ sessionId: session, enabled: false }, { session });
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) {
        return { ok: false, code: 'stale_session' };
      }
      if (result && result.ok === false) {
        patch({ permissionAutoBusy: false, permissionError: result.code || 'permission_failed' });
        return { ok: false, code: result.code || 'permission_failed' };
      }
      const nextAuto = result && result.auto && typeof result.auto === 'object'
        ? {
            all: result.auto.all === true,
            kinds: Array.isArray(result.auto.kinds) ? result.auto.kinds.filter((k) => typeof k === 'string' && k !== '') : [],
          }
        : { all: false, kinds: [] };
      patch({ permissionAutoBusy: false, permissionError: null, permissionAuto: nextAuto });
      await fetchPermissionList(generation, session);
      if (state.jobId) await tick();
      return { ok: true, auto: nextAuto };
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) {
        return { ok: false, code: 'stale_session' };
      }
      const code = readErrorCode(error) || 'permission_failed';
      patch({ permissionAutoBusy: false, permissionError: code });
      return { ok: false, code };
    }
  }

  function readReply() {
    if (!state.jobId) return Promise.resolve({ ok: false, code: 'no_job' });
    return fetchReply();
  }

  async function refreshAuthStatus() {
    if (disposed) return { ok: false, authStatus: 'unknown', code: 'disposed' };
    if (!state.sessionReady) {
      patch({ cliAuthStatus: 'unknown', cliAuthMessage: null });
      return { ok: false, authStatus: 'unknown', code: 'session_unknown' };
    }
    if (!bridgeUp() || typeof bridge.authStatus !== 'function') {
      patch({ cliAuthStatus: 'unknown', cliAuthMessage: null });
      return { ok: false, authStatus: 'unknown', code: 'remote_unavailable' };
    }
    const generation = sessionGeneration;
    const session = state.sessionId;
    patch({ cliAuthStatus: 'checking', cliAuthMessage: null });
    try {
      const result = await bridge.authStatus({ session });
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) {
        return { ok: false, authStatus: 'unknown', code: 'stale_session' };
      }
      const nextStatus =
        result && (result.authStatus === 'loggedin' || result.authStatus === 'unauthenticated')
          ? result.authStatus
          : 'unknown';
      patch({
        cliAuthStatus: nextStatus,
        cliInstallation: result?.installation || 'unknown',
        cliExecutable: result?.executable || '',
        cliVersion: result?.version || '',
        cliAuthMessage: result && typeof result.message === 'string' && result.message !== '' ? result.message : null,
      });
      return { ok: Boolean(result && result.ok), authStatus: nextStatus, message: result?.message || null };
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) {
        return { ok: false, authStatus: 'unknown', code: 'stale_session' };
      }
      patch({ cliAuthStatus: 'unknown', cliAuthMessage: null, error: readErrorCode(error) });
      return { ok: false, authStatus: 'unknown', code: readErrorCode(error) };
    }
  }

  async function loginCli() {
    if (disposed) return { ok: false, authStatus: 'unknown', code: 'disposed' };
    if (!state.sessionReady) {
      patch({ error: 'session_unknown' });
      return { ok: false, authStatus: 'unknown', code: 'session_unknown' };
    }
    if (!bridgeUp() || typeof bridge.login !== 'function') {
      patch({ bridgeAvailable: bridgeUp(), error: 'remote_unavailable' });
      return { ok: false, authStatus: 'unknown', code: 'remote_unavailable' };
    }
    const generation = sessionGeneration;
    const session = state.sessionId;
    patch({ cliAuthStatus: 'logging_in', cliAuthMessage: null, cliAuthFlow: null, error: null });
    try {
      const result = await bridge.login({ session });
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) {
        return { ok: false, authStatus: 'unknown', code: 'stale_session' };
      }
      const nextStatus =
        result && (result.authStatus === 'loggedin' || result.authStatus === 'unauthenticated')
          ? result.authStatus
          : 'unknown';
      patch({
        cliAuthStatus: nextStatus,
        cliAuthFlow: result && typeof result.flow === 'string' ? result.flow : null,
        cliAuthMessage: result && typeof result.message === 'string' && result.message !== '' ? result.message : null,
        error: result && result.ok === false ? result.code || 'login_failed' : null,
      });
      return {
        ok: Boolean(result && result.ok),
        authStatus: nextStatus,
        flow: result?.flow || null,
        message: result?.message || null,
      };
    } catch (error) {
      if (disposed || generation !== sessionGeneration || state.sessionId !== session) {
        return { ok: false, authStatus: 'unknown', code: 'stale_session' };
      }
      const code = readErrorCode(error);
      patch({ cliAuthStatus: 'unknown', error: code });
      return { ok: false, authStatus: 'unknown', code };
    }
  }

  async function refreshModels() {
    if (disposed) return { ok: false, code: 'disposed' };
    if (!boundSession) return { ok: false, code: 'session_unknown' };
    if (!bridgeUp() || typeof bridge.refreshModels !== 'function') {
      const err = { code: 'remote_unavailable', message: 'remote_unavailable' };
      patch({ modelsRefreshError: err, modelsStale: true });
      return { ok: false, ...err };
    }
    if (state.refreshingModels) return { ok: false, code: 'busy' };
    const generation = sessionGeneration;
    patch({ refreshingModels: true, modelsRefreshError: null });
    try {
      const result = await bridge.refreshModels({ session: boundSession });
      if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
      if (!result || result.ok === false) {
        const err = {
          code: (result && typeof result.code === 'string' && result.code) || 'catalog_refresh_failed',
          message: (result && typeof result.message === 'string' && result.message) || 'catalog_refresh_failed',
        };
        patch({
          refreshingModels: false,
          modelsRefreshError: err,
          modelsStale: true,
        });
        return { ok: false, ...err };
      }
      const nextModels = Array.isArray(result.models)
        ? result.models.map((item) => (typeof item === 'string' ? item : item && item.id)).filter(Boolean)
        : [];
      const degraded = Array.isArray(result.degraded) ? result.degraded : [];
      const meta = {
        discoveredAt: result.discoveredAt || '',
        elapsedMs: Number.isFinite(result.elapsedMs) ? result.elapsedMs : 0,
        degraded,
        count: nextModels.length,
      };
      const nextCapabilities = {
        ...(state.capabilities || {}),
        models: nextModels,
        ...(Array.isArray(result.efforts) ? { efforts: result.efforts } : {}),
        ...(result.modelEfforts && typeof result.modelEfforts === 'object' ? { modelEfforts: result.modelEfforts } : {}),
        ...(Array.isArray(result.degradedModels) ? { degradedModels: result.degradedModels } : {}),
      };
      patch({
        refreshingModels: false,
        modelsRefreshMeta: meta,
        modelsLastSuccessAt: now(),
        modelsStale: false,
        modelsRefreshError: null,
        capabilities: nextCapabilities,
      });
      return { ok: true, models: nextModels, ...meta };
    } catch (error) {
      if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
      const err = {
        code: readErrorCode(error),
        message: String((error && error.message) || error || 'request_failed'),
      };
      patch({
        refreshingModels: false,
        modelsRefreshError: err,
        modelsStale: true,
      });
      return { ok: false, ...err };
    }
  }

  function setDesktopSelectedHwnd(hwnd) {
    patch({ desktopSelectedHwnd: hwnd == null ? '' : String(hwnd) });
  }

  async function pinDesktopWindow({ hwnd } = {}) {
    if (disposed) return { ok: false, code: 'disposed' };
    if (!boundSession) return { ok: false, code: 'session_unknown' };
    if (!bridgeUp() || typeof bridge.desktopPin !== 'function') {
      const err = { code: 'remote_unavailable', message: 'remote_unavailable', driftField: '' };
      patch({ desktopError: err });
      return { ok: false, ...err };
    }
    if (state.pinningDesktop) return { ok: false, code: 'busy' };
    const generation = sessionGeneration;
    patch({ pinningDesktop: true, desktopError: null });
    try {
      const result = await bridge.desktopPin(
        { action: 'pin', ...(hwnd !== undefined && hwnd !== '' ? { hwnd } : {}) },
        { session: boundSession },
      );
      if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
      if (result && result.ok === true && result.target) {
        patch({
          pinningDesktop: false,
          desktopPinTarget: result.target,
          desktopPinnedAt: new Date(now()).toISOString(),
          desktopCandidates: [],
          desktopSelectedHwnd: '',
          desktopError: null,
          capabilities: { ...(state.capabilities || {}), target: result.target },
        });
        return result;
      }
      const code = (result && typeof result.code === 'string' && result.code) || 'desktop_target_unverified';
      const candidates = Array.isArray(result && result.candidates) ? result.candidates : [];
      patch({
        pinningDesktop: false,
        desktopCandidates: candidates,
        desktopSelectedHwnd: candidates[0] && candidates[0].hwnd != null ? String(candidates[0].hwnd) : '',
        desktopError: {
          code,
          message: (result && result.message) || code,
          driftField: (result && result.detail && result.detail.driftField) || '',
        },
      });
      return { ok: false, code, candidates };
    } catch (error) {
      if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
      const code = readErrorCode(error) || 'desktop_target_unverified';
      const err = { code, message: String((error && error.message) || error || code), driftField: '' };
      patch({ pinningDesktop: false, desktopError: err });
      return { ok: false, ...err };
    }
  }

  async function detectDesktopWindows() {
    if (disposed) return { ok: false, code: 'disposed' };
    if (!boundSession) return { ok: false, code: 'session_unknown' };
    if (!bridgeUp() || typeof bridge.desktopDetect !== 'function') {
      const err = { code: 'remote_unavailable', message: 'remote_unavailable' };
      patch({ desktopDetectError: err, desktopDetectResult: null });
      return { ok: false, ...err };
    }
    if (state.detectingDesktop) return { ok: false, code: 'busy' };
    const generation = sessionGeneration;
    patch({ detectingDesktop: true, desktopDetectError: null });
    try {
      const result = await bridge.desktopDetect({}, { session: boundSession });
      if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
      if (result && result.ok === true) {
        const detectResult = {
          enabled: result.enabled !== false,
          reason: result.reason || '',
          candidates: Array.isArray(result.candidates) ? result.candidates : [],
        };
        patch({
          detectingDesktop: false,
          desktopDetectResult: detectResult,
          desktopDetectError: null,
        });
        return result;
      }
      const code = (result && typeof result.code === 'string' && result.code) || 'desktop_target_unverified';
      const err = { code, message: (result && result.message) || code };
      patch({ detectingDesktop: false, desktopDetectError: err, desktopDetectResult: null });
      return { ok: false, ...err };
    } catch (error) {
      if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
      const code = readErrorCode(error) || 'desktop_target_unverified';
      const err = { code, message: String((error && error.message) || error || code) };
      patch({ detectingDesktop: false, desktopDetectError: err, desktopDetectResult: null });
      return { ok: false, ...err };
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function dispose() {
    disposed = true;
    stopPoll();
    stopNativePoll();
    listeners.clear();
  }

  /**
   * Human decision for an ACP permission request (0.6.0). This is the only
   * path that can approve: agent-facing tools expose `antigravity_permission`
   * with action=list only, so the model can never approve its own request.
   */
  function decidePermission(decision, optionId, scope) {
    const view = state.view;
    const listPending = Array.isArray(state.permissionListPending) ? state.permissionListPending : [];
    const selectedFromList = state.selectedPermissionId
      ? listPending.find((item) => item && item.permissionId === state.selectedPermissionId)
      : null;
    const pending = selectedFromList || (view && view.pendingPermission ? view.pendingPermission : null) || listPending[0] || null;
    if (!pending || !bridgeUp()) return Promise.resolve({ ok: false, code: 'permission_not_pending' });
    const generation = sessionGeneration;
    const permissionId = pending.permissionId;
    const session = state.sessionId;
    patch({ permissionBusy: true, permissionError: null });
    return (async () => {
      try {
        const result = await bridge.permissionRespond(
          { permissionId, decision, ...(optionId ? { optionId } : {}), ...(scope && scope !== 'once' ? { scope } : {}) },
          { session },
        );
        if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
        if (result && result.ok === false) {
          patch({ permissionBusy: false, permissionError: result.code || 'permission_failed', view: result.view || state.view });
          return { ok: false, code: result.code || 'permission_failed' };
        }
        const nextPendingList = Array.isArray(result && result.pendingPermissions) ? result.pendingPermissions : state.permissionListPending;
        const nextPendingCount = Number.isFinite(result && result.pendingCount) ? result.pendingCount : nextPendingList.length;
        const nextAuto = result && result.auto && typeof result.auto === 'object'
          ? {
              all: result.auto.all === true,
              kinds: Array.isArray(result.auto.kinds) ? result.auto.kinds.filter((k) => typeof k === 'string' && k !== '') : [],
            }
          : state.permissionAuto;
        patch({
          permissionBusy: false,
          permissionError: null,
          view: result && result.view ? result.view : state.view,
          permissionListPending: nextPendingList,
          permissionPendingCount: nextPendingCount,
          permissionAuto: nextAuto,
          selectedPermissionId: (nextPendingList[0] && nextPendingList[0].permissionId) || null,
          decidedPermission: result
            ? { decision: result.decision || decision, decidedBy: result.decidedBy || 'panel', permissionId }
            : state.decidedPermission,
        });
        void fetchPermissionList(generation, session);
        return { ok: true, permissionId };
      } catch (error) {
        if (disposed || generation !== sessionGeneration) return { ok: false, code: 'stale_session' };
        const code = readErrorCode(error) || 'permission_failed';
        patch({ permissionBusy: false, permissionError: code });
        return { ok: false, code };
      }
    })();
  }

  return {
    getState: snapshot,
    subscribe,
    dispatch,
    newIntent,
    cancel,
    decidePermission,
    selectPermission,
    disablePermissionAuto,
    refreshPermissionList: () => fetchPermissionList(),
    refresh,
    refreshNativeActivity: () => fetchNativeActivity(),
    readReply,
    refreshCapabilities,
    refreshAuthStatus,
    refreshModels,
    pinDesktopWindow,
    detectDesktopWindows,
    setDesktopSelectedHwnd,
    loginCli,
    setSession,
    setCollapsed,
    setMessage,
    setTransport,
    setModel,
    setEffort,
    addPathRef,
    removePathRef,
    addFiles,
    removeFile,
    dispose,
    _internal: {
      hasTimer: () => timer !== null,
      hasNativeTimer: () => nativeTimer !== null,
      timerJobId: () => timerJobId,
      inFlightGeneration: () => inFlightGeneration,
      sessionGeneration: () => sessionGeneration,
      isDisposed: () => disposed,
    },
  };
}

function phaseTextKey(phase) {
  switch (phase) {
    case 'pending':
      return 'state.pending';
    case 'accepted':
      return 'state.accepted';
    case 'acceptance_unknown':
      return 'state.acceptanceUnknown';
    case 'busy':
      return 'state.busy';
    case 'replied':
      return 'state.replied';
    case 'failed':
      return 'state.failed';
    case 'cancelled':
      return 'state.cancelled';
    case 'not_sent':
      return 'state.notSent';
    case 'idle':
      return 'state.idle';
    default:
      return 'state.unknown';
  }
}

function authStatusTextKey(status) {
  switch (status) {
    case 'loggedin':
      return 'auth.statusLoggedin';
    case 'unauthenticated':
      return 'auth.statusUnauthenticated';
    case 'checking':
      return 'auth.statusChecking';
    case 'logging_in':
      return 'auth.loggingIn';
    default:
      return 'auth.statusUnknown';
  }
}

const AUTH_COPY = Object.freeze({
  'auth.label': 'Antigravity CLI 登录',
  'auth.login': '登录 Antigravity CLI',
  'auth.loggingIn': '正在发起登录…',
  'auth.refresh': '刷新登录状态',
  'auth.statusLoggedin': '已登录',
  'auth.statusUnauthenticated': '未登录',
  'auth.statusUnknown': '状态未知',
  'auth.statusChecking': '检查中…',
  'auth.unauthenticatedHint': 'Antigravity CLI 尚未登录，请点击“登录 Antigravity CLI”完成官方授权。',
});

function authText(t, key) {
  const translated = t(key);
  return translated === key ? (AUTH_COPY[key] ?? key) : translated;
}

/**
 * React view. `React` is injected so this module stays loadable in Node tests and
 * never imports a second copy of React.
 */
const PANEL_STYLES = `
.antigravity-bridge { --ag-space: var(--dsw-alias-spacing-md, 12px); box-sizing: border-box; display: grid; gap: var(--ag-space); width: 100%; max-width: 760px; padding: var(--dsw-alias-spacing-lg, 16px); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-lg, 12px); box-shadow: var(--dsw-alias-shadow-surface, 0 4px 16px rgb(0 0 0 / 12%)); }
.antigravity-bridge, .antigravity-bridge * { box-sizing: border-box; }
.antigravity-bridge__header { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); }
.antigravity-bridge__toggle { display: flex; align-items: center; gap: 9px; min-width: 0; padding: 0; color: inherit; background: transparent; border: 0; cursor: pointer; font: inherit; text-align: left; }
.antigravity-bridge__title { font-size: 14px; font-weight: 600; letter-spacing: .01em; }
.antigravity-bridge__phase, .antigravity-bridge__transport-badge { padding: 3px 8px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border-radius: 999px; font-size: 12px; white-space: nowrap; }
.antigravity-bridge__body { display: grid; gap: var(--ag-space); }
.antigravity-bridge__field { display: grid; gap: 6px; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; }
.antigravity-bridge__field input, .antigravity-bridge__field select, .antigravity-bridge__field textarea { width: 100%; height: 32px; min-height: 32px; padding: 4px 10px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-sm, 6px); font: inherit; font-size: 13px; font-weight: 400; resize: vertical; }
.antigravity-bridge__field textarea { height: auto; min-height: 96px; padding: 8px 10px; line-height: 1.45; }
.antigravity-bridge__field input:focus-visible, .antigravity-bridge__field select:focus-visible, .antigravity-bridge__field textarea:focus-visible, .antigravity-bridge button:focus-visible { outline: 2px solid var(--dsw-alias-focus-ring, var(--dsw-alias-brand-primary)); outline-offset: 2px; }
.antigravity-bridge__row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--ag-space); }
.antigravity-bridge__pathrow, .antigravity-bridge__files { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.antigravity-bridge__file-input { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; }
.antigravity-bridge__pathrow input { flex: 1 1 220px; }
.antigravity-bridge button { height: 32px; min-height: 32px; padding: 0 12px; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-sm, 6px); cursor: pointer; font: inherit; font-size: 13px; font-weight: 500; display: inline-flex; align-items: center; justify-content: center; }
.antigravity-bridge button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12)); }
.antigravity-bridge button:disabled { cursor: not-allowed; opacity: .55; }
.antigravity-bridge__primary { color: var(--dsw-alias-label-primary-foreground, #ffffff) !important; background: var(--dsw-alias-brand-primary) !important; border-color: var(--dsw-alias-brand-primary) !important; font-weight: 600; }
.antigravity-bridge__actions { display: flex; gap: 8px; flex-wrap: wrap; padding-top: 4px; }
.antigravity-bridge__auth { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 8px 10px; background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-alias-radius-sm, 6px); }
.antigravity-bridge__auth-info { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.antigravity-bridge__auth-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.antigravity-status-pill { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 1.4; }
.antigravity-status-pill--success { color: var(--dsw-alias-state-success-primary, #15803d); }
.antigravity-status-pill--error { color: var(--dsw-alias-state-error-primary, #b42318); }
.antigravity-status-pill--warn { color: var(--dsw-alias-state-warn-primary, #b45309); }
.antigravity-status-dot { display: inline-block; width: 8px; height: 8px; border-radius: 999px; background: currentColor; flex: 0 0 auto; }
.antigravity-status-word { font-weight: 700; }
.antigravity-bridge__details { margin: 0; padding: 6px 10px; background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-alias-radius-sm, 6px); }
.antigravity-bridge__summary { cursor: pointer; font-size: 12px; line-height: 1.4; color: var(--dsw-alias-label-secondary); font-weight: 500; list-style-position: inside; }
.antigravity-bridge__details-body { display: grid; gap: 6px; margin-top: 6px; }
.antigravity-bridge__banner, .antigravity-bridge__permission, .antigravity-bridge__notice, .antigravity-bridge__error { margin: 0; padding: 9px 11px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border-left: 3px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-sm, 6px); font-size: 12px; line-height: 1.45; }
.antigravity-bridge__error { color: var(--dsw-alias-state-error-primary, #b42318); border-left-color: var(--dsw-alias-state-error-primary, #b42318); }
.antigravity-bridge__permission { display: grid; gap: 6px; color: var(--dsw-alias-label-primary); border-left-color: var(--dsw-alias-state-warn-primary, #b45309); }
.antigravity-bridge__permission-title { margin: 0; font-size: 12.5px; font-weight: 600; }
.antigravity-bridge__permission-detail, .antigravity-bridge__permission-name, .antigravity-bridge__permission-hint, .antigravity-bridge__permission-error { margin: 0; font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.antigravity-bridge__permission-name { overflow-wrap: anywhere; }
.antigravity-bridge__permission-command { margin: 0; padding: 6px 8px; max-height: 160px; overflow: auto; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.08)); border-radius: var(--dsw-alias-radius-sm, 6px); font-family: var(--dsw-alias-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11.5px; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
.antigravity-bridge__permission-locations { overflow-wrap: anywhere; }
.antigravity-bridge__permission-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.antigravity-bridge__permission-actions button { height: 30px; min-height: 30px; padding: 0 12px; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-sm, 6px); cursor: pointer; font: inherit; font-size: 12.5px; font-weight: 500; }
.antigravity-bridge__permission-actions button[disabled] { cursor: default; opacity: .55; }
.antigravity-bridge__paths { display: grid; gap: 5px; margin: 6px 0 0; padding: 0; list-style: none; }
.antigravity-bridge__paths li { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-alias-radius-sm, 6px); font-size: .78rem; }
.antigravity-bridge__paths code { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.antigravity-bridge__hint { color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 400; }
.antigravity-bridge__status { display: grid; grid-template-columns: auto 1fr; gap: 5px 12px; margin: 0; padding: 12px; background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-alias-radius-sm, 6px); font-size: .8rem; }
.antigravity-bridge__status dt { color: var(--dsw-alias-label-secondary); font-weight: 600; font-size: 12px; }
.antigravity-bridge__status dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
.antigravity-bridge__reply { max-height: 260px; overflow: auto; white-space: pre-wrap; line-height: 1.5; }
.antigravity-bridge__activity { display: grid; gap: 6px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-alias-radius-sm, 6px); font-size: .8rem; }
.antigravity-bridge__activity-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.antigravity-bridge__activity-list { display: grid; gap: 6px; margin: 0; padding-left: 18px; color: var(--dsw-alias-label-secondary); }
.antigravity-bridge__activity-row { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.antigravity-chip { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; line-height: 1.5; border: 1px solid transparent; }
.antigravity-chip--warn { color: var(--dsw-alias-state-warn-primary, #b45309); background: var(--dsw-alias-state-warn-bg, rgba(180, 83, 9, 0.12)); border-color: var(--dsw-alias-state-warn-border, rgba(180, 83, 9, 0.28)); }
.antigravity-chip--business { color: var(--dsw-alias-brand-primary, #1d4ed8); background: var(--dsw-alias-brand-bg, rgba(29, 78, 216, 0.12)); border-color: var(--dsw-alias-brand-border, rgba(29, 78, 216, 0.28)); }
.antigravity-chip--success { color: var(--dsw-alias-state-success-primary, #15803d); background: var(--dsw-alias-state-success-bg, rgba(21, 128, 61, 0.12)); border-color: var(--dsw-alias-state-success-border, rgba(21, 128, 61, 0.28)); }
.antigravity-chip--error { color: var(--dsw-alias-state-error-primary, #b42318); background: var(--dsw-alias-state-error-bg, rgba(180, 35, 24, 0.12)); border-color: var(--dsw-alias-state-error-border, rgba(180, 35, 24, 0.28)); }
.antigravity-chip--neutral { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); border-color: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); }
.antigravity-bridge__thought { margin: 0; padding: 8px 11px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-alias-radius-sm, 6px); font-size: .8rem; line-height: 1.4; }
.antigravity-bridge__thought-label { font-weight: 600; }
.antigravity-bridge--collapsed { padding: 12px 16px; }
@media (max-width: 640px) { .antigravity-bridge { padding: 14px; } .antigravity-bridge__row { grid-template-columns: 1fr; } .antigravity-bridge__header { align-items: flex-start; flex-direction: column; } .antigravity-bridge__actions button { flex: 1 1 auto; } }
`;

function statusToneFromLogin(status) {
  if (status === 'loggedin') return 'success';
  if (status === 'unauthenticated') return 'error';
  return 'warn';
}

function statusToneFromInstall(installation) {
  if (installation === 'available') return 'success';
  if (installation === 'missing' || installation === 'unusable') return 'error';
  return 'warn';
}

function statusToneFromWritable(writable) {
  if (writable === true) return 'success';
  if (writable === false) return 'error';
  return 'warn';
}

function activityChipClass(status) {
  if (status === 'pending') return 'antigravity-chip antigravity-chip--warn';
  if (status === 'in_progress') return 'antigravity-chip antigravity-chip--business';
  if (status === 'completed') return 'antigravity-chip antigravity-chip--success';
  if (status === 'failed') return 'antigravity-chip antigravity-chip--error';
  return 'antigravity-chip antigravity-chip--neutral';
}

function renderStatusPill(h, tone, label, extraProps = {}) {
  return h(
    'span',
    { ...extraProps, className: `antigravity-status-pill antigravity-status-pill--${tone}` },
    h('span', { className: 'antigravity-status-dot', 'aria-hidden': 'true' }),
    h('span', { className: 'antigravity-status-word' }, label),
  );
}

export function createPanelComponent({ React, translate = createTranslator(), bridge, uploader = null, getUploader = null }) {
  if (!React || typeof React.createElement !== 'function') {
    throw new TypeError('createPanelComponent requires React');
  }
  const h = React.createElement;
  const { useEffect, useRef, useState } = React;
  const t = translate;
  const styleTag = h('style', { 'data-antigravity-bridge-style': 'true' }, PANEL_STYLES);

  return function AntigravityBridgePanel(props) {
    const slotSessionId = (props && (props.sessionId || (props.session && props.session.id) || (props.conversation && props.conversation.id))) || null;
    const injectedController = props && props.controller ? props.controller : null;
    const controllerRef = useRef(injectedController);
    if (controllerRef.current === null) {
      controllerRef.current = createPanelController({
        bridge, sessionId: slotSessionId, uploader, getUploader: getUploader || undefined,
      });
    }
    const controller = injectedController || controllerRef.current;
    const [state, setState] = useState(() => controller.getState());
    const pathInputRef = useRef(null);
    const fileInputRef = useRef(null);

    useEffect(() => {
      setState(controller.getState());
      const unsubscribe = controller.subscribe(setState);
      return () => {
        unsubscribe();
        if (!injectedController) controller.dispose();
      };
    }, [controller, injectedController]);

    useEffect(() => {
      // Switching the slot's conversation clears the panel's inputs (see
      // setSession) and re-reads the capabilities of the conversation now shown,
      // so B's pickers never advertise A's options.
      controller.setSession(slotSessionId);
      void controller.refreshCapabilities();
    }, [controller, slotSessionId]);

    const capabilities = state.capabilities;
    const transports = capabilities && Array.isArray(capabilities.transports) ? capabilities.transports : ['acp'];
    const desktopEnabled = Boolean(capabilities && capabilities.desktop === true) || transports.includes('desktop');
    const desktopTarget = state.desktopPinTarget || (capabilities && capabilities.target) || null;
    const isDesktop = state.transport === 'desktop';
    const models = capabilities && Array.isArray(capabilities.models) ? capabilities.models : null;
    const effortCapability = resolveEffortCapability(capabilities, state.model);
    const efforts = capabilities ? effortCapability.efforts : null;
    const pathRefsSupported = Boolean(capabilities && capabilities.attachments && capabilities.attachments.pathRefs);
    const uploadSupported = Boolean(
      !isDesktop && capabilities && capabilities.attachments && capabilities.attachments.uploadReceipt && (getUploader || uploader),
    );

    const header = h(
      'div',
      { className: 'antigravity-bridge__header' },
      h(
        'button',
        {
          type: 'button',
          className: 'antigravity-bridge__toggle',
          'aria-expanded': state.collapsed ? 'false' : 'true',
          'aria-label': state.collapsed ? t('panel.expand') : t('panel.collapse'),
          onClick: () => controller.setCollapsed(!state.collapsed),
        },
        h('span', { className: 'antigravity-bridge__title' }, t('title')),
        h('span', { className: 'antigravity-bridge__phase', 'data-phase': state.phase }, t(phaseTextKey(state.phase))),
      ),
      h(
        'span',
        { className: 'antigravity-bridge__transport-badge' },
        state.transport === 'desktop' ? t('transport.desktop') : t('transport.acp'),
      ),
    );

    if (state.collapsed) {
      return h('section', { className: 'antigravity-bridge antigravity-bridge--collapsed', 'aria-label': t('title') }, styleTag, header);
    }

    const banners = [];
    if (!state.sessionReady) {
      banners.push(h('p', { key: 'nosession', className: 'antigravity-bridge__banner', role: 'status' }, t('banner.noSession')));
    }
    if (!state.bridgeAvailable) {
      banners.push(h('p', { key: 'noremote', className: 'antigravity-bridge__banner', role: 'status' }, t('banner.noRemote')));
    }
    if (state.capabilitiesError) {
      banners.push(h('p', { key: 'nocaps', className: 'antigravity-bridge__banner', role: 'alert' }, t('banner.capabilitiesFailed')));
    }
    if (state.phase === 'permission') {
      banners.push(
        h(
          'div',
          { key: 'permission', className: 'antigravity-bridge__permission', role: 'alert' },
          h('p', null, t('permission.title')),
          h('p', null, t('permission.hint')),
        ),
      );
    }
    if (state.error === 'cross_session_denied') {
      banners.push(h('p', { key: 'xsession', className: 'antigravity-bridge__banner', role: 'alert' }, t('banner.crossSession')));
    }

    const desktopOptionLabel = !desktopEnabled
      ? t('transport.desktopDisabled')
      : desktopTarget
        ? t('transport.desktop')
        : t('transport.desktopUnconfigured');

    const transportField = h(
      'label',
      { className: 'antigravity-bridge__field', key: 'transport' },
      h('span', null, t('transport.label')),
      h(
        'select',
        {
          value: state.transport,
          disabled: state.busy,
          onChange: (event) => controller.setTransport(event.target.value),
        },
        h('option', { value: 'acp' }, t('transport.acp')),
        h('option', { value: 'desktop', disabled: !desktopEnabled }, desktopOptionLabel),
      ),
    );

    const modelField = h(
      'label',
      { className: 'antigravity-bridge__field', key: 'model' },
      h('span', null, t('model.label')),
      isDesktop
        ? h(
            'select',
            { value: '', disabled: true, 'data-testid': 'desktop-model-readonly' },
            h('option', { value: '' }, t('model.desktopCurrent')),
          )
        : models && models.length > 0
          ? h(
              'select',
              { value: state.model, disabled: state.busy, onChange: (event) => controller.setModel(event.target.value) },
              h('option', { value: '' }, t('model.auto')),
              models.map((value) => h('option', { key: value, value }, value)),
            )
          : h('span', { className: 'antigravity-bridge__hint' }, t('model.unsupported')),
    );

    const hasModelStatus = Boolean(
      state.modelsRefreshMeta || state.modelsRefreshError || state.modelsStale,
    );
    const modelStatusRow = hasModelStatus
      ? h(
          'div',
          { className: 'antigravity-bridge__model-status', 'data-testid': 'models-status-row' },
          state.modelsRefreshMeta
            ? h(
                'span',
                { className: 'antigravity-bridge__hint', 'data-testid': 'models-refresh-meta' },
                t('models.refreshed', { count: state.modelsRefreshMeta.count, ms: state.modelsRefreshMeta.elapsedMs }),
              )
            : null,
          state.modelsRefreshMeta && state.modelsRefreshMeta.degraded && state.modelsRefreshMeta.degraded.length > 0
            ? h(
                'span',
                { className: 'antigravity-bridge__warning', 'data-testid': 'models-refresh-degraded' },
                t('models.degraded', {
                  items: state.modelsRefreshMeta.degraded.map((d) => `${d.modelId}(${d.reason})`).join(', '),
                }),
              )
            : null,
          state.modelsRefreshError || state.modelsStale
            ? h(
                'span',
                { className: 'antigravity-bridge__warning', 'data-testid': 'models-stale-hint' },
                t('models.stale', {
                  time: state.modelsLastSuccessAt ? new Date(state.modelsLastSuccessAt).toTimeString().slice(0, 8) : '--:--:--',
                }),
              )
            : null,
          state.modelsRefreshError
            ? h(
                'span',
                { className: 'antigravity-bridge__error', 'data-testid': 'models-refresh-error' },
                t('models.refreshFailed', {
                  code: state.modelsRefreshError.code,
                  message: state.modelsRefreshError.message,
                }),
              )
            : null,
        )
      : null;

    const effortField = h(
      'label',
      { className: 'antigravity-bridge__field', key: 'effort' },
      h('span', null, t('effort.label')),
      isDesktop
        ? h(
            'select',
            { value: '', disabled: true, 'data-testid': 'desktop-effort-readonly' },
            h('option', { value: '' }, t('effort.desktopCurrent')),
          )
        : efforts && efforts.length > 0
          ? h(
              'select',
              { value: state.effort, disabled: state.busy, onChange: (event) => controller.setEffort(event.target.value) },
              h('option', { value: '' }, t('effort.auto')),
              efforts.map((value) => h('option', { key: value, value }, value)),
            )
          : effortCapability.modelKnown
            ? h(
                'span',
                { className: 'antigravity-bridge__hint', 'data-testid': 'effort-model-unsupported' },
                t(effortCapability.degraded ? 'effort.modelDegraded' : 'effort.modelUnsupported'),
              )
            : h('span', { className: 'antigravity-bridge__hint' }, t('effort.unsupported')),
      !isDesktop && effortCapability.degraded && efforts && efforts.length > 0
        ? h('span', { className: 'antigravity-bridge__hint', 'data-testid': 'effort-model-degraded' }, t('effort.modelDegraded'))
        : null,
    );

    const formatDesktopError = (err) => {
      if (!err || !err.code) return '';
      const key = `desktop.error.${err.code}`;
      const formatted = t(key, { code: err.code, field: err.driftField || 'target', message: err.message || err.code });
      return formatted === key
        ? t('desktop.error.generic', { code: err.code, message: err.message || err.code })
        : formatted;
    };

    const hasDesktopRow = Boolean(desktopTarget || state.desktopError || (state.desktopCandidates && state.desktopCandidates.length > 0));
    const desktopStatusRow = hasDesktopRow
      ? h(
          'div',
          { className: 'antigravity-bridge__model-status', 'data-testid': 'desktop-status-row' },
          desktopTarget
            ? h(
                'span',
                { className: 'antigravity-bridge__hint', 'data-testid': 'desktop-pinned-summary' },
                t('desktop.pinnedSummary', {
                  pid: desktopTarget.pid,
                  hwnd: desktopTarget.hwnd,
                  uri: desktopTarget.uri,
                  time: state.desktopPinnedAt ? new Date(state.desktopPinnedAt).toTimeString().slice(0, 8) : '--:--:--',
                }),
              )
            : null,
          state.desktopCandidates && state.desktopCandidates.length > 0
            ? h(
                'div',
                { className: 'antigravity-bridge__pathrow', 'data-testid': 'desktop-candidate-picker' },
                h('span', { className: 'antigravity-bridge__hint' }, t('desktop.chooseCandidate')),
                h(
                  'select',
                  {
                    'data-testid': 'desktop-candidate-select',
                    value: state.desktopSelectedHwnd || String(state.desktopCandidates[0].hwnd),
                    onChange: (event) => controller.setDesktopSelectedHwnd(event.target.value),
                  },
                  state.desktopCandidates.map((c) =>
                    h('option', { key: String(c.hwnd), value: String(c.hwnd) }, `pid ${c.pid} · hwnd ${c.hwnd} · ${c.redactedUri || ''}`),
                  ),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    'data-action': 'confirm-pin-desktop',
                    disabled: state.pinningDesktop,
                    onClick: () =>
                      void controller.pinDesktopWindow({
                        hwnd: state.desktopSelectedHwnd || (state.desktopCandidates[0] && state.desktopCandidates[0].hwnd),
                      }),
                  },
                  t('desktop.confirmPin'),
                ),
              )
            : null,
          state.desktopError
            ? h(
                'span',
                {
                  className: 'antigravity-bridge__error',
                  'data-testid': 'desktop-error',
                  'data-error-code': state.desktopError.code,
                },
                formatDesktopError(state.desktopError),
              )
            : null,
        )
      : null;

    const attachmentField = h(
      'div',
      { className: 'antigravity-bridge__field', key: 'attachments' },
      h('span', null, t('attachments.label')),
      pathRefsSupported
        ? h(
            'div',
            { className: 'antigravity-bridge__pathrow' },
            h('input', {
              ref: pathInputRef,
              type: 'text',
              placeholder: t('attachments.placeholder'),
              disabled: state.busy,
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  const value = event.currentTarget.value;
                  if (controller.addPathRef(value) && pathInputRef.current) pathInputRef.current.value = '';
                }
              },
            }),
            h(
              'button',
              {
                type: 'button',
                disabled: state.busy,
                onClick: () => {
                  const value = pathInputRef.current ? pathInputRef.current.value : '';
                  if (controller.addPathRef(value) && pathInputRef.current) pathInputRef.current.value = '';
                },
              },
              t('attachments.add'),
            ),
          )
        : h('span', { className: 'antigravity-bridge__hint' }, t('attachments.unsupported')),
      state.pathRefs.length > 0
        ? h(
            'ul',
            { className: 'antigravity-bridge__paths' },
            state.pathRefs.map((entry) =>
              h(
                'li',
                { key: entry },
                h('code', null, entry),
                h(
                  'button',
                  { type: 'button', onClick: () => controller.removePathRef(entry), 'aria-label': t('attachments.remove') },
                  '\u00d7',
                ),
              ),
            ),
          )
        : null,
      h('span', { className: 'antigravity-bridge__hint' }, t('attachments.pathOnly')),
      uploadSupported
        ? h(
            'div',
            { className: 'antigravity-bridge__files' },
            h('span', null, t('attachments.filesLabel')),
            h('input', {
              ref: fileInputRef,
              className: 'antigravity-bridge__file-input',
              type: 'file',
              multiple: true,
              disabled: state.busy || state.uploading,
              'aria-label': t('attachments.choose'),
              onChange: async (event) => {
                const input = event.currentTarget;
                if (input.files && input.files.length > 0) await controller.addFiles(input.files);
                input.value = '';
              },
            }),
            state.uploading
              ? h('span', { className: 'antigravity-bridge__hint', role: 'status' }, t('attachments.uploading'))
              : h('button', { type: 'button', disabled: state.busy, onClick: () => fileInputRef.current && fileInputRef.current.click() }, t('attachments.choose')),
            state.files.length > 0
              ? h(
                  'ul',
                  { className: 'antigravity-bridge__paths' },
                  state.files.map((entry) =>
                    h(
                      'li',
                      { key: entry.receiptId },
                      h('code', null, entry.name),
                      entry.bytes === null
                        ? null
                        : h('span', { className: 'antigravity-bridge__hint' }, t('attachments.bytes').replace('{bytes}', String(entry.bytes))),
                      h(
                        'button',
                        { type: 'button', onClick: () => controller.removeFile(entry.receiptId), 'aria-label': t('attachments.remove') },
                        '\u00d7',
                      ),
                    ),
                  ),
                )
              : null,
            state.notice === 'upload'
              ? h('span', { className: 'antigravity-bridge__hint', role: 'status' }, t('attachments.fileUnsupported'))
              : null,
            state.notice === 'upload_failed'
              ? h('span', { className: 'antigravity-bridge__hint', role: 'alert' }, t('attachments.uploadFailed'))
              : null,
          )
        : isDesktop
          ? h('span', { className: 'antigravity-bridge__hint', 'data-testid': 'desktop-path-only-hint' }, t('attachments.desktopPathOnly'))
          : h('span', { className: 'antigravity-bridge__hint' }, t('attachments.fileUnsupported')),
    );

    const authBar = h(
      'div',
      { className: 'antigravity-bridge__auth', 'data-auth-status': state.cliAuthStatus },
      h(
        'div',
        { className: 'antigravity-bridge__auth-info' },
        h('span', null, authText(t, 'auth.label')),
        renderStatusPill(
          h,
          statusToneFromLogin(state.cliAuthStatus),
          authText(t, authStatusTextKey(state.cliAuthStatus)),
          { 'data-auth-badge': state.cliAuthStatus },
        ),
      ),
      h(
        'div',
        { className: 'antigravity-bridge__auth-actions' },
        h(
          'button',
          {
            type: 'button',
            'data-action': 'cli-login',
            disabled: state.busy || !state.sessionReady || !state.bridgeAvailable || state.cliInstallation === 'missing' || state.cliAuthStatus === 'logging_in',
            onClick: () => void controller.loginCli(),
          },
          state.cliAuthStatus === 'logging_in' ? authText(t, 'auth.loggingIn') : authText(t, 'auth.login'),
        ),
        h(
          'button',
          {
            type: 'button',
            'data-action': 'cli-auth-refresh',
            disabled: state.busy || !state.sessionReady || !state.bridgeAvailable || state.cliAuthStatus === 'checking',
            onClick: () => void controller.refreshAuthStatus(),
          },
          authText(t, 'auth.refresh'),
        ),
      ),
    );

    const authNotes = [];
    if (state.cliAuthStatus === 'unknown') authNotes.push(h('p', { key: 'auth-unknown', className: 'antigravity-bridge__notice' }, authText(t, 'auth.terminalHint')));
    authNotes.push(h('p', { key: 'auth-privacy', className: 'antigravity-bridge__notice', 'data-auth-privacy': '' }, authText(t, 'auth.privacy')));
    banners.push(
      h(
        'details',
        { key: 'auth-notes', className: 'antigravity-bridge__details' },
        h('summary', { className: 'antigravity-bridge__summary' }, authText(t, 'auth.notesSummary')),
        h('div', { className: 'antigravity-bridge__details-body' }, authNotes),
      ),
    );
    if (state.cliExecutable) banners.push(h('p', { key: 'cli-path', className: 'antigravity-bridge__notice', 'data-cli-installation': state.cliInstallation }, `${state.cliExecutable} ${state.cliVersion}`));
    if (state.cliInstallation === 'missing') banners.push(h('p', { key: 'cli-install', className: 'antigravity-bridge__notice' }, authText(t, 'auth.installHint')));
    if (state.cliAuthStatus === 'unauthenticated') {
      banners.push(
        h('p', { key: 'unauth', className: 'antigravity-bridge__banner', role: 'alert', 'data-auth-hint': 'unauthenticated' }, authText(t, 'auth.unauthenticatedHint')),
      );
    }
    if (state.cliAuthMessage) {
      banners.push(
        h('p', { key: 'authmsg', className: 'antigravity-bridge__notice', role: 'status', 'data-auth-message': '' }, state.cliAuthMessage),
      );
    }

    const embedded = Boolean(props && props.embedded);
    const listPending = Array.isArray(state.permissionListPending) ? state.permissionListPending : [];
    const viewPending = state.view && state.view.pendingPermission ? state.view.pendingPermission : null;
    const selectedFromList = state.selectedPermissionId
      ? listPending.find((item) => item && item.permissionId === state.selectedPermissionId)
      : null;
    const pendingPermission = selectedFromList || viewPending || listPending[0] || null;
    const pendingCount = Number.isFinite(state.permissionPendingCount)
      ? Math.max(state.permissionPendingCount, listPending.length, pendingPermission ? 1 : 0)
      : (listPending.length || (pendingPermission ? 1 : 0));
    const permissionAuto = state.permissionAuto && typeof state.permissionAuto === 'object'
      ? state.permissionAuto
      : { all: false, kinds: [] };
    const autoKinds = Array.isArray(permissionAuto.kinds) ? permissionAuto.kinds : [];
    const hasAutoScope = Boolean(permissionAuto.all || autoKinds.length > 0);
    const autoScopeLabel = permissionAuto.all && autoKinds.length > 0
      ? `${t('permission.autoScopeAll')} / ${t('permission.autoScopeKind')}`
      : permissionAuto.all
        ? t('permission.autoScopeAll')
        : `${t('permission.autoScopeKind')} (${autoKinds.join(', ')})`;

    const permissionSummaryBar = h(
      'div',
      { className: 'antigravity-bridge__permission-bar', 'data-testid': 'permission-summary-bar' },
      h(
        'span',
        { className: 'antigravity-bridge__permission-count', 'data-testid': 'permission-pending-count' },
        t('permission.pendingCount', { count: pendingCount }),
      ),
      listPending.length > 0
        ? h(
            'div',
            { className: 'antigravity-bridge__permission-tabs', role: 'tablist' },
            listPending.map((item, idx) => {
              const active = pendingPermission && item.permissionId === pendingPermission.permissionId;
              return h(
                'button',
                {
                  key: item.permissionId || String(idx),
                  type: 'button',
                  className: `antigravity-bridge__permission-tab${active ? ' is-active' : ''}`,
                  'aria-pressed': active ? 'true' : 'false',
                  'data-testid': 'permission-pending-item',
                  'data-permission-id': item.permissionId || '',
                  onClick: () => controller.selectPermission(item.permissionId),
                },
                `#${idx + 1} ${item.title || item.kind || item.permissionId || ''}`,
              );
            }),
          )
        : null,
      hasAutoScope
        ? h(
            'span',
            { className: 'antigravity-bridge__permission-auto', 'data-testid': 'permission-auto-badge' },
            t('permission.autoBadge', { scope: autoScopeLabel }),
            h(
              'button',
              {
                type: 'button',
                className: 'antigravity-bridge__permission-auto-disable',
                'data-testid': 'permission-auto-disable',
                'data-action': 'disable-permission-auto',
                disabled: state.permissionAutoBusy,
                onClick: () => void controller.disablePermissionAuto(),
              },
              t('permission.disableAuto'),
            ),
          )
        : null,
    );

    const permissionOptions = pendingPermission && Array.isArray(pendingPermission.options) ? pendingPermission.options : [];
    const allowOption = permissionOptions.find((option) => option && option.kind === 'allow_once') || permissionOptions.find((option) => option && String(option.kind || '').startsWith('allow'));
    const denyOption = permissionOptions.find((option) => option && option.kind === 'reject_once') || permissionOptions.find((option) => option && String(option.kind || '').startsWith('reject'));
    const permissionDetail = pendingPermission && pendingPermission.detail && typeof pendingPermission.detail === 'object'
      ? pendingPermission.detail
      : null;
    const rawPermissionCommand = permissionDetail && typeof permissionDetail.command === 'string'
      ? permissionDetail.command
      : '';
    const permissionDetailCommand = rawPermissionCommand.slice(0, 2000);
    const permissionDetailTruncated =
      rawPermissionCommand.length > 2000 || Boolean(permissionDetail && permissionDetail.truncated);
    const permissionDetailLocations = permissionDetail && Array.isArray(permissionDetail.locations)
      ? permissionDetail.locations
          .map((item) => (item && typeof item.path === 'string' ? (item.line ? `${item.path}:${item.line}` : item.path) : ''))
          .filter((item) => item !== '')
          .slice(0, 5)
      : [];
    const permissionCard = pendingPermission
      ? h(
          'div',
          { className: 'antigravity-bridge__permission', role: 'group', 'aria-label': t('permission.title') },
          h('p', { className: 'antigravity-bridge__permission-title' }, t('permission.title')),
          h(
            'p',
            { className: 'antigravity-bridge__permission-detail' },
            `${t('permission.requested')} ${pendingPermission.toolCallId || pendingPermission.kind || ''}`,
          ),
          pendingPermission.title ? h('p', { className: 'antigravity-bridge__permission-name' }, String(pendingPermission.title)) : null,
          permissionDetailCommand
            ? h('pre', { className: 'antigravity-bridge__permission-command' }, permissionDetailCommand)
            : null,
          permissionDetailTruncated
            ? h(
                'p',
                { className: 'antigravity-bridge__hint', 'data-testid': 'permission-detail-truncated' },
                t('permission.detailTruncated'),
              )
            : null,
          permissionDetailLocations.length > 0
            ? h(
                'p',
                { className: 'antigravity-bridge__permission-locations' },
                `${t('permission.locations')} ${permissionDetailLocations.join(' · ')}`,
              )
            : null,
          h('p', { className: 'antigravity-bridge__permission-hint' }, t('permission.userOnly')),
          h('p', { className: 'antigravity-bridge__permission-scope-hint' }, t('permission.scopeHint')),
          state.permissionError
            ? h('p', { className: 'antigravity-bridge__permission-error' }, `${t('permission.failed')} ${state.permissionError}`)
            : null,
          h(
            'div',
            { className: 'antigravity-bridge__permission-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'antigravity-bridge__permission-approve',
                disabled: state.permissionBusy,
                onClick: () => void controller.decidePermission('approved', allowOption ? allowOption.optionId : undefined),
              },
              t('permission.approve'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'antigravity-bridge__permission-approve-kind',
                disabled: state.permissionBusy,
                onClick: () => void controller.decidePermission('approved', allowOption ? allowOption.optionId : undefined, 'kind'),
              },
              t('permission.approveKind'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'antigravity-bridge__permission-approve-all',
                disabled: state.permissionBusy,
                onClick: () => void controller.decidePermission('approved', allowOption ? allowOption.optionId : undefined, 'all'),
              },
              t('permission.approveAll'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'antigravity-bridge__permission-reject',
                disabled: state.permissionBusy,
                onClick: () => void controller.decidePermission('rejected', denyOption ? denyOption.optionId : undefined),
              },
              t('permission.reject'),
            ),
          ),
        )
      : null;
    const body = h(
      'div',
      { className: 'antigravity-bridge__body' },
      embedded ? null : authBar,
      permissionSummaryBar,
      banners,
      permissionCard,
      h(
        'label',
        { className: 'antigravity-bridge__field' },
        h('span', null, t('message.label')),
        h('textarea', {
          rows: 3,
          value: state.message,
          placeholder: t('message.placeholder'),
          disabled: state.busy,
          onChange: (event) => controller.setMessage(event.target.value),
        }),
      ),
      h('div', { className: 'antigravity-bridge__row' }, transportField, modelField, effortField),
      modelStatusRow,
      desktopStatusRow,
      attachmentField,
      h(
        'div',
        { className: 'antigravity-bridge__actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'antigravity-bridge__primary',
            disabled: state.busy || !state.sessionReady || !state.bridgeAvailable || state.message.trim() === '' || (isDesktop && !desktopTarget),
            onClick: () => void controller.dispatch(),
          },
          state.busy ? t('state.pending') : t('actions.dispatch'),
        ),
        state.intentId
          ? h(
              'button',
              {
                type: 'button',
                disabled: state.busy,
                onClick: () => controller.newIntent(),
              },
              t('actions.newIntent'),
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            disabled: !state.jobId || state.phase === 'cancelled' || state.phase === 'replied',
            onClick: () => void controller.cancel(),
          },
          t('actions.cancel'),
        ),
        h('button', { type: 'button', disabled: !state.jobId, onClick: () => void controller.refresh() }, t('actions.refresh')),
        h(
          'button',
          { type: 'button', disabled: !state.jobId, onClick: () => void controller.readReply() },
          t('actions.readReply'),
        ),
      ),
      h(
        'dl',
        { className: 'antigravity-bridge__status', 'data-phase': state.phase },
        h('dt', null, t('session.label')),
        h('dd', null, state.sessionId || '\u2014'),
        state.jobId ? h('dt', null, 'jobId') : null,
        state.jobId ? h('dd', null, h('code', null, state.jobId)) : null,
        state.view?.workspaceRoot ? h('dt', null, 'Workspace') : null,
        state.view?.workspaceRoot ? h('dd', null, h('code', null, state.view.workspaceRoot)) : null,
        h('dt', null, t('reply.label')),
        h('dd', { className: 'antigravity-bridge__reply' }, state.replyAvailable ? state.replyText : t('reply.empty')),
      ),
      (state.jobId || (state.sessionId && state.activitySource === 'session' && (state.activityPhase === 'ready' || state.activityPhase === 'error' || state.activityEvents.length > 0)))
        ? h(
            'section',
            {
              className: 'antigravity-bridge__activity',
              'data-activity-region': '',
              'data-activity-source': state.jobId ? 'job' : 'session',
            },
            h('h3', { className: 'antigravity-bridge__activity-title' }, t(state.jobId ? 'activity.title' : 'nativeActivity.title')),
            h('p', { className: 'antigravity-bridge__hint' }, t(state.jobId ? 'activity.readonly' : 'nativeActivity.readonly')),
            !state.jobId
              ? h('p', { className: 'antigravity-bridge__hint', 'data-activity-local-derived': '' }, t('nativeActivity.localDerivedNote'))
              : null,
            !state.jobId && state.activityTruncated
              ? h('p', { className: 'antigravity-bridge__hint', 'data-activity-truncated': '' }, t('nativeActivity.truncated'))
              : null,
            state.activityPhase === 'error'
              ? h('p', { className: 'antigravity-bridge__error', role: 'alert' }, `${t('activity.error')}: ${state.activityError}`)
              : state.activityPhase === 'ready' && state.activityEvents.length === 0
                ? h('p', { className: 'antigravity-bridge__hint' }, t(state.jobId ? 'activity.empty' : 'nativeActivity.empty'))
                : state.activityEvents.length > 0
                  ? h(
                      'ul',
                      { className: 'antigravity-bridge__activity-list' },
                      state.activityEvents.map((ev, idx) =>
                        h(
                          'li',
                          {
                            key: `${ev.toolCallId || 'ev'}-${idx}`,
                            'data-activity-item': '',
                            'data-activity-kind': ev.kind,
                            'data-activity-status': ev.status,
                          },
                          h(
                            'span',
                            { className: 'antigravity-bridge__activity-row' },
                            h('span', null, `${t(`activity.kind.${['execute', 'edit', 'read', 'other'].includes(ev.kind) ? ev.kind : 'unknown'}`)} · ${ev.title || '\u2014'}`),
                            h('span', { className: activityChipClass(ev.status) }, ev.status || '\u2014'),
                          ),
                        ),
                      ),
                    )
                  : null,
          )
        : null,
      state.thoughtSummaryEnabled !== false && state.thoughts.length > 0
        ? h(
            'div',
            { className: 'antigravity-bridge__thought', 'data-thought-region': '', role: 'note' },
            h('span', { className: 'antigravity-bridge__thought-label' }, t('thought.summary')),
            h('span', { 'data-thought-line': '' }, `：${state.thoughts.map((it) => String(it?.text ?? '')).filter(Boolean).join(' · ').slice(0, 300)}`),
          )
        : null,
      state.notice ? h('p', { className: 'antigravity-bridge__notice', role: 'status' }, state.notice) : null,
      state.error ? h('p', { className: 'antigravity-bridge__error', role: 'alert', 'data-error-code': state.error }, t('error.label')) : null,
    );

    return h('section', { className: 'antigravity-bridge', 'aria-label': t('title'), 'data-phase': state.phase }, styleTag, header, body);
  };
}

export const SIDEBAR_COPY = {
  zh: {
    'sidebar.chooseSession': '选择 DSH 会话',
    'sidebar.noSessions': '没有可选的 DSH 会话。请先创建会话。',
    'sidebar.opening': '正在连接选定的会话…',
    'nativeActivity.title': '原生 ACP 活动流',
    'nativeActivity.readonly': '来自原生 ACP 会话的只读活动',
    'nativeActivity.empty': '本会话暂无原生工具活动',
    'nativeActivity.truncated': '仅保留最近部分活动记录',
    'nativeActivity.localDerivedNote': '更新时间、来源与截断标记由插件本地补充，非底层原始字段。',
  },
  en: {
    'sidebar.chooseSession': 'Select a DSH session',
    'sidebar.noSessions': 'No DSH sessions are available. Create a session first.',
    'sidebar.opening': 'Connecting to the selected session…',
    'nativeActivity.title': 'Native ACP activity',
    'nativeActivity.readonly': 'Read-only activity from native ACP session',
    'nativeActivity.empty': 'No native tool activity in this session',
    'nativeActivity.truncated': 'Showing most recent activity entries',
    'nativeActivity.localDerivedNote': 'Timestamps, sources, and truncation flags are added locally by this plugin rather than reported directly.',
  },
};

const SIDEBAR_STYLES = `
.antigravity-sidebar-page { min-height: 100%; }
.antigravity-sidebar-page__content { display: grid; gap: var(--dsw-alias-spacing-md, 12px); width: min(100%, 920px); margin-inline: auto; }
.antigravity-sidebar-page__title { margin: 0; color: var(--dsw-alias-label-primary); font-size: 1.35rem; line-height: 1.2; }
.antigravity-sidebar-page__session { display: grid; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; }
.antigravity-sidebar-page__session select { width: 100%; height: 32px; min-height: 32px; padding: 4px 10px; }
.antigravity-sidebar-page__empty { margin: 0; padding: 16px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); border: 1px dashed var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-md, 8px); line-height: 1.5; }
.antigravity-sidebar-page__pending { display: grid; gap: 8px; padding: var(--dsw-alias-spacing-lg, 16px); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-md, 8px); }
.antigravity-sidebar-page__pending-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.antigravity-sidebar-page__pending-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.antigravity-sidebar-page__pending-card { display: grid; gap: 6px; padding: 12px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-sm, 6px); }
.antigravity-sidebar-page__pending-meta { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.antigravity-sidebar-page__pending-meta dt { font-weight: 500; }
.antigravity-sidebar-page__pending-meta dd { margin: 0; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.antigravity-sidebar-page__pending-card pre { margin: 0; padding: 6px 8px; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--dsw-alias-bg-layer-1); border-radius: var(--dsw-alias-radius-sm, 6px); }
.antigravity-sidebar-page__pending-card .antigravity-bridge__permission-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.antigravity-sidebar-page__pending-card .antigravity-bridge__permission-actions button { height: 30px; min-height: 30px; padding: 0 10px; font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-sm, 6px); cursor: pointer; }
.antigravity-sidebar-page__pending-card .antigravity-bridge__permission-actions button:disabled { opacity: .6; cursor: default; }
.antigravity-sidebar-page__pending-card .antigravity-bridge__permission-reject { color: var(--dsw-alias-state-error-primary, #b42318); border-color: var(--dsw-alias-state-error-primary, #b42318); }
.antigravity-cli-status { display: grid; gap: var(--dsw-alias-spacing-md, 12px); padding: var(--dsw-alias-spacing-lg, 16px); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-md, 8px); font-size: .84rem; }
.antigravity-cli-status__title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.antigravity-cli-status__row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; color: var(--dsw-alias-label-secondary); }
.antigravity-cli-status__label { font-size: 12px; color: var(--dsw-alias-label-secondary); font-weight: 500; }
.antigravity-cli-status__badge { padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12px; }
.antigravity-status-pill { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 1.4; }
.antigravity-status-pill--success { color: var(--dsw-alias-state-success-primary, #15803d); }
.antigravity-status-pill--error { color: var(--dsw-alias-state-error-primary, #b42318); }
.antigravity-status-pill--warn { color: var(--dsw-alias-state-warn-primary, #b45309); }
.antigravity-status-dot { display: inline-block; width: 8px; height: 8px; border-radius: 999px; background: currentColor; flex: 0 0 auto; }
.antigravity-status-word { font-weight: 700; }
.antigravity-cli-status__details { margin: 0; padding: 6px 10px; background: var(--dsw-alias-bg-layer-2); border-radius: var(--dsw-alias-radius-sm, 6px); }
.antigravity-cli-status__summary { cursor: pointer; font-size: 12px; line-height: 1.4; color: var(--dsw-alias-label-secondary); font-weight: 500; list-style-position: inside; }
.antigravity-cli-status__reason { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.45; }
.antigravity-cli-status__actions { display: flex; flex-wrap: wrap; gap: 8px; }
.antigravity-cli-status__actions button { height: 32px; min-height: 32px; padding: 0 12px; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28)); border-radius: var(--dsw-alias-radius-sm, 6px); cursor: pointer; font: inherit; font-size: 13px; font-weight: 500; }
.antigravity-cli-status__error { margin: 0; padding: 8px 10px; color: var(--dsw-alias-state-error-primary, #b42318); background: var(--dsw-alias-bg-layer-2); border-left: 3px solid var(--dsw-alias-state-error-primary, #b42318); border-radius: var(--dsw-alias-radius-sm, 6px); font-size: .8rem; }
.antigravity-cli-status__notice { margin: 0; color: var(--dsw-alias-label-secondary); font-size: .8rem; }
`;

export function createCliStatusController({ bridge } = {}) {
  const activeBridge = bridge || createUnavailableBridge();
  const listeners = new Set();
  let disposed = false;
  let state = {
    bridgeAvailable: null,
    phase: 'idle',
    installation: null,
    executable: null,
    version: null,
    status: 'unknown',
    reasonCode: null,
    probe: { authMethodCount: 0, sessionProbe: 'skipped', verifiedStatus: null },
    dataDir: null,
    dataDirWritable: null,
    dataDirError: null,
    flow: null,
    message: null,
    error: null,
  };

  function emit() {
    for (const fn of [...listeners]) {
      try {
        fn(state);
      } catch {
        // Ignore listener errors.
      }
    }
  }

  function patch(next) {
    state = { ...state, ...next };
    emit();
  }

  function getState() {
    return state;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  async function refresh() {
    if (disposed) return { ok: false, code: 'disposed' };
    const available = Boolean(activeBridge && activeBridge.available !== false && typeof activeBridge.authStatus === 'function');
    if (!available) {
      patch({ bridgeAvailable: false, phase: 'error', status: 'unknown', error: 'remote_unavailable' });
      return { ok: false, code: 'remote_unavailable' };
    }
    patch({ bridgeAvailable: true, phase: 'checking', error: null });
    try {
      const result = await activeBridge.authStatus({});
      if (disposed) return { ok: false, code: 'disposed' };
      const verified = result && result.probe ? result.probe.verifiedStatus : null;
      const status = verified === 'loggedin' || verified === 'unauthenticated' ? verified : 'unknown';
      patch({
        bridgeAvailable: true,
        phase: 'ready',
        installation: result?.installation ?? null,
        executable: result?.executable ?? null,
        version: result?.version ?? null,
        status,
        reasonCode: result?.reasonCode ?? null,
        probe: result?.probe ?? { authMethodCount: 0, sessionProbe: 'skipped', verifiedStatus: null },
        dataDir: result?.dataDir ?? null,
        dataDirWritable: typeof result?.dataDirWritable === 'boolean' ? result.dataDirWritable : null,
        dataDirError: result?.dataDirError ?? null,
        message: result?.message ?? null,
        error: null,
      });
      return result;
    } catch (err) {
      if (disposed) return { ok: false, code: 'disposed' };
      const code = readErrorCode(err);
      patch({ bridgeAvailable: code === 'remote_unavailable' ? false : available, phase: 'error', status: 'unknown', error: code });
      return { ok: false, code };
    }
  }

  async function login() {
    if (disposed) return { ok: false, code: 'disposed' };
    const available = Boolean(activeBridge && activeBridge.available !== false && typeof activeBridge.login === 'function');
    if (!available) {
      patch({ bridgeAvailable: false, phase: 'error', error: 'remote_unavailable' });
      return { ok: false, code: 'remote_unavailable' };
    }
    patch({ bridgeAvailable: true });
    try {
      const result = await activeBridge.login({});
      if (disposed) return { ok: false, code: 'disposed' };
      patch({
        bridgeAvailable: true,
        flow: result?.flow ?? null,
        message: result?.message ?? null,
        error: result && result.ok === false ? (result.code || 'login_failed') : null,
      });
      return result;
    } catch (err) {
      if (disposed) return { ok: false, code: 'disposed' };
      const code = readErrorCode(err);
      patch({ bridgeAvailable: code === 'remote_unavailable' ? false : available, error: code });
      return { ok: false, code };
    }
  }

  function dispose() {
    disposed = true;
    listeners.clear();
  }

  return { getState, subscribe, refresh, login, dispose };
}

export function cliReasonTextKey(reasonCode) {
  switch (reasonCode) {
    case 'cli_missing':
    case 'cli_unavailable':
      return 'cli.reasonMissing';
    case 'cli_data_directory_required':
    case 'cli_data_unavailable':
      return 'cli.reasonDataDir';
    case 'auth_probe_failed':
      return 'cli.reasonProbeFailed';
    case 'bridge_closed':
      return 'cli.reasonBridgeClosed';
    default:
      return 'cli.unknownReasonCode';
  }
}

export function createCliSectionComponent({ React, translate: t = createTranslator(), controller }) {
  const h = React.createElement;
  const { useEffect, useState } = React;
  return function AntigravityCliSection(props) {
    const [state, setState] = useState(() => controller.getState());
    useEffect(() => {
      const unsub = controller.subscribe(setState);
      void controller.refresh();
      return unsub;
    }, [controller]);

    const bridgeAvailable = typeof state.bridgeAvailable === 'boolean'
      ? state.bridgeAvailable
      : (props && typeof props.bridgeAvailable === 'boolean' ? props.bridgeAvailable : true);

    const installText = state.installation === 'available'
      ? t('cli.available')
      : state.installation === 'missing'
        ? t('cli.missing')
        : state.installation === 'unusable'
          ? t('cli.unusable')
          : t('cli.notProbed');
    const writableText = state.dataDirWritable === true
      ? t('cli.writable')
      : state.dataDirWritable === false
        ? t('cli.notWritable')
        : t('cli.notProbed');
    const loginText = state.status === 'loggedin'
      ? t('cli.statusLoggedin')
      : state.status === 'unauthenticated'
        ? t('cli.statusUnauthenticated')
        : t('cli.statusUnknown');
    const probe = state.probe || { authMethodCount: 0, sessionProbe: 'skipped' };
    const isProtocolAmbiguous = state.status === 'unknown' && state.reasonCode === 'protocol_ambiguous' && probe.sessionProbe === 'ok';
    const flowHint = state.flow === 'terminal'
      ? h('p', { className: 'antigravity-cli-status__notice', 'data-cli-hint': 'terminal' }, t('cli.flowTerminal'))
      : state.flow === 'already_logged_in'
        ? h('p', { className: 'antigravity-cli-status__notice', 'data-cli-hint': 'already_logged_in' }, t('cli.flowAlreadyLoggedIn'))
        : state.flow === 'none'
          ? h('p', { className: 'antigravity-cli-status__notice', 'data-cli-hint': 'none' }, t('cli.flowNone'))
          : null;

    return h(
      'section',
      { className: 'antigravity-cli-status', 'data-cli-section': '' },
      h('h2', { className: 'antigravity-cli-status__title' }, t('cli.title')),
      !bridgeAvailable ? h('p', { className: 'antigravity-cli-status__notice', role: 'status' }, t('cli.remoteUnavailable')) : null,
      h(
        'div',
        { className: 'antigravity-cli-status__row', 'data-cli-field': 'installation' },
        h('span', { className: 'antigravity-cli-status__label' }, `${t('cli.availability')}:`),
        renderStatusPill(h, statusToneFromInstall(state.installation), installText),
        h('span', { className: 'antigravity-cli-status__badge', 'data-cli-field': 'version' }, state.version || t('cli.unknownValue')),
        state.executable ? h('code', { 'data-cli-field': 'executable' }, state.executable) : null,
      ),
      h(
        'div',
        { className: 'antigravity-cli-status__row', 'data-cli-field': 'data-dir' },
        h('span', { className: 'antigravity-cli-status__label' }, `${t('cli.dataDir')}:`),
        h('code', null, state.dataDir || t('cli.dataDirMissing')),
        renderStatusPill(h, statusToneFromWritable(state.dataDirWritable), writableText),
      ),
      state.dataDirError
        ? h('p', { className: 'antigravity-cli-status__error', role: 'alert', 'data-cli-error': '' }, t('cli.dataDirError', { detail: state.dataDirError }))
        : null,
      h(
        'div',
        { className: 'antigravity-cli-status__row', 'data-cli-field': 'login-state' },
        h('span', { className: 'antigravity-cli-status__label' }, `${t('cli.loginState')}:`),
        renderStatusPill(h, statusToneFromLogin(state.status), loginText),
      ),
      
      isProtocolAmbiguous
        ? h(
            'details',
            { className: 'antigravity-cli-status__details' },
            h('summary', { className: 'antigravity-cli-status__summary' }, t('cli.detailsSummary')),
            h('p', { className: 'antigravity-cli-status__reason', 'data-cli-reason': 'protocol_ambiguous' }, t('cli.unknownReasonProtocol')),
          )
        : null,
      state.status === 'unknown' && state.reasonCode && !isProtocolAmbiguous
        ? h(
            'p',
            { className: 'antigravity-cli-status__reason', 'data-cli-reason': state.reasonCode },
            t(cliReasonTextKey(state.reasonCode), { code: state.reasonCode }),
          )
        : null,
      h(
        'div',
        { className: 'antigravity-cli-status__actions' },
        h('button', { type: 'button', 'data-action': 'cli-status-refresh', onClick: () => void controller.refresh() }, t('cli.refresh')),
        h('button', { type: 'button', 'data-action': 'cli-login-terminal', disabled: state.installation === 'missing', onClick: () => void controller.login() }, t('cli.openLogin')),
        props && typeof props.onRefreshModels === 'function'
          ? h(
              'button',
              {
                type: 'button',
                'data-action': 'refresh-models',
                disabled: Boolean(props.refreshingModels) || !bridgeAvailable || props.canRefreshModels === false,
                onClick: () => void props.onRefreshModels(),
              },
              props.refreshingModels ? t('models.refreshing') : t('models.refresh'),
            )
          : null,
        props && typeof props.onPinDesktop === 'function'
          ? h(
              'button',
              {
                type: 'button',
                'data-action': 'pin-desktop',
                disabled: Boolean(props.pinningDesktop) || !bridgeAvailable || props.canPinDesktop === false,
                onClick: () => void props.onPinDesktop(),
              },
              props.pinningDesktop
                ? t('desktop.pinning')
                : props.desktopNeedsRepin
                  ? t('desktop.repinWindow')
                  : t('desktop.pinWindow'),
            )
          : null,
        props && typeof props.onDetectDesktop === 'function'
          ? h(
              'button',
              {
                type: 'button',
                'data-action': 'detect-desktop',
                disabled: Boolean(props.detectingDesktop) || !bridgeAvailable || props.canDetectDesktop === false,
                onClick: () => void props.onDetectDesktop(),
              },
              props.detectingDesktop ? t('desktop.detecting') : t('desktop.detect'),
            )
          : null,
      ),
      props && props.desktopDetectResult
        ? props.desktopDetectResult.enabled === false
          ? h('p', { className: 'antigravity-cli-status__notice', 'data-desktop-detect-result': 'disabled' }, t('desktop.detectDisabled'))
          : props.desktopDetectResult.candidates.length === 0
            ? h('p', { className: 'antigravity-cli-status__notice', 'data-desktop-detect-result': 'empty' }, t('desktop.detectNone', { reason: props.desktopDetectResult.reason || 'none' }))
            : h(
                'p',
                { className: 'antigravity-cli-status__notice', 'data-desktop-detect-result': 'found' },
                t('desktop.detectFound', {
                  count: props.desktopDetectResult.candidates.length,
                  summary: props.desktopDetectResult.candidates
                    .map((c) => `${c.title || '(untitled)'} (pid=${c.pid}, hwnd=${c.hwnd})`)
                    .join('; '),
                }),
              )
        : null,
      props && props.desktopDetectError
        ? h('p', { className: 'antigravity-cli-status__error', role: 'alert', 'data-desktop-detect-error': props.desktopDetectError.code }, t('desktop.detectFailed', { code: props.desktopDetectError.code }))
        : null,
      flowHint,
      state.message
        ? h('p', { className: 'antigravity-cli-status__notice', 'data-cli-message': '' }, t('cli.bridgeMessage', { detail: state.message }))
        : null,
      state.error
        ? h('p', { className: 'antigravity-cli-status__error', role: 'alert', 'data-cli-error': '' }, t('cli.probeFailed', { detail: state.error }))
        : null,
    );
  };
}

/** The native sidebar supplies the button and selects the paired main entry. */
export function createSidebarIcon(React) {
  const h = React.createElement;
  return function AntigravitySidebarIcon({ size = 20 }) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'M12 2.75 14.4 9.6 21.25 12 14.4 14.4 12 21.25 9.6 14.4 2.75 12 9.6 9.6Z', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round' }),
    );
  };
}

export function createSidebarPage({ React, translate: t, Panel, retainSession, bridge, cliController }) {
  const h = React.createElement;
  const { useEffect, useRef, useState } = React;
  // The factory lives for this Client plugin, not the time the sidebar page is open.
  let lastSelected = '';
  const pageStyle = {
    boxSizing: 'border-box', height: '100%', overflow: 'auto',
    background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
    paddingBlock: 'calc(24px + var(--dsh-frame-top-clearance, 0px)) 24px',
    paddingInline: 'clamp(16px, 4vw, 40px)',
  };
  const contentStyle = { width: '100%', maxWidth: '920px', marginInline: 'auto', display: 'grid', gap: 'var(--dsw-alias-spacing-md, 12px)' };
  const selectStyle = {
    maxWidth: '100%', minWidth: 0, padding: '6px 10px', font: 'inherit', color: 'inherit',
    background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.28))',
    borderRadius: 'var(--dsw-radius-sm)',
  };
  const safeBridge = bridge || createUnavailableBridge();
  return function AntigravitySidebarPage({ useSessions }) {
    const hasSessions = typeof useSessions === 'function';
    return h('div', { className: 'antigravity-sidebar-page', style: pageStyle, 'data-antigravity-sidebar-page': '' },
      h('style', { 'data-antigravity-sidebar-style': 'true' }, SIDEBAR_STYLES),
      h('div', { className: 'antigravity-sidebar-page__content', style: contentStyle },
        h(GlobalPendingSection, null),
        hasSessions
          ? h(SessionParts, { useSessions })
          : h('p', { className: 'antigravity-sidebar-page__empty', role: 'status' }, t('sidebar.noSessionsHint')),
      ),
    );
  };

  /**
   * 0.6.3: the pending list is global. It never waits for `useSessions` (the
   * host may return an empty list, or none at all), and every card names both
   * the owning DSH session (ownerAgentId) and the ACP conversationId.
   */
  function GlobalPendingSection() {
    const [pending, setPending] = useState([]);
    const [pendingCount, setPendingCount] = useState(0);
    const [loaded, setLoaded] = useState(false);
    const [busyId, setBusyId] = useState('');
    const [error, setError] = useState(null);
    useEffect(() => {
      let cancelled = false;
      const load = async () => {
        if (typeof safeBridge.permissionList !== 'function') return;
        try {
          const result = await safeBridge.permissionList({});
          if (cancelled) return;
          const items = result && Array.isArray(result.pending) ? result.pending : [];
          setPending(items);
          setPendingCount(Number.isFinite(result && result.pendingCount) ? result.pendingCount : items.length);
          setLoaded(true);
        } catch (err) {
          if (cancelled) return;
          setError(readErrorCode(err) || 'permission_list_failed');
          setLoaded(true);
        }
      };
      void load();
      const timer = setInterval(() => void load(), 2000);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }, []);
    const decide = async (permissionId, decision, scope) => {
      if (busyId || typeof safeBridge.permissionRespond !== 'function') return;
      setBusyId(permissionId);
      setError(null);
      try {
        const result = await safeBridge.permissionRespond({ permissionId, decision, scope });
        if (result && result.ok === false) {
          setError(result.code || 'permission_failed');
        } else if (result && Array.isArray(result.pendingPermissions)) {
          setPending(result.pendingPermissions);
          setPendingCount(Number.isFinite(result.pendingCount) ? result.pendingCount : result.pendingPermissions.length);
        }
      } catch (err) {
        setError(readErrorCode(err) || 'permission_failed');
      } finally {
        setBusyId('');
      }
    };
    const stamp = (value) => {
      const ms = Number(value);
      if (!Number.isFinite(ms) || ms <= 0) return '\u2014';
      try {
        return `${new Date(ms).toISOString().replace('T', ' ').slice(0, 19)}Z`;
      } catch {
        return '\u2014';
      }
    };
    const button = (label, permissionId, decision, scope, testId) =>
      h('button', {
        type: 'button',
        className: decision === 'rejected' ? 'antigravity-bridge__permission-reject' : 'antigravity-bridge__permission-approve',
        'data-testid': testId,
        'data-permission-id': permissionId,
        disabled: busyId !== '' && busyId === permissionId,
        onClick: () => void decide(permissionId, decision, scope),
      }, label);
    const cards = pending.map((item, idx) => {
      const permissionId = String(item && item.permissionId ? item.permissionId : '');
      const detail = item && item.detail && typeof item.detail === 'object' ? item.detail : null;
      const command = detail && typeof detail.command === 'string' ? detail.command.slice(0, 300) : '';
      const dshSession = String(item && item.ownerAgentId ? item.ownerAgentId : '');
      const acpConversation = String(item && (item.conversationId || item.sessionId) ? item.conversationId || item.sessionId : '');
      return h('div', {
        key: permissionId || String(idx),
        className: 'antigravity-sidebar-page__pending-card',
        'data-testid': 'global-pending-card',
        'data-permission-id': permissionId,
      },
        h('p', { className: 'antigravity-bridge__permission-title' }, `${t('permission.title')} · ${permissionId || '\u2014'}`),
        item && item.title ? h('p', { className: 'antigravity-bridge__permission-name' }, String(item.title)) : null,
        command ? h('pre', { className: 'antigravity-bridge__permission-command' }, command) : null,
        h('dl', { className: 'antigravity-sidebar-page__pending-meta' },
          h('dt', null, t('permission.dshSession')),
          h('dd', null, dshSession ? h('code', null, dshSession) : '\u2014'),
          h('dt', null, t('permission.acpConversation')),
          h('dd', null, acpConversation ? h('code', null, acpConversation) : '\u2014'),
          h('dt', null, t('permission.createdAt')),
          h('dd', null, stamp(item && (item.createdAt ?? item.requestedAt))),
          h('dt', null, t('permission.expiresAt')),
          h('dd', null, item && item.expiresAt ? stamp(item.expiresAt) : '\u2014'),
        ),
        h('p', { className: 'antigravity-bridge__permission-hint' }, t('permission.userOnly')),
        h('div', { className: 'antigravity-bridge__permission-actions' },
          button(t('permission.approveOnce'), permissionId, 'approved', 'once', 'global-approve-once'),
          button(t('permission.approveKind'), permissionId, 'approved', 'kind', 'global-approve-kind'),
          button(t('permission.approveAll'), permissionId, 'approved', 'all', 'global-approve-all'),
          button(t('permission.reject'), permissionId, 'rejected', 'once', 'global-reject'),
        ),
      );
    });
    return h('section', { className: 'antigravity-sidebar-page__pending', 'data-testid': 'global-pending-section' },
      h('div', { className: 'antigravity-sidebar-page__pending-head' },
        h('h2', { className: 'antigravity-sidebar-page__pending-title' }, t('permission.globalTitle')),
        h('span', { className: 'antigravity-bridge__permission-count', 'data-testid': 'global-pending-count' }, t('permission.pendingCount', { count: pendingCount })),
      ),
      pendingCount === 0
        ? h('p', { className: 'antigravity-sidebar-page__empty', role: 'status' }, t(loaded ? 'permission.globalEmpty' : 'permission.globalLoading'))
        : null,
      error ? h('p', { className: 'antigravity-bridge__permission-error' }, `${t('permission.failed')} ${error}`) : null,
      cards,
    );
  }

  function SessionParts({ useSessions }) {
    const ids = useSessions((state) => state.ids);
    const byId = useSessions((state) => state.byId);
    const phase = useSessions((state) => state.phase);
    const [choice, setChoice] = useState(() => lastSelected);
    const sessionId = ids.includes(choice) ? choice : '';
    const [scope, setScope] = useState(null);
    const cliControllerRef = useRef(cliController || null);
    if (cliControllerRef.current === null) {
      cliControllerRef.current = createCliStatusController({ bridge: bridge || createUnavailableBridge() });
    }
    const cliSectionRef = useRef(null);
    if (cliSectionRef.current === null) {
      cliSectionRef.current = createCliSectionComponent({
        React,
        translate: t,
        controller: cliControllerRef.current,
      });
    }
    const panelControllerRef = useRef(null);
    if (panelControllerRef.current === null) {
      panelControllerRef.current = createPanelController({
        bridge: bridge || createUnavailableBridge(),
        sessionId: sessionId || null,
      });
    }
    const panelController = panelControllerRef.current;
    const [panelState, setPanelState] = useState(() => panelController.getState());
    useEffect(() => {
      const unsubPanel = panelController.subscribe(setPanelState);
      return () => {
        unsubPanel();
        panelController.dispose();
        if (!cliController && cliControllerRef.current) cliControllerRef.current.dispose();
      };
    }, [panelController]);

    useEffect(() => {
      if (!sessionId) return undefined;
      let reference;
      try {
        reference = retainSession(sessionId);
      } catch {
        setScope({ sessionId, failed: true });
        return undefined;
      }
      let current = true;
      void reference.ready.then(
        () => { if (current) setScope({ sessionId, failed: false }); },
        () => { if (current) setScope({ sessionId, failed: true }); },
      );
      return () => {
        current = false;
        reference.release();
      };
    }, [sessionId]);

    const changeSession = (event) => {
      const next = event.target.value;
      if (next !== '' && !ids.includes(next)) return;
      lastSelected = next;
      setScope(null);
      setChoice(next);
    };
    const selectedScope = sessionId && scope?.sessionId === sessionId ? scope : null;
    const waiting = (!ids.length && phase !== 'ready') || (sessionId && !selectedScope);
    const bridgeUp = Boolean(cliController || (bridge && bridge.available !== false));
    return [
      h(cliSectionRef.current, {
        key: 'cli',
        bridgeAvailable: bridgeUp,
        onRefreshModels: () => panelController.refreshModels(),
        refreshingModels: panelState.refreshingModels,
        canRefreshModels: Boolean(selectedScope && !selectedScope.failed && panelState.bridgeAvailable),
        onPinDesktop: () => panelController.pinDesktopWindow(),
        pinningDesktop: panelState.pinningDesktop,
        canPinDesktop: Boolean(selectedScope && !selectedScope.failed && panelState.bridgeAvailable),
        onDetectDesktop: () => panelController.detectDesktopWindows(),
        detectingDesktop: panelState.detectingDesktop,
        canDetectDesktop: Boolean(selectedScope && !selectedScope.failed && panelState.bridgeAvailable),
        desktopDetectResult: panelState.desktopDetectResult,
        desktopDetectError: panelState.desktopDetectError,
        desktopNeedsRepin: Boolean(
          panelState.desktopError &&
            (panelState.desktopError.code === 'desktop_target_changed' ||
              panelState.desktopError.code === 'desktop_target_unverified'),
        ),
      }),
      h('h1', { key: 'title', className: 'antigravity-sidebar-page__title' }, t('title')),
      h('label', { key: 'session', className: 'antigravity-sidebar-page__session' }, t('sidebar.chooseSession'),
        h('select', { value: sessionId, onChange: changeSession, disabled: ids.length === 0, style: selectStyle },
          h('option', { value: '' }, '—'),
          ids.map((id) => h('option', { key: id, value: id }, `${byId[id]?.displayTitle || id} · ${id.slice(0, 8)}`)),
        ),
      ),
      selectedScope && !selectedScope.failed
        ? h(Panel, { key: `panel-${sessionId}`, sessionId, embedded: true, controller: panelController })
        : h('p', { key: 'hint', className: 'antigravity-sidebar-page__empty', role: 'status' },
          t(waiting ? 'sidebar.opening' : !ids.length ? 'sidebar.noSessionsHint' : selectedScope?.failed ? 'banner.noSession' : 'sidebar.chooseSession'),
        ),
    ];
  }
}

export const PANEL_REGISTRATION = Object.freeze({ name: PANEL_SLOT, id: PANEL_ID, order: PANEL_ORDER });