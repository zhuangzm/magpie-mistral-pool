import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpBridge } from '../src/acp/runtime.mjs'
import { buildChildEnv, cmdShimArgv, prepareVibeHome, pruneSessionsDir, resolveModelSpec, resolveVibeAcp, stableSessionsDir } from '../src/acp/config.mjs'
import { findExecutableInPath, isVibeAcpAvailable } from '../src/acp/config.mjs'
import { ownVibeAcpPath } from '../src/acp/install.mjs'
import { JsonRpcPeer } from '../src/acp/jsonrpc.mjs'
import { DEFAULT_MAX_REPLAY_BYTES, MAX_REPLAY_BYTES_CEILING, buildReplayText, normalizeToolChoice, positiveBudget, promptImages, replayBudgetOf, splitSystem, toPromptBlocks } from '../src/acp/openai.mjs'
import { mapError } from '../src/acp/turn.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const fake = join(here, '..', 'fixtures', 'fake-vibe-acp.mjs')
const emptyHome = join(tmpdir(), 'magpie-acp-test-home')

function bridge(options = {}, log) {
  return new AcpBridge({
    apiKey: 'test-key',
    log,
    options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [fake],
      sourceVibeHome: emptyHome,
      sessionsDir: join(tmpdir(), 'magpie-acp-test-sessions'),
      firstOutputMs: 5_000,
      idleMs: 5_000,
      relayAfterMs: 1_000,
      ...options,
    },
  })
}

function request(body) {
  return {
    method: 'POST',
    headers: new Headers({
      'content-type': 'application/json',
      'x-session-id': body.session,
      ...(body.effortHeader ? { 'x-magpie-effort': body.effortHeader } : {}),
    }),
    body: JSON.stringify(body.payload),
  }
}

function payload(extra = {}) {
  return {
    model: 'mistral-medium-latest',
    messages: [{ role: 'user', content: 'hello' }],
    stream: true,
    ...extra,
  }
}

test('ACP streams reasoning and text with usage', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'text-1',
      payload: payload(),
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /"reasoning_content":"thinking"/)
    assert.match(text, /"content":"ok:turn=1/)
    assert.match(text, /"finish_reason":"stop"/)
    assert.match(text, /"prompt_tokens":100/)
    assert.match(text, /data: \[DONE\]/)
  } finally {
    await acp.dispose()
  }
})

test('ACP replays compacted history into the warm child without a restart', async () => {
  const acp = bridge()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'compact-1',
      payload: payload({ messages: [{ role: 'user', content: 'original request' }] }),
    }))
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1/)

    const compacted = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'compact-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'compacted context summary' },
          { role: 'user', content: 'continue after compaction' },
        ],
      }),
    }))
    assert.equal(compacted.status, 200)
    assert.match(await compacted.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
    assert.equal(acp.stats.conversations, 1)

    const third = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'compact-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'compacted context summary' },
          { role: 'user', content: 'continue after compaction' },
          { role: 'assistant', content: 'ok:turn=2' },
          { role: 'user', content: 'next request' },
        ],
      }),
    }))
    assert.equal(third.status, 200)
    assert.match(await third.text(), /ok:turn=3/)
  } finally {
    await acp.dispose()
  }
})

test('ACP refuses an oversized replay with 413 and keeps the child warm', async () => {
  const acp = bridge({ maxReplayBytes: 1024 * 1024 })
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'overflow-1',
        payload: payload({
          messages: [
            { role: 'user', content: 'x'.repeat(1024 * 1024 + 4096) },
            { role: 'user', content: 'retry marker' },
          ],
        }),
      })),
      (error) => error?.status === 413 && error?.code === 'REPLAY_OVERFLOW',
    )

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'warm up' },
          { role: 'user', content: 'after overflow' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('CONTEXT_WINDOW tears down the warm child so a retry cold-rebuilds', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'ctx-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'ctx-1',
        payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_CONTEXT_WINDOW' }] }),
      })),
      (error) => error?.status === 400 && error?.code === 'CONTEXT_WINDOW',
    )
    assert.equal(acp.stats.live, 0)

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'ctx-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'warm up' },
          { role: 'user', content: 'after the context window error' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=1/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('the incremental path refuses oversized single messages with 413', async () => {
  const acp = bridge({ maxReplayBytes: 1024 * 1024 })
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-2',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'overflow-2',
        payload: payload({
          messages: [
            { role: 'user', content: 'warm up' },
            { role: 'user', content: 'x'.repeat(1024 * 1024 + 4096) },
            { role: 'user', content: 'retry marker' },
          ],
        }),
      })),
      (error) => error?.status === 413 && error?.code === 'REPLAY_OVERFLOW',
    )
    assert.equal(acp.stats.live, 1)

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'overflow-2',
      payload: payload({
        messages: [
          { role: 'user', content: 'warm up' },
          { role: 'user', content: 'after overflow' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

const inlineImage = (bytes = 8) => ({
  type: 'image_url',
  image_url: { url: `data:image/png;base64,${'A'.repeat(bytes)}` },
})

test('an over-budget image count is refused with 413 and keeps the child warm', async () => {
  const acp = bridge({ maxImages: 2 })
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'image-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'image-1',
        payload: payload({
          messages: [
            { role: 'user', content: 'warm up' },
            { role: 'user', content: [{ type: 'text', text: 'look' }, inlineImage(), inlineImage(), inlineImage()] },
          ],
        }),
      })),
      (error) => error?.status === 413
        && error?.code === 'IMAGE_BUDGET_EXCEEDED'
        && /3 inline images/.test(error.message),
    )
    assert.equal(acp.stats.live, 1)

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'image-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'warm up' },
          { role: 'user', content: 'after the image budget error' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('an oversized inline image is refused with 413 instead of being dropped', async () => {
  const acp = bridge({ maxImageBytes: 32 })
  try {
    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'image-2',
        payload: payload({
          messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, inlineImage(64)] }],
        }),
      })),
      (error) => error?.status === 413
        && error?.code === 'IMAGE_BUDGET_EXCEEDED'
        && /64 bytes of inline images/.test(error.message),
    )
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('a text-only request is never charged against the image budget', () => {
  const blocks = toPromptBlocks(
    [{ role: 'user', content: 'x'.repeat(512) }],
    { maxBytes: 4096, maxImages: 1, maxImageBytes: 1 },
  )
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
})

test('a non-vision model does not carry images or hit the image budget', () => {
  const blocks = toPromptBlocks(
    [{ role: 'user', content: [{ type: 'text', text: 'hi' }, inlineImage(64)] }],
    { supportsImages: false, maxImages: 1, maxImageBytes: 1 },
  )
  assert.equal(blocks.some((block) => block.type === 'image'), false)
})

test('positiveBudget ignores empty values and honours Infinity', () => {
  assert.equal(positiveBudget('', 1234), 1234)
  assert.equal(positiveBudget('   ', 1234), 1234)
  assert.equal(positiveBudget(null, 1234), 1234)
  assert.equal(positiveBudget(undefined, 1234), 1234)
  assert.equal(positiveBudget(false, 1234), 1234)
  assert.equal(positiveBudget(0, 1234), 1234)
  assert.equal(positiveBudget(Number.NaN, 1234), 1234)
  assert.equal(positiveBudget('Infinity', 1234), Infinity)
  assert.equal(positiveBudget(Infinity, 1234), Infinity)
  assert.equal(positiveBudget('2048', 1234), 2048)
  assert.equal(positiveBudget(4096, 1234), 4096)
})

test('soft-replay enforces the image budget with 413 without killing the warm child', async () => {
  const acp = bridge({ maxImageBytes: 32 })
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'image-soft-replay',
      payload: payload({
        messages: [{ role: 'user', content: 'warm up' }],
      }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'image-soft-replay',
        payload: payload({
          messages: [
            { role: 'user', content: 'compacted summary' },
            { role: 'assistant', content: 'noted' },
            { role: 'user', content: [{ type: 'text', text: 'replay' }, inlineImage(64)] },
          ],
        }),
      })),
      (error) => error?.status === 413
        && error?.code === 'IMAGE_BUDGET_EXCEEDED'
        && /64 bytes of inline images/.test(error.message),
    )
    assert.equal(acp.stats.live, 1)

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'image-soft-replay',
      payload: payload({
        messages: [
          { role: 'user', content: 'compacted summary' },
          { role: 'assistant', content: 'noted' },
          { role: 'user', content: 'after soft replay rejection' },
        ],
      }),
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /ok:turn=2/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('toPromptBlocks enforces combined maxTotalBytes and the 20-image default cap', () => {
  assert.throws(
    () => toPromptBlocks(
      [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(500) }, inlineImage(200)] }],
      { maxBytes: 1000, maxImages: 10, maxImageBytes: 1000, maxTotalBytes: 600 },
    ),
    (error) => error?.status === 413
      && error?.code === 'IMAGE_BUDGET_EXCEEDED'
      && /prompt budget/.test(error.message),
  )

  const twentyOne = Array.from({ length: 21 }, () => inlineImage(4))
  assert.throws(
    () => toPromptBlocks([{ role: 'user', content: twentyOne }]),
    (error) => error?.status === 413
      && error?.code === 'IMAGE_BUDGET_EXCEEDED'
      && /21 inline images, above the 20-image budget/.test(error.message),
  )
})

test('ACP parks a client tool call and resumes with its result', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-1', payload: first }))
    const text1 = await res1.text()
    assert.match(text1, /"finish_reason":"tool_calls"/)
    const match = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)","type":"function","function":\{"name":"read"/.exec(text1)
    assert.ok(match, text1)
    const id = match[1]

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'FILE CONTENTS' },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-1', payload: second }))
    const text2 = await res2.text()
    assert.match(text2, /"content":"tool:FILE CONTENTS"/)
    assert.match(text2, /"finish_reason":"stop"/)
  } finally {
    await acp.dispose()
  }
})

test('splitSystem extracts only the leading system and developer messages', () => {
  const split = splitSystem([
    { role: 'system', content: 'first' },
    { role: 'developer', content: 'notice' },
    { role: 'user', content: 'question' },
    { role: 'system', content: 'mid note' },
  ])
  assert.equal(split.system, 'first\n\n<harness_notice>\nnotice\n</harness_notice>')
  assert.equal(split.messages.length, 2)
  assert.equal(split.messages[0].content, 'question')
  assert.equal(split.messages[1].role, 'system')
})

test('toPromptBlocks renders a mid-history system message as an update block', () => {
  const blocks = toPromptBlocks([{ role: 'system', content: 'LATER NOTE' }])
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, '<system_update>\nLATER NOTE\n</system_update>')
})

test('promptImages picks up images attached to tool results', () => {
  const images = promptImages([{
    role: 'tool',
    content: [
      { type: 'text', text: 'SHOT' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ],
  }])
  assert.equal(images.length, 1)
  assert.equal(images[0].mimeType, 'image/png')
  assert.equal(images[0].data, 'AAAA')
})

test('ACP accepts a custom tool shape and resumes with its result', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'custom',
      custom: {
        name: 'read',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'custom-tool-1', payload: first }))
    const text1 = await res1.text()
    assert.match(text1, /"finish_reason":"tool_calls"/)
    const match = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)","type":"function","function":\{"name":"read"/.exec(text1)
    assert.ok(match, text1)
    const id = match[1]

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'FILE CONTENTS' },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'custom-tool-1', payload: second }))
    const text2 = await res2.text()
    assert.match(text2, /"content":"tool:FILE CONTENTS"/)
    assert.match(text2, /"finish_reason":"stop"/)
  } finally {
    await acp.dispose()
  }
})

