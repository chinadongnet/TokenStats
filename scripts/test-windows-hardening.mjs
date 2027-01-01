import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { encodeArchiveJson, decodeArchiveJson, isCompressedArchive } from '../src/main/core/archiveCodec.js'
import { UsageDb } from '../src/main/core/db.js'
import { supportsAgyUsageSubcommand } from '../src/main/core/agyLimits.js'
import { codex } from '../src/main/core/parsers/codex.js'
import { encodePng, encodeIco } from '../src/main/iconBitmap.js'
import { createLitellmPoller } from '../src/main/core/parsers/litellm.js'

// 1. archiveCodec round-trip
const sample = JSON.stringify([
  { dedupKey: 'cursor-cloud:1', ts: 1700000000000, model: 'auto', input: 10, output: 20, total: 30 },
  { dedupKey: 'cursor-cloud:2', ts: 1700000001000, model: 'claude', input: 5, output: 15, total: 20 },
])
const encoded = encodeArchiveJson(sample)
assert.ok(isCompressedArchive(encoded), 'encoded archive must carry gz1: prefix')
assert.equal(decodeArchiveJson(encoded), sample, 'archiveCodec round-trip must match input')
assert.equal(decodeArchiveJson(sample), sample, 'plain JSON must pass through unchanged')

// 2. Legacy plain-JSON cursor_usage_archive migration + gzip storage + table recovery
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenstats-win-'))
const dbPath = path.join(tmpDir, 'usage.sqlite')
try {
  const db1 = await new UsageDb({ dbPath }).open()
  db1.db.run(
    'INSERT INTO cursor_usage_archive (user_id, records_json, updated_at, backfill_before_ms) VALUES (?, ?, ?, ?)',
    ['u1', sample, Date.now(), 0]
  )
  // Simulate a pre-gzip legacy database where this migration has not run yet.
  db1.db.run('DELETE FROM applied_migrations WHERE name = ?', ['cursor-archive-gzip-v1'])
  db1.persist()
  db1.close()

  const db2 = await new UsageDb({ dbPath }).open()
  const loaded = db2.listCursorUsage('u1')
  assert.equal(loaded.length, 2, 'migrated archive must return all records')
  assert.equal(loaded[0].dedupKey, 'cursor-cloud:1')
  assert.equal(loaded[1].total, 20)
  const rawStored = db2.rows('SELECT records_json FROM cursor_usage_archive WHERE user_id = ?', ['u1'])[0]?.records_json
  assert.ok(isCompressedArchive(rawStored), 'migrated cursor_usage_archive column must start with gz1:')

  // 3. rows() recovery when core tables are missing in memory
  db2.persist()
  db2.db.run('DROP TABLE cloud_sync')
  const recovered = db2.getCloudSync()
  assert.ok(recovered && typeof recovered === 'object', 'rows() must recover core tables from disk')

  // 3b. usage_root_hourly parts_json gzip compression & cliHistory decode round-trip
  const bigPartsRecs = Array.from({ length: 20 }, (_, i) => ({
    cli: 'agy',
    ts: Date.parse('2026-12-01T10:00:00Z') + i * 1000,
    model: 'Gemini 4 Neon (XHigh)',
    root: 'c:/test/agy',
    sessionId: 's1',
    project: 'p1',
    input: 100 + i,
    output: 20,
    cacheRead: 50,
    cacheCreate: 0,
    reasoning: 5,
    total: 170 + i,
    dedupKey: `agy-response:resp-${i}-padding-for-compression`,
  }))
  db2.ingest(bigPartsRecs, { persist: true })
  const rawParts = db2.rows("SELECT parts_json FROM usage_root_hourly WHERE cli = 'agy' LIMIT 1")[0]?.parts_json
  assert.ok(isCompressedArchive(rawParts), 'large usage_root_hourly parts_json must be gzip-compressed')
  const decodedHist = db2.cliHistory('agy')
  assert.equal(decodedHist.length, 1)
  assert.equal(decodedHist[0].parts.length, 20)
  db2.close()

  // 3c. Corrupt (zero-filled) database quarantine and automatic recovery
  fs.writeFileSync(dbPath, Buffer.alloc(65536, 0))
  const db3 = await new UsageDb({ dbPath }).open()
  assert.equal(db3.recoveredFromCorrupt, true, 'zero-filled sqlite must trigger quarantine recovery')
  assert.ok(
    fs.readdirSync(tmpDir).some((f) => f.startsWith('usage.sqlite.corrupt-')),
    'corrupt sqlite file must be preserved under a .corrupt- backup name'
  )
  assert.deepEqual(db3.listSubscriptions(), [])
  db3.close()
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

// 4. agy usage subcommand version detection
assert.equal(supportsAgyUsageSubcommand('1.6.1'), true)
assert.equal(supportsAgyUsageSubcommand('2.0.0'), true)
assert.equal(supportsAgyUsageSubcommand('1.3.5'), false)
assert.equal(supportsAgyUsageSubcommand('invalid'), false)

// 5. Codex Windows desktop log matching
assert.equal(
  codex.match('C:\\Users\\alice\\AppData\\Local\\Packages\\OpenAI.Codex_x\\LocalCache\\Local\\Codex\\Logs\\2026\\12\\20\\codex-desktop-a.log'),
  true
)
assert.equal(
  codex.match('C:\\Users\\alice\\AppData\\Local\\Packages\\OpenAI.Codex_x\\LocalCache\\Local\\Codex\\Logs\\2026\\12\\20\\other.log'),
  false
)

// 6. Pure-JS PNG & ICO encoding
const png = encodePng(32, [217, 119, 87])
assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const icoSizes = [16, 24, 32, 48, 64, 128, 256]
const ico = encodeIco(icoSizes, [217, 119, 87])
assert.deepEqual([...ico.subarray(0, 4)], [0x00, 0x00, 0x01, 0x00])
assert.equal(ico.readUInt16LE(4), icoSizes.length)

// 7. LiteLLM archive-only mode keeps history without fetching and preserves flag across edits
const origFetch = globalThis.fetch
let fetchCalls = 0
globalThis.fetch = async () => {
  fetchCalls += 1
  throw new Error('archived poller must not call fetch')
}
try {
  const archivedPoller = createLitellmPoller({
    id: 'p-arch',
    name: 'Expired LiteLLM',
    baseUrl: 'https://llm.example.invalid',
    apiKey: 'expired-key',
    color: '#f59e0b',
    syncMinutes: 60,
    archived: true,
    loadArchive: () => [{
      dedupKey: 'litellm:p-arch:2026-09-12:openai/mimo-v2.5:h',
      day: '2026-09-12',
      ts: Date.parse('2026-09-12T12:00:00Z'),
      model: 'openai/mimo-v2.5',
      keyHash: 'h',
      keyAlias: null,
      input: 4,
      output: 6,
      cacheRead: 0,
      cacheCreate: 0,
      total: 10,
      cost: 0.1,
      turns: 1,
    }],
  })
  const rows = await archivedPoller.forceRefresh()
  assert.equal(fetchCalls, 0, 'archived poller must not hit the network')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].total, 10)
  assert.equal(archivedPoller.lastError, null)
} finally {
  globalThis.fetch = origFetch
}

