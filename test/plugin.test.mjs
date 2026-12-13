import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import plugin, { server, _internal } from '../index.mjs'

const KEY = 'vibe-key-1'
const RESET = new Date(Date.now() + 5 * 86_400_000).toISOString()
const here = fileURLToPath(new URL('.', import.meta.url))
const fake = join(here, '..', 'fixtures', 'fake-vibe-acp.mjs')

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

function mockServer(state = {}) {
  const requests = []
  const fetchImpl = async (input, init = {}) => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
    const url = new URL(request ? request.url : String(input))
    const headers = new Headers(init.headers ?? request?.headers)
    requests.push({
      url: url.href,
      path: url.pathname,
      method: init.method ?? request?.method ?? 'GET',
      headers,
      body: init.body,
    })

    if (url.pathname === '/api/vibe/whoami') {
      return json({
        plan_name: state.planName ?? 'Vibe Pro',
        plan_type: state.planType ?? 'CHAT',
        has_paid_vibe_entitlement: true,
        customer_id: 'cust-1',
      })
    }
    if (url.pathname === '/api/vibe/sign-in') {
      return json({
        process_id: 'p1',
        sign_in_url: 'http://mock.local/login?p=1',
        poll_url: 'http://mock.local/api/vibe/sign-in/p1/poll',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
    }
    if (url.pathname === '/api/vibe/sign-in/p1/poll') {
      state.polls = (state.polls ?? 0) + 1
      return state.polls < 2
        ? json({ status: 'pending' })
        : json({ status: 'completed', exchange_token: 'et-1' })
    }
    if (url.pathname === '/api/vibe/sign-in/p1/exchange') {
      return json({ api_key: KEY })
    }
    if (url.pathname === '/v1/model-catalog') {
      return json({
        models: state.catalog ?? [
          { id: 'deepseek-v4-1-flash-1017', label: 'DeepSeek V4.1 Flash', max_context_length: 1_048_576 },
          { id: 'codestral-latest', label: 'Codestral' },
        ],
      })
    }
    if (url.pathname === '/v1/models') return json({ data: [] })
    if (url.pathname === '/v1/billing/subscription') {
      return json({ plan_name: 'Vibe Pro', vibe_payg_enabled: true })
    }
    if (url.pathname === '/v1/billing/budget') {
      return json(state.budget ?? {
        vibe_budget: { usage_percentage: 42.5, initial_budget: 300, reset_at: RESET, payg_enabled: true },
        api_budget: { usage_percentage: 1.27, initial_budget: 30, reset_at: RESET },
      })
    }
    if (url.pathname === '/v1/chat/completions') {
      return json({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    }
    return json({ error: `unexpected ${url.pathname}` }, 404)
  }
  return Object.assign(state, { fetchImpl, requests })
}

const optionsFor = (state, extra = {}) => ({
  baseUrl: 'http://mock.local/v1',
  consoleBase: 'http://mock.local',
  fetch: state.fetchImpl,
  pollEveryMs: 5,
  ...extra,
})

test('the default export and config declare mistral-vibe, not mistral', async () => {
  assert.equal(plugin.id, 'mistral-vibe')
  assert.equal(typeof plugin.server, 'function')

  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct' }))
  const cfg = { provider: {} }
  await hooks.config(cfg)
  const provider = cfg.provider['mistral-vibe']
  assert.equal(provider.name, 'Mistral Vibe')
  assert.equal(provider.npm, '@ai-sdk/openai-compatible')
  assert.equal(provider.api, 'http://mock.local/v1')
  assert.ok(provider.models['mistral-medium-latest'])
  assert.equal(cfg.provider.mistral, undefined)
})

test('chat.headers writes affinity only for this provider and only with a session', async () => {
  const hooks = await server({}, {})
  const output = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe' }, sessionID: 's-1' }, output)
  assert.deepEqual(output.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const pluginOutput = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe-plugin' }, sessionID: 's-1' }, pluginOutput)
  assert.deepEqual(pluginOutput.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const other = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral' }, sessionID: 's-1' }, other)
  assert.deepEqual(other.headers, {})

  const noSession = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe' } }, noSession)
  assert.deepEqual(noSession.headers, {})
})

test('options.providerId derives a second provider id for a side-by-side entry', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct', providerId: 'mistral-vibe-api' }))
  const cfg = { provider: {} }
  await hooks.config(cfg)
  const provider = cfg.provider['mistral-vibe-api']
  assert.equal(provider.name, 'Mistral Vibe (API)')
  assert.equal(provider.npm, '@ai-sdk/openai-compatible')
  assert.equal(provider.api, 'http://mock.local/v1')
  assert.ok(provider.models['mistral-medium-latest'])
  assert.equal(cfg.provider['mistral-vibe'], undefined)
  assert.equal(cfg.provider.mistral, undefined)

  assert.equal(hooks.provider.id, 'mistral-vibe-api')
  assert.equal(hooks.auth.provider, 'mistral-vibe-api')

  const own = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe-api' }, sessionID: 's-1' }, own)
  assert.deepEqual(own.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const ownPlugin = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe-api-plugin' }, sessionID: 's-1' }, ownPlugin)
  assert.deepEqual(ownPlugin.headers, { 'x-affinity': 's-1', 'x-session-id': 's-1' })

  const legacy = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral-vibe' }, sessionID: 's-1' }, legacy)
  assert.deepEqual(legacy.headers, {})

  const builtin = { headers: {} }
  await hooks['chat.headers']({ model: { providerID: 'mistral' }, sessionID: 's-1' }, builtin)
  assert.deepEqual(builtin.headers, {})
})

test('a blank options.providerId still declares mistral-vibe', async () => {
  const hooks = await server({}, { providerId: '   ', engine: 'direct' })
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider['mistral-vibe'].name, 'Mistral Vibe')
  assert.equal(cfg.provider['mistral-vibe-api'], undefined)
  assert.equal(hooks.provider.id, 'mistral-vibe')
  assert.equal(hooks.auth.provider, 'mistral-vibe')
})

test('provider.models keeps a Vibe key on the Vibe surface', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state))
  const models = await hooks.provider.models({ models: {} }, { auth: { type: 'api', key: KEY } })
  assert.ok(models['deepseek-v4-1-flash-1017'])
  assert.equal(models['codestral-latest'], undefined)
  assert.ok(models['mistral-vibe-cli-latest'])
  assert.equal(state.requests.filter((request) => request.path === '/api/vibe/whoami').length, 1)
  const whoami = state.requests.find((request) => request.path === '/api/vibe/whoami')
  assert.equal(whoami.headers.get('authorization'), `Bearer ${KEY}`)
})

test('provider.models lets an API key through only when includeApiSurface is on', async () => {
  const state = mockServer({ planType: 'API' })
  const hooks = await server({}, optionsFor(state, { includeApiSurface: true }))
  const models = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.deepEqual(Object.keys(models).sort(), ['codestral-latest', 'deepseek-v4-1-flash-1017'])
})

test('provider.models falls back to the provider list without a sign-in', async () => {
  const hooks = await server({}, {})
  const fallback = { models: { 'x-model': { name: 'X' } } }
  assert.deepEqual(await hooks.provider.models(fallback, { auth: null }), fallback.models)
})

test('provider.models advertises the curated thinking variants without a bridge', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state))
  const models = await hooks.provider.models({ models: {} }, { auth: { type: 'api', key: KEY } })
  assert.deepEqual(models['mistral-vibe-cli-latest'].variants, { high: {}, none: {} })
  assert.deepEqual(models['deepseek-v4-1-flash-1017'].variants, { low: {}, high: {}, max: {}, none: {} })
})

test('provider.models advertises the curated variants without a key', async () => {
  const hooks = await server({}, {})
  const models = await hooks.provider.models({}, { auth: null })
  assert.deepEqual(models['mistral-vibe-cli-latest'].variants, { none: {}, high: {} })
  assert.deepEqual(models['deepseek-v4-1-flash-1017'].variants, { none: {}, low: {}, high: {}, max: {} })
})