test('ACP forwards an image attached to a tool result back to the child', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-image-1', payload: first }))
    const text1 = await res1.text()
    assert.match(text1, /"finish_reason":"tool_calls"/)
    const match = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)","type":"function","function":\{"name":"read"/.exec(text1)
    assert.ok(match, text1)
    const id = match[1]

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] },
        {
          role: 'tool',
          tool_call_id: id,
          content: [
            { type: 'text', text: 'SHOT' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-image-1', payload: second }))
    const text2 = await res2.text()
    assert.match(text2, /"content":"tool:SHOT/)
    assert.match(text2, /"finish_reason":"stop"/)
  } finally {
    await acp.dispose()
  }
})

test('ACP sends a late system message into the warm session as an update block', async () => {
  const acp = bridge()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'sys-1',
      payload: payload({ messages: [{ role: 'user', content: 'first' }] }),
    }))
    assert.match(await first.text(), /ok:turn=1:.*:replay=0/)

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'sys-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'first' },
          { role: 'system', content: 'LATER NOTE' },
        ],
      }),
    }))
    assert.match(await second.text(), /ok:turn=2:.*:replay=0:body=<\/system_update>/)
  } finally {
    await acp.dispose()
  }
})

test('a parked turn with a changed toolset rebuilds instead of resuming in place', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const tool2 = {
      type: 'function',
      function: {
        name: 'scan',
        description: 'Scan a folder',
        parameters: { type: 'object', properties: { glob: { type: 'string' } }, required: ['glob'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-swap-1', payload: first }))
    const text1 = await res1.text()
    assert.match(text1, /"finish_reason":"tool_calls"/)
    const match1 = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)","type":"function","function":\{"name":"read"/.exec(text1)
    assert.ok(match1, text1)
    const id = match1[1]

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'FILE CONTENTS' },
      ],
      tools: [tool, tool2],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-swap-1', payload: second }))
    const text2 = await res2.text()
    assert.match(text2, /"finish_reason":"tool_calls"/)
    assert.doesNotMatch(text2, /FILE CONTENTS/)
    const match2 = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)","type":"function","function":\{"name":"read"/.exec(text2)
    assert.ok(match2, text2)
    assert.notEqual(match2[1], id)

    const third = payload({
      messages: [
        ...second.messages,
        { role: 'assistant', content: null, tool_calls: [{ id: match2[1], type: 'function', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] },
        { role: 'tool', tool_call_id: match2[1], content: 'SECOND PASS' },
      ],
      tools: [tool, tool2],
    })
    const res3 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'tool-swap-1', payload: third }))
    assert.match(await res3.text(), /"content":"tool:SECOND PASS"/)
  } finally {
    await acp.dispose()
  }
})

test('normalizeToolChoice reads the three shapes and rejects the rest', () => {
  assert.deepEqual(normalizeToolChoice(' none '), { mode: 'none' })
  assert.deepEqual(normalizeToolChoice('Required'), { mode: 'required' })
  assert.deepEqual(normalizeToolChoice({ function: { name: 'read' } }), { mode: 'tool', name: 'read' })
  assert.deepEqual(normalizeToolChoice({ name: 'scan' }), { mode: 'tool', name: 'scan' })
  assert.equal(normalizeToolChoice('auto'), undefined)
  assert.equal(normalizeToolChoice(42), undefined)
  assert.equal(normalizeToolChoice({ function: {} }), undefined)
  assert.equal(normalizeToolChoice(undefined), undefined)
})

test('buildReplayText appends the tool_choice instruction for each mode', () => {
  const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } }]
  const base = { system: 'sys', tools, serverName: 'magpie-mistral', history: [], input: [{ role: 'user', content: 'hi' }] }
  const none = buildReplayText({ ...base, toolChoice: { mode: 'none' } })
  assert.match(none, /<magpie_tool_choice>\nDo not call any tools for this turn./)
  assert.ok(none.endsWith('</magpie_tool_choice>'))
  const required = buildReplayText({ ...base, toolChoice: { mode: 'required' } })
  assert.match(required, /You must call at least one client tool for this turn/)
  const named = buildReplayText({ ...base, toolChoice: { mode: 'tool', name: 'read' } })
  assert.match(named, /You must call the client tool `read` for this turn/)
  const noTools = buildReplayText({ ...base, tools: [], toolChoice: { mode: 'required' } })
  assert.doesNotMatch(noTools, /magpie_tool_choice/)
})

test('toPromptBlocks appends the instruction and counts it against the budget', () => {
  const blocks = toPromptBlocks([{ role: 'user', content: 'hi' }], { toolChoice: { mode: 'none' } })
  assert.equal(blocks.at(-1).text, '<magpie_tool_choice>\nDo not call any tools for this turn. Answer directly in text.\n</magpie_tool_choice>')
  assert.throws(
    () => toPromptBlocks([{ role: 'user', content: 'hi' }], { maxBytes: 64, toolChoice: { mode: 'none' } }),
    (error) => error?.status === 413 && error?.code === 'REPLAY_OVERFLOW',
  )
})

test('ACP forwards tool_choice into the prompt as a trailing instruction block', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'choice-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }], tool_choice: 'none' }),
    }))
    assert.equal(res.status, 200)
    assert.match(await res.text(), /body=<\/magpie_tool_choice>/)
  } finally {
    await acp.dispose()
  }
})

test('ACP answers a non-streaming request as one completion', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'plain-1',
      payload: payload({ stream: false }),
    }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.object, 'chat.completion')
    assert.match(body.choices[0].message.content, /ok:turn=1/)
    assert.equal(body.choices[0].finish_reason, 'stop')
    assert.equal(body.usage.prompt_tokens, 100)
  } finally {
    await acp.dispose()
  }
})

test('ACP maps a 402 prompt failure to a quota error', async () => {
  const acp = bridge()
  try {
    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'quota-1',
        payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_402' }] }),
      })),
      (error) => error?.status === 402 && error?.code === 'AUTH_OR_QUOTA',
    )
  } finally {
    await acp.dispose()
  }
})

test('mapError splits a usage-limit denial from a plain rate limit', () => {
  const limited = mapError({
    rpc: {
      code: -31001,
      message: "You're out of Vibe allowance. It resets soon.",
      data: { provider: 'mistral', model: 'mistral-large-4-0', reason: 'usage_limit', resetAt: '2026-12-01T00:00:00Z' },
    },
  })
  assert.equal(limited.code, 'USAGE_LIMIT')
  assert.equal(limited.status, 402)
  assert.equal(limited.data?.model, 'mistral-large-4-0')
  const rate = mapError({ rpc: { code: -31001, message: 'Rate limit exceeded for requests' } })
  assert.equal(rate.code, 'RATE_LIMIT')
  assert.equal(rate.status, 429)
  assert.equal(rate.data, undefined)
})

test('mapError maps the model-upgrade denial with its payload', () => {
  const denied = mapError({
    rpc: {
      code: -31012,
      message: 'This plan does not include mistral-medium-latest. Upgrade to use it.',
      data: { reason: 'model_requires_upgrade', model: 'mistral-medium-latest' },
    },
  })
  assert.equal(denied.code, 'MODEL_REQUIRES_UPGRADE')
  assert.equal(denied.status, 403)
  assert.equal(denied.data?.model, 'mistral-medium-latest')
  assert.equal(denied.data?.reason, 'model_requires_upgrade')
})

test('a wire usage limit keeps its model payload through the bridge', async () => {
  const acp = bridge()
  try {
    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'usage-limit-1',
        payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_USAGE_LIMIT' }] }),
      })),
      (error) => error?.code === 'USAGE_LIMIT' && error?.status === 402 && error?.data?.model === 'mistral-large-4-0',
    )
  } finally {
    await acp.dispose()
  }
})

test('ACP rejects built-in tools and allows run_typescript', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'perm-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_PERMISSION' }] }),
    }))
    const text = await res.text()
    assert.match(text, /perm:reject_once\/allow_once/)
  } finally {
    await acp.dispose()
  }
})

test('ACP does not evict a session that is waiting on a client tool', async () => {
  const acp = bridge({ maxSessions: 1, relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cap-1',
      payload: first,
    }))
    assert.match(await res.text(), /"finish_reason":"tool_calls"/)

    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'cap-2',
        payload: payload(),
      })),
      (error) => error?.status === 503 && error?.code === 'MAX_SESSIONS',
    )
  } finally {
    await acp.dispose()
  }
})

test('maxSessions reserves a slot while a session is still opening', async () => {
  const acp = bridge({
    maxSessions: 1,
    vibeAcpArgs: [fake, '--init-delay=150'],
  })
  try {
    const results = await Promise.allSettled([
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'opening-1',
        payload: payload({ stream: false }),
      })),
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'opening-2',
        payload: payload({ stream: false }),
      })),
    ])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason?.status, 503)
    assert.equal(rejected[0].reason?.code, 'MAX_SESSIONS')
  } finally {
    await acp.dispose()
  }
})

test('ACP truncates an oversized tool result before replaying it', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'big-tool-1',
      payload: first,
    }))
    const text1 = await res1.text()
    const id = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)"/.exec(text1)?.[1]
    assert.ok(id, text1)

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"large.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'x'.repeat(300 * 1024) },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'big-tool-1',
      payload: second,
    }))
    const text2 = await res2.text()
    assert.match(text2, /\[truncated 45056 bytes by Magpie ACP bridge\]/)
    assert.ok(text2.length < 300 * 1024)
  } finally {
    await acp.dispose()
  }
})

test('ACP forwards OpenAI image_url parts as image prompt blocks', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'image-1',
      payload: payload({
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        }],
      }),
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /\[image\]/)
  } finally {
    await acp.dispose()
  }
})

test('ACP mutex recovers when a queued request aborts while waiting for the lock', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'mutex-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] }),
    }))
    const text1 = await res1.text()
    const id = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)"/.exec(text1)?.[1]
    assert.ok(id, text1)

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'DONE' },
      ],
      tools: [tool],
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'mutex-1', payload: second }))
    const reader2 = res2.body.getReader()

    // Queue a third request while res2 stream is still holding the lock, then abort it.
    const abortCtl = new AbortController()
    const queued = acp.fetch('https://api.mistral.ai/v1/chat/completions', {
      ...request({ session: 'mutex-1', payload: payload({ tools: [tool] }) }),
      signal: abortCtl.signal,
    })
    setTimeout(() => abortCtl.abort(new DOMException('cancelled waiter', 'AbortError')), 20)
    await assert.rejects(queued, (error) => error?.code === 'ABORTED')

    // Drain res2 so it releases the lock.
    while (!(await reader2.read()).done) {}

    // A subsequent request on the same session must acquire the lock immediately and succeed.
    const res4 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'mutex-1',
      payload: payload({ messages: [{ role: 'user', content: 'after abort' }], tools: [tool] }),
    }))
    assert.equal(res4.status, 200)
    assert.match(await res4.text(), /ok:turn=/)
    assert.equal(acp.stats.activeRequests, 0)
  } finally {
    await acp.dispose()
  }
})

