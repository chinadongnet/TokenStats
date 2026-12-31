import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'

const gzipAsync = promisify(zlib.gzip)

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tokenstats-perf-'))
for (const cli of ['CLAUDE', 'CODEX', 'GEMINI', 'AGY', 'CURSOR']) {
  process.env[`AIMON_${cli}_ROOT`] = path.join(root, cli)
}
process.env.AIMON_AGY_DESKTOP_ROOT = path.join(root, 'AGY_DESKTOP')
process.env.AIMON_CONFIG = path.join(root, 'config.json')
await fsp.writeFile(process.env.AIMON_CONFIG, '{}')

const { Store, readRange } = await import('../src/main/core/store.js')
const { parseCreateTableSchema, withSqliteBtreeReader } = await import('../src/main/core/sqliteBtree.js')
const { antigravity, parseFileBtree, parseFileSqlJs } = await import('../src/main/core/parsers/antigravity.js')
const { codexResetWindows } = await import('../src/main/core/parsers/codex.js')

const varint = (n) => {
  const out = []
  do {
    const b = n & 127
    n = Math.floor(n / 128)
    out.push(b | (n ? 128 : 0))
  } while (n)
  return Buffer.from(out)
}
const field = (n, value) =>
  typeof value === 'number'
    ? Buffer.concat([varint(n * 8), varint(value)])
    : Buffer.concat([varint(n * 8 + 2), varint(value.length), value])

const genBlob = (input, output, cacheRead, reasoning, responseId, model = 'Gemini 4 Neon (XHigh)', tsSec = null) =>
  field(
    1,
    Buffer.concat([
      field(
        4,
        Buffer.concat([
          field(2, input),
          field(3, output),
          field(5, cacheRead),
          field(9, reasoning),
          field(11, Buffer.from(responseId)),
        ])
      ),
      ...(tsSec ? [field(9, field(4, field(1, tsSec)))] : []),
      field(21, Buffer.from(model)),
    ])
  )

const stepMeta = (tsSec, responseId) =>
  Buffer.concat([field(8, field(1, tsSec)), field(9, field(11, Buffer.from(responseId)))])

