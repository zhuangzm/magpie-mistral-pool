// Constants, the Vibe-surface model catalog, key-type detection and header
// hygiene.
//
// This is the honest half of the two upstream implementations this package
// borrows from: MistralVibe2API's header allowlist and Vibe catalog, without
// its User-Agent rewrite, and magpie-mistral-code's whoami/usage reads.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PROVIDER = 'mistral-vibe'
export const DEFAULT_BASE = 'https://api.mistral.ai/v1'
export const DEFAULT_CONSOLE_BASE = 'https://console.mistral.ai'
export const DEFAULT_LIMIT = { context: 262_144, output: 32_768 }
export const COMPACTION_HEADROOM_TOKENS = 16_384

export function vibeWindowOf(context) {
  const maxContextLength = Number(context) > 0 ? Number(context) : DEFAULT_LIMIT.context
  const autoCompactThreshold = Math.max(4_000, Math.round(maxContextLength * 0.9))
  // A fixed 16K headroom would swallow a small window entirely (16K -> 1 token).
  // Keep the full 16K only where the context can afford it; small models give
  // up at most a tenth of their window instead.
  const headroom = Math.min(COMPACTION_HEADROOM_TOKENS, Math.round(maxContextLength * 0.1))
  return {
    maxContextLength,
    autoCompactThreshold,
    advertisedContext: Math.max(
      1,
      Math.min(maxContextLength, autoCompactThreshold) - headroom,
    ),
  }
}

const FALLBACK = Symbol.for('magpie.fellBack')

/**
 * Tag a model map as a cache/static fallback so the host can tell the user the
 * list was not fetched live. Non-enumerable so Object.keys / deepEqual /
 * structuredClone stay unchanged.
 */
export function markFallback(models) {
  if (models && (typeof models === 'object' || typeof models === 'function')) {
    Object.defineProperty(models, FALLBACK, { value: true, enumerable: false, configurable: true })
  }
  return models
}

/** Was this list built from the static/cache fallback rather than a live read? */
export function isFallbackModels(models) {
  return Boolean(models && models[FALLBACK])
}

const trimBase = (value, fallback = '') => {
  const out = String(value ?? fallback).trim().replace(/\/+$/, '')
  return out || fallback
}

/**
 * Merge the host's caller signal with an internal timeout so either one can
 * abort an in-flight control-plane request. Falls back to a manual controller
 * when `AbortSignal.any` is unavailable.
 */
export function combineSignal(timeoutMs, callerSignal) {
  const ms = Number(timeoutMs)
  const timeout = Number.isFinite(ms) && ms > 0 ? AbortSignal.timeout(ms) : undefined
  if (!callerSignal) return timeout
  if (!timeout) return callerSignal
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([callerSignal, timeout])
  const controller = new AbortController()
  const abort = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason)
  }
  if (callerSignal.aborted) {
    abort(callerSignal.reason)
    return controller.signal
  }
  callerSignal.addEventListener('abort', () => abort(callerSignal.reason), { once: true })
  const timer = setTimeout(() => abort(new DOMException('Timed out', 'TimeoutError')), ms)
  timer.unref?.()
  return controller.signal
}

/** The Chat Completions base, without a trailing slash. */
export function baseUrlOf(options = {}) {
  return trimBase(options.baseUrl, DEFAULT_BASE)
}

/**
 * An API base without its version segment: `https://api.mistral.ai/v1` and
 * `https://api.mistral.ai/api/v1` both become `https://api.mistral.ai`.
 *
 * Console and API bases are stored in the same option, so every path that
 * is rooted at the origin (whoami, sign-in) goes through this first; that is
 * what keeps `/v1/api/vibe/whoami` from being requested.
 */
export function originOf(base) {
  let out = trimBase(base, '')
  for (;;) {
    const next = out.replace(/\/api\/v1$/i, '').replace(/\/v1$/i, '')
    if (next === out) return out
    out = next
  }
}

/** `https://console.mistral.ai/api`, whether or not the base had `/api`. */
export function consoleApiOf(options = {}) {
  const origin = originOf(options.consoleBase ?? DEFAULT_CONSOLE_BASE).replace(/\/api$/i, '')
  return `${origin}/api`
}

/** `https://console.mistral.ai/api/vibe/whoami`, never `/v1/api/vibe/whoami`. */
export function whoamiUrlOf(options = {}) {
  const origin = originOf(options.consoleBase ?? DEFAULT_CONSOLE_BASE).replace(/\/api$/i, '')
  return `${origin}/api/vibe/whoami`
}

