// Isolated VIBE_HOME, model table and child environment for `vibe-acp`.
// The child is the official CLI, so its own billing path (the $300 Vibe
// allowance) applies; nothing here imitates a client fingerprint.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { resolveStaticModel, vibeWindowOf } from '../core.mjs'
import { LOOPBACK_NO_PROXY, PROXY_VARS, parseNoProxy, resolveProxy } from '../proxy.mjs'
import { ownVibeAcpPath } from './install.mjs'

const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const THINKING = {
  'zai-glm-5-3': ['low', 'high', 'max'],
  'zai-glm-5-3-flash': ['low', 'high', 'max'],
  'zai-glm-5-3-flash-vibe-free': ['low', 'high', 'max'],
  'deepseek-v4-1-flash-1017': ['off', 'low', 'high', 'max'],
  'mistral-large-4-0': ['low', 'medium', 'high'],
  'mistral-medium-latest': ['off', 'high'],
  'mistral-vibe-cli-latest': ['off', 'high'],
  'mistral-vibe-cli-with-tools': ['off', 'high'],
  'mistral-vibe-cli-fast': ['off'],
}

const DEFAULT_THINKING = ['low', 'medium', 'high']

export function resolveModelSpec(id) {
  const raw = String(id || 'mistral-medium-latest').trim()
  // An alias id from /v1/models still gets the canonical window, so the child
  // compacts where the host was told it would.
  const known = resolveStaticModel(raw)
  const context = Number(known?.limit?.context) > 0 ? Number(known.limit.context) : 262_144
  const window = vibeWindowOf(context)
  return {
    id: raw,
    name: known?.name || raw,
    thinkingLevels: THINKING[raw] ? [...THINKING[raw]] : [...DEFAULT_THINKING],
    supportsImages: known?.attachment !== false,
    maxContextLength: window.maxContextLength,
    autoCompactThreshold: window.autoCompactThreshold,
  }
}

export function resolveEffort(requested, levels) {
  const list = Array.isArray(levels) && levels.length > 0 ? levels : ['high']
  let wanted = typeof requested === 'string' ? requested.trim().toLowerCase() : ''
  if (wanted === 'xhigh' || wanted === 'ultra') wanted = 'max'
  if (wanted === 'minimal') wanted = 'low'
  if (!wanted) return list.includes('high') ? 'high' : list[list.length - 1]
  if (list.includes(wanted)) return wanted
  const target = EFFORT_ORDER.indexOf(wanted)
  if (target < 0) return list[list.length - 1]
  let best = list[0]
  let distance = Infinity
  for (const candidate of list) {
    const next = Math.abs(EFFORT_ORDER.indexOf(candidate) - target)
    if (next < distance) {
      best = candidate
      distance = next
    }
  }
  return best
}

/**
 * The curated thinking levels for a model id or one of its upstream aliases,
 * or undefined when the table has no entry. The honest fallback for
 * `variants` until a live session reports what it actually offers.
 */
export function staticThinkingLevels(id) {
  const raw = typeof id === 'string' ? id.trim() : ''
  if (!raw) return undefined
  if (THINKING[raw]) return [...THINKING[raw]]
  const known = resolveStaticModel(raw)
  if (!known) return undefined
  for (const key of Object.keys(THINKING)) {
    if (resolveStaticModel(key) === known) return [...THINKING[key]]
  }
  return undefined
}

export function apiBaseOf(value) {
  const clean = String(value || 'https://api.mistral.ai/v1').trim().replace(/\/+$/, '')
  return /\/v1$/i.test(clean) ? clean : `${clean}/v1`
}

export function sourceVibeHome() {
  const configured = String(process.env.VIBE_HOME || '').trim()
  return configured || join(homedir(), '.vibe')
}