test('buildChildEnv puts an explicit proxyUrl ahead of the environment', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-option'),
    apiKey: 'test-key',
    proxyUrl: 'http://127.0.0.1:1080',
    base: { HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:7890' },
  })
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:1080')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:1080')
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:1080')
  const bypass = env.NO_PROXY.split(",")
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(bypass.includes(host), env.NO_PROXY)
})

test('buildChildEnv follows the system proxy when nothing is configured', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-system'),
    apiKey: 'test-key',
    probe: () => ({ proxy: '127.0.0.1:7899', bypass: ['internal.example'] }),
    base: {},
  })
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7899')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7899')
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:7899')
  const bypass = env.NO_PROXY.split(",")
  assert.ok(bypass.includes('internal.example'), env.NO_PROXY)
  assert.ok(bypass.includes('127.0.0.1'), env.NO_PROXY)
})

test('buildChildEnv stays direct when the option says none', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-none'),
    apiKey: 'test-key',
    proxyUrl: 'none',
    base: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    probe: () => ({ proxy: '127.0.0.1:7899' }),
  })
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) assert.equal(env[key], undefined, key)
  const bypass = env.NO_PROXY.split(",")
  assert.ok(bypass.includes('127.0.0.1'), env.NO_PROXY)
})

test('buildChildEnv scrubs a lowercase no_proxy instead of leaking it to the child', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-lowercase'),
    apiKey: 'test-key',
    proxyUrl: 'http://127.0.0.1:1080',
    base: { http_proxy: 'http://127.0.0.1:7890', no_proxy: 'intranet.example' },
  })
  assert.equal(env.no_proxy, undefined, 'lowercase no_proxy must not survive')
  assert.equal(env.http_proxy, undefined, 'lowercase http_proxy must not survive')
  const bypass = env.NO_PROXY.split(',')
  assert.ok(bypass.includes('intranet.example'), env.NO_PROXY)
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(bypass.includes(host), env.NO_PROXY)
})

test('prepareVibeHome pins the session storage root for prefix-cache hits', () => {
  const sessions = join(tmpdir(), 'magpie-acp-prepare-sessions')
  const first = join(tmpdir(), 'magpie-acp-prepare-a')
  const second = join(tmpdir(), 'magpie-acp-prepare-b')
  for (const dir of [first, second]) rmSync(dir, { recursive: true, force: true })
  const shared = {
    model: 'mistral-medium-latest',
    effort: 'high',
    serverName: 'magpie_deadbeef',
    sessionsDir: sessions,
  }
  prepareVibeHome({ vibeHome: first, ...shared })
  prepareVibeHome({ vibeHome: second, ...shared })
  const firstConfig = readFileSync(join(first, 'config.toml'), 'utf8')
  const secondConfig = readFileSync(join(second, 'config.toml'), 'utf8')
  assert.equal(firstConfig, secondConfig)
  assert.match(firstConfig, /\[session_logging\]\nenabled = true\nsave_dir = /)
  assert.ok(firstConfig.includes(JSON.stringify(sessions)), firstConfig)
  assert.match(firstConfig, /generate_titles = false/)
  assert.equal(
    readFileSync(join(first, 'prompts', 'magpie_bridge.md'), 'utf8'),
    readFileSync(join(second, 'prompts', 'magpie_bridge.md'), 'utf8'),
  )
})

test('an alias model id configures the child with the canonical window', () => {
  const large = resolveModelSpec('mistral-large-4')
  assert.equal(large.id, 'mistral-large-4')
  assert.equal(large.maxContextLength, 1_048_576)
  assert.equal(large.name, 'Mistral Large 4')
  assert.equal(resolveModelSpec('glm-5-latest').maxContextLength, 1_048_576)
  assert.equal(resolveModelSpec('mistral-medium-3.5').maxContextLength, 262_144)
})

test('bridges reuse a deterministic server name and storage root per key', () => {
  const one = bridge()
  const two = bridge()
  const other = new AcpBridge({
    apiKey: 'another-key',
    options: { sessionsDir: join(tmpdir(), 'magpie-acp-other-sessions') },
  })
  assert.equal(one.serverName, two.serverName)
  assert.notEqual(one.serverName, other.serverName)
  assert.match(one.serverName, /^magpie_[0-9a-f]{8}$/)
  assert.equal(
    one.sessionsDir,
    stableSessionsDir(one.apiKey, join(tmpdir(), 'magpie-acp-test-sessions')),
  )
  const base = join(tmpdir(), 'magpie-acp-storage-base')
  assert.equal(stableSessionsDir('key-a', base), stableSessionsDir('key-a', base))
  assert.notEqual(stableSessionsDir('key-a', base), stableSessionsDir('key-b', base))
})

test('ACP keeps the child warm when the client cancels the stream mid-turn', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cancel-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    const slow = payload({
      messages: [
        { role: 'user', content: 'warm up' },
        { role: 'user', content: 'TRIGGER_SLOW' },
      ],
    })
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cancel-1',
      payload: slow,
    }))
    const reader = res.body.getReader()
    await reader.read()
    await reader.cancel(new Error('client went away'))

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cancel-1',
      payload: slow,
    }))
    assert.equal(retry.status, 200)
    const text = await retry.text()
    assert.match(text, /slow:turn=3/)
    assert.match(text, /"finish_reason":"stop"/)
    assert.equal(acp.stats.activeRequests, 0)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('ACP keeps the child warm when the caller aborts mid-turn', async () => {
  const acp = bridge()
  try {
    const warm = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'abort-1',
      payload: payload({ messages: [{ role: 'user', content: 'warm up' }] }),
    }))
    assert.equal(warm.status, 200)
    assert.match(await warm.text(), /ok:turn=1/)

    const slow = payload({
      messages: [
        { role: 'user', content: 'warm up' },
        { role: 'user', content: 'TRIGGER_SLOW' },
      ],
    })
    const abortCtl = new AbortController()
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', {
      ...request({ session: 'abort-1', payload: slow }),
      signal: abortCtl.signal,
    })
    const reader = res.body.getReader()
    setTimeout(() => abortCtl.abort(new DOMException('cancelled mid-turn', 'AbortError')), 30)
    await assert.rejects(
      (async () => {
        while (!(await reader.read()).done) {}
      })(),
      (error) => error?.code === 'ABORTED',
    )

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'abort-1',
      payload: slow,
    }))
    assert.equal(retry.status, 200)
    assert.match(await retry.text(), /slow:turn=3/)
    assert.equal(acp.stats.activeRequests, 0)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('ACP recycles the child if an abandoned prompt fails to settle in time', async () => {
  const acp = bridge({ cancelSettleMs: 50 })
  try {
    const abortCtl = new AbortController()
    const slow = payload({ messages: [{ role: 'user', content: 'TRIGGER_SLOW IGNORE_CANCEL' }] })
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', {
      ...request({ session: 'stuck-1', payload: slow }),
      signal: abortCtl.signal,
    })
    const reader = res.body.getReader()
    setTimeout(() => abortCtl.abort(new DOMException('cancelled', 'AbortError')), 20)
    await assert.rejects(
      (async () => {
        while (!(await reader.read()).done) {}
      })(),
      (error) => error?.code === 'ABORTED',
    )

    const retry = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'stuck-1',
      payload: payload({ messages: [{ role: 'user', content: 'fresh child' }] }),
    }))
    assert.equal(retry.status, 200)
    // Recycled child starts a fresh process at turn=1.
    assert.match(await retry.text(), /ok:turn=1/)
    assert.equal(acp.stats.activeRequests, 0)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('non-streaming tool continuation releases the lock when the caller aborts', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool] })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'cont-abort-1', payload: first }))
    const text1 = await res1.text()
    const id = /"tool_calls":\[\{"index":0,"id":"(call_[^"]+)"/.exec(text1)?.[1]
    assert.ok(id, text1)

    const abortCtl = new AbortController()
    abortCtl.abort(new DOMException('cancelled', 'AbortError'))
    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'DONE' },
      ],
      tools: [tool],
      stream: false,
    })
    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', {
        ...request({ session: 'cont-abort-1', payload: second }),
        signal: abortCtl.signal,
      }),
      (error) => error?.code === 'ABORTED',
    )
    assert.equal(acp.stats.activeRequests, 0)
  } finally {
    await acp.dispose()
  }
})

test('non-streaming tool park keeps the streamed usage', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'park-usage-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_TOOL' }], tools: [tool], stream: false }),
    }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.choices[0].finish_reason, 'tool_calls')
    assert.equal(body.usage.prompt_tokens, 100)
    assert.equal(body.usage.completion_tokens, 2)
  } finally {
    await acp.dispose()
  }
})

test('cancelling the stream abandons the turn instead of leaving the bridge busy', async () => {
  const acp = bridge({ firstOutputMs: 60_000, idleMs: 60_000 })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'a3-cancel-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_SLOW IGNORE_CANCEL' }] }),
    }))
    const reader = res.body.getReader()
    await reader.read()
    await reader.cancel(new Error('client went away'))
    assert.equal(acp.stats.activeRequests, 0)
    assert.equal(acp.isBusy(), false)
  } finally {
    await acp.dispose()
  }
})

test('an unusable vibe-acp path surfaces CLI_NOT_FOUND with status 500', async () => {
  const acp = new AcpBridge({
    apiKey: 'test-key',
    options: {
      vibeAcpPath: join(tmpdir(), 'magpie-definitely-missing-vibe-acp'),
      vibeAcpArgs: [],
      sourceVibeHome: emptyHome,
      sessionsDir: join(tmpdir(), 'magpie-acp-cli-sessions'),
      firstOutputMs: 3_000,
      idleMs: 3_000,
    },
  })
  try {
    await assert.rejects(
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'cli-1', payload: payload() })),
      (error) => error?.status === 500 && error?.code === 'CLI_NOT_FOUND' && /vibe-acp/.test(error.message),
    )
    assert.equal(acp.stats.conversations, 0)
  } finally {
    await acp.dispose()
  }
})

test('dispose removes the runner temp dir it created', async () => {
  const acp = bridge()
  let runnerDir
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cleanup-1',
      payload: payload(),
    }))
    await res.text()
    const conv = [...acp.conversations.values()][0]
    runnerDir = conv?.runnerDir
    assert.ok(runnerDir, 'expected the conversation to own a runner temp dir')
    assert.ok(existsSync(runnerDir), 'expected the runner temp dir while the session is live')
  } finally {
    await acp.dispose()
  }
  assert.ok(runnerDir, 'expected a runner temp dir while the session is live')
  assert.ok(!existsSync(runnerDir), `runner dir ${runnerDir} should be removed on dispose`)
})

test('buildChildEnv keeps an explicit noProxy from inheriting host NO_PROXY', () => {
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-explicit-noproxy'),
    apiKey: 'test-key',
    proxyUrl: 'http://127.0.0.1:1080',
    noProxy: 'only.example',
    base: { NO_PROXY: 'leaked.example', no_proxy: 'leaked2.example' },
  })
  const bypass = env.NO_PROXY.split(',')
  assert.ok(bypass.includes('only.example'), env.NO_PROXY)
  assert.ok(!bypass.includes('leaked.example'), env.NO_PROXY)
  assert.ok(!bypass.includes('leaked2.example'), env.NO_PROXY)
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(bypass.includes(host), env.NO_PROXY)
})