test('variants keep the curated level order with off mapped in place', async () => {
  const hooks = await server({}, {})
  const models = await hooks.provider.models({}, { auth: null })
  assert.deepEqual(Object.keys(models['deepseek-v4-1-flash-1017'].variants), ['none', 'low', 'high', 'max'])
  assert.deepEqual(Object.keys(models['mistral-large-4-0'].variants), ['low', 'medium', 'high'])
  assert.deepEqual(Object.keys(models['mistral-vibe-cli-fast'].variants), ['none'])
})

test('provider.models prefers the thinking levels a live bridge harvested', async () => {
  const vibeHome = join(tmpdir(), 'magpie-plugin-variants-vibe-' + process.pid + '-' + Date.now())
  const sessionsDir = join(tmpdir(), 'magpie-plugin-variants-sess-' + process.pid + '-' + Date.now())
  const state = mockServer({ planType: 'CHAT' })
  const hooks = await server({}, optionsFor(state, {
    engine: 'acp',
    vibeAcpPath: process.execPath,
    vibeAcpArgs: [fake, '--thinking=off,low,high,max'],
    sourceVibeHome: vibeHome,
    sessionsDir,
    proxyUrl: 'none',
  }))
  try {
    const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
    const chat = await loader.fetch('https://api.mistral.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'variants-harvest' },
      body: JSON.stringify({
        model: 'mistral-vibe-cli-latest',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })
    assert.equal(chat.status, 200)
    await chat.text()

    const models = await hooks.provider.models({ models: {} }, { auth: { type: 'api', key: KEY } })
    // The curated table only knows off/high for this alias; the bridge
    // harvested off/low/high/max from the live child, so the variants must
    // follow the child instead of the stale table.
    assert.deepEqual(models['mistral-vibe-cli-latest'].variants, { low: {}, high: {}, max: {}, none: {} })
  } finally {
    await hooks.close()
    for (const dir of [vibeHome, sessionsDir]) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // the bridge may still be releasing a Windows file handle
      }
    }
  }
})

test('auth.usage shows both pools with the other one aside', async () => {
  const state = mockServer()
  // Pinned: on a machine without vibe-acp an auto entry legitimately leads
  // with the API pool instead, which the auto usage test covers separately.
  const hooks = await server({}, optionsFor(state, { vibeAcpAvailable: true }))
  const usage = await hooks.auth.usage(async () => ({ type: 'api', key: KEY }))
  assert.equal(usage.plan, 'Vibe Pro')
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].name, 'Monthly Vibe')
  assert.equal(usage.windows[0].used, 42.5)
  assert.equal(usage.windows[0].aside, undefined)
  assert.equal(usage.windows[1].name, 'Platform API credits')
  assert.equal(usage.windows[1].aside, true)
  assert.equal(usage.payg, true)
})

test('auth.usage without a sign-in says so and does not throw', async () => {
  const hooks = await server({}, {})
  const usage = await hooks.auth.usage(async () => null)
  assert.deepEqual(usage.windows, [])
  assert.equal(typeof usage.error, 'string')
})

test('the loader signs, cleans headers and moves thinking', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct' }))
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  assert.equal(loader.baseURL, 'http://mock.local/v1')
  assert.equal(loader.apiKey, KEY)

  const body = JSON.stringify({
    model: 'deepseek-v4-1-flash-1017',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Let me check.', reasoning_content: 'thinking here' },
      { role: 'user', content: 'say ok' },
    ],
  })
  const response = await loader.fetch('http://mock.local/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: 'Bearer stale',
      'user-agent': 'some-harness/1.0',
      'x-stainless-lang': 'js',
      'x-affinity': 's-1',
      'content-type': 'application/json',
      'content-length': '999',
    },
    body,
  })
  assert.equal(response.status, 200)

  const sent = state.requests.at(-1)
  assert.equal(sent.headers.get('authorization'), `Bearer ${KEY}`)
  assert.equal(sent.headers.get('user-agent'), null)
  assert.equal(sent.headers.get('x-stainless-lang'), null)
  assert.equal(sent.headers.get('x-affinity'), 's-1')
  assert.equal(sent.headers.get('content-length'), null)

  const parsed = JSON.parse(sent.body)
  assert.equal(parsed.messages[1].reasoning_content, undefined)
  assert.deepEqual(parsed.messages[1].content[0], {
    type: 'thinking',
    thinking: [{ type: 'text', text: 'thinking here' }],
  })
})

test('the loader reads a Request body and normalizes it too', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct' }))
  const loader = await hooks.auth.loader(async () => ({ key: KEY }))
  const body = JSON.stringify({
    model: 'deepseek-v4-1-flash-1017',
    messages: [{ role: 'assistant', content: 'hi', reasoning_content: 'why' }],
  })
  const request = new Request('http://mock.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': 's-2' },
    body,
  })
  const response = await loader.fetch(request)
  assert.equal(response.status, 200)
  const sent = state.requests.at(-1)
  assert.equal(sent.headers.get('authorization'), `Bearer ${KEY}`)
  assert.equal(sent.headers.get('x-session-id'), 's-2')
  const parsed = JSON.parse(new TextDecoder().decode(sent.body))
  assert.deepEqual(parsed.messages[0].content[0], {
    type: 'thinking',
    thinking: [{ type: 'text', text: 'why' }],
  })
})

test('browser sign-in runs start, poll, exchange and whoami', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state))
  const oauth = hooks.auth.methods.find((method) => method.type === 'oauth')
  assert.ok(oauth)
  const started = await oauth.authorize()
  assert.equal(started.url, 'http://mock.local/login?p=1')
  assert.equal(started.method, 'auto')
  const result = await started.callback()
  assert.equal(result.type, 'success')
  assert.equal(result.key, KEY)
  assert.equal(result.accountId, 'cust-1')
  assert.equal(result.metadata.plan, 'Vibe Pro')
  assert.equal(state.polls, 2)
  const exchange = state.requests.find((request) => request.path.endsWith('/exchange'))
  assert.equal(JSON.parse(exchange.body).exchange_token, 'et-1')
  assert.ok(JSON.parse(exchange.body).code_verifier)
})

test('the api method offers a pasted Vibe key', async () => {
  const hooks = await server({}, {})
  const api = hooks.auth.methods.find((method) => method.type === 'api')
  assert.ok(api)
  assert.equal(api.label, 'Vibe API key')
  assert.match(api.placeholder, /Vibe Code CLI/)
})

test('the ACP engine names the provider and keeps the same model surface', async () => {
  const hooks = await server({}, { engine: 'acp' })
  const cfg = {}
  await hooks.config(cfg)
  assert.match(cfg.provider['mistral-vibe'].name, /ACP/)
  assert.equal(cfg.provider['mistral-vibe'].npm, '@ai-sdk/openai-compatible')
  assert.ok(cfg.provider['mistral-vibe'].models['mistral-medium-latest'])
})

