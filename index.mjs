// Mistral Vibe, as an honest Magpie provider plugin, with a direct or official
// ACP engine.
//
// What it does:
// - Browser sign-in is the CLI's own PKCE flow (console.mistral.ai
//   /api/vibe/sign-in), or a Vibe key pasted from the console.
// - `options.engine: "auto"` (the default) prefers the official vibe-acp child
//   on the $300 Monthly Vibe pool and falls back to plain OpenAI Chat
//   Completions on api.mistral.ai/v1, billed to the $30 Platform API credits,
//   only when ACP cannot serve the request.
// - The direct engine sends the account key as a bearer token. Headers a
//   harness adds to identify itself are dropped; no User-Agent is written
//   unless `options.userAgent` asks for one. An earlier turn's thinking is
//   moved into Mistral's typed part.
// - `options.engine: "acp"` runs the official vibe-acp child and bridges
//   Magpie's tools over MCP, billing the $300 Vibe pool. Magpie still talks
//   Chat Completions to this plugin; no client fingerprint is invented.
//   `options.engine: "direct"` pins the $30 Platform API pool.
// - Models come from the Vibe surface catalog; a Vibe key never sees
//   codestral / ministral / pixtral.
// - Usage is the public /billing/subscription + /billing/budget read, with
//   the key's own pool counting and the other shown aside.
//
// It does not spoof a client fingerprint, simulate whoami/managed-config
// handshakes, pool keys, or expose its own /v1 endpoints. Those are Magpie's.

import { spawn } from 'node:child_process'
import {
  PROVIDER,
  DEFAULT_CONSOLE_BASE,
  STATIC_VIBE_MODELS,
  baseUrlOf,
  cloneStaticModels,
  consoleApiOf,
  canonicalModelId,
  identifyKey,
  isStreamBody,
  isApiSurfaceModel,
  loadModels,
  markFallback,
  isFallbackModels,
  modelCatalogSignature,
  narrowModelsToOffered,
  readOfferedModels,
  sanitizeHeaders,
  shapeModels,
} from './src/core.mjs'
import { mistralBody } from './src/thinking.mjs'
import {
  fetchBilling,
  hasRemainingQuota,
  isPoolExhausted,
  poolForEngine,
  selectAutoCountingPool,
  usageFromBilling,
} from './src/billing.mjs'
import { createTransport } from './src/transport.mjs'
import {
  clearVibeVersionCache,
  isVibeAcpAvailable,
  offeredModelsPath,
  pickVibeAcp,
  sourceVibeHome,
  staticThinkingLevels,
} from './src/acp/config.mjs'
import { resolveProxy } from './src/proxy.mjs'
import {
  POLL_EVERY_MS,
  DEFAULT_SIGN_IN_UA,
  rateLimitWaitMs,
  startSignIn,
  pollSignIn,
  exchangeSignIn,
  authorizeWithOAuth,
} from './src/signin.mjs'
import {
  ACP_FALLBACK_COOLDOWN_MS,
  ACP_MAX_COOLDOWN_MS,
  ACP_POOL_STATE_TTL_MS,
  ACP_PROBE_TTL_MS,
  ACP_QUOTA_PROBE_GAP_MS,
  classifyAcpError,
  createAcpFetch,
  createAutoFetch,
  createRouteNotifier,
  jsonErrorResponse,
  modelFromBody,
  resolveEngine,
} from './src/auto.mjs'
import { createBridgePool, probeCliInstalled } from './src/acp/pool.mjs'
import { installVibeAcp, ownVibeAcpPath } from './src/acp/install.mjs'

const KEY_TYPE_TTL_MS = 10 * 60 * 1_000
// How long a model this account was denied for stays off both pools (pi's
// cooldown): long enough to stop a hammering client, short enough to survive
// a plan change without a host restart.
const MODEL_DENIED_TTL_MS = 30 * 60 * 1_000

// The side-by-side direct entry keeps its documented name; any further direct
// entry appends its provider id so two ids never render the same label.
const API_PROVIDER = `${PROVIDER}-api`
const keyOf = (auth) => auth?.key || auth?.access || ''

// ---- one request, signed and normalized ----

