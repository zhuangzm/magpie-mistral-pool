// Plan and allowance reads, shaped as Magpie usage windows.
//
// GET {base}/billing/subscription and GET {base}/billing/budget are the two
// reads the official CLI makes. /budget needs a permission some members do
// not have; a 403 there is normal and must degrade to "plan only", never
// break the usage card.

import { baseUrlOf, combineSignal, sanitizeHeaders } from './core.mjs'

const POOLS = [
  ['vibe_budget', 'Monthly Vibe'],
  ['api_budget', 'Platform API credits'],
]

/** The allowance pool a key's own usage is billed to. */
export function poolForKeyType(keyType) {
  return keyType === 'api' ? 'api_budget' : 'vibe_budget'
}

// Which pool an entry's requests actually spend, by engine. A direct entry
// spends the Platform API credits no matter which key type it holds; an acp
// entry spends the Monthly Vibe allowance (an api key there is a
// misconfiguration, but its own pool is still the honest answer).
export function poolForEngine(engine, keyType) {
  return engine === 'direct' || keyType === 'api' ? 'api_budget' : 'vibe_budget'
}

const usd = (value) => Math.round(value * 1e6) / 1e6

/** Seconds from now until an ISO reset time, or undefined when unparseable. */
export function resetSpan(resetAt) {
  if (typeof resetAt !== 'string') return undefined
  const at = Date.parse(resetAt)
  if (!Number.isFinite(at)) return undefined
  const delta = at - Date.now()
  return delta > 0 ? Math.round(delta / 1000) : undefined
}

const CURRENCY_SYMBOLS = { USD: '$', EUR: '€', GBP: '£' }

function money(amount, currency) {
  const symbol = CURRENCY_SYMBOLS[currency] ?? ''
  return symbol ? `${symbol}${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency ?? ''}`.trim()
}

/**
 * Turn a /billing/budget response into usage windows.
 *
 * `counting` picks the pool routing reads. The other pool is still attached
 * with `aside: true`, so the card shows both allowances while only the key's
 * own pool counts. "all" makes both count.
 */
export function budgetToWindows(budget, counting = 'vibe_budget') {
  const windows = []
  for (const [poolKey, name] of POOLS) {
    const pool = budget?.[poolKey]
    if (!pool || typeof pool.usage_percentage !== 'number' || !Number.isFinite(pool.usage_percentage)) continue
    const limit = Number(pool.initial_budget) > 0 ? Number(pool.initial_budget) : 0
    const used = pool.usage_percentage
    const amount = limit > 0 ? usd((limit * used) / 100) : 0
    const currency = pool.currency ?? 'USD'
    const resetsAt = typeof pool.reset_at === 'string' ? Date.parse(pool.reset_at) : NaN
    const window = {
      name,
      used,
      limit,
      amount,
      unit: currency,
      span: resetSpan(pool.reset_at) ?? 30 * 86_400,
      display: limit > 0 ? `${money(amount, currency)} / ${money(limit, currency)}` : `${used.toFixed(1)}%`,
    }
    if (Number.isFinite(resetsAt)) window.resetsAt = resetsAt
    if (pool.payg_enabled !== undefined) window.payg_enabled = pool.payg_enabled
    if (counting !== 'all' && poolKey !== counting) window.aside = true
    windows.push(window)
  }
  return windows
}

/**
 * Read both billing endpoints. Never throws for an HTTP failure: each side
 * carries its status so a 403 on /budget can be told apart from a dead
 * network, and both data fields stay null.
 */
async function readBillingErrorDetail(response) {
  try {
    const text = await response.text()
    if (!text) return ''
    try {
      const body = JSON.parse(text)
      for (const field of ['detail', 'message', 'error']) {
        if (typeof body?.[field] === 'string' && body[field].trim()) {
          return body[field].trim().slice(0, 200)
        }
      }
    } catch {
      // plain text fallback
    }
    return text.trim().slice(0, 200)
  } catch {
    return ''
  }
}

export async function fetchBilling(key, options = {}) {
  const base = baseUrlOf(options)
  const fetchImpl = options.fetch ?? globalThis.fetch
  const headers = sanitizeHeaders(null, { key, userAgent: options.userAgent })
  const timeoutMs = options.timeoutMs ?? 8_000

  const ask = async (path) => {
    try {
      const response = await fetchImpl(`${base}${path}`, {
        headers,
        signal: combineSignal(timeoutMs, options.signal),
      })
      if (!response.ok) {
        // Read the body for the human-readable reason before hanging up: a 402
        // here is the only way the UI can explain why a pool stopped working.
        const detail = await readBillingErrorDetail(response)
        return { status: response.status, data: null, detail }
      }
      return { status: response.status, data: await response.json().catch(() => null), detail: '' }
    } catch (error) {
      // Surface a caller-initiated abort; only network/timeout becomes status 0.
      if (options.signal?.aborted) throw error
      return { status: 0, data: null, detail: '' }
    }
  }

  const [subscription, budget] = await Promise.all([
    ask('/billing/subscription'),
    ask('/billing/budget'),
  ])
  return {
    subscription: subscription.data,
    budget: budget.data,
    subscriptionStatus: subscription.status,
    budgetStatus: budget.status,
    ...(subscription.detail ? { subscriptionDetail: subscription.detail } : {}),
    ...(budget.detail ? { budgetDetail: budget.detail } : {}),
  }
}

