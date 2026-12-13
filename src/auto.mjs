// Route one request between the two pools. The official vibe-acp child spends
// the Monthly Vibe allowance; plain OpenAI Chat Completions on api.mistral.ai
// spends the Platform API credits. Both engines arrive as callbacks, so nothing
// here reaches into the bridge pool or the entry point.

// How long a 402 keeps us off vibe-acp before retrying it, how long a single
// 402 may pin us there at most, and how fresh a billing snapshot has
// to be before it is allowed to route a request on its own.
export const ACP_FALLBACK_COOLDOWN_MS = 5 * 60 * 1_000
export const ACP_MAX_COOLDOWN_MS = 6 * 60 * 60 * 1_000
export const ACP_POOL_STATE_TTL_MS = 5 * 60 * 1_000
export const ACP_PROBE_TTL_MS = 60 * 1_000
export const ACP_QUOTA_PROBE_GAP_MS = 60 * 1_000
// A chat body above this size is handed to the engine as-is: buffering it would
// cost more memory than the routing decision is worth, and a one-shot stream
// that big cannot be replayed on the other engine anyway.
export const MAX_MATERIALIZE_BYTES = 32 * 1024 * 1024

export const CHAT_PATH = /\/chat\/completions(?:\?|$)/i

export function resolveEngine(value) {
  const normalized = String(value ?? '').trim().toLowerCase()
  if (normalized === 'acp') return 'acp'
  if (normalized === 'direct') return 'direct'
  return 'auto'
}

/** The `model` field of a chat body, or '' when the body is not JSON. */
export function modelFromBody(body) {
  let text = ''
  if (typeof body === 'string') {
    text = body
  } else if (body instanceof Uint8Array) {
    try {
      text = new TextDecoder().decode(body)
    } catch {
      return ''
    }
  } else if (body instanceof ArrayBuffer) {
    try {
      text = new TextDecoder().decode(new Uint8Array(body))
    } catch {
      return ''
    }
  }
  if (!text) return ''
  try {
    const parsed = JSON.parse(text)
    return typeof parsed?.model === 'string' ? parsed.model : ''
  } catch {
    return ''
  }
}

// HTTP only registers 100-599, and 499 (nginx's "client closed request") is
// unregistered. An abort has no standard status: 408 would falsely read as a
// server timeout (nudging the user to tune timeouts and retry, which cannot
// help), so surface a generic 500 and keep the real reason in the JSON `code`.
// Any non-error status (1xx-3xx) is clamped into 4xx/5xx too: an "error
// response" must never carry a success/redirect status.
function normalizeErrorStatus(value) {
  const status = Number(value)
  if (!Number.isFinite(status) || status < 400 || status > 599 || status === 499) return 500
  return status
}