const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenstats-arch-'))
try {
  const dbArch = await new UsageDb({ dbPath: path.join(tmpDir2, 'usage.sqlite') }).open()
  const saved = dbArch.upsertLitellmProvider({
    name: 'P',
    baseUrl: 'https://p.example',
    apiKey: 'k',
    archived: true,
  })
  assert.equal(saved.archived, true)
  dbArch.upsertLitellmProvider({
    id: saved.id,
    name: 'P2',
    baseUrl: 'https://p.example',
    apiKey: 'k2',
  })
  assert.equal(dbArch.getLitellmProvider(saved.id).archived, true, 'omitting archived must preserve existing value')
  dbArch.close()
} finally {
  fs.rmSync(tmpDir2, { recursive: true, force: true })
}

// 8. Updater keeps abort timeout active through stalled body consumption AND
// supports both Windows (.exe) and macOS (arm64/x64/universal .zip) self-updates.
const {
  canSelfUpdate,
  checkForUpdate,
  downloadUpdate,
  launchInstaller,
  pickAsset,
  resolveMacAppBundlePath,
} = await import('../src/main/updater.js')
const origUpdaterFetch = globalThis.fetch
try {
  // 8a. Cross-platform asset selection
  const mixedAssets = [
    { name: 'TokenStats-Setup-0.2.60-20270101-1500.exe', browser_download_url: 'https://example.invalid/win.exe', size: 85000000, digest: 'sha256:aaa' },
    { name: 'TokenStats-0.2.60-mac-arm64.zip', browser_download_url: 'https://example.invalid/mac-arm64.zip', size: 92000000, digest: 'sha256:bbb' },
    { name: 'TokenStats-0.2.60-mac-x64.zip', browser_download_url: 'https://example.invalid/mac-x64.zip', size: 96000000, digest: 'sha256:ccc' },
  ]
  assert.equal(pickAsset(mixedAssets, '0.2.60', { platform: 'win32', arch: 'x64' })?.name, 'TokenStats-Setup-0.2.60-20270101-1500.exe')
  assert.equal(pickAsset(mixedAssets, '0.2.60', { platform: 'darwin', arch: 'arm64' })?.name, 'TokenStats-0.2.60-mac-arm64.zip')
  assert.equal(pickAsset(mixedAssets, '0.2.60', { platform: 'darwin', arch: 'x64' })?.name, 'TokenStats-0.2.60-mac-x64.zip')
  assert.equal(pickAsset(mixedAssets, '0.2.60', { platform: 'linux', arch: 'x64' }), null)

  // Arch mismatch must NOT install wrong-arch binary (arm64 must not pick x64-only, x64 must not pick arm64-only)
  const x64OnlyAssets = [
    { name: 'TokenStats-Setup-0.2.60.exe' },
    { name: 'TokenStats-0.2.60-mac-x64.zip' },
  ]
  assert.equal(pickAsset(x64OnlyAssets, '0.2.60', { platform: 'darwin', arch: 'arm64' }), null)
  const arm64OnlyAssets = [
    { name: 'TokenStats-Setup-0.2.60.exe' },
    { name: 'TokenStats-0.2.60-mac-arm64.zip' },
  ]
  assert.equal(pickAsset(arm64OnlyAssets, '0.2.60', { platform: 'darwin', arch: 'x64' }), null)

  // Universal zip works for both macOS architectures; default electron-builder *-mac.zip works for x64
  const universalAssets = [{ name: 'TokenStats-0.2.60-universal-mac.zip' }]
  assert.equal(pickAsset(universalAssets, '0.2.60', { platform: 'darwin', arch: 'arm64' })?.name, 'TokenStats-0.2.60-universal-mac.zip')
  assert.equal(pickAsset(universalAssets, '0.2.60', { platform: 'darwin', arch: 'x64' })?.name, 'TokenStats-0.2.60-universal-mac.zip')
  const legacyMacZip = [{ name: 'TokenStats-0.2.60-mac.zip' }]
  assert.equal(pickAsset(legacyMacZip, '0.2.60', { platform: 'darwin', arch: 'x64' })?.name, 'TokenStats-0.2.60-mac.zip')
  assert.equal(pickAsset(legacyMacZip, '0.2.60', { platform: 'darwin', arch: 'arm64' }), null)

  // 8b. macOS bundle resolution & self-update eligibility checks
  assert.equal(
    resolveMacAppBundlePath('/Applications/TokenStats.app/Contents/MacOS/TokenStats'),
    '/Applications/TokenStats.app'
  )
  assert.equal(
    resolveMacAppBundlePath("/Users/Dong's Mac/Applications/TokenStats.app/Contents/MacOS/TokenStats"),
    "/Users/Dong's Mac/Applications/TokenStats.app"
  )
  assert.equal(resolveMacAppBundlePath('/usr/local/bin/node'), null)

  assert.deepEqual(canSelfUpdate({ isPackaged: false, platform: 'darwin', execPath: '/Applications/TokenStats.app/Contents/MacOS/TokenStats' }), {
    ok: false,
    reason: 'dev',
  })
  assert.equal(canSelfUpdate({ isPackaged: true, platform: 'win32', execPath: 'C:\\Apps\\TokenStats.exe' }).ok, true)
  assert.equal(canSelfUpdate({ isPackaged: true, platform: 'linux', execPath: '/opt/TokenStats' }).reason, 'unsupported')
  assert.equal(
    canSelfUpdate({ isPackaged: true, platform: 'darwin', execPath: '/Volumes/TokenStats/TokenStats.app/Contents/MacOS/TokenStats', checkWritable: false }).reason,
    'readonly'
  )
  assert.equal(
    canSelfUpdate({
      isPackaged: true,
      platform: 'darwin',
      execPath: '/private/var/folders/xx/yy/T/AppTranslocation/ABC123/d/TokenStats.app/Contents/MacOS/TokenStats',
      checkWritable: false,
    }).reason,
    'translocated'
  )
  const macMockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenstats-mac-app-'))
  try {
    const fakeBundle = path.join(macMockDir, 'TokenStats.app')
    const fakeMacOs = path.join(fakeBundle, 'Contents', 'MacOS')
    fs.mkdirSync(fakeMacOs, { recursive: true })
    const fakeExec = path.join(fakeMacOs, 'TokenStats')
    fs.writeFileSync(fakeExec, '')
    const writableCheck = canSelfUpdate({ isPackaged: true, platform: 'darwin', execPath: fakeExec })
    assert.equal(writableCheck.ok, true, `expected writable mock .app bundle to allow self-update: ${JSON.stringify(writableCheck)}`)
    assert.equal(writableCheck.targetPath, fakeBundle.replace(/\\/g, '/'))

    // launchInstaller validates macOS package extension & bundle eligibility before spawning anything
    const fakeExe = path.join(macMockDir, 'TokenStats.exe')
    const fakeZip = path.join(macMockDir, 'TokenStats-0.2.60-mac-arm64.zip')
    fs.writeFileSync(fakeExe, '')
    fs.writeFileSync(fakeZip, '')
    await assert.rejects(
      launchInstaller(fakeExe, { platform: 'darwin', execPath: fakeExec }),
      /expected a \.zip update package on macOS/
    )
    await assert.rejects(
      launchInstaller(fakeZip, {
        platform: 'darwin',
        execPath: '/Volumes/TokenStats/TokenStats.app/Contents/MacOS/TokenStats',
      }),
      /read-only disk image/
    )
    await assert.rejects(
      launchInstaller(fakeZip, {
        platform: 'darwin',
        execPath: '/private/var/folders/xx/T/AppTranslocation/123/d/TokenStats.app/Contents/MacOS/TokenStats',
      }),
      /translocated download path/
    )
    await assert.rejects(launchInstaller(fakeZip, { platform: 'linux' }), /not supported on linux/)
  } finally {
    fs.rmSync(macMockDir, { recursive: true, force: true })
  }

  // 8c. checkForUpdate returns platform-matching asset for macOS arm64
  globalThis.fetch = async () => ({
    status: 200,
    headers: new Headers(),
    text: async () =>
      JSON.stringify({
        tag_name: 'v0.2.60',
        name: 'TokenStats v0.2.60',
        body: 'macOS auto-update',
        html_url: 'https://github.com/chinadongnet/TokenStats/releases/tag/v0.2.60',
        assets: mixedAssets,
      }),
  })
  const macCheck = await checkForUpdate('0.2.59', { platform: 'darwin', arch: 'arm64' })
  assert.equal(macCheck.hasUpdate, true)
  assert.equal(macCheck.asset?.name, 'TokenStats-0.2.60-mac-arm64.zip')
  assert.equal(macCheck.asset?.digest, 'sha256:bbb')

  let checkSignalAborted = false
  globalThis.fetch = async (_url, init) => ({
    status: 200,
    headers: new Headers(),
    text: () =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          checkSignalAborted = true
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        })
      }),
  })
  const checkRes = await checkForUpdate('0.2.58', { timeoutMs: 80 })
  assert.equal(checkRes.error, 'request timed out', 'stalled checkForUpdate body must time out')
  assert.equal(checkSignalAborted, true, 'abort signal must fire during stalled checkForUpdate body')

  // Exercise a real native ReadableStream (which becomes locked once
  // downloadUpdate acquires its reader) and assert no unhandledRejection fires
  // on timeout.
  let unhandledErr = null
  const onUnhandled = (reason) => { unhandledErr = reason }
  process.on('unhandledRejection', onUnhandled)
  let dlSignalAborted = false
  try {
    globalThis.fetch = async (_url, init) => ({
      status: 200,
      headers: new Headers({ 'content-length': '1024' }),
      body: new ReadableStream({
        start() {
          init?.signal?.addEventListener('abort', () => {
            dlSignalAborted = true
          })
        },
      }),
    })
    await assert.rejects(
      downloadUpdate(
        { name: 'TokenStats-Setup-stalled.exe', url: 'https://example.invalid/stalled.exe', size: 1024 },
        null,
        { timeoutMs: 80 }
      ),
      /request timed out/,
      'stalled downloadUpdate stream must time out'
    )
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(dlSignalAborted, true, 'abort signal must fire during stalled downloadUpdate body')
    assert.equal(unhandledErr, null, `locked ReadableStream timeout caused unhandledRejection: ${unhandledErr}`)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
} finally {
  globalThis.fetch = origUpdaterFetch
}

console.log('windows hardening checks: ok')
