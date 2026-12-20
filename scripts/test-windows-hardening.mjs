import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { encodeArchiveJson, decodeArchiveJson, isCompressedArchive } from '../src/main/core/archiveCodec.js'
import { UsageDb } from '../src/main/core/db.js'
import { supportsAgyUsageSubcommand } from '../src/main/core/agyLimits.js'
import { codex } from '../src/main/core/parsers/codex.js'
import { encodePng, encodeIco } from '../src/main/iconBitmap.js'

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
  db2.close()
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

console.log('windows hardening checks: ok')
