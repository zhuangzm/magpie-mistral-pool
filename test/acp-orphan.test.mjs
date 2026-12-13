// Regression tests for orphaned-turn reclamation: a client that disconnects
// without the abort reaching the bridge freezes the turn's consumer loop, so
// the in-generator timeouts never fire and the session pins its child forever.
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AcpBridge } from '../src/acp/runtime.mjs'

const fake = fileURLToPath(new URL('../fixtures/fake-vibe-acp.mjs', import.meta.url))

function bridge(options = {}) {
  return new AcpBridge({
    apiKey: 'test-key',
    options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [fake],
      sourceVibeHome: join(tmpdir(), 'magpie-acp-test-home'),
      sessionsDir: join(tmpdir(), 'magpie-acp-test-sessions'),
      firstOutputMs: 30_000,
      idleMs: 30_000,
      relayAfterMs: 30_000,
      sweepIntervalMs: 100,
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
      stream: true,
      ...extra,
    }),
  })
}

const delay = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

async function waitForGone(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    if (Date.now() >= deadline) return false
    await delay(50)
  }
}

async function waitUntil(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(50)
  }
  return predicate()
}

test('ACP reclaims an unsettled turn whose consumer vanished', async () => {
  const acp = bridge({ orphanTurnMs: 200 })
  try {
    // Start a slow streamed turn, then drop the response without reading or
    // cancelling it: nobody pulls the stream, so the turn never settles and
    // the in-generator timeouts never run.
    const res = await chat(acp, 'orphan-1', { messages: [{ role: 'user', content: 'TRIGGER_SLOW IGNORE_CANCEL' }] })
    assert.equal(res.status, 200)
    const conv = [...acp.conversations.values()].find((candidate) => candidate.turn && !candidate.turn.settled)
    assert.ok(conv, 'expected an unsettled turn')
    const child = conv.child

    // Age the turn and the conversation past the orphan limit, then let the
    // sweeper run.
    conv.turn.startedAt = Date.now() - 1_000
    conv.turn.lastProgressAt = Date.now() - 1_000
    conv.lastUsed = Date.now() - 1_000
    // Poll for the sweep instead of racing a fixed delay: a loaded runner can
    // take longer than one 100ms tick to reclaim, and a real failure to reclaim
    // still trips the timeout below.
    assert.equal(await waitUntil(() => !conv.alive && !conv.child), true, 'the sweeper should reclaim the orphan')
    assert.equal(await waitForGone(child.pid), true)
    assert.equal(acp.stats.live, 0)

    // The bridge keeps serving: a new request opens a fresh child.
    const next = await chat(acp, 'orphan-2')
    assert.equal(next.status, 200)
    await res.body?.cancel?.().catch?.(() => {})
    await next.body?.cancel?.().catch?.(() => {})
  } finally {
    await acp.dispose()
  }
})

test('ACP keeps a young unsettled turn and a busy bridge working', async () => {
  const acp = bridge({ orphanTurnMs: 60_000 })
  try {
    const res = await chat(acp, 'young-1', { messages: [{ role: 'user', content: 'TRIGGER_SLOW IGNORE_CANCEL' }] })
    assert.equal(res.status, 200)
    const conv = [...acp.conversations.values()].find((candidate) => candidate.turn && !candidate.turn.settled)
    assert.ok(conv, 'expected an unsettled turn')

    // The turn is only "now" old: the sweeper must leave it alone.
    // Wait for the fixture's single thought chunk (not a fixed delay): a
    // slow runner delivers it late, and only then has the turn really made
    // progress for the sweeper to (wrongly) judge. The trailing wait spans
    // several sweep ticks; more wait only helps the assertion.
    assert.equal(
      await waitUntil(() => Number(conv.turn?.lastProgressAt || 0) > Number(conv.turn?.startedAt || 0)),
      true,
      'the slow turn should have made progress',
    )
    await delay(250)
    assert.equal(conv.alive, true)
    assert.equal(acp.stats.live, 1)
    await res.body?.cancel?.().catch?.(() => {})
  } finally {
    await acp.dispose()
  }
})

test('ACP evicts an orphaned frozen turn under session pressure', async () => {
  const acp = bridge({ maxSessions: 1, orphanTurnMs: 200, sweepIntervalMs: 10_000 })
  try {
    const res = await chat(acp, 'pressure-1', { messages: [{ role: 'user', content: 'TRIGGER_SLOW IGNORE_CANCEL' }] })
    assert.equal(res.status, 200)
    const conv = [...acp.conversations.values()].find((candidate) => candidate.turn && !candidate.turn.settled)
    assert.ok(conv, 'expected an unsettled turn')

    // Wait for the initial prefetch to deliver the fixture's single thought
    // chunk and then go quiet: aging before the quiet window let an
    // in-flight chunk un-age the clocks and race the eviction on slow
    // runners.
    assert.equal(
      await waitUntil(() => Number(conv.turn?.lastProgressAt || 0) > Number(conv.turn?.startedAt || 0)),
      true,
      'the frozen turn should have made progress',
    )
    await waitUntil(() => Date.now() - Number(conv.turn?.lastProgressAt || 0) >= 250)

    // Age the frozen turn, then open a second conversation: the bridge is
    // full, the frozen turn is orphaned, so it must be evicted for the new
    // session instead of answering MAX_SESSIONS.
    conv.turn.startedAt = Date.now() - 1_000
    conv.turn.lastProgressAt = Date.now() - 1_000
    conv.lastUsed = Date.now() - 1_000
    const next = await chat(acp, 'pressure-2')
    assert.equal(next.status, 200)
    assert.equal(conv.alive, false)
    assert.equal(acp.stats.live, 1)
    await res.body?.cancel?.().catch?.(() => {})
    await next.body?.cancel?.().catch?.(() => {})
  } finally {
    await acp.dispose()
  }
})

test('ACP keeps an actively consumed stream past the orphan age', async () => {
  const acp = bridge({ orphanTurnMs: 400, idleMs: 5_000, firstOutputMs: 5_000, sweepIntervalMs: 50 })
  try {
    const res = await chat(acp, 'live-stream', {
      messages: [{ role: 'user', content: 'TRIGGER_STREAM' }],
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /stream:/)
    assert.equal(acp.stats.live, 1)
  } finally {
    await acp.dispose()
  }
})

test('ACP keeps a pre-first-token turn alive until its first-output budget', async () => {
  const acp = bridge({ orphanTurnMs: 200, idleMs: 1_000, firstOutputMs: 3_000, sweepIntervalMs: 50 })
  try {
    const res = await chat(acp, 'late-first-token', {
      messages: [{ role: 'user', content: 'TRIGGER_DELAYED' }],
    })
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.match(text, /late:/)
  } finally {
    await acp.dispose()
  }
})