/**
 * A stable per-key session storage root. `vibe-acp` embeds the storage root
 * and the plugin paths derived from it in the child's system prompt, so a
 * fresh random temp dir per child rotates the prompt prefix and misses
 * Mistral's prefix cache on every session. Keep it outside the runner temp
 * dir (which the runtime deletes on reset) and key it by the API key so
 * accounts stay isolated.
 */
export function stableSessionsDir(apiKey, baseDir) {
  const keyId = createHash('sha256').update(String(apiKey ?? '')).digest('hex').slice(0, 16)
  return join(baseDir || join(homedir(), '.magpie-mistral-pool'), keyId, 'sessions')
}

/**
 * Where a key's last harvested model list lives: beside session-map.json, so
 * one account never overwrites another's list. Kept out of the runner temp dir
 * on purpose — that one is deleted on every reset.
 */
export function offeredModelsPath(apiKey, baseDir) {
  return join(dirname(stableSessionsDir(apiKey, baseDir)), 'offered-models.json')
}

const tomlString = (value) => JSON.stringify(String(value ?? ''))
const tomlArray = (items) => `[${items.map(tomlString).join(', ')}]`

/**
 * Write a runner-local VIBE_HOME. The provider block points at api.mistral.ai
 * with the account key from the environment; the agent profile keeps only the
 * MCP bridge tools enabled. `sessionsDir` pins the CLI's session storage
 * root: it lands in the system prompt, so it must be stable across children
 * for Mistral's prefix cache to hit; title generation stays off.
 */
export function prepareVibeHome({
  vibeHome,
  model,
  effort,
  thinkingLevels,
  serverName,
  sessionsDir = join(vibeHome, 'session-logs'),
  baseUrl = 'https://api.mistral.ai/v1',
  sourceHome = sourceVibeHome(),
}) {
  mkdirSync(vibeHome, { recursive: true, mode: 0o700 })
  mkdirSync(join(vibeHome, 'prompts'), { recursive: true })
  mkdirSync(join(vibeHome, 'agents'), { recursive: true })
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })

  for (const name of ['model_catalog_cache.json', 'whoami_cache.json', 'managed_config_cache.json']) {
    const from = join(sourceHome, name)
    const to = join(vibeHome, name)
    if (existsSync(from) && !existsSync(to)) {
      try {
        copyFileSync(from, to)
      } catch {
        // cache copy is optional
      }
    }
  }

  const bridgePrompt = [
    'You are the model backend of a Magpie session. Magpie owns the conversation, tools, and permissions.',
    `Client tools are exposed through \`run_typescript\` as \`tools.${vibeGroupName(serverName)}.<name>(args)\`.`,
    'Built-in local Vibe tools are disabled and must not be called.',
    `If a tool returns a [MAGPIE_RELAY] notice, do not call the original tool again; call \`await tools.${vibeGroupName(serverName)}.magpie_await_result({ call_id })\` to wait for it.`,
    'The first prompt may contain <magpie_context>, <magpie_tools> and <magpie_history>. Continue from the latest user or tool input.',
  ].join('\n')
  writeFileSync(join(vibeHome, 'prompts', 'magpie_bridge.md'), `${bridgePrompt}\n`, 'utf8')

  writeFileSync(
    join(vibeHome, 'agents', 'magpie-bridge.toml'),
    [
      'display_name = "Magpie Bridge"',
      'description = "Magpie provider ACP bridge"',
      'safety = "yolo"',
      'system_prompt_id = "magpie_bridge"',
    ].join('\n') + '\n',
    'utf8',
  )

  const spec = resolveModelSpec(model)
  // A live session may offer levels the curated table does not know; when the
  // caller harvested them, they are the truth to resolve against and declare.
  const levels = Array.isArray(thinkingLevels) && thinkingLevels.length > 0
    ? thinkingLevels.map((level) => String(level))
    : spec.thinkingLevels
  const thinking = resolveEffort(effort, levels)
  const enabledTools = serverName ? [`${serverName}_*`] : ['__magpie_no_tools__']

  const config = [
    `active_model = ${tomlString(spec.id)}`,
    'default_agent = "magpie-bridge"',
    'bypass_tool_permissions = true',
    'enable_auto_approve = true',
    `enabled_tools = ${tomlArray(enabledTools)}`,
    'enable_subagents = false',
    'enable_background_processes = false',
    'include_project_context = false',
    'include_prompt_detail = false',
    'include_commit_signature = false',
    'enable_telemetry = false',
    'enable_update_checks = false',
    '',
    '[experiments]',
    'enable = false',
    '',
    '[session_logging]',
    'enabled = true',
    `save_dir = ${tomlString(sessionsDir)}`,
    'generate_titles = false',
    '',
    '[[providers]]',
    'name = "mistral"',
    `api_base = ${tomlString(apiBaseOf(baseUrl))}`,
    'api_key_env_var = "MISTRAL_API_KEY"',
    'backend = "mistral"',
    'preserve_api_base = true',
    '',
    '[[models]]',
    `name = ${tomlString(spec.id)}`,
    'provider = "mistral"',
    `alias = ${tomlString(spec.id)}`,
    `display_name = ${tomlString(spec.name)}`,
    `thinking = ${tomlString(thinking)}`,
    `thinking_levels = ${tomlArray(levels)}`,
    `supports_images = ${spec.supportsImages ? 'true' : 'false'}`,
    `max_context_length = ${spec.maxContextLength}`,
    `auto_compact_threshold = ${spec.autoCompactThreshold}`,
    '',
  ].join('\n')

  const configPath = join(vibeHome, 'config.toml')
  writeFileSync(configPath, config, 'utf8')
  try {
    chmodSync(configPath, 0o600)
  } catch {
    // Windows ignores chmod
  }
  return { spec, thinking }
}

const ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
]

export function buildChildEnv({
  vibeHome,
  apiKey,
  proxyUrl,
  noProxy,
  resolved,
  base = process.env,
  probe,
}) {
  const keep = new Set(ENV_KEYS.map((key) => key.toUpperCase()))
  const env = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && keep.has(key.toUpperCase())) env[key] = value
  }
  env.HOME = homedir()
  env.USERPROFILE = homedir()
  // The child has to leave through the same door as the plugin: the option
  // wins, "none" disables the proxy, and an unset option follows the
  // environment or the Windows settings before it falls back to direct.
  // the tests inject probe so the child env never reads the real registry.
  // A caller that already resolved the proxy hands the answer over instead of
  // asking again: the child has to leave through the very same door.
  const answer = resolved ?? resolveProxy(proxyUrl, { noProxy, env: base, probe })
  for (const key of [...PROXY_VARS, 'NO_PROXY', 'no_proxy']) delete env[key]
  if (answer.proxy) {
    env.HTTP_PROXY = answer.proxy
    env.HTTPS_PROXY = answer.proxy
    env.ALL_PROXY = answer.proxy
  }
  // resolveProxy already folds the environment NO_PROXY/no_proxy into
  // `bypass` (or honours an explicit noProxy verbatim), so mirror the
  // plugin's own bypass rules instead of re-adding stale host variables.
  env.NO_PROXY = [
    ...new Set([
      ...(answer.bypass ?? []),
      ...parseNoProxy(LOOPBACK_NO_PROXY),
    ]),
  ].join(',')
  env.VIBE_HOME = vibeHome
  env.MISTRAL_API_KEY = apiKey
  return env
}

/**
 * Roll the persistent session-log directory so it cannot grow without bound.
 * Keeps the newest `maxEntries` entries and drops anything older than
 * `maxAgeMs`; the directory root is never removed and a single locked entry
 * (Windows EBUSY/EPERM while a child is writing) is skipped without aborting
 * the rest of the sweep.
 */
