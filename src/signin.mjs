// The browser sign-in: the CLI own PKCE flow against console.mistral.ai
// (/api/vibe/sign-in), plus the poll, 429 back-off and exchange steps. Only the
// control plane ever sees a user agent; chat requests never get one.
//
// Callers supply the fetch, the console base and the poll interval, so the whole
// flow can be driven by a test without a socket.

import { createHash, randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import { originOf } from './core.mjs'

export const POLL_EVERY_MS = 3_000
const RATE_LIMIT_MAX_WAIT_MS = 30_000
const POLL_429_MAX_ATTEMPTS = 6
const EXCHANGE_MAX_ATTEMPTS = 6
const SIGN_IN_TTL_MS = 10 * 60 * 1_000
const WORKSPACE_NOT_ELIGIBLE_CODE = 9004

// The control plane (sign-in, poll, exchange, whoami) expects the CLI's own
// user agent. Chat requests never carry one. options.signInUserAgent and
// options.userAgent win over this default.
export const DEFAULT_SIGN_IN_UA = 'mistral-client-python/Mistral-Vibe/3.2.0'
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })

// ---- the browser sign-in (vibe's setup/auth/http_browser_sign_in_gateway) ----

const newVerifier = () => randomBytes(48).toString('base64url')
const challengeOf = (verifier) => createHash('sha256').update(verifier).digest('base64url')

export function rateLimitWaitMs(response, previousMs = 0, baseMs = POLL_EVERY_MS) {
  const raw = response?.headers?.get?.('retry-after')?.trim()
  if (raw) {
    const seconds = Number(raw)
    if (Number.isFinite(seconds)) {
      // A malformed proxy can send a fractional value (e.g. "0.001"); floor the
      // wait at one second so the poll loop never tight-spins on a bogus hint.
      if (seconds > 0) return Math.min(Math.max(Math.ceil(seconds * 1_000), 1_000), RATE_LIMIT_MAX_WAIT_MS)
    } else {
      const at = Date.parse(raw)
      if (Number.isFinite(at)) {
        const delta = at - Date.now()
        if (delta > 0) return Math.min(delta, RATE_LIMIT_MAX_WAIT_MS)
      }
    }
  }
  return Math.min(Math.max(previousMs * 2, baseMs * 2), RATE_LIMIT_MAX_WAIT_MS)
}

export async function readErrorInfo(response) {
  try {
    const text = await response.text()
    if (!text) return { errorCode: undefined, detail: '' }
    try {
      const body = JSON.parse(text)
      let detail = ''
      for (const field of ['detail', 'message', 'error']) {
        if (typeof body?.[field] === 'string' && body[field].trim()) {
          detail = body[field].trim().slice(0, 200)
          break
        }
      }
      // Coerce a numeric error_code string ("9004") to a number so the strict
      // `=== WORKSPACE_NOT_ELIGIBLE_CODE` check in exchangeSignIn still matches;
      // leave undefined/non-numeric values untouched.
      const rawCode = body?.error_code
      const numeric = typeof rawCode === 'number' || (typeof rawCode === 'string' && rawCode.trim() !== '')
      const errorCode = numeric && Number.isFinite(Number(rawCode)) ? Number(rawCode) : rawCode
      return { errorCode, detail }
    } catch {
      return { errorCode: undefined, detail: text.trim().slice(0, 200) }
    }
  } catch {
    return { errorCode: undefined, detail: '' }
  }
}

export function signInHeaders(ctx, extra = {}) {
  const headers = { accept: 'application/json', ...extra }
  // Only the control plane gets an identity: the CLI's own user agent by
  // default, always overridable through options.signInUserAgent / userAgent.
  // Chat requests stay untouched (no fingerprint is invented for them).
  const agent = ctx.userAgent || DEFAULT_SIGN_IN_UA
  if (agent) headers['user-agent'] = agent
  return headers
}

// A sign-in URL that leaves the console origin can hand the user to an attacker
// (phishing, token theft). Normalise `.`/`..` first so a path cannot climb out
// of the base, then require the same scheme, host and a path under `base`.
function normalizePath(pathname) {
  let decoded = pathname
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    decoded = pathname
  }
  const normalized = posix.normalize(decoded)
  return normalized.startsWith('/') ? normalized : `/${normalized}`
}