test('buildChildEnv reuses an already-resolved proxy instead of probing again', () => {
  let probed = 0
  const env = buildChildEnv({
    vibeHome: join(tmpdir(), 'magpie-acp-proxy-pre-resolved'),
    apiKey: 'test-key',
    // A string option would win over the resolved answer if the child resolved
    // on its own, so "none" here proves the handed-over object is what counts.
    proxyUrl: 'none',
    resolved: { proxy: 'http://127.0.0.1:1080', bypass: ['internal.example'], source: 'option' },
    base: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
    probe: () => {
      probed += 1
      return { proxy: '127.0.0.1:7899' }
    },
  })
  assert.equal(probed, 0, 'a pre-resolved answer must not probe the system again')
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:1080')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:1080')
  const bypass = env.NO_PROXY.split(',')
  assert.ok(bypass.includes('internal.example'), env.NO_PROXY)
  for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(bypass.includes(host), env.NO_PROXY)
})

test('cmdShimArgv hands a Windows .cmd shim to cmd.exe without splitting its path', () => {
  const plain = cmdShimArgv('/usr/bin/node', ['--version'], { platform: 'linux' })
  assert.equal(plain.file, '/usr/bin/node')
  assert.deepEqual(plain.argv, ['--version'])
  assert.equal(plain.windowsVerbatimArguments, false)

  const shim = cmdShimArgv('C:\\Program Files\\uv\\vibe-acp.cmd', ['--version'], {
    platform: 'win32',
    comspec: 'C:\\Windows\\System32\\cmd.exe',
  })
  assert.equal(shim.file, 'C:\\Windows\\System32\\cmd.exe')
  assert.deepEqual(shim.argv.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(shim.windowsVerbatimArguments, true)
  // /s strips exactly one outer pair, so the command line keeps its own pair
  // and the spaced path stays a single argument.
  assert.match(shim.argv[3], /^"".*--version"$/)
  assert.match(shim.argv[3], /"C:\\Program Files\\uv\\vibe-acp\.cmd"/)

  const bat = cmdShimArgv('C:\\tools\\vibe.bat', [], { platform: 'win32', comspec: 'cmd.exe' })
  assert.equal(bat.file, 'cmd.exe')
  assert.equal(bat.windowsVerbatimArguments, true)

  const exe = cmdShimArgv('C:\\tools\\vibe-acp.exe', ['--version'], { platform: 'win32' })
  assert.equal(exe.file, 'C:\\tools\\vibe-acp.exe')
  assert.deepEqual(exe.argv, ['--version'])
  assert.equal(exe.windowsVerbatimArguments, false)
})

test('cmdShimArgv quotes cmd metacharacters and refuses cmd variable expansion', () => {
  const shim = cmdShimArgv('C:\\tools\\vibe-acp.cmd', ['--cfg', 'C:/p&q'], {
    platform: 'win32',
    comspec: 'cmd.exe',
  })
  // An unquoted "&" would end the command line there, so the whole argument
  // has to keep its own pair of quotes.
  assert.ok(shim.argv[3].includes('"C:/p&q"'), shim.argv[3])
  for (const meta of ['|', '<', '>', '^', '(', ')', ';', ',', '=']) {
    const withMeta = cmdShimArgv('C:\\tools\\vibe-acp.cmd', ['a' + meta + 'b'], {
      platform: 'win32',
      comspec: 'cmd.exe',
    })
    assert.ok(withMeta.argv[3].includes('"a' + meta + 'b"'), withMeta.argv[3])
  }
  // An empty argument must survive as its own pair of quotes instead of
  // collapsing into the surrounding command line.
  const empty = cmdShimArgv('C:\\tools\\vibe-acp.cmd', ['', 'x'], { platform: 'win32', comspec: 'cmd.exe' })
  assert.ok(empty.argv[3].includes('""'), empty.argv[3])
  // cmd expands %NAME% before the shim runs, even inside double quotes, so
  // there is no verbatim form: refuse rather than silently reshape the value.
  assert.throws(
    () => cmdShimArgv('C:\\tools\\vibe-acp.cmd', ['--cfg', 'C:/%TEMP%/x.json'], { platform: 'win32', comspec: 'cmd.exe' }),
    /cmd variable/,
  )
  // A lone percent is not a variable reference and still passes through.
  const percent = cmdShimArgv('C:\\tools\\vibe-acp.cmd', ['50%'], { platform: 'win32', comspec: 'cmd.exe' })
  assert.ok(percent.argv[3].includes('50%'), percent.argv[3])
})

test('pruneSessionsDir drops aged and surplus session entries but keeps the root', async () => {
  const dir = join(tmpdir(), `magpie-prune-${process.pid}-${Date.now()}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const nowSec = Date.now() / 1000
  const ages = { old: 40 * 86400, mid: 20 * 86400, new1: 0, new2: 0 }
  for (const [name, age] of Object.entries(ages)) {
    const full = join(dir, name)
    mkdirSync(full, { recursive: true })
    writeFileSync(join(full, 'session.json'), '{}')
    utimesSync(full, nowSec - age, nowSec - age)
  }
  try {
    const byAge = await pruneSessionsDir(dir, { maxAgeMs: 30 * 86400 * 1000, maxEntries: 0 })
    assert.equal(byAge.removed, 1)
    assert.ok(!existsSync(join(dir, 'old')))
    assert.ok(existsSync(dir), 'the sessions root must survive')
    assert.ok(existsSync(join(dir, 'mid')))

    const byCount = await pruneSessionsDir(dir, { maxAgeMs: 0, maxEntries: 2 })
    assert.equal(byCount.removed, 1)
    assert.ok(!existsSync(join(dir, 'mid')))
    assert.ok(existsSync(join(dir, 'new1')))
    assert.ok(existsSync(join(dir, 'new2')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneSessionsDir skips a locked entry and keeps pruning the rest', async () => {
  const dir = join(tmpdir(), `magpie-prune-busy-${process.pid}-${Date.now()}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const nowSec = Date.now() / 1000
  const ages = { keep: 0, b1: 10 * 86400, b2: 20 * 86400 }
  for (const [name, age] of Object.entries(ages)) {
    const full = join(dir, name)
    mkdirSync(full, { recursive: true })
    writeFileSync(join(full, 'session.json'), '{}')
    utimesSync(full, nowSec - age, nowSec - age)
  }
  const busy = new Error('locked')
  busy.code = 'EBUSY'
  const remove = async (target, options) => {
    if (basename(target) === 'b1') throw busy
    return rmSync(target, options)
  }
  try {
    const result = await pruneSessionsDir(dir, { maxAgeMs: 0, maxEntries: 1, remove })
    assert.equal(result.removed, 1)
    assert.ok(existsSync(join(dir, 'keep')))
    assert.ok(existsSync(join(dir, 'b1')), 'the locked entry must survive the sweep')
    assert.ok(!existsSync(join(dir, 'b2')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cumulative session usage is reported as a per-turn delta across turns', async () => {
  const acp = bridge()
  try {
    const seen = []
    for (const step of ['step one', 'step two', 'step three']) {
      const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'cum-delta-1',
        payload: payload({ messages: [{ role: 'user', content: `TRIGGER_CUMULATIVE ${step}` }], stream: false }),
      }))
      assert.equal(res.status, 200)
      const body = await res.json()
      seen.push(body.usage.prompt_tokens)
    }
    assert.deepEqual(seen, [40000, 40000, 40000])
  } finally {
    await acp.dispose()
  }
})

test('a flat cumulative usage snapshot reports zero after a known baseline', async () => {
  const acp = bridge()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cum-flat-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_CUMULATIVE baseline' }], stream: false }),
    }))
    assert.equal(first.status, 200)
    const body1 = await first.json()
    assert.equal(body1.usage.prompt_tokens, 40000)

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'cum-flat-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_FLAT_USAGE unchanged' }], stream: false }),
    }))
    assert.equal(second.status, 200)
    const body2 = await second.json()
    assert.equal(body2.usage.prompt_tokens, 0)
    assert.equal(body2.usage.completion_tokens, 0)
  } finally {
    await acp.dispose()
  }
})

test('a vibe-acp 3.2.0 per-turn result is not subtracted twice', async () => {
  const acp = bridge()
  try {
    const seen = []
    for (const step of ['step one', 'step two']) {
      const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'usage-320-1',
        payload: payload({ messages: [{ role: 'user', content: `TRIGGER_USAGE_320 ${step}` }], stream: false }),
      }))
      assert.equal(res.status, 200)
      const body = await res.json()
      seen.push(body.usage.prompt_tokens)
    }
    assert.deepEqual(seen, [40000, 40000])
  } finally {
    await acp.dispose()
  }
})

test('a vibe-acp 3.1.5 result that outruns the last usage_update is not under-reported', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'late-result-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_LATE_RESULT one' }], stream: false }),
    }))
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.usage.prompt_tokens, 40500)
    assert.equal(body.usage.completion_tokens, 1100)
    assert.equal(body.usage.prompt_tokens_details.cached_tokens, 35200)
  } finally {
    await acp.dispose()
  }
})

test('a single long turn reports only its incremental usage across parks', async () => {
  const acp = bridge({ relayAfterMs: 30_000 })
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_CUMULATIVE CUMULATIVE_TOOL' }], tools: [tool], stream: false })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'cum-tool-1', payload: first }))
    const body1 = await res1.json()
    assert.equal(body1.choices[0].finish_reason, 'tool_calls')
    assert.equal(body1.usage.prompt_tokens, 40000)
    const id = body1.choices[0].message.tool_calls?.[0]?.id
    assert.ok(id, JSON.stringify(body1))

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_CUMULATIVE CUMULATIVE_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"cum.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'CUM RESULT' },
      ],
      tools: [tool],
      stream: false,
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'cum-tool-1', payload: second }))
    const body2 = await res2.json()
    assert.equal(body2.choices[0].finish_reason, 'stop')
    assert.equal(body2.usage.prompt_tokens, 20000)
  } finally {
    await acp.dispose()
  }
})

test('a compact request (tools: []) runs on its own lane and keeps the main child warm', async () => {
  const acp = bridge()
  try {
    const tool = {
      type: 'function',
      function: {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }
    const main1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'lane-1',
      payload: payload({ messages: [{ role: 'user', content: 'main turn one' }], tools: [tool] }),
    }))
    assert.match(await main1.text(), /ok:turn=1/)

    const compact = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'lane-1',
      payload: payload({
        messages: [
          { role: 'system', content: 'You are a compaction engine. Summarize the transcript.' },
          { role: 'user', content: 'summarize now' },
        ],
        tools: [],
      }),
    }))
    assert.equal(compact.status, 200)

    const main2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'lane-1',
      payload: payload({ messages: [{ role: 'user', content: 'main turn two' }], tools: [tool] }),
    }))
    assert.match(await main2.text(), /ok:turn=2/)
    assert.equal(acp.stats.conversations, 2)
  } finally {
    await acp.dispose()
  }
})

test('acp logs a one-time note that temperature/max_tokens are ignored', async () => {
  const logs = []
  const acp = new AcpBridge({
    apiKey: 'test-key',
    options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [fake],
      sourceVibeHome: emptyHome,
      sessionsDir: join(tmpdir(), 'magpie-acp-test-sessions'),
      firstOutputMs: 5_000,
      idleMs: 5_000,
      debug: true,
    },
    log: (level, message) => logs.push(`${level}:${message}`),
  })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'sampling-1',
      payload: payload({ temperature: 0.2, max_tokens: 64 }),
    }))
    await res.text()
    assert.ok(logs.some((line) => /temperature\/max_tokens/.test(line)), logs.join('\n'))
  } finally {
    await acp.dispose()
  }
})