const ALLOWED_CLIENT_HEADERS = new Set([
  'content-type',
  'accept',
  'x-affinity',
  'x-session-id',
  'x-session-affinity',
])

/**
 * Build the headers an upstream request carries.
 *
 * Only the headers that carry protocol meaning or Magpie's session affinity
 * survive. Everything a harness adds to identify itself (user-agent,
 * x-stainless-*, origin, cookie, a client-supplied api key, anthropic-*) is
 * dropped, and the account's key is the only credential sent. A User-Agent is written only
 * when the caller explicitly configured one.
 */
export function sanitizeHeaders(incoming, options = {}) {
  const headers = new Headers()
  if (incoming) {
    const source = incoming instanceof Headers ? incoming : new Headers(incoming)
    for (const [name, value] of source) {
      const lower = name.toLowerCase()
      if (!ALLOWED_CLIENT_HEADERS.has(lower)) continue
      headers.set(lower, value)
    }
  }

  if (options.stream) {
    headers.set('accept', 'text/event-stream')
  } else {
    const accept = headers.get('accept')
    if (!accept || accept.trim() === '*/*') headers.set('accept', 'application/json')
  }
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  if (options.key) headers.set('authorization', `Bearer ${options.key}`)
  if (options.userAgent) headers.set('user-agent', String(options.userAgent))
  if (options.extraHeaders) {
    for (const [name, value] of Object.entries(options.extraHeaders)) {
      if (value !== undefined && value !== null) headers.set(name, String(value))
    }
  }
  return headers
}

/** True when a JSON body asks for a streamed completion. */
export function isStreamBody(body) {
  let text = ''
  if (typeof body === 'string') {
    text = body
  } else if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
    try {
      text = new TextDecoder().decode(body)
    } catch {
      return false
    }
  }
  if (!text || !/"stream"\s*:\s*true/.test(text)) return false
  try {
    return JSON.parse(text)?.stream === true
  } catch {
    return true
  }
}

// USD per 1M tokens, standard tier. Medium 3.5 and the vibe-cli aliases have
// no published API rate, so they carry no cost rather than a made-up zero.
const MODEL_COSTS = {
  'mistral-large-4-0': { input: 0.7, output: 2.1, cache: { read: 0.07, write: 0 } },
  'zai-glm-5-3': { input: 1.4, output: 4.4, cache: { read: 0.14, write: 0 } },
  'zai-glm-5-3-flash': { input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } },
  'zai-glm-5-3-flash-vibe-free': { input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } },
  'deepseek-v4-1-flash-1017': { input: 0.3, output: 1.2, cache: { read: 0.007, write: 0 } },
}

const MODEL_SPECS = [
  {
    id: 'mistral-vibe-cli-latest',
    name: 'Mistral Vibe CLI (Medium 3.5)',
    context: 262_144,
    output: 32_768,
    reasoning: true,
    image: true,
  },
  {
    id: 'mistral-vibe-cli-with-tools',
    name: 'Mistral Vibe CLI with Tools (Medium 3.5)',
    context: 262_144,
    output: 32_768,
    reasoning: true,
  },
  {
    id: 'mistral-vibe-cli-fast',
    name: 'Mistral Vibe CLI Fast',
    context: 262_144,
    output: 32_768,
  },
  {
    id: 'mistral-medium-latest',
    name: 'Mistral Medium 3.5',
    context: 262_144,
    output: 32_768,
    reasoning: true,
    image: true,
  },
  {
    id: 'mistral-large-4-0',
    name: 'Mistral Large 4',
    context: 1_048_576,
    output: 32_768,
    reasoning: true,
    image: true,
  },
  {
    id: 'zai-glm-5-3',
    name: 'GLM 5.3 (Mistral Hosted)',
    context: 1_048_576,
    output: 32_768,
    reasoning: true,
  },
  {
    id: 'zai-glm-5-3-flash',
    name: 'GLM 5.3 Flash (Mistral Hosted)',
    context: 1_048_576,
    output: 32_768,
    reasoning: true,
    image: true,
  },
  {
    id: 'zai-glm-5-3-flash-vibe-free',
    name: 'GLM 5.3 Flash (Vibe Free)',
    context: 262_144,
    output: 32_768,
    reasoning: true,
    image: true,
  },
  {
    id: 'deepseek-v4-1-flash-1017',
    name: 'DeepSeek V4.1 Flash (Mistral Hosted)',
    context: 1_048_576,
    output: 32_768,
    reasoning: true,
    image: true,
  },
]