export function jsonErrorResponse(error, overrideStatus) {
  const raw = overrideStatus ?? (Number(error?.status) >= 400 ? Number(error.status) : 500)
  const status = normalizeErrorStatus(raw)
  return new Response(JSON.stringify({
    error: {
      message: error?.message ?? String(error),
      type: error?.code ?? 'provider_error',
      code: error?.code ?? 'provider_error',
    },
  }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

/** Copy a response, adding which engine actually served it. */
export function tagEngine(response, engine) {
  try {
    if (!response || NULL_BODY_STATUS.has(response.status)) return response
    const headers = new Headers(response.headers)
    headers.set('x-magpie-engine', engine)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  } catch {
    return response
  }
}

// A streaming ACP turn keeps flowing after the headers go out, so its success
// must be reported once the stream closes cleanly, not at header time — a
// mid-stream disconnect must never read as "served". Non-SSE bodies are already
// complete when handed back, so they keep the eager path.
function instrumentAcpStreaming(response, { onServed, onStreamError }) {
  const body = response?.body
  const contentType = response?.headers?.get?.('content-type') || ''
  if (!body || !/text\/event-stream/i.test(contentType)) {
    onServed()
    return response
  }
  const reader = body.getReader()
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read()
        if (done) {
          controller.close()
          onServed()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        onStreamError?.(error)
        controller.error(error)
      }
    },
    cancel(reason) {
      Promise.resolve(reader.cancel(reason)).catch(() => {})
    },
  })
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

export const ACP_UNAVAILABLE_CODES = new Set(['ACP_UNAVAILABLE', 'CLI_NOT_FOUND', 'ENOENT', 'EACCES'])
// Codes whose HTTP status already says what happened. Guessing from their text
// would silence an honest 400/413/429 into a quota answer: a "replay budget"
// overflow must not read as a spent allowance, and a rate limit must never
// spend the other pool.
export const ACP_PASSTHROUGH_CODES = new Set([
  'REPLAY_OVERFLOW',
  'IMAGE_BUDGET_EXCEEDED',
  'CONTEXT_WINDOW',
  'REFUSAL',
  'BAD_REQUEST',
  'RATE_LIMIT',
  'TIMEOUT',
  'EMPTY_RESPONSE',
  'MAX_SESSIONS',
  'ABORTED',
])
export const QUOTA_HINTS = /quota|insufficient|credit|billing|budget|exhaust|payment|402/i
export const AUTH_HINTS = /unauthori[sz]ed|invalid[_ ]?api[_ ]?key|forbidden|401/i

/**
 * Split the ACP layer's `AUTH_OR_QUOTA` into the two things it hides: a dead
 * key (never cooled down, the bridge is dropped instead) and a spent allowance
 * (cool down and let the direct engine take over). Everything the ACP layer has
 * already labelled keeps its own status: only an unlabelled error may be read
 * from its wording.
 */
export function classifyAcpError(error, ctx = {}) {
  const status = Number(error?.status)
  const code = String(error?.code ?? '')
  const message = String(error?.message ?? '')
  // AUTH_OR_QUOTA (JSON-RPC -32000) always carries status 402, so the blanket
  // 402 test below would swallow a dead key and cool ACP down for nothing. Read
  // the message first: 401 / invalid-key wording is an auth failure, not a
  // spent allowance.
  if (code === 'AUTH_OR_QUOTA') {
    if (AUTH_HINTS.test(message) && !QUOTA_HINTS.test(message)) return 'auth'
    return 'quota'
  }
  // A local limit (oversized replay, full context window, refusal, rate limit)
  // belongs to the caller; falling back would spend the other pool on it.
  if (ACP_PASSTHROUGH_CODES.has(code)) return 'other'
  // -31001 with data.reason: a pool spend and a model denial are the same wire
  // shape. Only a billing snapshot that says the Vibe pool is NOT exhausted can
  // promote it to a model denial; anything unknown stays the conservative
  // "pool spent" answer (cool down and fall back).
  if (code === 'USAGE_LIMIT') {
    if (ctx.vibeExhausted === false && error?.data?.model) return 'model_denied'
    return 'quota'
  }
  // -31012 is upstream's own disambiguation of the same family: the pool is
  // fine, this model just is not in the account's plan. No billing snapshot
  // is needed to promote it.
  if (code === 'MODEL_REQUIRES_UPGRADE') return 'model_denied'
  if (status === 402 || code === 'QUOTA') return 'quota'
  if (status === 401 || code === 'AUTH_INVALID' || code === 'AUTH') return 'auth'
  if (ACP_UNAVAILABLE_CODES.has(code)) return 'unavailable'
  // Any other 4xx already means what it says.
  if (status >= 400 && status < 500) return 'other'
  if (QUOTA_HINTS.test(message)) return 'quota'
  if (AUTH_HINTS.test(message)) return 'auth'
  return 'other'
}

// The account is entitled to the plan but this one model is not in it: the
// only fix is switching models or accounts, so the answer must name the model
// and never spend the other pool on a retry that cannot help.
function modelDeniedError(model) {
  return Object.assign(
    new Error(
      `This Mistral account cannot use model ${model || 'unknown'}; switch the model or sign in with an account that includes it`,
    ),
    { code: 'MODEL_DENIED', status: 403 },
  )
}

/**
 * Send one request to the ACP engine.
 *
 * No HTTP wrapping happens here: typed errors stay typed (499 abort, 402 quota,
 * 500 CLI_NOT_FOUND) so the caller can decide whether to fall back. The bridge
 * is resolved per call, never captured, so a bridge recycled by its idle TTL or
 * by an LRU eviction cannot leave a dead `fetch` behind.
 */
export async function sendViaAcp({ input, init = {}, getBridge, onFallback }) {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
  const url = request ? request.url : String(input)
  const method = init.method ?? request?.method ?? 'POST'
  let body = init.body
  if (body === undefined && request && method !== 'GET' && method !== 'HEAD') {
    body = await request.clone().arrayBuffer()
  }
  const sendInit = {
    ...init,
    method,
    body,
    headers: init.headers ?? request?.headers,
    signal: init.signal ?? request?.signal,
  }
  if (!CHAT_PATH.test(url)) return onFallback(url, sendInit)
  const bridge = await getBridge()
  if (!bridge || typeof bridge.fetch !== 'function') {
    const error = new Error('No live ACP bridge is available')
    error.code = 'ACP_UNAVAILABLE'
    throw error
  }
  return await bridge.fetch(url, sendInit)
}

export function createAcpFetch({ bridge, getBridge, fallback }) {
  const resolveBridge = getBridge ?? (typeof bridge === 'function' ? bridge : () => bridge)
  return async function acpFetch(input, init = {}) {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
    // Read the caller's own signal up front: a caller-initiated abort must keep
    // rejecting like the direct engine, never be flattened into a JSON error body
    // (a bare AbortError from an internal controller still becomes a 500 JSON body).
    const activeSignal = init.signal ?? request?.signal
    try {
      return await sendViaAcp({ input, init, getBridge: resolveBridge, onFallback: fallback })
    } catch (error) {
      if (activeSignal?.aborted) throw error
      return jsonErrorResponse(error)
    }
  }
}

/**
 * Route-conclusion logger for `auto`. Deduped per API key, so alternating
 * requests across several provisioned keys do not flap the "serving via …"
 * line on every call; a single key that keeps re-routing still logs each change.
 */
export function createRouteNotifier(log) {
  const lastByKey = new Map()
  let acpUnavailableWarned = false
  return function noteRoute(key, engine, reason = '') {
    if (engine !== 'acp' && engine !== 'direct') return
    const id = String(key ?? '')
    const route = `${engine}:${reason}`
    if (lastByKey.get(id) === route) return
    lastByKey.set(id, route)
    if (engine === 'acp') {
      acpUnavailableWarned = false
      log?.('info', 'engine auto: serving via acp (Monthly Vibe)')
      return
    }
    const suffix = reason ? `; reason=${reason}` : ''
    log?.('info', `engine auto: serving via direct (Platform API credits${suffix})`)
    if (reason === 'acp-unavailable' && !acpUnavailableWarned) {
      acpUnavailableWarned = true
      log?.('warn', 'engine auto: vibe-acp is unavailable; using Platform API credits. Set options.vibeAcpPath if the binary is not on the host PATH.')
    }
  }
}

/**
 * `engine: "auto"`: try the official vibe-acp child ($300 Monthly Vibe), and
 * fall back to the direct Platform API path ($30 credits) whenever ACP cannot
 * take the request. The same buffered body is reused, so a fallback never
 * replays a consumed stream.
 *
 * `canFallback: () => false` is the escape hatch: a chat request then runs on
 * vibe-acp or fails, and never reaches the $30 pool.
 */
export function createAutoFetch({
  getBridge,
  directFetch,
  shouldUseDirect,
  canFallback,
  deniedFor,
  vibeExhaustedOf,
  onQuotaExhausted,
  onUnavailable,
  onAuthInvalid,
  onModelDenied,
  onSuccess,
  onRoute,
  isDebug,
  log,
}) {
  // The ACP success path is the quiet one, so it only speaks up when the
  // acp_debug toggle is on: logs stay readable for everyone else. Default to
  // quiet so a caller that forgets to pass `isDebug` never leaks debug lines;
  // accept both the boolean and the function form, matching AcpBridge.
  const logDebug = (message) => {
    let enabled = false
    if (typeof isDebug === 'function') {
      try {
        enabled = isDebug() === true
      } catch {
        enabled = false
      }
    } else {
      enabled = isDebug === true
    }
    if (enabled) log?.('debug', message)
  }
  // The route callback is deliberately isolated: a logging hook must never be
  // able to turn a working request into a failed one.
  const reportRoute = (engine, reason = '') => {
    try {
      onRoute?.(engine, reason)
    } catch {}
  }
  return async function autoFetch(input, init = {}) {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
    const url = request ? request.url : String(input)
    const method = init.method ?? request?.method ?? 'POST'
    const headers = init.headers ?? request?.headers
    const activeSignal = init.signal ?? request?.signal
    // `reason` is only ever a log string: the request always leaves with the
    // buffered `sendInit`, never with the reason itself.
    const tagDirect = async (reason, code = reason) => {
      if (reason) log?.('debug', `engine auto: ${reason}; using Platform API credits`)
      const response = await directFetch(url, sendInit)
      const status = Number(response?.status)
      if (response && status >= 200 && status < 400) {
        reportRoute('direct', code || 'direct')
      } else {
        // A 4xx/5xx is not "serving": keep the last successful route intact.
        logDebug(`engine auto: direct failed (${Number.isFinite(status) ? status : 'no response'})`)
      }
      return tagEngine(response, 'direct')
    }
    // A caller that switched the fallback off never lets a chat request reach
    // the Platform API, not even for a body too large to buffer or a 402.
    const fallbackBlocked = () => canFallback?.() === false

    let body = init.body
    let replayable = true
    if (body === undefined && request && method !== 'GET' && method !== 'HEAD') {
      const declared = Number(request.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > MAX_MATERIALIZE_BYTES) {
        replayable = false
        body = request.body ?? undefined
      } else {
        body = await request.clone().arrayBuffer()
        if (body.byteLength > MAX_MATERIALIZE_BYTES) {
          replayable = false
          body = request.body ?? undefined
        }
      }
    } else if (body && typeof body === 'object' && typeof body.getReader === 'function') {
      // A stream with no trustworthy length: tee it so the branch we do not
      // read stays available for a fallback.
      const [buffered, spare] = body.tee()
      const reader = buffered.getReader()
      const chunks = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_MATERIALIZE_BYTES) break
        chunks.push(value)
      }
      if (total > MAX_MATERIALIZE_BYTES) {
        replayable = false
        await reader.cancel().catch(() => {})
        body = spare
      } else {
        const merged = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          merged.set(chunk, offset)
          offset += chunk.byteLength
        }
        body = merged
        Promise.resolve(spare.cancel?.()).catch(() => {})
      }
    }

    const sendInit = { ...init, method, headers, signal: activeSignal, body }
    if (
      body &&
      typeof body === 'object' &&
      typeof body.getReader === 'function' &&
      sendInit.duplex === undefined
    ) {
      sendInit.duplex = 'half'
    }

    // Anything that is not a chat completion (model lists, probes) belongs to
    // the direct engine: it still leaves with the buffered body above.
    if (!CHAT_PATH.test(url)) {
      return Promise.resolve(directFetch(url, sendInit)).then((response) => tagEngine(response, 'direct'))
    }

    if (!replayable) {
      // Too big to buffer: only the direct engine can stream it through, and it
      // must not be re-sent anywhere else afterwards. With the fallback switched
      // off the stream still belongs to ACP, which reads it once itself.
      if (!fallbackBlocked()) return tagDirect('request body above the buffering limit', 'too-large')
    }

    const model = modelFromBody(body)
    // A model this account was already denied for answers from the cooldown:
    // no child spawn, no Platform API spend, the same typed 403 every time.
    if (deniedFor?.(model)) {
      log?.('warn', `engine auto: model ${model || 'unknown'} was denied by this account; not routing it to either pool`)
      return jsonErrorResponse(modelDeniedError(model))
    }
    const directReason = shouldUseDirect?.({ model }) || ''
    if (directReason) return tagDirect(directReason, directReason)

    const directAfterAcp = (detail) => {
      log?.('warn', `engine auto: vibe-acp cannot serve this request (${detail}); using Platform API credits`)
      return tagDirect(undefined, 'acp-fallback')
    }
    // Fallback switched off: hand the typed ACP error back instead of spending
    // the other pool.
    const afterAcp = (detail) => (fallbackBlocked() ? null : directAfterAcp(detail))

    let response
    try {
      const bridge = await getBridge()
      if (!bridge || typeof bridge.fetch !== 'function') {
        const error = new Error('No live ACP bridge is available')
        error.code = 'ACP_UNAVAILABLE'
        throw error
      }
      response = await bridge.fetch(url, sendInit)
    } catch (error) {
      if (activeSignal?.aborted) throw error
      const kind = classifyAcpError(error, { vibeExhausted: vibeExhaustedOf?.() })
      if (kind === 'model_denied') {
        onModelDenied?.(error)
        const model = error?.data?.model || modelFromBody(body)
        log?.('warn', `engine auto: the account denied model ${model || 'unknown'}; not routing it to either pool`)
        return jsonErrorResponse(modelDeniedError(model))
      }
      if (kind === 'unavailable') {
        onUnavailable?.(error)
        return afterAcp(String(error?.code ?? error?.message ?? error)) ?? jsonErrorResponse(error)
      }
      if (kind === 'quota') {
        onQuotaExhausted?.(error)
        return afterAcp(String(error?.message ?? error)) ?? jsonErrorResponse(error)
      }
      if (kind === 'auth') {
        onAuthInvalid?.(error)
      }
      return jsonErrorResponse(error)
    }

    // Defensive / mocks: a real AcpBridge.fetch throws AcpError instead of
    // returning an error status, so this only trips when a mock (or a future
    // bridge) hands back a 402 Response.
    if (response?.status === 402) {
      await response.body?.cancel?.().catch?.(() => {})
      const quotaError = { status: 402, code: 'QUOTA', message: 'ACP answered 402' }
      onQuotaExhausted?.(quotaError)
      return afterAcp('402 from the Vibe pool') ?? jsonErrorResponse(quotaError)
    }
    // Only a genuine success (2xx/3xx) clears the cooldown and records the
    // "served by vibe-acp" line; a 4xx/5xx Response must not be reported as a win.
    const status = Number(response?.status)
    if (response && status >= 200 && status < 400) {
      // Report success only once the stream closes cleanly (non-SSE bodies are
      // complete already). A mid-stream disconnect is logged by the ACP layer
      // and must not be recorded here as "served".
      response = instrumentAcpStreaming(response, {
        onServed: () => {
          onSuccess?.()
          // Settles the "which pool paid?" question without digging into
          // billing: no fallback warn plus this line both point at ACP.
          logDebug('engine auto: served by vibe-acp')
          reportRoute('acp')
        },
        onStreamError: () => {},
      })
    }
    return tagEngine(response, 'acp')
  }
}
