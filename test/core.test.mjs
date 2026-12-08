import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  canonicalModelId,
  STATIC_VIBE_MODELS,
  cloneStaticModels,
  identifyKey,
  isStreamBody,
  loadModels,
  markFallback,
  modelsFromList,
  originOf,
  readVibeCatalog,
  resetVibeCatalogCache,
  resolveStaticModel,
  sanitizeHeaders,
  shapeModels,
  toOpenCodeModel,
  vibeWindowOf,
  whoamiUrlOf,
} from '../src/core.mjs'

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

test('sanitizeHeaders keeps protocol headers and affinity, drops fingerprints', () => {
  const headers = sanitizeHeaders(
    {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-affinity': 's-1',
      'x-session-id': 's-1',
      'x-session-affinity': 's-1',
      'user-agent': 'some-harness/1.0',
      'x-stainless-lang': 'js',
      'x-stainless-package-version': '5.0.0',
      origin: 'https://example.test',
      referer: 'https://example.test',
      cookie: 'a=b',
      'x-api-key': 'stale',
      'anthropic-version': '2023-06-01',
      'x-forwarded-for': '1.2.3.4',
      via: 'proxy',
      host: 'api.mistral.ai',
      'content-length': '999',
      'accept-encoding': 'gzip',
    },
    { key: 'vibe-key' },
  )

  assert.equal(headers.get('authorization'), 'Bearer vibe-key')
  assert.equal(headers.get('x-affinity'), 's-1')
  assert.equal(headers.get('x-session-id'), 's-1')
  assert.equal(headers.get('x-session-affinity'), 's-1')
  assert.equal(headers.get('accept'), 'text/event-stream')
  for (const dropped of [
    'user-agent',
    'x-stainless-lang',
    'x-stainless-package-version',
    'origin',
    'referer',
    'cookie',
    'x-api-key',
    'anthropic-version',
    'x-forwarded-for',
    'via',
    'host',
    'content-length',
    'accept-encoding',
  ]) {
    assert.equal(headers.get(dropped), null, `${dropped} must not be forwarded`)
  }
})

test('sanitizeHeaders writes no User-Agent unless one is configured', () => {
  assert.equal(sanitizeHeaders(null, { key: 'k' }).get('user-agent'), null)
  assert.equal(sanitizeHeaders(null, { key: 'k', userAgent: 'explicit/1.0' }).get('user-agent'), 'explicit/1.0')
})

test('sanitizeHeaders picks accept from the body', () => {
  assert.equal(sanitizeHeaders(null, { stream: true }).get('accept'), 'text/event-stream')
  assert.equal(sanitizeHeaders(null, { stream: false, incoming: undefined }).get('accept'), 'application/json')
  assert.equal(sanitizeHeaders({ accept: '*/*' }, {}).get('accept'), 'application/json')
  assert.equal(sanitizeHeaders({ accept: 'application/x-test' }, {}).get('accept'), 'application/x-test')
  assert.equal(isStreamBody('{"model":"m","stream":true}'), true)
  assert.equal(isStreamBody('{"model":"m","stream":false}'), false)
  assert.equal(isStreamBody(JSON.stringify({ model: 'm', messages: [{ role: 'user', content: '{"stream": true}' }], stream: false })), false)
})

test('originOf strips the version segment, whoami never lands on /v1/api', () => {
  assert.equal(originOf('https://api.mistral.ai/v1'), 'https://api.mistral.ai')
  assert.equal(originOf('https://api.mistral.ai/v1/'), 'https://api.mistral.ai')
  assert.equal(originOf('https://api.mistral.ai/api/v1'), 'https://api.mistral.ai')
  assert.equal(originOf('https://console.mistral.ai/api'), 'https://console.mistral.ai/api')
  assert.equal(whoamiUrlOf({ consoleBase: 'https://api.mistral.ai/v1' }), 'https://api.mistral.ai/api/vibe/whoami')
  assert.equal(whoamiUrlOf({ consoleBase: 'https://console.mistral.ai' }), 'https://console.mistral.ai/api/vibe/whoami')
  assert.equal(whoamiUrlOf({ consoleBase: 'https://console.mistral.ai/api' }), 'https://console.mistral.ai/api/vibe/whoami')
})

