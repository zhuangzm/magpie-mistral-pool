import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpBridge } from '../src/acp/runtime.mjs'

const fake = fileURLToPath(new URL('../fixtures/fake-vibe-acp.mjs', import.meta.url))
const tool = {
  type: 'function',
  function: {
    name: 'read',
    description: 'Read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
}

function bridge(options = {}, log) {
  return new AcpBridge({
    apiKey: 'test-key',
    log,
    options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [fake],
      sourceVibeHome: join(tmpdir(), 'magpie-acp-test-home'),
      sessionsDir: join(tmpdir(), 'magpie-acp-test-sessions'),
      firstOutputMs: 5_000,
      idleMs: 5_000,
      relayAfterMs: 30_000,
      ...options,
    },
  })
}

function chat(acp, session, extra = {}) {
  return acp.fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', 'x-session-id': session }),
    body: JSON.stringify({
      model: 'mistral-medium-latest',
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
      ...extra,
    }),
  })
}

async function park(acp, session, extra = {}) {
  const response = await chat(acp, session, {
    messages: [{ role: 'user', content: 'TRIGGER_TOOL' }],
    tools: [tool],
    ...extra,
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /"finish_reason":"tool_calls"/)
  const id = /"id":"(call_[^"]+)"/.exec(text)?.[1]
  assert.ok(id, text)
  const conv = [...acp.conversations.values()].find((candidate) => candidate.turn?.pendingCalls.has(id))
  assert.ok(conv)
  assert.ok(conv.turn.parkedAt > 0)
  return { conv, id }
}

test('ACP reclaims an abandoned park under pressure and replays late tool results', async () => {
  const logs = []
  const acp = bridge({ maxSessions: 1, parkedEvictAfterMs: 1_000 }, (level, message) => logs.push({ level, message }))
  try {
    const { conv, id } = await park(acp, 'park-evict-1')
    const child = conv.child
    assert.equal(acp.stats.parked, 1)
    conv.turn.parkedAt = Date.now() - 2_000

    const next = await chat(acp, 'park-evict-2')
    assert.equal(next.status, 200)
    assert.match(await next.text(), /ok:turn=1/)
    assert.equal(conv.child, undefined)
    assert.equal(acp.stats.parked, 0)
    assert.equal(acp.stats.live, 1)
    assert.ok(logs.some(({ level, message }) => level === 'warn' && /evicted after waiting \d+s for client tool results \(read\)/.test(message)))

    const late = await chat(acp, 'park-evict-1', {
      messages: [
        { role: 'user', content: 'TRIGGER_TOOL' },
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{"path":"hello.txt"}' } }] },
        { role: 'tool', tool_call_id: id, content: 'LATE RESULT' },
      ],
      tools: [tool],
    })
    assert.equal(late.status, 200)
    const lateBody = await late.json()
    assert.equal(lateBody.choices[0].finish_reason, 'tool_calls')
    assert.notEqual(lateBody.choices[0].message.tool_calls[0].id, id)
    assert.notEqual(conv.child, child)
  } finally {
    await acp.dispose()
  }
})

test('ACP evicts the longest-parked session when all slots are parked', async () => {
  const acp = bridge({ maxSessions: 2, parkedEvictAfterMs: 1_000 })
  try {
    const first = await park(acp, 'park-newer')
    const second = await park(acp, 'park-older')
    first.conv.turn.parkedAt = Date.now() - 2_000
    second.conv.turn.parkedAt = Date.now() - 4_000

    const next = await chat(acp, 'park-third')
    assert.equal(next.status, 200)
    await next.text()
    assert.equal(first.conv.alive, true)
    assert.equal(second.conv.alive, false)
    assert.equal(acp.stats.parked, 1)
    assert.equal(acp.stats.live, 2)
  } finally {
    await acp.dispose()
  }
})

test('ACP evicts an idle session before a park past its grace period', async () => {
  const acp = bridge({ maxSessions: 2, parkedEvictAfterMs: 1_000 })
  try {
    const { conv } = await park(acp, 'park-prefer-idle')
    conv.turn.parkedAt = Date.now() - 2_000
    const idleResponse = await chat(acp, 'idle-to-evict')
    await idleResponse.text()
    const idle = [...acp.conversations.values()].find((candidate) => candidate !== conv)
    assert.ok(idle.alive)

    const next = await chat(acp, 'idle-replacement')
    assert.equal(next.status, 200)
    await next.text()
    assert.equal(conv.alive, true)
    assert.equal(idle.alive, false)
    assert.equal(acp.stats.parked, 1)
  } finally {
    await acp.dispose()
  }
})

for (const stream of [false, true]) {
  test(`ACP sweeps an abandoned park and releases its child (stream=${stream})`, async () => {
    const logs = []
    const acp = bridge({ parkedTtlMs: 1_000, sweepIntervalMs: 100 }, (level, message) => logs.push({ level, message }))
    try {
      const { conv } = await park(acp, `park-ttl-${stream}`, { stream })
      const child = conv.child
      assert.equal(acp.stats.parked, 1)
      // Even a recent request must not extend an abandoned tool's deadline.
      conv.lastUsed = Date.now()
      conv.turn.parkedAt = Date.now() - 2_000
      const deadline = Date.now() + 3_000
      while (acp.stats.conversations > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.deepEqual([acp.stats.conversations, acp.stats.parked, acp.stats.live], [0, 0, 0])
      assert.equal(conv.child, undefined)
      assert.equal(conv.tenantKey, undefined)
      assert.ok(logs.some(({ level, message }) => level === 'warn' && /expired after waiting \d+s for client tool results \(read\)/.test(message)))
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => child.once('exit', resolve))
      }
      assert.ok(child.exitCode !== null || child.signalCode !== null)
    } finally {
      await acp.dispose()
    }
  })
}
