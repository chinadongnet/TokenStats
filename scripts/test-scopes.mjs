import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { Store } from '../src/main/core/store.js'
import { UsageDb } from '../src/main/core/db.js'

const at = (year, month, day, hour = 12, minute = 0) =>
  new Date(year, month - 1, day, hour, minute, 0, 0).getTime()
const record = (ts, total, model) => ({
  cli: 'claude',
  ts,
  model,
  sessionId: model,
  project: 'scope-test',
  input: total,
  output: 0,
  cacheRead: 0,
  cacheCreate: 0,
  reasoning: 0,
  total,
  turns: 1,
})

// Monday 2026-08-03 07:00: verifies
// - Day is strictly local 00:00 -> 24:00 (no leak from yesterday evening or tomorrow)
// - Week is rolling 7d ago -> now (includes Sunday evening even on Monday, and
//   keeps synthetic noon-UTC buckets like LiteLLM in UTC+12..UTC+14)
// - Month is rolling 30d ago -> now
// - All includes every historical record
const now = at(2026, 8, 3, 7)
const records = [
  record(at(2026, 8, 3, 2), 10, 'today-am'),
  record(at(2026, 8, 3, 20), 6, 'today-pm'),
  record(at(2026, 8, 4, 1), 7, 'litellm-utc13-noon'),
  record(at(2026, 8, 2, 20), 20, 'yesterday-evening'),
  record(at(2026, 7, 27, 7), 26, 'week-boundary-in'),
  record(at(2026, 7, 27, 6), 28, 'week-boundary-out'),
  record(at(2026, 7, 4, 7), 30, 'month-boundary-in'),
  record(at(2026, 7, 4, 6), 40, 'month-boundary-out'),
]
const store = new Store()
store.files.set('scope-fixture', {
  parser: { cli: 'claude' },
  records,
})

const snap = store.snapshot(now)
assert.equal(snap.ranges.dayStart, at(2026, 8, 3, 0))
assert.equal(snap.ranges.dayEnd, at(2026, 8, 4, 0))
assert.equal(snap.ranges.weekStart, now - 7 * 86400000)
assert.equal(snap.ranges.monthStart, now - 30 * 86400000)

assert.equal(snap.todayPerCli.claude.total, 16) // 10 + 6 (strictly 00:00-24:00)
assert.equal(snap.totals.today.total, 16)
assert.equal(snap.todayPerModel.length, 2)

assert.equal(snap.weekPerCli.claude.total, 69) // 16 + 7 + 20 + 26
assert.equal(snap.totals.week.total, 69)

assert.equal(snap.monthPerCli.claude.total, 127) // 69 + 28 + 30
assert.equal(snap.totals.month.total, 127)

assert.equal(snap.perCli.claude.total, 167) // 127 + 40
assert.equal(snap.totals.all.total, 167)

// Advancing `now` later on the same day must invalidate snapshot memo and roll
// the 7d / 30d cutoffs forward while keeping day anchored to 00:00 -> 24:00.
const nowLater = at(2026, 8, 3, 8)
const snapLater = store.snapshot(nowLater)
assert.equal(snapLater.totals.today.total, 16)
assert.equal(snapLater.totals.week.total, 43) // week-boundary-in (07:00) rolled out
assert.equal(snapLater.totals.month.total, 97) // month-boundary-in (07:00) rolled out
assert.equal(snapLater.totals.all.total, 167)