/** Whether a pool is used up, ignoring overage when PAYG is switched on. */
export function isPoolExhausted(pool, paygEnabled = false) {
  if (!pool || typeof pool.usage_percentage !== 'number' || !Number.isFinite(pool.usage_percentage)) {
    return false
  }
  if (paygEnabled === true || pool.payg_enabled === true) return false
  return pool.usage_percentage >= 100
}

/** Whether a pool reports a positive limit that is not yet fully used. */
export function hasRemainingQuota(pool) {
  if (!pool || typeof pool.usage_percentage !== 'number' || !Number.isFinite(pool.usage_percentage)) {
    return false
  }
  if (pool.initial_budget !== undefined && !(Number(pool.initial_budget) > 0)) return false
  return pool.usage_percentage < 100
}

/**
 * Which pool an `auto` entry is actually spending right now.
 *
 * An API key, or a host without `vibe-acp`, runs right through to the Platform
 * API. A Vibe key leads with the Monthly Vibe allowance and only flips to the
 * Platform API credits once Vibe is exhausted and API still has quota.
 */
export function selectAutoCountingPool(billing, info = {}, { acpAvailable = true } = {}) {
  if (info?.keyType === 'api' || !acpAvailable) return 'api_budget'
  const budget = billing?.budget
  const vibe = budget?.vibe_budget
  const api = budget?.api_budget
  const payg = billing?.subscription?.vibe_payg_enabled === true || vibe?.payg_enabled === true
  if (isPoolExhausted(vibe, payg) && hasRemainingQuota(api)) return 'api_budget'
  return 'vibe_budget'
}

/** The Magpie usage shape: plan plus the windows the key's own pool leads. */
export function usageFromBilling(billing, info = {}, options = {}) {
  const counting = options.counting ?? poolForKeyType(info.keyType)
  const windows = budgetToWindows(billing?.budget, counting)
  const plan = billing?.subscription?.plan_name ?? info.planName ?? undefined
  const payg = billing?.subscription?.vibe_payg_enabled ?? billing?.budget?.vibe_budget?.payg_enabled
  const out = { windows }
  if (plan) out.plan = plan
  if (payg !== undefined) out.payg = payg

  const subStatus = billing?.subscriptionStatus
  const budStatus = billing?.budgetStatus
  if (!billing?.subscription && !billing?.budget) {
    if (subStatus === 401 || budStatus === 401) {
      out.error = 'Mistral rejected the key (401); sign in again'
      out.signIn = 'expired'
    } else if (subStatus === 402 || budStatus === 402) {
      const detail = billing?.subscriptionDetail || billing?.budgetDetail
      out.error = detail
        ? `Mistral subscription inactive (402): ${detail}`
        : 'Mistral subscription inactive (402); check https://admin.mistral.ai/subscription'
    } else if (subStatus === 0 && budStatus === 0) {
      out.error = 'Mistral billing endpoints unreachable'
    } else if ((subStatus === 0 || subStatus >= 400) && (budStatus === 0 || budStatus >= 400)) {
      out.error = `Mistral billing read failed (subscription=${subStatus}, budget=${budStatus})`
    }
  } else if (!billing?.subscription || !billing?.budget) {
    // One endpoint answered and the other did not. Keep the half we have and
    // name the failing half, but never claim the sign-in expired: the host
    // clears its key cache and evicts a warm bridge on that signal, and a
    // single flapping 401 must not kill a running task. A 403 on /budget is
    // the documented "no permission" answer, not a fault.
    const part = !billing?.subscription ? 'subscription' : 'budget'
    const status = !billing?.subscription ? subStatus : budStatus
    const detail = !billing?.subscription ? billing?.subscriptionDetail : billing?.budgetDetail
    if (status === 401) {
      out.error = `Mistral ${part} read was rejected (401); the other endpoint still answered`
    } else if (status === 402) {
      out.error = `Mistral ${part} is inactive (402)${detail ? `: ${detail}` : ''}`
    } else if (status === 0) {
      out.error = `Mistral ${part} endpoint was unreachable; the other one still answered`
    } else if (typeof status === 'number' && status >= 400 && status !== 403) {
      out.error = `Mistral ${part} read failed (${status})`
    }
  }
  return out
}