test('createAcpFetch routes chat to ACP, other URLs to the direct fetch, and keeps 402', async () => {
  const seen = []
  const bridge = {
    fetch: async (url) => {
      seen.push(url)
      return new Response('data: ok\n\n', { status: 200 })
    },
  }
  const fallback = async (url) => {
    seen.push(`fallback:${url}`)
    return new Response('fallback', { status: 200 })
  }
  const fetch = _internal.createAcpFetch({ bridge, fallback })
  const chat = await fetch('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(await chat.text(), 'data: ok\n\n')
  const models = await fetch('https://api.mistral.ai/v1/models', { method: 'GET' })
  assert.equal(await models.text(), 'fallback')

  const quota = _internal.createAcpFetch({
    bridge: {
      fetch: async () => {
        const error = new Error('API budget exhausted')
        error.status = 402
        error.code = 'QUOTA'
        throw error
      },
    },
    fallback,
  })
  const response = await quota('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(response.status, 402)
  assert.match(await response.text(), /API budget exhausted/)
  assert.ok(seen.includes('https://api.mistral.ai/v1/chat/completions'))
})

test('createAcpFetch resolves the current bridge for every chat request', async () => {
  let current = {
    fetch: async () => new Response('old-bridge', { status: 200 }),
  }
  const fetch = _internal.createAcpFetch({
    getBridge: () => current,
    fallback: async () => new Response('fallback', { status: 200 }),
  })

  const first = await fetch('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(await first.text(), 'old-bridge')

  current = {
    fetch: async () => new Response('new-bridge', { status: 200 }),
  }
  const second = await fetch('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(await second.text(), 'new-bridge')
})

test('provider.models recovers quickly after a transient whoami failure', async () => {
  let whoamiCalls = 0
  const base = mockServer({ planType: 'API' })
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/api/vibe/whoami') {
      whoamiCalls += 1
      if (whoamiCalls === 1) throw new Error('proxy starting')
    }
    return base.fetchImpl(input, init)
  }
  const hooks = await server({}, { ...optionsFor(base, { includeApiSurface: true, whoamiRetryMs: 0 }), fetch: fetchImpl })
  const first = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(first['codestral-latest'], undefined)
  assert.equal(whoamiCalls, 1)

  const second = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(second['codestral-latest'])
  assert.equal(whoamiCalls, 2)
})

test('a second ACP entry with a custom providerId gets a distinct name', async () => {
  const hooks = await server({}, { engine: 'acp', providerId: 'mistral-vibe-acp-2' })
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider['mistral-vibe-acp-2'].name, 'Mistral Vibe (ACP · mistral-vibe-acp-2)')
})

test('a whoami 503 uses the short retry TTL, not the 10 minute cache', async () => {
  let whoamiCalls = 0
  const base = mockServer({ planType: 'API' })
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/api/vibe/whoami') {
      whoamiCalls += 1
      if (whoamiCalls === 1) return json({ error: 'unavailable' }, 503)
    }
    return base.fetchImpl(input, init)
  }
  const hooks = await server({}, { ...optionsFor(base, { includeApiSurface: true, whoamiRetryMs: 0 }), fetch: fetchImpl })
  const first = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(first['codestral-latest'], undefined)
  assert.equal(whoamiCalls, 1)
  const second = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(second['codestral-latest'])
  assert.equal(whoamiCalls, 2)
})

test('a whoami 401 is not cached and re-verifies immediately', async () => {
  let whoamiCalls = 0
  const base = mockServer({ planType: 'CHAT' })
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/api/vibe/whoami') {
      whoamiCalls += 1
      if (whoamiCalls === 1) return json({ error: 'unauthorized' }, 401)
    }
    return base.fetchImpl(input, init)
  }
  const hooks = await server({}, { ...optionsFor(base, { whoamiRetryMs: 60_000 }), fetch: fetchImpl })
  await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(whoamiCalls, 1)
  await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(whoamiCalls, 2)
})

test('a billing 401 clears the whoami cache so models re-verifies immediately', async () => {
  let whoamiCalls = 0
  let billingExpired = false
  const base = mockServer({ planType: 'CHAT' })
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/api/vibe/whoami') whoamiCalls += 1
    if (billingExpired && (url.pathname === '/v1/billing/subscription' || url.pathname === '/v1/billing/budget')) {
      return json({ error: 'unauthorized' }, 401)
    }
    return base.fetchImpl(input, init)
  }
  const hooks = await server({}, {
    ...optionsFor(base, { whoamiRetryMs: 60_000 }),
    fetch: fetchImpl,
  })

  await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(whoamiCalls, 1)

  billingExpired = true
  const usage = await hooks.auth.usage(async () => ({ type: 'api', key: KEY }))
  assert.equal(usage.signIn, 'expired')

  await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(whoamiCalls, 2)
})

test('a cached ACP loader reopens after its bridge is evicted', async () => {
  let billingExpired = false
  const vibeHome = join(tmpdir(), `magpie-plugin-vibe-home-${process.pid}-${Date.now()}`)
  const sessionsDir = join(tmpdir(), `magpie-plugin-sessions-${process.pid}-${Date.now()}`)
  const state = mockServer({ planType: 'CHAT' })
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (billingExpired && (url.pathname === '/v1/billing/subscription' || url.pathname === '/v1/billing/budget')) {
      return json({ error: 'unauthorized' }, 401)
    }
    return state.fetchImpl(input, init)
  }
  const hooks = await server({}, optionsFor(state, {
    engine: 'acp',
    vibeAcpPath: process.execPath,
    vibeAcpArgs: [fake],
    sourceVibeHome: vibeHome,
    sessionsDir,
    proxyUrl: 'none',
    fetch: fetchImpl,
  }))
  try {
    const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
    const chat = () => loader.fetch('https://api.mistral.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'loader-evict' },
      body: JSON.stringify({
        model: 'mistral-medium-latest',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    })

    const first = await chat()
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1/)

    billingExpired = true
    const expired = await hooks.auth.usage(async () => ({ type: 'api', key: KEY }))
    assert.equal(expired.signIn, 'expired')

    const second = await chat()
    assert.equal(second.status, 200)
    assert.match(await second.text(), /ok:turn=1/)

    const cleanup = await hooks.auth.usage(async () => ({ type: 'api', key: KEY }))
    assert.equal(cleanup.signIn, 'expired')
  } finally {
    await hooks.close()
    for (const dir of [vibeHome, sessionsDir]) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // the bridge may still be releasing a Windows file handle
      }
    }
  }
})

test('a single-sided billing 401 keeps the warm ACP bridge and whoami cache intact', async () => {
  let whoamiCalls = 0
  let budgetUnauthorized = false
  const vibeHome = join(tmpdir(), `magpie-plugin-partial-vibe-${process.pid}-${Date.now()}`)
  const sessionsDir = join(tmpdir(), `magpie-plugin-partial-sess-${process.pid}-${Date.now()}`)
  const state = mockServer({ planType: 'CHAT' })
  const fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/api/vibe/whoami') whoamiCalls += 1
    if (budgetUnauthorized && url.pathname === '/v1/billing/budget') {
      return json({ error: 'unauthorized' }, 401)
    }
    return state.fetchImpl(input, init)
  }
  const hooks = await server({}, optionsFor(state, {
    engine: 'acp',
    whoamiRetryMs: 60_000,
    vibeAcpPath: process.execPath,
    vibeAcpArgs: [fake],
    sourceVibeHome: vibeHome,
    sessionsDir,
    proxyUrl: 'none',
    fetch: fetchImpl,
  }))
  try {
    await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
    assert.equal(whoamiCalls, 1)

    const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
    const chat = (text) => loader.fetch('https://api.mistral.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'partial-401' },
      body: JSON.stringify({
        model: 'mistral-medium-latest',
        messages: [{ role: 'user', content: text }],
      }),
    })

    const first = await chat('hello')
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1/)

    budgetUnauthorized = true
    const partial = await hooks.auth.usage(async () => ({ type: 'api', key: KEY }))
    assert.equal(partial.signIn, undefined)
    assert.match(partial.error, /budget read was rejected \(401\)/)

    await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
    assert.equal(whoamiCalls, 1)

    const second = await chat('still warm')
    assert.equal(second.status, 200)
    assert.match(await second.text(), /ok:turn=2/)
  } finally {
    await hooks.close()
    for (const dir of [vibeHome, sessionsDir]) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // the bridge may still be releasing a Windows file handle
      }
    }
  }
})

test('createAcpFetch rethrows a caller abort but keeps internal errors as JSON', async () => {
  const aborted = new Error('aborted')
  aborted.code = 'ABORTED'
  aborted.status = 499
  const controller = new AbortController()
  controller.abort()
  const fetch = _internal.createAcpFetch({
    bridge: { fetch: async () => { throw aborted } },
    fallback: async () => new Response('x'),
  })
  await assert.rejects(
    fetch('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}', signal: controller.signal }),
    (error) => error === aborted,
  )

  const internal = new Error('internal abort')
  internal.name = 'AbortError'
  internal.status = 500
  const fetch2 = _internal.createAcpFetch({
    bridge: { fetch: async () => { throw internal } },
    fallback: async () => new Response('x'),
  })
  const response = await fetch2('https://api.mistral.ai/v1/chat/completions', { method: 'POST', body: '{}' })
  assert.equal(response.status, 500)
})

