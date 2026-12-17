import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { AcpBridge } from '../src/acp/runtime.mjs'
import { mapError } from '../src/acp/turn.mjs'
import { offeredModelsPath } from '../src/acp/config.mjs'
import {
  STATIC_VIBE_MODELS,
  isFallbackModels,
  markFallback,
  modelCatalogSignature,
  narrowModelsToOffered,
  readOfferedModels,
} from '../src/core.mjs'
import { server } from '../index.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const fake = join(here, '..', 'fixtures', 'fake-vibe-acp.mjs')
const KEY = 'test-key'

const payload = (extra = {}) => ({
  model: 'mistral-medium-latest',
  messages: [{ role: 'user', content: 'hello' }],
  stream: true,
  ...extra,
})

const request = (body) => ({
  method: 'POST',
  headers: new Headers({
    'content-type': 'application/json',
    'x-session-id': body.session,
  }),
  body: JSON.stringify(body.payload),
})

function bridge(options = {}, apiKey = KEY) {
  return new AcpBridge({
    apiKey,
    options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [fake],
      firstOutputMs: 5_000,
      idleMs: 5_000,
      relayAfterMs: 1_000,
      ...options,
    },
  })
}

const withHome = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-offered-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a catalog signature follows the ids, not their order or their data', () => {
  const a = { 'x-1': { limit: { context: 1 } }, 'y-2': {} }
  const b = { 'y-2': { variants: { high: {} } }, 'x-1': {} }
  assert.equal(modelCatalogSignature(a), modelCatalogSignature(b), 'order and payload do not matter')
  assert.notEqual(modelCatalogSignature(a), modelCatalogSignature({ 'x-1': {}, 'z-3': {} }), 'a different id set differs')
  assert.equal(modelCatalogSignature({}), modelCatalogSignature(undefined))
})

test('narrowing keeps what the child offered and drops the rest', () => {
  const models = {
    'mistral-medium-latest': {},
    'mistral-large-4-0': {},
    'deepseek-v4-1-flash-1017': {},
    'mistral-vibe-cli-latest': {},
    'mistral-vibe-cli-with-tools': {},
    'mistral-vibe-cli-fast': {},
  }
  const narrowed = narrowModelsToOffered(models, { 'deepseek-v4-1-flash-1017': {} })
  assert.deepEqual(Object.keys(narrowed).sort(), ['deepseek-v4-1-flash-1017', 'mistral-vibe-cli-fast'])
  assert.equal(models['mistral-medium-latest'] !== undefined, true, 'the caller\'s map is untouched')
})

test('narrowing keeps the CLI aliases with the model they stand for', () => {
  const models = {
    'mistral-medium-latest': {},
    'mistral-vibe-cli-latest': {},
    'mistral-vibe-cli-with-tools': {},
    'mistral-vibe-cli-fast': {},
  }
  const kept = narrowModelsToOffered(models, { 'mistral-medium-latest': {} })
  assert.deepEqual(Object.keys(kept).sort(), [
    'mistral-medium-latest',
    'mistral-vibe-cli-fast',
    'mistral-vibe-cli-latest',
    'mistral-vibe-cli-with-tools',
  ])
})

test('narrowing matches aliases by canonical id and keeps the fallback mark', () => {
  const models = markFallback({ 'mistral-medium': {}, 'mistral-large-latest': {}, 'codestral-latest': {} })
  const kept = narrowModelsToOffered(models, { 'mistral-large-4-0': {} })
  assert.deepEqual(Object.keys(kept), ['mistral-large-latest'])
  assert.equal(isFallbackModels(kept), true, 'the host must still know this list is not live')
  assert.equal(Object.keys(kept).includes('Symbol(magpie.fellBack)'), false, 'the mark stays non-enumerable')
})

test('an empty offer leaves the list alone', () => {
  const models = { 'mistral-medium-latest': {} }
  assert.equal(narrowModelsToOffered(models, {}), models)
  assert.equal(narrowModelsToOffered(models, null), models)
})