export function under(url, base) {
  let target
  let root
  try {
    target = new URL(String(url ?? ''))
    root = new URL(String(base ?? ''))
  } catch {
    return false
  }
  if (target.username || target.password) return false
  if (target.protocol !== root.protocol || target.host !== root.host) return false
  const targetPath = normalizePath(target.pathname)
  const basePath = normalizePath(root.pathname)
  if (basePath === '/') return true
  return targetPath === basePath || targetPath.startsWith(basePath.endsWith('/') ? basePath : `${basePath}/`)
}

// The console origin a sign-in page must live under. `originOf` strips the
// `/api/v1` and `/v1` suffixes; a lone `/api` is the API base, not a console
// path, so drop it too. Any other configured path is kept and narrows the check.
export function signInBaseOf(consoleBase) {
  return originOf(consoleBase).replace(/\/api$/i, '')
}

export async function startSignIn(ctx, signal) {
  const codeVerifier = newVerifier()
  const response = await ctx.fetch(`${ctx.consoleApi}/vibe/sign-in`, {
    method: 'POST',
    headers: signInHeaders(ctx, { 'content-type': 'application/json' }),
    body: JSON.stringify({
      code_challenge: challengeOf(codeVerifier),
      code_challenge_method: 'S256',
    }),
    signal,
  })
  if (!response.ok) {
    const { detail } = await readErrorInfo(response)
    const suffix = response.status === 429 ? ' (rate-limited; switch proxy node or wait before trying again)' : ''
    throw new Error(`Mistral sign-in could not start (${response.status}${detail ? `: ${detail}` : ''})${suffix}`)
  }
  const data = await response.json()
  if (!data?.process_id || !data?.sign_in_url || !data?.poll_url) {
    throw new Error('Mistral sign-in answered an unexpected payload')
  }
  const signInBase = signInBaseOf(ctx.consoleBase ?? ctx.consoleApi ?? '')
  if (!under(data.sign_in_url, signInBase)) {
    let origin = signInBase
    try { origin = new URL(signInBase).origin } catch {}
    throw new Error(`Mistral sign-in pointed outside ${origin}: it wasn't opened`)
  }
  if (!under(data.poll_url, ctx.consoleApi ?? signInBase)) {
    throw new Error(`Mistral sign-in poll pointed outside ${ctx.consoleApi ?? signInBase}: it wasn't opened`)
  }
  return {
    process_id: data.process_id,
    sign_in_url: data.sign_in_url,
    poll_url: data.poll_url,
    expires_at: data.expires_at,
    code_verifier: codeVerifier,
  }
}

export async function pollSignIn(ctx, pollUrl, signal) {
  const response = await ctx.fetch(pollUrl, { headers: signInHeaders(ctx), signal })
  if (response.status === 410) {
    await response.body?.cancel?.().catch(() => {})
    return { status: 'expired' }
  }
  if (response.status === 429) {
    const { detail } = await readErrorInfo(response)
    const cfRay = response.headers?.get?.('cf-ray') || ''
    return { status: 'rate_limited', response, detail, cfRay }
  }
  if (!response.ok) {
    const { detail } = await readErrorInfo(response)
    const error = new Error(`Mistral sign-in poll answered ${response.status}${detail ? `: ${detail}` : ''}`)
    error.status = response.status
    throw error
  }
  return await response.json()
}