test('stderr diagnostics redact the API key before truncation', async () => {
  const logs = []
  const acp = new AcpBridge({
    apiKey: 'test-key',
    options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [fake],
      sourceVibeHome: emptyHome,
      sessionsDir: join(tmpdir(), 'magpie-acp-test-sessions'),
      firstOutputMs: 5_000,
      idleMs: 5_000,
      debug: true,
    },
    log: (level, message) => logs.push(`${level}:${message}`),
  })
  try {
    let error
    try {
      await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'stderr-1',
        payload: payload({
          messages: [{ role: 'user', content: 'TRIGGER_STDERR go' }],
          stream: false,
        }),
      }))
    } catch (thrown) {
      error = thrown
    }
    assert.ok(error, 'the bridge must surface the closed child')
    assert.equal(error.code, 'ACP_CLOSED')
    assert.equal(error.status, 502)
    assert.ok(!error.message.includes('test-key'), error.message)
    assert.match(error.message, /ACP stream ended/)
    const joined = logs.join('\n')
    assert.ok(!joined.includes('test-key'), joined)
    assert.match(joined, /\[redacted\]/)
  } finally {
    await acp.dispose()
  }
})

test('jsonrpc isolates a failing notification handler from the stream callbacks', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const seen = []
  const reported = []
  const peer = new JsonRpcPeer(input, output, {
    onNotification: (method) => {
      seen.push(method)
      throw new Error(`boom: ${method}`)
    },
    onHandlerError: (error) => {
      reported.push(error.message)
      throw new Error('the reporter fails too')
    },
  })
  const frame = `${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} })}\n`
  input.write(frame)
  input.write(frame)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(seen, ['session/update', 'session/update'])
  assert.deepEqual(reported, ['boom: session/update', 'boom: session/update'])
  assert.equal(peer.isClosed, false)
  input.end()
})

test('jsonrpc isolates a failing onClose handler', () => {
  const reported = []
  const peer = new JsonRpcPeer(new PassThrough(), new PassThrough(), {
    onClose: () => {
      throw new Error('close handler failed')
    },
    onHandlerError: (error) => reported.push(error.message),
  })
  assert.doesNotThrow(() => peer.close())
  assert.deepEqual(reported, ['close handler failed'])
  assert.equal(peer.isClosed, true)
})

test('resolveVibeAcp prefers an explicit path and never probes for it', () => {
  const saved = process.env.VIBE_ACP_CMD
  delete process.env.VIBE_ACP_CMD
  try {
    assert.equal(
      resolveVibeAcp('C:\\tools\\vibe-acp.exe', {
        platform: 'win32',
        probe: () => assert.fail('an explicit path must not probe the PATH'),
      }),
      'C:\\tools\\vibe-acp.exe',
    )
  } finally {
    if (saved !== undefined) process.env.VIBE_ACP_CMD = saved
  }
})

test('resolveVibeAcp caches only a successful lookup', () => {
  const saved = process.env.VIBE_ACP_CMD
  delete process.env.VIBE_ACP_CMD
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-resolve-'))
  const binary = join(dir, 'vibe-acp.exe')
  writeFileSync(binary, '')
  let probes = 0
  const probe = () => {
    probes += 1
    return probes === 1 ? binary : `${binary}.moved`
  }
  try {
    // home is pinned too: a developer machine with vibe-acp in ~/.local/bin
    // must not leak into the "not found" path.
    const opts = { platform: 'win32', probe, pathLookup: () => undefined, home: dir }
    assert.equal(resolveVibeAcp('', opts), binary)
    assert.equal(resolveVibeAcp('', opts), binary, 'the resolved path is reused while it exists')
    assert.equal(probes, 1)
    rmSync(binary)
    assert.equal(resolveVibeAcp('', opts), `${binary}.moved`, 'a vanished path is re-probed')
    assert.equal(probes, 2)
  } finally {
    if (saved !== undefined) process.env.VIBE_ACP_CMD = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveVibeAcp never pins a not-found fallback', () => {
  const saved = process.env.VIBE_ACP_CMD
  delete process.env.VIBE_ACP_CMD
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-late-'))
  const binary = join(dir, 'vibe-acp.exe')
  let found = ''
  const probe = () => found
  try {
    const opts = { platform: 'win32', probe, pathLookup: () => undefined, home: dir }
    assert.equal(resolveVibeAcp('', opts), 'vibe-acp')
    writeFileSync(binary, '')
    found = binary
    assert.equal(resolveVibeAcp('', opts), binary, 'an install that lands later is picked up')
  } finally {
    if (saved !== undefined) process.env.VIBE_ACP_CMD = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("resolveVibeAcp falls back to the plugin's own copy last", () => {
  const saved = process.env.VIBE_ACP_CMD
  delete process.env.VIBE_ACP_CMD
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-own-'))
  try {
    const ownDir = join(dir, '.magpie-mistral-pool', 'vibe-acp', '3.2.0')
    const own = join(ownDir, 'vibe-acp.exe')
    mkdirSync(ownDir, { recursive: true })
    writeFileSync(own, '')
    const opts = { platform: 'win32', probe: () => '', pathLookup: () => undefined, home: dir }
    assert.equal(resolveVibeAcp('', opts), own)
  } finally {
    if (saved !== undefined) process.env.VIBE_ACP_CMD = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test("resolveVibeAcp prefers a user's own copy over the plugin's copy", () => {
  const saved = process.env.VIBE_ACP_CMD
  delete process.env.VIBE_ACP_CMD
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-user-'))
  try {
    const userDir = join(dir, '.local', 'bin')
    mkdirSync(userDir, { recursive: true })
    const user = join(userDir, 'vibe-acp.exe')
    writeFileSync(user, '')
    const ownDir = join(dir, '.magpie-mistral-pool', 'vibe-acp', '3.2.0')
    mkdirSync(ownDir, { recursive: true })
    writeFileSync(join(ownDir, 'vibe-acp.exe'), '')
    const opts = { platform: 'win32', probe: () => '', pathLookup: () => undefined, home: dir }
    assert.equal(resolveVibeAcp('', opts), user)
  } finally {
    if (saved !== undefined) process.env.VIBE_ACP_CMD = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ownVibeAcpPath honours MAGPIE_MISTRAL_POOL_HOME', () => {
  const root = mkdtempSync(join(tmpdir(), 'magpie-pool-home-'))
  try {
    const resolved = ownVibeAcpPath({
      env: { MAGPIE_MISTRAL_POOL_HOME: root },
      home: join(root, 'ignored-home'),
      platform: 'win32',
    })
    assert.equal(resolved, join(root, 'vibe-acp', '3.2.0', 'vibe-acp.exe'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("isVibeAcpAvailable sees the plugin's own copy", () => {
  const saved = process.env.VIBE_ACP_CMD
  delete process.env.VIBE_ACP_CMD
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-own-ready-'))
  try {
    const ownDir = join(dir, '.magpie-mistral-pool', 'vibe-acp', '3.2.0')
    mkdirSync(ownDir, { recursive: true })
    writeFileSync(join(ownDir, 'vibe-acp.exe'), '')
    const opts = { platform: 'win32', probe: () => '', env: { PATH: '' }, home: dir }
    assert.equal(isVibeAcpAvailable('', opts), true)
  } finally {
    if (saved !== undefined) process.env.VIBE_ACP_CMD = saved
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findExecutableInPath honours PATHEXT, the Path alias and bare posix names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-path-'))
  try {
    writeFileSync(join(dir, 'vibe-acp.CMD'), '')
    // Windows: an extension-less name is tried against PATHEXT, in order.
    const win = { PATH: dir, PATHEXT: '.EXE;.CMD' }
    assert.equal(findExecutableInPath('vibe-acp', { env: win, platform: 'win32' }), join(dir, 'vibe-acp.CMD'))
    // Some shells spell the variable Path; both spellings are accepted.
    assert.equal(
      findExecutableInPath('vibe-acp', { env: { Path: dir, PATHEXT: '.CMD' }, platform: 'win32' }),
      join(dir, 'vibe-acp.CMD'),
    )
    // A name that already carries an extension is not suffixed again.
    assert.equal(findExecutableInPath('vibe-acp.ps1', { env: win, platform: 'win32' }), undefined)
    // A value with a separator is a path: existence decides, PATH is ignored.
    assert.equal(findExecutableInPath(join(dir, 'vibe-acp.CMD'), { env: {}, platform: 'win32' }), join(dir, 'vibe-acp.CMD'))
    assert.equal(findExecutableInPath(join(dir, 'nope.exe'), { env: {}, platform: 'win32' }), undefined)
    // POSIX never appends PATHEXT, and it does check the execute bit.
    writeFileSync(join(dir, 'vibe-acp'), '')
    chmodSync(join(dir, 'vibe-acp'), 0o755)
    assert.equal(findExecutableInPath('vibe-acp', { env: { PATH: dir }, platform: 'linux' }), join(dir, 'vibe-acp'))
    assert.equal(findExecutableInPath('vibe-acp-absent', { env: { PATH: dir }, platform: 'linux' }), undefined)
    // A file that is there but not executable is not a command. Windows has no
    // execute bit (accessSync ignores X_OK there), so this only holds on POSIX.
    if (process.platform !== 'win32') {
      writeFileSync(join(dir, 'vibe-acp-plain'), '')
      chmodSync(join(dir, 'vibe-acp-plain'), 0o644)
      assert.equal(findExecutableInPath('vibe-acp-plain', { env: { PATH: dir }, platform: 'linux' }), undefined)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isVibeAcpAvailable answers for the path the bridge would launch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-available-'))
  const binary = join(dir, 'vibe-acp.exe')
  try {
    writeFileSync(binary, '')
    // An explicit path is taken as-is and only checked on disk.
    assert.equal(isVibeAcpAvailable(binary, { platform: 'win32' }), true)
    assert.equal(isVibeAcpAvailable(join(dir, 'missing.exe'), { platform: 'win32' }), false)
    // A bare command has to resolve through PATH before it counts.
    assert.equal(
      // The extension case has to match the file on a case-sensitive file
      // system, so PATHEXT is spelled the way the fixture wrote it.
      isVibeAcpAvailable('vibe-acp', { platform: 'win32', env: { PATH: dir, PATHEXT: '.exe' } }),
      true,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the replay budget defaults to 4 MiB and honours options.maxReplayBytes', () => {
  assert.equal(DEFAULT_MAX_REPLAY_BYTES, 4 * 1024 * 1024)
  const big = { role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }
  const base = { system: '', tools: [], serverName: 'magpie_test', history: [] }
  // The old 1 MiB cap bounced a 2 MiB transcript between a 413 and a fallback.
  assert.ok(buildReplayText({ ...base, input: [big] }).length > 2 * 1024 * 1024)
  assert.throws(
    () => buildReplayText({ ...base, input: [big], maxBytes: 1024 * 1024 }),
    (error) => error?.code === 'REPLAY_OVERFLOW' && error?.status === 413,
  )
})

test('replayBudgetOf floors the budget at 4 MiB for missing or tiny windows', () => {
  for (const context of [undefined, null, 0, -1, Number.NaN, 'nope', 262_144]) {
    assert.equal(replayBudgetOf(context), DEFAULT_MAX_REPLAY_BYTES, String(context))
  }
})

test('replayBudgetOf keeps the 1M-token window byte-for-byte at 4 MiB', () => {
  assert.equal(replayBudgetOf(1_048_576), DEFAULT_MAX_REPLAY_BYTES)
  // The static 1M models resolve to that window, so their budget cannot move.
  for (const id of ['mistral-large-4-0', 'mistral-large-latest', 'zai-glm-5-3']) {
    assert.equal(replayBudgetOf(resolveModelSpec(id).maxContextLength), DEFAULT_MAX_REPLAY_BYTES, id)
  }
  // Integration: a transcript just over the derived budget still 413s, the
  // same refusal the fixed 4 MiB produced before W-2.
  // The combined check allows 64 KiB of framing on top, so the payload has to
  // clear that slack before the overflow is real.
  const overBudget = { role: 'user', content: 'x'.repeat(DEFAULT_MAX_REPLAY_BYTES + 128 * 1024) }
  assert.throws(
    () => buildReplayText({ system: '', tools: [], serverName: 'magpie_test', history: [], input: [overBudget] }),
    (error) => error?.code === 'REPLAY_OVERFLOW' && error?.status === 413,
  )
})

test('replayBudgetOf scales a wider window at 4x tokens with an 8 MiB ceiling', () => {
  assert.equal(replayBudgetOf(1_310_720), 5 * 1024 * 1024)
  assert.equal(replayBudgetOf(2_097_152), 8 * 1024 * 1024)
  assert.equal(replayBudgetOf(4_194_304), 8 * 1024 * 1024)
})

test('replayBudgetOf lets an explicit budget win and caps it at 12 MiB', () => {
  assert.equal(replayBudgetOf(1_048_576, 1024 * 1024), 1024 * 1024)
  assert.equal(replayBudgetOf(262_144, 8 * 1024 * 1024), 8 * 1024 * 1024)
  assert.equal(MAX_REPLAY_BYTES_CEILING, 12 * 1024 * 1024)
  assert.equal(replayBudgetOf(262_144, 16 * 1024 * 1024), MAX_REPLAY_BYTES_CEILING)
  // positiveBudget treats Infinity as "no limit" for images and totals; the
  // replay ceiling still applies, because a replay past 12 MiB is not a replay.
  assert.equal(replayBudgetOf(262_144, Infinity), MAX_REPLAY_BYTES_CEILING)
})

test('a bridge without an explicit budget keeps the 4 MiB default', async () => {
  const acp = bridge()
  try {
    assert.equal(acp.maxReplayBytes, DEFAULT_MAX_REPLAY_BYTES)
    assert.equal(acp.maxTotalBytes, DEFAULT_MAX_REPLAY_BYTES + 8 * 1024 * 1024 + 64 * 1024)
  } finally {
    await acp.dispose()
  }
})

test('an explicit maxReplayBytes still wins over the model window', async () => {
  const exact = bridge({ maxReplayBytes: 1024 * 1024 })
  const capped = bridge({ maxReplayBytes: 16 * 1024 * 1024 })
  try {
    assert.equal(exact.maxReplayBytes, 1024 * 1024)
    assert.equal(capped.maxReplayBytes, MAX_REPLAY_BYTES_CEILING)
  } finally {
    await exact.dispose()
    await capped.dispose()
  }
})

test('the per-conversation budget follows the launched model window', async () => {
  const acp = bridge()
  try {
    for (const [session, model] of [['budget-1m', 'mistral-large-4-0'], ['budget-262k', 'mistral-medium-latest']]) {
      const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session,
        payload: payload({ model, messages: [{ role: 'user', content: 'hi' }] }),
      }))
      assert.equal(res.status, 200)
      await res.text()
    }
    const conversations = [...acp.conversations.values()]
    assert.equal(conversations.length, 2)
    // Both known sizes stay on the 4 MiB floor, byte-for-byte unchanged.
    for (const conv of conversations) {
      assert.equal(conv.maxReplayBytes, DEFAULT_MAX_REPLAY_BYTES)
      assert.equal(conv.maxTotalBytes, DEFAULT_MAX_REPLAY_BYTES + 8 * 1024 * 1024 + 64 * 1024)
    }
  } finally {
    await acp.dispose()
  }
})

test('the image budget does not scale with the model window', async () => {
  const acp = bridge({ maxImageBytes: 1024 * 1024 })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'budget-img',
      payload: payload({ model: 'mistral-large-4-0' }),
    }))
    assert.equal(res.status, 200)
    await res.text()
    const conv = [...acp.conversations.values()][0]
    assert.equal(acp.maxImageBytes, 1024 * 1024)
    assert.equal(conv.maxReplayBytes, DEFAULT_MAX_REPLAY_BYTES)
    assert.equal(conv.maxTotalBytes, DEFAULT_MAX_REPLAY_BYTES + 1024 * 1024 + 64 * 1024)
  } finally {
    await acp.dispose()
  }
})

test('a mid-stream ACP failure logs one structured attribution warn', async () => {
  const logs = []
  const acp = bridge({}, (level, message) => logs.push(`${level}: ${message}`))
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'midfail-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_MIDFAIL' }] }),
    }))
    assert.equal(res.status, 200)
    await assert.rejects(() => res.text())
    const failed = logs.filter((line) => line.includes('acp stream failed'))
    assert.equal(failed.length, 1, 'exactly one attribution warn per failed stream')
    const line = failed[0]
    assert.match(line, /phase=streaming/)
    assert.match(line, /code=PROVIDER_ERROR/)
    assert.match(line, /kind=upstream-disconnect/)
    assert.match(line, /fatal=true/)
    assert.match(line, /chunks=\d+/)
    assert.match(line, /bytes=\d+/)
    assert.match(line, /compactionNearby=false/)
  } finally {
    await acp.dispose()
  }
})

test('a caller abort mid-stream never logs a stream-failed warn', async () => {
  const logs = []
  const acp = bridge({}, (level, message) => logs.push(`${level}: ${message}`))
  const controller = new AbortController()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', {
      ...request({ session: 'abort-stream-1', payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_STREAM' }] }) }),
      signal: controller.signal,
    })
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    await reader.read()
    controller.abort()
    await assert.rejects(async () => {
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
    })
    assert.ok(
      !logs.some((line) => line.includes('acp stream failed')),
      'abort must not look like an upstream failure',
    )
  } finally {
    await acp.dispose()
  }
})

test('an open session harvests capabilities and the thinking levels it offers', async () => {
  const acp = bridge({ vibeAcpArgs: [fake, '--capabilities=full', '--thinking=off,low,high,max'] })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'harvest-1',
      payload: payload(),
    }))
    assert.equal(res.status, 200)
    await res.text()
    const conv = [...acp.conversations.values()][0]
    assert.equal(conv.capabilities?.loadSession, true)
    assert.deepEqual(conv.capabilities?.sessionCapabilities, { close: true, delete: true, list: true, fork: true })
    const thinking = conv.configOptions?.find((option) => option?.id === 'thinking')
    assert.equal(thinking?.options?.length, 4)
    assert.deepEqual(acp.offeredThinking.get('mistral-medium-latest'), ['off', 'low', 'high', 'max'])
  } finally {
    await acp.dispose()
  }
})

