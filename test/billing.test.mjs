import test from 'node:test'
import assert from 'node:assert/strict'

import {
  budgetToWindows,
  fetchBilling,
  poolForEngine,
  poolForKeyType,
  resetSpan,
  selectAutoCountingPool,
  usageFromBilling,
} from '../src/billing.mjs'

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

const RESET = new Date(Date.now() + 5 * 86_400_000).toISOString()

test('both pools become windows, the non-counting one aside', () => {
  const windows = budgetToWindows(
    {
      vibe_budget: { usage_percentage: 42.5, initial_budget: 300, reset_at: RESET, payg_enabled: true },
      api_budget: { usage_percentage: 100, initial_budget: 30, reset_at: RESET },
    },
    'vibe_budget',
  )
  assert.equal(windows.length, 2)
  assert.equal(windows[0].name, 'Monthly Vibe')
  assert.equal(windows[0].used, 42.5)
  assert.equal(windows[0].limit, 300)
  assert.equal(windows[0].amount, 127.5)
  assert.equal(windows[0].unit, 'USD')
  assert.equal(windows[0].display, '$127.50 / $300.00')
  assert.equal(windows[0].aside, undefined)
  assert.equal(windows[0].payg_enabled, true)
  assert.equal(windows[0].resetsAt, Date.parse(RESET))
  assert.ok(windows[0].span > 4 * 86_400)

  assert.equal(windows[1].name, 'Platform API credits')
  assert.equal(windows[1].amount, 30)
  assert.equal(windows[1].aside, true)
})

test('the counting pool flips with the key type', () => {
  assert.equal(poolForKeyType('vibe'), 'vibe_budget')
  assert.equal(poolForKeyType('unknown'), 'vibe_budget')
  assert.equal(poolForKeyType('api'), 'api_budget')

  const budget = {
    vibe_budget: { usage_percentage: 10, initial_budget: 300 },
    api_budget: { usage_percentage: 10, initial_budget: 30 },
  }
  assert.equal(budgetToWindows(budget, 'api_budget')[0].aside, true)
  assert.equal(budgetToWindows(budget, 'all')[0].aside, undefined)
})

test('the counting pool is worded by channel, not only by key type', () => {
  assert.equal(poolForEngine('direct', 'vibe'), 'api_budget')
  assert.equal(poolForEngine('direct', 'api'), 'api_budget')
  assert.equal(poolForEngine('acp', 'vibe'), 'vibe_budget')
  assert.equal(poolForEngine('acp', 'api'), 'api_budget')
  assert.equal(poolForEngine('auto', 'vibe'), 'vibe_budget')
})

test('a missing initial_budget still reports the percentage', () => {
  const [window] = budgetToWindows({ vibe_budget: { usage_percentage: 12.5 } }, 'vibe_budget')
  assert.equal(window.used, 12.5)
  assert.equal(window.limit, 0)
  assert.equal(window.amount, 0)
  assert.equal(window.span, 30 * 86_400)
  assert.equal(window.resetsAt, undefined)
})

test('a 403 on /budget degrades to the plan instead of throwing', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/billing/subscription')) {
      return json({ plan_name: 'Vibe Pro', vibe_payg_enabled: true })
    }
    return json({ detail: 'forbidden' }, 403)
  }
  const billing = await fetchBilling('k', { fetch: fetchImpl })
  assert.equal(billing.subscription.plan_name, 'Vibe Pro')
  assert.equal(billing.subscriptionStatus, 200)
  assert.equal(billing.budget, null)
  assert.equal(billing.budgetStatus, 403)

  const usage = usageFromBilling(billing, { keyType: 'vibe' })
  assert.equal(usage.plan, 'Vibe Pro')
  assert.deepEqual(usage.windows, [])
  assert.equal(usage.payg, true)
})

test('usageFromBilling falls back to the whoami plan name', () => {
  const usage = usageFromBilling(
    { subscription: null, budget: { api_budget: { usage_percentage: 1, initial_budget: 30 } } },
    { keyType: 'api', planName: 'Vibe Max' },
  )
  assert.equal(usage.plan, 'Vibe Max')
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].aside, undefined)
})

test('resetSpan parses ISO dates and rejects nonsense', () => {
  assert.ok(resetSpan(RESET) > 4 * 86_400)
  assert.equal(resetSpan('not a date'), undefined)
  assert.equal(resetSpan(new Date(Date.now() - 1_000).toISOString()), undefined)
  assert.equal(resetSpan(undefined), undefined)
})

test('usageFromBilling reports 401 expiry and unreachable endpoints', () => {
  const expired = usageFromBilling(
    { subscription: null, budget: null, subscriptionStatus: 401, budgetStatus: 401 },
    { keyType: 'unknown' },
  )
  assert.deepEqual(expired.windows, [])
  assert.equal(expired.signIn, 'expired')
  assert.match(expired.error, /401/)

  const offline = usageFromBilling(
    { subscription: null, budget: null, subscriptionStatus: 0, budgetStatus: 0 },
    { keyType: 'unknown' },
  )
  assert.deepEqual(offline.windows, [])
  assert.equal(offline.signIn, undefined)
  assert.match(offline.error, /unreachable/)

  const mixed = usageFromBilling(
    { subscription: null, budget: null, subscriptionStatus: 0, budgetStatus: 502 },
    { keyType: 'unknown' },
  )
  assert.deepEqual(mixed.windows, [])
  assert.match(mixed.error, /subscription=0, budget=502/)
})

