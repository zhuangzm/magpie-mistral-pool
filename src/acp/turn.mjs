// The state a single conversation moves through: its turn queue, the parked
// tool calls, and the cumulative-usage bookkeeping that keeps a turn's
// prompt_tokens honest. Also the error mapping every ACP failure crosses on its
// way out, so a status code is decided in one place.

import { randomBytes } from 'node:crypto'

export const DEFAULT_FIRST_OUTPUT_MS = 720_000
export const DEFAULT_SESSION_TTL_MS = 10 * 60 * 1_000
// Client-side tool calls may never return after a cancellation or a new
// conversation key. Give fresh calls time to finish without pinning a child
// forever when the client has abandoned the conversation.
export const DEFAULT_PARKED_TTL_MS = 30 * 60 * 1_000
export const DEFAULT_PARKED_EVICT_MS = 5 * 60 * 1_000
export const DEFAULT_SWEEP_MS = 60_000
// When the client disconnects and the abort never reaches the bridge, the
// unsettled turn's consumer loop is frozen (nobody pulls the stream), so the
// first-output/idle timeouts inside the generator never fire and the session
// pins its child forever. Past this age such a turn is treated as orphaned and
// reclaimed by the sweeper / evictor.
export const DEFAULT_ORPHAN_TURN_MS = 10 * 60 * 1_000
export const DEFAULT_RELAY_MS = 45_000
export const DEFAULT_CANCEL_SETTLE_MS = 5_000
export const DEFAULT_MAX_SESSIONS = 8
// vibe-acp downloads the account's model catalog a few seconds after its
// first session/new; this matches its own fetch timeout
// (MODEL_CATALOG_FETCH_TIMEOUT_S), so waiting longer than the child would
// is pointless.
export const DEFAULT_CATALOG_WAIT_MS = 15_000
const MAX_TOOL_TEXT_BYTES = 256 * 1024
export const PARK_SETTLE_MS = 150
export const AWAIT_TOOL = 'magpie_await_result'
export const SOFT_REPLAY_NOTE = '<magpie_note>\nThe client rewrote this conversation history (context compaction). The transcript below is the full authoritative history for this session.\n</magpie_note>'

export class AcpError extends Error {
  constructor(message, code = 'PROVIDER_ERROR', status = 500, data = undefined) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.status = status
    if (data !== undefined) this.data = data
  }
}

export class Queue {
  constructor() {
    this.items = []
    this.waiters = []
    this.closed = false
  }

  push(item) {
    this.items.push(item)
    this.waiters.shift()?.(true)
  }

  shift() {
    return this.items.shift()
  }

  peek() {
    return this.items[0]
  }

  close() {
    this.closed = true
    const waiters = this.waiters
    this.waiters = []
    for (const wake of waiters) wake(false)
  }

  async wait(signal, timeoutMs) {
    if (this.closed) return false
    if (this.items.length > 0) return true
    if (signal?.aborted) return false
    return new Promise((resolve) => {
      let done = false
      let timer
      const settle = (ok) => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        const index = this.waiters.indexOf(wake)
        if (index >= 0) this.waiters.splice(index, 1)
        resolve(ok)
      }
      const wake = (ok) => settle(ok)
      const onAbort = () => settle(false)
      this.waiters.push(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs > 0) {
        timer = setTimeout(() => settle(false), timeoutMs)
        timer.unref?.()
      }
    })
  }
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw new AcpError('Request aborted', 'ABORTED', 499)
}

export async function waitFor(promise, timeoutMs, signal) {
  let timer
  let onAbort
  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AcpError('Timed out waiting for the conversation lock', 'TIMEOUT', 503)), timeoutMs)
        timer.unref?.()
        onAbort = () => reject(new AcpError('Request aborted', 'ABORTED', 499))
        signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