test('the x-magpie-effort header outranks the body effort', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'effort-hb',
      effortHeader: 'high',
      payload: payload({ reasoning_effort: 'low' }),
    }))
    assert.equal(res.status, 200)
    // Static levels for mistral-medium-latest are off/high, so a body "low"
    // alone would snap to "off"; the header must win instead.
    assert.match(await res.text(), /ok:turn=1:effort=high/)
  } finally {
    await acp.dispose()
  }
})

test('an x-magpie-effort: none header maps to off', async () => {
  const acp = bridge()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'effort-none',
      effortHeader: 'none',
      payload: payload(),
    }))
    assert.equal(res.status, 200)
    // The default with no effort at all is "high"; only the header can reach "off".
    assert.match(await res.text(), /ok:turn=1:effort=off/)
  } finally {
    await acp.dispose()
  }
})

test('a config_option_update mid-session refreshes the harvested levels', async () => {
  const acp = bridge({ vibeAcpArgs: [fake, '--thinking=off,low,high,max'] })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'rethink-1',
      payload: payload({ messages: [{ role: 'user', content: 'TRIGGER_RETHINK' }] }),
    }))
    assert.equal(res.status, 200)
    await res.text()
    assert.deepEqual(acp.offeredThinking.get('mistral-medium-latest'), ['low', 'high'])
  } finally {
    await acp.dispose()
  }
})

test('a later session resolves effort against the levels the bridge harvested', async () => {
  const acp = bridge({ vibeAcpArgs: [fake, '--thinking=off,low,high,max'] })
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'levels-1',
      payload: payload(),
    }))
    await first.text()
    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'levels-2',
      payload: payload({ reasoning_effort: 'low' }),
    }))
    assert.equal(second.status, 200)
    // Static levels would snap "low" to "off"; the harvested set must accept it.
    assert.match(await second.text(), /ok:turn=1:effort=low/)
  } finally {
    await acp.dispose()
  }
})

test('an empty thinking level list is not offered and reshapes on effort change', async () => {
  const acp = bridge({ vibeAcpArgs: [fake, '--capabilities=full', '--empty-thinking'] })
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'empty-thinking-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
      effortHeader: 'off',
    }))
    assert.equal(first.status, 200)
    // The empty list never feeds the harvested level table, so effort resolves
    // against the static one; "off" is a real level there.
    assert.match(await first.text(), /ok:turn=1:effort=off:sess=1:replay=0/)
    const conv = [...acp.conversations.values()][0]
    const pid = conv.child?.pid
    assert.ok(pid, 'expected a live child')

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'empty-thinking-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'and again' },
        ],
      }),
      effortHeader: 'high',
    }))
    assert.equal(second.status, 200)
    // The empty list is a definitive answer, not an offer: the effort change
    // cannot retune in place, so it falls back to the v0.2.7 reshape path —
    // a respawned child whose spawn-time TOML carries the requested level.
    assert.match(await second.text(), /ok:turn=1:effort=high:sess=1:replay=0/)
    assert.notEqual(conv.child?.pid, pid)
  } finally {
    await acp.dispose()
  }
})

test('an empty thinking level list does not wait for the catalog', async () => {
  const acp = bridge({ vibeAcpArgs: [fake, '--capabilities=full', '--empty-thinking'] })
  try {
    const startedAt = Date.now()
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'empty-thinking-2',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
    }))
    assert.equal(res.status, 200)
    await res.text()
    // The pre-fix read "an array counts as offered" only for the catalog wait:
    // an empty list with no catalog on disk used to burn the full 15s window
    // before giving up. A definitive empty answer must return immediately.
    assert.ok(Date.now() - startedAt < 10_000, 'the empty thinking option must not trigger the catalog wait')
  } finally {
    await acp.dispose()
  }
})

const capable = () => bridge({ vibeAcpArgs: [fake, '--capabilities=full', '--thinking=off,low,high,max'] })

