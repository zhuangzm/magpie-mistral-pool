import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  VIBE_ACP_MIN_VERSION,
  clearVibeVersionCache,
  pickVibeAcp,
  vibeVersionOf,
  versionAtLeast,
} from '../src/acp/config.mjs'
import { probeCliInstalled } from '../src/acp/pool.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(HERE, '..')

const withoutAcpCmd = (fn) => {
  const saved = process.env.VIBE_ACP_CMD
  delete process.env.VIBE_ACP_CMD
  try {
    return fn()
  } finally {
    if (saved !== undefined) process.env.VIBE_ACP_CMD = saved
  }
}

/** A stand-in for the plugin's own copy, so a real install on this machine
 *  cannot decide what the test resolves. */
const makeHome = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const ownDir = join(dir, '.magpie-mistral-pool', 'vibe-acp', VIBE_ACP_MIN_VERSION)
  mkdirSync(ownDir, { recursive: true })
  const own = join(ownDir, 'vibe-acp.exe')
  writeFileSync(own, '')
  return { dir, own }
}

test('versionAtLeast compares the parts numerically', () => {
  assert.equal(versionAtLeast('3.2.0'), true)
  assert.equal(versionAtLeast('3.2.0', '3.2.0'), true)
  assert.equal(versionAtLeast('3.1.2'), false)
  assert.equal(versionAtLeast('3.10.0'), true, '10 is not compared as text')
  assert.equal(versionAtLeast('4.0.0'), true)
  assert.equal(versionAtLeast('2.9.9'), false)
  assert.equal(versionAtLeast(null), false, 'an unknown version never meets a floor')
  assert.equal(versionAtLeast(''), false)
})

test('vibeVersionOf takes the last version in the banner', () => {
  const calls = []
  const version = vibeVersionOf('C:/tools/vibe-acp-banner.exe', {
    run: (file, argv) => {
      calls.push({ file, argv })
      return { status: 0, stdout: 'python.exe C:/tools/vibe-acp 3.2.0\n', stderr: '' }
    },
  })
  assert.equal(version, '3.2.0', 'a path carrying dotted numbers must not win')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].argv, ['--version'])
})

test('vibeVersionOf treats a silent, failing or crashing binary as unknown', () => {
  const failing = vibeVersionOf('C:/tools/vibe-acp-fails.exe', {
    run: () => ({ status: 1, stdout: '3.2.0', stderr: '' }),
  })
  assert.equal(failing, null, 'a non-zero exit is not a version')
  const silent = vibeVersionOf('C:/tools/vibe-acp-silent.exe', {
    run: () => ({ status: 0, stdout: 'starting up', stderr: '' }),
  })
  assert.equal(silent, null, 'exit 0 without a version is still unknown')
  const crashing = vibeVersionOf('C:/tools/vibe-acp-throws.exe', {
    run: () => {
      throw new Error('ENOENT')
    },
  })
  assert.equal(crashing, null)
})

test('vibeVersionOf caches per binary until the cache is cleared', () => {
  let runs = 0
  const binary = 'C:/tools/vibe-acp-cached.exe'
  const run = () => {
    runs += 1
    return { status: 0, stdout: '3.2.0', stderr: '' }
  }
  assert.equal(vibeVersionOf(binary, { run }), '3.2.0')
  assert.equal(vibeVersionOf(binary, { run }), '3.2.0')
  assert.equal(runs, 1, 'a probed version is reused')
  clearVibeVersionCache()
  assert.equal(vibeVersionOf(binary, { run }), '3.2.0')
  assert.equal(runs, 2, 'an install that moves a binary in must be re-probed')
})

test('pickVibeAcp skips an implicit copy below the floor', () => {
  const { dir, own } = makeHome('magpie-acp-floor-')
  const old = join(dir, 'vibe-acp-old.exe')
  writeFileSync(old, '')
  try {
    const picked = withoutAcpCmd(() => pickVibeAcp('', {
      platform: 'win32',
      probe: () => '',
      pathLookup: () => old,
      home: dir,
      env: {},
      versionOf: (candidate) => (candidate === old ? '3.1.2' : '3.2.0'),
    }))
    assert.equal(picked.binary, own, 'the copy that meets the floor wins')
    assert.equal(picked.version, '3.2.0')
    assert.equal(picked.meetsFloor, true)
    assert.equal(picked.explicit, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pickVibeAcp honours an explicit old path and only reports it', () => {
  withoutAcpCmd(() => {
    const picked = pickVibeAcp('C:/tools/vibe-acp.exe', {
      platform: 'win32',
      probe: () => assert.fail('an explicit path must not probe the PATH'),
      pathLookup: () => assert.fail('an explicit path must not scan the PATH'),
      versionOf: () => '3.1.2',
    })
    assert.equal(picked.binary, 'C:/tools/vibe-acp.exe')
    assert.equal(picked.version, '3.1.2')
    assert.equal(picked.meetsFloor, false)
    assert.equal(picked.explicit, true)
  })
})

test('pickVibeAcp still returns a copy when every candidate is too old', () => {
  const { dir } = makeHome('magpie-acp-old-')
  const old = join(dir, 'vibe-acp-old.exe')
  writeFileSync(old, '')
  try {
    const picked = withoutAcpCmd(() => pickVibeAcp('', {
      platform: 'win32',
      probe: () => '',
      pathLookup: () => old,
      home: dir,
      env: {},
      versionOf: () => '3.1.2',
    }))
    assert.equal(picked.binary, old, 'an old copy still beats losing ACP outright')
    assert.equal(picked.meetsFloor, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pickVibeAcp reports the bare command when no copy exists', () => {
  // No plugin-owned copy here: this is the machine with nothing installed.
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-none-'))
  try {
    const picked = withoutAcpCmd(() => pickVibeAcp('', {
      platform: 'win32',
      probe: () => '',
      pathLookup: () => undefined,
      home: dir,
      env: {},
      versionOf: () => null,
    }))
    assert.equal(picked.binary, 'vibe-acp')
    assert.equal(picked.version, null)
    assert.equal(picked.meetsFloor, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probeCliInstalled launches the binary it is handed', async () => {
  assert.equal(await probeCliInstalled({ binary: process.execPath }), true)
  const dir = mkdtempSync(join(tmpdir(), 'magpie-acp-probe-'))
  try {
    assert.equal(await probeCliInstalled({ binary: join(dir, 'missing.exe'), timeoutMs: 2_000 }), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the request path never downloads: installVibeAcp has one call site', () => {
  const source = readFileSync(join(repoRoot, 'index.mjs'), 'utf8')
  const calls = source.match(/installVibeAcp\(/g) ?? []
  assert.equal(calls.length, 1, 'only the user-triggered install may download')
})
