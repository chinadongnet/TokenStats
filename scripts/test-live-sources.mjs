import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tokenstats-live-'))
for (const cli of ['CLAUDE', 'CODEX', 'GEMINI', 'AGY', 'CURSOR']) process.env[`AIMON_${cli}_ROOT`] = path.join(root, cli)
process.env.AIMON_AGY_DESKTOP_ROOT = path.join(root, 'AGY_DESKTOP')
process.env.AIMON_CODEX_LOG_ROOT = ''
process.env.AIMON_CONFIG = path.join(root, 'config.json')
await fsp.writeFile(process.env.AIMON_CONFIG, '{}')
const { Store, SWEEP_MS } = await import('../src/main/core/store.js')
const { applyWal } = await import('../src/main/core/sqliteSnapshot.js')
const { antigravity } = await import('../src/main/core/parsers/antigravity.js')
const { parseUsageCsv, cursor, configureCursorArchive } = await import('../src/main/core/parsers/cursor.js')
const { UsageDb } = await import('../src/main/core/db.js')
const { costFor } = await import('../src/main/core/pricing.js')
const { parseAgyQuota, supportsAgyQuotaJson } = await import('../src/main/core/agyLimits.js')
const store = new Store()
let sqlite
const originalFetch = globalThis.fetch
const originalTz = process.env.TZ
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const varint = (n) => {
  const out = []
  do { const b = n & 127; n = Math.floor(n / 128); out.push(b | (n ? 128 : 0)) } while (n)
  return Buffer.from(out)
}
const field = (n, value) => typeof value === 'number'
  ? Buffer.concat([varint(n * 8), varint(value)])
  : Buffer.concat([varint(n * 8 + 2), varint(value.length), value])
const usage = (tokens, legacyTimestamp = true) => field(1, Buffer.concat([
  field(4, Buffer.concat([field(2, tokens), field(3, 10), field(5, 20), field(9, 8), field(11, Buffer.from(`response-${tokens}`))])),
  ...(legacyTimestamp ? [field(9, field(4, field(1, 1791939600)))] : []), field(21, Buffer.from('Gemini live test')),
]))

