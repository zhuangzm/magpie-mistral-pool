// The bridge itself: one vibe-acp child per conversation, the loopback MCP
// server that exposes the client tools, and the prompt pump that parks on a
// tool call so Magpie can run it. The state machines and the error mapping live
// in turn.mjs, the process and temp-directory bookkeeping in cleanup.mjs.

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { JsonRpcPeer } from './jsonrpc.mjs'
import { McpBridge } from './mcp.mjs'
import {
  buildChildEnv,
  cmdShimArgv,
  killTree,
  offeredModelsPath,
  pickVibeAcp,
  prepareVibeHome,
  pruneSessionsDir,
  resolveEffort,
  resolveModelSpec,
  stableSessionsDir,
  VIBE_ACP_MIN_VERSION,
  vibeGroupName,
} from './config.mjs'
import {
  DEFAULT_MAX_REPLAY_BYTES,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_IMAGES,
  buildReplayText,
  checkImageBudget,
  chunk,
  completion,
  decodeBody,
  digestMessage,
  historyPrefixIntact,
  imageParts,
  parseChatBody,
  positiveBudget,
  promptImages,
  replayBudgetOf,
  sse,
  splitSystem,
  textOf,
  toPromptBlocks,
  trailingSplit,
  usageOf,
} from './openai.mjs'
import { readOfferedModels } from '../core.mjs'
import { registerLive, removeRunnerDir, scheduleOrphanRunnerCleanup, unregisterLive } from './cleanup.mjs'
import {
  AWAIT_TOOL,
  AcpError,
  Conversation,
  DEFAULT_CATALOG_WAIT_MS,
  DEFAULT_CANCEL_SETTLE_MS,
  DEFAULT_FIRST_OUTPUT_MS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_ORPHAN_TURN_MS,
  DEFAULT_PARKED_EVICT_MS,
  DEFAULT_PARKED_TTL_MS,
  DEFAULT_SWEEP_MS,
  DEFAULT_RELAY_MS,
  DEFAULT_SESSION_TTL_MS,
  PARK_SETTLE_MS,
  SOFT_REPLAY_NOTE,
  Turn,
  clampToolText,
  delay,
  jsonResponse,
  mapError,
  throwIfAborted,
  waitFor,
} from './turn.mjs'

// 3.1.5 reports session-cumulative totals in both the streamed `_meta` and
// PromptResponse.usage; 3.2.0 keeps `_meta` cumulative but makes the prompt
// result a per-turn delta. A field-wise maximum keeps the cumulative source in
// both cases, while still letting a late 3.1.5 result supply a final value the
// last usage_update missed. `#takeTurnUsage` then differences that cumulative
// snapshot exactly as before.
function mergeUsage(streamed, result) {
  if (!streamed) return result
  if (!result) return streamed
  const max = (left, right) => {
    const a = Number(left)
    const b = Number(right)
    if (!Number.isFinite(a)) return Number.isFinite(b) ? b : left
    if (!Number.isFinite(b)) return a
    return Math.max(a, b)
  }
  return {
    inputTokens: max(
      streamed.inputTokens ?? streamed.promptTokens,
      result.inputTokens ?? result.promptTokens,
    ),
    outputTokens: max(
      streamed.outputTokens ?? streamed.completionTokens,
      result.outputTokens ?? result.completionTokens,
    ),
    cachedReadTokens: max(
      streamed.cachedReadTokens ?? streamed.cachedTokens,
      result.cachedReadTokens ?? result.cachedTokens,
    ),
  }
}

export class AcpBridge {
  // Serializes session-map writes so concurrent conversations cannot drop
  // each other's entries in a read-modify-rename race.
  #mapWrites = Promise.resolve()

  constructor({ apiKey, options = {}, log } = {}) {
    this.apiKey = apiKey
    this.options = options
    this.log = log
    // Both of these end up in the child's system prompt: the bridge prompt
    // names the tool group, and the session storage root names the
    // materialized plugin paths. Random per-child values would rotate the
    // prompt prefix and miss Mistral's prefix cache on every new session.
    const keyId = createHash('sha256').update(String(apiKey ?? '')).digest('hex')
    this.serverName = `magpie_${keyId.slice(0, 8)}`
    this.sessionsDir = stableSessionsDir(apiKey, String(options.sessionsDir || '').trim() || undefined)
    // Bridge recycles lose every in-memory sessionId; this per-key map is the
    // memory that survives them so a fresh child can session/load instead of
    // replaying the whole transcript. It lives next to the sessions dir, never
    // inside vibe's own save_dir.
    this.mapPath = join(dirname(this.sessionsDir), 'session-map.json')
    // The account catalog cache is bucketed by the key principal's hash; the
    // catalog wait below reads the same bucket vibe-acp's own catalog code
    // does.
    this.catalogKey = keyId.slice(0, 32)
    this.conversations = new Map()
    this.mutexes = new Map()
    this.activeRequests = 0
    this.lastUsed = Date.now()
    this.lastPrune = 0
    this.pruneInFlight = false
    this.warnedSampling = false
    // What the live sessions actually offered, keyed by model id. /models and
    // the next session read this instead of the curated table once a child
    // has told us the truth.
    this.offeredThinking = new Map()
    // The catalog the last child advertised, on disk: it outlives the bridge,
    // so /models and the default model still know it after a recycle. Written
    // when a session reports its options, read back per request.
    this.offeredPath = offeredModelsPath(apiKey, String(options.sessionsDir || '').trim() || undefined)
    this.offeredSnapshot = null
    this.offeredSnapshotMtime = -1
    this.offeredWrites = Promise.resolve()
    this.warnedOldAcp = false
    // The replay cap follows the model window now, so the configured value is
    // kept raw and resolved per conversation in #open. This field remains the
    // window-independent default for call sites that have no conversation yet.
    this.configuredMaxReplayBytes = options.maxReplayBytes
    this.maxReplayBytes = replayBudgetOf(undefined, options.maxReplayBytes)
    this.maxImages = positiveBudget(options.maxImages, DEFAULT_MAX_IMAGES)
    this.maxImageBytes = positiveBudget(options.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES)
    this.configuredMaxTotalBytes = positiveBudget(options.maxTotalBytes, 0)
    this.maxTotalBytes = this.configuredMaxTotalBytes > 0
      ? this.configuredMaxTotalBytes
      : this.maxReplayBytes + this.maxImageBytes + 64 * 1024
    this.bridge = new McpBridge({
      listTools: (tenantKey) => this.#listTools(tenantKey),
      callTool: (request) => this.#callTool(request),
    }, { log })
    const sweepMs = Number(options.sweepIntervalMs) > 0 ? Number(options.sweepIntervalMs) : DEFAULT_SWEEP_MS
    this.sweeper = setInterval(() => this.#sweep(), sweepMs)
    this.sweeper.unref?.()
    registerLive(this)
  }

  get stats() {
    return {
      conversations: this.conversations.size,
      parked: [...this.conversations.values()].filter((conv) => conv.turn?.pendingCalls.size > 0).length,
      live: [...this.conversations.values()].filter((conv) => conv.alive).length,
      activeRequests: this.activeRequests,
      lastUsed: this.lastUsed,
    }
  }

  isBusy() {
    if (this.activeRequests > 0) return true
    for (const conv of this.conversations.values()) {
      if (conv.turn?.pendingCalls.size > 0) return true
      if (conv.turn && !conv.turn.settled && !conv.turn.finished) return true
    }
    return false
  }

  #debugEnabled() {
    const fn = this.options.isDebug
    if (typeof fn === 'function') {
      try {
        return fn() === true
      } catch {
        return false
      }
    }
    return this.options.debug === true
  }