test('provider.models and auth.usage abort when the caller signal is already cancelled', async () => {
  const hooks = await server({}, optionsFor(mockServer()))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    hooks.provider.models({ models: {} }, { auth: { key: KEY }, signal: controller.signal }),
  )
  await assert.rejects(
    hooks.auth.usage(async () => ({ type: 'api', key: KEY }), undefined, { signal: controller.signal }),
  )
})

test('auth.options declares a lower-case include_api_surface toggle and only acp adds acp_debug', async () => {
  const direct = await server({}, { engine: 'direct' })
  assert.ok(Array.isArray(direct.auth.options))
  const include = direct.auth.options.find((option) => option.key === 'include_api_surface')
  assert.ok(include)
  assert.match(include.key, /^[a-z0-9_-]{1,40}$/)
  assert.equal(include.filtersModels, true)
  assert.equal(include.default, false)
  assert.equal(direct.auth.options.find((option) => option.key === 'acp_debug'), undefined)

  const acp = await server({}, { engine: 'acp' })
  assert.ok(acp.auth.options.find((option) => option.key === 'acp_debug'))
  for (const option of acp.auth.options) assert.match(option.key, /^[a-z0-9_-]{1,40}$/)
})

test('input.magpie.option toggles include_api_surface live', async () => {
  const state = mockServer({ planType: 'API' })
  let live = false
  const input = { magpie: { option: (_pid, key) => (key === 'include_api_surface' ? live : undefined) } }
  const hooks = await server(input, optionsFor(state))
  const off = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(off['codestral-latest'], undefined)
  live = true
  const on = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(on['codestral-latest'])
})

test('engine acp exposes auth.cli that detects the vibe-acp binary', async () => {
  const acp = await server({}, {
    engine: 'acp',
    vibeAcpPath: process.execPath,
    vibeAcpArgs: ['-e', 'process.exit(0)'],
  })
  assert.ok(acp.auth.cli)
  assert.equal(acp.auth.cli.name, 'vibe-acp')
  assert.equal(await acp.auth.cli.installed(), true)

  const missing = await server({}, { engine: 'acp', vibeAcpPath: join(tmpdir(), 'definitely-missing-vibe-acp-xyz') })
  assert.equal(await missing.auth.cli.installed(), false)

  const direct = await server({}, { engine: 'direct' })
  assert.equal(direct.auth.cli, undefined)
})

test('auth.cli.install does not download when a CLI is already available', async () => {
  const state = mockServer()
  let downloads = 0
  const hooks = await server({}, {
    ...optionsFor(state),
    engine: 'acp',
    vibeAcpPath: process.execPath,
    vibeAcpArgs: ['-e', 'process.exit(0)'],
    fetch: (url, init) => { downloads += 1; return state.fetchImpl(url, init) },
  })
  await hooks.auth.cli.install({})
  assert.equal(downloads, 0)
})

test('auth.methods carry Chinese labels', async () => {
  const hooks = await server({}, {})
  const [oauth, api] = hooks.auth.methods
  assert.equal(oauth.labels?.zh, '浏览器登录 Mistral')
  assert.equal(api.labels?.zh, '粘贴 Vibe API key')
})

test('the static model fallback carries a non-enumerable magpie.fellBack mark', async () => {
  const hooks = await server({}, {})
  const models = await hooks.provider.models({}, {})
  assert.equal(models[Symbol.for('magpie.fellBack')], true)
  const descriptor = Object.getOwnPropertyDescriptor(models, Symbol.for('magpie.fellBack'))
  assert.equal(descriptor.enumerable, false)
  assert.ok(Object.keys(models).length > 0)
})

test('provider.models keeps the fallback mark while reshaping a cached list', async () => {
  const hooks = await server({}, { engine: 'auto' })
  const cached = {
    'deepseek-v4-1-flash-1017': structuredClone(_internal.STATIC_VIBE_MODELS['deepseek-v4-1-flash-1017']),
  }
  Object.defineProperty(cached, Symbol.for('magpie.fellBack'), { value: true, enumerable: false })
  const models = await hooks.provider.models({ models: cached }, {})
  assert.equal(models['deepseek-v4-1-flash-1017'].limit.context, 927_334)
  assert.equal(models[Symbol.for('magpie.fellBack')], true)
  assert.equal(Object.getOwnPropertyDescriptor(models, Symbol.for('magpie.fellBack')).enumerable, false)
  assert.equal(cached['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)
})

test('a third direct entry derives its name from the provider id', async () => {
  const hooks = await server({}, { engine: 'direct', providerId: 'mistral-vibe-lab' })
  const cfg = { provider: {} }
  await hooks.config(cfg)
  assert.equal(cfg.provider['mistral-vibe-lab'].name, 'Mistral Vibe (API · mistral-vibe-lab)')

  const named = await server({}, { engine: 'direct', providerId: 'mistral-vibe-lab', providerName: 'Lab entry' })
  const namedCfg = { provider: {} }
  await named.config(namedCfg)
  assert.equal(namedCfg.provider['mistral-vibe-lab'].name, 'Lab entry')
})

// ---- engine auto ----

const autoBody = (text, model = 'mistral-medium-latest') => JSON.stringify({
  model,
  stream: false,
  messages: [{ role: 'user', content: text }],
})

const CHAT_URL = 'https://api.mistral.ai/v1/chat/completions'

const autoOptions = (state, extra = {}) => optionsFor(state, {
  engine: 'auto',
  proxyUrl: 'none',
  // An explicit path plus the injected flag keeps the probe out of the test:
  // a developer machine with a real vibe-acp must not change the outcome.
  vibeAcpPath: process.execPath,
  vibeAcpArgs: [fake],
  vibeAcpAvailable: true,
  ...extra,
})

const autoDirs = () => {
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  return {
    vibeHome: join(tmpdir(), `magpie-auto-home-${stamp}`),
    sessionsDir: join(tmpdir(), `magpie-auto-sessions-${stamp}`),
  }
}

const cleanupDirs = (dirs) => {
  for (const dir of [dirs.vibeHome, dirs.sessionsDir]) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // the bridge may still be releasing a Windows file handle
    }
  }
}

test('resolveEngine keeps acp and direct and makes auto the default', () => {
  const { resolveEngine } = _internal
  assert.equal(resolveEngine('acp'), 'acp')
  assert.equal(resolveEngine(' ACP '), 'acp')
  assert.equal(resolveEngine('direct'), 'direct')
  assert.equal(resolveEngine('auto'), 'auto')
  assert.equal(resolveEngine(''), 'auto')
  assert.equal(resolveEngine(undefined), 'auto')
  assert.equal(resolveEngine('bogus'), 'auto')
})

test('engine auto names itself and keeps the Vibe model surface', async () => {
  const hooks = await server({}, { engine: 'auto' })
  const cfg = { provider: {} }
  await hooks.config(cfg)
  assert.equal(cfg.provider['mistral-vibe'].name, 'Mistral Vibe (Auto)')
  assert.ok(cfg.provider['mistral-vibe'].models['deepseek-v4-1-flash-1017'])

  const custom = await server({}, { engine: 'auto', providerId: 'mistral-vibe-both' })
  const customCfg = { provider: {} }
  await custom.config(customCfg)
  assert.equal(customCfg.provider['mistral-vibe-both'].name, 'Mistral Vibe (Auto · mistral-vibe-both)')

  // auto keeps the ACP diagnostics toggle and adds the fallback escape hatch.
  const keys = hooks.auth.options.map((option) => option.key)
  assert.ok(keys.includes('acp_debug'))
  assert.ok(keys.includes('disable_acp_fallback'))
})