try {
  await fsp.mkdir(process.env.AIMON_CODEX_ROOT)
  await fsp.mkdir(process.env.AIMON_AGY_ROOT)
  await fsp.mkdir(process.env.AIMON_AGY_DESKTOP_ROOT)
  const file = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-test.jsonl')
  const event = (total) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: {
    type: 'token_count', info: { total_token_usage: { input_tokens: total - 10, output_tokens: 10, total_tokens: total } },
  } }) + '\n'
  const context = Buffer.from(JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-live', cwd: 'D:/中文' } }) + '\n')
  const split = context.indexOf(Buffer.from('中')) + 1
  await fsp.writeFile(file, context.subarray(0, split))
  await store.ingestFile(file)
  assert.equal(store.files.get(file).records.length, 0)
  await fsp.appendFile(file, context.subarray(split))
  await store.ingestFile(file)
  assert.equal(store.files.get(file).state.cwd, 'D:/中文')
  const row = event(100)
  await fsp.appendFile(file, row.slice(0, -12))
  await store.ingestFile(file)
  assert.equal(store.files.get(file).records.length, 0)
  await fsp.appendFile(file, row.slice(-12))
  await Promise.all(Array.from({ length: 20 }, () => store.ingestFile(file)))
  assert.equal(store.files.get(file).records.length, 1)
  assert.equal(store.files.get(file).records[0].total, 100)
  await fsp.writeFile(file, event(50))
  await store.ingestFile(file)
  assert.equal(store.files.get(file).records[0].total, 50)

  const agyFile = path.join(process.env.AIMON_AGY_ROOT, 'live.db')
  sqlite = new DatabaseSync(agyFile)
  sqlite.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB); PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;')
  sqlite.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, usage(100))
  const before = await fsp.stat(agyFile)
  assert.equal((await antigravity.parseFile(agyFile))[0].total, 130)
  await store.ingestFile(agyFile)
  const dbBytes = await fsp.readFile(agyFile)
  const walBytes = await fsp.readFile(agyFile + '-wal')
  const corrupt = Buffer.from(walBytes)
  corrupt[corrupt.length - 1] ^= 1
  assert.deepEqual(applyWal(dbBytes, corrupt), dbBytes, 'corrupt transaction must not be applied')
  assert.deepEqual(applyWal(dbBytes, walBytes.subarray(0, walBytes.length - 7)), dbBytes, 'partial frame must not be applied')
  sqlite.prepare('INSERT INTO steps VALUES (?, 15, ?)').run(0, field(8, field(1, 1791939600)))
  sqlite.prepare('INSERT INTO steps VALUES (?, 15, ?)').run(1, Buffer.concat([field(8, field(1, 1791853200)), field(9, field(11, Buffer.from('response-200')))]))
  sqlite.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, usage(200, false))
  assert.equal((await fsp.stat(agyFile)).mtimeMs, before.mtimeMs)
  assert.equal(await store.ingestFile(agyFile), true, 'WAL-only commit must refresh AGY')
  assert.equal(store.files.get(agyFile).records.length, 2)
  assert.equal(store.files.get(agyFile).records[1].ts, 1791853200000, 'new AGY timestamps come from model steps, not refresh time')
  const r = store.files.get(agyFile).records[0]
  assert.equal(r.reasoning, 8)
  assert.equal(costFor(r), (100 * 0.3 + 10 * 2.5 + 20 * 0.03) / 1e6, 'thinking is already included in output and must not be billed twice')
  store.seedHistory('agy', [
    { hour: 1700000000000, cli: 'agy', model: 'archived', total: 500, input: 500, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 },
    { hour: 1791856800000, cli: 'agy', model: 'overlap', total: 999 },
  ])
  assert.equal(store.dedupedRecords().filter((r) => r.model === 'archived').length, 1)
  assert.equal(store.dedupedRecords().filter((r) => r.model === 'overlap').length, 0)

  // A real timer, with filesystem notifications disabled, tests the fallback
  // that Windows open-file writers need rather than directly invoking scan.
  await store.start()
  for (const watcher of store.watchers) await watcher.close()
  store.watchers = []
  const oldStat = await fsp.stat(file)
  const started = Date.now()
  await fsp.appendFile(file, event(250))
  await fsp.utimes(file, oldStat.atime, oldStat.mtime)
  sqlite.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, usage(300))
  while (Date.now() - started < 12000) {
    if (store.files.get(file).records.length === 2 && store.files.get(agyFile).records.length === 3) break
    await wait(100)
  }
  assert.equal(store.files.get(file).records.reduce((n, r) => n + r.total, 0), 250)
  assert.equal(store.files.get(agyFile).records.length, 3)
  assert.ok(Date.now() - started < 12000)
  assert.ok(SWEEP_MS < 30000)
  const { readSqliteSnapshot } = await import('../src/main/core/sqliteSnapshot.js')
  const duplicate = path.join(process.env.AIMON_AGY_ROOT, 'copied-session.db')
  await fsp.writeFile(duplicate, await readSqliteSnapshot(agyFile))
  await store.ingestFile(duplicate)
  assert.equal(store.dedupedRecords().filter((r) => r.cli === 'agy' && r.sessionId !== 'archived').length, 3, 'copied/resumed generations must be deduplicated by response ID')
  store.seedHistory('agy', [
    { hour: 1700000000000, cli: 'agy', model: 'archived', total: 500, input: 500, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 },
    { hour: 1791680400000, cli: 'agy', model: 'Gemini live test', total: 300, input: 300, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 },
    { hour: 1791766800000, cli: 'agy', model: 'archived-cli-between-roots', total: 700, input: 700, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0 },
    { hour: 1791856800000, cli: 'agy', model: 'overlap', total: 999 },
  ])
  const desktopAgyFile = path.join(process.env.AIMON_AGY_DESKTOP_ROOT, 'desktop-session.db')
  const desktopDb = new DatabaseSync(desktopAgyFile)
  desktopDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);')
  desktopDb.prepare('INSERT INTO steps VALUES (?, 15, ?)').run(0, Buffer.concat([field(8, field(1, 1791680400)), field(9, field(11, Buffer.from('response-400')))]))
  desktopDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, usage(400, false))
  desktopDb.close()
  await store.scanAllLocal()
  assert.equal(store.dedupedRecords().filter((r) => r.cli === 'agy' && r.sessionId !== 'archived').length, 4, 'desktop AGY conversations root must be scanned alongside CLI root')
  assert.equal(store.dedupedRecords().filter((r) => r.model === 'archived-cli-between-roots').length, 1, 'older desktop records must not erase archived CLI hours before the CLI root cutoff')
  assert.equal(store.dedupedRecords().filter((r) => r.model === 'overlap').length, 0, 'hours after all active AGY roots have on-disk history remain authoritative')
  const agyTotalBeforeReingest = store.dedupedRecords().filter((r) => r.cli === 'agy').reduce((n, r) => n + r.total, 0)
  const reingestDb = await new UsageDb({ dbPath: path.join(root, 'agy-reingest.sqlite') }).open()
  reingestDb.ingest(store.dedupedRecords())
  store.seedHistory('agy', reingestDb.agyHistory())
  assert.equal(store.dedupedRecords().filter((r) => r.cli === 'agy').reduce((n, r) => n + r.total, 0), agyTotalBeforeReingest, 're-seeding from per-root history must not double-count live desktop hours before the CLI cutoff')
  const sharedDesktopCopy = path.join(process.env.AIMON_AGY_DESKTOP_ROOT, 'shared-session.db')
  await fsp.writeFile(sharedDesktopCopy, await readSqliteSnapshot(agyFile))
  await store.ingestFile(sharedDesktopCopy)
  reingestDb.ingest(store.dedupedRecords())
  store.seedHistory('agy', reingestDb.agyHistory())
  sqlite.close()
  sqlite = null
  await fsp.rm(agyFile, { force: true })
  await store.ingestFile(agyFile)
  await fsp.rm(duplicate, { force: true })
  await store.ingestFile(duplicate)
  assert.equal(store.dedupedRecords().filter((r) => r.cli === 'agy').reduce((n, r) => n + r.total, 0), agyTotalBeforeReingest, 'removing the winning CLI copy of a shared conversation must not double-count the surviving desktop copy')
  await fsp.rm(sharedDesktopCopy, { force: true })
  await store.ingestFile(sharedDesktopCopy)
  await fsp.rm(desktopAgyFile, { force: true })
  await store.ingestFile(desktopAgyFile)
  assert.equal(store.dedupedRecords().filter((r) => r.cli === 'agy').reduce((n, r) => n + r.total, 0), agyTotalBeforeReingest, 'pruning all desktop conversations must preserve archived desktop usage')
  console.log(`Codex + AGY live fallback: ${Date.now() - started}ms (notifications disabled)`)
  await store.stop()

  const observedAt = Date.now()
  assert.equal(supportsAgyQuotaJson('1.3.5'), true)
  assert.equal(supportsAgyQuotaJson('1.1.4'), false, 'old versions must not interpret /usage as an AI prompt')
  const reset = new Date(observedAt + 3600000).toISOString()
  const quota = parseAgyQuota({ command: { data: { groups: [{ buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: reset },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.93, reset_time: reset },
    { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.1, reset_time: reset },
  ] }] } } }, observedAt)
  assert.deepEqual(quota.map((w) => [w.label, Math.round(w.usedPercent)]), [['5h', 7], ['weekly', 50]])
  assert.deepEqual(parseAgyQuota({ quota: { 'gemini-weekly': { remaining_fraction: 0.1, reset_time: '2026-09-14T00:00:00Z' } } }, observedAt), [], 'expired quota must never appear live')

  const csv = '\uFEFFDate,Kind,Model,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output Tokens,Total Tokens\r\n'
    + '2026-10-14T01:00:00Z,API Key,claude-opus-5-5-medium,5,10,20,30,\r\n'
    + '2026-10-14T01:00:00Z,Included,claude-opus-5-5-medium,5,10,20,30,65\r\n'
  const parsed = parseUsageCsv(csv)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].model, 'claude-opus-5-5-medium')
  assert.equal(parsed[0].total, 65)
  assert.notEqual(parsed[0].dedupKey, parsed[1].dedupKey)
  assert.throws(() => parseUsageCsv('wrong,columns\nx,y'), /columns/)

  const tempDb = await new UsageDb({ dbPath: path.join(root, 'usage.sqlite') }).open()
  assert.equal(tempDb.markMigration('agy-output-cost-and-response-id-v1'), true)
  assert.equal(tempDb.markMigration('agy-output-cost-and-response-id-v1'), false)
  const historical = { ...parsed[0], ts: Date.now() - 10 * 86400000, turns: 8 }
  tempDb.ingest([historical])
  const seed = tempDb.listCursorUsage('test-user')
  assert.equal(seed[0].total, 65)
  assert.equal(seed[0].turns, 8)
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const token = `${enc({ alg: 'none' })}.${enc({ sub: 'test-user', exp: 4102444800 })}.sig`
  const cursorFile = path.join(root, 'state.vscdb')
  await fsp.writeFile(cursorFile, 'cursorAuth/accessToken\0' + token)
  let calls = 0
  globalThis.fetch = async (url) => {
    calls++
    if (url.includes('usage-summary')) return new Response('{}')
    assert.ok(Number(new URL(url).searchParams.get('startDate')) > 0, 'archive enables incremental export')
    return new Response(csv)
  }
  configureCursorArchive({ load: (user) => tempDb.listCursorUsage(user), save: (user, rows) => tempDb.saveCursorUsage(user, rows) })
  const [a, b] = await Promise.all([cursor.parseFile(cursorFile), cursor.parseFile(cursorFile)])
  assert.equal(calls, 2, 'overlapping calls share usage + summary requests')
  assert.equal(a, b)
  assert.equal(a.length, 3)
  assert.equal(tempDb.listCursorUsage('test-user').length, 3)
  assert.equal(tempDb.listCursorUsage('another-user').length, 0)
  tempDb.ingest(a)
  assert.equal(tempDb.hourlySince(0).reduce((n, r) => n + r.total, 0), 195)
  configureCursorArchive({ load: (user) => tempDb.listCursorUsage(user) })
  globalThis.fetch = async () => new Response('', { status: 429 })
  assert.equal((await cursor.parseFile(cursorFile)).length, 3, 'rate limits must retain archived history')

  // Local CLI anti-deletion archiving (Claude Code, Codex, Gemini):
  // partial-hour deletion, live same-run deletion without restart, resumed-session
  // dedup, multi-model Codex growth + deletion, persistence across restart,
  // cloud-only backfilled row preservation, and LiteLLM pendingPruneClis queue.
  const archDbPath = path.join(root, 'arch.sqlite')
  const { ARCHIVED_LOCAL_CLIS } = await import('../src/main/core/db.js')
  const { performSync } = await import('../src/main/core/cloudSync.js')
  const claudeProj = path.join(process.env.AIMON_CLAUDE_ROOT, 'proj-a')
  const geminiChats = path.join(process.env.AIMON_GEMINI_ROOT, 'proj-g', 'chats')
  await fsp.mkdir(claudeProj, { recursive: true })
  await fsp.mkdir(geminiChats, { recursive: true })
  // Clean existing codex test file from earlier section
  await fsp.rm(file, { force: true })

  const claudeLine = (ts, msgId, reqId, input, output, model = 'claude-opus-5') =>
    JSON.stringify({
      type: 'assistant',
      timestamp: ts,
      requestId: reqId,
      sessionId: msgId,
      cwd: 'D:/proj-a',
      message: { id: msgId, model, usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
    }) + '\n'
  const cOld = path.join(claudeProj, 'sess-old.jsonl')
  const cHourA = path.join(claudeProj, 'sess-a.jsonl')
  const cHourB = path.join(claudeProj, 'sess-b.jsonl')
  const cResume = path.join(claudeProj, 'sess-b-resumed.jsonl')
  await fsp.writeFile(cOld, claudeLine('2026-09-01T08:10:00Z', 'm-old', 'r-old', 100, 50))
  await fsp.writeFile(
    cHourA,
    claudeLine('2026-09-12T15:05:00Z', 'm-a1', 'r-a1', 600, 400) +
      claudeLine('2026-09-12T15:05:00Z', 'm-a1', 'r-a1', 600, 400) // duplicate content block
  )
  await fsp.writeFile(cHourB, claudeLine('2026-09-12T15:20:00Z', 'm-b1', 'r-b1', 300, 200))
  await fsp.writeFile(cResume, claudeLine('2026-09-12T15:20:00Z', 'm-b1', 'r-b1', 300, 200)) // resumed copy

  const gSess = path.join(geminiChats, 'session-2026-09-12.jsonl')
  await fsp.writeFile(
    gSess,
    JSON.stringify({
      id: 'g-msg-1',
      type: 'gemini',
      timestamp: '2026-09-12T15:10:00Z',
      model: 'gemini-3-pro',
      tokens: { input: 200, output: 100, cached: 0, thoughts: 0, total: 300 },
    }) + '\n'
  )

  const cxMeta = (id, model) =>
    JSON.stringify({ type: 'session_meta', payload: { id, model, cwd: 'D:/proj-x' } }) + '\n'
  const cxTurn = (ts, total, input = total - 20, output = 20) =>
    JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output, total_tokens: total } } },
    }) + '\n'
  const cxCtx = (model) => JSON.stringify({ type: 'turn_context', payload: { model, cwd: 'D:/proj-x' } }) + '\n'
  const cxFileA = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-a.jsonl')
  const cxFileB = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-b.jsonl')
  await fsp.writeFile(cxFileA, cxMeta('cx-u1', 'gpt-5') + cxTurn('2026-09-12T15:05:00Z', 200))
  await fsp.writeFile(cxFileB, cxMeta('cx-u2', 'gpt-5') + cxTurn('2026-09-12T15:15:00Z', 400))

  const archDb1 = await new UsageDb({ dbPath: archDbPath }).open()
  const archStore1 = new Store()
  for (const cli of ARCHIVED_LOCAL_CLIS) archStore1.seedHistory(cli, archDb1.cliHistory(cli))
  await archStore1.scanAllLocal()
  const expectedClaudeTotal = 150 + 1000 + 500
  const expectedClaudeCost = costFor({ cli: 'claude', model: 'claude-opus-5', input: 1000, output: 650, cacheRead: 0, cacheCreate: 0, reasoning: 0 })
  assert.equal(archStore1.dedupedRecords().filter((r) => r.cli === 'claude').reduce((n, r) => n + r.total, 0), expectedClaudeTotal)
  archDb1.ingest(archStore1.dedupedRecords())

  // Same-run growth + brand-new Claude session, then live deletion WITHOUT restart!
  const cLiveNew = path.join(claudeProj, 'sess-live-new.jsonl')
  await fsp.writeFile(cLiveNew, claudeLine('2026-09-12T15:40:00Z', 'm-new', 'r-new', 120, 80))
  await archStore1.ingestFile(cLiveNew)
  await fsp.appendFile(cxFileA, cxCtx('gpt-5-codex') + cxTurn('2026-09-12T15:30:00Z', 500, 440, 60))
  await archStore1.ingestFile(cxFileA)

  // Delete cHourA (mid-hour partial delete while cOld < cHourA and cHourB still exist),
  // cHourB (resumed copy cResume still exists -> must NOT double-count!),
  // cLiveNew (created & deleted in same run before restart), gSess, and cxFileA (grew 200 -> 500 across 2 models!)
  await fsp.rm(cHourA, { force: true })
  await fsp.rm(cHourB, { force: true })
  await fsp.rm(cLiveNew, { force: true })
  await fsp.rm(gSess, { force: true })
  await fsp.rm(cxFileA, { force: true })
  await archStore1.scanAllLocal()

  const claudeAfterLiveDel = archStore1.dedupedRecords().filter((r) => r.cli === 'claude')
  assert.equal(claudeAfterLiveDel.reduce((n, r) => n + r.total, 0), expectedClaudeTotal + 200, 'same-run & partial-hour Claude deletions must be preserved without double-counting resumed copy')
  const expectedClaudeCostAfter = expectedClaudeCost + costFor({ cli: 'claude', model: 'claude-opus-5', input: 120, output: 80, cacheRead: 0, cacheCreate: 0, reasoning: 0 })
  assert.ok(Math.abs(claudeAfterLiveDel.reduce((n, r) => n + costFor(r), 0) - expectedClaudeCostAfter) < 1e-9, 'partial-hour Claude cost must not double-bill')
  assert.equal(archStore1.dedupedRecords().filter((r) => r.cli === 'gemini').reduce((n, r) => n + r.total, 0), 300, 'deleted Gemini session must be preserved')
  assert.equal(archStore1.dedupedRecords().filter((r) => r.cli === 'codex').reduce((n, r) => n + r.total, 0), 900, 'deleted multi-model Codex session (500) + live sibling (400) must equal 900')
  archDb1.ingest(archStore1.dedupedRecords())

  // Simulate full restart after deleting ALL remaining local files
  await fsp.rm(cOld, { force: true })
  await fsp.rm(cResume, { force: true })
  await fsp.rm(cxFileB, { force: true })
  const archDb2 = await new UsageDb({ dbPath: archDbPath }).open()
  const archStore2 = new Store()
  for (const cli of ARCHIVED_LOCAL_CLIS) archStore2.seedHistory(cli, archDb2.cliHistory(cli))
  await archStore2.scanAllLocal()
  assert.equal(archStore2.dedupedRecords().filter((r) => r.cli === 'claude').reduce((n, r) => n + r.total, 0), expectedClaudeTotal + 200, 'Claude history must survive full restart after all files removed')
  assert.equal(archStore2.dedupedRecords().filter((r) => r.cli === 'gemini').reduce((n, r) => n + r.total, 0), 300, 'Gemini history must survive full restart')
  assert.equal(archStore2.dedupedRecords().filter((r) => r.cli === 'codex').reduce((n, r) => n + r.total, 0), 900, 'Codex history must survive full restart')

  // Cloud-only backfilled row on curDev stays visible in cloud_usage_hourly across saveCloudAccountSync + local ingest
  const backfilledHour = Date.parse('2026-08-01T10:00:00Z')
  archDb2.ingest(archStore2.dedupedRecords())
  archDb2.saveCloudAccountSync(
    {
      currentKeyId: 'self-key',
      devices: [{ id: 'self-key', name: 'CDH-3090', lastSyncAt: Date.now(), revoked: false, isCurrent: true }],
      snapshots: [],
      hours: [
        { keyId: 'self-key', hour: backfilledHour, cli: 'claude', model: 'claude-opus-5', input: 500, output: 500, total: 1000, cost: 45, turns: 4 },
      ],
    },
    { authoritativeLocal: true }
  )
  archDb2.ingest(archStore2.dedupedRecords())
  const claudeCloudTotal = archDb2.cloudOverview('account').totals.all.total
  assert.equal(claudeCloudTotal, expectedClaudeTotal + 200 + 300 + 900 + 1000, 'cloud-only backfilled history must stay intact across local ingests')

  // LiteLLM Settings mutation queues pendingPruneClis, transmits it on batch 0 with replaceFrom: 0, and clears after success
  const prov = archDb2.upsertLitellmProvider({ name: 'P', baseUrl: 'https://p.example.com', apiKey: 'k' })
  archDb2.saveCloudSync({ endpoint: 'https://token.chinadong.net', apiKey: 'tsk_test1234567890', enabled: true, syncMinutes: 60 })
  archDb2.updateCloudSyncState({ fullResync: false, lastSyncAt: Date.now() })
  archDb2.saveModelSetting({ providerId: prov.id, model: 'gpt-4o', visible: false, displayName: null })
  assert.deepEqual(archDb2.getCloudSync().pendingPruneClis, [`litellm:${prov.id}`])
  let capturedBody = null
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body)
    return new Response(JSON.stringify({ ok: true, accepted: capturedBody.hours.length }))
  }
  const syncRes = await performSync({ db: archDb2, store: archStore2, liveByCli: {}, appVersion: '0.2.55' })
  assert.equal(syncRes.ok, true)
  assert.equal(capturedBody.replaceFrom, 0)
  assert.deepEqual(capturedBody.pruneClis, [`litellm:${prov.id}`])
  assert.deepEqual(archDb2.getCloudSync().pendingPruneClis, [])

  // Cross-timezone / DST offline deletion with restored parse cache:
  // Reconcile already-archived session & dedupKey parts before rebucketing
  // deleted cached files so fractional-hour timezone shifts (e.g. UTC ->
  // Asia/Kolkata +05:30, Asia/Kathmandu +05:45) and DST fall-back never double-
  // count, stale caches never shrink fresher DB history, and multi-hour parts
  // + sibling sessions survive intact.
  const tzDbPath = path.join(root, 'tz-arch.sqlite')
  const tzCachePath = path.join(root, 'tz-parse-cache.gz')
  const cxTzSingle = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-tz-single.jsonl')
  const cxTzSib = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-tz-sib.jsonl')
  const cxTzMulti = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-tz-multi.jsonl')
  const cxTzStale = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-tz-stale.jsonl')
  const cxTzFresh = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-tz-fresh.jsonl')
  const claudeTz = path.join(claudeProj, 'sess-tz-claude.jsonl')

  process.env.TZ = 'UTC'
  await fsp.writeFile(cxTzSingle, cxMeta('cx-tz-1', 'gpt-5') + cxTurn('2026-09-12T15:40:00Z', 100))
  await fsp.writeFile(cxTzSib, cxMeta('cx-tz-sib', 'gpt-5') + cxTurn('2026-09-12T15:10:00Z', 200))
  await fsp.writeFile(
    cxTzMulti,
    cxMeta('cx-tz-multi', 'gpt-5-codex') +
      cxTurn('2026-09-12T15:10:00Z', 100) +
      cxTurn('2026-09-12T15:40:00Z', 250) +
      cxTurn('2026-09-12T16:10:00Z', 450) +
      cxTurn('2026-09-12T18:40:00Z', 750)
  )
  await fsp.writeFile(cxTzStale, cxMeta('cx-tz-stale', 'gpt-5-mini') + cxTurn('2026-09-12T15:40:00Z', 100))
  await fsp.writeFile(cxTzFresh, cxMeta('cx-tz-fresh', 'gpt-5-nano') + cxTurn('2026-09-12T15:40:00Z', 100))
  await fsp.writeFile(claudeTz, claudeLine('2026-09-12T15:40:00Z', 'm-tz-1', 'r-tz-1', 60, 40))

  const tzDb1 = await new UsageDb({ dbPath: tzDbPath }).open()
  const tzStore1 = new Store({ cachePath: tzCachePath })
  for (const cli of ARCHIVED_LOCAL_CLIS) tzStore1.seedHistory(cli, tzDb1.cliHistory(cli))
  await tzStore1.scanAllLocal()
  // Delete sibling during UTC run so it lives ONLY in DB history (not parse cache)
  await fsp.rm(cxTzSib, { force: true })
  await tzStore1.scanAllLocal()
  // Persist DB before cxTzFresh grows (DB has 100 for cxTzFresh)
  tzDb1.ingest(tzStore1.dedupedRecords())
  // Grow cxTzFresh and save parse cache BEFORE cxTzStale grows (cache has 150 fresh, 100 stale)
  await fsp.appendFile(cxTzFresh, cxTurn('2026-09-12T15:50:00Z', 150))
  await tzStore1.ingestFile(cxTzFresh)
  tzStore1._cacheDirty = true
  await tzStore1.saveCache()
  // Now grow cxTzStale and persist ONLY to DB (DB has 150 stale, while cache still has 100)
  await fsp.appendFile(cxTzStale, cxTurn('2026-09-12T15:50:00Z', 150))
  await tzStore1.ingestFile(cxTzStale)
  // Keep DB at 100 for cxTzFresh so we verify fresher cache (150) wins too
  const tz1Recs = tzStore1.dedupedRecords().filter((r) => !(r.model === 'gpt-5-nano' && r.ts === Date.parse('2026-09-12T15:50:00Z')))
  tzDb1.ingest(tz1Recs)
  tzDb1.close()

  // Delete all files while app is stopped, then restart in Asia/Kolkata (+05:30)
  for (const p of [cxTzSingle, cxTzMulti, cxTzStale, cxTzFresh, claudeTz]) {
    await fsp.rm(p, { force: true })
  }
  process.env.TZ = 'Asia/Kolkata'
  const tzDb2 = await new UsageDb({ dbPath: tzDbPath }).open()
  const tzStore2 = new Store({ cachePath: tzCachePath })
  assert.equal(await tzStore2.loadCache(), true)
  for (const cli of ARCHIVED_LOCAL_CLIS) tzStore2.seedHistory(cli, tzDb2.cliHistory(cli))
  await tzStore2.scanAllLocal()

  const tzRecs2 = tzStore2.dedupedRecords()
  const sumModel = (cli, model) => tzRecs2.filter((r) => r.cli === cli && r.model === model).reduce((n, r) => n + r.total, 0)
  assert.equal(sumModel('codex', 'gpt-5'), 300, 'UTC->IST offline delete must reconcile cx-tz-1 (100) without duplicating and preserve sibling cx-tz-sib (200)')
  const gpt5Hours = tzRecs2.filter((r) => r.cli === 'codex' && r.model === 'gpt-5').map((r) => [r.hour, r.total]).sort((a, b) => a[0] - b[0])
  assert.deepEqual(gpt5Hours, [
    [Date.parse('2026-09-12T15:00:00Z'), 200],
    [Date.parse('2026-09-12T15:30:00Z'), 100],
  ])
  assert.equal(sumModel('codex', 'gpt-5-codex'), 750, 'multi-hour spanning session must retain all parts without double-counting after UTC->IST shift')
  const multiHours = tzRecs2.filter((r) => r.cli === 'codex' && r.model === 'gpt-5-codex').map((r) => [r.hour, r.total]).sort((a, b) => a[0] - b[0])
  assert.deepEqual(multiHours, [
    [Date.parse('2026-09-12T14:30:00Z'), 100],
    [Date.parse('2026-09-12T15:30:00Z'), 350],
    [Date.parse('2026-09-12T18:30:00Z'), 300],
  ])
  assert.equal(sumModel('codex', 'gpt-5-mini'), 150, 'stale parse cache must keep fresher archived DB total (150) without shrinking or inflating')
  assert.equal(sumModel('codex', 'gpt-5-nano'), 150, 'fresher parse cache must replace stale DB total (100 -> 150) at new IST bucket')
  assert.equal(sumModel('claude', 'claude-opus-5'), 100, 'Claude per-message dedupKey must move cleanly to new IST bucket')
  const claudeHistRows = tzStore2.history.get('claude')
  assert.equal(claudeHistRows.length, 1, 'Claude history must not retain duplicate old-TZ row after move')
  assert.equal(claudeHistRows[0].hour, Date.parse('2026-09-12T15:30:00Z'))

  // Persist IST ingest and verify no inflation across a subsequent restart (even back in UTC)
  tzDb2.ingest(tzRecs2)
  assert.equal(tzDb2.hourlySince(0).filter((r) => r.cli === 'codex').reduce((n, r) => n + r.total, 0), 1350)
  tzDb2.close()
  process.env.TZ = 'UTC'
  const tzDb3 = await new UsageDb({ dbPath: tzDbPath }).open()
  const tzStore3 = new Store({ cachePath: tzCachePath })
  assert.equal(await tzStore3.loadCache(), true) // simulate crash before cache flush in IST!
  for (const cli of ARCHIVED_LOCAL_CLIS) tzStore3.seedHistory(cli, tzDb3.cliHistory(cli))
  await tzStore3.scanAllLocal()
  assert.equal(
    tzStore3.dedupedRecords().filter((r) => r.cli === 'codex').reduce((n, r) => n + r.total, 0),
    1350,
    'restarting back in UTC with unflushed parse cache must stay at 1350 (no inflation)'
  )
  tzDb3.close()

  // Legacy rooted history without minTs/maxTs + disjoint multi-hour part sharing sessionId
  process.env.TZ = 'Asia/Kolkata'
  const legacyStore = new Store()
  legacyStore.seedHistory('codex', [
    {
      hour: Date.parse('2026-09-12T10:00:00Z'),
      cli: 'codex',
      root: process.env.AIMON_CODEX_ROOT,
      model: 'gpt-5',
      input: 280,
      output: 20,
      cacheRead: 0,
      cacheCreate: 0,
      reasoning: 0,
      total: 300,
      turns: 1,
      parts: [{ dedupKey: 'session:codex:cx-leg', input: 280, output: 20, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 300, turns: 1 }],
    },
    {
      hour: Date.parse('2026-09-12T15:00:00Z'),
      cli: 'codex',
      root: process.env.AIMON_CODEX_ROOT,
      model: 'gpt-5',
      input: 80,
      output: 20,
      cacheRead: 0,
      cacheCreate: 0,
      reasoning: 0,
      total: 100,
      turns: 1,
      parts: [{ dedupKey: 'session:codex:cx-leg', input: 80, output: 20, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 100, turns: 1 }],
    },
  ])
  const legFile = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-leg.jsonl')
  const codexParser = legacyStore.parserFor(legFile)
  legacyStore._archiveDeletedEntry(legFile, {
    parser: codexParser,
    fromCache: true,
    records: [{ cli: 'codex', ts: Date.parse('2026-09-12T15:40:00Z'), model: 'gpt-5', sessionId: 'cx-leg', input: 80, output: 20, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 100, turns: 1 }],
  })
  assert.deepEqual(
    legacyStore.dedupedRecords().map((r) => [r.hour, r.total]).sort((a, b) => a[0] - b[0]),
    [
      [Date.parse('2026-09-12T10:00:00Z'), 300],
      [Date.parse('2026-09-12T15:30:00Z'), 100],
    ],
    'legacy history without minTs/maxTs must reconcile overlapping hour while keeping disjoint multi-hour part'
  )

  // Legacy unrooted fallback row (first upgrade) + cached delete across fractional TZ shift
  const unrootedStore = new Store()
  unrootedStore.seedHistory('codex', [
    {
      hour: Date.parse('2026-09-12T15:00:00Z'),
      cli: 'codex',
      model: 'gpt-5',
      input: 80,
      output: 20,
      cacheRead: 0,
      cacheCreate: 0,
      reasoning: 0,
      total: 100,
      turns: 1,
    },
  ])
  unrootedStore._archiveDeletedEntry(legFile, {
    parser: codexParser,
    fromCache: true,
    records: [{ cli: 'codex', ts: Date.parse('2026-09-12T15:40:00Z'), model: 'gpt-5', sessionId: 'cx-unr', input: 80, output: 20, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 100, turns: 1 }],
  })
  assert.equal(unrootedStore.dedupedRecords().reduce((n, r) => n + r.total, 0), 100, 'unrooted legacy row must not double-count cached delete across UTC->IST shift')

  // DST fall-back transition: America/New_York repeated 01:xx hour (05:30Z + 06:30Z -> 05:00Z) restarted in UTC
  const dstDbPath = path.join(root, 'dst-arch.sqlite')
  const dstCachePath = path.join(root, 'dst-parse-cache.gz')
  const cxDst = path.join(process.env.AIMON_CODEX_ROOT, 'rollout-dst.jsonl')
  process.env.TZ = 'America/New_York'
  await fsp.writeFile(
    cxDst,
    cxMeta('cx-dst-1', 'gpt-5') +
      cxTurn('2026-11-01T05:30:00Z', 100) +
      cxTurn('2026-11-01T06:30:00Z', 300)
  )
  const dstDb1 = await new UsageDb({ dbPath: dstDbPath }).open()
  const dstStore1 = new Store({ cachePath: dstCachePath })
  for (const cli of ARCHIVED_LOCAL_CLIS) dstStore1.seedHistory(cli, dstDb1.cliHistory(cli))
  await dstStore1.scanAllLocal()
  dstDb1.ingest(dstStore1.dedupedRecords())
  dstStore1._cacheDirty = true
  await dstStore1.saveCache()
  dstDb1.close()
  await fsp.rm(cxDst, { force: true })

  process.env.TZ = 'UTC'
  const dstDb2 = await new UsageDb({ dbPath: dstDbPath }).open()
  const dstStore2 = new Store({ cachePath: dstCachePath })
  await dstStore2.loadCache()
  for (const cli of ARCHIVED_LOCAL_CLIS) dstStore2.seedHistory(cli, dstDb2.cliHistory(cli))
  await dstStore2.scanAllLocal()
  const dstHours = dstStore2.dedupedRecords().filter((r) => r.cli === 'codex').map((r) => [r.hour, r.total]).sort((a, b) => a[0] - b[0])
  assert.deepEqual(dstHours, [
    [Date.parse('2026-11-01T05:00:00Z'), 100],
    [Date.parse('2026-11-01T06:00:00Z'), 200],
  ], 'DST fall-back archived session must reconcile cleanly when restarted in UTC')
  dstDb2.close()

  console.log('JSONL boundaries, concurrent ingestion, WAL validation, Opus/API CSV, local CLI archiving, timezone/DST archive reconciliation, cloud pruneClis, archive and backoff: ok')
} finally {
  if (originalTz === undefined) delete process.env.TZ
  else process.env.TZ = originalTz
  globalThis.fetch = originalFetch
  await store.stop()
  sqlite?.close()
  await fsp.rm(root, { recursive: true, force: true })
}