  // The child inherits MISTRAL_API_KEY. Anything it prints to stderr may echo
  // that key (a traceback, a debug dump), and both the debug log and the
  // ACP_CLOSED message are truncated, so redaction has to happen on the full
  // buffer before slicing. Short keys are left alone: redacting an 8-char test
  // placeholder everywhere would make ordinary words unreadable.
  #redact(text) {
    const value = String(text ?? '')
    const secret = typeof this.apiKey === 'string' ? this.apiKey : ''
    if (secret.length < 8) return value
    return value.split(secret).join('[redacted]')
  }

  async dispose() {
    clearInterval(this.sweeper)
    unregisterLive(this)
    for (const conv of [...this.conversations.values()]) this.#reset(conv)
    this.conversations.clear()
    await this.#mapWrites
    await this.bridge.close().catch(() => undefined)
  }

  // Wait for the queued session-map writes to reach the disk. Teardown and
  // the tests use this so a read right after a settled turn sees the entry.
  async syncSessionMap() {
    await this.#mapWrites
  }

  /**
   * The provider's fetch. `/chat/completions` is answered locally from ACP;
   * anything else is refused, because the direct control plane has its own
   * transport in the plugin.
   */
  async fetch(url, init = {}) {
    this.lastUsed = Date.now()
    const target = typeof url === 'string' ? url : url?.url
    if (!/\/chat\/completions(?:\?|$)/i.test(String(target))) {
      throw new AcpError(`ACP provider only serves /chat/completions, not ${target}`, 'BAD_REQUEST', 404)
    }
    const signal = init.signal
    const headers = new Headers(init.headers ?? {})
    let body = init.body
    if (body && typeof body === 'object' && typeof body.getReader === 'function') {
      body = await new Response(body).text()
    }
    const request = parseChatBody(decodeBody(body))
    return this.#chat(request, headers, signal)
  }

  async #chat(request, headers, signal) {
    if (!this.apiKey) throw new AcpError('Not signed in', 'AUTH', 401)
    // The account's own current model outranks the built-in default: on a
    // Free/Pro plan the default is a model the plan does not include, and a
    // request without a model must not open with a turn it knows will fail.
    const model = request.model
      || this.options.defaultModel
      || (await this.#preferredModel())
      || 'mistral-medium-latest'
    if (
      (request.temperature !== undefined || request.maxTokens !== undefined)
      && this.#debugEnabled()
      && !this.warnedSampling
    ) {
      this.warnedSampling = true
      this.log?.('debug', 'vibe-acp does not accept temperature/max_tokens from Chat Completions; those fields are ignored.')
    }
      const spec = resolveModelSpec(model)
      const levels = this.offeredThinking.get(model) ?? spec.thinkingLevels
      // The host's explicit effort picker rides a header; it outranks a
      // client's body default. "none" is the UI spelling of "off".
      let headerEffort = String(headers.get('x-magpie-effort') || '').trim().toLowerCase()
      if (headerEffort === 'none') headerEffort = 'off'
      const effort = resolveEffort(headerEffort || request.effort, levels)
    const split = splitSystem(request.messages)
    const key = this.#conversationKey(headers, split.system, split.messages, request.tools)
    const release = await this.#acquire(key, signal)
    let conv
    try {
      conv = this.conversations.get(key)
      if (!conv) {
        conv = new Conversation(key, randomBytes(6).toString('hex'))
        this.conversations.set(key, conv)
      }
      conv.lastUsed = Date.now()

      // Session identity is (system, model): a new system prompt or another
      // model needs a differently-shaped child. Tools and effort are session
      // state a capable child can change in place, so they are compared
      // separately below instead of reshaping the fingerprint.
      const fingerprint = createHash('sha256').update(JSON.stringify({
        system: split.system,
        model,
      })).digest('hex')

      if (conv.turn?.pendingCalls.size > 0) {
        // A parked turn can only resume on the exact toolset it was issued
        // with: a different tool list needs a fresh child with a new catalog.
        const toolsChanged = JSON.stringify(conv.tools ?? [])
          !== JSON.stringify(Array.isArray(request.tools) ? request.tools : [])
        const same = conv.fingerprint === fingerprint && conv.alive && conv.sessionId && !toolsChanged
        if (same && historyPrefixIntact(conv.knownDigests, split.messages) && this.#deliverToolResults(conv, split.messages)) {
          conv.prevDigests = conv.knownDigests
          conv.knownDigests = split.messages.map(digestMessage)
          return await this.#response(conv, conv.turn, request, { signal, release })
        }
        this.#reset(conv)
      } else if (conv.turn) {
        this.#abandonTurn(conv, conv.turn, 'Superseded by a newer request')
      }

      if (conv.alive && conv.activePrompt) {
        try {
          const settleMs = Number(this.options.cancelSettleMs) > 0
            ? Number(this.options.cancelSettleMs)
            : DEFAULT_CANCEL_SETTLE_MS
          await waitFor(conv.activePrompt, settleMs, signal)
        } catch (error) {
          if (signal?.aborted || error?.code === 'ABORTED') throw error
          // Child did not finish unwinding the cancelled turn in time; recycle rather than overlap prompts.
          this.#reset(conv)
        }
      }

      // A child that advertises session/close and a thinking option can swap
      // its toolset or retune its effort without a respawn; without those
      // capabilities the v0.2.7 reshape-on-change behaviour stands.
      const canMutate = Boolean(
        conv.alive
        && conv.sessionId
        && conv.fingerprint === fingerprint
        && conv.capabilities?.sessionCapabilities?.close
        && this.#thinkingOptionOffered(conv)
      )
      const toolsChanged = JSON.stringify(conv.tools ?? [])
        !== JSON.stringify(Array.isArray(request.tools) ? request.tools : [])
      const effortChanged = conv.effort !== effort
      let swappedTools = false
      if (canMutate) {
        throwIfAborted(signal)
        if (toolsChanged) {
          await this.#swapTools(conv, Array.isArray(request.tools) ? request.tools : [], effort, signal)
          swappedTools = true
        } else if (effortChanged) {
          await this.#setEffort(conv, effort, signal)
        }
      }

      // A swapped session is brand new: replay the whole conversation into it.
      let plan = swappedTools
        ? { softRebuild: true, ...trailingSplit(split.messages) }
        : this.#planPrompt(conv, fingerprint, split.messages)
      if (!swappedTools && !plan.rebuild && !canMutate && (toolsChanged || effortChanged)) {
        plan = { rebuild: true, ...trailingSplit(split.messages) }
      }
      if (plan.rebuild || !conv.alive) {
        this.#reset(conv)
        // #open may resume the persisted session instead of creating one; a
        // resume continues where the old session left off, everything else
        // replays the whole transcript from scratch.
        const reloaded = await this.#open(conv, {
          model,
          effort,
          levels,
          tools: request.tools,
          messages: split.messages,
          fingerprint,
          signal,
        })
        if (reloaded) {
          plan = this.#planPrompt(conv, fingerprint, split.messages)
        } else {
          plan = { rebuild: true, ...trailingSplit(split.messages) }
          conv.fingerprint = fingerprint
        }
      }

      if (plan.softRebuild) {
        conv.fingerprint = fingerprint
      }

      let blocks
      if (plan.rebuild || plan.softRebuild) {
        const replayText = plan.softRebuild
          ? `${SOFT_REPLAY_NOTE}\n\n${buildReplayText({ system: split.system, tools: request.tools, serverName: conv.serverName, history: plan.history, input: plan.input, toolChoice: request.toolChoice, maxBytes: conv.maxReplayBytes ?? this.maxReplayBytes })}`
          : buildReplayText({ system: split.system, tools: request.tools, serverName: conv.serverName, history: plan.history, input: plan.input, toolChoice: request.toolChoice, maxBytes: conv.maxReplayBytes ?? this.maxReplayBytes })
        const replayImages = spec.supportsImages ? promptImages(plan.input) : []
        // Refuse an over-budget image set before it reaches the child: the
        // gateway can strip history images and retry, but it cannot recover
        // from images we dropped on the way in.
        checkImageBudget(replayImages, {
          maxImages: this.maxImages,
          maxImageBytes: this.maxImageBytes,
          textBytes: Buffer.byteLength(replayText, 'utf8'),
          maxTotalBytes: conv.maxTotalBytes ?? this.maxTotalBytes,
        })
        blocks = [{ type: 'text', text: replayText }, ...replayImages]
      } else {
        blocks = toPromptBlocks(plan.input, {
          supportsImages: spec.supportsImages,
          maxBytes: conv.maxReplayBytes ?? this.maxReplayBytes,
          maxImages: this.maxImages,
          maxImageBytes: this.maxImageBytes,
          maxTotalBytes: conv.maxTotalBytes ?? this.maxTotalBytes,
          toolChoice: request.toolChoice,
          tools: request.tools,
          serverName: conv.serverName,
        })
      }

      conv.prevDigests = conv.knownDigests
      conv.knownDigests = split.messages.map(digestMessage)
      conv.turn = undefined
      const turn = new Turn(conv.tag, ++conv.generation)
      conv.turn = turn
      this.#prompt(conv, turn, blocks)
      return await this.#response(conv, turn, request, { signal, release, awaitFirst: true })
    } catch (error) {
      release()
      if (conv) {
        if (this.#isFatal(error)) {
          this.#reset(conv)
          if (this.conversations.get(key) === conv && !conv.alive && !conv.turn) {
            this.conversations.delete(key)
          }
        } else {
          this.#abandonTurn(conv, conv.turn, 'The request failed; the session stays warm for a retry.')
        }
      }
      throw mapError(error)
    }
  }

  #conversationKey(headers, system, messages, tools) {
    const session = headers.get('x-session-id') || headers.get('x-affinity')
    const lane = Array.isArray(tools) && tools.length > 0 ? 'tools' : 'plain'
    if (session) return `s:${session}:${lane}`
    const firstUser = messages.find((message) => message?.role === 'user')
    return `h:${createHash('sha256').update(`${system}\n${textOf(firstUser?.content)}`).digest('hex').slice(0, 24)}:${lane}`
  }

  // vibe-acp reports session-lifetime cumulative token totals in `_meta` and
  // `PromptResponse.usage`, but the OpenAI contract needs the tokens spent by
  // this single request. Convert the cumulative snapshot into a per-turn
  // delta against the conversation baseline (reset with the child) while
  // staying compatible with non-cumulative/fixed mock reporters.
  #takeTurnUsage(conv, turn, rawUsage) {
    const prev = conv.reportedUsage
    const source = rawUsage ?? turn?.usage
    const norm = {
      inputTokens: Number(source?.inputTokens ?? source?.promptTokens ?? 0) || 0,
      outputTokens: Number(source?.outputTokens ?? source?.completionTokens ?? 0) || 0,
      cachedReadTokens: Number(source?.cachedReadTokens ?? source?.cachedTokens ?? 0) || 0,
    }
    const steps = typeof turn?.steps === 'number'
      ? turn.steps
      : (typeof source?.steps === 'number' ? source.steps : undefined)
    if (norm.inputTokens === 0 && norm.outputTokens === 0 && norm.cachedReadTokens === 0) {
      if (typeof turn?.contextTokens === 'number' && turn.contextTokens > 0) {
        return { inputTokens: turn.contextTokens, outputTokens: 0, cachedReadTokens: 0 }
      }
      return undefined
    }
    const nonMonotonic = norm.inputTokens < prev.inputTokens
      || norm.outputTokens < prev.outputTokens
      || norm.cachedReadTokens < prev.cachedReadTokens
    if (nonMonotonic) {
      conv.reportedUsage = { ...norm, steps: typeof steps === 'number' ? steps : prev.steps }
      return norm
    }
    const stepSignal = typeof steps === 'number'
      && typeof prev.steps === 'number'
      && prev.steps >= 0
      && steps > prev.steps
    const increased = norm.inputTokens > prev.inputTokens
      || norm.outputTokens > prev.outputTokens
      || norm.cachedReadTokens > prev.cachedReadTokens
      || stepSignal
    if (increased) {
      const delta = {
        inputTokens: Math.max(0, norm.inputTokens - prev.inputTokens),
        outputTokens: Math.max(0, norm.outputTokens - prev.outputTokens),
        cachedReadTokens: Math.max(0, norm.cachedReadTokens - prev.cachedReadTokens),
      }
      conv.reportedUsage = { ...norm, steps: typeof steps === 'number' ? steps : prev.steps }
      return delta
    }
    // Totals did not advance. In a confirmed cumulative session (we have seen
    // a step counter) this turn simply spent nothing, so report a zero delta
    // instead of echoing the previous turn's totals. Fixed mock reporters that
    // never emit a step signal keep echoing their constant value.
    if (typeof prev.steps === 'number' && prev.steps >= 0) {
      return { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 }
    }
    return norm
  }

  async #acquire(key, signal) {
    const previous = this.mutexes.get(key) ?? Promise.resolve()
    let release
    const current = new Promise((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current, () => current)
    this.mutexes.set(key, tail)
    tail.then(() => {
      if (this.mutexes.get(key) === tail) this.mutexes.delete(key)
    })
    let released = false
    const releaseOnce = () => {
      if (released) return
      released = true
      release()
    }
    try {
      await waitFor(previous, 60_000, signal)
    } catch (error) {
      // Unblock anyone queued behind this waiter so a timeout or abort never deadlocks the key.
      releaseOnce()
      throw error
    }
    this.activeRequests += 1
    let counted = true
    return () => {
      if (counted) {
        counted = false
        this.activeRequests = Math.max(0, this.activeRequests - 1)
      }
      releaseOnce()
    }
  }

  #planPrompt(conv, fingerprint, messages) {
    const reusable = Boolean(
      conv.alive
      && conv.sessionId
      && conv.fingerprint === fingerprint
      && historyPrefixIntact(conv.knownDigests, messages),
    )
    if (reusable) {
      let rest = messages.slice(conv.knownDigests.length)
      while (rest.length > 0 && rest[0]?.role === 'assistant') rest = rest.slice(1)
      if (rest.length > 0 && rest.some((message) => message?.role === 'user' || message?.role === 'developer' || message?.role === 'system')) {
        return { rebuild: false, input: rest.filter((message) => message?.role === 'user' || message?.role === 'developer' || message?.role === 'system') }
      }
    }
    if (conv.alive && conv.sessionId && conv.fingerprint === fingerprint) {
      return { softRebuild: true, ...trailingSplit(messages) }
    }
    return { rebuild: true, ...trailingSplit(messages) }
  }

  async #open(conv, { model, effort, levels, tools, messages, fingerprint, signal }) {
    throwIfAborted(signal)
    const maxSessions = Number(this.options.maxSessions) > 0 ? Number(this.options.maxSessions) : DEFAULT_MAX_SESSIONS
    if (this.#liveCount() >= maxSessions && !this.#evictIdle()) {
      throw new AcpError('Too many live Vibe ACP sessions; close one before opening another.', 'MAX_SESSIONS', 503)
    }
    conv.opening = true
    conv.lastCompactionAt = 0
    let binary
    let spawnError = null
    try {
      await this.bridge.start()
      throwIfAborted(signal)
      // W-6: implicit copies below the floor are skipped, so a machine that
      // also holds an old vibe-acp never launches the copy that cannot serve
      // the catalog. An explicit path is still honoured, only warned about.
      const picked = pickVibeAcp(this.options.vibeAcpPath)
      binary = picked.binary
      if (!picked.meetsFloor && picked.version && !this.warnedOldAcp) {
        this.warnedOldAcp = true
        this.log?.('warn', `vibe-acp ${picked.version} is older than ${VIBE_ACP_MIN_VERSION}; the model catalog may be off and models will fail with "Unknown model"`)
      }
      const root = mkdtempSync(join(tmpdir(), 'magpie-vibe-acp-'))
      conv.runnerDir = root
      const vibeHome = join(root, 'vibe_home')
      const workDir = join(root, 'work')
      mkdirSync(workDir, { recursive: true })
      mkdirSync(this.sessionsDir, { recursive: true })
      conv.workDir = workDir
      conv.vibeHome = vibeHome

      const serverName = this.serverName
      const tenantKey = randomBytes(12).toString('hex')
      const secret = this.bridge.mountSession(tenantKey)
      conv.serverName = serverName
      conv.tenantKey = tenantKey
      conv.tools = tools

      const { spec } = prepareVibeHome({
        vibeHome,
        model,
        effort,
        thinkingLevels: levels,
        serverName,
        sessionsDir: this.sessionsDir,
        baseUrl: this.options.baseUrl,
        sourceHome: this.options.sourceVibeHome,
      })
      // W-2: the replay cap follows this conversation's window. prepareVibeHome
      // already resolved the spec for the TOML, so reuse it instead of parsing
      // the model id a second time.
      conv.maxReplayBytes = replayBudgetOf(spec.maxContextLength, this.configuredMaxReplayBytes)
      conv.maxTotalBytes = this.configuredMaxTotalBytes > 0
        ? this.configuredMaxTotalBytes
        : conv.maxReplayBytes + this.maxImageBytes + 64 * 1024

      const env = buildChildEnv({
        vibeHome,
        apiKey: this.apiKey,
        proxyUrl: this.options.proxyUrl,
        noProxy: this.options.noProxy,
        resolved: this.options.resolvedProxy,
      })

      const args = Array.isArray(this.options.vibeAcpArgs) ? this.options.vibeAcpArgs.map(String) : []
      const launch = cmdShimArgv(binary, args)
      throwIfAborted(signal)
      const child = spawn(launch.file, launch.argv, {
        cwd: workDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      })
      conv.child = child

      let stderr = ''
      child.stderr?.setEncoding?.('utf8')
      child.stderr?.on('data', (value) => {
        const chunk = String(value)
        stderr = (stderr + chunk).slice(-8_192)
        // A compaction line is only a diagnostic hint for a nearby disconnect,
        // never proof of causation, so we just remember when it was seen.
        if (/compaction/i.test(chunk)) conv.lastCompactionAt = Date.now()
        if (this.#debugEnabled()) {
          this.log?.('debug', `vibe-acp stderr: ${this.#redact(stderr).slice(-400)}`)
        }
      })

      const peer = new JsonRpcPeer(child.stdout, child.stdin, {
        onNotification: (method, params) => {
          if (method === 'session/update') {
            const update = params?.update
            // Vibe restates its options whenever they change (a catalog that
            // landed, another profile), a turn running or not.
            if (
              update?.sessionUpdate === 'config_option_update'
              && Array.isArray(update.configOptions)
              && (!params?.sessionId || params.sessionId === conv.sessionId)
            ) {
              this.#noteConfigOptions(conv, update.configOptions)
            }
            // session/load replays the whole history before the first prompt
            // of a recycled conversation; there is no turn yet, so a one-shot
            // harvester captures the replay's cumulative usage_update to seed
            // the per-turn baseline.
            if (update?.sessionUpdate === 'usage_update' && typeof conv.loadHarvest === 'function') {
              conv.loadHarvest(update)
            }
            if (conv.turn) conv.turn.onUpdate(update)
          }
        },
        onRequest: (method, params) => this.#permission(conv, method, params),
        onClose: (error) => {
          conv.alive = false
          if (conv.turn && !conv.turn.settled) {
            conv.turn.fail(new AcpError(
              `${error.message}${stderr ? `: ${this.#redact(stderr).slice(-300).trim()}` : ''}`,
              'ACP_CLOSED',
              502,
            ))
          }
        },
      })
      conv.peer = peer
      child.once('error', (error) => {
        spawnError = error
        peer.close(error)
      })

      const initialized = await peer.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'magpie', title: 'Magpie', version: '0.1.0' },
      }, { signal, timeoutMs: 20_000 })
      conv.capabilities = initialized?.agentCapabilities && typeof initialized.agentCapabilities === 'object'
        ? initialized.agentCapabilities
        : undefined
      conv.model = model
      conv.effort = effort
      // The child's spawn-time TOML effort is what every session it later
      // creates inherits; a swap retunes against this baseline, not against
      // the last request's effort, which may have been tuned in place.
      conv.spawnEffort = effort
      // A recycled bridge knows which persisted session this conversation
      // used; resuming it keeps the prefix cache warm without a full replay.
      const reloaded = await this.#loadPersistedSession(conv, {
        workDir,
        tools,
        effort,
        messages,
        fingerprint,
        secret,
        signal,
      })
      if (reloaded) {
        conv.alive = true
        scheduleOrphanRunnerCleanup()
        return true
      }
      const created = await peer.request('session/new', {
        cwd: workDir,
        mcpServers: tools.length > 0 ? [{
          type: 'http',
          name: serverName,
          url: `${this.bridge.url}/${tenantKey}`,
          headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
        }] : [],
      }, { signal, timeoutMs: 25_000 })
      if (typeof created?.sessionId !== 'string' || !created.sessionId) {
        throw new AcpError('vibe-acp session/new returned no sessionId', 'PROVIDER_ERROR', 502)
      }
      conv.sessionId = created.sessionId
      this.#noteConfigOptions(conv, created.configOptions)
      // A session created before the account catalog lands offers no thinking
      // option at all; a modern child gets a bounded window to catch up
      // before the curated table silently stands in for it.
      await this.#waitForCatalogOptions(conv, vibeHome, signal)
      conv.alive = true
      scheduleOrphanRunnerCleanup()
      return false
    } catch (error) {
      this.#reset(conv)
      if (spawnError && (spawnError.code === 'ENOENT' || spawnError.code === 'EACCES')) {
        throw new AcpError(
          `vibe-acp executable "${binary}" could not be started (${spawnError.code}). Install the Mistral Vibe CLI (uv tool install --python 3.14 mistral-vibe) or configure options.vibeAcpPath.`,
          'CLI_NOT_FOUND',
          500,
        )
      }
      throw error
    } finally {
      conv.opening = false
    }
  }

  #prompt(conv, turn, blocks) {
    const peer = conv.peer
    const sessionId = conv.sessionId
    const pending = peer.request('session/prompt', { sessionId, prompt: blocks }).then(
      (result) => turn.done(result),
      (error) => turn.fail(error),
    ).finally(() => {
      if (conv.activePrompt === pending) conv.activePrompt = undefined
    })
    conv.activePrompt = pending
  }

  // A session's configOptions are the ground truth for what this child really
  // offers: the thinking levels it accepts and the models it can run. Cache the
  // levels per model, and persist the model list per key so /models and the
  // next session use the observed truth instead of the curated table.
  #noteConfigOptions(conv, options) {
    if (!Array.isArray(options)) return
    conv.configOptions = options
    const thinking = options.find((option) => option?.id === 'thinking')
    const levels = (Array.isArray(thinking?.options) ? thinking.options : [])
      .map((option) => (typeof option?.value === 'string' ? option.value.trim().toLowerCase() : ''))
      .filter(Boolean)
    if (levels.length > 0 && conv.model) this.offeredThinking.set(conv.model, levels)
    const catalog = options.find((option) => option?.id === 'model')
    if (catalog) this.#noteOfferedModels(catalog, conv, levels)
  }

  // A model this child does not list fails on the first prompt with "Unknown
  // model". The account's plan decides that list, so it is the only honest
  // source for /models. The signature is frozen here, at collection time: the
  // list the host saw when this session opened is what this answer can be
  // trusted against. An empty signature (no list computed yet) stays untrusted.
  #noteOfferedModels(option, conv, levels) {
    const values = (Array.isArray(option?.options) ? option.options : [])
      .map((entry) => (typeof entry?.value === 'string' ? entry.value.trim() : ''))
      .filter(Boolean)
    if (values.length === 0) return
    const models = {}
    for (const value of values) models[value] = {}
    const current = String(option?.currentValue ?? '').trim()
    if (conv?.model && models[conv.model] && levels.length > 0) models[conv.model] = { thinking: levels }
    const snapshot = {
      catalogSig: this.#catalogSignature(),
      collectedAt: new Date().toISOString(),
      preferred: values.includes(current) ? current : values[0],
      models,
    }
    this.offeredSnapshot = snapshot
    this.offeredSnapshotMtime = -1
    this.#queueOfferedWrite(snapshot)
  }

  #catalogSignature() {
    const read = this.options.catalogSignature
    if (typeof read !== 'function') return ''
    try {
      return String(read() ?? '')
    } catch {
      return ''
    }
  }

  // Writes are chained: two sessions settling at once must not interleave a
  // half-written file. Failures stay silent — this list is what the account
  // can run, not something a conversation should fail over.
  #queueOfferedWrite(snapshot) {
    const body = `${JSON.stringify(snapshot, null, 2)}\n`
    this.offeredWrites = this.offeredWrites
      .then(async () => {
        await mkdir(dirname(this.offeredPath), { recursive: true })
        await writeFile(this.offeredPath, body, 'utf8')
      })
      .catch(() => {})
  }

  // What the account can run, read back from disk once no child is alive to
  // ask. Cached on mtime, and on the in-memory snapshot while this process is
  // the one that wrote it.
  async #offeredSnapshotNow() {
    if (this.offeredSnapshot && this.offeredSnapshotMtime === -1) return this.offeredSnapshot
    try {
      const info = await stat(this.offeredPath)
      if (this.offeredSnapshot && this.offeredSnapshotMtime === info.mtimeMs) return this.offeredSnapshot
      this.offeredSnapshot = readOfferedModels(this.offeredPath)
      this.offeredSnapshotMtime = info.mtimeMs
      return this.offeredSnapshot
    } catch {
      return this.offeredSnapshot
    }
  }

  // The model a request without one should use: the account's own current
  // choice, as long as the catalog still lists it. An entry that fell out of
  // the list is not evidence that the model runs.
  async #preferredModel() {
    const snapshot = await this.#offeredSnapshotNow()
    const preferred = String(snapshot?.preferred ?? '').trim()
    if (!preferred) return ''
    const models = snapshot?.models
    if (!models || typeof models !== 'object' || !(preferred in models)) return ''
    return preferred
  }

  #thinkingOptionOffered(conv) {
    if (!Array.isArray(conv.configOptions)) return false
    const thinking = conv.configOptions.find((option) => option?.id === 'thinking')
    return Array.isArray(thinking?.options) && thinking.options.length > 0
  }

  // An empty level list is the child's definitive answer too: there is no
  // catalog to wait for behind it, and nothing that a retune could reach.
  #thinkingOptionDefinitive(conv) {
    return Array.isArray(conv.configOptions)
      && conv.configOptions.some((option) => option?.id === 'thinking' && Array.isArray(option.options))
  }

  // vibe-acp downloads the account's model catalog a few seconds after its
  // first session/new; a session created before that lands offers no thinking
  // option at all. A modern child pushes the real configOptions once the
  // catalog arrives, so it gets a bounded window here to catch up before the
  // curated table silently stands in. The levels themselves only ever come
  // from configOptions; the catalog file on disk is just an auxiliary
  // early-exit signal, and a timeout neither fails nor retries the request.
  async #waitForCatalogOptions(conv, vibeHome, signal) {
    if (this.#thinkingOptionDefinitive(conv)) return
    // Older children never push a thinking option, so waiting would only add
    // latency to every fresh conversation.
    if (!conv.capabilities?.sessionCapabilities) return
    const deadline = Date.now() + this.#catalogWaitMs()
    while (Date.now() < deadline) {
      if (this.#thinkingOptionDefinitive(conv)) return
      if (await this.#catalogOnDisk(vibeHome)) return
      throwIfAborted(signal)
      await delay(Math.min(250, Math.max(1, deadline - Date.now())))
    }
  }

  #catalogWaitMs() {
    const configured = Number(this.options.catalogWaitMs)
    return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_CATALOG_WAIT_MS
  }

  async #catalogOnDisk(vibeHome) {
    try {
      const entries = JSON.parse(await readFile(join(vibeHome, 'model_catalog_cache.json'), 'utf8'))
      return Boolean(entries?.[this.catalogKey]?.payload)
    } catch {
      return false
    }
  }

  // Tools ride along as MCP servers, so a new toolset needs a new session —
  // but not a new child. Close and reopen in place on the warm child; the
  // caller then replays the full history into the replacement session.
  async #swapTools(conv, tools, effort, signal) {
    const peer = conv.peer
    const previousSession = conv.sessionId
    const previousTenant = conv.tenantKey
    try {
      throwIfAborted(signal)
      try {
        await peer.request('session/close', { sessionId: previousSession }, { signal, timeoutMs: 10_000 })
      } catch (error) {
        if (signal?.aborted || error?.code === 'ABORTED') throw error
        // The old session is being replaced either way; a close failure must
        // not block the replacement.
      }
      if (previousTenant) this.bridge.revokeSession(previousTenant)
      conv.tenantKey = undefined
      const tenantKey = randomBytes(12).toString('hex')
      const secret = this.bridge.mountSession(tenantKey)
      const created = await peer.request('session/new', {
        cwd: conv.workDir,
        mcpServers: tools.length > 0 ? [{
          type: 'http',
          name: conv.serverName,
          url: `${this.bridge.url}/${tenantKey}`,
          headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
        }] : [],
      }, { signal, timeoutMs: 25_000 })
      if (typeof created?.sessionId !== 'string' || !created.sessionId) {
        throw new AcpError('vibe-acp session/new returned no sessionId', 'PROVIDER_ERROR', 502)
      }
      conv.tenantKey = tenantKey
      conv.sessionId = created.sessionId
      conv.tools = tools
      // The replacement session bills from zero again, exactly like a reset.
      conv.reportedUsage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, steps: -1 }
      this.#noteConfigOptions(conv, created.configOptions)
      // The replacement session was created before the account catalog could
      // land on a cold child; give it the same bounded catch-up window as a
      // fresh conversation, so a missing thinking option here never silences
      // the retune below.
      await this.#waitForCatalogOptions(conv, conv.vibeHome, signal)
      // The new session inherits the spawn-time thinking level, so a request
      // that changed tools and effort together still needs the retune here.
      if (conv.spawnEffort !== effort && this.#thinkingOptionOffered(conv)) {
        await this.#setEffort(conv, effort, signal)
      }
    } catch (error) {
      // The conversation is half-swapped and cannot keep serving on this
      // child; tear it down so the failure path rebuilds cleanly.
      this.#reset(conv)
      throw error
    }
  }

  // Thinking is a session-level option in newer children; retune it in place
  // so the warm session and its prefix cache survive an effort change.
  async #setEffort(conv, effort, signal) {
    const response = await conv.peer.request('session/set_config_option', {
      sessionId: conv.sessionId,
      configId: 'thinking',
      value: effort,
    }, { signal, timeoutMs: 10_000 })
    if (Array.isArray(response?.configOptions)) this.#noteConfigOptions(conv, response.configOptions)
    conv.effort = effort
  }

  // ---- persisted session map -------------------------------------------------
  // A recycled bridge (idle TTL, LRU, 401) loses every in-memory sessionId,
  // so the next request used to replay the whole transcript — which a long one
  // cannot even fit into the replay budget. vibe-acp keeps the sessions on
  // disk, so a per-key map of conversationKey -> { sessionId, fingerprint,
  // digests } lets the replacement child resume with session/load. The client
  // transcript stays authoritative: a mismatched prefix or fingerprint falls
  // back to a full rebuild, exactly like today.

  #rememberSession(conv) {
    if (!conv.sessionId || !Array.isArray(conv.knownDigests) || !conv.fingerprint) return
    const entry = {
      sessionId: conv.sessionId,
      fingerprint: conv.fingerprint,
      digests: conv.knownDigests,
      updatedAt: Date.now(),
    }
    this.#queueMapWrite((map) => {
      map[conv.key] = entry
    })
  }

  #forgetSession(key) {
    this.#queueMapWrite((map) => {
      delete map[key]
    })
  }

  #queueMapWrite(mutate) {
    // One bridge serves many conversationKeys at once, so a plain
    // read-modify-rename could drop a concurrent entry. Writes serialize on a
    // per-bridge queue and re-read the file inside it; a failed write only
    // logs — it must never block or fail the chat it settles.
    this.#mapWrites = this.#mapWrites.then(async () => {
      try {
        const map = await this.#readSessionMap()
        mutate(map)
        await this.#writeSessionMap(this.#pruneSessionMap(map))
      } catch (error) {
        this.log?.('debug', `session map write failed: ${error?.message ?? String(error)}`)
      }
    })
    return this.#mapWrites
  }

  async #readSessionMap() {
    try {
      const raw = await readFile(this.mapPath, 'utf8')
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.log?.('debug', `session map read failed: ${error?.message ?? String(error)}`)
      }
      return {}
    }
  }

  async #writeSessionMap(map) {
    mkdirSync(dirname(this.mapPath), { recursive: true })
    const staging = `${this.mapPath}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(staging, `${JSON.stringify(map)}\n`, 'utf8')
    await rename(staging, this.mapPath)
  }

  #pruneSessionMap(map) {
    const days = this.#sessionRetentionDays()
    if (!(days > 0)) return map
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1_000
    for (const [key, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== 'object' || typeof entry.updatedAt !== 'number' || entry.updatedAt < cutoff) {
        delete map[key]
      }
    }
    return map
  }

  async #mapEntry(key) {
    await this.#mapWrites
    const entry = (await this.#readSessionMap())[key]
    if (!entry || typeof entry !== 'object') return undefined
    if (typeof entry.sessionId !== 'string' || !entry.sessionId) return undefined
    if (typeof entry.fingerprint !== 'string' || !entry.fingerprint) return undefined
    if (!Array.isArray(entry.digests) || entry.digests.some((digest) => typeof digest !== 'string')) return undefined
    return entry
  }

  // Only a matching prefix of the client transcript may resume, and only when
  // what is new is plain user input. A tool-call turn hanging on the old
  // session, an edited or compacted history, or a duplicate with nothing new
  // cannot be served by session/load and rebuilds instead.
  #loadDelta(entry, messages) {
    if (!historyPrefixIntact(entry.digests, messages)) return undefined
    let rest = messages.slice(entry.digests.length)
    while (rest.length > 0 && rest[0]?.role === 'assistant') rest = rest.slice(1)
    if (rest.length === 0) return undefined
    if (rest.some((message) => message?.role !== 'user' && message?.role !== 'developer')) return undefined
    return rest
  }

  #isSessionNotFound(error) {
    const rpc = error?.rpc
    if (!rpc) return false
    // vibe 3.2.3 reports an ended session under its own code; older children
    // surface the same condition as an invalid request carrying the session id.
    if (rpc.code === -31013) return true
    if (rpc.code !== -32602) return false
    const data = rpc.data && typeof rpc.data === 'object' ? rpc.data : undefined
    if (data && typeof data.session_id === 'string') return true
    return /session not found/i.test(String(rpc.message ?? ''))
  }

  async #loadPersistedSession(conv, { workDir, tools, effort, messages, fingerprint, secret, signal }) {
    if (conv.capabilities?.loadSession !== true) return false
    if (conv.sessionId) return false
    const entry = await this.#mapEntry(conv.key)
    if (!entry || entry.fingerprint !== fingerprint) return false
    if (!this.#loadDelta(entry, messages)) return false
    let lastMeta
    conv.loadHarvest = (update) => {
      const meta = update?._meta
      if (meta && typeof meta === 'object') lastMeta = meta
    }
    let loaded
    try {
      loaded = await conv.peer.request('session/load', {
        cwd: workDir,
        sessionId: entry.sessionId,
        mcpServers: tools.length > 0 ? [{
          type: 'http',
          name: conv.serverName,
          url: `${this.bridge.url}/${conv.tenantKey}`,
          headers: [{ name: 'Authorization', value: `Bearer ${secret}` }],
        }] : [],
      }, { signal, timeoutMs: 25_000 })
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORTED') throw error
      if (this.#isSessionNotFound(error)) {
        // The session file is gone (retention sweep, another account); drop
        // the stale mapping so later requests stop trying to resume it.
        this.#forgetSession(conv.key)
      }
      this.log?.('debug', `session/load fell back to a fresh session: ${error?.message ?? String(error)}`)
      return false
    } finally {
      conv.loadHarvest = undefined
    }
    // session/load replays the whole history into its cumulative totals; the
    // last usage_update of the replay is the baseline the next turn diffs
    // against. Without it a zero baseline would bill the entire loaded
    // history as this one turn's prompt tokens.
    const base = {
      inputTokens: Number(lastMeta?.promptTokens),
      outputTokens: Number(lastMeta?.completionTokens),
      cachedReadTokens: Number(lastMeta?.cachedTokens),
      steps: Number(lastMeta?.steps),
    }
    const usable = loaded && typeof loaded === 'object'
      && [base.inputTokens, base.outputTokens, base.cachedReadTokens, base.steps]
        .every((value) => Number.isFinite(value) && value >= 0)
    if (!usable) {
      this.log?.('debug', 'session/load reported no cumulative usage; falling back to a fresh session')
      return false
    }
    // The retune runs before the resume commits. A session that vanished
    // between the load and the retune is forgotten and rebuilt by this same
    // request on the warm child, instead of pinning a dead sessionId on the
    // conversation for the next request to trip over.
    conv.sessionId = entry.sessionId
    this.#noteConfigOptions(conv, loaded?.configOptions)
    // A recycled child may not have its catalog yet either; wait for the
    // thinking option before the retune below judges whether one exists.
    await this.#waitForCatalogOptions(conv, conv.vibeHome, signal)
    // The persisted session may still carry the thinking level it was saved
    // with; whether a resume re-applies the child's spawn-time default
    // instead is not observable from here. One idempotent retune keeps the
    // resumed session honest with this request's effort either way, and a
    // retune failure must not discard the loaded session — the effort only
    // drifts until the next swap or retune, exactly like the pre-fix path.
    if (this.#thinkingOptionOffered(conv)) {
      try {
        await this.#setEffort(conv, effort, signal)
      } catch (error) {
        if (signal?.aborted || error?.code === 'ABORTED') throw error
        if (this.#isSessionNotFound(error)) {
          // The child and its connection are fine; only the session is gone,
          // so no reset — just drop the stale mapping and rebuild here.
          this.#forgetSession(conv.key)
          conv.sessionId = undefined
          this.log?.('debug', `session/load retune found the session gone; rebuilding: ${error?.message ?? String(error)}`)
          return false
        }
        this.log?.('debug', `session/load effort retune skipped: ${error?.message ?? String(error)}`)
      }
    }
    conv.knownDigests = entry.digests
    conv.fingerprint = fingerprint
    conv.reportedUsage = base
    this.log?.('debug', `resumed persisted Vibe session ${conv.tag} via session/load`)
    return true
  }

  // Only transport-level breakage makes the child unusable. Upstream and
  // client-side conditions (499/429/402/timeouts) leave the child alive so a
  // retry resumes on the warm session instead of cold-starting a new child.
  #isFatal(error) {
    const mapped = error instanceof AcpError ? error : mapError(error)
    if (mapped.code === 'ACP_CLOSED') return true
    switch (mapped.code) {
      case 'ABORTED':
      case 'TIMEOUT':
      case 'RATE_LIMIT':
      case 'QUOTA':
      case 'AUTH':
      case 'AUTH_OR_QUOTA':
      case 'REFUSAL':
      case 'EMPTY_RESPONSE':
      case 'MAX_SESSIONS':
      case 'BAD_REQUEST':
      case 'REPLAY_OVERFLOW':
      case 'IMAGE_BUDGET_EXCEEDED':
        return false
      default:
        return true
    }
  }

  // Drop a turn without killing the child: parked calls get errors, the child
  // is asked to stop generating, and the digest cursor rolls back so a retry
  // re-prompts the live session instead of rebuilding from scratch.
  #abandonTurn(conv, turn, reason) {
    if (!conv || !turn || conv.turn !== turn) return
    turn.abandon(reason)
    if (!turn.settled) {
      try {
        if (conv.sessionId && conv.peer && !conv.peer.isClosed) {
          conv.peer.notify('session/cancel', { sessionId: conv.sessionId })
        }
      } catch {
        // best effort
      }
    }
    conv.turn = undefined
    conv.knownDigests = conv.prevDigests
  }

  #permission(conv, method, params) {
    if (method !== 'session/request_permission') {
      const error = new Error(`Unsupported ACP client request: ${method}`)
      error.code = -32601
      throw error
    }
    const options = Array.isArray(params?.options) ? params.options : []
    const toolCall = params?.toolCall ?? {}
    const name = String(toolCall._meta?.toolName ?? toolCall.name ?? toolCall.title ?? '')
    const group = conv.serverName ? vibeGroupName(conv.serverName) : ''
    const allowed = name === 'run_typescript'
      || name === 'search_tool_functions'
      || (conv.serverName && name.startsWith(`${conv.serverName}_`))
      || (group && (name.includes(group) || String(toolCall.title ?? '').includes(group)))
    const allow = options.find((option) => option?.kind === 'allow_once' || option?.optionId === 'allow_once')
      ?? options.find((option) => option?.kind === 'allow_always')
    if (allowed && allow?.optionId) return { outcome: { outcome: 'selected', optionId: allow.optionId } }
    const reject = options.find((option) => option?.kind === 'reject_once' || option?.optionId === 'reject_once')
      ?? options.find((option) => String(option?.kind ?? '').startsWith('reject'))
    return reject?.optionId
      ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  #listTools(tenantKey) {
    const conv = [...this.conversations.values()].find((item) => item.tenantKey === tenantKey)
    if (!conv) return []
    const tools = (conv.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters,
    }))
    tools.push({
      name: AWAIT_TOOL,
      description: 'Wait for a Magpie tool call that returned a [MAGPIE_RELAY] notice.',
      inputSchema: {
        type: 'object',
        properties: { call_id: { type: 'string' } },
        required: ['call_id'],
      },
    })
    return tools
  }

  async #callTool({ tenantKey, name, arguments: args, signal }) {
    const conv = [...this.conversations.values()].find((item) => item.tenantKey === tenantKey)
    const turn = conv?.turn
    if (!conv || !turn || turn.finished || turn.settled || turn.aborted) {
      return { content: [{ type: 'text', text: 'The Magpie turn is no longer active.' }], isError: true }
    }

    let call
    if (name === AWAIT_TOOL) {
      const id = typeof args?.call_id === 'string' ? args.call_id : ''
      call = turn.calls.get(id)
      if (!call) return { content: [{ type: 'text', text: `Unknown call_id "${id}".` }], isError: true }
    } else {
      if (!(conv.tools ?? []).some((tool) => tool.name === name)) {
        return { content: [{ type: 'text', text: `Unknown Magpie tool "${name}".` }], isError: true }
      }
      call = turn.park(name, args)
    }

    const relayMs = Number(this.options.relayAfterMs) > 0 ? Number(this.options.relayAfterMs) : DEFAULT_RELAY_MS
    const outcome = await Promise.race([
      call.result.promise.then((result) => ({ kind: 'result', result })),
      delay(relayMs).then(() => ({ kind: 'relay' })),
    ])
    if (outcome.kind === 'result') return outcome.result
    if (signal?.aborted) return { content: [{ type: 'text', text: 'Tool call aborted.' }], isError: true }
    const group = vibeGroupName(conv.serverName)
    return {
      content: [{
        type: 'text',
        text: `[MAGPIE_RELAY] Tool "${call.name}" (call_id: "${call.id}") is still executing. Do NOT call "${call.name}" again. Immediately call \`await tools.${group}.${AWAIT_TOOL}({ call_id: "${call.id}" })\` to wait for its result.`,
      }],
      isError: false,
    }
  }

  #deliverToolResults(conv, messages) {
    const pending = conv.turn.pendingCalls
    if (pending.size === 0) return false
    const trailing = []
    for (let i = messages.length - 1; i >= 0 && messages[i]?.role === 'tool'; i -= 1) trailing.unshift(messages[i])
    if (trailing.length === 0) return false
    const byId = new Map(trailing.map((message) => [message.tool_call_id, message]))
    for (const id of pending.keys()) {
      if (!byId.has(id)) return false
    }
    for (const [id, call] of pending) {
      const message = byId.get(id)
      pending.delete(id)
      const text = clampToolText(textOf(message.content) || 'OK')
      const images = imageParts(message.content)
      call.result.resolve({
        content: [{ type: 'text', text }, ...images],
        isError: message.is_error === true || message.isError === true,
      })
    }
    return true
  }

  async #response(conv, turn, request, { signal, release, awaitFirst = false }) {
    const id = `chatcmpl-${randomBytes(12).toString('hex')}`
    // conv.model is set in #open before any turn exists, so the literal is only
    // a shape guard here (normal path: unreachable).
    const model = request.model || conv.model || 'mistral-medium-latest'
    if (awaitFirst) {
      const first = await this.#nextEvent(turn, signal, this.#firstOutputMs())
      if (first.kind === 'error') {
        release()
        if (this.#isFatal(first.error)) this.#reset(conv)
        else this.#abandonTurn(conv, turn, 'The request failed; the session stays warm for a retry.')
        throw mapError(first.error)
      }
      if (first.kind === 'done' && !turn.produced) {
        release()
        this.#abandonTurn(conv, turn, 'The ACP turn ended without output')
        throw new AcpError('Mistral Vibe ACP ended the turn without output', 'EMPTY_RESPONSE', 502)
      }
      if (!request.stream) {
        const collected = await this.#collect(conv, turn, first, signal)
        release()
        if (collected.error) {
          if (this.#isFatal(collected.error)) this.#reset(conv)
          else this.#abandonTurn(conv, turn, 'The request failed; the session stays warm for a retry.')
          throw mapError(collected.error)
        }
        if (collected.park) {
          conv.turn = turn
          return jsonResponse(completion({
            id,
            model,
            text: collected.text,
            reasoning: collected.reasoning,
            toolCalls: collected.toolCalls,
            finishReason: 'tool_calls',
            usage: usageOf(collected.usage),
          }))
        }
        conv.turn = undefined
        return jsonResponse(completion({
          id,
          model,
          text: collected.text,
          reasoning: collected.reasoning,
          finishReason: 'stop',
          usage: usageOf(collected.usage),
        }))
      }
      return new Response(this.#stream(turn, first, { id, model, signal, release, conv, onFinish: () => {
        if (conv.turn === turn && !turn.pendingCalls.size) conv.turn = undefined
        conv.lastUsed = Date.now()
        this.lastUsed = Date.now()
      } }), {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        },
      })
    }
    if (!request.stream) {
      const collected = await this.#collect(conv, turn, undefined, signal)
      release()
      if (collected.error) {
        if (this.#isFatal(collected.error)) this.#reset(conv)
        else this.#abandonTurn(conv, turn, 'The request failed; the session stays warm for a retry.')
        throw mapError(collected.error)
      }
      if (collected.park) {
        conv.turn = turn
        return jsonResponse(completion({
          id,
          model,
          text: collected.text,
          reasoning: collected.reasoning,
          toolCalls: collected.toolCalls,
          finishReason: 'tool_calls',
          usage: usageOf(collected.usage),
        }))
      }
      conv.turn = undefined
      return jsonResponse(completion({
        id,
        model,
        text: collected.text,
        reasoning: collected.reasoning,
        finishReason: 'stop',
        usage: usageOf(collected.usage),
      }))
    }
    return new Response(this.#stream(turn, undefined, { id, model, signal, release, conv, onFinish: () => {
      if (conv.turn === turn && !turn.pendingCalls.size) conv.turn = undefined
      conv.lastUsed = Date.now()
      this.lastUsed = Date.now()
    } }), {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  }

  #firstOutputMs() {
    return Number(this.options.firstOutputMs) > 0 ? Number(this.options.firstOutputMs) : DEFAULT_FIRST_OUTPUT_MS
  }

  #idleMs() {
    return Number(this.options.idleMs) > 0 ? Number(this.options.idleMs) : 300_000
  }

  async #nextEvent(turn, signal, timeoutMs = this.#firstOutputMs()) {
    const ready = await turn.events.wait(signal, timeoutMs)
    if (!ready) {
      if (signal?.aborted || turn.aborted) throw new AcpError('Request aborted', 'ABORTED', 499)
      throw new AcpError('Vibe ACP did not answer in time', 'TIMEOUT', 504)
    }
    return turn.events.shift()
  }

  #stream(turn, first, { id, model, signal, release, conv, onFinish }) {
    const encoder = new TextEncoder()
    const iterator = this.#chunks(turn, first, { id, model, signal, release, onFinish, conv })
    // Pass-through counters for the attribution log: never buffer, just tally
    // what the client already received before the stream broke.
    let bytesOut = 0
    let chunks = 0
    return new ReadableStream({
      pull: async (controller) => {
        // A live consumer is the only clock this read loop has. Refresh on
        // every pull and on every delivered chunk so a long but healthy stream
        // never looks like an abandoned turn.
        turn.lastProgressAt = Date.now()
        conv.lastUsed = turn.lastProgressAt
        try {
          const { value, done } = await iterator.next()
          if (done) {
            controller.close()
          } else {
            turn.lastProgressAt = Date.now()
            conv.lastUsed = turn.lastProgressAt
            const frame = encoder.encode(value)
            bytesOut += frame.byteLength
            chunks += 1
            controller.enqueue(frame)
          }
        } catch (error) {
          const mapped = mapError(error)
          this.#logStreamFailure(turn, conv, error, { signal, bytesOut, chunks })
          controller.error(mapped)
        }
      },
      cancel: (reason) => {
        this.#abandonTurn(conv, turn, reason instanceof Error ? reason.message : 'Client closed the stream')
        Promise.resolve(iterator.return?.()).catch(() => {})
        release()
        onFinish?.()
      },
    })
  }

  // One structured warn per failed ACP stream so a mid-reply disconnect can be
  // attributed without guessing from the client's error text. A caller cancel
  // is not an upstream failure and is skipped; the detail stays diagnostic only
  // and never changes control flow.
  #logStreamFailure(turn, conv, error, { signal, bytesOut, chunks }) {
    if (signal?.aborted) return
    const mapped = error instanceof AcpError ? error : mapError(error)
    if (mapped.code === 'ABORTED') return
    const phase = turn.produced ? 'streaming' : 'before-first-chunk'
    const elapsedMs = Math.max(0, Date.now() - Number(turn.startedAt || Date.now()))
    const firstChunkMs = turn.producedAt ? Math.max(0, turn.producedAt - Number(turn.startedAt || turn.producedAt)) : 'none'
    const fatal = this.#isFatal(error)
    const compactionNearby = conv.lastCompactionAt
      ? Date.now() - conv.lastCompactionAt <= 5 * 60 * 1_000
      : false
    this.log?.('warn', [
      'acp stream failed',
      'route=acp',
      `phase=${phase}`,
      `elapsed=${elapsedMs}ms`,
      `bytes=${bytesOut}`,
      `chunks=${chunks}`,
      `firstChunkMs=${firstChunkMs}`,
      `code=${mapped.code ?? 'PROVIDER_ERROR'}`,
      `kind=${this.#streamFailureKind(mapped)}`,
      `fatal=${fatal}`,
      `compactionNearby=${compactionNearby}`,
    ].join(' '))
  }

  #streamFailureKind(mapped) {
    const code = String(mapped?.code ?? '')
    if (code === 'TIMEOUT') return 'timeout'
    if (code === 'CONTEXT_WINDOW') return 'context-window'
    if (code === 'ACP_CLOSED') return 'child-closed'
    const message = String(mapped?.message ?? '')
    if (/disconnect|socket|ECONNRESET|connection (?:was )?(?:closed|lost|reset)|broken pipe|without sending a response/i.test(message)) {
      return 'upstream-disconnect'
    }
    return code ? code.toLowerCase() : 'error'
  }

  async *#chunks(turn, first, { id, model, signal, release, onFinish, conv }) {
    const emit = function* (delta) {
      yield sse(chunk({ id, model, delta }))
    }
    yield* emit({ role: 'assistant', content: '' })
    let event = first
    let timeoutMs = this.#firstOutputMs()
    try {
      for (;;) {
        if (!event) event = await this.#nextEvent(turn, signal, timeoutMs)
        timeoutMs = this.#idleMs()
        if (event.kind === 'text') {
          yield* emit({ content: event.text })
        } else if (event.kind === 'thought') {
          yield* emit({ reasoning_content: event.text })
        } else if (event.kind === 'park') {
          const batch = [event.call]
          while (await turn.events.wait(signal, PARK_SETTLE_MS)) {
            const next = turn.events.peek()
            if (next?.kind !== 'park') break
            turn.events.shift()
            batch.push(next.call)
          }
          for (let index = 0; index < batch.length; index += 1) {
            const call = batch[index]
            turn.issue(call)
            yield sse(chunk({
              id,
              model,
              delta: {
                tool_calls: [{
                  index,
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.argumentsJson },
                }],
              },
            }))
          }
          yield sse(chunk({
            id,
            model,
            delta: {},
            finishReason: 'tool_calls',
            usage: usageOf(this.#takeTurnUsage(conv, turn, turn.usage)),
          }))
          yield 'data: [DONE]\n\n'
          return
        } else if (event.kind === 'done') {
          turn.finished = true
          this.#rememberSession(conv)
          const reason = event.result?.stopReason ?? 'end_turn'
          const finalUsage = this.#takeTurnUsage(
            conv,
            turn,
            mergeUsage(turn.usage, event.result?.usage),
          )
          const finishReason = reason === 'max_tokens' ? 'length' : 'stop'
          yield sse(chunk({ id, model, delta: {}, finishReason, usage: usageOf(finalUsage) }))
          yield 'data: [DONE]\n\n'
          return
        } else if (event.kind === 'error') {
          throw event.error
        }
        event = undefined
      }
    } catch (error) {
      if (this.#isFatal(error)) this.#reset(conv)
      else this.#abandonTurn(conv, turn, 'The stream failed; the session stays warm for a retry.')
      throw error
    } finally {
      release()
      onFinish?.()
    }
  }

  async #collect(conv, turn, first, signal) {
    let text = ''
    let reasoning = ''
    const toolCalls = []
    let event = first
    let usage
    let timeoutMs = this.#firstOutputMs()
    for (;;) {
      if (!event) event = await this.#nextEvent(turn, signal, timeoutMs)
      timeoutMs = this.#idleMs()
      if (event.kind === 'text') text += event.text
      else if (event.kind === 'thought') reasoning += event.text
      else if (event.kind === 'park') {
        const batch = [event.call]
        while (await turn.events.wait(signal, PARK_SETTLE_MS)) {
          const next = turn.events.peek()
          if (next?.kind !== 'park') break
          turn.events.shift()
          batch.push(next.call)
        }
        for (const call of batch) {
          turn.issue(call)
          toolCalls.push(call)
        }
        return { text, reasoning, toolCalls, park: true, usage: this.#takeTurnUsage(conv, turn, turn.usage) }
      } else if (event.kind === 'done') {
        turn.finished = true
        this.#rememberSession(conv)
        usage = this.#takeTurnUsage(conv, turn, mergeUsage(turn.usage, event.result?.usage))
        return { text, reasoning, toolCalls, park: false, usage }
      } else if (event.kind === 'error') {
        return { error: event.error }
      }
      event = undefined
    }
  }

  #reset(conv) {
    conv.turn?.abandon('The ACP session was reset.')
    conv.turn = undefined
    conv.loadHarvest = undefined
    conv.activePrompt = undefined
    conv.vibeHome = undefined
    conv.alive = false
    conv.opening = false
    if (conv.tenantKey) {
      this.bridge.revokeSession(conv.tenantKey)
      conv.tenantKey = undefined
    }
    const peer = conv.peer
    conv.peer = undefined
    const child = conv.child
    conv.child = undefined
    try {
      if (conv.sessionId && peer && !peer.isClosed) peer.notify('session/cancel', { sessionId: conv.sessionId })
    } catch {
      // best effort
    }
    peer?.close(new Error('ACP session reset'))
    // Force-kill: this is a teardown, and removeRunnerDir() below runs right
    // after. A graceful SIGTERM leaves the child holding its runner dir for up
    // to the 2s SIGKILL fallback (a Windows handle-release race); forcing the
    // tree down first releases the handles so the temp dir is really removed.
    killTree(child, { force: true })
    conv.sessionId = undefined
    conv.serverName = undefined
    conv.workDir = undefined
    conv.fingerprint = undefined
    conv.knownDigests = undefined
    conv.prevDigests = undefined
    conv.reportedUsage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, steps: -1 }
    conv.tools = []
    // W-2: the budget is derived per child, so a reset drops it and the next
    // #open re-derives it from the spec it actually launches.
    conv.maxReplayBytes = undefined
    conv.maxTotalBytes = undefined
    if (conv.runnerDir) {
      removeRunnerDir(conv.runnerDir)
      conv.runnerDir = undefined
    }
  }

  #sweep() {
    const ttl = Number(this.options.sessionTtlMs) > 0 ? Number(this.options.sessionTtlMs) : DEFAULT_SESSION_TTL_MS
    const parkedTtl = Number(this.options.parkedTtlMs) > 0 ? Number(this.options.parkedTtlMs) : DEFAULT_PARKED_TTL_MS
    const now = Date.now()
    for (const [key, conv] of this.conversations) {
      // A client that disconnected without the abort reaching the bridge
      // freezes the turn's consumer loop: nobody pulls the stream, so the
      // first-output/idle timeouts inside the generator never fire. Reclaim
      // such turns by age instead of skipping them forever.
      if (this.#isOrphan(conv, now)) {
        this.#reset(conv)
        this.conversations.delete(key)
        continue
      }
      if (conv.turn?.pendingCalls.size > 0) {
        if (now - this.#parkedSince(conv) <= parkedTtl) continue
        this.#reclaimParked(conv, 'expired', now)
        this.conversations.delete(key)
        continue
      }
      if (conv.turn && !conv.turn.settled && !conv.turn.finished) continue
      if (now - conv.lastUsed > ttl) {
        this.#reset(conv)
        this.conversations.delete(key)
      }
    }
    this.#maybePruneSessions()
  }

  #orphanMs() {
    return Number(this.options.orphanTurnMs) > 0 ? Number(this.options.orphanTurnMs) : DEFAULT_ORPHAN_TURN_MS
  }

  // An orphaned turn: not settled and not finished (parked calls go through
  // the parkedTtl path instead), with both the turn age and the conversation
  // idle time past orphanTurnMs. A live round trip refreshes lastUsed and
  // consumes the turn on every request, so this only matches conversations
  // whose client is gone (disconnect with the abort never delivered).
  #isOrphan(conv, now) {
    const turn = conv.turn
    if (!turn || turn.pendingCalls.size > 0) return false
    if (turn.settled || turn.finished) return false
    // A produced turn is judged by the user's orphan budget; its live pull
    // clock is what keeps a streaming turn alive. A turn still waiting for its
    // first token gets the first-output budget plus a small grace, so the
    // sweeper cannot fire just before the in-generator watchdog would have
    // reported the real timeout.
    const limit = turn.produced
      ? this.#orphanMs()
      : Math.max(this.#orphanMs(), this.#firstOutputMs() + 60_000)
    const last = Math.max(Number(turn.lastProgressAt) || 0, Number(conv.lastUsed) || 0)
    return now - last > limit
  }

  #maybePruneSessions() {
    if (this.pruneInFlight) return
    const now = Date.now()
    if (now - this.lastPrune < 60 * 60 * 1_000) return
    this.lastPrune = now
    this.pruneInFlight = true
    const days = this.#sessionRetentionDays()
    const maxEntriesRaw = this.options.maxSavedSessions === undefined
      || this.options.maxSavedSessions === null
      || (typeof this.options.maxSavedSessions === 'string' && this.options.maxSavedSessions.trim() === '')
      ? 200
      : Number(this.options.maxSavedSessions)
    const maxEntries = Number.isFinite(maxEntriesRaw) || maxEntriesRaw === Infinity ? maxEntriesRaw : 200
    const maxAgeMs = days > 0 ? days * 24 * 60 * 60 * 1_000 : 0
    pruneSessionsDir(this.sessionsDir, { maxAgeMs, maxEntries, logger: this.log })
      .catch(() => undefined)
      .finally(() => {
        this.pruneInFlight = false
      })
  }

  #sessionRetentionDays() {
    const raw = this.options.sessionRetentionDays
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return 30
    const value = Number(raw)
    return Number.isFinite(value) || value === Infinity ? value : 30
  }

  #liveCount() {
    let count = 0
    for (const conv of this.conversations.values()) if (conv.alive || conv.opening) count += 1
    return count
  }

  #parkedSince(conv) {
    return conv.turn?.parkedAt || conv.lastUsed
  }

  #reclaimParked(conv, why, now = Date.now()) {
    const tools = [...conv.turn.pendingCalls.values()].map((call) => call.name).join(',')
    const age = Math.round((now - this.#parkedSince(conv)) / 1000)
    this.log?.('warn', `Vibe ACP session ${conv.tag} ${why} after waiting ${age}s for client tool results (${tools}); the child was recycled`)
    this.#reset(conv)
  }

  // Prefer the least recently used idle session. When every live session is
  // parked on client tools, recycle the one parked longest, but only past the
  // grace period, so a client that is still running its tools keeps its child.
  #evictIdle() {
    const grace = Number(this.options.parkedEvictAfterMs) > 0 ? Number(this.options.parkedEvictAfterMs) : DEFAULT_PARKED_EVICT_MS
    const now = Date.now()
    let best
    let parked
    for (const conv of this.conversations.values()) {
      if (!conv.alive) continue
      if (conv.turn?.pendingCalls.size > 0) {
        const since = this.#parkedSince(conv)
        if (now - since >= grace && (!parked || since < this.#parkedSince(parked))) parked = conv
        continue
      }
      // A busy-but-orphaned session may also be evicted; otherwise a full
      // bridge of frozen turns can never free a slot.
      if (conv.turn && !conv.turn.settled && !conv.turn.finished) {
        if (!this.#isOrphan(conv, now)) continue
        if (!best || conv.lastUsed < best.lastUsed) best = conv
        continue
      }
      if (!best || conv.lastUsed < best.lastUsed) best = conv
    }
    if (best) {
      this.#reset(best)
      return true
    }
    if (parked) {
      this.#reclaimParked(parked, 'evicted', now)
      return true
    }
    return false
  }
}

export function createAcpBridge(options) {
  return new AcpBridge(options)
}

export { AcpError }