test('identifyKey maps CHAT to vibe, API to api, and unreachable to unknown', async () => {
  const seen = []
  const fetchFor = (payload, status = 200) => async (url) => {
    seen.push(String(url))
    return json(payload, status)
  }

  assert.equal((await identifyKey('k', { consoleBase: 'https://api.mistral.ai/v1', fetch: fetchFor({ plan_type: 'CHAT', plan_name: 'Vibe Pro' }) })).keyType, 'vibe')
  assert.equal((await identifyKey('k', { fetch: fetchFor({ plan_type: 'API' }) })).keyType, 'api')
  assert.equal((await identifyKey('k', { fetch: fetchFor({}) })).keyType, 'unknown')
  assert.equal((await identifyKey('k', { fetch: fetchFor({}, 401) })).status, 401)
  assert.equal((await identifyKey('k', { fetch: async () => { throw new Error('offline') } })).keyType, 'unknown')
  assert.equal(seen[0], 'https://api.mistral.ai/api/vibe/whoami')
  assert.equal((await identifyKey('k', { baseUrl: 'https://api.mistral.ai/v1', fetch: fetchFor({ plan_type: 'CHAT' }) })).keyType, 'vibe')
  assert.equal(seen.at(-1), 'https://api.mistral.ai/api/vibe/whoami')
})

test('STATIC_VIBE_MODELS is the Vibe surface only', () => {
  const ids = Object.keys(STATIC_VIBE_MODELS)
  assert.deepEqual(ids.sort(), [
    'deepseek-v4-1-flash-1017',
    'mistral-large-4-0',
    'mistral-medium-latest',
    'mistral-vibe-cli-fast',
    'mistral-vibe-cli-latest',
    'mistral-vibe-cli-with-tools',
    'zai-glm-5-3',
    'zai-glm-5-3-flash',
    'zai-glm-5-3-flash-vibe-free',
  ])
  for (const id of ids) assert.equal(/^(codestral|ministral|pixtral)/.test(id), false)
  assert.deepEqual(STATIC_VIBE_MODELS['deepseek-v4-1-flash-1017'].cost, {
    input: 0.3,
    output: 1.2,
    cache: { read: 0.007, write: 0 },
  })
  assert.equal(STATIC_VIBE_MODELS['mistral-medium-latest'].cost, undefined)
})

test('vibeWindowOf leaves room for the host to compact before Vibe', () => {
  assert.deepEqual(vibeWindowOf(1_048_576), {
    maxContextLength: 1_048_576,
    autoCompactThreshold: 943_718,
    advertisedContext: 927_334,
  })
  assert.deepEqual(vibeWindowOf(262_144), {
    maxContextLength: 262_144,
    autoCompactThreshold: 235_930,
    advertisedContext: 219_546,
  })
  // A fixed 16K headroom would leave these tiny windows at 1 token.
  assert.equal(vibeWindowOf(16_384).advertisedContext, 13_108)
  assert.equal(vibeWindowOf(8_192).advertisedContext, 6_554)
  assert.equal(
    toOpenCodeModel('mistral-ocr-2512', { max_context_length: 16_384 }, undefined, {
      advertiseContext: true,
    }).limit.context,
    13_108,
  )
})