const modalitiesOf = (image) => ({
  input: image ? ['text', 'image'] : ['text'],
  output: ['text'],
})

const capabilitiesOf = ({ reasoning, toolcall, image }) => ({
  temperature: true,
  reasoning,
  attachment: image,
  toolcall,
  input: { text: true, image, audio: false, video: false, pdf: false },
  output: { text: true, image: false, audio: false, video: false, pdf: false },
  interleaved: false,
})

function staticModelOf(spec) {
  const reasoning = spec.reasoning === true
  const image = spec.image === true
  const model = {
    name: spec.name,
    limit: { context: spec.context ?? DEFAULT_LIMIT.context, output: spec.output ?? DEFAULT_LIMIT.output },
    tool_call: true,
    attachment: image,
    reasoning,
    temperature: true,
    modalities: modalitiesOf(image),
    capabilities: capabilitiesOf({ reasoning, toolcall: true, image }),
  }
  const cost = MODEL_COSTS[spec.id]
  if (cost) model.cost = { ...cost, cache: { ...cost.cache } }
  return model
}

/** The Vibe surface, used until (or instead of) the account's own catalog. */
export const STATIC_VIBE_MODELS = Object.freeze(
  Object.fromEntries(MODEL_SPECS.map((spec) => [spec.id, staticModelOf(spec)])),
)

// Upstream /v1/models exposes several aliases per model. The Vibe catalog uses
// canonical ids, but a /models fallback (or a client configured earlier) can
// still ask for an alias. Resolve those to the same static record so the
// advertised window, the reshaped persisted list and the child's
// max_context_length all agree instead of falling back to 262K.
const MODEL_ALIASES = Object.freeze({
  'mistral-large-4': 'mistral-large-4-0',
  'mistral-large-latest': 'mistral-large-4-0',
  'zai-glm-5': 'zai-glm-5-3',
  'zai-glm-latest': 'zai-glm-5-3',
  'glm-5-latest': 'zai-glm-5-3',
  'glm-5-latest-short': 'zai-glm-5-3',
  'mistral-medium': 'mistral-medium-latest',
  'mistral-medium-3-5': 'mistral-medium-latest',
  'mistral-medium-3.5': 'mistral-medium-latest',
  'mistral-medium-3': 'mistral-medium-latest',
  'mistral-medium-2604': 'mistral-medium-latest',
  'magistral-medium-latest': 'mistral-medium-latest',
  'mistral-small-2603': 'mistral-vibe-cli-fast',
  'mistral-small-latest': 'mistral-vibe-cli-fast',
  'magistral-small-latest': 'mistral-vibe-cli-fast',
})

/** The curated static record for an id or one of its upstream aliases. */
export function resolveStaticModel(id) {
  if (typeof id !== 'string') return undefined
  return STATIC_VIBE_MODELS[id] ?? STATIC_VIBE_MODELS[MODEL_ALIASES[id]]
}

/** The canonical catalog id for an id or alias, else the trimmed id itself. */
export function canonicalModelId(id) {
  const value = String(id ?? '').trim().toLowerCase()
  if (!value) return ''
  if (STATIC_VIBE_MODELS[value]) return value
  const alias = MODEL_ALIASES[value]
  return alias && STATIC_VIBE_MODELS[alias] ? alias : value
}

export function cloneStaticModels({ advertiseContext = true } = {}) {
  return shapeModels(STATIC_VIBE_MODELS, { advertiseContext })
}

// The CLI's own wire names. The Vibe catalog lists the models but not these
// aliases; /v1/models does. They stay selectable, and offered-model narrowing
// decides which survive: `-cli-fast` points at Small and is always kept, while
// `-cli-latest` / `-cli-with-tools` follow Medium and leave when it does.
const VIBE_CLI_ALIASES = [
  'mistral-vibe-cli-latest',
  'mistral-vibe-cli-with-tools',
  'mistral-vibe-cli-fast',
]

function withCliAliases(models, vibeOnly, { advertiseContext = true } = {}) {
  if (!vibeOnly) return models
  for (const id of VIBE_CLI_ALIASES) {
    if (!models[id] && STATIC_VIBE_MODELS[id]) {
      const model = structuredClone(STATIC_VIBE_MODELS[id])
      if (advertiseContext && !isApiSurfaceModel(id)) {
        model.limit.context = vibeWindowOf(model.limit.context).advertisedContext
      }
      models[id] = model
    }
  }
  return models
}