test('the offered snapshot is read back with its signature and preference', () => withHome((dir) => {
  const file = join(dir, 'offered-models.json')
  writeFileSync(file, JSON.stringify({
    catalogSig: 'sig-1',
    collectedAt: '2026-12-17T00:00:00.000Z',
    preferred: 'deepseek-v4-1-flash-1017',
    models: { 'deepseek-v4-1-flash-1017': { thinking: ['high'] } },
  }))
  const snapshot = readOfferedModels(file)
  assert.equal(snapshot.catalogSig, 'sig-1')
  assert.equal(snapshot.preferred, 'deepseek-v4-1-flash-1017')
  assert.deepEqual(snapshot.models['deepseek-v4-1-flash-1017'].thinking, ['high'])
  writeFileSync(file, '{ not json')
  assert.equal(readOfferedModels(file), null)
  assert.equal(readOfferedModels(join(dir, 'missing.json')), null)
}))

test('a model the child does not know is the caller\'s mistake, a lost session is not', () => {
  const model = mapError({ rpc: { code: -32602, message: 'Unknown model: mistral-medium-latest' } })
  assert.equal(model.code, 'MODEL_UNAVAILABLE')
  assert.equal(model.status, 400)
  const session = mapError({
    rpc: { code: -32602, message: 'Session not found: abc', data: { session_id: 'abc' } },
  })
  assert.notEqual(session.status, 400)
  assert.notEqual(session.code, 'MODEL_UNAVAILABLE')
})

test('a child reporting its catalog writes it per key, with a frozen signature', () => withHome(async (dir) => {
  const acp = bridge({
    sessionsDir: dir,
    catalogSignature: () => 'sig-live',
    vibeAcpArgs: [fake, '--thinking=off,high', '--offered-models=mistral-medium-latest,deepseek-v4-1-flash-1017', '--offered-preferred=deepseek-v4-1-flash-1017'],
  })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'harvest-1', payload: payload() }))
    assert.equal(res.status, 200)
    await res.text()
    // The write is queued behind the turn; give the chain a tick to land.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const file = offeredModelsPath(KEY, dir)
    const snapshot = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(snapshot.catalogSig, 'sig-live')
    assert.equal(snapshot.preferred, 'deepseek-v4-1-flash-1017')
    assert.deepEqual(Object.keys(snapshot.models).sort(), ['deepseek-v4-1-flash-1017', 'mistral-medium-latest'])
    assert.deepEqual(snapshot.models['mistral-medium-latest'].thinking, ['off', 'high'], 'the running model keeps its levels')
  } finally {
    await acp.dispose()
  }
}))

test('a recycled bridge opens a request without a model on the account\'s own choice', () => withHome(async (dir) => {
  const args = [fake, '--thinking=off,high', '--offered-models=mistral-medium-latest,deepseek-v4-1-flash-1017', '--offered-preferred=deepseek-v4-1-flash-1017']
  const first = bridge({ sessionsDir: dir, vibeAcpArgs: args })
  try {
    await (await first.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'pref-1', payload: payload() }))).text()
    await new Promise((resolve) => setTimeout(resolve, 50))
  } finally {
    await first.dispose()
  }
  const second = bridge({ sessionsDir: dir, vibeAcpArgs: args })
  try {
    const res = await second.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'pref-2',
      payload: payload({ model: undefined }),
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /"content":"ok:/)
    const conv = [...second.conversations.values()][0]
    assert.equal(conv.model, 'deepseek-v4-1-flash-1017')
  } finally {
    await second.dispose()
  }
}))

test('a preferred model the catalog no longer lists is not used', () => withHome(async (dir) => {
  mkdirSync(dirname(offeredModelsPath(KEY, dir)), { recursive: true })
  writeFileSync(offeredModelsPath(KEY, dir), JSON.stringify({
    catalogSig: 'sig-old',
    preferred: 'mistral-medium-3.5',
    models: { 'deepseek-v4-1-flash-1017': {} },
  }))
  const acp = bridge({ sessionsDir: dir })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'pref-3',
      payload: payload({ model: undefined }),
    }))
    await res.text()
    const conv = [...acp.conversations.values()][0]
    assert.equal(conv.model, 'mistral-medium-latest', 'a stale preference falls back to the built-in default')
  } finally {
    await acp.dispose()
  }
}))

// ---- the host's list ------------------------------------------------------

const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })

function mockVibe(state = {}) {
  return async (input, init = {}) => {
    const url = new URL(typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input))
    if (url.pathname === '/api/vibe/whoami') {
      return json({ plan_name: 'Vibe Pro', plan_type: 'CHAT', has_paid_vibe_entitlement: true, customer_id: 'c1' })
    }
    if (url.pathname === '/v1/model-catalog') {
      if (state.catalogDown) throw new TypeError('fetch failed')
      return json({ models: state.catalog ?? [
        { id: 'mistral-medium-latest', label: 'Medium', max_context_length: 1_048_576 },
        { id: 'deepseek-v4-1-flash-1017', label: 'DeepSeek', max_context_length: 1_048_576 },
      ] })
    }
    if (url.pathname === '/v1/models') {
      if (state.catalogDown) throw new TypeError('fetch failed')
      return json({ data: [] })
    }
    return json({})
  }
}

const optionsFor = (fetchImpl, extra = {}) => ({
  baseUrl: 'http://mock.local/v1',
  consoleBase: 'http://mock.local',
  fetch: fetchImpl,
  whoamiRetryMs: 0,
  ...extra,
})

const writeOffered = (dir, key, value) => {
  const file = offeredModelsPath(key, dir)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}

test('the host list drops models the child does not offer', () => withHome(async (dir) => {
  const hooks = await server({}, optionsFor(mockVibe(), { engine: 'acp', sessionsDir: dir }))
  const first = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(first['mistral-medium-latest'], 'the first list is the catalog, untouched')
  writeOffered(dir, KEY, {
    catalogSig: modelCatalogSignature(first),
    preferred: 'deepseek-v4-1-flash-1017',
    models: { 'deepseek-v4-1-flash-1017': {} },
  })
  const second = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(second['mistral-medium-latest'], undefined)
  assert.ok(second['deepseek-v4-1-flash-1017'])
  assert.ok(second['mistral-vibe-cli-fast'], 'the fast alias is not in the catalog and stays')
  await hooks.close()
}))

test('a snapshot from another catalog never narrows this one', () => withHome(async (dir) => {
  const hooks = await server({}, optionsFor(mockVibe(), { engine: 'acp', sessionsDir: dir }))
  await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  writeOffered(dir, KEY, {
    catalogSig: 'some-other-signature',
    preferred: 'deepseek-v4-1-flash-1017',
    models: { 'deepseek-v4-1-flash-1017': {} },
  })
  const list = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(list['mistral-medium-latest'])
  await hooks.close()
}))

test('a fallback list is never narrowed, even against its own signature', () => withHome(async (dir) => {
  const down = await server({}, optionsFor(mockVibe({ catalogDown: true }), { engine: 'acp', sessionsDir: dir }))
  const fallbackList = await down.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.equal(isFallbackModels(fallbackList), true)
  writeOffered(dir, KEY, {
    catalogSig: modelCatalogSignature(fallbackList),
    preferred: 'deepseek-v4-1-flash-1017',
    models: { 'deepseek-v4-1-flash-1017': {} },
  })
  const again = await down.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(again['mistral-medium-latest'], 'offline is not evidence a model is gone')
  await down.close()
}))

test('the direct engine ignores an offered snapshot entirely', () => withHome(async (dir) => {
  const hooks = await server({}, optionsFor(mockVibe(), { engine: 'direct', sessionsDir: dir }))
  const first = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  writeOffered(dir, KEY, {
    catalogSig: modelCatalogSignature(first),
    preferred: 'deepseek-v4-1-flash-1017',
    models: { 'deepseek-v4-1-flash-1017': {} },
  })
  const list = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.ok(list['mistral-medium-latest'], 'there is no child behind a direct list')
  await hooks.close()
}))

test('the thinking levels a recycled child reported still shape the list', () => withHome(async (dir) => {
  const hooks = await server({}, optionsFor(mockVibe(), { engine: 'acp', sessionsDir: dir }))
  const first = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  writeOffered(dir, KEY, {
    catalogSig: modelCatalogSignature(first),
    preferred: 'deepseek-v4-1-flash-1017',
    models: { 'deepseek-v4-1-flash-1017': { thinking: ['off', 'max'] } },
  })
  const list = await hooks.provider.models({ models: {} }, { auth: { key: KEY } })
  assert.deepEqual(Object.keys(list['deepseek-v4-1-flash-1017'].variants).sort(), ['max', 'none'])
  assert.ok(STATIC_VIBE_MODELS['mistral-medium-latest'], 'the static table is still the last resort')
  await hooks.close()
}))
