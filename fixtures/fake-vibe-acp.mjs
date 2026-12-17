#!/usr/bin/env node
// Minimal scriptable ACP agent for the bridge tests. Speaks the same
// newline-delimited JSON-RPC and Streamable-HTTP MCP subset as vibe-acp.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

if (process.argv.includes('--version')) {
  process.stdout.write('vibe-acp 0.0.0\n')
  process.exit(0)
}

const stdin = process.stdin
const stdout = process.stdout
stdin.setEncoding('utf8')

let buffer = ''
let mcp = null
let promptSeq = 0
let requestSeq = 1
let slowSeq = 0
let cancelled = false
let sessionCount = 0
let currentThinking = null
const cumulative = { input: 0, output: 0, cached: 0, steps: 0 }
const pending = new Map()
const initDelayMs = Number(process.argv.find((arg) => arg.startsWith('--init-delay='))?.split('=')[1]) || 0
const thinkingFlag = process.argv.find((arg) => arg.startsWith('--thinking='))
const thinkingLevels = thinkingFlag
  ? thinkingFlag.split('=').slice(1).join('=').split(',').map((value) => value.trim()).filter(Boolean)
  : null
const fullCapabilities = process.argv.includes('--capabilities=full')
// --empty-thinking simulates a child that answers the thinking query with an
// option carrying no levels at all: present, definitive, but offering nothing
// that a retune could set.
const emptyThinking = process.argv.includes('--empty-thinking')
// --catalog-late=<ms> simulates the account catalog landing late: the session
// is created before it, so configOptions start empty and the real thinking
// levels only arrive as a config_option_update after the delay.
const catalogLateMs = Number(process.argv.find((arg) => arg.startsWith('--catalog-late='))?.split('=')[1]) || 0
// --offered-models=a,b,c makes session/new advertise the account's model list
// the way a real child does; --offered-preferred=<alias> is its currentValue.
const offeredModelsFlag = process.argv.find((arg) => arg.startsWith('--offered-models='))
const offeredModels = offeredModelsFlag
  ? offeredModelsFlag.split('=').slice(1).join('=').split(',').map((value) => value.trim()).filter(Boolean)
  : null
const offeredPreferredFlag = process.argv.find((arg) => arg.startsWith('--offered-preferred='))
const offeredPreferred = offeredPreferredFlag ? offeredPreferredFlag.split('=').slice(1).join('=').trim() : ''
const sessionStoreFlag = process.argv.find((arg) => arg.startsWith('--session-store='))
const sessionStorePath = sessionStoreFlag ? sessionStoreFlag.split('=').slice(1).join('=') : null
let loadedUsage = null
// --retune-not-found=<code> makes the first set_config_option after a
// successful session/load fail with that JSON-RPC error code, simulating a
// session that vanished between the load and the effort retune.
const retuneNotFoundFlag = process.argv.find((arg) => arg.startsWith('--retune-not-found='))
const retuneNotFoundCode = retuneNotFoundFlag ? Number(retuneNotFoundFlag.split('=')[1]) : 0
let loadedSessionId = null