export async function pruneSessionsDir(sessionsDir, {
  maxAgeMs = 0,
  maxEntries = 0,
  logger,
  remove = rm,
} = {}) {
  if (!sessionsDir) return { removed: 0 }
  let entries
  try {
    entries = await readdir(sessionsDir, { withFileTypes: true })
  } catch {
    return { removed: 0 }
  }
  const items = []
  for (const entry of entries) {
    const full = join(sessionsDir, entry.name)
    try {
      const info = await lstat(full)
      items.push({ name: entry.name, full, mtimeMs: info.mtimeMs })
    } catch {
      // entry vanished or is unreadable; nothing to prune this round
    }
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const now = Date.now()
  let removed = 0
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const tooMany = maxEntries > 0 && index >= maxEntries
    const tooOld = maxAgeMs > 0 && now - item.mtimeMs > maxAgeMs
    if (!tooMany && !tooOld) continue
    try {
      await remove(item.full, { recursive: true, force: true })
      removed += 1
    } catch (error) {
      logger?.('debug', `session GC skipped ${item.name}: ${error?.code ?? error}`)
    }
  }
  return { removed }
}

function probeVibeAcpOnPath() {
  try {
    const found = spawnSync('where.exe', ['vibe-acp'], { encoding: 'utf8', windowsHide: true, timeout: 5_000 })
    return String(found.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
  } catch {
    return ''
  }
}

/** A path that exists, is a regular file, and (off Windows) is executable. */
export function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath) return false
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false
    if (platform !== 'win32') accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a command name against PATH without spawning anything.
 *
 * Windows needs PATHEXT because npm/uv/pip shims are `.cmd`/`.bat` wrappers, and
 * PATH itself is spelled `Path` in some shells. A value that already carries a
 * separator is treated as a path and only checked for existence.
 */