export async function exchangeSignIn(ctx, processId, exchangeToken, codeVerifier, signal, deadline, log) {
  const url = `${ctx.consoleApi}/vibe/sign-in/${encodeURIComponent(processId)}/exchange`
  const payload = JSON.stringify({ exchange_token: exchangeToken, code_verifier: codeVerifier })
  let wait = 0
  let lastStatus = 0
  let lastDetail = ''

  for (let attempt = 1; attempt <= EXCHANGE_MAX_ATTEMPTS; attempt += 1) {
    let response
    try {
      response = await ctx.fetch(url, {
        method: 'POST',
        headers: signInHeaders(ctx, { 'content-type': 'application/json' }),
        body: payload,
        signal,
      })
    } catch (error) {
      if (signal?.aborted || attempt >= EXCHANGE_MAX_ATTEMPTS) throw error
      wait = Math.min(Math.max(wait * 2, ctx.pollEveryMs), RATE_LIMIT_MAX_WAIT_MS)
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw error
      const waitMs = Math.min(wait, remaining)
      log?.('warn', `sign-in exchange network error (${attempt}/${EXCHANGE_MAX_ATTEMPTS}) wait=${waitMs}ms: ${error?.message ?? error}`)
      await sleep(waitMs, signal)
      continue
    }

    if (response.ok) {
      const data = await response.json()
      if (!data?.api_key) throw new Error('Mistral sign-in exchange returned no API key')
      return data.api_key
    }

    const { errorCode, detail } = await readErrorInfo(response)
    lastStatus = response.status
    lastDetail = detail
    if (response.status === 403 && errorCode === WORKSPACE_NOT_ELIGIBLE_CODE) {
      throw new Error('Current Mistral workspace is not eligible for Mistral Vibe; sign in again and select another workspace')
    }

    const retryable = response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504
    if (!retryable || attempt >= EXCHANGE_MAX_ATTEMPTS) {
      throw new Error(`Mistral sign-in exchange failed (${response.status}${detail ? `: ${detail}` : ''})`)
    }

    wait = response.status === 429
      ? rateLimitWaitMs(response, wait, ctx.pollEveryMs)
      : Math.min(Math.max(wait * 2, ctx.pollEveryMs), RATE_LIMIT_MAX_WAIT_MS)
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      throw new Error(`Mistral sign-in exchange failed (${lastStatus}${lastDetail ? `: ${lastDetail}` : ''})`)
    }
    const waitMs = Math.min(wait, remaining)
    const cfRay = response.headers?.get?.('cf-ray') || ''
    log?.('warn', `sign-in exchange ${response.status} (${attempt}/${EXCHANGE_MAX_ATTEMPTS}) wait=${waitMs}ms${cfRay ? ` cf-ray=${cfRay}` : ''}${detail ? ` detail=${detail}` : ''}`)
    await sleep(waitMs, signal)
  }

  throw new Error(`Mistral sign-in exchange failed (${lastStatus || 'unknown'}${lastDetail ? `: ${lastDetail}` : ''})`)
}