// ---- What the running CLI actually offers ---------------------------------

/** A fingerprint of the list's ids, so two lists from different catalogs differ. */
export function modelCatalogSignature(models) {
  const ids = Object.keys(models ?? {}).sort()
  return createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 32)
}

/**
 * The list a child last reported for one account, or null when there is none.
 * Synchronous like readVibeCatalog: one small file, read once per /models call.
 */
export function readOfferedModels(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    return {
      catalogSig: String(parsed.catalogSig ?? ''),
      collectedAt: String(parsed.collectedAt ?? ''),
      preferred: String(parsed.preferred ?? ''),
      models: parsed.models && typeof parsed.models === 'object' ? parsed.models : {},
    }
  } catch {
    return null
  }
}

/**
 * Drop every model the child did not advertise.
 *
 * A model outside that list fails on the first prompt with `Unknown model`, so
 * listing it is a lie the user pays for with a failed turn. Aliases are matched
 * by their canonical id: the catalog names `mistral-large-4-0`, a client may
 * ask for `mistral-large-latest`.
 *
 * The three CLI aliases are not in the catalog: `-cli-fast` points at Small and
 * is kept unconditionally, `-cli-latest` / `-cli-with-tools` follow Medium, so
 * they leave exactly when Medium does. Symbols (`magpie.fellBack`) are carried
 * over: the host uses that mark to say the list is not live.
 */
export function narrowModelsToOffered(models, offeredModels) {
  const offered = new Set()
  for (const id of Object.keys(offeredModels ?? {})) {
    const canonical = canonicalModelId(id)
    if (canonical) offered.add(canonical)
  }
  if (offered.size === 0) return models
  const keepsMedium = offered.has(canonicalModelId('mistral-medium-latest'))
  const kept = {}
  for (const [id, model] of Object.entries(models ?? {})) {
    const isCliAlias = VIBE_CLI_ALIASES.includes(id)
    const keep = isCliAlias
      ? (id === 'mistral-vibe-cli-fast' || keepsMedium)
      : offered.has(canonicalModelId(id))
    if (keep) kept[id] = model
  }
  return inheritSymbols(models, kept)
}

// codestral / ministral / pixtral are API-surface families. A Vibe key must
// not see them, even if a live list happens to include one.
const API_SURFACE = /^(codestral|ministral|pixtral)(-|$)/i

export function isApiSurfaceModel(id) {
  return typeof id === 'string' && API_SURFACE.test(id)
}

/**
 * Reshape a persisted model map without touching the caller's object. A known
 * model is shaped only when its context still equals the static raw baseline;
 * an already advertised value is left alone, so repeated config() calls and a
 * 0.2.3 -> 0.2.4 upgrade are both idempotent.
 */
function inheritSymbols(from, to) {
  for (const symbol of Object.getOwnPropertySymbols(from)) {
    Object.defineProperty(to, symbol, Object.getOwnPropertyDescriptor(from, symbol))
  }
  return to
}

export function shapeModels(models, { advertiseContext = true } = {}) {
  if (!models || typeof models !== 'object') return models
  if (!advertiseContext) return inheritSymbols(models, structuredClone(models))
  const out = {}
  for (const [id, model] of Object.entries(models)) {
    const copy = structuredClone(model)
    if (copy?.limit && !isApiSurfaceModel(id)) {
      const raw = Number(resolveStaticModel(id)?.limit?.context)
      const current = Number(copy.limit.context)
      if (raw > 0 && current === raw) {
        copy.limit.context = vibeWindowOf(raw).advertisedContext
      }
    }
    out[id] = copy
  }
  // structuredClone drops symbol keys; the host's non-enumerable fallback mark
  // must survive a shape so the UI still says the list is cached/static.
  return inheritSymbols(models, out)
}

/**
 * A catalog or /models entry as the OpenCode 1.x model shape Magpie reads.
 * Known Vibe models keep their curated limits and price; unknown entries
 * take what the catalog states and sensible defaults.
 */