test('config reshapes a persisted raw model list without mutating it', async () => {
  const hooks = await server({}, { engine: 'auto', providerId: 'mistral-vibe' })
  const raw = {
    'deepseek-v4-1-flash-1017': structuredClone(_internal.STATIC_VIBE_MODELS['deepseek-v4-1-flash-1017']),
  }
  assert.equal(raw['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)
  const cfg = { provider: { 'mistral-vibe': { models: raw } } }
  await hooks.config(cfg)
  assert.equal(cfg.provider['mistral-vibe'].models['deepseek-v4-1-flash-1017'].limit.context, 927_334)
  assert.equal(raw['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)

  const direct = await server({}, { engine: 'direct', providerId: 'mistral-vibe' })
  const directCfg = { provider: { 'mistral-vibe': { models: raw } } }
  await direct.config(directCfg)
  assert.equal(directCfg.provider['mistral-vibe'].models['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)
})

test('engine auto serves a chat from vibe-acp and marks the response', async () => {
  const dirs = autoDirs()
  const state = mockServer({ planType: 'CHAT' })
  const hooks = await server({}, autoOptions(state, { sourceVibeHome: dirs.vibeHome, sessionsDir: dirs.sessionsDir }))
  try {
    const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
    const response = await loader.fetch(CHAT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'auto-acp' },
      body: autoBody('hello from auto'),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-magpie-engine'), 'acp')
    assert.match(await response.text(), /ok:turn=1/)
    // Nothing was spent on the Platform API for a chat that ACP served.
    assert.equal(state.requests.some((request) => request.path === '/v1/chat/completions'), false)
  } finally {
    await hooks.close()
    cleanupDirs(dirs)
  }
})

test('engine auto falls back to the API pool on a vibe-acp 402 and cools ACP down', async () => {
  const dirs = autoDirs()
  const state = mockServer({ planType: 'CHAT' })
  const base = state.fetchImpl
  state.fetchImpl = async (input, init) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/v1/billing/subscription') {
      // No pay-as-you-go overage: 100% really does mean the pool is spent, so
      // the background probe has to keep the cooldown instead of lifting it.
      return json({ plan_name: 'Vibe Pro', vibe_payg_enabled: false })
    }
    if (url.pathname === '/v1/billing/budget') {
      // The Monthly Vibe allowance really is spent, so the cooldown holds.
      return json({
        vibe_budget: { usage_percentage: 100, initial_budget: 300, reset_at: RESET, payg_enabled: false },
        api_budget: { usage_percentage: 1.27, initial_budget: 30, reset_at: RESET },
      })
    }
    return base(input, init)
  }
  const logs = []
  const hooks = await server({}, autoOptions(state, {
    sourceVibeHome: dirs.vibeHome,
    sessionsDir: dirs.sessionsDir,
    log: (level, message) => logs.push(`${level}: ${message}`),
  }))
  try {
    const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
    const first = await loader.fetch(CHAT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'auto-402' },
      body: autoBody('TRIGGER_402 please'),
    })
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('x-magpie-engine'), 'direct')
    assert.match(await first.text(), /chatcmpl-1/)
    assert.ok(logs.some((line) => line.startsWith('warn: engine auto:')))

    // Let the background billing probe settle, then a second turn must not
    // touch vibe-acp again while the cooldown is in force.
    await new Promise((resolve) => setTimeout(resolve, 60))
    const second = await loader.fetch(CHAT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-session-id': 'auto-402' },
      body: autoBody('again'),
    })
    assert.equal(second.headers.get('x-magpie-engine'), 'direct')
    assert.match(await second.text(), /chatcmpl-1/)
  } finally {
    await hooks.close()
    cleanupDirs(dirs)
  }
})

test('engine auto treats a missing CLI as "use the API pool" and stops retrying', async () => {
  const state = mockServer({ planType: 'CHAT' })
  const logs = []
  const hooks = await server({}, optionsFor(state, {
    engine: 'auto',
    proxyUrl: 'none',
    // Force the attempt even though the path cannot exist: the bridge has to
    // surface CLI_NOT_FOUND for the fallback to be exercised.
    vibeAcpPath: join(tmpdir(), `definitely-missing-vibe-acp-${process.pid}.exe`),
    vibeAcpAvailable: () => true,
    log: (level, message) => logs.push(`${level}: ${message}`),
  }))
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  const first = await loader.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': 'auto-cli' },
    body: autoBody('hello'),
  })
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('x-magpie-engine'), 'direct')
  assert.ok(logs.some((line) => /CLI_NOT_FOUND/.test(line)))

  const second = await loader.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': 'auto-cli' },
    body: autoBody('again'),
  })
  assert.equal(second.headers.get('x-magpie-engine'), 'direct')
  assert.ok(logs.includes('info: engine auto: serving via direct (Platform API credits; reason=acp-fallback)'))
  assert.ok(logs.includes('info: engine auto: serving via direct (Platform API credits; reason=acp-unavailable)'))
  const unavailableWarnings = () => logs.filter((line) => line.includes('vibe-acp is unavailable')).length
  assert.equal(unavailableWarnings(), 1)

  const third = await loader.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': 'auto-cli' },
    body: autoBody('once more'),
  })
  assert.equal(third.headers.get('x-magpie-engine'), 'direct')
  assert.equal(unavailableWarnings(), 1)
})

test('engine auto sends an API key straight to the Platform API', async () => {
  const state = mockServer({ planType: 'API' })
  const hooks = await server({}, autoOptions(state))
  // Warm the key type the way provider.models does before the first chat.
  await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  const response = await loader.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: autoBody('hello'),
  })
  assert.equal(response.headers.get('x-magpie-engine'), 'direct')
})

test('engine auto sends API-surface models straight to the Platform API', async () => {
  const state = mockServer({ planType: 'CHAT' })
  const hooks = await server({}, autoOptions(state))
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  const response = await loader.fetch(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: autoBody('hello', 'codestral-latest'),
  })
  assert.equal(response.headers.get('x-magpie-engine'), 'direct')
})

test('engine auto leads the usage card with the pool it can actually spend', async () => {
  const state = mockServer({ planType: 'CHAT' })
  const down = await server({}, autoOptions(state, { vibeAcpAvailable: false }))
  const usage = await down.auth.usage(async () => ({ type: 'api', key: KEY }))
  const api = usage.windows.find((window) => window.name === 'Platform API credits')
  const vibe = usage.windows.find((window) => window.name === 'Monthly Vibe')
  assert.equal(api.aside, undefined)
  assert.equal(vibe.aside, true)

  // With the fallback switched off the card stays on the Vibe pool on purpose.
  const pinned = await server(
    { magpie: { option: (_pid, key) => (key === 'disable_acp_fallback' ? true : undefined) } },
    autoOptions(state, { vibeAcpAvailable: false }),
  )
  const pinnedUsage = await pinned.auth.usage(async () => ({ type: 'api', key: KEY }))
  assert.equal(pinnedUsage.windows.find((window) => window.name === 'Monthly Vibe').aside, undefined)
  assert.equal(pinnedUsage.windows.find((window) => window.name === 'Platform API credits').aside, true)
})

test('a spent Vibe pool keeps leading the card when the fallback is switched off', async () => {
  const state = mockServer({
    planType: 'CHAT',
    budget: {
      vibe_budget: { usage_percentage: 100, initial_budget: 300, reset_at: RESET },
      api_budget: { usage_percentage: 1.27, initial_budget: 30, reset_at: RESET },
    },
  })
  const pinned = await server(
    { magpie: { option: (_pid, key) => (key === 'disable_acp_fallback' ? true : undefined) } },
    autoOptions(state),
  )
  const usage = await pinned.auth.usage(async () => ({ type: 'api', key: KEY }))
  // Nothing may be billed to the API pool, so the card must not flip to it.
  assert.equal(usage.windows.find((window) => window.name === 'Monthly Vibe').aside, undefined)
  assert.equal(usage.windows.find((window) => window.name === 'Platform API credits').aside, true)
})