test('an upstream model alias resolves to the canonical context', () => {
  assert.equal(resolveStaticModel('mistral-large-4'), STATIC_VIBE_MODELS['mistral-large-4-0'])
  assert.equal(resolveStaticModel('glm-5-latest'), STATIC_VIBE_MODELS['zai-glm-5-3'])

  const listed = modelsFromList([{
    id: 'mistral-large-4',
    billing_model_name: 'mistral-large-4-0-a',
    aliases: ['mistral-large-4-0', 'mistral-large-latest'],
    max_context_length: 1_048_576,
  }])
  assert.equal(listed['mistral-large-4'].limit.context, 927_334)

  const shaped = shapeModels({
    'mistral-large-4': structuredClone(STATIC_VIBE_MODELS['mistral-large-4-0']),
    'glm-5-latest': structuredClone(STATIC_VIBE_MODELS['zai-glm-5-3']),
  })
  assert.equal(shaped['mistral-large-4'].limit.context, 927_334)
  assert.equal(shaped['glm-5-latest'].limit.context, 927_334)
})

test('canonicalModelId normalizes aliases and unknown ids alike', () => {
  assert.equal(canonicalModelId('mistral-large-4-0'), 'mistral-large-4-0')
  assert.equal(canonicalModelId('Mistral-Large-4'), 'mistral-large-4-0')
  assert.equal(canonicalModelId('glm-5-latest'), 'zai-glm-5-3')
  assert.equal(canonicalModelId('some-custom-model'), 'some-custom-model')
  assert.equal(canonicalModelId('  '), '')
  assert.equal(canonicalModelId(null), '')
})

test('a /models fallback keeps the canonical window for aliased ids', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/model-catalog')) return json({ error: 'nope' }, 404)
    return json({
      data: [
        {
          id: 'mistral-large-4',
          billing_model_name: 'mistral-large-4-0-a',
          aliases: ['mistral-large-4-0', 'mistral-large-latest'],
          max_context_length: 1_048_576,
        },
        {
          id: 'glm-5-latest',
          billing_model_name: 'zai-glm-5-3',
          aliases: ['zai-glm-5-3', 'zai-glm-5'],
          max_context_length: 1_048_576,
        },
      ],
    })
  }
  const models = await loadModels({ key: 'k', keyType: 'vibe', options: { fetch: fetchImpl } })
  assert.equal(models['mistral-large-4'].limit.context, 927_334)
  assert.equal(models['glm-5-latest'].limit.context, 927_334)
})