const toolNamed = (name) => ({
  type: 'function',
  function: {
    name,
    description: 'A tool',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
})

test('an effort change retunes the warm session without a respawn', async () => {
  const acp = capable()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'retune-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
    }))
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1:effort=high:sess=1:replay=0/)
    const conv = [...acp.conversations.values()][0]
    const pid = conv.child.pid

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'retune-1',
      payload: payload({
        reasoning_effort: 'low',
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'and again' },
        ],
      }),
    }))
    assert.equal(second.status, 200)
    // The retune reached the live session, nothing replayed, and the child
    // that served turn 1 is still the one serving turn 2.
    assert.match(await second.text(), /ok:turn=2:effort=low:sess=1:replay=0/)
    assert.equal(conv.child.pid, pid)
    assert.equal(conv.effort, 'low')
  } finally {
    await acp.dispose()
  }
})

test('a toolset change swaps the session on the same child and replays in full', async () => {
  const acp = capable()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }], tools: [toolNamed('read')] }),
    }))
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1:effort=high:sess=1/)
    const conv = [...acp.conversations.values()][0]
    const pid = conv.child.pid

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'with other tools' },
        ],
        tools: [toolNamed('write')],
      }),
    }))
    assert.equal(second.status, 200)
    // One close+new on the same PID, and the new session got the whole
    // history replayed (the soft-replay note is the marker).
    assert.match(await second.text(), /ok:turn=2:effort=high:sess=2:replay=1/)
    assert.equal(conv.child.pid, pid)
    assert.deepEqual(conv.tools.map((tool) => tool.name), ['write'])
  } finally {
    await acp.dispose()
  }
})

test('a toolset and effort change together still lands the new effort', async () => {
  const acp = capable()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-effort-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }], tools: [toolNamed('read')] }),
    }))
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1:effort=high/)
    const conv = [...acp.conversations.values()][0]
    const pid = conv.child.pid

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-effort-1',
      payload: payload({
        reasoning_effort: 'low',
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'new tools at a lower effort' },
        ],
        tools: [toolNamed('write')],
      }),
    }))
    assert.equal(second.status, 200)
    // The swapped session inherits the spawn-time effort, so the bridge must
    // retune it after session/new; the echo proves the top-up landed.
    assert.match(await second.text(), /ok:turn=2:effort=low:sess=2:replay=1/)
    assert.equal(conv.child.pid, pid)
    assert.equal(conv.effort, 'low')
  } finally {
    await acp.dispose()
  }
})

test('a toolset swap still lands an effort that was tuned in place earlier', async () => {
  const acp = capable()
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-retune-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }], tools: [toolNamed('read')] }),
    }))
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1:effort=high:sess=1:replay=0/)

    // Turn 2 tunes the live session down to low without touching the tools.
    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-retune-1',
      payload: payload({
        reasoning_effort: 'low',
        tools: [toolNamed('read')],
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'retune in place' },
        ],
      }),
    }))
    assert.equal(second.status, 200)
    assert.match(await second.text(), /ok:turn=2:effort=low:sess=1:replay=0/)

    // Turn 3 swaps the toolset at the same low effort; the replacement
    // session inherits the spawn-time high, so the swap must retune it even
    // though the request's effort equals the one already tuned in place.
    const third = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-retune-1',
      payload: payload({
        reasoning_effort: 'low',
        tools: [toolNamed('write')],
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'retune in place' },
          { role: 'assistant', content: 'ok:turn=2' },
          { role: 'user', content: 'new tools at the same effort' },
        ],
      }),
    }))
    assert.equal(third.status, 200)
    assert.match(await third.text(), /ok:turn=3:effort=low:sess=2:replay=1/)
  } finally {
    await acp.dispose()
  }
})

test('a child without session capabilities keeps reshaping on a change', async () => {
  const acp = bridge({ vibeAcpArgs: [fake, '--thinking=off,low,high,max'] })
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'reshape-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }], tools: [toolNamed('read')] }),
    }))
    assert.equal(first.status, 200)
    assert.match(await first.text(), /ok:turn=1:effort=high/)
    const conv = [...acp.conversations.values()][0]
    const pid = conv.child.pid

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'reshape-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'different tools' },
        ],
        tools: [toolNamed('write')],
      }),
    }))
    assert.equal(second.status, 200)
    assert.match(await second.text(), /ok:turn=1/)
    // No in-place support advertised: the child must have been reshaped.
    assert.notEqual(conv.child.pid, pid)
  } finally {
    await acp.dispose()
  }
})

test('a swapped session bills its first turn from a zero baseline', async () => {
  const acp = capable()
  try {
    const first = payload({ messages: [{ role: 'user', content: 'TRIGGER_CUMULATIVE baseline' }], tools: [toolNamed('read')], stream: false })
    const res1 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'swap-usage-1', payload: first }))
    const body1 = await res1.json()
    assert.equal(body1.usage.prompt_tokens, 40000)
    const conv = [...acp.conversations.values()][0]
    const pid = conv.child.pid

    const second = payload({
      messages: [
        { role: 'user', content: 'TRIGGER_CUMULATIVE baseline' },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'TRIGGER_CUMULATIVE again' },
      ],
      tools: [toolNamed('write')],
      stream: false,
    })
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({ session: 'swap-usage-1', payload: second }))
    const body2 = await res2.json()
    // The replacement session restarted its cumulative ledger, so the delta
    // is this turn's real spend again instead of double counting.
    assert.equal(body2.usage.prompt_tokens, 40000)
    assert.equal(conv.child.pid, pid)
  } finally {
    await acp.dispose()
  }
})

// ---- persisted session resume (session/load) -------------------------------

const loadableBase = () => mkdtempSync(join(tmpdir(), 'magpie-acp-load-'))

function loadable(base) {
  return bridge({
    sessionsDir: base,
    vibeAcpArgs: [fake, '--capabilities=full', '--thinking=off,low,high,max', `--session-store=${join(base, 'store.json')}`],
  })
}

test('a recycled bridge resumes the persisted session instead of replaying', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'resume-1',
    payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()

  const acp = loadable(base)
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'resume-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'the second question' },
        ],
      }),
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    // sess=0: the fresh child loaded the persisted session and never called
    // session/new; replay=0 means no soft-rebuild replay either. The echo only
    // carries the last prompt line, which is toPromptBlocks' closing tag here,
    // so the message itself is covered by the delta unit tests below.
    assert.match(text, /ok:turn=1:effort=high:sess=0:replay=0:body=/)
    // The loaded history seeded the cumulative baseline, so this turn bills
    // only its own delta instead of the whole replayed session.
    assert.match(text, /"prompt_tokens":50/)
    assert.match(text, /"completion_tokens":2/)
    // The replay notifications never leak into the answer.
    assert.doesNotMatch(text, /replayed:history/)
  } finally {
    await acp.dispose()
  }
})

test('a mismatched transcript prefix rebuilds and keeps the map entry', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'mismatch-1',
    payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()

  const acp = loadable(base)
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'mismatch-1',
      payload: payload({ messages: [{ role: 'user', content: 'a rewritten first message' }] }),
    }))
    assert.equal(res.status, 200)
    // The client transcript is authoritative: a mismatched prefix must not
    // resume the persisted session.
    assert.match(await res.text(), /sess=1/)
    await acp.syncSessionMap()
    const map = JSON.parse(readFileSync(acp.mapPath, 'utf8'))
    assert.ok(map['s:mismatch-1:plain'])
    assert.ok(Array.isArray(map['s:mismatch-1:plain'].digests))
  } finally {
    await acp.dispose()
  }
})

test('a not-found persisted session drops its map entry and rebuilds', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'gone-1',
    payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()
  // The vibe session file was swept while the bridge was down.
  writeFileSync(join(base, 'store.json'), JSON.stringify({ ids: [] }))

  const acp = loadable(base)
  try {
    await assert.rejects(() => acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'gone-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'TRIGGER_402' },
        ],
      }),
    })))
    // The failed turn never settles, so only the load's own deletion is left:
    // the stale mapping is gone instead of being retried forever.
    await acp.syncSessionMap()
    const map = JSON.parse(readFileSync(acp.mapPath, 'utf8'))
    assert.equal(map['s:gone-1:plain'], undefined)
  } finally {
    await acp.dispose()
  }
})

test('a bridge without the load capability keeps building fresh sessions', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'nocap-1',
    payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()

  // The store still knows the session, so only the capability gate can keep
  // this from loading: sess=1 proves a fresh session/new ran.
  const acp = bridge({
    sessionsDir: base,
    vibeAcpArgs: [fake, `--session-store=${join(base, 'store.json')}`],
  })
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'nocap-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'still no capability' },
        ],
      }),
    }))
    assert.equal(res.status, 200)
    assert.match(await res.text(), /sess=1/)
  } finally {
    await acp.dispose()
  }
})

test('a loaded session re-registers the tools on the recycled bridge', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'tools-resume-1',
    payload: payload({ tools: [toolNamed('read')], messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()

  const acp = loadable(base)
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'tools-resume-1',
      payload: payload({
        tools: [toolNamed('read')],
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'now use the tool' },
        ],
      }),
    }))
    assert.equal(res.status, 200)
    // The loaded session carried the new bridge's MCP endpoint over.
    assert.match(await res.text(), /sess=0:replay=0/)

    // The re-registered endpoint must actually route: a tool-call turn parks
    // on the recycled bridge instead of failing to reach the client.
    const res2 = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'tools-resume-1',
      payload: payload({
        tools: [toolNamed('read')],
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'assistant', content: 'tool please' },
          { role: 'user', content: 'TRIGGER_TOOL' },
        ],
      }),
    }))
    assert.equal(res2.status, 200)
    const text = await res2.text()
    assert.match(text, /"finish_reason":"tool_calls"/)
    assert.match(text, /"name":"read"/)
  } finally {
    await acp.dispose()
  }
})

test('a loaded session keeps its toolset, so an unchanged follow-up never swaps', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'tools-keep-1',
    payload: payload({ tools: [toolNamed('read')], messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()

  const acp = loadable(base)
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'tools-keep-1',
      payload: payload({
        tools: [toolNamed('read')],
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'welcome back' },
        ],
      }),
    }))
    assert.equal(res.status, 200)
    assert.match(await res.text(), /sess=0:replay=0/)
    // The resumed conversation already carries the request toolset; an
    // unchanged follow-up must neither swap nor replay.
    const conv = [...acp.conversations.values()][0]
    assert.deepEqual(conv.tools.map((tool) => tool.name), ['read'])

    const next = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'tools-keep-1',
      payload: payload({
        tools: [toolNamed('read')],
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'welcome back' },
          { role: 'assistant', content: 'ok:turn=2' },
          { role: 'user', content: 'same tools again' },
        ],
      }),
    }))
    assert.equal(next.status, 200)
    assert.match(await next.text(), /ok:turn=2:effort=high:sess=0:replay=0/)
  } finally {
    await acp.dispose()
  }
})

test('a loaded session retunes the effort it was persisted with', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'load-effort-1',
    payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
    effortHeader: 'off',
  }))
  await r1.text()
  await first.dispose()

  const acp = loadable(base)
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'load-effort-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'a harder question' },
        ],
      }),
      effortHeader: 'high',
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    // The persisted session was saved with effort=off and the resume restores
    // that stale level; the load path retunes it to this request's effort
    // before prompting, without giving up the warm resumed session.
    assert.match(text, /ok:turn=1:effort=high:sess=0:replay=0:body=/)
    assert.doesNotMatch(text, /effort=off/)
  } finally {
    await acp.dispose()
  }
})

