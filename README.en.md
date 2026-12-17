# magpie-mistral-pool

[![CI](https://github.com/zhuangzm/magpie-mistral-pool/actions/workflows/ci.yml/badge.svg)](https://github.com/zhuangzm/magpie-mistral-pool/actions/workflows/ci.yml)

**[中文 → README.md](README.md)**

Put a **Mistral account's Vibe allowance** behind [magpie](https://github.com/yetone/magpie). One plugin, three engines, `auto` by default: the official ACP path spends the plan's **$300 Vibe pool** first and falls back to an honest direct connection billed to the **$30 API pool** when that pool is spent or the CLI is missing.

> Unofficial plugin, not affiliated with Mistral AI. No client fingerprint spoofing and no faked official User-Agent — the direct engine is an ordinary OpenAI-compatible provider.

## The three engines

| Engine | Who sends the request | Which pool it bills |
| --- | --- | --- |
| `auto` (default) | tries the official `vibe-acp` child first, then the plugin itself | the **$300 Monthly Vibe** allowance while it lasts, the **$30 Platform API allowance** once it does not |
| `acp` | the official `vibe-acp` child (ACP plus a loopback MCP bridge) | the official product path, counted against the **$300 Monthly Vibe allowance** |
| `direct` | the plugin itself, over OpenAI Chat Completions | from 2026-12-01, calls from non-Mistral products count against the **$30 Platform API allowance** |

All three expose the same Vibe-surface model list and show both pools on the usage card. The plugin stamps its own responses with `x-magpie-engine: acp` or `direct`, but **the Magpie gateway rebuilds responses and drops that header** — clients only ever see `x-magpie-model` and `x-magpie-provider`. To find out which pool paid for a turn, read `app.log` (only for `/chat/completions` chat turns on the `auto` engine; model lists/probes do not count, and an explicit `engine: "direct"`/`"acp"` never logs `engine auto:`). Lines are deduped per API key and only added when the route changes:

- `info: engine auto: serving via acp (Monthly Vibe)`: this turn used the `vibe-acp` **$300 Vibe pool**. With `acp_debug` on, a cleanly finished ACP stream also adds `served by vibe-acp`; a mid-stream failure does not.
- `info: engine auto: serving via direct (Platform API credits; reason=…)` or `warn: engine auto: … using Platform API credits`: this turn used the **$30 Platform API credits**. An `acp-unavailable` route also emits a one-time `warn` pointing at `options.vibeAcpPath`.
- `warn: acp stream failed route=acp phase=… elapsed=… bytes=… chunks=… firstChunkMs=… code=… kind=… fatal=…`: the ACP stream broke mid-reply (HTTP 200 headers already sent). It distinguishes before-first-chunk vs streaming and an `upstream-disconnect`/`timeout`/`context-window` cause. A caller cancel never logs it.

Cross-check the deltas on the two usage-card pools to confirm.

Provider id: `mistral-vibe`, independent of Magpie's built-in `mistral` API-key provider.

The panel names entries by engine: **Mistral Vibe (ACP · $300)** for `acp` and **Mistral Vibe (API)** for `direct`. `options.providerName` overrides either.

## Two entries side by side ($300 main + $30 fallback)

The same plugin can be loaded twice, each entry with its own id:

```jsonc
[
  { "spec": "github:zhuangzm/magpie-mistral-pool",
    "options": { "engine": "acp" } },
  { "spec": "github:zhuangzm/magpie-mistral-pool",
    "options": { "engine": "direct", "providerId": "mistral-vibe-api" } }
]
```

A blank `providerId` falls back to `mistral-vibe`. The host keys credentials, config and usage by providerId, so the two entries never share a key slot.

In the plugin list both entries render the package name from `package.json`, **Mistral Vibe (honest)** — that card reads the plugin package, so seeing two identical cards is expected. Tell the entries apart in the Provider view or on the usage card, where `config()` names them `Mistral Vibe (ACP · $300)` and `Mistral Vibe (API)`; set `providerName` to rename either.

Reload the plugin host (or restart Magpie) after changing `engine` / `providerId`; a running UI can keep the old provider object cached.

## Install

Pick one:

```sh
# 1) GitHub
magpie plugin add github:zhuangzm/magpie-mistral-pool

# 2) local folder (when editing the code)
magpie plugin add <path-to-this-repo>

# 3) npm package (optional, not published yet; see docs/publish.md)
# magpie plugin add @solary/magpie-mistral-pool
```

Then sign in:

```sh
magpie plugin login mistral-vibe
```

## Engine: acp (official CLI, $300 Vibe pool)

Needs the official CLI on the machine that runs the Magpie plugin host:

```sh
uv tool install --python 3.14 mistral-vibe
vibe-acp --version
```

`vibe-acp` **3.2.0 or newer** is required. An implicit copy below that floor (on `PATH` or in the `uv tool` default location) is skipped with one `warn` and the plugin moves on to the next candidate; a copy set via `options.vibeAcpPath` / `VIBE_ACP_CMD` is never swapped out — it only warns once, and its older catalog may make models answer `Unknown model`. 3.2.0 turns `PromptResponse.usage` into a per-turn delta; the bridge keeps its books on the cumulative streamed `_meta` and accepts either shape, so upgrading the CLI needs no config change.

You do not have to install it by hand: when you click "Install" for this provider in Magpie, the plugin first downloads the **pinned (v3.2.0) official `vibe-acp` build, verifying its SHA-256 per platform**, and unpacks it into the plugin's own data dir (`~/.magpie-mistral-pool/vibe-acp/...`, never on your PATH). A checksum failure never unpacks or runs anything; only if the download fails does it fall back to `uv tool install`. A copy you installed yourself with `uv tool install`, or one set via `options.vibeAcpPath`, **always wins** — the self-installed copy is only the last resort.

Select it in `plugins.json`:

```jsonc
{
  "spec": "github:zhuangzm/magpie-mistral-pool",
  "options": { "engine": "acp" }
}
```

The provider is then named **Mistral Vibe (ACP · $300)**. The proxy follows the system by default; write `proxyUrl` only to pin a port (see *Proxy*).

How the bridge works:

- One `vibe-acp` child per conversation, each with an isolated temporary `VIBE_HOME` and its own `config.toml`. The session storage root is pinned per API key (default `~/.magpie-mistral-pool/<keyId>/sessions`, see the next bullet).
- Prefix cache ([#1](https://github.com/zhuangzm/magpie-mistral-pool/issues/1)): `vibe-acp` embeds the plugin paths derived from the session storage root in the system prompt, so a random root rotates the prefix hash and misses Mistral's prompt cache on every new child. The plugin pins `save_dir` by key hash and derives the bridge's MCP server name the same way, keeping both identical across children; set `options.sessionsDir` to use your own location — it acts as a base directory and the actual root is derived per key as `<base>/<keyId>/sessions`, so multiple accounts never share it (changing it rotates the prefix once, as expected).
- Magpie's tools are exposed through a loopback Streamable-HTTP MCP server. Tool calls return to Magpie as normal OpenAI `tool_calls`; the next `role: tool` message is fed back into the same ACP session.
- Built-in Vibe tools (for example `bash`) are rejected. Only `run_typescript`, `search_tool_functions` and the session's own MCP tools are allowed.
- If a tool takes longer than `relayAfterMs`, the bridge answers with a `[MAGPIE_RELAY]` notice and exposes `magpie_await_result`, so the model waits instead of re-running the tool.
- A `tool_choice` in the request (`none` / `required` / a named tool) is forwarded as a `<magpie_tool_choice>` instruction block appended to the end of the prompt. That is prompt-level guidance, not a protocol guarantee — the model may ignore it, and the plugin changes no error semantics and adds no retries because of it.
- vibe 3.2.x reports a spent plan allowance under `-31001` too; when the error carries `data.reason: usage_limit` the bridge maps it to 402 (with the `resetAt` detail). That mapping has no capability or engine gate — a plain `engine: "acp"` client sees 402 instead of 429 as well, so callers can treat it as a quota condition.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `engine` | `auto` | `auto` / `acp` / `direct`; `auto` prefers official ACP and falls back to direct on 402, a missing CLI or an API key |
| `providerId` | `mistral-vibe` | provider id; use it to tell two entries apart |
| `providerName` | derived from engine | name shown in the panel |
| `proxyUrl` | empty (auto-detect) | outbound proxy: URL / `system` / `none`; also handed to the ACP child |
| `noProxy` | empty (reads `NO_PROXY`) | direct-connect exceptions, comma separated, `*` / `.domain` / CIDR supported; an explicit list overrides the host `NO_PROXY`/`no_proxy` and is mirrored into the ACP child |
| `vibeAcpPath` | `PATH` (`PATHEXT` first, `where.exe` as the Windows fallback) | pin `vibe-acp` explicitly |
| `vibeAcpArgs` | `[]` | test-only wrapper args, used with `vibeAcpPath`; under a `.cmd`/`.bat` wrapper, args with spaces or `; , =` metacharacters (and empty args) are quoted whole |
| `maxSessions` | 8 | concurrent ACP sessions per bridge (four windows plus a compaction slot already need five) |
| `maxBridges` | 4 | per-key bridge instances; idle ones are reclaimed LRU |
| `bridgeTtlMs` | 1800000 | recycle a fully idle bridge (no active request/session) after this long; `0` or `false` disables |
| `relayAfterMs` | 45000 | when a tool call turns into a relay notice |
| `sessionTtlMs` | 600000 | idle session expiry |
| `parkedTtlMs` | 1800000 | maximum wait for client tool results before recycling the child |
| `parkedEvictAfterMs` | 300000 | when full with no idle session, evict the longest-parked tool session past this grace period |
| `orphanTurnMs` | 600000 | when a client disconnects without the abort reaching the bridge, reclaim an unsettled turn once it has made no stream progress (chunks, usage, tool events) for this long; a turn still waiting for its first token waits until `firstOutputMs + 60s`, so the sweeper cannot fire just before the first-output watchdog |
| `sweepIntervalMs` | 60000 | session-reclamation sweep interval |
| `sessionsDir` | derived from the key hash | ACP session storage base directory; the actual root is derived per key as `<base>/<keyId>/sessions` (default `~/.magpie-mistral-pool/<keyId>/sessions`); it determines the plugin paths inside the system prompt, so keep it stable |
| `sessionRetentionDays` | 30 | prune stored sessions whose mtime is older than N days (`0` disables) |
| `maxSavedSessions` | 200 | keep only the newest N stored session entries (`0` disables) |
| `maxReplayBytes` | by model window (4194304 for both 262K and 1M) | transcript budget for a cold replay, defaulting to `min(8 MiB, max(4 MiB, window context × 4))`: both known models stay at 4 MiB and only wider windows scale up linearly, capped at 8 MiB; an explicit value wins but is capped at 12 MiB; exceeding it returns 413 so the client can compact instead of a silent truncation |
| `maxImages` | 20 | inline images allowed in one request; beyond it the request fails with 413 so the Magpie gateway strips images and retries |
| `maxImageBytes` | 8388608 | total base64 byte cap across all inline images in one request (8 MiB); over it the request fails with 413 instead of dropping images silently |
| `maxTotalBytes` | derived from the replay budget (12582912 + 65536 at 4 MiB) | hard cap on replay text plus images combined, defaulting to `maxReplayBytes + maxImageBytes + 64 KiB`, so it grows with the text budget as the window widens; an explicit value wins and does not scale with the window; skipped when a request carries no images so plain text never trips the boundary |
| `firstOutputMs` | 720000 | first-byte budget |
| `catalogWaitMs` | 15000 | window to wait for vibe-acp's account catalog download when `session/new` offers no thinking levels; a `session/update` push or the catalog cache landing ends it early, and a timeout silently keeps the static level table (no error, no retry); `0` disables the wait, and negative or invalid values fall back to the default |
| `idleMs` | 300000 | idle budget between stream chunks |
| `includeApiSurface` | `false` | also expose `codestral` / `ministral` / `pixtral`; also togglable live via the Magpie panel's `Show API-surface models` option |
| `contextShaping` | `true` | advertise the window Vibe actually compacts at (threshold minus 16K, capped at 10% for small windows) for `auto`/`acp`; `direct` always keeps the raw window, and `false` reverts every engine |

The parked timer starts when tool calls are handed to the client, independently of `sessionTtlMs`.
Idle sessions are evicted first; only when none is available can a parked session past its grace period be recycled.
Raise `parkedEvictAfterMs` for tools that may run longer than five minutes, and `parkedTtlMs` for tools exceeding thirty minutes.
Late tool results are replayed with the conversation history into a new child, losing the original child's warm state.

For `auto` / `acp`, the context advertised to the host is `min(max_context_length, round(0.9 × max)) - min(16384, round(0.1 × max))`: a 1M model shows about 927K, a 262K model about 220K, and a 16K model about 13K (a fixed 16K headroom would leave it at 1 token). `/v1/models` aliases such as `mistral-large-4` use the canonical model's window. That makes the host compact before Vibe itself does, instead of letting history silently disappear inside the child. `engine: "direct"` still reports the raw window. A smaller displayed window is expected, not a bug; set `contextShaping: false` to revert.

Environment: `VIBE_ACP_CMD` overrides the `vibe-acp` command; `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY` take part in the proxy lookup described under *Proxy*.

### Advanced options

The options below only matter in specific situations; put them in the same entry's `options`:

| Option | Default | Meaning |
| --- | --- | --- |
| `debug` | `false` | log `vibe-acp` stderr, replay/cancel reasons and each `auto` routing decision (same as the panel's `acp_debug` toggle) |
| `disableAcpFallback` | `false` | `auto` only: never fall back to direct. When ACP cannot run (missing CLI, 402, quota cooldown) or a request body above 32 MiB cannot be replayed, the request fails instead of spending the `$30` API pool (the panel toggle of the same name applies live) |
| `acpFallbackCooldownMs` | 300000 | `auto` only: base cooldown after ACP answers 402; the background billing check may extend it to `min(reset_at, 6 h)` |
| `defaultModel` | `mistral-medium-latest` | fallback model when the request carries none (`acp` engine) |
| `cancelSettleMs` | 5000 | how long a cancelled turn may take to unwind before the child is recycled |
| `sourceVibeHome` | user home | source `VIBE_HOME` to copy config from; mainly for fixtures |
| `baseUrl` | `https://api.mistral.ai/v1` | upstream API base |
| `consoleBase` | `https://console.mistral.ai` | control-plane base (`whoami` / sign-in / billing) |
| `whoamiTimeoutMs` | 5000 | `whoami` timeout |
| `billingTimeoutMs` | 8000 | billing lookup timeout |
| `modelsTimeoutMs` | 15000 | model catalog timeout |
| `whoamiRetryMs` | 15000 | short cache TTL after a non-2xx `whoami` |
| `userAgent` | the official CLI identity | `User-Agent` for the control plane (sign-in / `whoami` / billing); chat requests never carry one |
| `keepAliveInitialDelayMs` | 30000 | TCP keepalive initial delay |
| `maxRetriesBeforeFirstByte` | 0 | retries on a reset before the first byte; off by default so a request is never billed twice |
| `pollEveryMs` | 3000 | browser sign-in poll interval |

`fetch` / `proxyProbe` / `undiciLoader` / `log` are test injection points; leave them alone.

## Sign in

- **Browser (PKCE)** — same flow as the official CLI: `POST console.mistral.ai/api/vibe/sign-in`, open the returned page, poll, then exchange the token for an API key. The key is stored by Magpie's auth store.
- **Vibe API key** — paste a key created in the console under *Code > Vibe Code CLI*.

The whoami read is rooted at the console origin: a trailing `/v1` (or `/api/v1`) is stripped before `/api/vibe/whoami` is appended, so the plugin never requests `/v1/api/vibe/whoami`.

Sign-in URLs are validated before use: the browser's `sign_in_url` must be the **same origin** as the console, and the poll URL must live under the console's `/api` path — otherwise the login is refused, so a token is never sent to a third-party domain. The same rule applies when you override `options.consoleBase`.

## Billing, and the two pools

`GET /billing/subscription` and `GET /billing/budget` are read with the account's bearer key. `vibe_budget` is shown as **Monthly Vibe**, `api_budget` as **Platform API credits**; the pool the key actually bills to counts, the other is marked `aside`.

- From **2026-12-01**, direct API calls made by non-Mistral products count against the **$30 API allowance**, not the **$300 Vibe allowance**.
- The `acp` engine runs the official CLI, so it counts against the **$300 Monthly Vibe** allowance and keeps working when the `$30` pool is exhausted.
- The `direct` engine never pretends to be a Vibe client to reach the `$300` pool.
- The `auto` engine spends the **$300 Monthly Vibe** allowance first and only falls back to the **$30 API allowance** when ACP cannot take the request (402, no CLI, a plain API key, or an API-surface model). A 402 parks ACP for 5 min, then a background billing read extends that to `min(reset_at, 6 h)`; a reset or PAYG enabled lifts it automatically. An error that already carries its own status (413 `REPLAY_OVERFLOW`, 429, 400) is returned as-is: it is neither a quota problem nor a fallback trigger.
- Under `auto` the usage card leads with the pool the next request would actually bill: Vibe while ACP is usable, the API pool once it is not. With `disable_acp_fallback` on, it always counts Vibe.
- Outside `auto` the usage card bills by what the entry actually spends: a `direct` entry counts **Platform API credits**, an `acp` entry counts **Monthly Vibe**.
- `/billing/budget` can answer 403 for members without `see_org_inference_usage`. That degrades to showing the plan only; the usage card never breaks.

## Models

The account's live `GET /model-catalog?surface=vibe-code` wins; `GET /models` is the fallback, then the built-in Vibe-surface list. A Vibe (or unknown) key never sees `codestral`, `ministral` or `pixtral` (they route on the API surface); an API key sees them only with `options.includeApiSurface: true`.

Since v0.2.6, when both live endpoints fail the plugin also reads the **Vibe CLI's own cached model catalog** (`<VIBE_HOME>/model_catalog_cache.json`: a per-account map, 30-day TTL, de-duplicated by id) as a **last resort**. It only replaces the static list, never overrides a live result, and is marked `fellBack` when used; a missing, half-written or corrupt cache silently falls back to the static list without breaking startup.

Since v0.2.10 the `auto` / `acp` list is also narrowed to **the models the running CLI actually offers**: the plugin hands the child a signature of exactly this list, the child freezes that value when it reports its own catalog, and the snapshot lands per key at `<sessionsDir>/<keyId16>/offered-models.json`. Narrowing needs all three at once — the engine conditions picked this list, the stored signature equals the one just computed, and the list is not itself a fallback list — otherwise the list is returned untouched. A narrowed list never offers a model the account cannot run (`mistral-vibe-cli-fast` is always kept; `mistral-vibe-cli-latest` / `-with-tools` follow Medium); a persisted snapshot never affects the direct engine. A request without `model` prefers the offered current model, then the first offered one, and only then the built-in default.

## Transport

- First response byte: **720 s** (`options.firstOutputMs`), same for direct and ACP.
- Stream idle between chunks: **300 s** (`options.idleMs`), same for both engines.
- TCP keepalive when `undici` is installed; in Magpie's Bun host the plugin uses the host `fetch` instead, which applies the resolved proxy per request and owns the connection settings.
- No 60 s header timeout: it would cut a deep-thinking request off before its first byte.
- SSE is passed through chunk by chunk with backpressure; nothing buffers a whole completion.

## Proxy

Follows the system proxy by default — no port to type. Lookup order:

1. a URL in `options.proxyUrl` — an explicit setting always wins;
2. `"none"` (also `off` / `direct` / `disabled`) forces a direct connection;
3. `"system"` (also `auto` / `windows` / `default`) forces one system probe;
4. the environment: `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (either case);
5. the Windows WinINET proxy: `ProxyEnable` / `ProxyServer` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`, including `http=…;https=…` and the `ProxyOverride` exception list;
6. otherwise direct.

So a blank `proxyUrl` means "auto": change the Clash port, switch clients or enable TUN, and the plugin needs no edit.

```jsonc
{ "proxyUrl": "system" }                 // same as leaving it blank: env → system proxy → direct
{ "proxyUrl": "http://127.0.0.1:1080" }  // pin a port
{ "proxyUrl": "none" }                   // force direct
```

- Loopback (`127.*`, `::1`, `localhost`) is always direct, so the plugin's own smoke tests and local endpoints are unaffected.
- Only the static system setting is read; PAC scripts are never evaluated, and a system with only a PAC URL falls back to direct — which is what TUN mode wants anyway.
- All three exits share one result: the control plane (`whoami` / `billing`), the API sockets and the `vibe-acp` child. The child gets `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` from the plugin; its `NO_PROXY` matches the plugin's own bypass rules — an explicit `noProxy` overrides the host `NO_PROXY` / `no_proxy`, otherwise the environment list and system exceptions apply, with loopback always appended.
- On Node, proxying needs `undici` (an optional dependency) because the plugin builds a `ProxyAgent`. Under Magpie's Bun host the plugin never loads `undici` (that would bypass the host fetch); it passes the resolved proxy as Bun's per-request `proxy` option, so the host's proxy and CA settings still apply.
- The undici agent's `headersTimeout` / `bodyTimeout` are disabled on purpose: the 300 s defaults would fire before a late first byte and waste the 720 s budget. The plugin's own 720 s / 300 s watchdogs own both deadlines.

## Sticky sessions

`chat.headers` writes `x-affinity` and `x-session-id` from Magpie's session id, only for this provider. To keep one account for a whole session:

```sh
magpie group set <group> stays=session
```

Since v0.1.3, client cancels (499) and transient upstream errors (429, timeouts,
rate limits) no longer kill the ACP child: an abandoned turn only rolls back the
local cursor, and a retry resumes on the same warm session instead of
cold-starting and replaying the whole context.

Since v0.1.4, a context compaction rewrite at high context (90%+) no longer
cold-starts either: the bridge detects a rewrite whose fingerprint is unchanged
and only the history digests differ, then replays the rewritten full history
with an explanatory note into the same warm child — the process and the prefix
cache both stay hot. Replays above the replay budget (scaled with the model
window since v0.2.10 — still 4 MiB for both known models) fail loudly with 413 REPLAY_OVERFLOW instead of silently truncating
the transcript.

Since v0.1.5, two remaining edges are closed: when the warm child itself runs
out of context (upstream CONTEXT_WINDOW / -31004), the bridge rebuilds a clean
child instead of retrying on a full session; and a single message that does not
fit the same replay budget on the incremental path is refused with 413
REPLAY_OVERFLOW too — the same policy as the replay path, no more silent
truncation.

Since v0.1.6, a 60 s compaction loop that could pin a client at ~90% context is
fixed. `prompt_tokens` is now reported as a **per-turn delta** (subtracting the
conversation baseline, with a compatibility path for non-cumulative mocks), so
`vibe-acp`'s session-lifetime totals are no longer reported as one request and
can no longer inflate past the client's `auto_compact_token_limit`. At the same
time, `tools: []` requests (e.g. Codex's `kind=compact`) run on a separate
`plain` conversation lane, so compaction no longer tears down the warm main
`vibe-acp` child — returning to the main lane then hits v0.1.4's warm replay as
intended. This release also completes lifecycle management (runner temp dirs
cleaned on exit/error/next start, session storage auto-rotation, idle-bridge TTL
recycling), host `AbortSignal` propagation, and Magpie-native `auth.options`,
`auth.cli` detection/install guidance and a static-model fallback marker.

Since v0.1.7, a new bridge runs its first session-storage sweep immediately
instead of waiting an hour, and a billing 401 clears the cached `whoami` result
and disposes the matching ACP bridge, so a dead key cannot keep hitting stale
state. A flat cumulative usage snapshot now reports a true zero delta instead
of echoing the previous turn; idle-bridge LRU eviction shares the same cleanup
path, and a failed CLI install no longer leaves an abort listener behind.

Since v0.1.8, a cached ACP loader no longer holds a static reference to an
evicted bridge: every chat request resolves the current bridge and recreates it
after an idle TTL, LRU eviction or 401, so the loader cannot get stuck on 500.
`maxSessions` now reserves a slot with `opening` while a child is still in
`initialize`, so concurrent first opens cannot exceed the limit; the spawn path
also checks the abort signal first instead of starting a child just to kill it.

Since v0.1.10, the default engine is `auto`: the official ACP path ($300 Vibe)
takes each request first, and only a 402, a missing CLI, a plain API key or an
API-surface model falls back to direct ($30 credits). A fallback reuses the body
that was already buffered, so a stream is never consumed twice; a body above
32 MiB is not buffered and only the direct engine streams it, never replayed.
An ACP 401 is not cooled down: it clears the `whoami` cache and disposes the
stale bridge instead, while a completed `auth.cli` install drops the
"unavailable" cooldown and the PATH probe cache immediately. The control plane
(sign-in / `whoami` / billing) now identifies as the official CLI, while chat
requests still carry no User-Agent at all. Two hygiene fixes ride along: ACP
bridges are disposed by the plugin's `close()`, and a bridge that cannot reach
its CLI is evicted on the spot, so the test suite no longer leaks child
processes or loopback ports.

Since v0.1.11 / v0.1.12, `auto` no longer lets error wording decide a fallback:
`REPLAY_OVERFLOW`, `CONTEXT_WINDOW`, `REFUSAL`, `RATE_LIMIT`, `TIMEOUT` and the
like already carry their own status, so they reach the client as-is (no cooldown,
no fallback) — an exhausted *replay budget* can no longer read as an exhausted
*pool* and bill the `$30` credits. The cold-replay budget went from 1 MiB to
4 MiB (`maxReplayBytes` overrides it), `disable_acp_fallback` now also covers a
402, a missing CLI and a body above 32 MiB, and `maxSessions` defaults to 8 so
four windows plus a compaction no longer hit `503 MAX_SESSIONS`.

Since v0.2.0, inline images carry an explicit budget: `maxImages` (20 by default)
and `maxImageBytes` (8 MiB total base64 across the request) fail the request with **413
`IMAGE_BUDGET_EXCEEDED`** rather than dropping an image silently, and without
restarting the child. `auto` passes it through (no cooldown, no fallback), so the
Magpie gateway can strip images and retry on the same warm session. The same
release splits the entry point and runtime into `src/signin.mjs` / `src/auto.mjs`
/ `src/acp/pool.mjs` and `src/acp/turn.mjs` / `src/acp/cleanup.mjs` (a pure move:
`export default` and the `_internal` contract are unchanged), resolves the proxy
once (plugin and child share the same decision), launches Windows `.cmd`/`.bat`
through `ComSpec` (arguments with spaces or `; , =` metacharacters, and empty
arguments, are quoted whole), and stops marking `signIn: "expired"` when only one
billing endpoint fails.

Since v0.2.6: the loopback MCP listener no longer crashes the host on a malformed request target (`//[`, `//%5B` and similar, which make `new URL` throw) — it answers `400` and stays up; a missing `vibe-acp` can be installed automatically from the pinned official build (see "Engine: acp"; a checksum failure never unpacks or runs, and an existing copy wins); sign-in URLs gain same-origin/path validation (see "Sign in"); and the model list gets one more Vibe-catalog-cache fallback when both live endpoints fail (see "Models"). `magpie.maxConcurrency` stays at 4 (the bridge's `maxSessions` is already 8) until real multi-window host data justifies aligning them.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| 402 in `direct` | the `$30` API pool is exhausted; switch to `engine: "acp"` (with `vibe-acp` installed) to bill the `$300` Vibe pool |
| 402 in `acp` | the `$300` Vibe pool is exhausted, or the child's account has no Vibe entitlement; the plugin returns the upstream error and does not retry or cool down on its own |
| `MAX_SESSIONS` | 8 concurrent ACP children is the default; raise `maxSessions` for more client windows, or tune `parkedTtlMs` / `parkedEvictAfterMs` to reclaim abandoned tool sessions; idle sessions still use `sessionTtlMs` |
| 403 on `/billing/budget` | expected without the org-usage permission; the card shows the plan only |
| 429 | Magpie's own retry semantics apply; the plugin invents no cooldown |
| 499 / session interruptions | the client canceled the call or hit its own timeout (most cancels arrive in <200ms per the gateway log; the upstream never sees a reason); since v0.1.3 the ACP child stays warm and retries resume on the same session |
| 413 REPLAY_OVERFLOW | the compacted history exceeds `maxReplayBytes` (4 MiB by default, scaling up to at most 8 MiB since v0.2.10), or a single message on the incremental path does not fit the same budget; compact/trim further on the client side and retry — the child and cache stay warm, and `auto` never bills the `$30` pool for it |
| 413 IMAGE_BUDGET_EXCEEDED | one turn carries more than `maxImages` (20 by default) or total inline image base64 bytes above `maxImageBytes` (8 MiB by default); let the gateway strip history images or send smaller ones and retry — it never touches the `$30` pool |
| Timeouts | raise `firstOutputMs` / `idleMs` and check the proxy is reachable; a timeout before any byte is `TRANSPORT_TIMEOUT_FIRST_OUTPUT`, a stalled stream `TRANSPORT_TIMEOUT_IDLE` |
| Proxy ignored | check the `proxy: <source> <url>` log line — only `option` / `environment` / `windows` (plus `system` for a forced probe) count as a hit; a PAC-only system proxy is not parsed and goes direct, so set `proxyUrl` when unsure. On Node, `undici` is still required |
| Stale quota card | GUI cache; reopen the settings page or restart the Magpie plugin host |

## Security and scope

- No User-Agent spoofing, no client fingerprint emulation, no multi-key rotation; accounts and rotation stay in Magpie's own features.
- Outbound headers go through a whitelist, so unrelated host headers never leak upstream.
- Only `billing` and `whoami` are read; no quota is cached locally.
- The loopback MCP listener parses the URL before auth, so a malformed request target makes `new URL` throw; since v0.2.6 that is caught and answered with `400`, so any local process can no longer crash the host without a Bearer secret.
- Each ACP child's runtime temp dir (`VIBE_HOME` / runner) is removed on exit, on error reset and on the next start (with `taskkill /T` as the Windows fallback and a sweep of orphaned dirs older than 24 h); the session storage root is keyed under `~/.magpie-mistral-pool/<keyId>/sessions` — it holds the CLI's own session records only, never credentials, and auto-rotates per `sessionRetentionDays` / `maxSavedSessions`.

## Tests

```sh
npm test                                   # unit + contract tests, all against local mocks
node scripts/acp-smoke.mjs                 # real ACP text stream (needs a key)
node scripts/acp-tool-smoke.mjs            # real MCP tool round-trip (needs a key)
node scripts/billing-probe.mjs snapshot    # dual-pool balance snapshot
```

CI (`.github/workflows/ci.yml`) runs `node --test` and `npm pack --dry-run` on ubuntu / windows / macos × node 20/22/24. The `scripts/*.mjs` files hit the network and stay local, outside CI.

## Layout

| Path | Contents |
| --- | --- |
| `index.mjs` | plugin entry: provider, auth, billing, chat, and the three engines |
| `src/auto.mjs` | `auto` engine: ACP first, 402 / missing-CLI fallback, cooldowns and the passthrough table |
| `src/signin.mjs` | sign-in: browser flow, poll, exchange and the control-plane UA |
| `src/core.mjs` | constants, Vibe-surface model list, key-type detection, header cleanup |
| `src/billing.mjs` | subscription / budget reads mapped into Magpie usage windows |
| `src/thinking.mjs` | rewrites stored reasoning into Mistral's typed content parts |
| `src/proxy.mjs` | proxy lookup: option / environment / Windows system proxy, NO_PROXY rule matching |
| `src/transport.mjs` | 720 s / 300 s watchdogs, proxy, retry boundaries |
| `src/acp/` | ACP runtime (`runtime` / `turn` / `cleanup` / `pool`), JSON-RPC, MCP server, OpenAI mapping, child config |
| `test/` | `node --test` unit and contract tests |
| `scripts/` | live smoke tests and the dual-pool billing probe |

## License

MIT, see [LICENSE](LICENSE). Mistral and Vibe are trademarks of Mistral AI.