function send(value) {
  stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`)
}

function notify(method, params) {
  send({ method, params })
}

function notifyUsage(contextTokens) {
  notify('session/update', {
    sessionId: 'fake-session',
    update: {
      sessionUpdate: 'usage_update',
      used: contextTokens,
      size: 1_048_576,
      _meta: {
        promptTokens: cumulative.input,
        completionTokens: cumulative.output,
        cachedTokens: cumulative.cached,
        steps: cumulative.steps,
      },
    },
  })
}

// session/load tests: which session ids a previous child persisted. Without
// a store path a load is always "not found" — the honest answer for a child
// that never persisted anything.
function readSessionStore() {
  if (!sessionStorePath) return { ids: [] }
  try {
    const parsed = JSON.parse(readFileSync(sessionStorePath, 'utf8'))
    return parsed && Array.isArray(parsed.ids) ? parsed : { ids: [] }
  } catch {
    return { ids: [] }
  }
}

function rememberSession(id, thinking) {
  if (!sessionStorePath || !id) return
  const store = readSessionStore()
  if (!store.ids.includes(id)) store.ids.push(id)
  store.thinking = { ...store.thinking, [id]: thinking }
  try {
    writeFileSync(sessionStorePath, JSON.stringify(store))
  } catch {
    // best effort
  }
}

// The spawn-time config carries the effort this child was started with; a
// session persisted here keeps that level until a retune changes it.
function tomlThinking() {
  try {
    const config = readFileSync(join(process.env.VIBE_HOME || '', 'config.toml'), 'utf8')
    return /thinking\s*=\s*"([^"]+)"/.exec(config)?.[1] ?? null
  } catch {
    return null
  }
}

function request(method, params) {
  const id = `fake_${requestSeq++}`
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    send({ id, method, params })
  })
}

async function mcpCall(name, args) {
  if (!mcp) throw new Error('no MCP server')
  const headers = { 'content-type': 'application/json' }
  for (const header of mcp.headers ?? []) headers[header.name] = header.value
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: requestSeq++,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const text = await response.text()
  let last
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    try {
      last = JSON.parse(line.slice(5).trim())
    } catch {
      // ignore keepalive/invalid frames
    }
  }
  return last?.result
}

function promptText(params) {
  return (params?.prompt ?? []).map((block) => (block?.type === 'text' ? block.text : `[${block?.type}]`)).join('\n')
}

async function prompt(rpcId, params) {
  const text = promptText(params)
  const turn = ++promptSeq
  if (text.includes('TRIGGER_STDERR')) {
    // Put the key so that it straddles the last-300-character cut: redaction
    // must happen on the full buffer, not after truncation.
    const key = String(process.env.MISTRAL_API_KEY ?? '')
    process.stderr.write(`${'x'.repeat(500)}${key}${'y'.repeat(296)}\n`)
    setTimeout(() => process.exit(1), 50)
    return
  }

  if (text.includes('TRIGGER_402')) {
    send({ id: rpcId, error: { code: -32000, message: 'Provider billing denied (HTTP 402): API budget exhausted' } })
    return
  }

  if (text.includes('TRIGGER_USAGE_LIMIT')) {
    // Mirrors vibe-acp 3.2.x: a spent allowance and a per-model payment refusal
    // share -31001; only the allowance carries data.reason.
    send({
      id: rpcId,
      error: {
        code: -31001,
        message: "You're out of Vibe allowance. It resets on the 1st of the month.",
        data: { provider: 'mistral', model: 'mistral-large-4-0', reason: 'usage_limit', resetAt: '2026-12-01T00:00:00Z' },
      },
    })
    return
  }

  if (text.includes('TRIGGER_CONTEXT_WINDOW')) {
    send({ id: rpcId, error: { code: -31004, message: 'Prompt exceeds the context window' } })
    return
  }

  if (text.includes('TRIGGER_STREAM')) {
    cancelled = false
    for (let index = 0; index < 30 && !cancelled; index += 1) {
      notify('session/update', {
        sessionId: 'fake-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `stream:${index} ` } },
      })
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    send({ id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 30 } } })
    return
  }

  if (text.includes('TRIGGER_DELAYED')) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late:first-token' } },
    })
    send({ id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 3 } } })
    return
  }

  if (text.includes('TRIGGER_MIDFAIL')) {
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial:' } },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Mirrors a real vibe-acp upstream drop surfacing as an internal error on
    // the in-flight session/prompt, after some output already streamed.
    send({ id: rpcId, error: { code: -32603, message: 'Server disconnected without sending a response.' } })
    return
  }

  if (text.includes('TRIGGER_SLOW')) {
    const slowTurn = ++slowSeq
    const ignoreCancel = text.includes('IGNORE_CANCEL')
    cancelled = false
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
    })
    if (slowTurn === 1) {
      const started = Date.now()
      while ((!cancelled || ignoreCancel) && Date.now() - started < 10_000) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      if (cancelled) {
        // Simulate real vibe-acp teardown latency after session/cancel so
        // immediate-retry tests exercise activePrompt settle-waiting.
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
    }
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `slow:turn=${turn}` } },
    })
    send({ id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 6 } } })
    return
  }

  if (text.includes('TRIGGER_PERMISSION')) {
    const options = [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
    ]
    const bash = await request('session/request_permission', {
      sessionId: 'fake-session',
      toolCall: { toolCallId: 'tc_bash', name: 'bash', _meta: { toolName: 'bash' } },
      options,
    })
    const ts = await request('session/request_permission', {
      sessionId: 'fake-session',
      toolCall: { toolCallId: 'tc_ts', name: 'run_typescript', _meta: { toolName: 'run_typescript' } },
      options,
    })
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `perm:${bash?.outcome?.optionId}/${ts?.outcome?.optionId}` } },
    })
    send({ id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } })
    return
  }

  if (text.includes('TRIGGER_TOOL')) {
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'calling tool' } },
    })
    notify('session/update', {
      sessionId: 'fake-session',
      update: {
        sessionUpdate: 'usage_update',
        used: 100,
        size: 1_048_576,
        _meta: { promptTokens: 100, completionTokens: 2, cachedTokens: 0 },
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    let result = await mcpCall('read', { path: 'hello.txt' })
    let value = result?.content?.[0]?.text ?? ''
    let relayed = false
    for (let hop = 0; hop < 4 && value.includes('[MAGPIE_RELAY]'); hop += 1) {
      const match = /call_id:\s*"([^"]+)"/.exec(value)
      if (!match) break
      relayed = true
      result = await mcpCall('magpie_await_result', { call_id: match[1] })
      value = result?.content?.[0]?.text ?? ''
    }
    notify('session/update', {
      sessionId: 'fake-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `${relayed ? 'relayed:' : 'tool:'}${value}` },
      },
    })
    send({ id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 15, cachedReadTokens: 20 } } })
    return
  }

  if (text.includes('TRIGGER_FLAT_USAGE')) {
    // Re-emit the current cumulative snapshot without advancing it.
    notifyUsage(40000)
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `cum-flat:turn=${turn}` } },
    })
    send({
      id: rpcId,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: cumulative.input, outputTokens: cumulative.output, cachedReadTokens: cumulative.cached },
      },
    })
    return
  }

  if (text.includes('TRIGGER_USAGE_320')) {
    // vibe-acp 3.2.0: streamed _meta stays session-cumulative, while the
    // PromptResponse.usage below is only this turn's delta.
    cumulative.input += 40000
    cumulative.output += 1000
    cumulative.cached += 35000
    cumulative.steps += 1
    notifyUsage(40000)
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `usage320:turn=${turn}` } },
    })
    send({
      id: rpcId,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 40000, outputTokens: 1000, cachedReadTokens: 35000 },
      },
    })
    return
  }

  if (text.includes('TRIGGER_LATE_RESULT')) {
    // vibe-acp 3.1.5: the last usage_update can lag the prompt result, so the
    // result carries the higher (still cumulative) final total.
    cumulative.input += 40000
    cumulative.output += 1000
    cumulative.cached += 35000
    cumulative.steps += 1
    notifyUsage(40000)
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `late:turn=${turn}` } },
    })
    send({
      id: rpcId,
      result: {
        stopReason: 'end_turn',
        usage: {
          inputTokens: cumulative.input + 500,
          outputTokens: cumulative.output + 100,
          cachedReadTokens: cumulative.cached + 200,
        },
      },
    })
    return
  }

  if (text.includes('TRIGGER_CUMULATIVE')) {
    // Mimic vibe-acp: _meta.promptTokens/cachedTokens and PromptResponse.usage
    // are session-lifetime cumulative totals, `used` is the live context size.
    cumulative.input += 40000
    cumulative.output += 1000
    cumulative.cached += 35000
    cumulative.steps += 1
    notifyUsage(40000)
    if (text.includes('CUMULATIVE_TOOL')) {
      const result = await mcpCall('read', { path: 'cum.txt' })
      const value = result?.content?.[0]?.text ?? ''
      cumulative.input += 20000
      cumulative.output += 500
      cumulative.cached += 18000
      cumulative.steps += 1
      notifyUsage(30000)
      notify('session/update', {
        sessionId: 'fake-session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `cum-tool:${value}` } },
      })
      send({
        id: rpcId,
        result: { stopReason: 'end_turn', usage: { inputTokens: cumulative.input, outputTokens: cumulative.output, cachedReadTokens: cumulative.cached } },
      })
      return
    }
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `cum:turn=${turn}` } },
    })
    send({
      id: rpcId,
      result: { stopReason: 'end_turn', usage: { inputTokens: cumulative.input, outputTokens: cumulative.output, cachedReadTokens: cumulative.cached } },
    })
    return
  }

  if (text.includes('TRIGGER_RETHINK')) {
    // A live session restates its options whenever Vibe changes them; the
    // bridge's per-model cache must follow without a turn waiting on tools.
    notify('session/update', {
      sessionId: 'fake-session',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'thinking', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] }],
      },
    })
    notify('session/update', {
      sessionId: 'fake-session',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'rethink:done' } },
    })
    send({ id: rpcId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } })
    return
  }

  notify('session/update', {
    sessionId: 'fake-session',
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
  })
  const vibeHome = process.env.VIBE_HOME || ''
  let model = 'unknown'
  let effort = 'unknown'
  try {
    const config = readFileSync(join(vibeHome, 'config.toml'), 'utf8')
    model = /active_model\s*=\s*"([^"]+)"/.exec(config)?.[1] ?? 'unknown'
    effort = currentThinking ?? (/thinking\s*=\s*"([^"]+)"/.exec(config)?.[1] ?? 'unknown')
  } catch {
    // no config
  }
  const replayed = text.includes('<magpie_note>') ? 1 : 0
  notify('session/update', {
    sessionId: 'fake-session',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `ok:turn=${turn}:effort=${effort}:sess=${sessionCount}:replay=${replayed}:body=${text.split('\n').pop()}` },
    },
  })
  const usageMeta = loadedUsage
    ? {
        promptTokens: loadedUsage.input,
        completionTokens: loadedUsage.output,
        cachedTokens: loadedUsage.cached,
        steps: loadedUsage.steps,
      }
    : { promptTokens: 100, completionTokens: 10, cachedTokens: 0 }
  notify('session/update', {
    sessionId: 'fake-session',
    update: {
      sessionUpdate: 'usage_update',
      used: 100,
      size: 1_048_576,
      _meta: usageMeta,
    },
  })
  send({
    id: rpcId,
    result: {
      stopReason: 'end_turn',
      usage: loadedUsage
        ? { inputTokens: loadedUsage.input, outputTokens: loadedUsage.output, cachedReadTokens: loadedUsage.cached, model }
        : { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, model },
    },
  })
}

async function handle(message) {
  if (message.method === undefined && message.id !== undefined) {
    const waiter = pending.get(message.id)
    if (waiter) {
      pending.delete(message.id)
      waiter.resolve(message.result)
    }
    return
  }
  if (message.method === 'session/cancel') {
    cancelled = true
    return
  }
  const id = message.id
  if (id === undefined || id === null) return

  if (message.method === 'initialize') {
    if (initDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, initDelayMs))
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: fullCapabilities
          ? { loadSession: true, sessionCapabilities: { close: true, delete: true, list: true, fork: true }, promptCapabilities: { image: true } }
          : { loadSession: false, promptCapabilities: { image: true } },
        agentInfo: { name: 'fake-vibe', version: '0.0.0' },
      },
    })
    return
  }
  if (message.method === 'session/new') {
    mcp = message.params?.mcpServers?.[0] ?? null
    sessionCount += 1
    // A replacement session in the same child bills from zero again.
    cumulative.input = 0
    cumulative.output = 0
    cumulative.cached = 0
    cumulative.steps = 0
    loadedUsage = null
    currentThinking = null
    rememberSession('fake-session', tomlThinking())
    if (catalogLateMs > 0) {
      setTimeout(() => {
        notify('session/update', {
          sessionId: 'fake-session',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [{
              id: 'thinking',
              currentValue: 'low',
              options: [{ value: 'minimal' }, { value: 'low' }, { value: 'high' }],
            }],
          },
        })
      }, catalogLateMs)
    }
    const initialOptions = emptyThinking
      ? [{
        id: 'thinking',
        currentValue: 'high',
        options: [],
      }]
      : catalogLateMs > 0 || !thinkingLevels
      ? []
      : [{
        id: 'thinking',
        currentValue: thinkingLevels[thinkingLevels.length - 1],
        options: thinkingLevels.map((value) => ({ value })),
      }]
    const catalogOptions = offeredModels
      ? [{
        id: 'model',
        currentValue: offeredPreferred && offeredModels.includes(offeredPreferred)
          ? offeredPreferred
          : offeredModels[0],
        options: offeredModels.map((value) => ({ value })),
      }]
      : []
    send({
      id,
      result: {
        sessionId: 'fake-session',
        configOptions: [...initialOptions, ...catalogOptions],
      },
    })
    return
  }
  if (message.method === 'session/close') {
    send({ id, result: {} })
    return
  }
  if (message.method === 'session/set_config_option') {
    const requestedSession = String(message.params?.sessionId ?? '')
    if (retuneNotFoundCode && loadedSessionId && requestedSession === loadedSessionId) {
      loadedSessionId = null
      send({
        id,
        error: retuneNotFoundCode === -31013
          ? { code: -31013, message: `Session ended: ${requestedSession}` }
          : { code: -32602, message: `Session not found: ${requestedSession}`, data: { session_id: requestedSession } },
      })
      return
    }
    if (message.params?.configId === 'thinking') {
      currentThinking = String(message.params?.value ?? '')
      rememberSession(String(message.params?.sessionId ?? ''), currentThinking)
    }
    send({
      id,
      result: {
        configOptions: [
          {
            id: 'thinking',
            currentValue: currentThinking ?? 'high',
            options: thinkingLevels ? thinkingLevels.map((value) => ({ value })) : [],
          },
        ],
      },
    })
    return
  }
  if (message.method === 'session/prompt') {
    await prompt(id, message.params)
    return
  }
  if (message.method === 'session/load') {
    mcp = message.params?.mcpServers?.[0] ?? null
    const sessionId = String(message.params?.sessionId ?? '')
    const store = readSessionStore()
    if (!sessionStorePath || !store.ids.includes(sessionId)) {
      send({
        id,
        error: {
          code: -32602,
          message: `Session not found: ${sessionId}`,
          data: { session_id: sessionId },
        },
      })
      return
    }
    // The persisted session keeps the thinking level it was saved with; the
    // resume restores that stale level instead of the new child's spawn
    // default, which is exactly the shape the retune-on-load path guards.
    currentThinking = store.thinking?.[sessionId] ?? null
    // A load replays the saved history as notifications, then sends one
    // cumulative usage_update covering the whole replay.
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed:history' } },
    })
    notify('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 40_000,
        size: 1_048_576,
        _meta: { promptTokens: 100, completionTokens: 10, cachedTokens: 0, steps: 1 },
      },
    })
    // The next prompt continues from that cumulative baseline instead of the
    // fixed mock numbers.
    loadedUsage = { input: 150, output: 12, cached: 0, steps: 2 }
    loadedSessionId = sessionId
    // A recycled child has not downloaded the account catalog yet either: the
    // load answers with no thinking option, and the real levels arrive as a
    // config_option_update once the catalog lands.
    if (catalogLateMs > 0) {
      setTimeout(() => {
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [{
              id: 'thinking',
              currentValue: 'low',
              options: [{ value: 'minimal' }, { value: 'low' }, { value: 'high' }],
            }],
          },
        })
      }, catalogLateMs)
    }
    send({
      id,
      result: {
        modes: [],
        configOptions: thinkingLevels
          ? [{ id: 'thinking', currentValue: thinkingLevels[thinkingLevels.length - 1], options: thinkingLevels.map((value) => ({ value })) }]
          : [],
        fieldMeta: {},
      },
    })
    return
  }
  send({ id, error: { code: -32601, message: `Method not found: ${message.method}` } })
}

stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line) {
      try {
        void handle(JSON.parse(line))
      } catch {
        // ignore malformed frame
      }
    }
    newline = buffer.indexOf('\n')
  }
})

process.once('SIGTERM', () => process.exit(0))