export class Turn {
  constructor(tag, generation) {
    this.tag = tag
    this.generation = generation
    this.events = new Queue()
    this.calls = new Map()
    this.pendingCalls = new Map()
    this.parkedAt = 0
    this.finished = false
    this.settled = false
    this.produced = false
    // Time of the first real content/thought chunk (not the synthetic role
    // chunk), so a stream-failure log can report a meaningful first-output
    // latency. 0 until the agent produces something.
    this.producedAt = 0
    this.usage = undefined
    this.contextTokens = undefined
    this.steps = undefined
    this.aborted = false
    // Orphan detection needs two clocks: when the turn opened, and when it
    // last made visible progress. A live stream can outlive startedAt, so the
    // sweeper must not treat age alone as abandonment.
    this.startedAt = Date.now()
    this.lastProgressAt = this.startedAt
  }

  park(name, args) {
    const call = {
      id: `call_${randomBytes(12).toString('hex')}`,
      name,
      argumentsJson: JSON.stringify(args ?? {}),
      result: deferred(),
    }
    this.calls.set(call.id, call)
    this.events.push({ kind: 'park', call })
    return call
  }

  issue(call) {
    this.pendingCalls.set(call.id, call)
    this.parkedAt = Date.now()
    this.lastProgressAt = this.parkedAt
  }

  onUpdate(update) {
    if (!update || typeof update !== 'object') return
    this.lastProgressAt = Date.now()
    const kind = update.sessionUpdate
    if (kind === 'usage_update') {
      const meta = update._meta && typeof update._meta === 'object' ? update._meta : {}
      const used = Number(update.used)
      if (Number.isFinite(used) && used >= 0) this.contextTokens = used
      if (typeof meta.promptTokens === 'number' || typeof meta.completionTokens === 'number') {
        this.usage = {
          inputTokens: Math.max(Number(this.usage?.inputTokens ?? 0), Number(meta.promptTokens ?? 0)),
          outputTokens: Math.max(Number(this.usage?.outputTokens ?? 0), Number(meta.completionTokens ?? 0)),
          cachedReadTokens: Math.max(Number(this.usage?.cachedReadTokens ?? 0), Number(meta.cachedTokens ?? 0)),
        }
      }
      if (typeof meta.steps === 'number' && Number.isFinite(meta.steps)) {
        this.steps = Math.max(this.steps ?? 0, meta.steps)
      }
      return
    }
    const text = update.content?.type === 'text' ? String(update.content.text ?? '') : ''
    if (!text) return
    if (kind === 'agent_message_chunk') {
      this.produced = true
      if (!this.producedAt) this.producedAt = Date.now()
      this.events.push({ kind: 'text', text })
    } else if (kind === 'agent_thought_chunk') {
      this.produced = true
      if (!this.producedAt) this.producedAt = Date.now()
      this.events.push({ kind: 'thought', text })
    }
  }

  done(result) {
    this.settled = true
    this.lastProgressAt = Date.now()
    this.events.push({ kind: 'done', result })
  }

  fail(error) {
    this.settled = true
    this.lastProgressAt = Date.now()
    this.events.push({ kind: 'error', error })
  }

  abandon(reason) {
    this.aborted = true
    this.lastProgressAt = Date.now()
    this.events.close()
    for (const call of this.calls.values()) {
      call.result.resolve({ content: [{ type: 'text', text: reason }], isError: true })
    }
    this.pendingCalls.clear()
  }
}

export class Conversation {
  constructor(key, tag) {
    this.key = key
    this.tag = tag
    this.child = undefined
    this.peer = undefined
    this.sessionId = undefined
    this.serverName = undefined
    this.tenantKey = undefined
    this.runnerDir = undefined
    this.workDir = undefined
    this.model = undefined
    this.effort = undefined
    this.capabilities = undefined
    this.configOptions = undefined
    this.fingerprint = undefined
    this.knownDigests = undefined
    this.prevDigests = undefined
    this.tools = []
    this.turn = undefined
    this.activePrompt = undefined
    this.loadHarvest = undefined
    this.reportedUsage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, steps: -1 }
    this.generation = 0
    this.lastUsed = Date.now()
    this.alive = false
    this.opening = false
  }
}