export function toOpenCodeModel(id, entry = {}, known = resolveStaticModel(id), { advertiseContext = true } = {}) {
  const base = known ?? {}
  const raw = Number(entry.max_context_length) > 0
    ? Number(entry.max_context_length)
    : base.limit?.context ?? DEFAULT_LIMIT.context
  // Cap what the live list claims by the curated window of the resolved model,
  // not by a lookup on the raw id: modelsFromList may have matched an alias.
  const childContext = Number(base.limit?.context) > 0
    ? Number(base.limit.context)
    : DEFAULT_LIMIT.context
  const context = advertiseContext && !isApiSurfaceModel(id)
    ? vibeWindowOf(Math.min(raw, childContext)).advertisedContext
    : raw
  const output = Number(entry.max_output_length) > 0
    ? Number(entry.max_output_length)
    : base.limit?.output ?? DEFAULT_LIMIT.output
  const caps = entry.capabilities && typeof entry.capabilities === 'object' ? entry.capabilities : {}
  const reasoning = caps.reasoning ?? base.reasoning ?? false
  const toolcall = caps.function_calling ?? base.tool_call ?? true
  const image = caps.vision ?? base.attachment ?? false
  const name = entry.label ?? entry.name ?? base.name ?? id

  const model = {
    name,
    limit: { context, output },
    tool_call: toolcall,
    attachment: image,
    reasoning,
    temperature: true,
    modalities: modalitiesOf(image),
    capabilities: capabilitiesOf({ reasoning, toolcall, image }),
  }
  const cost = base.cost
  if (cost) model.cost = { ...cost, cache: { ...cost.cache } }
  if (Array.isArray(entry.aliases) && entry.aliases.length) model.aliases = [...entry.aliases]
  return model
}

/** Map `GET /model-catalog?surface=vibe-code` to the model record. */
export function modelsFromCatalog(entries, { vibeOnly = true, advertiseContext = true } = {}) {
  const out = {}
  for (const entry of entries ?? []) {
    const id = entry?.id
    if (typeof id !== 'string' || !id) continue
    if (vibeOnly && isApiSurfaceModel(id)) continue
    if (vibeOnly && typeof entry.surface === 'string' && !/vibe/i.test(entry.surface)) continue
    out[id] = toOpenCodeModel(id, entry, resolveStaticModel(id), { advertiseContext })
  }
  return out
}

/** Map `GET /models`, keeping only ids that resolve to the Vibe surface. */
export function modelsFromList(entries, { vibeOnly = true, advertiseContext = true } = {}) {
  const out = {}
  for (const entry of entries ?? []) {
    const id = entry?.id
    if (typeof id !== 'string' || !id) continue
    const names = [
      entry.billing_model_name,
      ...(Array.isArray(entry.aliases) ? entry.aliases : []),
      id,
    ].filter((name) => typeof name === 'string' && name)
    const knownId = names.find((name) => STATIC_VIBE_MODELS[name])
    if (vibeOnly && !knownId) continue
    const known = knownId ? STATIC_VIBE_MODELS[knownId] : resolveStaticModel(id)
    out[id] = toOpenCodeModel(id, { ...entry, label: entry.name ?? known?.name }, known, { advertiseContext })
  }
  return out
}

async function getJson(fetchImpl, url, key, options) {
  try {
    const response = await fetchImpl(url, {
      headers: sanitizeHeaders(null, { key, userAgent: options.userAgent }),
      signal: combineSignal(options.modelsTimeoutMs ?? 15_000, options.signal),
    })
    if (!response.ok) {
      await response.body?.cancel?.().catch?.(() => {})
      return null
    }
    return await response.json().catch(() => null)
  } catch (error) {
    // A caller-initiated abort must surface (never degrade to a static list).
    if (options.signal?.aborted) throw error
    return null
  }
}

// vibe-acp writes its catalog into <VIBE_HOME>/model_catalog_cache.json as a
// per-account map: { <account>: { stored_at_timestamp (seconds), payload: { models } } }.
// This is only a last resort, so a missing, half-written or corrupt file must
// never throw; a successful read is kept in memory to ride out a partial write.
const VIBE_CATALOG_TTL_SECONDS = 30 * 24 * 60 * 60
let lastVibeCatalog = null

export function resetVibeCatalogCache() {
  lastVibeCatalog = null
}