try {
  // 1. parseCreateTableSchema edge cases
  {
    const s1 = parseCreateTableSchema('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB)')
    assert.deepEqual(s1.columns, ['idx', 'step_type', 'metadata', 'step_payload'])
    assert.equal(s1.rowidAliasIndex, 0)

    const sDesc = parseCreateTableSchema('CREATE TABLE t (idx INTEGER PRIMARY KEY DESC, data BLOB)')
    assert.equal(sDesc.rowidAliasIndex, null, 'INTEGER PRIMARY KEY DESC must not be treated as rowid alias')

    const sConstraint = parseCreateTableSchema('CREATE TABLE t ("idx" INTEGER, [data] BLOB, CONSTRAINT pk_t PRIMARY KEY (`idx` ASC))')
    assert.equal(sConstraint.rowidAliasIndex, 0)
    assert.deepEqual(sConstraint.columns, ['idx', 'data'])

    const sWithoutRowid = parseCreateTableSchema('CREATE TABLE t (idx INTEGER PRIMARY KEY, data BLOB) WITHOUT ROWID')
    assert.equal(sWithoutRowid, null, 'WITHOUT ROWID must trigger sql.js fallback')

    const sDefaults = parseCreateTableSchema("CREATE TABLE t (idx INTEGER PRIMARY KEY, data BLOB DEFAULT NULL, tag TEXT DEFAULT 'abc')")
    assert.deepEqual(sDefaults.hasNonNullDefault, [false, false, true])
  }

  // 2. B-tree + WAL + huge overflow truncation parity vs sql.js
  await fsp.mkdir(process.env.AIMON_AGY_ROOT, { recursive: true })
  await fsp.mkdir(process.env.AIMON_AGY_DESKTOP_ROOT, { recursive: true })
  await fsp.mkdir(path.join(process.env.AIMON_CLAUDE_ROOT, 'proj-a'), { recursive: true })
  await fsp.mkdir(process.env.AIMON_CODEX_ROOT, { recursive: true })
  await fsp.mkdir(path.join(process.env.AIMON_GEMINI_ROOT, 'proj-g', 'chats'), { recursive: true })

  const bigDbPath = path.join(process.env.AIMON_AGY_ROOT, 'big-overflow.db')
  const bigDb = new DatabaseSync(bigDbPath)
  try {
    bigDb.exec(`
      PRAGMA page_size = 4096;
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE trajectory_metadata_blob (id INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER,
        status INTEGER,
        extra TEXT,
        metadata BLOB,
        step_payload BLOB
      );
      CREATE TABLE noise (id INTEGER PRIMARY KEY, body TEXT);
    `)
    bigDb.prepare('INSERT INTO trajectory_metadata_blob VALUES (1, ?)').run(Buffer.from('prefix file:///E:/work/demo-proj suffix'))
    const insGen = bigDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
    const insStep = bigDb.prepare('INSERT INTO steps VALUES (?, ?, 0, ?, ?, ?)')
    const hugePayload = Buffer.alloc(180 * 1024, 0x41) // ~45 overflow pages per row, past maxCol=4
    for (let i = 0; i < 40; i++) {
      const respId = `resp-${i}`
      const tsSec = 1796000000 + i * 60
      insGen.run(i, genBlob(100 + i, 50 + i, 200, 10, respId))
      insStep.run(i, 15, `note-${i}`, stepMeta(tsSec, respId), i % 4 === 0 ? hugePayload : Buffer.from('small'))
    }
    // Checkpoint first 40 rows, then write 5 more rows into live -wal only
    bigDb.exec('PRAGMA wal_checkpoint(FULL);')
    for (let i = 40; i < 45; i++) {
      const respId = `resp-${i}`
      const tsSec = 1796000000 + i * 60
      insGen.run(i, genBlob(300 + i, 80, 500, 20, respId))
      insStep.run(i, 15, `wal-note-${i}`, stepMeta(tsSec, respId), hugePayload)
    }

    const fallbackTs = (await fsp.stat(bigDbPath)).mtimeMs
    const btreeRecs = await parseFileBtree(bigDbPath, fallbackTs)
    const sqljsRecs = await parseFileSqlJs(bigDbPath, fallbackTs)
    assert.ok(Array.isArray(btreeRecs), 'B-tree reader must succeed on standard WAL DB with overflow columns')
    assert.equal(btreeRecs.length, 45)
    assert.deepEqual(btreeRecs, sqljsRecs, 'B-tree + WAL + maxCol prefix truncation must match sql.js bit-for-bit')
    assert.equal(btreeRecs[0].project, 'demo-proj')
    assert.equal(btreeRecs[44].ts, (1796000000 + 44 * 60) * 1000)

    // Active rollback journal must throw transaction-in-progress
    const journalPath = bigDbPath + '-journal'
    await fsp.writeFile(journalPath, Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7, 0, 0, 0, 0]))
    await assert.rejects(() => withSqliteBtreeReader(bigDbPath, async () => []), /SQLite transaction in progress/)
    await fsp.rm(journalPath, { force: true })
  } finally {
    bigDb.close()
  }

  // WITHOUT ROWID fallback via antigravity.parseFile()
  const withoutRowidPath = path.join(process.env.AIMON_AGY_ROOT, 'without-rowid.db')
  const wrDb = new DatabaseSync(withoutRowidPath)
  try {
    wrDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB) WITHOUT ROWID;')
    wrDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, genBlob(50, 25, 10, 5, 'wr-0', 'Gemini 4 Neon', 1796005000))
  } finally {
    wrDb.close()
  }
  const wrFallbackTs = (await fsp.stat(withoutRowidPath)).mtimeMs
  assert.equal(await parseFileBtree(withoutRowidPath, wrFallbackTs), null, 'WITHOUT ROWID must return null from B-tree path')
  const wrRecs = await antigravity.parseFile(withoutRowidPath)
  assert.equal(wrRecs.length, 1)
  assert.equal(wrRecs[0].total, 85)

  // 3. Seed Claude, Codex (with rate_limits), and Gemini files
  const claudeFile = path.join(process.env.AIMON_CLAUDE_ROOT, 'proj-a', 'session-1.jsonl')
  await fsp.writeFile(
    claudeFile,
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello world' } }),
      JSON.stringify({ type: 'progress', data: { step: 1, detail: 'no usage here' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-04T01:00:00.000Z',
        sessionId: 'sess-c1',
        cwd: 'E:/work/proj-a',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100 },
        },
      }),
    ].join('\n') + '\n'
  )

  const codexFile = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-perf-1.jsonl')
  const resetEpochSec = Math.floor(Date.now() / 1000) + 3600
  await fsp.writeFile(
    codexFile,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1', model: 'gpt-5-codex', cwd: 'E:/work/cx' } }),
      JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'ignored line without token_count' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-04T01:05:00.000Z',
        payload: {
          type: 'token_count',
          rate_limits: { primary: { window_minutes: 300, used_percent: 42, resets_at: resetEpochSec } },
          info: { total_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 450 } },
        },
      }),
    ].join('\n') + '\n'
  )

  const geminiFile = path.join(process.env.AIMON_GEMINI_ROOT, 'proj-g', 'chats', 'session-1.jsonl')
  await fsp.writeFile(
    geminiFile,
    [
      JSON.stringify({ type: 'user', content: 'hi gemini' }),
      JSON.stringify({
        type: 'gemini',
        id: 'gem-1',
        timestamp: '2026-12-04T01:10:00.000Z',
        model: 'gemini-3.1-pro',
        tokens: { input: 600, output: 100, cached: 200, thoughts: 20, total: 700 },
      }),
    ].join('\n') + '\n'
  )

  // 4. Persistent parse cache round-trip + parity + incremental updates + no-op suppression + pruning
  const cachePath = path.join(root, 'parse-cache.v1.gz')
  const coldStore = new Store({ cachePath })
  await coldStore.scanAllLocal({ fullSignature: false })
  const coldSnap = coldStore.snapshot()
  assert.equal(await coldStore.saveCache(), true)
  assert.ok(codexResetWindows().some((w) => w.label === '5h' && w.usedPercent === 42))

  const warmStore = new Store({ cachePath })
  assert.equal(await warmStore.loadCache(), true)
  const warmChanged = await warmStore.scanAllLocal({ fullSignature: false })
  assert.equal(warmChanged, false, 'unchanged files after cache load must not report changes')
  const warmSnap = warmStore.snapshot()
  assert.equal(warmSnap.totals.all.total, coldSnap.totals.all.total)
  assert.equal(warmSnap.totals.all.cost, coldSnap.totals.all.cost)
  assert.equal(warmStore.files.size, coldStore.files.size)

  // No-op suppression on non-usage JSONL append
  await fsp.appendFile(claudeFile, JSON.stringify({ type: 'user', message: { role: 'user', content: 'follow-up prompt' } }) + '\n')
  assert.equal(await warmStore.ingestFile(claudeFile), false, 'non-usage JSONL append must not trigger update')

  // No-op suppression on non-usage SQLite write
  const noiseDb = new DatabaseSync(bigDbPath)
  try {
    noiseDb.prepare('INSERT INTO noise VALUES (1, ?)').run('non-usage write')
  } finally {
    noiseDb.close()
  }
  assert.equal(await warmStore.ingestFile(bigDbPath), false, 'non-usage SQLite write must not trigger update')

  // Real incremental JSONL append
  await fsp.appendFile(
    claudeFile,
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-12-04T01:20:00.000Z',
      sessionId: 'sess-c1',
      cwd: 'E:/work/proj-a',
      requestId: 'req-2',
      message: {
        id: 'msg-2',
        model: 'claude-opus-5-5',
        usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + '\n'
  )
  assert.equal(await warmStore.ingestFile(claudeFile), true, 'real usage append must trigger update')
  assert.equal(warmStore.snapshot().totals.all.total, coldSnap.totals.all.total + 600)

  // Deleted file pruning across cache reload
  assert.equal(await warmStore.saveCache(), true)
  await fsp.rm(withoutRowidPath, { force: true })
  const prunedStore = new Store({ cachePath })
  assert.equal(await prunedStore.loadCache(), true)
  assert.equal(prunedStore.files.has(withoutRowidPath), true)
  assert.equal(await prunedStore.scanAllLocal({ fullSignature: false }), true, 'deleting a cached file with records must report change')
  assert.equal(prunedStore.files.has(withoutRowidPath), false, 'deleted file must be pruned from store.files')
  assert.equal(prunedStore.snapshot().totals.all.total, coldSnap.totals.all.total + 600 - 85)

  // Corrupt & version-mismatched cache recovery
  await fsp.writeFile(cachePath, Buffer.from('not-gzip-data'))
  const corruptStore = new Store({ cachePath })
  assert.equal(await corruptStore.loadCache(), false, 'corrupt cache must fail safely')
  await fsp.writeFile(cachePath, await gzipAsync(Buffer.from(JSON.stringify({ version: 999, files: [] }))))
  assert.equal(await corruptStore.loadCache(), false, 'wrong cache version must fail safely')

  // 5. Bounded initial readRange & concurrent Codex rollout growth guard
  {
    const raceCodex = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-race-growth.jsonl')
    const mkEv = (tot) =>
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-04T01:30:00.000Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: tot - 10, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0, total_tokens: tot } },
        },
      }) + '\n'
    const line1 = mkEv(100)
    const line2 = mkEv(200)
    const line3 = mkEv(300)
    await fsp.writeFile(raceCodex, line1 + line2 + line3)
    const len1 = Buffer.byteLength(line1)
    const bounded = await readRange(raceCodex, 0, len1)
    assert.equal(bounded.length, len1, 'readRange(start=0) must strictly honor end byte bound')

    // Simulate the file growing from len1 -> full size between stat() and readRange()
    const raceStore = new Store()
    const origStat = fsp.stat
    let spoofed = false
    fsp.stat = async (p, ...rest) => {
      const s = await origStat.call(fsp, p, ...rest)
      if (!spoofed && p === raceCodex) {
        spoofed = true
        return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { size: len1, mtimeMs: s.mtimeMs - 1000 })
      }
      return s
    }
    try {
      await raceStore.ingestFile(raceCodex)
      assert.equal(raceStore.files.get(raceCodex).size, len1)
      assert.equal(raceStore.files.get(raceCodex).records.reduce((n, r) => n + r.total, 0), 100)
    } finally {
      fsp.stat = origStat
    }
    await raceStore.ingestFile(raceCodex)
    assert.equal(
      raceStore.files.get(raceCodex).records.reduce((n, r) => n + r.total, 0),
      300,
      'subsequent ingest must tail remaining bytes without replaying cumulative Codex events'
    )
    await fsp.rm(raceCodex, { force: true })
  }

  // 6. Preserve records when directory traversal fails with EACCES
  {
    const errStore = new Store()
    await errStore.scanAllLocal({ fullSignature: false })
    const beforeClaudeTotal = errStore.snapshot().perCli.claude.total
    assert.ok(beforeClaudeTotal > 0)
    const origReaddir = fsp.readdir
    const blockedDir = path.join(process.env.AIMON_CLAUDE_ROOT, 'proj-a')
    fsp.readdir = async (dir, ...rest) => {
      if (path.resolve(String(dir)).toLowerCase() === path.resolve(blockedDir).toLowerCase()) {
        const e = new Error('permission denied')
        e.code = 'EACCES'
        throw e
      }
      return origReaddir.call(fsp, dir, ...rest)
    }
    try {
      const changedOnErr = await errStore.scanAllLocal({ fullSignature: false })
      assert.equal(changedOnErr, false, 'EACCES during directory walk must not prune existing records')
      assert.equal(errStore.files.has(claudeFile), true, 'existing file under unreadable dir must be preserved')
      assert.equal(errStore.snapshot().perCli.claude.total, beforeClaudeTotal)
    } finally {
      fsp.readdir = origReaddir
    }
  }

  // 7. Native recursive fs.watch live delivery (subdirectory creation + file write, < 3s)
  //    plus zero-readdir hotOnly sweep while watchers are active
  const watchStore = new Store()
  await watchStore.start()
  try {
    const newSubDir = path.join(process.env.AIMON_CLAUDE_ROOT, 'proj-live-sub')
    await fsp.mkdir(newSubDir, { recursive: true })
    const liveClaude = path.join(newSubDir, 'live.jsonl')
    const waitUpdate = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('native fs.watch did not emit update within 3s')), 3000)
      watchStore.on('update', (snap) => {
        if (snap.perCli.claude.total >= 1800 + 600 + 333) {
          clearTimeout(timer)
          resolve(snap)
        }
      })
    })
    await fsp.writeFile(
      liveClaude,
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-04T02:00:00.000Z',
        sessionId: 'sess-live',
        cwd: 'E:/work/proj-live-sub',
        requestId: 'req-live',
        message: {
          id: 'msg-live',
          model: 'claude-opus-5-5',
          usage: { input_tokens: 300, output_tokens: 33, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + '\n'
    )
    await waitUpdate

    // With native watchers active, hotOnly sweeps must not walk watched roots.
    let readdirCalls = 0
    const origReaddirWatch = fsp.readdir
    fsp.readdir = async (...args) => {
      readdirCalls++
      return origReaddirWatch.apply(fsp, args)
    }
    try {
      await watchStore.scanAllLocal({ fullSignature: false, honorCooldown: true, hotOnly: true })
      assert.equal(readdirCalls, 0, 'hotOnly sweep with active watchers must skip directory readdir')
    } finally {
      fsp.readdir = origReaddirWatch
    }
  } finally {
    await watchStore.stop()
  }

  // 8. Incremental AGY B-tree + WAL tailing: no-op returns prevRecords ref,
  //    appended generation resolves step timestamp via reverse scan bit-for-bit
  {
    const incState = {}
    const fb = (await fsp.stat(bigDbPath)).mtimeMs
    const initial = await parseFileBtree(bigDbPath, fb, { prevRecords: [], state: incState })
    assert.equal(initial.length, 45)
    assert.equal(incState.agyLastIdx, 44)

    const incDb = new DatabaseSync(bigDbPath)
    try {
      incDb.prepare('INSERT INTO noise VALUES (2, ?)').run('another-noop')
      const afterNoop = await parseFileBtree(bigDbPath, fb, { prevRecords: initial, state: incState })
      assert.equal(afterNoop, initial, 'incremental B-tree parse with no new gen_metadata must return prevRecords ref')

      const nextTs = 1796009999
      incDb.prepare('INSERT INTO steps VALUES (?, 15, 0, ?, ?, ?)').run(45, 'inc-note', stepMeta(nextTs, 'resp-45'), Buffer.from('small'))
      incDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(45, genBlob(777, 88, 999, 11, 'resp-45'))
      const afterAppend = await parseFileBtree(bigDbPath, fb, { prevRecords: initial, state: incState })
      const sqljsParity = await parseFileSqlJs(bigDbPath, fb)
      assert.equal(afterAppend.length, 46)
      assert.equal(incState.agyLastIdx, 45)
      assert.deepEqual(afterAppend, sqljsParity, 'incremental AGY append must match sql.js bit-for-bit')
    } finally {
      incDb.close()
    }
  }

  // 9. Chunked (>1 MiB) JSONL ingestion parity & incomplete-tail preservation
  {
    const bigJsonl = path.join(process.env.AIMON_CLAUDE_ROOT, 'proj-a', 'chunked-big.jsonl')
    const padLine = JSON.stringify({ type: 'progress', pad: 'x'.repeat(8192) }) + '\n'
    const usageLine1 =
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-04T03:00:00.000Z',
        sessionId: 'sess-chunk',
        cwd: 'E:/work/proj-a',
        requestId: 'req-ch1',
        message: { id: 'msg-ch1', model: 'claude-opus-5-5', usage: { input_tokens: 111, output_tokens: 22, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }) + '\n'
    const usageLine2 =
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-04T03:01:00.000Z',
        sessionId: 'sess-chunk',
        cwd: 'E:/work/proj-a',
        requestId: 'req-ch2',
        message: { id: 'msg-ch2', model: 'claude-opus-5-5', usage: { input_tokens: 333, output_tokens: 44, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }) + '\n'
    // >1.5 MiB total with usage lines straddling multiple 1 MiB chunk boundaries
    await fsp.writeFile(bigJsonl, padLine.repeat(100) + usageLine1 + padLine.repeat(100) + usageLine2.slice(0, -10))
    const chStore = new Store()
    assert.equal(await chStore.ingestFile(bigJsonl), true)
    assert.equal(chStore.files.get(bigJsonl).records.length, 1)
    assert.equal(chStore.files.get(bigJsonl).records[0].total, 133)
    await fsp.appendFile(bigJsonl, usageLine2.slice(-10))
    assert.equal(await chStore.ingestFile(bigJsonl), true)
    assert.equal(chStore.files.get(bigJsonl).records.length, 2)
    assert.equal(chStore.files.get(bigJsonl).records[1].total, 377)
    await fsp.rm(bigJsonl, { force: true })
  }

  console.log('B-tree/WAL incremental & overflow parity, streaming v4 cache, chunked JSONL, zero-readdir hot sweep & native recursive watch: ok')
} finally {
  await fsp.rm(root, { recursive: true, force: true })
}