// vibe 3.2.3 also reports an ended session under its own code; both not-found
// shapes must heal the same way: the retune finds the session gone, the stale
// mapping is dropped, and this same request rebuilds on the warm child.
for (const [label, code] of [['-32602', -32602], ['-31013', -31013]]) {
  test(`a session vanishing mid-retune rebuilds in the same request (${label})`, async () => {
    const base = loadableBase()
    const first = loadable(base)
    const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'retune-gone-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
      effortHeader: 'low',
    }))
    await r1.text()
    await first.dispose()

    const logs = []
    const acp = bridge({
      sessionsDir: base,
      vibeAcpArgs: [fake, '--capabilities=full', '--thinking=off,low,high,max', `--session-store=${join(base, 'store.json')}`, `--retune-not-found=${code}`],
    }, (level, message) => logs.push(`${level}: ${message}`))
    try {
      const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'retune-gone-1',
        payload: payload({
          messages: [
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'ok:turn=1' },
            { role: 'user', content: 'the second question' },
          ],
        }),
        effortHeader: 'high',
      }))
      assert.equal(res.status, 200)
      const text = await res.text()
      // The load landed but the retune found the session gone, so this same
      // request rebuilt on a fresh session (sess=1) carrying the full history
      // as a normal first prompt, with no client-visible failure.
      assert.match(text, /ok:turn=1:effort=high:sess=1:replay=0:body=/)
      assert.ok(logs.some((line) => /session\/load retune found the session gone/.test(line)), logs.join('\n'))
      // The stale mapping is gone; the entry on disk is the rebuilt session's
      // (three digests, not the one the recycled entry carried).
      await acp.syncSessionMap()
      let map = JSON.parse(readFileSync(acp.mapPath, 'utf8'))
      assert.equal(map['s:retune-gone-1:plain']?.digests?.length, 3)
      // The child survived the mid-retune not-found: the conversation is alive
      // on the same process and the next request needs neither a new session
      // nor a respawn.
      const conv = [...acp.conversations.values()].find((entry) => entry.key === 's:retune-gone-1:plain')
      assert.ok(conv, 'expected the conversation to survive')
      assert.equal(conv.alive, true)
      const pid = conv.child?.pid
      const next = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'retune-gone-1',
        payload: payload({
          messages: [
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'ok:turn=1' },
            { role: 'user', content: 'the second question' },
            { role: 'assistant', content: 'ok:turn=1:effort=high:sess=1:replay=1:body=repl' },
            { role: 'user', content: 'a third question' },
          ],
        }),
        effortHeader: 'high',
      }))
      assert.equal(next.status, 200)
      assert.match(await next.text(), /ok:turn=2:effort=high:sess=1:replay=0/)
      assert.equal(conv.child?.pid, pid)
      await acp.syncSessionMap()
      map = JSON.parse(readFileSync(acp.mapPath, 'utf8'))
      assert.equal(map['s:retune-gone-1:plain']?.digests?.length, 5)
    } finally {
      await acp.dispose()
    }
  })
}

test('concurrent conversations both land in the session map', async () => {
  const base = loadableBase()
  const acp = loadable(base)
  try {
    const [one, two] = await Promise.all([
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'par-1',
        payload: payload(),
      })),
      acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
        session: 'par-2',
        payload: payload(),
      })),
    ])
    await one.text()
    await two.text()
    await acp.syncSessionMap()
    const map = JSON.parse(readFileSync(acp.mapPath, 'utf8'))
    // The serialized read-modify-write must not drop one conversation's
    // entry while settling the other's.
    assert.ok(map['s:par-1:plain']?.digests?.length > 0)
    assert.ok(map['s:par-2:plain']?.digests?.length > 0)
  } finally {
    await acp.dispose()
  }
})

test('stale map entries are pruned on the next write', async () => {
  const base = loadableBase()
  const acp = loadable(base)
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'stale-1',
      payload: payload(),
    }))
    await first.text()
    await acp.syncSessionMap()
    const aged = JSON.parse(readFileSync(acp.mapPath, 'utf8'))
    aged['s:stale-1:plain'].updatedAt = Date.now() - 31 * 24 * 60 * 60 * 1_000
    writeFileSync(acp.mapPath, JSON.stringify(aged))

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'stale-2',
      payload: payload(),
    }))
    await second.text()
    await acp.syncSessionMap()
    const map = JSON.parse(readFileSync(acp.mapPath, 'utf8'))
    assert.equal(map['s:stale-1:plain'], undefined)
    assert.ok(map['s:stale-2:plain']?.digests?.length > 0)
  } finally {
    await acp.dispose()
  }
})

test('a changed system prompt does not resume the persisted session', async () => {
  const base = loadableBase()
  const first = loadable(base)
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'fp-1',
    payload: payload({
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hello' },
      ],
    }),
  }))
  await r1.text()
  await first.dispose()

  const acp = loadable(base)
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'fp-1',
      payload: payload({
        messages: [
          { role: 'system', content: 'be verbose' },
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'same session, new shape' },
        ],
      }),
    }))
    assert.equal(res.status, 200)
    // The persisted session was shaped for another system prompt; the load
    // must not splice a different conversation onto it.
    assert.match(await res.text(), /sess=1/)
  } finally {
    await acp.dispose()
  }
})

// ---- catalog readiness wait -------------------------------------------------

test('a late catalog update is harvested instead of falling back', async () => {
  const acp = bridge({
    vibeAcpArgs: [fake, '--capabilities=full', '--catalog-late=200'],
    catalogWaitMs: 5_000,
  })
  try {
    const started = Date.now()
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'catalog-late',
      payload: payload(),
    }))
    assert.equal(res.status, 200)
    await res.text()
    // The wait ended early on the pushed configOptions, well inside its
    // window, and the observed levels replaced the curated fallback.
    assert.ok(Date.now() - started < 4_500)
    assert.deepEqual(acp.offeredThinking.get('mistral-medium-latest'), ['minimal', 'low', 'high'])
  } finally {
    await acp.dispose()
  }
})

test('a missing catalog falls back to the static table after the window', async () => {
  const acp = bridge({
    vibeAcpArgs: [fake, '--capabilities=full'],
    catalogWaitMs: 400,
  })
  try {
    const started = Date.now()
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'catalog-missing',
      payload: payload(),
    }))
    const text = await res.text()
    assert.equal(res.status, 200)
    // The window was actually waited out, then the request went through on
    // the curated table without an error and without a retry.
    assert.ok(Date.now() - started >= 350)
    assert.equal(acp.offeredThinking.size, 0)
    assert.match(text, /effort=high/)
  } finally {
    await acp.dispose()
  }
})

test('a child without session capabilities does not wait for the catalog', async () => {
  const acp = bridge()
  try {
    const started = Date.now()
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'catalog-old',
      payload: payload(),
    }))
    assert.equal(res.status, 200)
    await res.text()
    // An older child never pushes thinking options, so the default window
    // must not be paid on every fresh conversation.
    assert.ok(Date.now() - started < 5_000)
  } finally {
    await acp.dispose()
  }
})

// ---- catalog wait on the swap and resume paths ------------------------------

test('a toolset swap waits for a late catalog and still lands the new effort', async () => {
  const acp = bridge({
    vibeAcpArgs: [fake, '--capabilities=full', '--catalog-late=200'],
    catalogWaitMs: 5_000,
  })
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-late-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }], tools: [toolNamed('read')] }),
    }))
    assert.equal(first.status, 200)
    await first.text()

    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-late-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'with other tools' },
        ],
        tools: [toolNamed('write')],
      }),
      effortHeader: 'low',
    }))
    assert.equal(second.status, 200)
    // The replacement session was created before the catalog push reached it,
    // so the swap waited for the push and the retune landed; without the wait
    // the new session would silently keep the spawn-time "high".
    assert.match(await second.text(), /ok:turn=2:effort=low:sess=2:replay=1/)
  } finally {
    await acp.dispose()
  }
})

test('a resumed session waits for a late catalog and still lands the new effort', async () => {
  const base = loadableBase()
  const mk = () => bridge({
    sessionsDir: base,
    vibeAcpArgs: [fake, '--capabilities=full', '--catalog-late=200', `--session-store=${join(base, 'store.json')}`],
    catalogWaitMs: 5_000,
  })
  const first = mk()
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'resume-late-1',
    payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()

  const acp = mk()
  try {
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'resume-late-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'the second question' },
        ],
      }),
      effortHeader: 'off',
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    // The recycled child restored the persisted session before the catalog
    // push reached it; the resume waited for the push and retuned, instead of
    // silently keeping the persisted "high".
    assert.match(text, /ok:turn=1:effort=off:sess=0:replay=0/)
  } finally {
    await acp.dispose()
  }
})

test('a closed catalog window keeps the pre-fix swap semantics', async () => {
  const acp = bridge({
    vibeAcpArgs: [fake, '--capabilities=full', '--catalog-late=60_000'],
    catalogWaitMs: 0,
  })
  try {
    const first = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-gate-1',
      payload: payload({ messages: [{ role: 'user', content: 'hello' }], tools: [toolNamed('read')] }),
    }))
    assert.equal(first.status, 200)
    await first.text()
    const conv = [...acp.conversations.values()][0]
    const pid = conv.child.pid

    const started = Date.now()
    const second = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'swap-gate-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'a different opening' },
          { role: 'user', content: 'with other tools' },
        ],
        tools: [toolNamed('write')],
      }),
      effortHeader: 'off',
    }))
    assert.equal(second.status, 200)
    const text = await second.text()
    // Nothing waited: with no harvested levels the swap is not offered at
    // all, so the v0.2.7 reshape stands — a fresh child whose spawn-time TOML
    // carries the requested level.
    assert.match(text, /ok:turn=1:effort=off:sess=1:replay=0/)
    assert.notEqual(conv.child.pid, pid)
    assert.ok(Date.now() - started < 5_000, 'a closed catalog window must not stall the swap path')
  } finally {
    await acp.dispose()
  }
})

test('a closed catalog window keeps the pre-fix resume semantics', async () => {
  const base = loadableBase()
  const mk = () => bridge({
    sessionsDir: base,
    vibeAcpArgs: [fake, '--capabilities=full', '--catalog-late=60_000', `--session-store=${join(base, 'store.json')}`],
    catalogWaitMs: 0,
  })
  const first = mk()
  const r1 = await first.fetch('https://api.mistral.ai/v1/chat/completions', request({
    session: 'resume-gate-1',
    payload: payload({ messages: [{ role: 'user', content: 'hello' }] }),
  }))
  await r1.text()
  await first.dispose()

  const acp = mk()
  try {
    const started = Date.now()
    const res = await acp.fetch('https://api.mistral.ai/v1/chat/completions', request({
      session: 'resume-gate-1',
      payload: payload({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'ok:turn=1' },
          { role: 'user', content: 'the second question' },
        ],
      }),
      effortHeader: 'off',
    }))
    assert.equal(res.status, 200)
    const text = await res.text()
    // Nothing waited and no thinking option was offered, so no retune ran:
    // the persisted level stands, exactly like the pre-fix resume on a cold
    // child.
    assert.match(text, /ok:turn=1:effort=high:sess=0:replay=0/)
    assert.ok(Date.now() - started < 5_000, 'a closed catalog window must not stall the resume path')
  } finally {
    await acp.dispose()
  }
})