test('fetchBilling rethrows a caller abort instead of reporting unreachable', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    fetchBilling('k', {
      signal: controller.signal,
      fetch: async () => { throw new DOMException('aborted', 'AbortError') },
    }),
  )
})

test('selectAutoCountingPool leads with whichever pool can still be spent', () => {
  const fresh = { usage_percentage: 12.5, initial_budget: 300 }
  const spent = { usage_percentage: 100, initial_budget: 300 }
  const apiFresh = { usage_percentage: 1.27, initial_budget: 30 }
  const apiSpent = { usage_percentage: 100, initial_budget: 30 }
  const budget = (vibe, api) => ({ budget: { vibe_budget: vibe, api_budget: api } })
  const vibe = { keyType: "vibe" }

  // An API key never reaches the Monthly Vibe allowance.
  assert.equal(selectAutoCountingPool(budget(fresh, apiFresh), { keyType: 'api' }), 'api_budget')
  // Nothing spent yet: the $300 allowance is what the card leads with.
  assert.equal(selectAutoCountingPool(budget(fresh, apiFresh), vibe), 'vibe_budget')
  // Allowance gone, credits left: the card flips to the $30 pool.
  assert.equal(selectAutoCountingPool(budget(spent, apiFresh), vibe), 'api_budget')
  // Nothing left anywhere: stay on the pool the engine really bills.
  assert.equal(selectAutoCountingPool(budget(spent, apiSpent), vibe), 'vibe_budget')
  // Pay-as-you-go overage keeps the allowance usable past 100%.
  assert.equal(
    selectAutoCountingPool(
      { ...budget(spent, apiFresh), subscription: { vibe_payg_enabled: true } },
      vibe,
    ),
    'vibe_budget',
  )
  // A host without vibe-acp can only spend API credits.
  assert.equal(selectAutoCountingPool(budget(fresh, apiFresh), vibe, { acpAvailable: false }), 'api_budget')
})

test('usageFromBilling explains an inactive subscription with the API detail', () => {
  const detailed = usageFromBilling({
    subscription: null,
    budget: null,
    subscriptionStatus: 402,
    budgetStatus: 402,
    budgetDetail: 'no active subscription',
  })
  assert.match(detailed.error, /inactive \(402\)/)
  assert.match(detailed.error, /no active subscription/)

  const bare = usageFromBilling({ subscription: null, budget: null, subscriptionStatus: 402, budgetStatus: 402 })
  assert.match(bare.error, /admin\.mistral\.ai\/subscription/)
})

test('usageFromBilling keeps the healthy half when one endpoint fails', () => {
  const halfBudget = usageFromBilling(
    {
      subscription: null,
      budget: {
        vibe_budget: { usage_percentage: 3, initial_budget: 300, reset_at: RESET },
        api_budget: { usage_percentage: 1, initial_budget: 30, reset_at: RESET },
      },
      subscriptionStatus: 401,
      budgetStatus: 200,
    },
    { keyType: 'vibe' },
  )
  assert.equal(halfBudget.windows.length, 2)
  assert.equal(halfBudget.signIn, undefined)
  assert.match(halfBudget.error, /subscription read was rejected \(401\)/)

  const halfSubscription = usageFromBilling(
    {
      subscription: { plan_name: 'Vibe Pro' },
      budget: null,
      subscriptionStatus: 200,
      budgetStatus: 402,
      budgetDetail: 'no active subscription',
    },
    { keyType: 'vibe' },
  )
  assert.equal(halfSubscription.plan, 'Vibe Pro')
  assert.equal(halfSubscription.signIn, undefined)
  assert.match(halfSubscription.error, /budget is inactive \(402\): no active subscription/)

  const forbidden = usageFromBilling(
    { subscription: { plan_name: 'Vibe Pro' }, budget: null, subscriptionStatus: 200, budgetStatus: 403 },
    { keyType: 'vibe' },
  )
  assert.equal(forbidden.error, undefined)

  const unreachable = usageFromBilling(
    {
      subscription: null,
      budget: { vibe_budget: { usage_percentage: 3, initial_budget: 300 } },
      subscriptionStatus: 0,
      budgetStatus: 200,
    },
    { keyType: 'vibe' },
  )
  assert.equal(unreachable.signIn, undefined)
  assert.match(unreachable.error, /subscription endpoint was unreachable/)

  const serverError = usageFromBilling(
    { subscription: { plan_name: 'Vibe Pro' }, budget: null, subscriptionStatus: 200, budgetStatus: 502 },
    { keyType: 'vibe' },
  )
  assert.match(serverError.error, /budget read failed \(502\)/)
})