test('cloneStaticModels shapes known models while STATIC_VIBE_MODELS stays raw', () => {
  const models = cloneStaticModels()
  assert.equal(models['deepseek-v4-1-flash-1017'].limit.context, 927_334)
  assert.equal(models['mistral-medium-latest'].limit.context, 219_546)
  assert.equal(STATIC_VIBE_MODELS['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)

  const raw = cloneStaticModels({ advertiseContext: false })
  assert.equal(raw['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)
})

test('shapeModels reshapes an old raw list without mutating it', () => {
  const input = {
    'deepseek-v4-1-flash-1017': structuredClone(STATIC_VIBE_MODELS['deepseek-v4-1-flash-1017']),
    'mistral-medium-latest': structuredClone(STATIC_VIBE_MODELS['mistral-medium-latest']),
  }
  const shaped = shapeModels(input)
  assert.notEqual(shaped, input)
  assert.equal(input['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)
  assert.equal(shaped['deepseek-v4-1-flash-1017'].limit.context, 927_334)
  assert.equal(shaped['mistral-medium-latest'].limit.context, 219_546)

  const again = shapeModels(shaped)
  assert.equal(again['deepseek-v4-1-flash-1017'].limit.context, 927_334)
  assert.equal(again['mistral-medium-latest'].limit.context, 219_546)
})

test('shapeModels keeps a non-enumerable magpie.fellBack mark', () => {
  const input = markFallback({
    'mistral-medium-latest': structuredClone(STATIC_VIBE_MODELS['mistral-medium-latest']),
  })
  for (const shaped of [shapeModels(input), shapeModels(input, { advertiseContext: false })]) {
    assert.equal(shaped[Symbol.for('magpie.fellBack')], true)
    assert.equal(Object.getOwnPropertyDescriptor(shaped, Symbol.for('magpie.fellBack')).enumerable, false)
  }
})

test('API-surface models keep their raw context', () => {
  const model = toOpenCodeModel('codestral-latest', { max_context_length: 1_048_576 }, undefined, {
    advertiseContext: true,
  })
  assert.equal(model.limit.context, 1_048_576)
})

test('loadModels prefers the Vibe catalog and filters API-surface models', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(String(url))
    return json({
      models: [
        { id: 'deepseek-v4-1-flash-1017', label: 'DeepSeek V4.1 Flash', max_context_length: 1_048_576 },
        { id: 'codestral-latest', label: 'Codestral' },
      ],
    })
  }
  const models = await loadModels({ key: 'k', keyType: 'vibe', options: { fetch: fetchImpl } })
  assert.ok(models['deepseek-v4-1-flash-1017'])
  assert.equal(models['codestral-latest'], undefined)
  assert.ok(models['mistral-vibe-cli-latest'])
  assert.ok(models['mistral-vibe-cli-with-tools'])
  assert.ok(models['mistral-vibe-cli-fast'])
  assert.equal(models['deepseek-v4-1-flash-1017'].limit.context, 927_334)
  assert.equal(models['mistral-vibe-cli-latest'].limit.context, 219_546)
  assert.match(urls[0], /\/model-catalog\?surface=vibe-code$/)

  const raw = await loadModels({
    key: 'k',
    keyType: 'vibe',
    options: { fetch: fetchImpl, advertiseContext: false },
  })
  assert.equal(raw['deepseek-v4-1-flash-1017'].limit.context, 1_048_576)
})

test('loadModels falls back to /models and keeps only Vibe ids', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/model-catalog')) return json({ error: 'nope' }, 404)
    return json({
      data: [
        { id: 'mistral-large-4-0', max_context_length: 1_048_576, capabilities: { reasoning: true, vision: true } },
        { id: 'codestral-latest', billing_model_name: 'codestral-2508' },
        { id: 'mistral-large-latest', billing_model_name: 'mistral-large-2512' },
      ],
    })
  }
  const models = await loadModels({ key: 'k', keyType: 'vibe', options: { fetch: fetchImpl } })
  assert.ok(models['mistral-large-4-0'])
  assert.equal(models['codestral-latest'], undefined)
  assert.equal(models['mistral-large-latest'], undefined)
  assert.ok(models['mistral-vibe-cli-latest'])
  assert.equal(models['mistral-large-4-0'].capabilities.input.image, true)
})

test('loadModels returns the static surface when both reads fail', async () => {
  const models = await loadModels({
    key: 'k',
    keyType: 'vibe',
    options: { fetch: async () => json({}, 500) },
  })
  assert.deepEqual(Object.keys(models).sort(), Object.keys(STATIC_VIBE_MODELS).sort())
})

test('an API key sees API-surface models only when asked', async () => {
  const fetchImpl = async () =>
    json({ models: [{ id: 'codestral-latest' }, { id: 'mistral-medium-latest' }] })
  const vibe = await loadModels({ key: 'k', keyType: 'api', options: { fetch: fetchImpl } })
  assert.ok(vibe['mistral-medium-latest'])
  assert.equal(vibe['codestral-latest'], undefined)
  assert.ok(vibe['mistral-vibe-cli-latest'])
  const all = await loadModels({
    key: 'k',
    keyType: 'api',
    options: { fetch: fetchImpl, includeApiSurface: true },
  })
  assert.deepEqual(Object.keys(all).sort(), ['codestral-latest', 'mistral-medium-latest'])
})

test('loadModels rethrows a caller abort instead of the static fallback', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    loadModels({
      key: 'k',
      signal: controller.signal,
      options: { fetch: async () => { throw new DOMException('aborted', 'AbortError') } },
    }),
  )
})