export async function whoamiOf(ctx, key) {
  const response = await ctx.fetch(`${ctx.consoleApi}/vibe/whoami`, {
    headers: signInHeaders(ctx, { authorization: `Bearer ${key}` }),
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) {
    await response.body?.cancel?.().catch?.(() => {})
    return null
  }
  return await response.json().catch(() => null)
}

/**
 * Drive one browser sign-in to a key: start it, poll until the browser side
 * authorizes it, exchange the token. The signal cancels the whole flow; the
 * returned callback takes its own signal so a host can stop polling without
 * giving up the link it already showed.
 */
export async function authorizeWithOAuth({ ctx = {}, log, signal } = {}) {
  let started
  try {
    started = await startSignIn(ctx, signal)
  } catch (error) {
    log?.('error', error?.message ?? String(error))
    throw error
  }
  log?.('info', `sign-in started process=${started.process_id}`)
  return {
    url: started.sign_in_url,
    instructions: 'Sign in to your Mistral account on the page that opens. The sign-in finishes here by itself.',
    method: 'auto',
    callback: async (_code, { signal: callbackSignal } = {}) => {
      const active = callbackSignal ?? (signal?.aborted ? undefined : signal)
      const deadline = Date.parse(started.expires_at) || Date.now() + SIGN_IN_TTL_MS
      let rateWait = 0
      let rate429 = 0
      let pollFailures = 0
      let loggedPending = false

      for (;;) {
        if (Date.now() > deadline) {
          log?.('warn', `sign-in timed out process=${started.process_id}`)
          return { type: 'failed', error: 'The sign-in timed out; start it again' }
        }

        let result
        try {
          result = await pollSignIn(ctx, started.poll_url, active)
        } catch (error) {
          if (active?.aborted) throw error
          pollFailures += 1
          log?.('warn', `sign-in poll error (${pollFailures}) status=${error?.status ?? 'net'}: ${error?.message ?? error}`)
          if (Date.now() > deadline) return { type: 'failed', error: `Sign-in poll failed: ${error?.message ?? error}` }
          if (error?.status >= 400 && error?.status < 500 && error?.status !== 408 && pollFailures >= 3) {
            return { type: 'failed', error: `Sign-in poll failed: ${error?.message ?? error}` }
          }
          const wait = Math.min(ctx.pollEveryMs * Math.min(pollFailures, 4), RATE_LIMIT_MAX_WAIT_MS)
          const remaining = deadline - Date.now()
          if (remaining <= 0) return { type: 'failed', error: `Sign-in poll failed: ${error?.message ?? error}` }
          await sleep(Math.min(wait, remaining), active)
          continue
        }

        if (result?.status === 'rate_limited') {
          rate429 += 1
          rateWait = rateLimitWaitMs(result.response, rateWait, ctx.pollEveryMs)
          const remaining = deadline - Date.now()
          const waitMs = Math.min(rateWait, Math.max(0, remaining))
          log?.('warn', `sign-in poll 429 (${rate429}/${POLL_429_MAX_ATTEMPTS}) wait=${waitMs}ms${result.cfRay ? ` cf-ray=${result.cfRay}` : ''}${result.detail ? ` detail=${result.detail}` : ''}`)
          if (rate429 >= POLL_429_MAX_ATTEMPTS) {
            return {
              type: 'failed',
              error: `Sign-in poll rate-limited (429${result.detail ? `: ${result.detail}` : ''}): switch proxy node or wait before retrying`,
            }
          }
          if (remaining <= 0) return { type: 'failed', error: 'The sign-in timed out; start it again' }
          await sleep(waitMs, active)
          continue
        }

        rateWait = 0
        rate429 = 0
        pollFailures = 0

        if (result?.status === 'completed') {
          if (!result.exchange_token) {
            return { type: 'failed', error: 'Mistral sign-in completed without exchange token' }
          }
          log?.('info', `sign-in poll completed process=${started.process_id}; exchanging token`)
          try {
            const key = await exchangeSignIn(
              ctx,
              started.process_id,
              result.exchange_token,
              started.code_verifier,
              active,
              deadline,
              log,
            )
            const who = await whoamiOf(ctx, key).catch(() => null)
            log?.('info', `sign-in succeeded process=${started.process_id} plan=${who?.plan_name ?? 'unknown'}`)
            const out = {
              type: 'success',
              key,
              metadata: { plan: who?.plan_name, vibeEntitlement: who?.has_paid_vibe_entitlement },
            }
            if (who?.customer_id != null) out.accountId = String(who.customer_id)
            return out
          } catch (error) {
            if (active?.aborted) throw error
            log?.('error', `sign-in exchange failed process=${started.process_id}: ${error?.message ?? error}`)
            return { type: 'failed', error: `Sign-in exchange failed: ${error?.message ?? error}` }
          }
        }

        if (result?.status === 'expired') {
          log?.('warn', `sign-in expired process=${started.process_id}`)
          return { type: 'failed', error: 'The sign-in expired; start it again' }
        }
        if (result?.status === 'denied') {
          log?.('warn', `sign-in denied process=${started.process_id}`)
          return { type: 'failed', error: result.message || 'The sign-in was denied' }
        }
        if (result?.status === 'error') {
          log?.('warn', `sign-in error process=${started.process_id}: ${result.message ?? 'unknown'}`)
          return { type: 'failed', error: result.message || 'The sign-in failed' }
        }
        if (!loggedPending) {
          loggedPending = true
          log?.('info', `sign-in waiting for browser authorization process=${started.process_id}`)
        }

        const remaining = deadline - Date.now()
        if (remaining <= 0) return { type: 'failed', error: 'The sign-in timed out; start it again' }
        await sleep(Math.min(ctx.pollEveryMs, remaining), active)
      }
    },
  }
}