test('the control plane speaks as the CLI while chat requests stay anonymous', async () => {
  const state = mockServer()
  const hooks = await server({}, optionsFor(state, { engine: 'direct' }))
  await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  const whoami = state.requests.find((request) => request.path === '/api/vibe/whoami')
  assert.equal(whoami.headers.get('user-agent'), 'mistral-client-python/Mistral-Vibe/3.1.5')

  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: KEY }))
  await loader.fetch('http://mock.local/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: autoBody('hi'),
  })
  assert.equal(state.requests.at(-1).headers.get('user-agent'), null)

  const custom = mockServer()
  const withAgent = await server({}, optionsFor(custom, { engine: 'direct', userAgent: 'my-agent/9' }))
  await withAgent.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(
    custom.requests.find((request) => request.path === '/api/vibe/whoami').headers.get('user-agent'),
    'my-agent/9',
  )
})

// ---- engine auto, unit level ----

const autoFetchFor = (overrides = {}) => _internal.createAutoFetch({
  getBridge: () => ({ fetch: async () => new Response('acp', { status: 200 }) }),
  directFetch: async () => new Response('direct', { status: 200 }),
  shouldUseDirect: () => '',
  ...overrides,
})

test('createAutoFetch tags a chat with the engine that served it', async () => {
  const seen = []
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async (url, init) => {
        seen.push({ url, init })
        return new Response('acp', { status: 200 })
      },
    }),
    directFetch: async () => {
      throw new Error('the direct engine must not run')
    },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(await response.text(), 'acp')
  assert.equal(response.headers.get('x-magpie-engine'), 'acp')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, CHAT_URL)
})

test('createAutoFetch says when ACP served the request, and only under ACP debug', async () => {
  const run = async (isDebug) => {
    const logs = []
    const fetchAuto = autoFetchFor({
      isDebug,
      log: (level, message) => logs.push(level + ': ' + message),
    })
    const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
    assert.equal(response.headers.get('x-magpie-engine'), 'acp')
    return logs
  }
  assert.deepEqual(await run(() => true), ['debug: engine auto: served by vibe-acp'])
  // The header alone cannot be trusted through the Magpie gateway, so the
  // quiet path stays quiet until the user asks for ACP debug.
  assert.deepEqual(await run(() => false), [])
})