export function readVibeCatalog({ sourceVibeHome, now = Date.now() } = {}) {
  if (!sourceVibeHome) return null
  let entries
  try {
    entries = JSON.parse(readFileSync(join(sourceVibeHome, 'model_catalog_cache.json'), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      lastVibeCatalog = null
      return null
    }
    return lastVibeCatalog
  }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return lastVibeCatalog
  const fresh = Object.values(entries)
    .filter((entry) => entry && Number.isInteger(entry.stored_at_timestamp)
      && entry.stored_at_timestamp > now / 1000 - VIBE_CATALOG_TTL_SECONDS)
    .sort((left, right) => right.stored_at_timestamp - left.stored_at_timestamp)
  const models = []
  for (const entry of fresh) {
    for (const model of Array.isArray(entry.payload?.models) ? entry.payload.models : []) {
      if (!model || typeof model.id !== 'string' || !model.id) continue
      if (model.requires != null) continue
      if (model.provider != null && model.provider !== 'mistral') continue
      if (model.capabilities?.function_calling !== true) continue
      if (models.some((seen) => seen.id === model.id)) continue
      const capabilities = { ...(model.capabilities ?? {}) }
      // The CLI keeps thinking tiers in parameters.reasoning (an array); the
      // OpenCode record only carries a boolean reasoning capability.
      if (Array.isArray(model.parameters?.reasoning) && capabilities.reasoning === undefined) {
        capabilities.reasoning = true
      }
      models.push({ ...model, capabilities })
    }
  }
  lastVibeCatalog = models.length ? models : null
  return lastVibeCatalog
}

/**
 * The account's own model list: the Vibe catalog first, then /v1/models, then
 * the static surface. A Vibe or unknown key never sees API-surface models;
 * an API key sees everything only when `includeApiSurface` is on.
 */
export async function loadModels({ key, keyType = 'unknown', signal, options = {} } = {}) {
  const base = baseUrlOf(options)
  const fetchImpl = options.fetch ?? globalThis.fetch
  const vibeOnly = !(keyType === 'api' && options.includeApiSurface === true)
  const advertiseContext = options.advertiseContext !== false
  const opts = signal ? { ...options, signal } : options

  if (key) {
    const catalog = await getJson(fetchImpl, `${base}/model-catalog?surface=vibe-code`, key, opts)
    if (Array.isArray(catalog?.models) && catalog.models.length) {
      return withCliAliases(modelsFromCatalog(catalog.models, { vibeOnly, advertiseContext }), vibeOnly, { advertiseContext })
    }
    const list = await getJson(fetchImpl, `${base}/models`, key, opts)
    if (Array.isArray(list?.data) && list.data.length) {
      return withCliAliases(modelsFromList(list.data, { vibeOnly, advertiseContext }), vibeOnly, { advertiseContext })
    }
  }
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
  const cached = readVibeCatalog({ sourceVibeHome: options.sourceVibeHome })
  if (cached) {
    return markFallback(withCliAliases(
      modelsFromCatalog(cached, { vibeOnly, advertiseContext }),
      vibeOnly,
      { advertiseContext },
    ))
  }
  return markFallback(cloneStaticModels({ advertiseContext }))
}

/**
 * Ask the console which product area a key belongs to. `plan_type` is CHAT
 * for a Vibe key and API for a Studio/API key; an unreachable whoami leaves
 * the type unknown and the key usable.
 */
export async function identifyKey(key, options = {}) {
  if (!key) return { keyType: 'unknown' }
  const fetchImpl = options.fetch ?? globalThis.fetch
  // A caller that only knows the API base still gets a valid whoami URL: the
  // version segment is stripped, so `https://api.mistral.ai/v1` asks
  // `https://api.mistral.ai/api/vibe/whoami`, never `/v1/api/vibe/whoami`.
  const consoleBase = options.consoleBase ?? options.baseUrl
  if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError')
  try {
    const response = await fetchImpl(whoamiUrlOf({ consoleBase }), {
      headers: sanitizeHeaders(null, { key, userAgent: options.userAgent }),
      signal: combineSignal(options.timeoutMs ?? 5_000, options.signal),
    })
    if (!response.ok) {
      await response.body?.cancel?.().catch?.(() => {})
      return { keyType: 'unknown', status: response.status }
    }
    const data = await response.json().catch(() => ({}))
    const planType = typeof data?.plan_type === 'string' ? data.plan_type : undefined
    return {
      keyType: planType === 'API' ? 'api' : planType ? 'vibe' : 'unknown',
      planType,
      planName: typeof data?.plan_name === 'string' ? data.plan_name : undefined,
      status: response.status,
    }
  } catch (error) {
    if (options.signal?.aborted) throw error
    return { keyType: 'unknown' }
  }
}
