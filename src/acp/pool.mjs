// The per-key pool of live ACP bridges: one vibe-acp child tree per API key,
// recycled by an idle TTL and, when several keys are in play, by LRU order.
//
// Nothing here speaks HTTP. acpFor(key) hands a bridge to the auto/ACP
// transport, which asks for it per request, so a bridge evicted by its idle
// timer, by LRU pressure or by a dead key can never leave a dead fetch behind.

import { spawn } from 'node:child_process'
import { createAcpBridge } from './runtime.mjs'
import { cmdShimArgv } from './config.mjs'

const isBridgeBusy = (bridge) => (
  typeof bridge.isBusy === 'function'
    ? bridge.isBusy()
    : bridge.stats.activeRequests > 0
      || [...bridge.conversations.values()].some((conv) =>
        conv.turn?.pendingCalls.size > 0
        || (conv.turn && !conv.turn.settled && !conv.turn.finished))
)

/**
 * One pool of bridges. maxBridges caps how many keys hold a child tree at once;
 * bridgeTtlMs (0 disables it) retires a bridge that has been idle and unused.
 *
 * createBridge/resolveBridgeOptions exist so a test can inject a fake; the
 * default builds a real AcpBridge for the key.
 */
export function createBridgePool({
  maxBridges = 4,
  bridgeTtlMs = 30 * 60_000,
  idleCheckMs = 60_000,
  resolveBridgeOptions,
  onEvict,
  create = createAcpBridge,
} = {}) {
  const bridges = new Map()
  let timer

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const evictBridge = (key) => {
    const bridge = bridges.get(key)
    if (!bridge) return
    bridges.delete(key)
    try {
      Promise.resolve(bridge.dispose?.()).catch(() => {})
    } catch {
      // dispose already gone
    }
    if (bridges.size === 0) stopTimer()
    onEvict?.(key)
  }

  const ensureTimer = () => {
    if (bridgeTtlMs <= 0 || timer || bridges.size === 0) return
    timer = setInterval(() => {
      const now = Date.now()
      for (const [key, bridge] of [...bridges.entries()]) {
        const live = bridge.stats?.live ?? 0
        if (!isBridgeBusy(bridge) && live === 0 && now - (bridge.lastUsed ?? 0) > bridgeTtlMs) {
          evictBridge(key)
        }
      }
      if (bridges.size === 0) stopTimer()
    }, idleCheckMs)
    timer.unref?.()
  }

  const acpFor = (key) => {
    const existing = bridges.get(key)
    if (existing) {
      bridges.delete(key)
      bridges.set(key, existing)
      return existing
    }
    if (bridges.size >= maxBridges) {
      for (const candidateKey of [...bridges.keys()]) {
        const candidate = bridges.get(candidateKey)
        if (!candidate || isBridgeBusy(candidate)) continue
        evictBridge(candidateKey)
        if (bridges.size < maxBridges) break
      }
    }
    const bridge = create({
      apiKey: key,
      ...(resolveBridgeOptions ? resolveBridgeOptions(key) : {}),
    })
    bridges.set(key, bridge)
    ensureTimer()
    return bridge
  }

  return {
    acpFor,
    evictBridge,
    /** Read the bridge a key already holds, without creating one. */
    peek(key) {
      return bridges.get(key)
    },
    /** Stop the idle sweep and dispose every bridge the pool still owns. */
    async closeAll() {
      stopTimer()
      const live = [...bridges.values()]
      bridges.clear()
      await Promise.all(live.map((bridge) => Promise.resolve()
        .then(() => bridge.dispose?.())
        .catch(() => {})))
    },
    get size() {
      return bridges.size
    },
  }
}

/**
 * Does this vibe-acp answer `--version` with exit 0? Never throws; 5 s ceiling
 * (20 s after an install).
 *
 * The caller resolves the binary: a version floor decides which copy to launch
 * (config.mjs pickVibeAcp), and probing a different copy here would let an old
 * one on PATH hide the one that is actually going to run.
 */
export function probeCliInstalled({ binary, vibeAcpArgs, timeoutMs = 5_000 } = {}) {
  return new Promise((resolve) => {
    const launchTarget = String(binary ?? 'vibe-acp')
    const baseArgs = Array.isArray(vibeAcpArgs) ? vibeAcpArgs.map(String) : []
    let child
    try {
      const launch = cmdShimArgv(launchTarget, [...baseArgs, '--version'])
      child = spawn(launch.file, launch.argv, {
        windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        stdio: 'ignore',
      })
    } catch {
      resolve(false)
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      done(false)
    }, Number(timeoutMs) > 0 ? Number(timeoutMs) : 5_000)
    timer.unref?.()
    const done = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    child.once('error', () => done(false))
    child.once('exit', (code) => done(code === 0))
  })
}