test('createAutoFetch reports the route that served a chat', async () => {
  const routes = []
  const fetchAuto = autoFetchFor({
    onRoute: (engine, reason) => routes.push([engine, reason]),
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 200)
  assert.deepEqual(routes, [['acp', '']])
})

test('createAutoFetch reports a direct route and its reason', async () => {
  const routes = []
  const fetchAuto = autoFetchFor({
    shouldUseDirect: () => 'api-surface-model',
    onRoute: (engine, reason) => routes.push([engine, reason]),
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 200)
  assert.deepEqual(routes, [['direct', 'api-surface-model']])
})

test('createAutoFetch does not report a model list as a chat route', async () => {
  const routes = []
  const fetchAuto = autoFetchFor({
    onRoute: (engine, reason) => routes.push([engine, reason]),
  })
  const response = await fetchAuto('https://api.mistral.ai/v1/models', { method: 'GET' })
  assert.equal(response.status, 200)
  assert.deepEqual(routes, [])
})

test('createAutoFetch never reports a direct 4xx/5xx as serving', async () => {
  for (const status of [402, 500]) {
    const routes = []
    const logs = []
    const fetchAuto = autoFetchFor({
      shouldUseDirect: () => 'api-surface-model',
      directFetch: async () => new Response('failed', { status }),
      onRoute: (engine, reason) => routes.push([engine, reason]),
      isDebug: () => true,
      log: (level, message) => logs.push(`${level}: ${message}`),
    })
    const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
    assert.equal(response.status, status)
    assert.deepEqual(routes, [])
    assert.ok(logs.some((line) => line.includes(`engine auto: direct failed (${status})`)))
  }
})

test('createAutoFetch swallows a throwing onRoute callback', async () => {
  const fetchAuto = autoFetchFor({
    onRoute: () => {
      throw new Error('route hook failed')
    },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'acp')
})

const runAutoQuiet = async (overrides) => {
  const logs = []
  const fetchAuto = autoFetchFor({
    log: (level, message) => logs.push(level + ': ' + message),
    ...overrides,
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.headers.get('x-magpie-engine'), 'acp')
  return logs
}

test('createAutoFetch stays quiet when isDebug is omitted', async () => {
  // Default is quiet: a caller that forgets isDebug must not spam debug logs.
  assert.deepEqual(await runAutoQuiet({}), [])
})

test('createAutoFetch accepts the boolean isDebug form', async () => {
  assert.deepEqual(await runAutoQuiet({ isDebug: false }), [])
  assert.deepEqual(await runAutoQuiet({ isDebug: true }), ['debug: engine auto: served by vibe-acp'])
})

test('createAutoFetch does not report a non-402 error Response as a success', async () => {
  let succeeded = 0
  const logs = []
  const fetchAuto = autoFetchFor({
    getBridge: () => ({ fetch: async () => new Response('boom', { status: 500 }) }),
    onSuccess: () => { succeeded += 1 },
    isDebug: () => true,
    log: (level, message) => logs.push(level + ': ' + message),
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 500)
  assert.equal(response.headers.get('x-magpie-engine'), 'acp')
  assert.equal(succeeded, 0)
  assert.deepEqual(logs, [])
})

test('createAutoFetch falls back on a 402 response and cools the pool down', async () => {
  let cooled = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({ fetch: async () => new Response('nope', { status: 402 }) }),
    onQuotaExhausted: () => { cooled += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(await response.text(), 'direct')
  assert.equal(response.headers.get('x-magpie-engine'), 'direct')
  assert.equal(cooled, 1)
})

test('createAutoFetch falls back on every "vibe-acp is not here" code', async () => {
  for (const code of ['CLI_NOT_FOUND', 'ENOENT', 'EACCES', 'ACP_UNAVAILABLE']) {
    let unavailable = 0
    const fetchAuto = autoFetchFor({
      getBridge: () => ({
        fetch: async () => {
          throw Object.assign(new Error(`${code} happened`), { code })
        },
      }),
      onUnavailable: () => { unavailable += 1 },
    })
    const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
    assert.equal(response.headers.get('x-magpie-engine'), 'direct', code)
    assert.equal(unavailable, 1, code)
  }
})

test('createAutoFetch reports a dead key without touching the API pool', async () => {
  let authInvalid = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(new Error('invalid api key'), { code: 'AUTH', status: 401 })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
    onAuthInvalid: () => { authInvalid += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 401)
  assert.equal(authInvalid, 1)
  assert.equal(directCalls, 0)
})

test('createAutoFetch leaves a 429 alone instead of spending the other pool', async () => {
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT', status: 429 })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 429)
  assert.equal(directCalls, 0)
})

test('createAutoFetch hands a replay overflow back instead of billing the API pool', async () => {
  let cooled = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(
          new Error('The history transcript exceeds the 4194304-byte replay budget; refusing to send a silently truncated prompt'),
          { code: 'REPLAY_OVERFLOW', status: 413 },
        )
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
    onQuotaExhausted: () => { cooled += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 413)
  assert.equal((await response.json()).error.code, 'REPLAY_OVERFLOW')
  assert.equal(cooled, 0)
  assert.equal(directCalls, 0)
})

test('createAutoFetch keeps a rate limit on ACP even when the text mentions quota', async () => {
  let cooled = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(new Error('quota of 60 requests per minute exceeded'), {
          code: 'RATE_LIMIT',
          status: 429,
        })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
    onQuotaExhausted: () => { cooled += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 429)
  assert.equal(cooled, 0)
  assert.equal(directCalls, 0)
})

test('createAutoFetch hands a model denial back without touching either pool', async () => {
  let denied = 0
  let bridgeCalls = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        bridgeCalls += 1
        throw Object.assign(new Error("You're out of Vibe allowance."), {
          code: 'USAGE_LIMIT',
          status: 402,
          data: { provider: 'mistral', model: 'mistral-large-4-0', reason: 'usage_limit' },
        })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
    vibeExhaustedOf: () => false,
    onQuotaExhausted: () => { throw new Error('a model denial must not cool the pool down') },
    onModelDenied: () => { denied += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, 'MODEL_DENIED')
  assert.equal(denied, 1)
  assert.equal(bridgeCalls, 1)
  assert.equal(directCalls, 0)
})

test('createAutoFetch answers a model-upgrade denial without a billing snapshot', async () => {
  let denied = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(
          new Error('This plan does not include mistral-medium-latest. Upgrade to use it.'),
          {
            code: 'MODEL_REQUIRES_UPGRADE',
            status: 403,
            data: { reason: 'model_requires_upgrade', model: 'mistral-medium-latest' },
          },
        )
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
    onQuotaExhausted: () => { throw new Error('an upgrade denial must not cool the pool down') },
    onModelDenied: () => { denied += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 403)
  const body = await response.json()
  assert.equal(body.error.code, 'MODEL_DENIED')
  assert.match(body.error.message, /mistral-medium-latest/)
  assert.equal(denied, 1)
  assert.equal(directCalls, 0)
})

test('createAutoFetch treats an unverifiable usage limit as a spent pool', async () => {
  let cooled = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(new Error("You're out of Vibe allowance."), {
          code: 'USAGE_LIMIT',
          status: 402,
          data: { model: 'mistral-large-4-0', reason: 'usage_limit' },
        })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
    onQuotaExhausted: () => { cooled += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-magpie-engine'), 'direct')
  assert.equal(cooled, 1)
  assert.equal(directCalls, 1)
})

test('createAutoFetch answers a denied model from the cooldown without spawning', async () => {
  let bridgeCalls = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    deniedFor: (model) => model === 'mistral-medium-latest',
    getBridge: () => ({
      fetch: async () => {
        bridgeCalls += 1
        return new Response('acp', { status: 200 })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, 'MODEL_DENIED')
  assert.equal(bridgeCalls, 0)
  assert.equal(directCalls, 0)
})

test('createAutoFetch keeps a model denial typed with the fallback switched off', async () => {
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    canFallback: () => false,
    vibeExhaustedOf: () => false,
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(new Error("You're out of Vibe allowance."), {
          code: 'USAGE_LIMIT',
          status: 402,
          data: { model: 'mistral-large-4-0', reason: 'usage_limit' },
        })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).error.code, 'MODEL_DENIED')
  assert.equal(directCalls, 0)
})

test('createAutoFetch hands an image budget overflow back instead of billing the API pool', async () => {
  let cooled = 0
  let directCalls = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(
          new Error('The request carries 24 inline images, above the 20-image budget; refusing to send a partially stripped prompt'),
          { code: 'IMAGE_BUDGET_EXCEEDED', status: 413 },
        )
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
    onQuotaExhausted: () => { cooled += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 413)
  assert.equal((await response.json()).error.code, 'IMAGE_BUDGET_EXCEEDED')
  assert.equal(cooled, 0)
  assert.equal(directCalls, 0)
})

test('createAutoFetch rethrows a caller abort but keeps an internal abort as JSON', async () => {
  const aborted = Object.assign(new Error('aborted'), { code: 'ABORTED', status: 499 })
  const fetchAuto = autoFetchFor({
    getBridge: () => ({
      fetch: async () => {
        throw aborted
      },
    }),
  })

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi'), signal: controller.signal }),
    /aborted/,
  )

  const internal = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(internal.status, 500)
  assert.equal((await internal.json()).error.code, 'ABORTED')
})

test('createAutoFetch sends non-chat paths straight to the direct engine', async () => {
  let bridgeCalls = 0
  let directUrl = ''
  const fetchAuto = autoFetchFor({
    getBridge: () => {
      bridgeCalls += 1
      return { fetch: async () => new Response('acp', { status: 200 }) }
    },
    directFetch: async (url) => {
      directUrl = url
      return new Response('models', { status: 200 })
    },
  })
  const response = await fetchAuto('https://api.mistral.ai/v1/models', { method: 'GET' })
  assert.equal(await response.text(), 'models')
  assert.equal(bridgeCalls, 0)
  assert.equal(directUrl, 'https://api.mistral.ai/v1/models')
})

test('createAutoFetch honours shouldUseDirect and reuses the buffered body', async () => {
  const seen = []
  const fetchAuto = autoFetchFor({
    getBridge: () => {
      throw new Error('the ACP engine must not run')
    },
    directFetch: async (url, init) => {
      seen.push(init.body)
      return new Response('direct', { status: 200 })
    },
    shouldUseDirect: ({ model }) => (model === 'codestral-latest' ? 'api-surface-model' : ''),
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi', 'codestral-latest') })
  assert.equal(response.headers.get('x-magpie-engine'), 'direct')
  assert.equal(seen.length, 1)
  assert.equal(JSON.parse(String(seen[0])).model, 'codestral-latest')
})

test('createAutoFetch never materialises a body above the buffering limit', async () => {
  let bridgeCalls = 0
  let received = ''
  const fetchAuto = autoFetchFor({
    getBridge: () => {
      bridgeCalls += 1
      return { fetch: async () => new Response('acp', { status: 200 }) }
    },
    directFetch: async (_url, init) => {
      received = await new Response(init.body).text()
      return new Response('direct', { status: 200 })
    },
  })
  const request = new Request(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(33 * 1024 * 1024) },
    body: 'tiny but declared huge',
  })
  const response = await fetchAuto(request)
  assert.equal(response.headers.get('x-magpie-engine'), 'direct')
  assert.equal(received, 'tiny but declared huge')
  assert.equal(bridgeCalls, 0)
})

test('createAutoFetch tees an oversized stream so the fallback still sees it whole', async () => {
  const chunk = new Uint8Array(1024 * 1024)
  let produced = 0
  let bridgeCalls = 0
  const body = new ReadableStream({
    pull(controller) {
      if (produced >= 33) {
        controller.close()
        return
      }
      produced += 1
      controller.enqueue(chunk.slice())
    },
  })
  const fetchAuto = autoFetchFor({
    getBridge: () => {
      bridgeCalls += 1
      return { fetch: async () => new Response('acp', { status: 200 }) }
    },
    directFetch: async (_url, init) => {
      const buffered = await new Response(init.body).arrayBuffer()
      return new Response(String(buffered.byteLength), { status: 200 })
    },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body })
  assert.equal(response.headers.get('x-magpie-engine'), 'direct')
  assert.equal(Number(await response.text()), 33 * 1024 * 1024)
  assert.equal(bridgeCalls, 0)
})

test('createAutoFetch keeps an oversized body on ACP when the fallback is off', async () => {
  let bridgeCalls = 0
  let directCalls = 0
  let received = ''
  const fetchAuto = autoFetchFor({
    canFallback: () => false,
    getBridge: () => ({
      fetch: async (_url, init) => {
        bridgeCalls += 1
        received = await new Response(init.body).text()
        return new Response('acp', { status: 200 })
      },
    }),
    directFetch: async () => {
      directCalls += 1
      return new Response('direct', { status: 200 })
    },
  })
  const request = new Request(CHAT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(33 * 1024 * 1024) },
    body: 'tiny but declared huge',
  })
  const response = await fetchAuto(request)
  assert.equal(response.headers.get('x-magpie-engine'), 'acp')
  assert.equal(bridgeCalls, 1)
  assert.equal(directCalls, 0)
  assert.equal(received, 'tiny but declared huge')
})

test('createAutoFetch never spends the API pool when the fallback is off', async () => {
  let directCalls = 0
  const directFetch = async () => {
    directCalls += 1
    return new Response('direct', { status: 200 })
  }

  const spent = autoFetchFor({
    canFallback: () => false,
    getBridge: () => ({ fetch: async () => new Response('nope', { status: 402 }) }),
    directFetch,
  })
  const spentResponse = await spent(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(spentResponse.status, 402)
  assert.equal((await spentResponse.json()).error.code, 'QUOTA')

  const missing = autoFetchFor({
    canFallback: () => false,
    getBridge: () => ({
      fetch: async () => {
        throw Object.assign(new Error('vibe-acp not found'), { code: 'CLI_NOT_FOUND', status: 500 })
      },
    }),
    directFetch,
  })
  const missingResponse = await missing(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(missingResponse.status, 500)
  assert.equal((await missingResponse.json()).error.code, 'CLI_NOT_FOUND')
  assert.equal(directCalls, 0)
})

test('classifyAcpError tells a dead key from a spent pool and a missing CLI', () => {
  const { classifyAcpError } = _internal
  const withCode = (code, status, message) => Object.assign(new Error(message ?? code), { code, status })

  // 402 / quota wording: the pool is spent, cool ACP down and fall back.
  assert.equal(classifyAcpError(withCode('AUTH_OR_QUOTA', 402, 'payment required')), 'quota')
  assert.equal(classifyAcpError(withCode('SOMETHING', undefined, 'insufficient credits')), 'quota')
  // 401 / invalid key: never cooled down, the key has to be re-verified.
  assert.equal(classifyAcpError(withCode('AUTH_INVALID', 401, 'invalid api key')), 'auth')
  assert.equal(classifyAcpError(withCode('AUTH', undefined, 'Unauthorized')), 'auth')
  // -32000 always carries status 402, so the wording has to decide: a dead key
  // must not cool the pool down and burn a request on the other one.
  assert.equal(classifyAcpError(withCode('AUTH_OR_QUOTA', 402, '401 Unauthorized')), 'auth')
  assert.equal(classifyAcpError(withCode('AUTH_OR_QUOTA', 402, 'Invalid API key provided')), 'auth')
  assert.equal(classifyAcpError(withCode('AUTH_OR_QUOTA', 402, '402 payment required')), 'quota')
  // A locally-detected limit is not a spent allowance: the client has to
  // compact or slow down, and the other pool must stay untouched.
  assert.equal(
    classifyAcpError(withCode('REPLAY_OVERFLOW', 413, 'The history transcript exceeds the 4194304-byte replay budget; refusing to send a silently truncated prompt')),
    'other',
  )
  assert.equal(classifyAcpError(withCode('RATE_LIMIT', 429, 'quota of 60 requests per minute exceeded')), 'other')
  assert.equal(
    classifyAcpError(withCode('IMAGE_BUDGET_EXCEEDED', 413, 'The request carries 24 inline images, above the 20-image budget; refusing to send a partially stripped prompt')),
    'other',
  )
  assert.equal(classifyAcpError(withCode('CONTEXT_WINDOW', 400, 'billing window is full')), 'other')
  assert.equal(classifyAcpError(withCode('REFUSAL', 400, 'payment policy')), 'other')
  // A CLI that is not there is an environment problem, not a quota one.
  assert.equal(classifyAcpError(withCode('CLI_NOT_FOUND', 500, 'vibe-acp not found')), 'unavailable')
  assert.equal(classifyAcpError(withCode('ENOENT')), 'unavailable')
  assert.equal(classifyAcpError(withCode('ACP_UNAVAILABLE')), 'unavailable')
  // Anything else stays an error for the caller instead of being retried.
  assert.equal(classifyAcpError(withCode('BAD_REQUEST', 400, 'nope')), 'other')
})

test('classifyAcpError splits a usage limit by the billing snapshot', () => {
  const { classifyAcpError } = _internal
  const limited = Object.assign(new Error("You're out of Vibe allowance."), {
    code: 'USAGE_LIMIT',
    status: 402,
    data: { model: 'mistral-large-4-0', reason: 'usage_limit' },
  })
  assert.equal(classifyAcpError(limited, { vibeExhausted: false }), 'model_denied')
  assert.equal(classifyAcpError(limited, { vibeExhausted: true }), 'quota')
  assert.equal(classifyAcpError(limited), 'quota')
  // vibe 3.2.3's own code needs no snapshot: upstream already disambiguated.
  assert.equal(
    classifyAcpError(Object.assign(new Error('upgrade required'), {
      code: 'MODEL_REQUIRES_UPGRADE',
      status: 403,
      data: { model: 'mistral-medium-latest', reason: 'model_requires_upgrade' },
    })),
    'model_denied',
  )
  assert.equal(
    classifyAcpError(Object.assign(new Error('allowance spent'), { code: 'USAGE_LIMIT', status: 402 })),
    'quota',
  )
})

const sseResponse = (body) => new Response(body, {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
})

test('createAutoFetch reports ACP as served only after the SSE stream closes', async () => {
  const routes = []
  const logs = []
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: a\n\n'))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  const fetchAuto = autoFetchFor({
    getBridge: () => ({ fetch: async () => sseResponse(body) }),
    isDebug: () => true,
    onRoute: (engine, reason) => routes.push([engine, reason]),
    log: (level, message) => logs.push(`${level}: ${message}`),
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 200)
  assert.deepEqual(routes, [], 'a stream is not "served" until it closes cleanly')
  assert.ok(!logs.includes('debug: engine auto: served by vibe-acp'))
  await response.text()
  assert.deepEqual(routes, [['acp', '']])
  assert.ok(logs.includes('debug: engine auto: served by vibe-acp'))
})

test('createAutoFetch never reports a mid-stream ACP failure as served', async () => {
  const routes = []
  const logs = []
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: a\n\n'))
      controller.error(new Error('connection lost'))
    },
  })
  const fetchAuto = autoFetchFor({
    getBridge: () => ({ fetch: async () => sseResponse(body) }),
    isDebug: () => true,
    onRoute: (engine, reason) => routes.push([engine, reason]),
    log: (level, message) => logs.push(`${level}: ${message}`),
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 200)
  await assert.rejects(() => response.text())
  assert.deepEqual(routes, [])
  assert.ok(!logs.some((line) => line.includes('served by vibe-acp')))
})

test('createAutoFetch clears the quota cooldown immediately for a non-streaming success', async () => {
  // O-1: a complete (non-SSE) 2xx must clear the 402 cooldown at once, unlike a
  // stream that only counts once it closes cleanly.
  let succeeded = 0
  const fetchAuto = autoFetchFor({
    getBridge: () => ({ fetch: async () => new Response('acp', { status: 200 }) }),
    onSuccess: () => { succeeded += 1 },
  })
  const response = await fetchAuto(CHAT_URL, { method: 'POST', body: autoBody('hi') })
  assert.equal(response.status, 200)
  assert.equal(succeeded, 1, 'a non-streaming 2xx clears the cooldown on hand-back')
  assert.equal(await response.text(), 'acp')
  assert.equal(succeeded, 1)
})

test('createRouteNotifier dedupes the route log per key, not globally', () => {
  const logs = []
  const noteRoute = _internal.createRouteNotifier((level, message) => logs.push(`${level}: ${message}`))
  noteRoute('key-a', 'acp')
  noteRoute('key-a', 'acp') // same key, same route: deduped
  noteRoute('key-b', 'acp') // different key still logs
  noteRoute('key-a', 'direct', 'acp-fallback') // key-a route change logs
  noteRoute('key-a', 'direct', 'acp-fallback') // deduped
  noteRoute('key-b', 'direct', 'acp-fallback') // key-b route change logs
  assert.deepEqual(logs, [
    'info: engine auto: serving via acp (Monthly Vibe)',
    'info: engine auto: serving via acp (Monthly Vibe)',
    'info: engine auto: serving via direct (Platform API credits; reason=acp-fallback)',
    'info: engine auto: serving via direct (Platform API credits; reason=acp-fallback)',
  ])
})