export function mapError(error) {
  if (error instanceof AcpError) return error
  if (error?.code === 'REPLAY_OVERFLOW') return new AcpError(error.message, 'REPLAY_OVERFLOW', 413)
  if (error?.code === 'IMAGE_BUDGET_EXCEEDED') return new AcpError(error.message, 'IMAGE_BUDGET_EXCEEDED', 413)
  if (error?.code === 'CLI_NOT_FOUND') return new AcpError(String(error.message ?? error), 'CLI_NOT_FOUND', 500)
  if (
    error?.code === 'ENOENT'
    || error?.code === 'EACCES'
    || error?.cause?.code === 'ENOENT'
    || error?.cause?.code === 'EACCES'
  ) {
    return new AcpError(String(error.message ?? error), 'CLI_NOT_FOUND', 500)
  }
  const rpc = error?.rpc
  const code = Number(rpc?.code)
  const message = String(rpc?.message ?? error?.message ?? error ?? 'Mistral Vibe ACP failed')
  if (code === -32000) return new AcpError(message, 'AUTH_OR_QUOTA', 402)
  if (code === -31001) {
    // vibe-acp 3.2.x reports both a spent allowance and a per-model payment
    // refusal as -31001; only the allowance carries data.reason. The model
    // payload is what tells a model denial apart from an empty pool.
    const data = rpc?.data && typeof rpc.data === 'object' ? rpc.data : undefined
    if (data?.reason === 'usage_limit') return new AcpError(message, 'USAGE_LIMIT', 402, data)
    return new AcpError(message, 'RATE_LIMIT', 429)
  }
  // vibe 3.2.3 says it directly: this account's plan does not include the
  // model. Upstream deliberately avoids -31001 so it cannot be mistaken for a
  // spent allowance; the payload carries the model and the reason.
  if (code === -31012) return new AcpError(message, 'MODEL_REQUIRES_UPGRADE', 403, rpc?.data)
  if (code === -31004) return new AcpError(message, 'CONTEXT_WINDOW', 400)
  if (code === -31005) return new AcpError(message, 'REFUSAL', 400)
  // -32602 is anonymous on the wire: upstream uses it both for a vanished
  // session (data.session_id) and for a model the child does not know. Only
  // the model-shaped one is the caller's mistake and belongs at 400; a lost
  // session keeps falling through to the load/retune path that owns it.
  if (code === -32602 && !rpc?.data?.session_id && /\bmodel\b|unknown\s+model/i.test(message)) {
    return new AcpError(message, 'MODEL_UNAVAILABLE', 400, rpc?.data)
  }
  if (/\b402\b|billing|budget exhausted|insufficient|quota|credit/i.test(message)) return new AcpError(message, 'QUOTA', 402)
  if (/\b401\b|\b403\b|unauthor|invalid.*key/i.test(message)) return new AcpError(message, 'AUTH', 401)
  if (/\b429\b|rate.?limit/i.test(message)) return new AcpError(message, 'RATE_LIMIT', 429)
  return new AcpError(message, 'PROVIDER_ERROR', 500)
}

export function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

export function clampToolText(text) {
  const value = String(text ?? '')
  const bytes = Buffer.byteLength(value, 'utf8')
  if (bytes <= MAX_TOOL_TEXT_BYTES) return value
  let end = Math.min(value.length, MAX_TOOL_TEXT_BYTES)
  let kept = Buffer.byteLength(value.slice(0, end), 'utf8')
  while (end > 0 && kept > MAX_TOOL_TEXT_BYTES) {
    const over = kept - MAX_TOOL_TEXT_BYTES
    end = Math.max(0, end - Math.max(1, Math.ceil(over / 3)))
    kept = Buffer.byteLength(value.slice(0, end), 'utf8')
  }
  return `${value.slice(0, end)}\n\n[truncated ${bytes - kept} bytes by Magpie ACP bridge]`
}