// Verify cloudOverview matches store.snapshot ranges and totals, and pro-rates
// mid-hour boundary buckets for rolling 7d/30d windows.
const dbPath = path.join(os.tmpdir(), 'aimon-test-scopes.sqlite')
fs.rmSync(dbPath, { force: true })
try {
  const db = await new UsageDb({ dbPath }).open()
  db.ingest(records)
  db.saveCloudAccountSync({
    currentKeyId: 'dev-1',
    devices: [{ id: 'dev-1', name: 'PC-1', lastSyncAt: now, revoked: false, isCurrent: true }],
    snapshots: [],
    hours: records.map((r) => ({
      keyId: 'dev-1',
      hour: r.ts,
      cli: r.cli,
      model: r.model,
      input: r.input,
      output: r.output,
      total: r.total,
      cost: 0,
      turns: r.turns,
    })),
  })
  const ov = db.cloudOverview('account', now)
  assert.deepEqual(ov.ranges, snap.ranges)
  assert.equal(ov.totals.today.total, 16)
  assert.equal(ov.todayPerCli.claude.total, 16)
  assert.equal(ov.todayPerModel.length, 2)
  assert.equal(ov.totals.week.total, 69)
  assert.equal(ov.totals.month.total, 127)
  assert.equal(ov.totals.all.total, 167)

  // Mid-hour rolling cutoff: 07:30 -> half of 07:00 bucket 7d/30d ago counts.
  const nowHalf = at(2026, 8, 3, 7, 30)
  const ovHalf = db.cloudOverview('account', nowHalf)
  assert.equal(ovHalf.totals.today.total, 16)
  assert.equal(ovHalf.totals.week.total, 56) // 16 + 7 + 20 + 26*0.5
  assert.equal(ovHalf.totals.month.total, 112) // 16 + 7 + 20 + 26 + 28 + 30*0.5
  assert.equal(ovHalf.totals.all.total, 167)
} finally {
  fs.rmSync(dbPath, { force: true })
}

console.log('OK: day (00:00-24:00), week (7d->now), month (30d->now), all match in store and cloudOverview')

// Cursor bootstrap records arrive before AGY records at startup. A model ID
// shared by both sources must remain visible in BOTH cards, not be attributed
// entirely to whichever source was indexed first. Providers can share IDs too.
const sharedModel = 'claude-opus-5-5-medium'
for (const order of [
  ['cursor', 'agy', 'claude', 'litellm:first', 'litellm:second'],
  ['litellm:second', 'litellm:first', 'claude', 'agy', 'cursor'],
]) {
  const shared = new Store()
  shared.setPollers(['litellm:first', 'litellm:second'].map((cli) => ({ cli, meta: { label: cli, color: '#777777' } })))
  for (const cli of order) {
    const factor = ['cursor', 'agy', 'claude', 'litellm:first', 'litellm:second'].indexOf(cli) + 1
    shared.files.set(cli, { parser: { cli }, records: [
      { ...record(at(2026, 8, 3, 2), 10 * factor, sharedModel), cli },
      { ...record(at(2026, 8, 2, 20), 20 * factor, sharedModel), cli },
      { ...record(at(2026, 7, 4, 12), 30 * factor, sharedModel), cli },
      { ...record(at(2026, 7, 3, 12), 40 * factor, sharedModel), cli },
    ] })
  }
  const snapshot = shared.snapshot(now)
  for (const [models, totals, multiplier] of [
    [snapshot.perModel, snapshot.perCli, 100],
    [snapshot.todayPerModel, snapshot.todayPerCli, 10],
    [snapshot.weekPerModel, snapshot.weekPerCli, 30],
    [snapshot.monthPerModel, snapshot.monthPerCli, 60],
  ]) {
    assert.equal(models.length, order.length, 'same model ID remains separate per source')
    for (const cli of order) {
      const model = models.find((m) => m.cli === cli && m.model === sharedModel)
      const factor = ['cursor', 'agy', 'claude', 'litellm:first', 'litellm:second'].indexOf(cli) + 1
      assert.ok(model, `${cli} must expose its own Opus usage`)
      assert.equal(model.total, multiplier * factor)
      for (const field of ['total', 'input', 'output', 'cacheRead', 'cacheCreate', 'reasoning', 'count']) assert.equal(model[field], totals[cli][field])
      assert.ok(Math.abs(model.cost - totals[cli].cost) < 1e-9)
    }
  }
}
console.log('OK: shared model IDs keep per-source tokens, cost and requests in every scope regardless of ingest order')