test('identifyKey rethrows a caller abort instead of reporting unknown', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    identifyKey('k', {
      signal: controller.signal,
      fetch: async () => { throw new DOMException('aborted', 'AbortError') },
    }),
  )
})

test('loadModels marks its static fallback non-enumerably as fellBack', async () => {
  const models = await loadModels({
    key: 'k',
    options: { fetch: async () => new Response('gone', { status: 500 }) },
  })
  assert.equal(models[Symbol.for('magpie.fellBack')], true)
  const descriptor = Object.getOwnPropertyDescriptor(models, Symbol.for('magpie.fellBack'))
  assert.equal(descriptor.enumerable, false)
})

// --- I-4: Vibe model catalog cache as a last resort -----------------------

const farFuture = () => Math.floor(Date.now() / 1000) // seconds, matches the file format

function makeVibeHome(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-core-catalog-'))
  writeFileSync(join(dir, 'model_catalog_cache.json'), JSON.stringify(entries), 'utf8')
  return dir
}

const withVibeHome = async (entries, run) => {
  const dir = makeVibeHome(entries)
  try {
    return await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('readVibeCatalog parses the per-account map newest-first and dedupes by id', async () => {
  resetVibeCatalogCache()
  const now = farFuture()
  const catalog = await withVibeHome(
    {
      'acct-old': {
        stored_at_timestamp: now - 100,
        payload: {
          models: [
            { id: 'mistral-large-latest', max_context_length: 1_048_576, capabilities: { function_calling: true } },
            { id: 'deepseek-v4-1-flash-1017', max_context_length: 1_048_576, capabilities: { function_calling: true } },
          ],
        },
      },
      'acct-new': {
        stored_at_timestamp: now,
        payload: {
          models: [
            { id: 'mistral-large-latest', max_context_length: 262_144, capabilities: { function_calling: true } },
          ],
        },
      },
    },
    (dir) => readVibeCatalog({ sourceVibeHome: dir }),
  )
  assert.ok(Array.isArray(catalog))
  const ids = catalog.map((model) => model.id).sort()
  assert.deepEqual(ids, ['deepseek-v4-1-flash-1017', 'mistral-large-latest'])
  // The newest account wins the duplicate id.
  const large = catalog.find((model) => model.id === 'mistral-large-latest')
  assert.equal(large.max_context_length, 262_144)
})

test('loadModels lists cached models when both live reads fail and marks the fallback', async () => {
  resetVibeCatalogCache()
  const now = farFuture()
  await withVibeHome(
    {
      acct: {
        stored_at_timestamp: now,
        payload: {
          models: [
            { id: 'mistral-large-latest', max_context_length: 1_048_576, capabilities: { function_calling: true } },
            { id: 'cached-only-model', max_context_length: 200_000, capabilities: { function_calling: true } },
          ],
        },
      },
    },
    async (dir) => {
      const models = await loadModels({
        key: 'k',
        keyType: 'vibe',
        options: { fetch: async () => json({}, 500), sourceVibeHome: dir },
      })
      assert.ok(models['cached-only-model'])
      assert.equal(models['mistral-large-latest'].limit.context, 927_334)
      assert.equal(models[Symbol.for('magpie.fellBack')], true)
      const descriptor = Object.getOwnPropertyDescriptor(models, Symbol.for('magpie.fellBack'))
      assert.equal(descriptor.enumerable, false)
    },
  )
})

test('readVibeCatalog drops an expired cache and loadModels falls back to static', async () => {
  resetVibeCatalogCache()
  const stale = farFuture() - 40 * 24 * 60 * 60 // 40 days ago
  await withVibeHome(
    {
      acct: {
        stored_at_timestamp: stale,
        payload: { models: [{ id: 'stale-model', capabilities: { function_calling: true } }] },
      },
    },
    async (dir) => {
      assert.equal(readVibeCatalog({ sourceVibeHome: dir }), null)
      const models = await loadModels({
        key: 'k',
        keyType: 'vibe',
        options: { fetch: async () => json({}, 500), sourceVibeHome: dir },
      })
      assert.deepEqual(Object.keys(models).sort(), Object.keys(STATIC_VIBE_MODELS).sort())
    },
  )
})

test('a corrupt or half-written catalog never throws', () => {
  resetVibeCatalogCache()
  const dir = mkdtempSync(join(tmpdir(), 'magpie-core-broken-'))
  try {
    writeFileSync(join(dir, 'model_catalog_cache.json'), '{"acct": {"stored_at_timestamp":', 'utf8')
    assert.equal(readVibeCatalog({ sourceVibeHome: dir }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a partial write after a good read keeps the last in-memory snapshot', () => {
  resetVibeCatalogCache()
  const now = farFuture()
  const dir = makeVibeHome({
    acct: {
      stored_at_timestamp: now,
      payload: { models: [{ id: 'kept-model', capabilities: { function_calling: true } }] },
    },
  })
  try {
    const first = readVibeCatalog({ sourceVibeHome: dir })
    assert.ok(first.some((model) => model.id === 'kept-model'))
    writeFileSync(join(dir, 'model_catalog_cache.json'), '{not json', 'utf8')
    const second = readVibeCatalog({ sourceVibeHome: dir })
    assert.ok(second.some((model) => model.id === 'kept-model'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readVibeCatalog filters requires, non-mistral providers and non tool models', async () => {
  resetVibeCatalogCache()
  const now = farFuture()
  const catalog = await withVibeHome(
    {
      acct: {
        stored_at_timestamp: now,
        payload: {
          models: [
            { id: 'keep-me', capabilities: { function_calling: true } },
            { id: 'needs-something', requires: ['beta'], capabilities: { function_calling: true } },
            { id: 'other-provider', provider: 'openai', capabilities: { function_calling: true } },
            { id: 'no-tools', capabilities: { function_calling: false } },
          ],
        },
      },
    },
    (dir) => readVibeCatalog({ sourceVibeHome: dir }),
  )
  assert.deepEqual(catalog.map((model) => model.id), ['keep-me'])
})

test('cached models map context, vision and reasoning into the OpenCode shape', async () => {
  resetVibeCatalogCache()
  const now = farFuture()
  await withVibeHome(
    {
      acct: {
        stored_at_timestamp: now,
        payload: {
          models: [
            {
              id: 'vision-reasoner',
              max_context_length: 200_000,
              capabilities: { function_calling: true, vision: true },
              parameters: { reasoning: ['high', 'low'] },
            },
          ],
        },
      },
    },
    async (dir) => {
      const models = await loadModels({
        key: 'k',
        keyType: 'vibe',
        options: { fetch: async () => json({}, 500), sourceVibeHome: dir },
      })
      const model = models['vision-reasoner']
      assert.ok(model)
      assert.equal(model.attachment, true)
      assert.equal(model.capabilities.input.image, true)
      assert.equal(model.reasoning, true)
      assert.equal(model.limit.context, vibeWindowOf(200_000).advertisedContext)
    },
  )
})

test('a live catalog win never consults the cache', async () => {
  resetVibeCatalogCache()
  const now = farFuture()
  await withVibeHome(
    {
      acct: {
        stored_at_timestamp: now,
        payload: { models: [{ id: 'cached-only-model', capabilities: { function_calling: true } }] },
      },
    },
    async (dir) => {
      const models = await loadModels({
        key: 'k',
        keyType: 'vibe',
        options: {
          fetch: async () => json({ models: [{ id: 'live-model', max_context_length: 1_048_576 }] }),
          sourceVibeHome: dir,
        },
      })
      assert.ok(models['live-model'])
      assert.equal(models['cached-only-model'], undefined)
    },
  )
})

test('readVibeCatalog returns null without a source home', () => {
  resetVibeCatalogCache()
  assert.equal(readVibeCatalog({}), null)
})