export function findExecutableInPath(cmd, { env = process.env, platform = process.platform } = {}) {
  const raw = String(cmd ?? '').trim()
  if (!raw) return undefined
  if (raw.includes('/') || raw.includes('\\')) {
    return isExecutableFile(raw, platform) ? raw : undefined
  }
  const pathEnv = String(env.PATH ?? env.Path ?? env.path ?? '')
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs = pathEnv.split(sep).map((dir) => dir.trim()).filter(Boolean)
  const hasExt = platform === 'win32' && /\.[A-Za-z0-9]+$/.test(raw)
  const exts = platform === 'win32' && !hasExt
    ? String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map((ext) => ext.trim()).filter(Boolean)
    : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${raw}${ext}`)
      if (isExecutableFile(candidate, platform)) return candidate
    }
  }
  return undefined
}

// Only a successful lookup is memoised: `auth.cli.install()` finishes by probing
// again, so caching a "not found" fallback would pin the bare command name and hide
// the absolute path that just landed on disk.
let resolvedAcpCache = ''

export function resolveVibeAcp(explicit, {
  platform = process.platform,
  probe = probeVibeAcpOnPath,
  exists = existsSync,
  env = process.env,
  home = homedir(),
  pathLookup = findExecutableInPath,
} = {}) {
  const configured = String(explicit || env.VIBE_ACP_CMD || '').trim()
  if (configured) return configured
  if (resolvedAcpCache !== '' && exists(resolvedAcpCache)) return resolvedAcpCache
  resolvedAcpCache = ''
  const [first] = vibeAcpCandidates({ platform, probe, env, home, pathLookup })
  if (first) {
    resolvedAcpCache = first
    return first
  }
  return 'vibe-acp'
}

/**
 * Every place a `vibe-acp` can live, in preference order.
 *
 * PATH first: it is the only source that also works when `where.exe` is
 * shadowed, and it costs one stat per directory instead of a child process.
 * The plugin's own copy stays last so a user's `uv tool install` always wins.
 */
function vibeAcpCandidates({
  platform = process.platform,
  probe = probeVibeAcpOnPath,
  env = process.env,
  home = homedir(),
  pathLookup = findExecutableInPath,
} = {}) {
  const found = []
  const seen = new Set()
  const add = (candidate) => {
    if (!candidate) return
    const key = platform === 'win32' ? String(candidate).toLowerCase() : String(candidate)
    if (seen.has(key)) return
    seen.add(key)
    found.push(candidate)
  }
  add(pathLookup('vibe-acp', { env, platform }))
  if (platform === 'win32') {
    add(String(probe() || '').trim())
    const localExe = join(home, '.local', 'bin', 'vibe-acp.exe')
    if (isExecutableFile(localExe, platform)) add(localExe)
  } else {
    for (const candidate of [
      join(home, '.local', 'bin', 'vibe-acp'),
      '/opt/homebrew/bin/vibe-acp',
      '/usr/local/bin/vibe-acp',
    ]) {
      if (isExecutableFile(candidate, platform)) add(candidate)
    }
  }
  const own = ownVibeAcpPath({ env, home, platform })
  if (isExecutableFile(own, platform)) add(own)
  return found
}

// ---- CLI version floor -----------------------------------------------------
// A vibe-acp older than 3.2.0 keeps the model catalog off, so every model in a
// catalog built for 3.2 fails with `Unknown model`. The floor only ever chooses
// between implicit candidates: an explicit path (options.vibeAcpPath /
// VIBE_ACP_CMD) is honoured as given, with a warning when it is too old.
export const VIBE_ACP_MIN_VERSION = '3.2.0'

const versionCache = new Map() // absolute path -> version string, or null

/** Forget every probed version; called after an install moves a binary in. */
export function clearVibeVersionCache() {
  versionCache.clear()
  resolvedAcpCache = ''
}

function versionNumbers(text) {
  const matches = String(text ?? '').match(/\d+\.\d+\.\d+/g)
  if (!matches || matches.length === 0) return null
  // The banner ends with the version ("python.exe <path> 3.2.0") and a path can
  // carry its own dotted number, so the last match is the version.
  return matches[matches.length - 1].split('.').map((part) => Number(part))
}

/** `version >= floor`. A version that cannot be parsed never meets a floor. */
export function versionAtLeast(version, floor = VIBE_ACP_MIN_VERSION) {
  const have = versionNumbers(version)
  const want = versionNumbers(floor)
  if (!have || !want) return false
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== want[index]) return have[index] > want[index]
  }
  return true
}

/**
 * The version `--version` prints, or null when the binary does not answer.
 *
 * Synchronous on purpose: it runs while a conversation is being opened, and a
 * binary that cannot say its version must not become a spawn that fails later.
 * `run` is injectable so tests can answer without a real executable.
 */
export function vibeVersionOf(binary, {
  args,
  timeoutMs = 5_000,
  platform = process.platform,
  comspec,
  run = spawnSync,
} = {}) {
  const key = String(binary ?? '').trim()
  if (key === '') return null
  if (versionCache.has(key)) return versionCache.get(key)
  let version = null
  try {
    const launch = cmdShimArgv(key, [...(Array.isArray(args) ? args : []), '--version'], { platform, comspec })
    const result = run(launch.file, launch.argv, {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      timeout: Number(timeoutMs) > 0 ? Number(timeoutMs) : 5_000,
    })
    if (result && result.status === 0) {
      const text = String(result.stdout ?? '').trim() || String(result.stderr ?? '').trim()
      const matches = text.match(/\d+\.\d+\.\d+/g)
      version = matches && matches.length ? matches[matches.length - 1] : null
    }
  } catch {
    version = null
  }
  versionCache.set(key, version)
  return version
}

/**
 * The binary to launch, with the version it reports.
 *
 * Implicit candidates are filtered by `minVersion`. When none of them meets it
 * the first available one is still returned (`meetsFloor: false`) so a machine
 * whose only copy is old keeps working instead of losing ACP entirely.
 */
export function pickVibeAcp(explicit, {
  minVersion = VIBE_ACP_MIN_VERSION,
  versionOf = vibeVersionOf,
  versionOptions,
  platform = process.platform,
  probe = probeVibeAcpOnPath,
  env = process.env,
  home = homedir(),
  pathLookup = findExecutableInPath,
} = {}) {
  const configured = String(explicit || env.VIBE_ACP_CMD || '').trim()
  if (configured !== '') {
    const version = versionOf(configured, versionOptions)
    return { binary: configured, version, meetsFloor: versionAtLeast(version, minVersion), explicit: true }
  }
  let fallback = null
  for (const candidate of vibeAcpCandidates({ platform, probe, env, home, pathLookup })) {
    const version = versionOf(candidate, versionOptions)
    if (versionAtLeast(version, minVersion)) {
      return { binary: candidate, version, meetsFloor: true, explicit: false }
    }
    if (!fallback) fallback = { binary: candidate, version, meetsFloor: false, explicit: false }
  }
  return fallback ?? { binary: 'vibe-acp', version: null, meetsFloor: false, explicit: false }
}

/** Whether `vibe-acp` can actually be launched right now (used by engine auto). */
export function isVibeAcpAvailable(explicit, opts = {}) {
  const options = { ...opts }
  const resolved = resolveVibeAcp(explicit, options)
  const lookup = options.pathLookup ?? findExecutableInPath
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  return Boolean(lookup(resolved, { env, platform }))
}

/** Does this path need cmd.exe to run? (npm/pip/uv shims on Windows) */
export function isCmdShim(binary, platform = process.platform) {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(String(binary ?? ''))
}

// cmd.exe reads these as syntax even in the middle of a bare argument: an "&"
// in a path would end the command there, "|", "<", ">" would redirect it, and
// ";", ",", "=" split the argument (so a bare "--flag=val" loses its value).
// If someone ever passes /v:on to cmd.exe, a "!" delayed expansion would also
// bite; we never do, so that remains out of scope here.
const CMD_SYNTAX = /[\s"&|<>^();,=]/
// cmd expands %NAME% before the shim ever runs, even inside double quotes, so a
// percent pair has no verbatim form: refuse it instead of silently reshaping it.
const CMD_VARIABLE = /%[^%]*%/

function quoteCommandLine(parts) {
  // /s strips exactly one outer pair of quotes, so the whole command line
  // carries its own pair and a path with spaces survives intact.
  const quoted = parts
    .map((part) => {
      const text = String(part)
      if (CMD_VARIABLE.test(text)) {
        throw new Error(
          `A .cmd/.bat command line cannot carry the cmd variable in "${text}"; use a wrapper script that takes the value from the environment instead`,
        )
      }
      return text.length === 0 || CMD_SYNTAX.test(text) ? `"${text.replace(/"/g, '""')}"` : text
    })
    .join(' ')
  return `"${quoted}"`
}

/**
 * The file and argv a spawn needs to run `binary`.
 *
 * A .cmd/.bat shim cannot be executed directly on Windows, and `shell: true`
 * re-parses the arguments: a path with spaces splits, and Node 24 warns about
 * the implicit shell. Hand cmd.exe a pre-quoted command line instead.
 */
export function cmdShimArgv(binary, args = [], { platform = process.platform, comspec } = {}) {
  const parts = [String(binary), ...(args ?? []).map(String)]
  if (!isCmdShim(binary, platform)) {
    return { file: parts[0], argv: parts.slice(1), windowsVerbatimArguments: false }
  }
  return {
    file: comspec || process.env.ComSpec || 'cmd.exe',
    argv: ['/d', '/s', '/c', quoteCommandLine(parts)],
    windowsVerbatimArguments: true,
  }
}

export function killTree(child, { force = false } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    try {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      })
    } catch {
      // fall back to child.kill
    }
  }
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM')
  } catch {
    // already gone
  }
  if (!force) {
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
      }
    }, 2_000)
    timer.unref?.()
  }
}

export function vibeGroupName(serverName) {
  const normalized = String(serverName || 'magpie').replace(/[^A-Za-z0-9_$]/g, '_') || '_'
  return `mcp_${normalized}`
}