function createPluginFetch({ key, options, transport, label = 'direct' }) {
  return async function pluginFetch(input, init = {}) {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
    const url = request ? request.url : String(input)
    const method = init.method ?? request?.method ?? 'GET'

    let body = init.body
    if (body === undefined && request && method !== 'GET' && method !== 'HEAD') {
      body = await request.clone().arrayBuffer()
    }
    const normalized = mistralBody(body)
    const headers = sanitizeHeaders(init.headers ?? request?.headers, {
      key,
      stream: isStreamBody(normalized),
      userAgent: options.userAgent,
    })

    const sendInit = { ...init, method, headers }
    if (normalized === undefined) delete sendInit.body
    else sendInit.body = normalized
    if (request) {
      sendInit.signal ??= request.signal
      sendInit.redirect ??= request.redirect
    }
    if (
      sendInit.body &&
      typeof sendInit.body === 'object' &&
      typeof sendInit.body.getReader === 'function' &&
      sendInit.duplex === undefined
    ) {
      sendInit.duplex = 'half'
    }
    return transport.fetch(url, sendInit, { label })
  }
}

// ---- the plugin ----

export async function server(input = {}, options = {}) {
  const baseUrl = baseUrlOf(options)
  const consoleBase = options.consoleBase ?? DEFAULT_CONSOLE_BASE
  const engine = resolveEngine(options.engine)
  // Two entries of this plugin can be loaded side by side (one ACP, one
  // direct) as long as each names its own provider id. The id is what the
  // host keys authentication, config and the provider registry by.
  const providerId = String(options.providerId ?? '').trim() || PROVIDER
  const log = (level, message) => {
    try {
      Promise.resolve(input?.client?.app?.log?.({ body: { service: providerId, level, message } })).catch(() => {})
    } catch {}
    try {
      options.log?.(level, message)
    } catch {}
  }

  // Read a live `auth.options` toggle from the host; fall back to the static
  // plugins.json option when there is no host (tests / OpenCode).
  const readBoolOption = (key, fallback) => {
    let live
    try {
      live = input?.magpie?.option?.(providerId, key)
    } catch {
      live = undefined
    }
    return typeof live === 'boolean' ? live : Boolean(fallback)
  }

  // One resolution for the whole plugin: the control plane, the API sockets and
  // the vibe-acp child all leave through the same proxy. Unset means the
  // environment first, then the Windows system settings, then direct.
  const resolvedProxy = resolveProxy(options.proxyUrl, {
    probe: options.proxyProbe,
    // A user-typed exception list has to reach both the sockets and the child.
    noProxy: options.noProxy,
    logger: log,
  })
  log(
    'info',
    `proxy: ${resolvedProxy.source}${resolvedProxy.proxy ? ` ${resolvedProxy.proxy}` : ''}`,
  )

  const transport = createTransport({
    // Hand over the answer, not the question: re-resolving here would let an
    // explicit "none" be overridden by the environment or the system settings.
    resolvedProxy,
    firstOutputMs: options.firstOutputMs,
    idleMs: options.idleMs,
    keepAliveInitialDelayMs: options.keepAliveInitialDelayMs,
    maxRetriesBeforeFirstByte: options.maxRetriesBeforeFirstByte,
    fetchImpl: typeof options.fetch === 'function' ? options.fetch : undefined,
    undiciLoader: options.undiciLoader,
    logger: log,
  })

  // Everything, control plane included, goes through the same transport, so
  // a configured proxy and the keepalive agent cover whoami, billing and the
  // sign-in flow too. A test-supplied fetch is the transport's impl.
  const httpFetch = (url, init) => transport.fetch(url, init, { label: 'control-plane' })

  // The control plane (sign-in, poll, exchange, whoami) speaks as the CLI. A
  // user-configured agent always wins; chat requests never get one at all.
  const signInAgent = String(options.signInUserAgent ?? options.userAgent ?? DEFAULT_SIGN_IN_UA)

  const signInCtx = {
    fetch: httpFetch,
    consoleBase,
    consoleApi: consoleApiOf({ consoleBase }),
    userAgent: signInAgent,
    pollEveryMs:
      Number.isFinite(Number(options.pollEveryMs)) && Number(options.pollEveryMs) > 0
        ? Number(options.pollEveryMs)
        : POLL_EVERY_MS,
  }

  const keyTypes = new Map()
  const keyInfoOf = async (key, signal) => {
    const now = Date.now()
    const hit = keyTypes.get(key)
    if (hit && hit.until > now) return hit.value
    const value = await identifyKey(key, {
      consoleBase,
      fetch: httpFetch,
      userAgent: signInAgent,
      timeoutMs: options.whoamiTimeoutMs,
      signal,
    })
    const retryTtl = Number.isFinite(Number(options.whoamiRetryMs)) && Number(options.whoamiRetryMs) >= 0
      ? Number(options.whoamiRetryMs)
      : 15_000
    const status = Number(value.status)
    if (status === 401) {
      // The key was revoked/expired: drop its bridge and re-verify on the next call.
      keyTypes.delete(key)
      evictBridge(key)
      return value
    }
    const ok = status >= 200 && status < 300
    const ttl = ok ? KEY_TYPE_TTL_MS : retryTtl
    keyTypes.set(key, { value, until: now + ttl })
    if (keyTypes.size > 32) keyTypes.delete(keyTypes.keys().next().value)
    return value
  }

  // Resolved once for the whole entry: the model-catalog cache reader and the
  // ACP child's VIBE_HOME must agree on the same Vibe data root.
  const sourceHome = options.sourceVibeHome ?? sourceVibeHome()

  const modelOptions = ({ keyType } = {}) => ({
    baseUrl,
    fetch: httpFetch,
    userAgent: options.userAgent,
    // The Vibe CLI's own catalog cache, handed in once (see sourceHome below).
    sourceVibeHome: sourceHome,
    includeApiSurface: readBoolOption('include_api_surface', options.includeApiSurface),
    advertiseContext:
      contextShaping() && engine !== 'direct' && !(engine === 'auto' && keyType === 'api'),
    modelsTimeoutMs: options.modelsTimeoutMs,
  })

  // ---- engine auto: which pool is being spent, and when to stop trying ----
  const acpFallbackCooldownMs =
    Number.isFinite(Number(options.acpFallbackCooldownMs)) && Number(options.acpFallbackCooldownMs) >= 0
      ? Number(options.acpFallbackCooldownMs)
      : ACP_FALLBACK_COOLDOWN_MS
  const acpQuotaBlockedUntil = new Map()
  const poolStates = new Map()
  const modelDeniedUntil = new Map()
  const quotaProbes = new Map()
  // key -> fingerprint of the list /models last produced, handed to the child
  // so a snapshot it harvests can be trusted against that exact list.
  const catalogSigs = new Map()
  let acpUnavailableUntil = 0
  let acpBinaryProbe = null
  // engine auto: report the route decision at the call site instead of
  // sniffing the response header. The header is still set for direct callers,
  // but the gateway rebuilds it, so it cannot be the source of truth here.
  // Deduped per API key so several provisioned keys never flap the log; the
  // call site supplies the key with each decision.
  const noteRoute = createRouteNotifier(log)
  const setBounded = (map, mapKey, mapValue) => {
    if (map.has(mapKey)) map.delete(mapKey)
    map.set(mapKey, mapValue)
    while (map.size > 32) map.delete(map.keys().next().value)
  }
  const isAcpUsableNow = () => {
    const now = Date.now()
    if (now < acpUnavailableUntil) return false
    if (typeof options.vibeAcpAvailable === 'function') return Boolean(options.vibeAcpAvailable())
    if (typeof options.vibeAcpAvailable === 'boolean') return options.vibeAcpAvailable
    if (acpBinaryProbe && acpBinaryProbe.until > now) return acpBinaryProbe.value
    let value = false
    try {
      value = isVibeAcpAvailable(options.vibeAcpPath)
    } catch {
      value = false
    }
    acpBinaryProbe = { value, until: now + ACP_PROBE_TTL_MS }
    return value
  }
  // A 402 buys five minutes off vibe-acp right away, and a background billing
  // read may extend that — never past the pool's own reset, never past six
  // hours, so a stale answer can never lock ACP out for a whole month.
  const probeQuotaInBackground = (key) => {
    const now = Date.now()
    if (now - (quotaProbes.get(key) ?? 0) < ACP_QUOTA_PROBE_GAP_MS) return
    setBounded(quotaProbes, key, now)
    Promise.resolve()
      .then(() => fetchBilling(key, {
        baseUrl,
        fetch: httpFetch,
        userAgent: options.userAgent,
        timeoutMs: options.billingTimeoutMs,
      }))
      .then((billing) => {
        const vibe = billing?.budget?.vibe_budget
        const payg = billing?.subscription?.vibe_payg_enabled === true || vibe?.payg_enabled === true
        if (!vibe || !isPoolExhausted(vibe, payg)) {
          // The allowance is back (reset, top-up or PAYG): retry ACP now.
          acpQuotaBlockedUntil.delete(key)
          return
        }
        const resetAt = Date.parse(vibe.reset_at)
        const cap = Date.now() + ACP_MAX_COOLDOWN_MS
        const until = Number.isFinite(resetAt) ? Math.min(resetAt, cap) : cap
        setBounded(acpQuotaBlockedUntil, key, Math.max(until, Date.now() + acpFallbackCooldownMs))
      })
      .catch(() => {})
  }

  // A per-model denial cooldown, keyed by alias-normalized model id so the
  // wire name and the client's alias for it land on the same entry.
  const isModelDenied = (key, model) => {
    const id = canonicalModelId(model)
    if (!id) return false
    const entryKey = key + ':' + id
    const until = modelDeniedUntil.get(entryKey)
    if (until === undefined) return false
    if (Date.now() >= until) {
      modelDeniedUntil.delete(entryKey)
      return false
    }
    return true
  }
  const noteModelDenied = (key, model) => {
    const id = canonicalModelId(model)
    if (!id) return
    setBounded(modelDeniedUntil, key + ':' + id, Date.now() + MODEL_DENIED_TTL_MS)
  }

  // One bridge pool per entry: a key keeps its vibe-acp child tree until it
  // idles out or another key needs the slot.
  const maxBridges = Number(options.maxBridges) > 0 ? Number(options.maxBridges) : 4
  const bridgeTtlMs = options.bridgeTtlMs === 0 || options.bridgeTtlMs === false
    ? 0
    : (Number(options.bridgeTtlMs) > 0 ? Number(options.bridgeTtlMs) : 30 * 60_000)
  const bridgePool = createBridgePool({
    maxBridges,
    bridgeTtlMs,
    // The child inherits the proxy this plugin already resolved, never a
    // second guess at the environment or the system settings.
    resolveBridgeOptions: (key) => ({
      options: {
        ...options,
        // Hand the child the answer this plugin already computed: a second
        // resolveProxy() would re-probe the Windows registry and could pick a
        // different door than the sockets.
        resolvedProxy,
        proxyUrl: resolvedProxy.proxy ?? 'none',
        noProxy: resolvedProxy.bypass.join(','),
        // Same VIBE_HOME the model-catalog reader uses, so the child and the
        // cache fallback never disagree about where Vibe keeps its files.
        sourceVibeHome: sourceHome,
        isDebug: () => readBoolOption('acp_debug', options.debug),
        // The fingerprint of the list /models last handed the host. A child
        // freezes it when it reports its catalog, so a list built from one
        // catalog can never be narrowed by a snapshot from another. Kept here,
        // not on the bridge: it must survive the bridge being recycled.
        catalogSignature: () => catalogSigs.get(key) ?? '',
      },
      log,
    }),
  })
  const { acpFor, evictBridge, peek: peekBridge } = bridgePool
  // W-6: implicit copies are filtered by a version floor — a vibe-acp older
  // than 3.2.0 keeps the model catalog off, so a catalog built for 3.2 lists
  // models it answers with "Unknown model". An explicit path is honoured as
  // given; picking a different binary than the user pointed at is worse than
  // the error the old one produces.
  const pickAcp = ({ timeoutMs } = {}) => pickVibeAcp(options.vibeAcpPath, {
    versionOptions: { args: options.vibeAcpArgs, timeoutMs },
  })
  // What the host's install button reacts to. An implicit copy below the floor
  // counts as "not installed", so the button appears instead of ACP failing on
  // the first request with models the old CLI cannot serve; install() also uses
  // this, so a too-old copy is never mistaken for "nothing left to do".
  const acpInstalled = () => {
    const picked = pickAcp()
    if (picked.explicit) {
      return probeCliInstalled({ binary: picked.binary, vibeAcpArgs: options.vibeAcpArgs })
    }
    return Promise.resolve(picked.meetsFloor)
  }

  // auto only: the escape hatch for users who never want the $30 pool touched.
  const disableAcpFallback = () => readBoolOption('disable_acp_fallback', options.disableAcpFallback)
  const contextShaping = () => readBoolOption('context_shaping', options.contextShaping ?? true)

  // The effort variants each model really offers. A live bridge's harvested
  // configOptions win; without one, the levels the last child reported for that
  // model are still its own answer; only then does the curated table stand in.
  const variantsOf = (levels) => {
    if (!Array.isArray(levels) || levels.length === 0) return undefined
    // Map the levels in their native order, turning 'off' into the host's
    // 'none' variant in place instead of appending it at the end.
    const variants = Object.fromEntries(levels.map((level) => [level === 'off' ? 'none' : level, {}]))
    return Object.keys(variants).length > 0 ? variants : undefined
  }
  const withVariants = (models, key, offered) => {
    const live = peekBridge(key)?.offeredThinking
    for (const [id, model] of Object.entries(models ?? {})) {
      const harvested = offered?.models?.[id]?.thinking
      const levels = live?.get(id)
        ?? (Array.isArray(harvested) && harvested.length > 0 ? harvested : undefined)
        ?? staticThinkingLevels(id)
      const variants = variantsOf(levels)
      if (variants) model.variants = variants
    }
    return models
  }

  // What this key's child last said it can run. Read straight off disk so a
  // recycled bridge (or none at all) still answers: the file is per key and
  // outlives every child.
  const offeredFor = (key) => readOfferedModels(
    offeredModelsPath(key, String(options.sessionsDir || '').trim() || undefined),
  )
  // Narrowing has to be certain the snapshot belongs to this list, so three
  // things must hold: the list is the ACP surface the engine conditions picked
  // (a direct or API-key list has no child behind it), the snapshot's signature
  // equals the one just computed for this list (an empty one proves nothing),
  // and the list itself is live — two fallback lists hash to the same ids, and
  // reordering an offline list against itself would be a lie dressed as truth.
  const narrowIfOffered = (models, { keyType, sig, offered }) => {
    const gated = contextShaping() && engine !== 'direct' && !(engine === 'auto' && keyType === 'api')
    if (!gated || !sig || isFallbackModels(models)) return models
    if (!offered || offered.catalogSig !== sig) return models
    return narrowModelsToOffered(models, offered.models)
  }

  const authOptions = [
    {
      key: 'include_api_surface',
      label: 'Show API-surface models',
      labels: { zh: '显示 API 专属模型（Codestral / Ministral / Pixtral）' },
      description: 'Expose Codestral / Ministral / Pixtral when signed in with an API key (billed to the $30 API pool).',
      descriptions: { zh: '使用 Studio/API key 时放出 API 专属模型（计入 $30 API 额度）。' },
      default: options.includeApiSurface === true,
      filtersModels: true,
    },
  ]
  if (engine !== 'direct') {
    authOptions.push({
      key: 'acp_debug',
      label: 'Log ACP debug output',
      labels: { zh: '输出 ACP 调试日志' },
      description: 'Write vibe-acp stderr diagnostics and the auto engine per-request routing decision to Magpie plugin logs.',
      descriptions: { zh: '将 vibe-acp stderr 诊断与 auto 引擎每轮的路由结果写入 Magpie 插件日志。' },
      default: options.debug === true,
    })
  }
  if (engine === 'auto') {
    authOptions.push({
      key: 'disable_acp_fallback',
      label: 'Never fall back to the API pool',
      labels: { zh: '禁止回落到 API 额度（只用 $300 Vibe）' },
      description: 'Keep every request on vibe-acp. When it cannot run, the request fails instead of spending $30 Platform API credits.',
      descriptions: { zh: '所有请求只走 vibe-acp；不可用时直接报错，绝不消耗 $30 API 额度。' },
      default: options.disableAcpFallback === true,
    })
  }
  const authCli = engine !== 'direct'
    ? {
        name: 'vibe-acp',
        manual: 'Install Mistral Vibe CLI 3.2.0 or newer: uv tool install --python 3.14 mistral-vibe (or set options.vibeAcpPath)',
        installed: () => acpInstalled(),
        install: async ({ signal } = {}) => {
          if (await acpInstalled()) return
          // 1) The pinned, checksum-verified release, through the plugin's
          //    resolved-proxy transport (never a bare global fetch that would
          //    ignore the proxy the sockets already use).
          let pinnedError
          try {
            await installVibeAcp({ signal, fetch: httpFetch, log })
          } catch (error) {
            if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
            // A checksum mismatch means these bytes are not the release. Do not
            // fall back to a weaker supply chain (uv/PyPI) after that.
            if (error?.code === 'CHECKSUM_MISMATCH') throw error
            pinnedError = error
            log('warn', `pinned vibe-acp install failed (${error?.code ?? error?.message ?? error}); trying uv`)
          }
          if (!pinnedError) {
            // A freshly unpacked 100 MB binary may need more than the usual 5 s
            // to answer --version the first time. Probe the copy the installer
            // just wrote: an older vibe-acp earlier in the candidate list must
            // not answer for it.
            const installed = await probeCliInstalled({
              binary: ownVibeAcpPath(),
              vibeAcpArgs: options.vibeAcpArgs,
              timeoutMs: 20_000,
            })
            if (installed) {
              clearVibeVersionCache()
              acpUnavailableUntil = 0
              acpBinaryProbe = null
              return
            }
          }
          // 2) The uv fallback the plugin has always used.
          await new Promise((resolve, reject) => {
            const childEnv = { ...process.env }
            if (resolvedProxy.proxy) {
              childEnv.HTTP_PROXY = resolvedProxy.proxy
              childEnv.HTTPS_PROXY = resolvedProxy.proxy
              childEnv.ALL_PROXY = resolvedProxy.proxy
            }
            if (resolvedProxy.bypass?.length) childEnv.NO_PROXY = resolvedProxy.bypass.join(',')
            if (signal?.aborted) {
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
              return
            }
            let child
            try {
              child = spawn('uv', ['tool', 'install', '--python', '3.14', 'mistral-vibe'], {
                env: childEnv,
                windowsHide: true,
                stdio: 'ignore',
              })
            } catch (error) {
              reject(new Error(`Could not run uv (${error?.message ?? error}); install the Mistral Vibe CLI manually`))
              return
            }
            const onAbort = () => {
              try { child.kill('SIGKILL') } catch {}
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
            }
            if (signal?.aborted) {
              onAbort()
              return
            }
            signal?.addEventListener('abort', onAbort, { once: true })
            child.once('error', (error) => {
              signal?.removeEventListener('abort', onAbort)
              reject(new Error(`Could not run uv (${error?.code ?? error?.message ?? error}); install the Mistral Vibe CLI manually`))
            })
            child.once('exit', (code) => {
              signal?.removeEventListener('abort', onAbort)
              if (code === 0) resolve()
              else reject(new Error(`uv tool install exited with ${code}; install the Mistral Vibe CLI manually`))
            })
          })
          // The copy uv just wrote may be the first one to answer --version:
          // drop the memoised "not installed" answers before probing again.
          clearVibeVersionCache()
          const ok = await acpInstalled()
          if (!ok) throw new Error('vibe-acp still not detected after install; see the manual instructions')
          // A CLI that just landed must be usable immediately: drop both the
          // "not available" cooldown and the cached probe answer. The version
          // cache itself was already dropped above and now holds the fresh
          // answer, so it is kept.
          acpUnavailableUntil = 0
          acpBinaryProbe = null
        },
      }
    : undefined

  return {
    async config(cfg) {
      cfg.provider ??= {}
      const was = cfg.provider[providerId] ?? {}
      const advertiseContext = contextShaping() && engine !== 'direct'
      cfg.provider[providerId] = {
        ...was,
        name:
          options.providerName
          || (engine === 'acp'
            ? (providerId === PROVIDER ? 'Mistral Vibe (ACP · $300)' : `Mistral Vibe (ACP · ${providerId})`)
            : engine === 'direct'
              ? providerId === PROVIDER
                ? 'Mistral Vibe'
                : providerId === API_PROVIDER
                  ? 'Mistral Vibe (API)'
                  : `Mistral Vibe (API · ${providerId})`
              : providerId === PROVIDER
                ? 'Mistral Vibe (Auto)'
                : `Mistral Vibe (Auto · ${providerId})`),
        npm: '@ai-sdk/openai-compatible',
        api: baseUrl,
        models: was.models
          ? shapeModels(was.models, { advertiseContext })
          : cloneStaticModels({ advertiseContext }),
      }
    },

    auth: {
      provider: providerId,
      options: authOptions,
      cli: authCli,

      methods: [
        {
          type: 'oauth',
          label: 'Sign in with Mistral (browser)',
          labels: { zh: '浏览器登录 Mistral' },
          authorize: async (_inputs, { signal } = {}) => authorizeWithOAuth({ ctx: signInCtx, log, signal }),
        },
        {
          type: 'api',
          label: 'Vibe API key',
          labels: { zh: '粘贴 Vibe API key' },
          placeholder: 'key made in console.mistral.ai under Code > Vibe Code CLI',
        },
      ],

      async usage(getAuth, _provider, { signal } = {}) {
        const key = keyOf(await getAuth())
        if (!key) return { error: 'Not signed in', windows: [] }
        try {
          const info = await keyInfoOf(key, signal)
          const billing = await fetchBilling(key, {
            baseUrl,
            fetch: httpFetch,
            userAgent: options.userAgent,
            timeoutMs: options.billingTimeoutMs,
            signal,
          })
          const vibe = billing?.budget?.vibe_budget
          const payg = billing?.subscription?.vibe_payg_enabled === true || vibe?.payg_enabled === true
          const vibeExhausted = isPoolExhausted(vibe, payg)
          const apiHasQuota = hasRemainingQuota(billing?.budget?.api_budget)
          setBounded(poolStates, key, { vibeExhausted, apiHasQuota, updatedAt: Date.now() })
          if (vibe && !vibeExhausted) acpQuotaBlockedUntil.delete(key)
          // With the fallback switched off the card has to keep leading with the
          // Vibe pool, even while vibe-acp is temporarily unavailable or the
          // allowance is spent: nothing may be routed to the $30 pool.
          const counting = engine === 'auto' && !disableAcpFallback()
            ? selectAutoCountingPool(billing, info, { acpAvailable: isAcpUsableNow() })
            : poolForEngine(engine, info.keyType)
          const usage = usageFromBilling(billing, info, { counting })
          if (usage.signIn === 'expired') {
            // whoami may still be cached; a billing 401 means the key is dead.
            keyTypes.delete(key)
            evictBridge(key)
          }
          return usage
        } catch (error) {
          if (signal?.aborted) throw error
          return { error: `Mistral billing read failed: ${error?.message ?? error}`, windows: [] }
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const key = keyOf(auth)
        if (!key) return {}
        // One signed transport for both engines: a fallback reuses the body that
        // was already read for the ACP attempt instead of replaying a stream.
        const directFetch = createPluginFetch({ key, options, transport })
        if (engine === 'acp') {
          return {
            baseURL: baseUrl,
            apiKey: key,
            fetch: createAcpFetch({ getBridge: () => acpFor(key), fallback: directFetch }),
          }
        }
        if (engine === 'auto') {
          // Warm the key type without blocking: an API key should never pay for
          // a vibe-acp child just to discover it belongs on the API pool.
          Promise.resolve()
            .then(() => keyInfoOf(key))
            .catch(() => {})
          const skipFor = ({ model }) => {
            // Fallback switched off: ACP or nothing, even when unusable.
            if (disableAcpFallback()) return ''
            if (isApiSurfaceModel(model)) return 'api-surface-model'
            if (keyTypes.get(key)?.value?.keyType === 'api') return 'api-key'
            if (!isAcpUsableNow()) return 'acp-unavailable'
            const now = Date.now()
            if (now < (acpQuotaBlockedUntil.get(key) ?? 0)) return 'acp-quota-cooldown'
            const state = poolStates.get(key)
            if (state && now - state.updatedAt < ACP_POOL_STATE_TTL_MS && state.vibeExhausted && state.apiHasQuota) {
              return 'vibe-pool-exhausted'
            }
            return ''
          }
          return {
            baseURL: baseUrl,
            apiKey: key,
            fetch: createAutoFetch({
              getBridge: () => acpFor(key),
              directFetch,
              shouldUseDirect: skipFor,
              canFallback: () => !disableAcpFallback(),
              deniedFor: (model) => isModelDenied(key, model),
              vibeExhaustedOf: () => {
                const state = poolStates.get(key)
                return state && Date.now() - state.updatedAt < ACP_POOL_STATE_TTL_MS
                  ? state.vibeExhausted
                  : undefined
              },
              onQuotaExhausted: () => {
                if (acpFallbackCooldownMs > 0) {
                  setBounded(acpQuotaBlockedUntil, key, Date.now() + acpFallbackCooldownMs)
                }
                probeQuotaInBackground(key)
              },
              onUnavailable: () => {
                acpUnavailableUntil = Math.max(acpUnavailableUntil, Date.now() + ACP_PROBE_TTL_MS)
                acpBinaryProbe = null
                // A bridge that cannot reach its CLI holds an open loopback
                // server for nothing: drop it so the next call starts clean.
                evictBridge(key)
              },
              onAuthInvalid: () => {
                keyTypes.delete(key)
                evictBridge(key)
              },
              onModelDenied: (error) => noteModelDenied(key, error?.data?.model),
              onSuccess: () => acpQuotaBlockedUntil.delete(key),
              onRoute: (engine, reason) => noteRoute(key, engine, reason),
              isDebug: () => readBoolOption('acp_debug', options.debug),
              log,
            }),
          }
        }
        return {
          baseURL: baseUrl,
          apiKey: key,
          // the fetch below re-signs each request, so a rotated key or a
          // header the SDK added can never win over the account's own
          fetch: directFetch,
        }
      },
    },

    provider: {
      id: providerId,
      async models(provider, { auth, signal } = {}) {
        const key = keyOf(auth)
        if (!key) {
          const advertiseContext = contextShaping() && engine !== 'direct'
          return provider?.models
            ? shapeModels(provider.models, { advertiseContext })
            : withVariants(markFallback(cloneStaticModels({ advertiseContext })))
        }
        const info = await keyInfoOf(key, signal)
        const models = await loadModels({
          key,
          keyType: info.keyType,
          signal,
          options: modelOptions({ keyType: info.keyType }),
        })
        // Hand the child the fingerprint of exactly this list; it freezes that
        // value when it reports its own catalog, so the snapshot it writes can
        // only ever narrow the list it was harvested from.
        const sig = modelCatalogSignature(models)
        setBounded(catalogSigs, key, sig)
        const offered = offeredFor(key)
        return withVariants(narrowIfOffered(models, { keyType: info.keyType, sig, offered }), key, offered)
      },
    },

    /**
     * Shut this entry down: stop the idle-bridge sweep and dispose every
     * vibe-acp child it owns. The host does not call this today, but an
     * embedder or a test harness must be able to leave neither a child
     * process nor a temp directory behind.
     */
    async close() {
      await bridgePool.closeAll()
    },

    async 'chat.headers'(chatInput, output) {
      const providerID = chatInput?.model?.providerID
      if (![providerId, `${providerId}-plugin`].includes(providerID)) return
      if (!chatInput?.sessionID) return
      output.headers['x-affinity'] = chatInput.sessionID
      output.headers['x-session-id'] = chatInput.sessionID
    },
  }
}

export default { id: PROVIDER, server }

// for tests
export const _internal = {
  startSignIn,
  pollSignIn,
  exchangeSignIn,
  rateLimitWaitMs,
  keyOf,
  createAcpFetch,
  createAutoFetch,
  createRouteNotifier,
  classifyAcpError,
  resolveEngine,
  modelFromBody,
  jsonErrorResponse,
  STATIC_VIBE_MODELS,
}
