import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { CONFIG_DIR } from './paths.js'
import { costFor, pricingInfoFor } from './pricing.js'
import {
  RESET_PERIODS,
  ANCHORED_PERIODS,
  mergeFresherLiveWindows,
  pickFresherChatgptSnapshot,
  foldChatgptLiveIntoCodex,
} from './subscriptions.js'
import { decodeArchiveJson, encodeArchiveJson, isCompressedArchive } from './archiveCodec.js'
import { writeFileAtomicSync } from './atomicWrite.js'

const require = createRequire(import.meta.url)

// Local file-backed CLIs whose parsed hourly records are archived in
// `usage_root_hourly` (with per-turn / per-session `parts_json`) so deleting or
// auto-pruning transcripts on disk (e.g. Claude Code's 30-day cleanup, Codex
// rollout removal, Gemini/AGY conversation pruning) never wipes usage history.
export const ARCHIVED_LOCAL_CLIS = Object.freeze(['claude', 'codex', 'gemini', 'agy'])
const ARCHIVED_LOCAL_CLI_SET = new Set(ARCHIVED_LOCAL_CLIS)
const ARCHIVED_LOCAL_CLI_SQL = ARCHIVED_LOCAL_CLIS.map((c) => `'${c}'`).join(',')

// SQLite (via sql.js / WASM) persistence of HOURLY usage buckets, plus (since the
// multi-provider LiteLLM settings feature) the LiteLLM provider configs and
// per-model visibility/rename settings that used to live in config.json.
// One row per (local-hour, cli, model); the file is a standard .sqlite that any
// SQLite tool can open. We re-aggregate from the in-memory records and replace
// the table, so it always matches what the parsers see — no drift.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage_hourly (
  hour        INTEGER NOT NULL,   -- epoch ms at start of the LOCAL hour
  cli         TEXT    NOT NULL,
  model       TEXT    NOT NULL,
  input       INTEGER NOT NULL DEFAULT 0,
  output      INTEGER NOT NULL DEFAULT 0,
  cache_read  INTEGER NOT NULL DEFAULT 0,
  cache_create INTEGER NOT NULL DEFAULT 0,
  reasoning   INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  cost        REAL    NOT NULL DEFAULT 0,
  turns       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, cli, model)
);
CREATE INDEX IF NOT EXISTS idx_usage_hour ON usage_hourly(hour);

CREATE TABLE IF NOT EXISTS usage_root_hourly (
  hour         INTEGER NOT NULL,
  cli          TEXT    NOT NULL,
  root         TEXT    NOT NULL,
  model        TEXT    NOT NULL,
  input        INTEGER NOT NULL DEFAULT 0,
  output       INTEGER NOT NULL DEFAULT 0,
  cache_read   INTEGER NOT NULL DEFAULT 0,
  cache_create INTEGER NOT NULL DEFAULT 0,
  reasoning    INTEGER NOT NULL DEFAULT 0,
  total        INTEGER NOT NULL DEFAULT 0,
  cost         REAL    NOT NULL DEFAULT 0,
  turns        INTEGER NOT NULL DEFAULT 0,
  parts_json   TEXT,
  PRIMARY KEY (hour, cli, root, model)
);
CREATE INDEX IF NOT EXISTS idx_usage_root_cli ON usage_root_hourly(cli, hour);

CREATE TABLE IF NOT EXISTS litellm_providers (
  id           TEXT    PRIMARY KEY,
  name         TEXT    NOT NULL,
  base_url     TEXT    NOT NULL,
  api_key      TEXT    NOT NULL,
  color        TEXT    NOT NULL DEFAULT '#f59e0b',
  sync_minutes INTEGER NOT NULL DEFAULT 60,
  enabled      INTEGER NOT NULL DEFAULT 1,
  archived     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS litellm_model_settings (
  provider_id  TEXT    NOT NULL,
  model        TEXT    NOT NULL,
  visible      INTEGER NOT NULL DEFAULT 1,
  display_name TEXT,
  PRIMARY KEY (provider_id, model)
);
CREATE INDEX IF NOT EXISTS idx_lms_provider ON litellm_model_settings(provider_id);

-- The local ARCHIVE of LiteLLM's raw daily buckets, one row per
-- (day, model, api key) exactly as the admin API reported it, keyed by the
-- poller's dedupKey. This exists because LiteLLM is the only source whose
-- history isn't on this machine: the admin API serves a 35-day window, and
-- ingest() rebuilds usage_hourly from whatever the parsers currently see, so
-- without a copy every LiteLLM bucket silently vanished from the database (and
-- from the report, and from the retired-model list) the day it aged out.
-- The model column is the RAW api model id — visibility/rename stay display-
-- time concerns applied by the poller, so a rename can't fork a bucket's id.
CREATE TABLE IF NOT EXISTS litellm_usage (
  dedup_key    TEXT    PRIMARY KEY,
  provider_id  TEXT    NOT NULL,
  day          TEXT    NOT NULL,   -- 'YYYY-MM-DD' (UTC), the API's own bucket key
  ts           INTEGER NOT NULL,   -- epoch ms, noon UTC of that day (see litellm.js)
  model        TEXT    NOT NULL,
  key_hash     TEXT,
  key_alias    TEXT,
  input        INTEGER NOT NULL DEFAULT 0,
  output       INTEGER NOT NULL DEFAULT 0,
  cache_read   INTEGER NOT NULL DEFAULT 0,
  cache_create INTEGER NOT NULL DEFAULT 0,
  total        INTEGER NOT NULL DEFAULT 0,
  cost         REAL    NOT NULL DEFAULT 0,
  turns        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_litellm_usage_provider ON litellm_usage(provider_id, day);

CREATE TABLE IF NOT EXISTS cursor_usage_archive (
  user_id TEXT PRIMARY KEY,
  records_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0,
  backfill_before_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS applied_migrations (
  name TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS cloud_sync (
  id           INTEGER PRIMARY KEY CHECK (id = 1),  -- single-row config
  endpoint     TEXT    NOT NULL DEFAULT '',
  api_key      TEXT    NOT NULL DEFAULT '',
  enabled      INTEGER NOT NULL DEFAULT 0,
  sync_minutes INTEGER NOT NULL DEFAULT 60,
  full_resync  INTEGER NOT NULL DEFAULT 1,  -- next sync pushes ALL hours (set on config change)
  last_sync_at INTEGER,
  last_error   TEXT,
  subs_base_hash TEXT,
  subs_conflict_json TEXT,
  selected_device TEXT NOT NULL DEFAULT 'account',
  pending_prune_clis TEXT
);

CREATE TABLE IF NOT EXISTS cloud_devices (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  tz           TEXT,
  app_version  TEXT,
  last_sync_at INTEGER,
  revoked      INTEGER NOT NULL DEFAULT 0,
  is_current   INTEGER NOT NULL DEFAULT 0,
  status_json  TEXT,
  updated_at   INTEGER
);

CREATE TABLE IF NOT EXISTS cloud_usage_hourly (
  key_id       TEXT    NOT NULL,
  hour         INTEGER NOT NULL,
  cli          TEXT    NOT NULL,
  model        TEXT    NOT NULL,
  input        INTEGER NOT NULL DEFAULT 0,
  output       INTEGER NOT NULL DEFAULT 0,
  cache_read   INTEGER NOT NULL DEFAULT 0,
  cache_create INTEGER NOT NULL DEFAULT 0,
  reasoning    INTEGER NOT NULL DEFAULT 0,
  total        INTEGER NOT NULL DEFAULT 0,
  cost         REAL    NOT NULL DEFAULT 0,
  turns        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, hour, cli, model)
);
CREATE INDEX IF NOT EXISTS idx_cloud_usage_hour ON cloud_usage_hourly(hour);
CREATE INDEX IF NOT EXISTS idx_cloud_usage_key ON cloud_usage_hourly(key_id, hour);

CREATE TABLE IF NOT EXISTS subscriptions (
  id          TEXT    PRIMARY KEY,
  name        TEXT    NOT NULL,
  monthly_usd REAL    NOT NULL DEFAULT 0,
  start_date  TEXT    NOT NULL,   -- 'YYYY-MM-DD' (local), billing anchor
  active      INTEGER NOT NULL DEFAULT 1,
  end_date    TEXT,               -- 'YYYY-MM-DD' set on deactivation; billing stops after
  bindings    TEXT    NOT NULL DEFAULT '[]',  -- JSON [{cli, keyAlias?, models?}]
  reset_periods TEXT,             -- JSON subset of RESET_PERIODS, e.g. ["5h","weekly"] — quota windows
  reset_anchors TEXT,             -- JSON per-period anchor, {"weekly":"YYYY-MM-DDTHH:mm","monthly":"YYYY-MM-DD"}
  reset_anchor  TEXT,             -- DEAD: pre-multi-anchor single monthly anchor, migrated into reset_anchors
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
`

// sql.js gives us no migration framework, and SCHEMA above only CREATEs tables
// that don't exist yet — so a column added to a table an existing install
// already has needs an explicit ALTER. Additive-only and idempotent: safe to
// run on every open, and an older build reading the newer file just ignores it.
function migrateSchema(db) {
  const columns = (table) => {
    const res = db.exec(`PRAGMA table_info(${table})`)
    return new Set(res[0] ? res[0].values.map((v) => v[1]) : [])
  }
  const subs = columns('subscriptions')
  if (!subs.has('group_id')) db.run('ALTER TABLE subscriptions ADD COLUMN group_id TEXT')
  const cloudCols = columns('cloud_sync')
  if (!cloudCols.has('subs_base_hash')) db.run('ALTER TABLE cloud_sync ADD COLUMN subs_base_hash TEXT')
  if (!cloudCols.has('subs_conflict_json')) db.run('ALTER TABLE cloud_sync ADD COLUMN subs_conflict_json TEXT')
  if (!cloudCols.has('selected_device')) db.run("ALTER TABLE cloud_sync ADD COLUMN selected_device TEXT NOT NULL DEFAULT 'account'")
  if (!cloudCols.has('pending_prune_clis')) db.run('ALTER TABLE cloud_sync ADD COLUMN pending_prune_clis TEXT')
  const rootHourly = columns('usage_root_hourly')
  if (!rootHourly.has('parts_json')) db.run('ALTER TABLE usage_root_hourly ADD COLUMN parts_json TEXT')
  const cursorArchiveCols = columns('cursor_usage_archive')
  if (!cursorArchiveCols.has('updated_at')) db.run('ALTER TABLE cursor_usage_archive ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0')
  if (!cursorArchiveCols.has('backfill_before_ms')) db.run('ALTER TABLE cursor_usage_archive ADD COLUMN backfill_before_ms INTEGER NOT NULL DEFAULT 0')
  const lp = columns('litellm_providers')
  if (!lp.has('archived')) db.run('ALTER TABLE litellm_providers ADD COLUMN archived INTEGER NOT NULL DEFAULT 0')
  if (!subs.has('reset_periods')) {
    db.run('ALTER TABLE subscriptions ADD COLUMN reset_periods TEXT')
    // Quota windows were briefly a single-select `reset_period` column before
    // becoming a multi-select set (a plan can have both a 5h and a weekly cap).
    // Carry any value over so the choice isn't silently lost. SQLite can't drop
    // a column on older versions, so the dead one is just left in place.
    if (subs.has('reset_period')) {
      db.run(
        `UPDATE subscriptions SET reset_periods = '["' || reset_period || '"]'
         WHERE reset_period IS NOT NULL AND reset_period <> 'none'`
      )
    }
  }
  if (!subs.has('reset_anchor')) db.run('ALTER TABLE subscriptions ADD COLUMN reset_anchor TEXT')
  if (!subs.has('reset_anchors')) {
    db.run('ALTER TABLE subscriptions ADD COLUMN reset_anchors TEXT')
    // The single `reset_anchor` only ever drove the monthly window; weekly needs
    // its own now, so anchors became a per-period map. Carry the old value into
    // the monthly slot. (String-concat rather than json_object() — the JSON1
    // extension isn't guaranteed in this sql.js build.)
    if (subs.has('reset_anchor')) {
      db.run(
        `UPDATE subscriptions SET reset_anchors = '{"monthly":"' || reset_anchor || '"}'
         WHERE reset_anchor IS NOT NULL AND reset_anchors IS NULL`
      )
    }
  }
}

function normalizeSqlError(err) {
  if (err instanceof Error) return err
  if (typeof err === 'string') return new Error(err)
  if (err && typeof err === 'object' && typeof err.message === 'string') return new Error(err.message)
  return new Error(String(err))
}

function sanitizeBindParams(params) {
  if (Array.isArray(params)) {
    let needsCopy = false
    for (let i = 0; i < params.length; i++) {
      if (params[i] === undefined) {
        needsCopy = true
        break
      }
    }
    return needsCopy ? params.map((v) => (v === undefined ? null : v)) : params
  }
  if (params && typeof params === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(params)) out[k] = v === undefined ? null : v
    return out
  }
  return params
}

export class UsageDb {
  constructor({ dbPath, wasmPath } = {}) {
    this.dbPath = dbPath || path.join(CONFIG_DIR, 'usage.sqlite')
    this.wasmPath = wasmPath || path.join(path.dirname(require.resolve('sql.js')), 'sql-wasm.wasm')
    this.db = null
    this.SQL = null
    this._rawRun = null
    this._dirty = false
    this._persistTimer = null
    this._lastCompactAt = 0
  }

  _attachDb(database) {
    this.db = database
    const origRun = database.run.bind(database)
    const origExec = database.exec.bind(database)
    const origPrepare = database.prepare.bind(database)
    this._rawRun = origRun
    database.run = (sql, params) => {
      this._mutationSeq = (this._mutationSeq || 0) + 1
      try {
        return params !== undefined ? origRun(sql, sanitizeBindParams(params)) : origRun(sql)
      } catch (err) {
        throw normalizeSqlError(err)
      }
    }
    database.exec = (sql, params, config) => {
      try {
        return params !== undefined ? origExec(sql, sanitizeBindParams(params), config) : origExec(sql)
      } catch (err) {
        throw normalizeSqlError(err)
      }
    }
    database.prepare = (sql, params) => {
      try {
        return params !== undefined ? origPrepare(sql, sanitizeBindParams(params)) : origPrepare(sql)
      } catch (err) {
        throw normalizeSqlError(err)
      }
    }
  }

  _ensureOpen() {
    if (!this.db || !this.db.db) {
      if (!this.SQL) throw new Error('UsageDb is not open')
      this._reopenFromDisk()
    }
  }

  _reopenFromDisk() {
    const prev = this.db
    this.db = null
    this._rawRun = null
    if (prev) {
      try {
        prev.close()
      } catch {
        // ignore close failures on a broken handle
      }
    }
    let bytes = null
    try {
      bytes = fs.readFileSync(this.dbPath)
    } catch {
      // no existing db yet
    }
    const nextDb = bytes ? new this.SQL.Database(bytes) : new this.SQL.Database()
    this._mutationSeq = (this._mutationSeq || 0) + 1
    this._lastIngestMutationSeq = -1
    this._lastIngestedInputRef = null
    this._lastRootBucketsSig = null
    this._prevRootRowSigs = null
    this._attachDb(nextDb)
    this.db.run(SCHEMA)
    migrateSchema(this.db)
  }

  _recoverAfterExportFailure() {
    try {
      if (this.db && this.db.db) {
        this.db.exec('SELECT 1 FROM usage_hourly LIMIT 1')
        return
      }
    } catch {
      // handle is closed, empty, or poisoned after failed export()
    }
    try {
      this._reopenFromDisk()
    } catch (reopenErr) {
      console.error('usage db recovery failed:', reopenErr)
    }
  }

  _runTransaction(fn) {
    this._ensureOpen()
    this.db.run('BEGIN')
    try {
      const res = fn()
      this.db.run('COMMIT')
      return res
    } catch (err) {
      try {
        this.db?.run('ROLLBACK')
      } catch {
        // ignore rollback error if handle/transaction already closed
      }
      throw normalizeSqlError(err)
    }
  }

  _clearPersistTimer() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer)
      this._persistTimer = null
    }
  }

  schedulePersist(delayMs = 180000) {
    this._dirty = true
    if (this._persistTimer) return
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null
      if (!this._dirty) return
      try {
        this.persist({ bumpSeq: false })
      } catch (err) {
        console.error('deferred db persist failed:', err)
      }
    }, Math.max(1000, Number(delayMs) || 180000))
    this._persistTimer.unref?.()
  }

  flushPersist() {
    this._clearPersistTimer()
    if (!this._dirty || !this.db) return false
    this.persist({ bumpSeq: false })
    return true
  }

  close() {
    try {
      this.flushPersist()
    } catch (err) {
      console.error('usage db flush on close failed:', err)
    }
    this._clearPersistTimer()
    if (this.db) {
      try {
        this.db.close()
      } catch {
        // ignore
      }
      this.db = null
      this._rawRun = null
    }
  }

  async open() {
    const initSqlJs = require('sql.js')
    this.SQL = await initSqlJs({ wasmBinary: fs.readFileSync(this.wasmPath) })
    let bytes = null
    try {
      bytes = fs.readFileSync(this.dbPath)
    } catch {
      // no existing db yet
    }
    this._mutationSeq = 1
    this._prevRootRowSigs = null
    if (bytes) {
      try {
        this._attachDb(new this.SQL.Database(bytes))
        this.db.run(SCHEMA)
        migrateSchema(this.db)
      } catch (err) {
        const msg = String(err?.message || err)
        if (/not a database|malformed|corrupt/i.test(msg)) {
          try { this.db?.close() } catch {}
          this.db = null
          this._rawRun = null
          const stamp = new Date().toISOString().replace(/[:.]/g, '-')
          const quarantine = `${this.dbPath}.corrupt-${stamp}`
          try {
            fs.renameSync(this.dbPath, quarantine)
            console.error(`[usage-db] quarantined corrupt database to ${quarantine}: ${msg}`)
          } catch (renameErr) {
            console.error(`[usage-db] corrupt database detected (${msg}); quarantine rename failed:`, renameErr)
          }
          bytes = null
          this.recoveredFromCorrupt = true
          this._attachDb(new this.SQL.Database())
          this.db.run(SCHEMA)
          migrateSchema(this.db)
        } else {
          throw err
        }
      }
    } else {
      this._attachDb(new this.SQL.Database())
      this.db.run(SCHEMA)
      migrateSchema(this.db)
    }
    if (bytes) {
      if (!this.hasMigration('hourly-cloud-refresh-v1')) {
        this.db.run('UPDATE cloud_sync SET sync_minutes = 60 WHERE sync_minutes < 60')
        this.db.run('UPDATE litellm_providers SET sync_minutes = 60 WHERE sync_minutes < 60')
        this.markMigration('hourly-cloud-refresh-v1')
      }
      const hasStaleRootRows =
        this.rows(`SELECT 1 FROM usage_root_hourly WHERE cli NOT IN (${ARCHIVED_LOCAL_CLI_SQL}) AND root NOT LIKE 'alias:%' LIMIT 1`).length > 0
      if (hasStaleRootRows) {
        this.db.run(`DELETE FROM usage_root_hourly WHERE cli NOT IN (${ARCHIVED_LOCAL_CLI_SQL}) AND root NOT LIKE 'alias:%'`)
      }
      let migratedCursorGzip = false
      if (!this.hasMigration('cursor-archive-gzip-v1')) {
        const archiveRows = this.rows('SELECT user_id, records_json FROM cursor_usage_archive')
        for (const r of archiveRows) {
          if (!r?.records_json || isCompressedArchive(r.records_json)) continue
          this.db.run(
            'UPDATE cursor_usage_archive SET records_json = ? WHERE user_id = ?',
            [encodeArchiveJson(r.records_json), r.user_id]
          )
          migratedCursorGzip = true
        }
        this.markMigration('cursor-archive-gzip-v1')
      }
      let migratedRootPartsGzip = false
      if (!this.hasMigration('root-parts-gzip-v1')) {
        const partRows = this.rows(
          'SELECT hour, cli, root, model, parts_json FROM usage_root_hourly WHERE parts_json IS NOT NULL AND LENGTH(parts_json) > 512'
        )
        if (partRows.length) {
          this._runTransaction(() => {
            const uStmt = this.db.prepare(
              'UPDATE usage_root_hourly SET parts_json = ? WHERE hour = ? AND cli = ? AND root = ? AND model = ?'
            )
            try {
              for (const r of partRows) {
                if (!r.parts_json || isCompressedArchive(r.parts_json)) continue
                uStmt.run(sanitizeBindParams([encodeArchiveJson(r.parts_json), r.hour, r.cli, r.root, r.model]))
                migratedRootPartsGzip = true
              }
            } finally {
              try { uStmt.free() } catch {}
            }
          })
        }
        this.markMigration('root-parts-gzip-v1')
      }
      const fl = this.rows('PRAGMA freelist_count')[0]?.freelist_count || 0
      if (hasStaleRootRows || migratedCursorGzip || migratedRootPartsGzip || fl > 1000) {
        this.db.run('VACUUM')
        this._lastCompactAt = Date.now()
        this.persist()
      }
    } else {
      if (!this.hasMigration('hourly-cloud-refresh-v1')) {
        // Fresh DB: mark the legacy-interval migration as applied in-memory (no
        // eager disk write) so custom <60m intervals configured on a new install
        // are never overwritten to 60 on the next launch.
        this.db.run('INSERT OR IGNORE INTO applied_migrations (name) VALUES (?)', ['hourly-cloud-refresh-v1'])
      }
      if (!this.hasMigration('cursor-archive-gzip-v1')) {
        this.db.run('INSERT OR IGNORE INTO applied_migrations (name) VALUES (?)', ['cursor-archive-gzip-v1'])
      }
      if (!this.hasMigration('root-parts-gzip-v1')) {
        this.db.run('INSERT OR IGNORE INTO applied_migrations (name) VALUES (?)', ['root-parts-gzip-v1'])
      }
    }
    return this
  }

  // Explicit LiteLLM Settings mutations (provider deleted/disabled, queued
  // server prune, or model hidden/renamed). Only these may prune `litellm:*`
  // rows for the current device; all other cloud history is protected by
  // default so the server's highest token total wins.
  _explicitLitellmPruneState() {
    const deletedOrDisabledClis = new Set(this._deletedLitellmClis || [])
    for (const p of this.rows('SELECT id FROM litellm_providers WHERE enabled = 0')) {
      if (p?.id) deletedOrDisabledClis.add('litellm:' + p.id)
    }
    const pendingPruneClis = new Set()
    const cs = this.rows('SELECT pending_prune_clis FROM cloud_sync WHERE id = 1')[0]
    if (cs?.pending_prune_clis) {
      try {
        const parsed = JSON.parse(cs.pending_prune_clis)
        if (Array.isArray(parsed)) {
          for (const c of parsed) {
            if (typeof c === 'string' && c.startsWith('litellm:')) pendingPruneClis.add(c)
          }
        }
      } catch {
        // ignore malformed json
      }
    }
    const settings = this.rows('SELECT provider_id, model, visible, display_name FROM litellm_model_settings')
    const activeVisibleDisplayNames = new Set()
    for (const s of settings) {
      if (s.visible !== 0) {
        const cli = 'litellm:' + s.provider_id
        const effName = (s.display_name && String(s.display_name).trim()) || s.model
        activeVisibleDisplayNames.add(`${cli}|${effName}`)
      }
    }
    const invalidModels = new Set()
    for (const s of settings) {
      const cli = 'litellm:' + s.provider_id
      if (s.visible === 0) {
        if (!activeVisibleDisplayNames.has(`${cli}|${s.model}`)) {
          invalidModels.add(`${cli}|${s.model}`)
        }
        if (s.display_name && !activeVisibleDisplayNames.has(`${cli}|${s.display_name}`)) {
          invalidModels.add(`${cli}|${s.display_name}`)
        }
      } else if (s.display_name && s.display_name !== s.model) {
        if (!activeVisibleDisplayNames.has(`${cli}|${s.model}`)) {
          invalidModels.add(`${cli}|${s.model}`)
        }
      }
    }
    return { deletedOrDisabledClis, pendingPruneClis, invalidModels }
  }

  // Rebuild the hourly table from the full record set, then persist to disk
  // (or defer the disk write when { persist: false } is passed on the hot loop).
  ingest(records, { persist = true } = {}) {
    const tzKey = currentTzKey()
    if (
      Array.isArray(records) &&
      this._lastIngestedInputRef === records &&
      this._lastIngestedRecords &&
      this._lastIngestedRecords.length === records.length &&
      this._lastIngestMutationSeq === this._mutationSeq &&
      this._lastIngestTzKey === tzKey
    ) {
      if (persist && this._dirty) this.flushPersist()
      return this._lastIngestBucketCount || 0
    }
    this._lastIngestedInputRef = Array.isArray(records) ? records : null
    this._lastIngestedRecords = Array.isArray(records) ? records.slice() : []
    let cursorArchiveTouched = false
    const cursorRecs = this._lastIngestedRecords.filter((r) => r && r.cli === 'cursor')
    if (cursorRecs.length) {
      const matchedUser = this._resolveCursorUserFromRecords(cursorRecs)
      this._activeCursorUserId = matchedUser
      if (matchedUser) {
        cursorArchiveTouched = this._touchCursorArchiveUser(matchedUser, false)
      }
    } else {
      this._activeCursorUserId = null
    }
    const buckets = new Map() // key: hour|cli|model
    const rootBuckets = new Map() // key: hour|cli|root|model
    for (let i = 0; i < records.length; i++) {
      const r = records[i]
      const hour = floorHourLocalFast(r.ts)
      const cost = r.cost != null ? r.cost : costFor(r)
      const turns = r.turns || 1
      const key = hour + '|' + r.cli + '|' + r.model
      let b = buckets.get(key)
      if (!b) {
        b = { hour, cli: r.cli, model: r.model, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 0, cost: 0, turns: 0 }
        buckets.set(key, b)
      }
      b.input += r.input
      b.output += r.output
      b.cacheRead += r.cacheRead
      b.cacheCreate += r.cacheCreate
      b.reasoning += r.reasoning
      b.total += r.total
      b.cost += cost
      b.turns += turns

      const effRoot =
        r.root ||
        (typeof r.cli === 'string' && r.cli.startsWith('litellm:') && r.project && r.project !== r.cli
          ? 'alias:' + r.project
          : null)
      const archiveLocal = ARCHIVED_LOCAL_CLI_SET.has(r.cli)
      if (effRoot && (archiveLocal || effRoot.startsWith('alias:'))) {
        const rKey = hour + '|' + r.cli + '|' + effRoot + '|' + r.model
        let rb = rootBuckets.get(rKey)
        if (!rb) {
          rb = {
            hour,
            cli: r.cli,
            root: effRoot,
            model: r.model,
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheCreate: 0,
            reasoning: 0,
            total: 0,
            cost: 0,
            turns: 0,
            parts: [],
            partsByKey: new Map(),
          }
          rootBuckets.set(rKey, rb)
        }
        rb.input += r.input
        rb.output += r.output
        rb.cacheRead += r.cacheRead
        rb.cacheCreate += r.cacheCreate
        rb.reasoning += r.reasoning
        rb.total += r.total
        rb.cost += cost
        rb.turns += turns
        if (archiveLocal) {
          if (Array.isArray(r.parts) && r.parts.length) {
            for (const p of r.parts) appendArchivePart(rb, p)
          } else if (r.dedupKey) {
            appendArchivePart(rb, {
              dedupKey: r.dedupKey,
              input: r.input,
              output: r.output,
              cacheRead: r.cacheRead,
              cacheCreate: r.cacheCreate,
              reasoning: r.reasoning,
              total: r.total,
              turns,
            })
          } else if (r.sessionId && r.sessionId !== 'archived') {
            appendArchivePart(rb, {
              dedupKey: `session:${r.cli}:${r.sessionId}`,
              input: r.input,
              output: r.output,
              cacheRead: r.cacheRead,
              cacheCreate: r.cacheCreate,
              reasoning: r.reasoning,
              total: r.total,
              turns,
              ...(Number.isFinite(r.ts) ? { minTs: r.ts, maxTs: r.ts } : {}),
            })
          } else {
            appendArchivePart(rb, {
              dedupKey: `history:${r.cli}:${effRoot}:${hour}:${r.model}`,
              input: r.input,
              output: r.output,
              cacheRead: r.cacheRead,
              cacheCreate: r.cacheCreate,
              reasoning: r.reasoning,
              total: r.total,
              turns,
            })
          }
        }
      }
    }

    const prevHourlyRows = this.rows(
      'SELECT hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns FROM usage_hourly'
    )
    const prevLocalMap = new Map(prevHourlyRows.map((r) => [`${r.hour}|${r.cli}|${r.model}`, r]))
    const removedKeys = new Set()
    const removedRows = []
    const changedBuckets = []
    const historicalCutoff = Date.now() - 6 * 24 * 3600 * 1000
    let historicalChanged = false
    let bucketsChanged = buckets.size !== prevLocalMap.size
    for (const [k, prev] of prevLocalMap.entries()) {
      if (!buckets.has(k)) {
        removedKeys.add(k)
        removedRows.push(prev)
        bucketsChanged = true
        if (prev.hour < historicalCutoff) historicalChanged = true
      }
    }
    for (const [k, b] of buckets.entries()) {
      const prev = prevLocalMap.get(k)
      const sameBucket =
        prev &&
        prev.input === b.input &&
        prev.output === b.output &&
        prev.cache_read === b.cacheRead &&
        prev.cache_create === b.cacheCreate &&
        prev.reasoning === b.reasoning &&
        prev.total === b.total &&
        prev.turns === b.turns &&
        Math.abs((prev.cost || 0) - (b.cost || 0)) <= 1e-6
      if (!sameBucket) {
        changedBuckets.push(b)
        bucketsChanged = true
        if (b.hour < historicalCutoff) historicalChanged = true
      }
    }
    this._locallyRemovedKeys = removedKeys
    if (this._deletedLitellmClis) {
      for (const b of buckets.values()) this._deletedLitellmClis.delete(b.cli)
    }
    if (historicalChanged) {
      this.getCloudSync()
    }

    const nextRootRowSigs = new Map()
    for (const [rKey, rb] of rootBuckets.entries()) {
      nextRootRowSigs.set(rKey, {
        sig: rootBucketSignature(rb),
        hour: rb.hour,
        cli: rb.cli,
        root: rb.root,
        model: rb.model,
      })
    }
    let rootChanged = !this._prevRootRowSigs || this._prevRootRowSigs.size !== nextRootRowSigs.size
    if (!rootChanged) {
      for (const [rKey, entry] of nextRootRowSigs.entries()) {
        if (this._prevRootRowSigs.get(rKey)?.sig !== entry.sig) {
          rootChanged = true
          break
        }
      }
    }
    const curDev = this.rows('SELECT id FROM cloud_devices WHERE is_current = 1 LIMIT 1')[0]
    if (
      !bucketsChanged &&
      !historicalChanged &&
      !cursorArchiveTouched &&
      !rootChanged &&
      this._lastIngestMutationSeq === this._mutationSeq &&
      this._lastIngestCurDevId === (curDev?.id || null)
    ) {
      if (persist && this._dirty) this.flushPersist()
      this._lastIngestBucketCount = buckets.size
      return buckets.size
    }

    this._runTransaction(() => {
      // Incremental diff update on usage_hourly: only touch removed/changed
      // rows instead of wiping & re-inserting thousands of untouched hours.
      if (removedRows.length) {
        const delHourly = this.db.prepare('DELETE FROM usage_hourly WHERE hour = ? AND cli = ? AND model = ?')
        try {
          for (const prev of removedRows) {
            delHourly.run(sanitizeBindParams([prev.hour, prev.cli, prev.model]))
          }
        } finally {
          try { delHourly.free() } catch {}
        }
      }
      if (changedBuckets.length) {
        const upHourly = this.db.prepare(
          'INSERT OR REPLACE INTO usage_hourly (hour,cli,model,input,output,cache_read,cache_create,reasoning,total,cost,turns) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
        )
        try {
          for (const b of changedBuckets) {
            upHourly.run(sanitizeBindParams([b.hour, b.cli, b.model, b.input, b.output, b.cacheRead, b.cacheCreate, b.reasoning, b.total, b.cost, b.turns]))
          }
        } finally {
          try { upHourly.free() } catch {}
        }
      }

      // Incremental diff update on usage_root_hourly (with gzip-compressed
      // parts_json) to avoid rewriting 20+ MB of JSON into WASM on every turn
      // and eliminate SQLite freelist bloat.
      if (this._prevRootRowSigs) {
        const removedRootEntries = []
        for (const [rKey, prevEntry] of this._prevRootRowSigs.entries()) {
          if (!nextRootRowSigs.has(rKey)) removedRootEntries.push(prevEntry)
        }
        if (removedRootEntries.length) {
          const delRoot = this.db.prepare(
            'DELETE FROM usage_root_hourly WHERE hour = ? AND cli = ? AND root = ? AND model = ?'
          )
          try {
            for (const prevEntry of removedRootEntries) {
              delRoot.run(sanitizeBindParams([prevEntry.hour, prevEntry.cli, prevEntry.root, prevEntry.model]))
            }
          } finally {
            try { delRoot.free() } catch {}
          }
        }
        const changedRoots = []
        for (const [rKey, entry] of nextRootRowSigs.entries()) {
          if (this._prevRootRowSigs.get(rKey)?.sig !== entry.sig) changedRoots.push(rootBuckets.get(rKey))
        }
        if (changedRoots.length) {
          const upRoot = this.db.prepare(
            'INSERT OR REPLACE INTO usage_root_hourly (hour,cli,root,model,input,output,cache_read,cache_create,reasoning,total,cost,turns,parts_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
          )
          try {
            for (const rb of changedRoots) {
              upRoot.run(
                sanitizeBindParams([
                  rb.hour,
                  rb.cli,
                  rb.root,
                  rb.model,
                  rb.input,
                  rb.output,
                  rb.cacheRead,
                  rb.cacheCreate,
                  rb.reasoning,
                  rb.total,
                  rb.cost,
                  rb.turns,
                  encodePartsJson(rb.parts),
                ])
              )
            }
          } finally {
            try { upRoot.free() } catch {}
          }
        }
      } else {
        // First ingest after open/reopen: diff against existing rows in DB so
        // warm startups with unchanged history avoid rewriting the table.
        const existingRoots = this.rows(
          'SELECT hour, cli, root, model, input, output, cache_read, cache_create, reasoning, total, cost, turns, parts_json IS NOT NULL AS has_parts FROM usage_root_hourly'
        )
        const existingRootMap = new Map(existingRoots.map((r) => [`${r.hour}|${r.cli}|${r.root}|${r.model}`, r]))
        const delRootList = []
        for (const [rKey, er] of existingRootMap.entries()) {
          if (!rootBuckets.has(rKey)) delRootList.push(er)
        }
        if (delRootList.length) {
          const delRoot = this.db.prepare(
            'DELETE FROM usage_root_hourly WHERE hour = ? AND cli = ? AND root = ? AND model = ?'
          )
          try {
            for (const er of delRootList) {
              delRoot.run(sanitizeBindParams([er.hour, er.cli, er.root, er.model]))
            }
          } finally {
            try { delRoot.free() } catch {}
          }
        }
        const upRootList = []
        for (const [rKey, rb] of rootBuckets.entries()) {
          const er = existingRootMap.get(rKey)
          const wantParts = rb.parts.length > 0 ? 1 : 0
          const sameRow =
            er &&
            er.input === rb.input &&
            er.output === rb.output &&
            er.cache_read === rb.cacheRead &&
            er.cache_create === rb.cacheCreate &&
            er.reasoning === rb.reasoning &&
            er.total === rb.total &&
            er.turns === rb.turns &&
            Math.abs((er.cost || 0) - (rb.cost || 0)) <= 1e-6 &&
            (er.has_parts ? 1 : 0) === wantParts
          if (!sameRow) upRootList.push(rb)
        }
        if (upRootList.length) {
          const upRoot = this.db.prepare(
            'INSERT OR REPLACE INTO usage_root_hourly (hour,cli,root,model,input,output,cache_read,cache_create,reasoning,total,cost,turns,parts_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
          )
          try {
            for (const rb of upRootList) {
              upRoot.run(
                sanitizeBindParams([
                  rb.hour,
                  rb.cli,
                  rb.root,
                  rb.model,
                  rb.input,
                  rb.output,
                  rb.cacheRead,
                  rb.cacheCreate,
                  rb.reasoning,
                  rb.total,
                  rb.cost,
                  rb.turns,
                  encodePartsJson(rb.parts),
                ])
              )
            }
          } finally {
            try { upRoot.free() } catch {}
          }
        }
      }

      // Keep the current device's rows in cloud_usage_hourly in sync with local
      // ingests using high-water-mark semantics matching tokenstat-web:
      // - Never delete existing server-backed history for local CLIs, Cursor,
      //   or active LiteLLM providers just because rows are absent locally.
      // - Only prune `litellm:*` rows on explicit LiteLLM Settings mutations
      //   (deleted/disabled provider, queued server prune, or hidden/renamed model).
      // - On overlapping `(hour, cli, model)`, update only when local reaches a
      //   higher token total (or equal total with >= turns), so the server's
      //   highest token total wins by default.
      if (curDev?.id) {
        const existingCurRows = this.rows(
          'SELECT hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns FROM cloud_usage_hourly WHERE key_id = ?',
          [curDev.id]
        )
        const existingCurMap = new Map(existingCurRows.map((er) => [`${er.hour}|${er.cli}|${er.model}`, er]))
        const { deletedOrDisabledClis, pendingPruneClis, invalidModels } = this._explicitLitellmPruneState()
        const delCloudList = []
        for (const er of existingCurRows) {
          if (!er.cli.startsWith('litellm:')) continue
          const fullKey = `${er.hour}|${er.cli}|${er.model}`
          const explicitDrop =
            deletedOrDisabledClis.has(er.cli) ||
            invalidModels.has(`${er.cli}|${er.model}`) ||
            (pendingPruneClis.has(er.cli) && !buckets.has(fullKey))
          if (explicitDrop) {
            delCloudList.push(er)
            existingCurMap.delete(fullKey)
          }
        }
        if (delCloudList.length) {
          const delStmt = this.db.prepare(
            'DELETE FROM cloud_usage_hourly WHERE key_id = ? AND hour = ? AND cli = ? AND model = ?'
          )
          try {
            for (const er of delCloudList) {
              delStmt.run(sanitizeBindParams([curDev.id, er.hour, er.cli, er.model]))
            }
          } finally {
            try { delStmt.free() } catch {}
          }
        }
        const upCloudList = []
        for (const [fullKey, b] of buckets.entries()) {
          if (b.cli.startsWith('litellm:') && (deletedOrDisabledClis.has(b.cli) || invalidModels.has(`${b.cli}|${b.model}`))) {
            continue
          }
          const er = existingCurMap.get(fullKey)
          const forceLitePrune = b.cli.startsWith('litellm:') && pendingPruneClis.has(b.cli)
          const shouldWrite = forceLitePrune ? !sameCloudRow(er, b) : shouldLocalReplaceCloudRow(er, b)
          if (shouldWrite) upCloudList.push(b)
        }
        if (upCloudList.length) {
          const cStmt = this.db.prepare(
            'INSERT OR REPLACE INTO cloud_usage_hourly (key_id,hour,cli,model,input,output,cache_read,cache_create,reasoning,total,cost,turns) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
          )
          try {
            for (const b of upCloudList) {
              cStmt.run(sanitizeBindParams([curDev.id, b.hour, b.cli, b.model, b.input, b.output, b.cacheRead, b.cacheCreate, b.reasoning, b.total, b.cost, b.turns]))
            }
          } finally {
            try { cStmt.free() } catch {}
          }
        }
      }
      if (historicalChanged) {
        this.fullResyncGen = (this.fullResyncGen || 0) + 1
        this.db.run('UPDATE cloud_sync SET full_resync = 1 WHERE id = 1')
      }
    })
    if (persist) {
      this.persist()
    } else {
      this.schedulePersist()
    }
    this._prevRootRowSigs = nextRootRowSigs
    this._lastIngestCurDevId = curDev?.id || null
    this._lastIngestBucketCount = buckets.size
    this._lastIngestMutationSeq = this._mutationSeq
    this._lastIngestTzKey = tzKey
    return buckets.size
  }

  _maybeCompact() {
    try {
      const fl = this.rows('PRAGMA freelist_count')[0]?.freelist_count || 0
      if (fl > 4000 || (fl > 2000 && Date.now() - this._lastCompactAt > 10 * 60 * 1000)) {
        this._rawRun?.('VACUUM')
        this._lastCompactAt = Date.now()
      }
    } catch {
      // compaction is best-effort
    }
  }

  persist({ bumpSeq = true } = {}) {
    this._ensureOpen()
    this._clearPersistTimer()
    if (bumpSeq) this._mutationSeq = (this._mutationSeq || 0) + 1
    let exported
    try {
      this._maybeCompact()
      exported = this.db.export()
    } catch (err) {
      const normalized = normalizeSqlError(err)
      // sql.js export() closes sqlite3 before copying MEMFS and reopens after.
      // If it threw in between (e.g. OOM), recover cleanly so this.db is not
      // left pointing at a closed handle.
      this._recoverAfterExportFailure()
      throw normalized
    }
    // Zero-copy view over the exported Uint8Array instead of duplicating 43-76 MB.
    const data = Buffer.from(exported.buffer, exported.byteOffset, exported.byteLength)
    const ok = writeFileAtomicSync(this.dbPath, data)
    if (!ok) {
      console.error(`usage db atomic write failed for ${this.dbPath}; retrying later`)
      this._dirty = true
      this.schedulePersist(10000)
      return
    }
    this._dirty = false
  }

  // ---- LiteLLM provider settings (multi-provider Settings UI) -------------

  listLitellmProviders() {
    return this.rows('SELECT * FROM litellm_providers ORDER BY created_at ASC').map(mapProviderRow)
  }

  getLitellmProvider(id) {
    const r = this.rows('SELECT * FROM litellm_providers WHERE id = ?', [id])[0]
    return r ? mapProviderRow(r) : null
  }

  // id absent -> insert a new provider (deterministic id from baseUrl so
  // configuring the same LiteLLM proxy on multiple devices shares the same
  // cross-device CLI identity); id present -> update in place.
  upsertLitellmProvider({ id, name, baseUrl, apiKey, color, syncMinutes, enabled, archived }) {
    const now = Date.now()
    const existing = id ? this.getLitellmProvider(id) : null
    let resolvedId = existing ? id : id || null
    if (!resolvedId) {
      const candidate = deterministicLitellmId(baseUrl)
      resolvedId = !this.getLitellmProvider(candidate) ? candidate : crypto.randomUUID()
    }
    const row = {
      id: resolvedId,
      name,
      baseUrl,
      apiKey,
      color: color || '#f59e0b',
      syncMinutes: Number(syncMinutes) > 0 ? Number(syncMinutes) : 60,
      enabled: enabled !== false ? 1 : 0,
      archived: archived === undefined ? (existing?.archived ? 1 : 0) : (archived ? 1 : 0),
    }
    if (existing) {
      this.db.run(
        'UPDATE litellm_providers SET name=?, base_url=?, api_key=?, color=?, sync_minutes=?, enabled=?, archived=?, updated_at=? WHERE id=?',
        [row.name, row.baseUrl, row.apiKey, row.color, row.syncMinutes, row.enabled, row.archived, now, row.id]
      )
      if (existing.enabled && !row.enabled) {
        this.queueCloudPruneCli('litellm:' + row.id, { persist: false })
      }
    } else {
      this.db.run(
        'INSERT INTO litellm_providers (id,name,base_url,api_key,color,sync_minutes,enabled,archived,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [row.id, row.name, row.baseUrl, row.apiKey, row.color, row.syncMinutes, row.enabled, row.archived, now, now]
      )
    }
    this.persist()
    return this.getLitellmProvider(row.id)
  }

  deleteLitellmProvider(id) {
    if (!this._deletedLitellmClis) this._deletedLitellmClis = new Set()
    this._deletedLitellmClis.add('litellm:' + id)
    this.db.run('DELETE FROM litellm_providers WHERE id = ?', [id])
    this.db.run('DELETE FROM litellm_model_settings WHERE provider_id = ?', [id])
    this.db.run('DELETE FROM litellm_usage WHERE provider_id = ?', [id])
    this.queueCloudPruneCli('litellm:' + id, { persist: false })
    this.persist()
  }

  listModelSettings(providerId) {
    return this.rows('SELECT * FROM litellm_model_settings WHERE provider_id = ?', [providerId]).map(mapSettingRow)
  }

  // Hot path for the poller: called on every poll() to re-apply live visibility/rename.
  getModelSettingsMap(providerId) {
    const map = new Map()
    for (const s of this.listModelSettings(providerId)) map.set(s.model, s)
    return map
  }

  saveModelSetting({ providerId, model, visible, displayName }) {
    const v = visible !== false ? 1 : 0
    const name = typeof displayName === 'string' && displayName.trim() ? displayName.trim() : null
    this.db.run(
      `INSERT INTO litellm_model_settings (provider_id, model, visible, display_name) VALUES (?,?,?,?)
       ON CONFLICT(provider_id, model) DO UPDATE SET visible=excluded.visible, display_name=excluded.display_name`,
      [providerId, model, v, name]
    )
    this.queueCloudPruneCli('litellm:' + providerId, { persist: false })
    this.persist()
  }

  // ---- LiteLLM usage archive (see the litellm_usage table comment) --------

  // Every bucket ever seen for this provider, oldest first. The poller seeds
  // itself from this on startup so history the proxy no longer serves still
  // reaches snapshot()/ingest(). Shape matches what saveLitellmUsage takes.
  listLitellmUsage(providerId) {
    return this.rows(
      `SELECT dedup_key, day, ts, model, key_hash, key_alias,
              input, output, cache_read, cache_create, total, cost, turns
         FROM litellm_usage WHERE provider_id = ? ORDER BY ts`,
      [providerId]
    ).map((r) => ({
      dedupKey: r.dedup_key,
      day: r.day,
      ts: r.ts,
      model: r.model,
      keyHash: r.key_hash || null,
      keyAlias: r.key_alias || null,
      input: r.input,
      output: r.output,
      cacheRead: r.cache_read,
      cacheCreate: r.cache_create,
      total: r.total,
      cost: r.cost,
      turns: r.turns,
    }))
  }
  // Stores one fetch. `fromDay` (the first day of the fetched window) is what
  // keeps this an archive rather than an append-only pile: inside the window the
  // API is authoritative, so those days are dropped and rewritten — a bucket
  // deleted server-side disappears here too, and a day whose totals grew is
  // corrected rather than duplicated. Days BEFORE the window are never touched;
  // they only exist here. Omitting `fromDay` upserts without clearing.
  saveLitellmUsage(providerId, buckets, fromDay) {
    this._runTransaction(() => {
      if (fromDay) {
        this.db.run('DELETE FROM litellm_usage WHERE provider_id = ? AND day >= ?', [providerId, fromDay])
      }
      const stmt = this.db.prepare(
        `INSERT INTO litellm_usage
           (dedup_key, provider_id, day, ts, model, key_hash, key_alias,
            input, output, cache_read, cache_create, total, cost, turns)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(dedup_key) DO UPDATE SET
           day=excluded.day, ts=excluded.ts, model=excluded.model,
           key_hash=excluded.key_hash, key_alias=excluded.key_alias,
           input=excluded.input, output=excluded.output,
           cache_read=excluded.cache_read, cache_create=excluded.cache_create,
           total=excluded.total, cost=excluded.cost, turns=excluded.turns`
      )
      try {
        for (const b of buckets || []) {
          stmt.run(sanitizeBindParams([
            b.dedupKey, providerId, b.day, b.ts, b.model, b.keyHash ?? null, b.keyAlias ?? null,
            b.input || 0, b.output || 0, b.cacheRead || 0, b.cacheCreate || 0,
            b.total || 0, b.cost || 0, b.turns || 0,
          ]))
        }
      } finally {
        try { stmt.free() } catch {}
      }
    })
    this.persist()
  }

  // ---- cloud sync (token.chinadong.net / self-hosted tokenstat-web) -------

  // Single-row config; the row is created lazily with defaults on first read.
  getCloudSync() {
    let r = this.rows('SELECT * FROM cloud_sync WHERE id = 1')[0]
    if (!r) {
      this.db.run('INSERT INTO cloud_sync (id) VALUES (1)')
      r = this.rows('SELECT * FROM cloud_sync WHERE id = 1')[0]
    }
    let subsConflict = null
    if (r.subs_conflict_json) {
      try {
        subsConflict = JSON.parse(r.subs_conflict_json)
      } catch {
        subsConflict = null
      }
    }
    let pendingPruneClis = []
    if (r.pending_prune_clis) {
      try {
        const parsed = JSON.parse(r.pending_prune_clis)
        if (Array.isArray(parsed)) {
          pendingPruneClis = [...new Set(parsed.filter((c) => typeof c === 'string' && c.startsWith('litellm:')))]
        }
      } catch {
        pendingPruneClis = []
      }
    }
    return {
      endpoint: r.endpoint || '',
      apiKey: r.api_key || '',
      enabled: !!r.enabled,
      syncMinutes: r.sync_minutes > 0 ? r.sync_minutes : 60,
      fullResync: !!r.full_resync,
      lastSyncAt: r.last_sync_at ?? null,
      lastError: r.last_error || null,
      subsBaseHash: r.subs_base_hash || null,
      subsConflict,
      selectedDevice: r.selected_device || 'account',
      pendingPruneClis,
    }
  }

  // Record an intentional LiteLLM Settings mutation (model hide/rename or
  // provider disable/delete) so the next cloud sync explicitly authorizes
  // pruning ONLY that `litellm:<id>` on the anti-deletion-protected server.
  queueCloudPruneCli(cli, { persist = true } = {}) {
    if (typeof cli !== 'string' || !cli.startsWith('litellm:')) return
    const cur = this.getCloudSync()
    const next = [...new Set([...(cur.pendingPruneClis || []), cli])]
    this.pruneClisGen = (this.pruneClisGen || 0) + 1
    this.fullResyncGen = (this.fullResyncGen || 0) + 1
    this.db.run(
      'UPDATE cloud_sync SET pending_prune_clis=?, full_resync=1 WHERE id=1',
      [JSON.stringify(next)]
    )
    if (persist) this.persist()
  }

  // Any config change flags full_resync so the next push re-sends everything —
  // a new key/endpoint means the cloud side has none (or someone else's window)
  // of this device's history. When the connection identity (endpoint or apiKey)
  // changes, cached remote devices and hourly buckets from the previous account
  // are cleared immediately so they never leak into the new connection's view.
  saveCloudSync({ endpoint, apiKey, enabled, syncMinutes }) {
    const prev = this.getCloudSync() // ensure row
    const nextEndpoint = String(endpoint || '').trim()
    const nextApiKey = String(apiKey || '').trim()
    const connectionChanged = prev.endpoint !== nextEndpoint || prev.apiKey !== nextApiKey
    this.fullResyncGen = (this.fullResyncGen || 0) + 1
    this._runTransaction(() => {
      if (connectionChanged) {
        this.db.run('DELETE FROM cloud_devices')
        this.db.run('DELETE FROM cloud_usage_hourly')
        this.db.run(
          "UPDATE cloud_sync SET endpoint=?, api_key=?, enabled=?, sync_minutes=?, full_resync=1, last_sync_at=NULL, last_error=NULL, subs_base_hash=NULL, subs_conflict_json=NULL, selected_device='account', pending_prune_clis=NULL WHERE id=1",
          [nextEndpoint, nextApiKey, enabled ? 1 : 0, Number(syncMinutes) > 0 ? Number(syncMinutes) : 60]
        )
      } else {
        this.db.run(
          'UPDATE cloud_sync SET endpoint=?, api_key=?, enabled=?, sync_minutes=?, full_resync=1, last_error=NULL WHERE id=1',
          [nextEndpoint, nextApiKey, enabled ? 1 : 0, Number(syncMinutes) > 0 ? Number(syncMinutes) : 60]
        )
      }
    })
    this.persist()
    return this.getCloudSync()
  }

  // Post-sync bookkeeping (lastSyncAt/lastError/fullResync), not user config.
  // `fullResyncGen` (process-local, NOT persisted) counts every raise of the
  // flag: performSync captures it before pushing and clears the flag afterward
  // only if it hasn't moved, so a Settings change landing mid-sync — whose
  // rewritten rows that pass captured too early — is never silently cleared.
  // The flag itself stays SET on disk for the whole pass, so a crash between
  // batches (the first of which already wiped the server with replaceFrom: 0)
  // resumes as a full push on restart.
  updateCloudSyncState({ lastSyncAt, lastError, fullResync, subsBaseHash, subsConflict, pendingPruneClis } = {}) {
    this.getCloudSync() // ensure row
    const sets = []
    const args = []
    if (lastSyncAt !== undefined) { sets.push('last_sync_at=?'); args.push(lastSyncAt) }
    if (lastError !== undefined) { sets.push('last_error=?'); args.push(lastError) }
    if (fullResync !== undefined) { sets.push('full_resync=?'); args.push(fullResync ? 1 : 0) }
    if (subsBaseHash !== undefined) { sets.push('subs_base_hash=?'); args.push(subsBaseHash || null) }
    if (subsConflict !== undefined) { sets.push('subs_conflict_json=?'); args.push(subsConflict ? JSON.stringify(subsConflict) : null) }
    if (pendingPruneClis !== undefined) {
      const clean = Array.isArray(pendingPruneClis)
        ? [...new Set(pendingPruneClis.filter((c) => typeof c === 'string' && c.startsWith('litellm:')))]
        : []
      sets.push('pending_prune_clis=?')
      args.push(clean.length ? JSON.stringify(clean) : null)
      if (clean.length) this.pruneClisGen = (this.pruneClisGen || 0) + 1
    }
    if (fullResync) this.fullResyncGen = (this.fullResyncGen || 0) + 1
    if (!sets.length) return
    this.db.run(`UPDATE cloud_sync SET ${sets.join(', ')} WHERE id=1`, args)
    this.persist()
  }

  // Distinct models ever recorded for one CLI (the Settings model list unions
  // this with the provider's live /model/info so models that were removed from
  // the proxy but still have historical usage stay hide-able/renameable).
  modelsForCli(cli) {
    return this.rows(
      'SELECT model, SUM(total) AS total, SUM(cost) AS cost FROM usage_hourly WHERE cli = ? GROUP BY model ORDER BY total DESC',
      [cli]
    )
  }

  // All hourly rows since fromMs, in the sync API's camelCase shape.
  hourlySince(fromMs) {
    return this.rows(
      'SELECT hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns FROM usage_hourly WHERE hour >= ? ORDER BY hour',
      [fromMs]
    ).map((r) => ({
      hour: r.hour, cli: r.cli, model: r.model,
      input: r.input, output: r.output, cacheRead: r.cache_read, cacheCreate: r.cache_create,
      reasoning: r.reasoning, total: r.total, cost: r.cost, turns: r.turns,
    }))
  }

  // Per-root hourly history for local file-backed sources (Claude Code, Codex,
  // Gemini, AGY) whose transcripts can be pruned or deleted on disk. Falls back
  // to unrooted usage_hourly rows on first upgrade before usage_root_hourly has
  // been populated for that CLI.
  cliHistory(cli) {
    const target = String(cli || '')
    if (!target) return []
    const rooted = this.rows(
      `SELECT hour, cli, root, model, input, output, cache_read, cache_create, reasoning, total, cost, turns, parts_json
       FROM usage_root_hourly
       WHERE cli = ?
       ORDER BY hour ASC`,
      [target]
    ).map((r) => {
      let parts = null
      if (r.parts_json) {
        try {
          parts = JSON.parse(decodeArchiveJson(r.parts_json))
        } catch {
          parts = null
        }
      }
      return {
        hour: r.hour,
        cli: r.cli,
        root: r.root,
        model: r.model,
        input: r.input,
        output: r.output,
        cacheRead: r.cache_read,
        cacheCreate: r.cache_create,
        reasoning: r.reasoning,
        total: r.total,
        cost: r.cost,
        turns: r.turns,
        ...(Array.isArray(parts) ? { parts } : {}),
      }
    })
    if (rooted.length) return rooted
    return this.hourlySince(0).filter((r) => r.cli === target)
  }

  agyHistory() {
    return this.cliHistory('agy')
  }

  _nextCursorArchiveTs() {
    const maxRow = this.rows('SELECT COALESCE(MAX(updated_at), 0) AS m FROM cursor_usage_archive')[0]
    const next = Math.max(Date.now(), (this._cursorArchiveSeq || 0) + 1, (Number(maxRow?.m) || 0) + 1)
    this._cursorArchiveSeq = next
    return next
  }

  _touchCursorArchiveUser(uid, persistIfChanged = false) {
    if (!uid) return false
    const top = this.rows('SELECT user_id FROM cursor_usage_archive ORDER BY updated_at DESC LIMIT 1')[0]
    if (!top || top.user_id === uid) return false
    const existing = this.rows('SELECT user_id FROM cursor_usage_archive WHERE user_id = ?', [uid])[0]
    if (!existing) return false
    const nextTs = this._nextCursorArchiveTs()
    this.db.run('UPDATE cursor_usage_archive SET updated_at = ? WHERE user_id = ?', [nextTs, uid])
    const cached = this._cursorArchiveIndexCache?.get(uid)
    if (cached) cached.updatedAt = nextTs
    if (persistIfChanged) this.persist()
    return true
  }

  setActiveCursorUser(userId) {
    const uid = userId && userId !== 'unknown' ? String(userId) : null
    this._activeCursorUserId = uid
    if (uid) {
      this._touchCursorArchiveUser(uid, true)
    }
  }

  listCursorUsage(userId, legacyRows = null) {
    const uid = userId && userId !== 'unknown' ? String(userId) : null
    if (uid) this._activeCursorUserId = uid
    const row = this.rows('SELECT records_json, backfill_before_ms FROM cursor_usage_archive WHERE user_id = ?', [userId])[0]
    if (row) {
      if (uid) {
        this._touchCursorArchiveUser(uid, false)
      }
      const parsed = JSON.parse(decodeArchiveJson(row.records_json))
      const out = uid ? parsed.map((r) => (r && r.userId === uid ? r : { ...r, userId: uid })) : parsed
      const backfillBeforeMs = Number(row.backfill_before_ms) || 0
      if (backfillBeforeMs > 0) {
        Object.defineProperty(out, 'backfillBeforeMs', { value: backfillBeforeMs, enumerable: false, configurable: true })
      }
      return out
    }
    // Upgrade existing installs without losing older hourly totals. Historical
    // buckets remain aggregates; recent buckets become real request rows.
    if (this.rows('SELECT user_id FROM cursor_usage_archive LIMIT 1').length) return []
    return (legacyRows || this.hourlySince(0)).filter((r) => r.cli === 'cursor').map((r) => ({
      ...r,
      ...(uid ? { userId: uid } : {}),
      ts: r.hour,
      sessionId: 'cloud',
      project: 'cursor',
      dedupKey: `cursor-legacy:${r.hour}:${r.model}`,
    }))
  }

  saveCursorUsage(userId, records, backfillBeforeMs = null) {
    const uid = userId && userId !== 'unknown' ? String(userId) : null
    if (uid) this._activeCursorUserId = uid
    const tagged = uid
      ? (records || []).map((r) => (r && r.userId === uid ? r : { ...r, userId: uid }))
      : records || []
    const resolvedBackfill =
      backfillBeforeMs != null && Number.isFinite(Number(backfillBeforeMs))
        ? Math.max(0, Number(backfillBeforeMs))
        : (records || []).reduce(
            (min, r) => (Number(r?.backfillBeforeMs) > 0 && (min === 0 || r.backfillBeforeMs < min) ? Number(r.backfillBeforeMs) : min),
            Number(records?.backfillBeforeMs) > 0 ? Number(records.backfillBeforeMs) : 0
          )
    const nextJson = JSON.stringify(tagged)
    const existingRow = this.rows('SELECT records_json, backfill_before_ms FROM cursor_usage_archive WHERE user_id = ?', [userId])[0]
    const existingJson = existingRow?.records_json ? decodeArchiveJson(existingRow.records_json) : null
    if (
      existingRow &&
      existingJson === nextJson &&
      (Number(existingRow.backfill_before_ms) || 0) === resolvedBackfill
    ) {
      this._touchCursorArchiveUser(uid || userId, true)
      return
    }
    const historicalCutoff = Date.now() - 6 * 24 * 3600 * 1000
    const histSig = (rows) =>
      (rows || [])
        .filter((r) => r && Number(r.ts ?? r.hour) < historicalCutoff)
        .map((r) => `${r.dedupKey || ''}|${r.ts ?? r.hour}|${r.model || ''}|${r.total || 0}|${r.input || 0}|${r.output || 0}`)
        .sort()
        .join('\n')
    let prevRecords = []
    if (existingJson) {
      try {
        prevRecords = JSON.parse(existingJson)
      } catch {
        prevRecords = []
      }
    }
    const nextHist = histSig(tagged)
    const prevHist = histSig(prevRecords)
    const updatedAt = this._nextCursorArchiveTs()
    this.db.run(
      `INSERT INTO cursor_usage_archive (user_id, records_json, updated_at, backfill_before_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET records_json=excluded.records_json, updated_at=excluded.updated_at, backfill_before_ms=excluded.backfill_before_ms`,
      [userId, encodeArchiveJson(nextJson), updatedAt, resolvedBackfill]
    )
    if (nextHist !== prevHist) {
      this.getCloudSync()
      this.fullResyncGen = (this.fullResyncGen || 0) + 1
      this.db.run('UPDATE cloud_sync SET full_resync = 1 WHERE id = 1')
    }
    this.persist()
  }

  _resolveCursorUserFromRecords(cursorRecs) {
    if (!Array.isArray(cursorRecs) || !cursorRecs.length) return null
    for (let i = cursorRecs.length - 1; i >= 0; i--) {
      const r = cursorRecs[i]
      const uid = r?.userId || r?.cursorUserId || r?.accountId
      if (uid && uid !== 'unknown') return String(uid)
    }
    const archiveMeta = this.rows('SELECT user_id, updated_at, LENGTH(records_json) AS json_len FROM cursor_usage_archive ORDER BY updated_at DESC')
    if (!archiveMeta.length) return null
    if (!this._cursorArchiveIndexCache) this._cursorArchiveIndexCache = new Map()
    const tzKey = currentTzKey()
    let bestUserId = null
    let bestScore = 0
    for (const a of archiveMeta) {
      let idx = this._cursorArchiveIndexCache.get(a.user_id)
      if (!idx || idx.updatedAt !== a.updated_at || idx.jsonLen !== a.json_len || idx.tzKey !== tzKey) {
        const row = this.rows('SELECT records_json FROM cursor_usage_archive WHERE user_id = ?', [a.user_id])[0]
        let parsed = []
        try {
          parsed = JSON.parse(decodeArchiveJson(row?.records_json || '[]'))
        } catch {
          parsed = []
        }
        const aDedupKeys = new Set()
        const aExactKeys = new Set()
        const aHourKeys = new Set()
        for (const ar of parsed) {
          if (ar.dedupKey && !String(ar.dedupKey).startsWith('cursor-legacy:')) aDedupKeys.add(String(ar.dedupKey))
          const ts = ar.ts ?? ar.hour
          if (Number.isFinite(ts)) {
            aExactKeys.add(`${ts}|${ar.model || ''}|${ar.total || 0}`)
            aHourKeys.add(`${floorHourLocal(ts)}|${ar.model || ''}|${ar.total || 0}`)
          }
        }
        idx = {
          updatedAt: a.updated_at,
          jsonLen: a.json_len,
          tzKey,
          length: parsed.length,
          aDedupKeys,
          aExactKeys,
          aHourKeys,
        }
        this._cursorArchiveIndexCache.set(a.user_id, idx)
      }
      const { aDedupKeys, aExactKeys, aHourKeys, length } = idx
      let score = 0
      let matched = 0
      for (const r of cursorRecs) {
        const dk = r.dedupKey && !String(r.dedupKey).startsWith('cursor-legacy:') ? String(r.dedupKey) : ''
        const ts = r.ts ?? r.hour
        if (dk && aDedupKeys.has(dk)) {
          score += 10
          matched++
        } else if (Number.isFinite(ts) && aExactKeys.has(`${ts}|${r.model || ''}|${r.total || 0}`)) {
          score += 2
          matched++
        } else if (Number.isFinite(ts) && aHourKeys.has(`${floorHourLocal(ts)}|${r.model || ''}|${r.total || 0}`)) {
          score += 1
          matched++
        }
      }
      if (matched === cursorRecs.length && length === cursorRecs.length) {
        score += 1
      }
      if (score > bestScore) {
        bestScore = score
        bestUserId = a.user_id
      }
    }
    return bestScore > 0 ? String(bestUserId) : null
  }

  cursorAccountHash(records = null) {
    if (Array.isArray(records)) {
      const passedCursor = records.filter((r) => r && r.cli === 'cursor')
      if (passedCursor.length) {
        const resolved = this._resolveCursorUserFromRecords(passedCursor)
        if (resolved) {
          this._activeCursorUserId = resolved
          return hashCursorAccount(resolved)
        }
      }
    }
    if (this._activeCursorUserId) {
      return hashCursorAccount(this._activeCursorUserId)
    }
    const tzKey = currentTzKey()
    if (
      !Array.isArray(records) &&
      this._cursorHashMemo &&
      this._cursorHashMemo.seq === this._mutationSeq &&
      this._cursorHashMemo.lastIngested === this._lastIngestedRecords &&
      this._cursorHashMemo.tzKey === tzKey
    ) {
      return this._cursorHashMemo.hash
    }
    let hash = ''
    if (Array.isArray(this._lastIngestedRecords)) {
      const ingestedCursor = this._lastIngestedRecords.filter((r) => r && r.cli === 'cursor')
      if (ingestedCursor.length) {
        const resolved = this._resolveCursorUserFromRecords(ingestedCursor)
        hash = resolved ? hashCursorAccount(resolved) : ''
      }
    } else {
      const hourlyCursor = this.rows("SELECT hour, model, total FROM usage_hourly WHERE cli = 'cursor'")
      if (hourlyCursor.length) {
        const resolved = this._resolveCursorUserFromRecords(hourlyCursor)
        if (resolved) hash = hashCursorAccount(resolved)
      }
      if (!hash) {
        const r = this.rows('SELECT user_id FROM cursor_usage_archive ORDER BY updated_at DESC LIMIT 1')[0]
        hash = hashCursorAccount(r?.user_id)
      }
    }
    this._cursorHashMemo = {
      seq: this._mutationSeq,
      lastIngested: this._lastIngestedRecords,
      tzKey,
      hash,
    }
    return hash
  }

  hasMigration(name) {
    return this.rows('SELECT name FROM applied_migrations WHERE name = ?', [name]).length > 0
  }

  markMigration(name, { persist = true } = {}) {
    if (this.hasMigration(name)) return false
    this.db.run('INSERT INTO applied_migrations (name) VALUES (?)', [name])
    if (persist) this.persist()
    return true
  }

  // ---- subscription plans (monthly flat-fee tracking) ---------------------

  listSubscriptions() {
    return this.rows('SELECT * FROM subscriptions ORDER BY created_at ASC').map(mapSubscriptionRow)
  }

  getSubscription(id) {
    const r = this.rows('SELECT * FROM subscriptions WHERE id = ?', [id])[0]
    return r ? mapSubscriptionRow(r) : null
  }

  // id absent -> insert (uuid generated here); id present -> update in place.
  upsertSubscription({ id, groupId, name, monthlyUsd, startDate, active, endDate, bindings, resetPeriods, resetAnchors }) {
    const now = Date.now()
    const existing = id ? this.getSubscription(id) : null
    const group = groupId || existing?.groupId || null
    if (group && !this.listSubscriptions().some((s) => s.groupId === group)) throw new Error('Subscription group no longer exists')
    const validDate = (value) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
      const date = new Date(value + 'T12:00:00Z')
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
    }
    if (!validDate(startDate) || (active === false && (!validDate(endDate) || endDate < startDate))) throw new Error('Invalid purchase period dates')
    // Filtered through RESET_PERIODS and de-duped, in canonical order, so the
    // stored set can't carry junk a hand-edited row (or an older build) put there.
    const periods = RESET_PERIODS.filter((p) => (Array.isArray(resetPeriods) ? resetPeriods : []).includes(p))
    // Anchors are kept only for the periods that actually use one ('5h' is
    // rolling and has none), so a stale anchor can't linger after a period is
    // unticked and silently come back if it's re-ticked later.
    const anchors = {}
    for (const p of periods) {
      const v = resetAnchors && resetAnchors[p]
      if (ANCHORED_PERIODS.includes(p) && typeof v === 'string' && v) anchors[p] = v
    }
    const row = {
      id: existing ? id : id || crypto.randomUUID(),
      name,
      monthlyUsd: Number(monthlyUsd) || 0,
      startDate,
      active: active !== false ? 1 : 0,
      endDate: endDate || null,
      bindings: JSON.stringify(normalizeSubscriptionBindings(bindings)),
      // no windows is stored as NULL so "not tracked" has one representation
      resetPeriods: periods.length ? JSON.stringify(periods) : null,
      resetAnchors: Object.keys(anchors).length ? JSON.stringify(anchors) : null,
    }
    if (existing) {
      this.db.run(
        'UPDATE subscriptions SET name=?, monthly_usd=?, start_date=?, active=?, end_date=?, bindings=?, reset_periods=?, reset_anchors=?, updated_at=? WHERE id=?',
        [row.name, row.monthlyUsd, row.startDate, row.active, row.endDate, row.bindings, row.resetPeriods, row.resetAnchors, now, row.id]
      )
    } else {
      this.db.run(
        'INSERT INTO subscriptions (id,name,monthly_usd,start_date,active,end_date,bindings,reset_periods,reset_anchors,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [row.id, row.name, row.monthlyUsd, row.startDate, row.active, row.endDate, row.bindings, row.resetPeriods, row.resetAnchors, now, now]
      )
    }
    this.db.run('UPDATE subscriptions SET group_id=? WHERE id=?', [group || row.id, row.id])
    // A group is one subscription name with independently editable purchases.
    this.db.run('UPDATE subscriptions SET name=? WHERE group_id=?', [row.name, group || row.id])
    this.persist()
    return this.getSubscription(row.id)
  }

  deleteSubscription(id) {
    this.db.run('DELETE FROM subscriptions WHERE id = ?', [id])
    this.persist()
  }

  // Replace local subscriptions with a canonical list pulled from cloud sync
  // (e.g. on 'use_cloud' or 'merge' conflict resolution), preserving any
  // local-only keyAlias on matching CLI bindings so local LiteLLM key filters
  // aren't lost across round-trips.
  replaceAllSubscriptions(cloudSubs) {
    if (!Array.isArray(cloudSubs)) return this.listSubscriptions()
    const existing = this.listSubscriptions()
    const prevById = new Map(existing.map((s) => [s.id, s]))
    const prevByKey = new Map(existing.map((s) => [`${String(s.name || '').toLowerCase()}|${s.startDate}`, s]))
    const now = Date.now()

    this.db.run('BEGIN')
    try {
      this.db.run('DELETE FROM subscriptions')
      for (const cs of cloudSubs) {
        if (!cs || !cs.name || !cs.startDate) continue
        const prev = prevById.get(cs.id) || prevByKey.get(`${String(cs.name || '').toLowerCase()}|${cs.startDate}`) || null
        const prevAliasByCli = new Map(
          (prev?.bindings || [])
            .filter((b) => b && b.cli && b.keyAlias)
            .map((b) => [b.cli, b.keyAlias])
        )
        const rawBindings = Array.isArray(cs.bindings) && cs.bindings.length
          ? cs.bindings
          : Array.isArray(cs.clis)
            ? cs.clis.map((cli) => ({ cli }))
            : []
        const bindings = normalizeSubscriptionBindings(
          rawBindings
            .filter((b) => b && b.cli)
            .map((b) => ({
              cli: b.cli,
              keyAlias: b.keyAlias || prevAliasByCli.get(b.cli) || prevAliasByCli.get(b.cli === 'chatgpt' ? 'codex' : b.cli) || null,
              models: Array.isArray(b.models) && b.models.length ? b.models : null,
            }))
        )
        const periods = RESET_PERIODS.filter((p) =>
          (Array.isArray(cs.resetPeriods) ? cs.resetPeriods : prev?.resetPeriods || []).includes(p)
        )
        const srcAnchors =
          cs.resetAnchors && typeof cs.resetAnchors === 'object' && !Array.isArray(cs.resetAnchors)
            ? cs.resetAnchors
            : prev?.resetAnchors || {}
        const anchors = {}
        for (const p of periods) {
          const v = srcAnchors && srcAnchors[p]
          if (ANCHORED_PERIODS.includes(p) && typeof v === 'string' && v) anchors[p] = v
        }
        const id = cs.id || prev?.id || crypto.randomUUID()
        const groupId = cs.groupId || prev?.groupId || id
        const active = cs.active !== false ? 1 : 0
        const endDate = active ? null : cs.endDate || prev?.endDate || localDateIso(now)
        const createdAt = Number(cs.createdAt) || prev?.createdAt || now
        const updatedAt = Number(cs.updatedAt) || now
        this.db.run(
          'INSERT INTO subscriptions (id,group_id,name,monthly_usd,start_date,active,end_date,bindings,reset_periods,reset_anchors,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          [
            id,
            groupId,
            String(cs.name).trim(),
            Number(cs.monthlyUsd) || 0,
            cs.startDate,
            active,
            endDate,
            JSON.stringify(bindings),
            periods.length ? JSON.stringify(periods) : null,
            Object.keys(anchors).length ? JSON.stringify(anchors) : null,
            createdAt,
            updatedAt,
          ]
        )
      }
      this.db.run('COMMIT')
    } catch (err) {
      try { this.db.run('ROLLBACK') } catch {}
      throw normalizeSqlError(err)
    }
    this.persist()
    return this.listSubscriptions()
  }

  mergeSubscriptions(groupIds, targetId) {
    const ids = new Set(groupIds || [])
    if (ids.size < 2 || !ids.has(targetId)) throw new Error('Select at least two subscriptions and a target')
    const rows = this.listSubscriptions()
    const target = rows.find((s) => s.groupId === targetId)
    if (!target || [...ids].some((id) => !rows.some((s) => s.groupId === id))) throw new Error('Subscription no longer exists')
    this._runTransaction(() => {
      for (const row of rows) if (ids.has(row.groupId)) {
        this.db.run('UPDATE subscriptions SET group_id=?, name=?, updated_at=? WHERE id=?', [targetId, target.name, Date.now(), row.id])
      }
    })
    this.persist()
    return this.listSubscriptions()
  }

  separateSubscription(id) {
    const row = this.getSubscription(id)
    if (!row) throw new Error('Purchase period no longer exists')
    // Independent identity even when this is the former group's first row.
    this.db.run('UPDATE subscriptions SET group_id=?, updated_at=? WHERE id=?', [crypto.randomUUID(), Date.now(), id])
    this.persist()
    return this.getSubscription(id)
  }

  // ---- multi-device cloud account state -----------------------------------

  saveCloudAccountSync(accountSync, opts = {}) {
    if (!accountSync || !Array.isArray(accountSync.devices)) return
    const snapMap = new Map()
    for (const s of accountSync.snapshots || []) {
      if (s && s.keyId) snapMap.set(s.keyId, s)
    }
    this._runTransaction(() => {
      this.db.run('DELETE FROM cloud_devices')
      const devStmt = this.db.prepare(
        `INSERT INTO cloud_devices (id, name, tz, app_version, last_sync_at, revoked, is_current, status_json, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      )
      try {
        for (const d of accountSync.devices) {
          if (!d || !d.id) continue
          const snap = snapMap.get(d.id)
          const isCur = d.isCurrent || (accountSync.currentKeyId && d.id === accountSync.currentKeyId) ? 1 : 0
          devStmt.run(sanitizeBindParams([
            d.id,
            String(d.name || d.id),
            d.tz || null,
            d.appVersion || null,
            d.lastSyncAt || null,
            d.revoked ? 1 : 0,
            isCur,
            snap?.status ? JSON.stringify(snap.status) : null,
            snap?.updatedAt || d.lastSyncAt || null,
          ]))
        }
      } finally {
        try { devStmt.free() } catch {}
      }

      if (Array.isArray(accountSync.hours)) {
        this.db.run('DELETE FROM cloud_usage_hourly')
        const hStmt = this.db.prepare(
          `INSERT INTO cloud_usage_hourly
             (key_id, hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(key_id, hour, cli, model) DO UPDATE SET
             input=excluded.input, output=excluded.output, cache_read=excluded.cache_read,
             cache_create=excluded.cache_create, reasoning=excluded.reasoning,
             total=excluded.total, cost=excluded.cost, turns=excluded.turns
           WHERE excluded.total > cloud_usage_hourly.total
              OR (excluded.total = cloud_usage_hourly.total AND excluded.turns >= cloud_usage_hourly.turns)`
        )
        try {
          for (const h of accountSync.hours) {
            if (!h || !h.keyId || !Number.isFinite(Number(h.hour)) || !h.cli || !h.model) continue
            hStmt.run(sanitizeBindParams([
              h.keyId,
              Number(h.hour),
              String(h.cli),
              String(h.model),
              Number(h.input) || 0,
              Number(h.output) || 0,
              Number(h.cacheRead) || 0,
              Number(h.cacheCreate) || 0,
              Number(h.reasoning) || 0,
              Number(h.total) || 0,
              Number(h.cost) || 0,
              Number(h.turns) || 0,
            ]))
          }
        } finally {
          try { hStmt.free() } catch {}
        }

        // Reconcile the current device against local usage_hourly using
        // high-water-mark semantics (server's highest token total wins by
        // default):
        // - Preserve every server-backed historical row (including rows pruned
        //   off local disk or LiteLLM archive days beyond the 35-day proxy window).
        // - Drop obsolete `litellm:*` rows ONLY on explicit LiteLLM Settings
        //   mutations (deleted/disabled provider, queued server prune, or
        //   hidden/renamed model).
        // - Merge local rows only when local has a higher token total (or equal
        //   total with >= turns), so mid-flight local growth is preserved while
        //   partial/rebuilt local data never shrinks higher server totals.
        const curDev = accountSync.devices.find(
          (d) => d && d.id && (d.isCurrent || (accountSync.currentKeyId && d.id === accountSync.currentKeyId))
        )
        if (curDev?.id) {
          const localRows = this.rows(
            'SELECT hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns FROM usage_hourly'
          )
          const localKeySet = new Set(localRows.map((r) => `${r.hour}|${r.cli}|${r.model}`))
          const existingCurRows = this.rows(
            'SELECT hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns FROM cloud_usage_hourly WHERE key_id = ?',
            [curDev.id]
          )
          const existingCurMap = new Map(existingCurRows.map((er) => [`${er.hour}|${er.cli}|${er.model}`, er]))
          const { deletedOrDisabledClis, pendingPruneClis, invalidModels } = this._explicitLitellmPruneState()
          const delCloudList = []
          for (const er of existingCurRows) {
            if (!er.cli.startsWith('litellm:')) continue
            const fullKey = `${er.hour}|${er.cli}|${er.model}`
            const explicitDrop =
              deletedOrDisabledClis.has(er.cli) ||
              invalidModels.has(`${er.cli}|${er.model}`) ||
              (pendingPruneClis.has(er.cli) && !localKeySet.has(fullKey))
            if (explicitDrop) {
              delCloudList.push(er)
              existingCurMap.delete(fullKey)
            }
          }
          if (delCloudList.length) {
            const delStmt = this.db.prepare(
              'DELETE FROM cloud_usage_hourly WHERE key_id = ? AND hour = ? AND cli = ? AND model = ?'
            )
            try {
              for (const er of delCloudList) {
                delStmt.run(sanitizeBindParams([curDev.id, er.hour, er.cli, er.model]))
              }
            } finally {
              try { delStmt.free() } catch {}
            }
          }
          const upCloudList = []
          for (const r of localRows) {
            if (r.cli.startsWith('litellm:') && (deletedOrDisabledClis.has(r.cli) || invalidModels.has(`${r.cli}|${r.model}`))) {
              continue
            }
            const fullKey = `${r.hour}|${r.cli}|${r.model}`
            const er = existingCurMap.get(fullKey)
            const forceLitePrune = r.cli.startsWith('litellm:') && pendingPruneClis.has(r.cli)
            const shouldWrite = forceLitePrune ? !sameCloudRow(er, r) : shouldLocalReplaceCloudRow(er, r)
            if (shouldWrite) upCloudList.push(r)
          }
          if (upCloudList.length) {
            const lStmt = this.db.prepare(
              `INSERT OR REPLACE INTO cloud_usage_hourly
                 (key_id, hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
            )
            try {
              for (const r of upCloudList) {
                lStmt.run(sanitizeBindParams([
                  curDev.id,
                  r.hour,
                  r.cli,
                  r.model,
                  r.input,
                  r.output,
                  r.cache_read,
                  r.cache_create,
                  r.reasoning,
                  r.total,
                  r.cost,
                  r.turns,
                ]))
              }
            } finally {
              try { lStmt.free() } catch {}
            }
          }
        }
      }
    })
    this.persist()
  }

  listCloudDevices() {
    if (this._cloudDevicesMemo && this._cloudDevicesMemo.seq === this._mutationSeq) {
      return this._cloudDevicesMemo.devices
    }
    const devices = this.rows(
      'SELECT * FROM cloud_devices ORDER BY is_current DESC, COALESCE(last_sync_at, 0) DESC, name ASC'
    ).map((r) => {
      let status = null
      if (r.status_json) {
        try {
          status = JSON.parse(r.status_json)
        } catch {
          status = null
        }
      }
      return {
        id: r.id,
        name: r.name,
        tz: r.tz || null,
        appVersion: r.app_version || null,
        lastSyncAt: r.last_sync_at ?? null,
        revoked: !!r.revoked,
        isCurrent: !!r.is_current,
        updatedAt: r.updated_at ?? null,
        status,
      }
    })
    this._cloudDevicesMemo = { seq: this._mutationSeq, devices }
    return devices
  }

  resolveDeviceId(deviceId = null) {
    const devices = this.listCloudDevices()
    if (!devices.length) return 'local'
    const raw = deviceId || this.getCloudSync().selectedDevice || 'account'
    if (raw === 'account' || raw === 'local') return raw
    if (devices.some((d) => d.id === raw)) return raw
    return 'account'
  }

  getDeviceViewState() {
    const devices = this.listCloudDevices()
    const selectedDevice = this.resolveDeviceId()
    const cur = devices.find((d) => d.isCurrent) || null
    return {
      selectedDevice,
      hasCloudData: devices.length > 0,
      currentKeyId: cur?.id || null,
      devices: devices.map(({ status, ...rest }) => rest),
    }
  }

  setSelectedDevice(deviceId) {
    this.getCloudSync()
    const next = this.resolveDeviceId(deviceId)
    this.db.run('UPDATE cloud_sync SET selected_device = ? WHERE id = 1', [next])
    this.persist()
    return this.getDeviceViewState()
  }

  // Server-level sources (cursor.com account data and LiteLLM proxy polling)
  // report identical account-wide numbers on every device where they're enabled.
  // In the merged 'account' view, only the most recently synced non-revoked
  // device that has rows for that source is counted — identical to tokenstat-web.
  // Because two devices configuring the same LiteLLM proxy may have generated
  // distinct random UUIDs (`litellm:<uuid-A>` vs `litellm:<uuid-B>`), resolve
  // a shared cross-device source identity (by normalized baseUrl or provider
  // label when metadata establishes they are the same source) before selecting
  // the winning owner device. Unidentified LiteLLM sources retain their own
  // CLI identity so unrelated proxies are never collapsed.
  cloudServerSourceOwners(localRecords = null) {
    const localRef = Array.isArray(localRecords) ? localRecords : null
    if (
      this._cloudOwnersMemo &&
      this._cloudOwnersMemo.seq === this._mutationSeq &&
      this._cloudOwnersMemo.activeCursorUserId === this._activeCursorUserId &&
      this._cloudOwnersMemo.lastIngested === this._lastIngestedRecords &&
      this._cloudOwnersMemo.localRef === localRef
    ) {
      return this._cloudOwnersMemo.owners
    }
    const localProviders = this.listLitellmProviders()
    const devices = this.listCloudDevices()
    const metaByDevCli = new Map()
    const urlByLabel = new Map()
    const localCliByIdentity = new Map()

    const localCursorAcc = this.cursorAccountHash()
    if (localCursorAcc) {
      metaByDevCli.set('local|cursor', { accountId: localCursorAcc })
    }

    for (const p of localProviders) {
      const cli = 'litellm:' + p.id
      const baseUrl = normalizeLitellmBaseUrl(p.baseUrl)
      const label = String(p.name || '').trim().toLowerCase()
      if (baseUrl && label) urlByLabel.set(label, baseUrl)
      metaByDevCli.set(`local|${cli}`, { baseUrl, label })
    }
    for (const d of devices) {
      if (d.isCurrent) {
        if (localCursorAcc) {
          metaByDevCli.set(`${d.id}|cursor`, { accountId: localCursorAcc })
        }
        for (const p of localProviders) {
          const cli = 'litellm:' + p.id
          const baseUrl = normalizeLitellmBaseUrl(p.baseUrl)
          const label = String(p.name || '').trim().toLowerCase()
          metaByDevCli.set(`${d.id}|${cli}`, { baseUrl, label })
        }
      }
      for (const [cli, meta] of Object.entries(d.status?.cliMeta || {})) {
        if (cli === 'cursor') {
          const existing = metaByDevCli.get(`${d.id}|cursor`) || {}
          const rawAcc =
            d.isCurrent && existing.accountId
              ? existing.accountId
              : meta?.accountId || meta?.accountHash || meta?.userId || meta?.sub || existing.accountId
          const accountId = hashCursorAccount(rawAcc)
          if (accountId) {
            metaByDevCli.set(`${d.id}|cursor`, { accountId })
          }
          continue
        }
        if (!cli.startsWith('litellm:')) continue
        const existing = metaByDevCli.get(`${d.id}|${cli}`) || {}
        const baseUrl = normalizeLitellmBaseUrl(meta?.baseUrl || existing.baseUrl)
        const label = String(meta?.label || existing.label || '').trim().toLowerCase()
        if (baseUrl && label) urlByLabel.set(label, baseUrl)
        metaByDevCli.set(`${d.id}|${cli}`, { baseUrl, label })
        if (!metaByDevCli.has(`*|${cli}`)) metaByDevCli.set(`*|${cli}`, { baseUrl, label })
      }
    }

    const cursorRows = this.rows(
      `SELECT h.cli, h.key_id, h.hour,
              SUM(h.total) AS hour_total,
              COALESCE(d.last_sync_at, 0) AS synced
       FROM cloud_usage_hourly h
       JOIN cloud_devices d ON d.id = h.key_id
       WHERE d.revoked = 0 AND h.cli = 'cursor'
       GROUP BY h.cli, h.key_id, h.hour
       ORDER BY synced DESC, h.hour ASC`
    )
    const litellmRows = this.rows(
      `SELECT h.cli, h.key_id,
              (h.hour / 86400000) * 86400000 AS day_bucket,
              SUM(h.total) AS day_total,
              COALESCE(d.last_sync_at, 0) AS synced
       FROM cloud_usage_hourly h
       JOIN cloud_devices d ON d.id = h.key_id
       WHERE d.revoked = 0 AND h.cli LIKE 'litellm:%'
       GROUP BY h.cli, h.key_id, day_bucket
       ORDER BY synced DESC, h.cli ASC`
    )

    const identityFor = (keyId, cli) => {
      if (!isServerSourceCli(cli)) return cli
      if (cli === 'cursor') {
        const m =
          (keyId && metaByDevCli.get(`${keyId}|cursor`)) ||
          (keyId === 'local' ? metaByDevCli.get('local|cursor') : null)
        if (m?.accountId) return `cursor:acct:${m.accountId}`
        return keyId ? `cursor:dev:${keyId}` : 'cursor'
      }
      const m = (keyId && metaByDevCli.get(`${keyId}|${cli}`)) || metaByDevCli.get(`local|${cli}`) || metaByDevCli.get(`*|${cli}`)
      const baseUrl = m?.baseUrl || (m?.label ? urlByLabel.get(m.label) : '')
      if (baseUrl) return `litellm:url:${baseUrl}`
      if (m?.label) return `litellm:label:${m.label}`
      return cli
    }

    const clisByIdentity = new Map()
    const recordIdentityCli = (idKey, cli) => {
      if (!idKey || !cli) return
      let set = clisByIdentity.get(idKey)
      if (!set) {
        set = new Set()
        clisByIdentity.set(idKey, set)
      }
      set.add(cli)
    }

    for (const p of localProviders) {
      const cli = 'litellm:' + p.id
      const idKey = identityFor('local', cli)
      if (!localCliByIdentity.has(idKey)) localCliByIdentity.set(idKey, cli)
      recordIdentityCli(idKey, cli)
    }
    for (const d of devices) {
      for (const cli of Object.keys(d.status?.cliMeta || {})) {
        if (!cli.startsWith('litellm:')) continue
        recordIdentityCli(identityFor(d.id, cli), cli)
      }
    }

    const owners = new Map()
    const canonicalCliByIdentity = new Map()

    // Cursor ownership:
    // - When all devices sharing a Cursor account have aligned hourly bucket
    //   boundaries (same `hour % 3600000`, true for all whole-hour TZs and any
    //   same-offset pair), use exact 1-hour bucket ownership where the highest-
    //   total device wins (tie-breaking by newer sync) — filling multi-day gaps
    //   and partial boundary hours cleanly without touching local-day buckets.
    // - When devices have misaligned sub-hour offsets (e.g. UTC 12:00 vs
    //   Asia/Kolkata 11:30), fall back to newest-synced device UTC-day span
    //   ownership so duplicate offset copies collapse without letting an older
    //   device suppress newly fetched usage on the newest device.
    const cursorEntriesByIdentity = new Map()
    for (const r of cursorRows) {
      const idKey = identityFor(r.key_id, r.cli)
      recordIdentityCli(idKey, r.cli)
      if (!owners.has(idKey)) {
        owners.set(idKey, r.key_id)
        canonicalCliByIdentity.set(idKey, r.cli)
      }
      if (!owners.has(r.cli)) {
        owners.set(r.cli, owners.get(idKey))
      }
      let list = cursorEntriesByIdentity.get(idKey)
      if (!list) {
        list = []
        cursorEntriesByIdentity.set(idKey, list)
      }
      list.push({
        keyId: r.key_id,
        hour: Number(r.hour),
        total: Number(r.hour_total) || 0,
        synced: Number(r.synced) || 0,
      })
    }

    // When merging with fresh local records (recordsForDevice('account')), let
    // the current device's unuploaded local Cursor totals compete for hourly
    // ownership so a fuller local refresh is never discarded in favor of a
    // smaller cloud bucket from an older device.
    if (localRef && localRef.length) {
      const curDev = devices.find((d) => d.isCurrent && !d.revoked)
      if (curDev) {
        const localCursorByHour = new Map()
        for (const r of localRef) {
          if (r?.cli !== 'cursor') continue
          const h = floorHourLocal(r.ts)
          localCursorByHour.set(h, (localCursorByHour.get(h) || 0) + (Number(r.total) || 0))
        }
        if (localCursorByHour.size) {
          const idKey = identityFor(curDev.id, 'cursor')
          recordIdentityCli(idKey, 'cursor')
          if (!owners.has(idKey)) {
            owners.set(idKey, curDev.id)
            canonicalCliByIdentity.set(idKey, 'cursor')
          }
          if (!owners.has('cursor')) {
            owners.set('cursor', owners.get(idKey))
          }
          let list = cursorEntriesByIdentity.get(idKey)
          if (!list) {
            list = []
            cursorEntriesByIdentity.set(idKey, list)
          }
          const maxDevSynced = devices.reduce((m, d) => Math.max(m, Number(d.lastSyncAt) || 0), 0)
          const freshSynced = Math.max(Number(curDev.lastSyncAt) || 0, maxDevSynced) + 1
          for (const [hour, localTotal] of localCursorByHour.entries()) {
            const existing = list.find((e) => e.keyId === curDev.id && e.hour === hour)
            if (existing) {
              if (localTotal > existing.total) existing.total = localTotal
              if (freshSynced > existing.synced) existing.synced = freshSynced
            } else {
              list.push({ keyId: curDev.id, hour, total: localTotal, synced: freshSynced })
            }
          }
        }
      }
    }

    const cursorOwnersByIdentity = new Map()
    const cursorFallbackSegmentsByIdentity = new Map()
    for (const [idKey, entries] of cursorEntriesByIdentity.entries()) {
      const alignments = new Set(entries.map((e) => ((e.hour % 3600000) + 3600000) % 3600000))
      if (alignments.size <= 1) {
        const byHour = new Map()
        for (const e of entries) {
          let byDev = byHour.get(e.hour)
          if (!byDev) {
            byDev = new Map()
            byHour.set(e.hour, byDev)
          }
          const prev = byDev.get(e.keyId)
          if (!prev) {
            byDev.set(e.keyId, { total: e.total, synced: e.synced })
          } else {
            prev.total += e.total
            if (e.synced > prev.synced) prev.synced = e.synced
          }
        }
        const winners = new Map()
        for (const [hour, byDev] of byHour.entries()) {
          let bestKey = null
          let bestTotal = -1
          let bestSynced = -1
          for (const [k, info] of byDev.entries()) {
            if (info.total > bestTotal || (info.total === bestTotal && info.synced > bestSynced)) {
              bestKey = k
              bestTotal = info.total
              bestSynced = info.synced
            }
          }
          if (bestKey) winners.set(hour, bestKey)
        }
        cursorOwnersByIdentity.set(idKey, winners)
      } else {
        // Misaligned sub-hour offsets: newest-synced device owns its covered
        // UTC-day span [minBucket, maxBucket] (covering both start and end of
        // each local hour so cross-midnight half-hour buckets don't leak).
        const byDev = new Map()
        for (const e of entries) {
          const dayStart = serverSourceBucketMs(e.hour)
          const dayEnd = serverSourceBucketMs(e.hour + 3599999)
          const prev = byDev.get(e.keyId)
          if (!prev) {
            byDev.set(e.keyId, { keyId: e.keyId, minBucket: dayStart, maxBucket: dayEnd, synced: e.synced })
          } else {
            if (dayStart < prev.minBucket) prev.minBucket = dayStart
            if (dayEnd > prev.maxBucket) prev.maxBucket = dayEnd
            if (e.synced > prev.synced) prev.synced = e.synced
          }
        }
        const segs = [...byDev.values()].sort((a, b) => b.synced - a.synced)
        cursorFallbackSegmentsByIdentity.set(idKey, segs)
      }
    }

    // LiteLLM ownership:
    // - Inside each device's 35-day proxy refresh window (`[refreshStart, refreshEnd]`),
    //   the newest-synced device is authoritative (suppressing server-deleted or
    //   hidden days inside the fetched window).
    // - Outside all refresh windows (older archived history), use per-UTC-day
    //   ownership so multi-month offline gaps are filled from whichever device
    //   retained that archived day without double-counting overlapping days.
    const litellmDevMetaByIdentity = new Map() // idKey -> Map<keyId, { maxDay, synced }>
    const litellmDayCandidatesByIdentity = new Map() // idKey -> Map<dayBucket, Map<keyId, { total, synced }>>
    for (const r of litellmRows) {
      const idKey = identityFor(r.key_id, r.cli)
      recordIdentityCli(idKey, r.cli)
      if (!owners.has(idKey)) {
        owners.set(idKey, r.key_id)
        canonicalCliByIdentity.set(idKey, localCliByIdentity.get(idKey) || r.cli)
      }
      if (!owners.has(r.cli)) {
        owners.set(r.cli, owners.get(idKey))
      }
      const dayBucket = Number(r.day_bucket)
      const total = Number(r.day_total) || 0
      const synced = Number(r.synced) || 0

      let devMap = litellmDevMetaByIdentity.get(idKey)
      if (!devMap) {
        devMap = new Map()
        litellmDevMetaByIdentity.set(idKey, devMap)
      }
      const prevDev = devMap.get(r.key_id)
      if (!prevDev) {
        devMap.set(r.key_id, { keyId: r.key_id, maxDay: dayBucket, synced })
      } else {
        if (dayBucket > prevDev.maxDay) prevDev.maxDay = dayBucket
        if (synced > prevDev.synced) prevDev.synced = synced
      }

      let byDay = litellmDayCandidatesByIdentity.get(idKey)
      if (!byDay) {
        byDay = new Map()
        litellmDayCandidatesByIdentity.set(idKey, byDay)
      }
      let byDev = byDay.get(dayBucket)
      if (!byDev) {
        byDev = new Map()
        byDay.set(dayBucket, byDev)
      }
      const prevDay = byDev.get(r.key_id)
      if (!prevDay) {
        byDev.set(r.key_id, { total, synced })
      } else {
        prevDay.total += total
        if (synced > prevDay.synced) prevDay.synced = synced
      }
    }

    const REAL_EPOCH_MIN_MS = 946684800000 // 2000-01-01 UTC
    const LITELLM_WINDOW_MS = 34 * 86400000
    const litellmRefreshWindowsByIdentity = new Map()
    for (const [idKey, devMap] of litellmDevMetaByIdentity.entries()) {
      const devs = [...devMap.values()].sort((a, b) => b.synced - a.synced)
      const wins = devs.map((d) => {
        let refreshEnd = d.maxDay
        let refreshStart = d.maxDay - LITELLM_WINDOW_MS
        if (d.synced >= REAL_EPOCH_MIN_MS) {
          const syncDay = serverSourceBucketMs(d.synced)
          if (syncDay >= d.maxDay - 7 * 86400000) {
            refreshEnd = Math.max(d.maxDay, syncDay)
            refreshStart = syncDay - LITELLM_WINDOW_MS
          }
        }
        return { keyId: d.keyId, minBucket: refreshStart, maxBucket: refreshEnd }
      })
      litellmRefreshWindowsByIdentity.set(idKey, wins)
    }

    const litellmArchiveOwnersByIdentity = new Map()
    for (const [idKey, byDay] of litellmDayCandidatesByIdentity.entries()) {
      const winners = new Map()
      for (const [dayBucket, byDev] of byDay.entries()) {
        let bestKey = null
        let bestSynced = -1
        let bestTotal = -1
        for (const [k, info] of byDev.entries()) {
          if (info.synced > bestSynced || (info.synced === bestSynced && info.total > bestTotal)) {
            bestKey = k
            bestSynced = info.synced
            bestTotal = info.total
          }
        }
        if (bestKey) winners.set(dayBucket, bestKey)
      }
      litellmArchiveOwnersByIdentity.set(idKey, winners)
    }

    owners.identityFor = identityFor
    owners.ownerForHour = (idKey, hour) => {
      if (idKey.startsWith('cursor:')) {
        const winners = cursorOwnersByIdentity.get(idKey)
        if (winners && winners.has(Number(hour))) return winners.get(Number(hour))
        const fbSegs = cursorFallbackSegmentsByIdentity.get(idKey)
        if (fbSegs && fbSegs.length) {
          const bucket = serverSourceBucketMs(hour)
          for (const s of fbSegs) {
            if (bucket >= s.minBucket && bucket <= s.maxBucket) return s.keyId
          }
        }
        return owners.get(idKey) || null
      }
      const bucket = serverSourceBucketMs(hour)
      const wins = litellmRefreshWindowsByIdentity.get(idKey)
      if (wins && wins.length) {
        for (const w of wins) {
          if (bucket >= w.minBucket && bucket <= w.maxBucket) return w.keyId
        }
      }
      const arch = litellmArchiveOwnersByIdentity.get(idKey)
      if (arch && arch.has(bucket)) return arch.get(bucket)
      return owners.get(idKey) || null
    }
    owners.canonicalCliFor = (keyId, cli) => {
      if (!String(cli || '').startsWith('litellm:')) return cli
      const idKey = identityFor(keyId, cli)
      return localCliByIdentity.get(idKey) || canonicalCliByIdentity.get(idKey) || cli
    }
    owners.equivalentClisFor = (keyId, cli) => {
      if (!String(cli || '').startsWith('litellm:')) return [cli]
      const idKey = identityFor(keyId, cli)
      const canon = owners.canonicalCliFor(keyId, cli)
      return [...new Set([canon, cli, ...(clisByIdentity.get(idKey) || [])])]
    }
    this._cloudOwnersMemo = {
      seq: this._mutationSeq,
      activeCursorUserId: this._activeCursorUserId,
      lastIngested: this._lastIngestedRecords,
      localRef,
      owners,
    }
    return owners
  }

  // Deduplicated hourly rows for the selected device ('account', '<keyId>', or 'local').
  cloudFilteredRows(deviceId = null, fromMs = null, toMs = null) {
    const eff = this.resolveDeviceId(deviceId)
    if (eff === 'local') {
      const conds = []
      const args = []
      if (fromMs != null) { conds.push('hour >= ?'); args.push(fromMs) }
      if (toMs != null) { conds.push('hour < ?'); args.push(toMs) }
      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
      return this.rows(
        `SELECT hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns
         FROM usage_hourly ${where} ORDER BY hour`,
        args
      )
    }

    const conds = []
    const args = []
    if (eff !== 'account') { conds.push('key_id = ?'); args.push(eff) }
    if (fromMs != null) { conds.push('hour >= ?'); args.push(fromMs) }
    if (toMs != null) { conds.push('hour < ?'); args.push(toMs) }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
    const raw = this.rows(
      `SELECT key_id, hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns
       FROM cloud_usage_hourly ${where} ORDER BY hour`,
      args
    )
    if (eff !== 'account') return raw

    const owners = this.cloudServerSourceOwners()
    const merged = new Map()
    for (const r of raw) {
      if (!keepCloudRow(r, 'account', owners)) continue
      const cli = owners.canonicalCliFor ? owners.canonicalCliFor(r.key_id, r.cli) : r.cli
      const k = `${r.hour}|${cli}|${r.model}`
      let b = merged.get(k)
      if (!b) {
        b = {
          hour: r.hour,
          cli,
          model: r.model,
          input: 0,
          output: 0,
          cache_read: 0,
          cache_create: 0,
          reasoning: 0,
          total: 0,
          cost: 0,
          turns: 0,
        }
        merged.set(k, b)
      }
      b.input += r.input || 0
      b.output += r.output || 0
      b.cache_read += r.cache_read || 0
      b.cache_create += r.cache_create || 0
      b.reasoning += r.reasoning || 0
      b.total += r.total || 0
      b.cost += r.cost || 0
      b.turns += r.turns || 0
    }
    return [...merged.values()].sort((a, b) => a.hour - b.hour)
  }

  _resolveLocalRecords(localRecords = null) {
    if (Array.isArray(localRecords)) return localRecords
    if (Array.isArray(this._lastIngestedRecords)) {
      return this._lastIngestedRecords
    }
    const aliasRows = this.rows(
      `SELECT hour, cli, root, model, input, output, cache_read, cache_create, reasoning, total, cost, turns
       FROM usage_root_hourly
       WHERE root LIKE 'alias:%'
       ORDER BY hour`
    )
    const aliasCovered = new Set()
    const out = []
    for (const r of aliasRows) {
      aliasCovered.add(`${r.hour}|${r.cli}|${r.model}`)
      out.push({
        ts: r.hour,
        hour: r.hour,
        cli: r.cli,
        model: r.model,
        input: r.input || 0,
        output: r.output || 0,
        cacheRead: r.cache_read || 0,
        cacheCreate: r.cache_create || 0,
        reasoning: r.reasoning || 0,
        total: r.total || 0,
        cost: r.cost || 0,
        turns: r.turns || 1,
        sessionId: 'local',
        project: r.root.slice('alias:'.length),
      })
    }
    const hiddenLitellm = new Set()
    const renamedLitellm = new Map()
    for (const s of this.rows('SELECT provider_id, model, visible, display_name FROM litellm_model_settings')) {
      const key = `${s.provider_id}|${s.model}`
      if (s.visible === 0) hiddenLitellm.add(key)
      else if (s.display_name && String(s.display_name).trim()) {
        renamedLitellm.set(key, String(s.display_name).trim())
      }
    }
    const litellmRows = this.rows(
      `SELECT provider_id, ts, model, key_alias, input, output, cache_read, cache_create, total, cost, turns
       FROM litellm_usage
       ORDER BY ts`
    )
    for (const r of litellmRows) {
      const settingKey = `${r.provider_id}|${r.model}`
      if (hiddenLitellm.has(settingKey)) continue
      const cli = 'litellm:' + r.provider_id
      const effModel = renamedLitellm.get(settingKey) || r.model
      const hour = floorHourLocal(r.ts)
      const hKey = `${hour}|${cli}|${effModel}`
      if (aliasCovered.has(hKey)) continue
      aliasCovered.add(hKey)
      out.push({
        ts: r.ts,
        hour,
        cli,
        model: effModel,
        ...(effModel !== r.model ? { rawModel: r.model } : {}),
        input: r.input || 0,
        output: r.output || 0,
        cacheRead: r.cache_read || 0,
        cacheCreate: r.cache_create || 0,
        reasoning: 0,
        total: r.total || 0,
        cost: r.cost || 0,
        turns: r.turns || 1,
        sessionId: 'litellm',
        project: r.key_alias || cli,
      })
    }
    const hourlyRows = this.rows(
      `SELECT hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns
       FROM usage_hourly
       ORDER BY hour`
    )
    for (const r of hourlyRows) {
      if (aliasCovered.has(`${r.hour}|${r.cli}|${r.model}`)) continue
      out.push({
        ts: r.hour,
        hour: r.hour,
        cli: r.cli,
        model: r.model,
        input: r.input || 0,
        output: r.output || 0,
        cacheRead: r.cache_read || 0,
        cacheCreate: r.cache_create || 0,
        reasoning: r.reasoning || 0,
        total: r.total || 0,
        cost: r.cost || 0,
        turns: r.turns || 1,
        sessionId: 'local',
        project: r.cli,
      })
    }
    return out
  }

  // Record objects for subscription cycle / plan breakdown / timeline calculations
  // when viewing 'local', the current device, 'account', or a remote device.
  // Preserves original local records (and their LiteLLM keyAlias in `project`)
  // for the current device and in merged account statistics.
  recordsForDevice(deviceId = null, localRecords = null) {
    const tzKey = currentTzKey()
    const eff = this.resolveDeviceId(deviceId)
    const local = this._resolveLocalRecords(localRecords)
    if (eff === 'local') return local
    const memo = this._recordsForDeviceMemo
    if (
      memo &&
      memo.seq === this._mutationSeq &&
      memo.tzKey === tzKey &&
      memo.eff === eff &&
      memo.localRef === local &&
      memo.localLen === (local ? local.length : 0) &&
      memo.activeCursorUserId === this._activeCursorUserId
    ) {
      return memo.result
    }
    const cacheAndReturn = (result) => {
      this._recordsForDeviceMemo = {
        seq: this._mutationSeq,
        tzKey,
        eff,
        localRef: local,
        localLen: local ? local.length : 0,
        activeCursorUserId: this._activeCursorUserId,
        result,
      }
      return result
    }

    const curDev = this.rows('SELECT id FROM cloud_devices WHERE is_current = 1 LIMIT 1')[0]
    const toCloudRec = (r, cliOverride = null) => {
      const cli = cliOverride || r.cli
      return {
        ts: r.hour,
        hour: r.hour,
        cli,
        ...(Array.isArray(r.cliAliases) && r.cliAliases.length > 1 ? { cliAliases: r.cliAliases } : {}),
        model: r.model,
        ...(r.rawModel && r.rawModel !== r.model ? { rawModel: r.rawModel } : {}),
        input: r.input || 0,
        output: r.output || 0,
        cacheRead: r.cache_read || 0,
        cacheCreate: r.cache_create || 0,
        reasoning: r.reasoning || 0,
        total: r.total || 0,
        cost: r.cost || 0,
        turns: r.turns || 1,
        sessionId: 'cloud',
        project: cli,
      }
    }

    if (curDev?.id && eff === curDev.id) {
      if (!local.length) return cacheAndReturn(this.cloudFilteredRows(eff).map((r) => toCloudRec(r)))
      const localByBucket = new Map()
      for (const r of local) {
        const k = `${floorHourLocal(r.ts)}|${r.cli}|${r.model}`
        let b = localByBucket.get(k)
        if (!b) {
          b = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 0, cost: 0, turns: 0, hasAlias: false }
          localByBucket.set(k, b)
        }
        b.input += r.input || 0
        b.output += r.output || 0
        b.cacheRead += r.cacheRead || 0
        b.cacheCreate += r.cacheCreate || 0
        b.reasoning += r.reasoning || 0
        b.total += r.total || 0
        b.cost += r.cost != null ? r.cost : costFor(r)
        b.turns += r.turns || 1
        if (typeof r.cli === 'string' && r.cli.startsWith('litellm:') && r.project && r.project !== r.cli) {
          b.hasAlias = true
        }
      }
      const replaceBuckets = new Set()
      const extraCloud = []
      for (const r of this.cloudFilteredRows(eff)) {
        const k = `${r.hour}|${r.cli}|${r.model}`
        const loc = localByBucket.get(k)
        if (!loc) {
          extraCloud.push(toCloudRec(r))
        } else if ((r.total || 0) > loc.total) {
          if (!loc.hasAlias) {
            replaceBuckets.add(k)
            extraCloud.push(toCloudRec(r))
          } else {
            extraCloud.push(
              toCloudRec({
                ...r,
                input: Math.max(0, (r.input || 0) - loc.input),
                output: Math.max(0, (r.output || 0) - loc.output),
                cache_read: Math.max(0, (r.cache_read || 0) - loc.cacheRead),
                cache_create: Math.max(0, (r.cache_create || 0) - loc.cacheCreate),
                reasoning: Math.max(0, (r.reasoning || 0) - loc.reasoning),
                total: (r.total || 0) - loc.total,
                cost: Math.max(0, (r.cost || 0) - loc.cost),
                turns: Math.max(1, (r.turns || 1) - loc.turns),
              })
            )
          }
        }
      }
      const kept = replaceBuckets.size
        ? local.filter((r) => !replaceBuckets.has(`${floorHourLocal(r.ts)}|${r.cli}|${r.model}`))
        : local
      return cacheAndReturn([...kept, ...extraCloud])
    }

    if (eff === 'account') {
      const owners = this.cloudServerSourceOwners(local)
      const curKeyId = curDev?.id || null

      // Reconcile local LiteLLM display renames with raw model IDs so local
      // alias deductions match remote aggregates regardless of display settings.
      const rawByIdDisplay = new Map()
      const displayByIdRaw = new Map()
      for (const s of this.rows(
        'SELECT provider_id, model, display_name FROM litellm_model_settings WHERE display_name IS NOT NULL AND display_name != ""'
      )) {
        const cli = 'litellm:' + s.provider_id
        const idKey = owners.identityFor(curKeyId || 'local', cli)
        const disp = String(s.display_name).trim()
        if (disp && s.model) {
          rawByIdDisplay.set(`${idKey}|${disp}`, s.model)
          displayByIdRaw.set(`${idKey}|${s.model}`, disp)
        }
      }
      for (const r of local) {
        if (isServerSourceCli(r.cli) && r.rawModel && r.model && r.rawModel !== r.model) {
          const idKey = owners.identityFor(curKeyId || 'local', r.cli)
          rawByIdDisplay.set(`${idKey}|${r.model}`, r.rawModel)
          displayByIdRaw.set(`${idKey}|${r.rawModel}`, r.model)
        }
      }
      const rawModelFor = (idKey, model, rawModel = null) =>
        rawModel || rawByIdDisplay.get(`${idKey}|${model}`) || model

      const addLocalBucket = (map, key, rec, hasAlias = false) => {
        let b = map.get(key)
        if (!b) {
          b = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 0, cost: 0, turns: 0, hasAlias: false }
          map.set(key, b)
        }
        b.input += rec.input || 0
        b.output += rec.output || 0
        b.cacheRead += rec.cacheRead || 0
        b.cacheCreate += rec.cacheCreate || 0
        b.reasoning += rec.reasoning || 0
        b.total += rec.total || 0
        b.cost += rec.cost != null ? rec.cost : costFor(rec)
        b.turns += rec.turns || 1
        if (hasAlias) b.hasAlias = true
      }

      const keptLocal = [] // { rec, replaceKind, replaceKey }
      const pendingAliasLocal = []
      const localCurDevBuckets = new Map() // hour|cli|model
      const localCursorBuckets = new Map() // idKey|curKeyId|hour|model
      const localLitellmBuckets = new Map() // idKey|curKeyId|hour|rawModel
      for (const r of local) {
        const rHour = floorHourLocal(r.ts)
        if (!isServerSourceCli(r.cli)) {
          const k = `${rHour}|${r.cli}|${r.model}`
          keptLocal.push({ rec: r, replaceKind: 'local', replaceKey: k })
          addLocalBucket(localCurDevBuckets, k, r, false)
          continue
        }
        const idKey = owners.identityFor(curKeyId || 'local', r.cli)
        const ownerAtHour = owners.ownerForHour ? owners.ownerForHour(idKey, rHour) : owners.get(idKey)
        const curOwns = !curKeyId || ownerAtHour === curKeyId || !owners.has(idKey)
        const hasAlias = Boolean(r.project && r.project !== r.cli)
        if (curOwns || hasAlias) {
          const canonCli = owners.canonicalCliFor ? owners.canonicalCliFor(curKeyId || 'local', r.cli) : r.cli
          const cliAliases = owners.equivalentClisFor ? owners.equivalentClisFor(curKeyId || 'local', r.cli) : [canonCli]
          const rawM = rawModelFor(idKey, r.model, r.rawModel)
          const dispM = displayByIdRaw.get(`${idKey}|${rawM}`) || r.model
          const normalizedRec = {
            ...r,
            cli: canonCli,
            model: dispM,
            ...(rawM !== dispM ? { rawModel: rawM } : {}),
            ...(cliAliases.length > 1 ? { cliAliases } : {}),
            project: r.project === r.cli ? canonCli : r.project,
          }
          if (curOwns) {
            if (curKeyId && r.cli === 'cursor') {
              const ck = `${idKey}|${curKeyId}|${rHour}|${r.model}`
              keptLocal.push({ rec: normalizedRec, replaceKind: 'cursor', replaceKey: ck })
              addLocalBucket(localCursorBuckets, ck, normalizedRec, false)
            } else if (curKeyId && r.cli.startsWith('litellm:')) {
              const lk = `${idKey}|${curKeyId}|${rHour}|${rawM}`
              keptLocal.push({ rec: normalizedRec, replaceKind: 'litellm', replaceKey: lk })
              addLocalBucket(localLitellmBuckets, lk, normalizedRec, hasAlias)
            } else {
              keptLocal.push({ rec: normalizedRec, replaceKind: null, replaceKey: null })
            }
          } else {
            const dk = `${serverSourceBucketMs(rHour)}|${canonCli}|${rawM}`
            pendingAliasLocal.push({ rec: normalizedRec, deductKey: dk })
          }
        }
      }

      const replaceCurDevLocal = new Set()
      const replaceCurCursorLocal = new Set()
      const replaceCurLitellmLocal = new Set()
      const rawCloud = this.rows(
        `SELECT key_id, hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns
         FROM cloud_usage_hourly ORDER BY hour`
      )
      const mergedCloud = new Map()
      const bucketsByDeductKey = new Map()
      for (const r of rawCloud) {
        if (!keepCloudRow(r, 'account', owners)) continue
        const idKey = isServerSourceCli(r.cli) ? owners.identityFor(r.key_id, r.cli) : r.cli
        const rawM = isServerSourceCli(r.cli) ? rawModelFor(idKey, r.model) : r.model
        let rowInput = r.input || 0
        let rowOutput = r.output || 0
        let rowCacheRead = r.cache_read || 0
        let rowCacheCreate = r.cache_create || 0
        let rowReasoning = r.reasoning || 0
        let rowTotal = r.total || 0
        let rowCost = r.cost || 0
        let rowTurns = r.turns || 0
        if (isServerSourceCli(r.cli)) {
          if (curKeyId && r.key_id === curKeyId) {
            if (r.cli === 'cursor') {
              const ck = `${idKey}|${r.key_id}|${r.hour}|${r.model}`
              const loc = localCursorBuckets.get(ck)
              if (loc) {
                if (rowTotal <= loc.total) continue
                replaceCurCursorLocal.add(ck)
              }
            } else {
              const lk = `${idKey}|${r.key_id}|${r.hour}|${rawM}`
              const loc = localLitellmBuckets.get(lk)
              if (loc) {
                if (rowTotal <= loc.total) continue
                if (!loc.hasAlias) {
                  replaceCurLitellmLocal.add(lk)
                } else {
                  rowInput = Math.max(0, rowInput - loc.input)
                  rowOutput = Math.max(0, rowOutput - loc.output)
                  rowCacheRead = Math.max(0, rowCacheRead - loc.cacheRead)
                  rowCacheCreate = Math.max(0, rowCacheCreate - loc.cacheCreate)
                  rowReasoning = Math.max(0, rowReasoning - loc.reasoning)
                  rowTotal = rowTotal - loc.total
                  rowCost = Math.max(0, rowCost - loc.cost)
                  rowTurns = Math.max(1, rowTurns - loc.turns)
                }
              }
            }
          }
        } else if (curKeyId && r.key_id === curKeyId) {
          const lk = `${r.hour}|${r.cli}|${r.model}`
          const loc = localCurDevBuckets.get(lk)
          if (loc) {
            if (rowTotal <= loc.total) continue
            replaceCurDevLocal.add(lk)
          }
        }
        const cli = owners.canonicalCliFor ? owners.canonicalCliFor(r.key_id, r.cli) : r.cli
        const eqClis = owners.equivalentClisFor ? owners.equivalentClisFor(r.key_id, r.cli) : [cli]
        const dispM = isServerSourceCli(r.cli) ? (displayByIdRaw.get(`${idKey}|${rawM}`) || r.model) : r.model
        const deductKey = isServerSourceCli(r.cli)
          ? `${serverSourceBucketMs(r.hour)}|${cli}|${rawM}`
          : `${r.hour}|${cli}|${rawM}`
        const k = `${r.hour}|${cli}|${rawM}`
        let b = mergedCloud.get(k)
        if (!b) {
          b = {
            hour: r.hour,
            cli,
            deductKey,
            cliAliases: new Set(eqClis),
            model: dispM,
            rawModel: rawM !== dispM ? rawM : null,
            input: 0,
            output: 0,
            cache_read: 0,
            cache_create: 0,
            reasoning: 0,
            total: 0,
            cost: 0,
            turns: 0,
          }
          mergedCloud.set(k, b)
          let list = bucketsByDeductKey.get(deductKey)
          if (!list) {
            list = []
            bucketsByDeductKey.set(deductKey, list)
          }
          list.push(b)
        } else {
          for (const c of eqClis) b.cliAliases.add(c)
        }
        b.input += rowInput
        b.output += rowOutput
        b.cache_read += rowCacheRead
        b.cache_create += rowCacheCreate
        b.reasoning += rowReasoning
        b.total += rowTotal
        b.cost += rowCost
        b.turns += rowTurns
      }

      const finalLocal = []
      for (const item of keptLocal) {
        if (item.replaceKind === 'local' && replaceCurDevLocal.has(item.replaceKey)) continue
        if (item.replaceKind === 'cursor' && replaceCurCursorLocal.has(item.replaceKey)) continue
        if (item.replaceKind === 'litellm' && replaceCurLitellmLocal.has(item.replaceKey)) continue
        finalLocal.push(item.rec)
      }

      for (const { rec, deductKey } of pendingAliasLocal) {
        const buckets = bucketsByDeductKey.get(deductKey)
        if (!buckets || !buckets.length) continue
        const takeFromBuckets = (bucketField, want) => {
          let rem = want > 0 ? want : 0
          let taken = 0
          for (const b of buckets) {
            if (rem <= 0) break
            const avail = b[bucketField] || 0
            if (avail <= 0) continue
            const d = Math.min(avail, rem)
            b[bucketField] -= d
            rem -= d
            taken += d
          }
          return taken
        }
        const recCost = rec.cost != null ? rec.cost : costFor(rec)
        const input = takeFromBuckets('input', rec.input || 0)
        const output = takeFromBuckets('output', rec.output || 0)
        const cacheRead = takeFromBuckets('cache_read', rec.cacheRead || 0)
        const cacheCreate = takeFromBuckets('cache_create', rec.cacheCreate || 0)
        const reasoning = takeFromBuckets('reasoning', rec.reasoning || 0)
        const total = takeFromBuckets('total', rec.total || 0)
        const cost = takeFromBuckets('cost', recCost || 0)
        const turns = takeFromBuckets('turns', rec.turns || 1)
        if (total > 0 || cost > 0) {
          finalLocal.push({
            ...rec,
            input,
            output,
            cacheRead,
            cacheCreate,
            reasoning,
            total,
            cost,
            turns: turns || 1,
          })
        }
      }

      const cloudRecs = []
      for (const b of mergedCloud.values()) {
        if (b.total > 0 || b.cost > 0) {
          cloudRecs.push(toCloudRec({ ...b, cliAliases: [...b.cliAliases] }))
        }
      }

      return cacheAndReturn([...finalLocal, ...cloudRecs])
    }

    return cacheAndReturn(this.cloudFilteredRows(eff).map((r) => toCloudRec(r)))
  }

  // Exact replica of tokenstat-web/src/lib/usage.js#totalsSince so the desktop
  // client's 日/周/月/全 numbers match the cloud web dashboard 100%.
  cloudTotalsSince(fromMs, deviceId = null, owners = null, toMs = null) {
    const eff = this.resolveDeviceId(deviceId)
    const HOUR_MS = 3600 * 1000
    const hasFrom = Number.isFinite(fromMs) && fromMs > 0
    const hasTo = Number.isFinite(toMs)

    const blankBucket = () => ({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheCreate: 0,
      reasoning: 0,
      total: 0,
      cost: 0,
      turns: 0,
      count: 0,
    })
    if (hasFrom && hasTo && toMs <= fromMs) {
      return { fromMs, perCli: {}, perModel: [], total: blankBucket() }
    }

    const conds = []
    const params = []
    if (eff !== 'local' && eff !== 'account') {
      conds.push('key_id = ?')
      params.push(eff)
    }
    if (hasFrom) {
      conds.push('hour > ?')
      params.push(fromMs - HOUR_MS)
    }
    if (hasTo) {
      conds.push('hour < ?')
      params.push(toMs)
    }
    const where = conds.length ? ` WHERE ${conds.join(' AND ')}` : ''
    const table = eff === 'local' ? 'usage_hourly' : 'cloud_usage_hourly'
    const keyExpr = eff === 'local' ? "'local' AS key_id" : 'key_id'
    const rows = this.rows(
      `SELECT ${keyExpr}, hour, cli, model, input, output, cache_read, cache_create, reasoning, total, cost, turns
       FROM ${table}${where}`,
      params
    )

    const effOwners = eff === 'account' ? (owners || this.cloudServerSourceOwners()) : null
    const perCli = {}
    const perModel = {}
    const total = blankBucket()

    for (const r of rows) {
      const start = hasFrom ? Math.max(r.hour, fromMs) : r.hour
      const end = hasTo ? Math.min(r.hour + HOUR_MS, toMs) : r.hour + HOUR_MS
      if (end <= start) continue
      if (eff === 'account' && !keepCloudRow(r, 'account', effOwners)) continue
      const cli = eff === 'account' && effOwners?.canonicalCliFor ? effOwners.canonicalCliFor(r.key_id, r.cli) : r.cli
      const w = (end - start) / HOUR_MS
      addWeightedBucket(total, r, w)
      addWeightedBucket((perCli[cli] ||= blankBucket()), r, w)
      const mk = `${cli}|${r.model}`
      const mb = (perModel[mk] ||= { cli, model: r.model, pricing: pricingInfoFor(r.model, cli), ...blankBucket() })
      addWeightedBucket(mb, r, w)
    }
    roundWeightedBucket(total)
    for (const b of Object.values(perCli)) roundWeightedBucket(b)
    for (const b of Object.values(perModel)) roundWeightedBucket(b)
    return {
      fromMs,
      perCli,
      perModel: Object.values(perModel).sort((a, b) => b.total - a.total),
      total,
    }
  }

  // Cloud-consistent overview for the tray popup when viewing 'account' (all
  // devices merged) or a specific synced device.
  cloudOverview(deviceId = null, now) {
    const explicitNow = now !== undefined
    if (!explicitNow) now = Date.now()
    const viewState = this.getDeviceViewState()
    const eff = deviceId ? this.resolveDeviceId(deviceId) : viewState.selectedDevice
    if (!viewState.hasCloudData || eff === 'local') return null

    const tzKey = currentTzKey()
    const nowKey = explicitNow ? `exact:${now}` : `bucket:${Math.floor(now / 1000)}`
    if (
      this._cloudOverviewMemo &&
      this._cloudOverviewMemo.seq === this._mutationSeq &&
      this._cloudOverviewMemo.tzKey === tzKey &&
      this._cloudOverviewMemo.eff === eff &&
      this._cloudOverviewMemo.activeCursorUserId === this._activeCursorUserId &&
      this._cloudOverviewMemo.lastIngested === this._lastIngestedRecords &&
      this._cloudOverviewMemo.nowKey === nowKey
    ) {
      return { ...this._cloudOverviewMemo.value, generatedAt: now }
    }

    const owners = eff === 'account' ? this.cloudServerSourceOwners() : null
    // Day covers local 00:00 -> 24:00 ([dayStart, dayEnd)); week and month are
    // rolling 7d / 30d windows ending now; all covers all rows. Matches
    // store.snapshot() and tokenstat-web.
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const nextMidnight = new Date(midnight)
    nextMidnight.setDate(nextMidnight.getDate() + 1)
    const ranges = {
      dayStart: midnight.getTime(),
      dayEnd: nextMidnight.getTime(),
      weekStart: now - 7 * 86400000,
      monthStart: now - 30 * 86400000,
    }
    const dayScope = this.cloudTotalsSince(ranges.dayStart, eff, owners, ranges.dayEnd)
    const weekScope = this.cloudTotalsSince(ranges.weekStart, eff, owners)
    const monthScope = this.cloudTotalsSince(ranges.monthStart, eff, owners)
    const allScope = this.cloudTotalsSince(0, eff, owners)

    const devices = this.listCloudDevices()
    const singleDev = eff === 'account' ? null : devices.find((d) => d.id === eff) || null
    const status =
      eff === 'account'
        ? mergeCloudStatus(devices.filter((d) => !d.revoked && d.status))
        : singleDev?.status
          ? { ...singleDev.status, updatedAt: singleDev.updatedAt || singleDev.lastSyncAt || singleDev.status.generatedAt || 0 }
          : null

    const providerMap = new Map()
    for (const p of this.listLitellmProviders()) {
      if (p.enabled) providerMap.set('litellm:' + p.id, { id: 'litellm:' + p.id, label: p.name, color: p.color })
    }
    for (const [cliId, meta] of Object.entries(status?.cliMeta || {})) {
      if (cliId.startsWith('litellm:')) {
        const canonId = eff === 'account' && owners?.canonicalCliFor ? owners.canonicalCliFor(null, cliId) : cliId
        if (!providerMap.has(canonId)) {
          providerMap.set(canonId, { id: canonId, label: meta.label || canonId, color: meta.color || '#f59e0b' })
        }
      }
    }
    for (const cliId of Object.keys(allScope.perCli || {})) {
      if (cliId.startsWith('litellm:') && !providerMap.has(cliId)) {
        const meta = status?.cliMeta?.[cliId]
        providerMap.set(cliId, { id: cliId, label: meta?.label || cliId, color: meta?.color || '#f59e0b' })
      }
    }

    const statusUpdatedAt = Number(status?.updatedAt || status?.generatedAt) || 0
    const normalizedResets = (status?.resets || []).map((r) => {
      const bindings =
        Array.isArray(r.bindings) && r.bindings.length
          ? r.bindings
          : (r.clis || []).map((cli) => ({ cli, models: null }))
      const fallbackObs = Number(r._updatedAt) || statusUpdatedAt || 0
      return {
        ...r,
        name: r.planName || r.name || 'Plan',
        planName: r.planName || r.name || 'Plan',
        monthlyUsd: Number(r.monthlyUsd) || 0,
        bindings,
        windows: (r.windows || []).map((w) => {
          const period = w.period || (w.label === '5小时' || w.label === '5h' ? '5h' : w.label === '每周' || w.label === 'wk' ? 'weekly' : w.label === '每月' || w.label === 'mo' ? 'monthly' : w.label)
          const periodMs =
            w.periodMs ||
            (period === '5h' ? 5 * 3600 * 1000 : period === 'weekly' ? 7 * 86400 * 1000 : period === 'monthly' ? 30 * 86400 * 1000 : 0)
          const rem = w.remainingPercent ?? w.remainingPct ?? 0
          const end = w.end ?? w.endMs ?? null
          const endMs = Number.isFinite(end) ? end : null
          const observedAt = Number.isFinite(w.observedAt) && w.observedAt > 0 ? w.observedAt : (fallbackObs > 0 ? fallbackObs : null)
          return {
            ...w,
            source: 'live',
            open: endMs == null || endMs > now,
            period,
            periodMs,
            end: endMs,
            endMs,
            remainingPercent: rem,
            remainingPct: rem,
            usedPercent: w.usedPercent ?? Math.max(0, 100 - rem),
            ...(observedAt != null ? { observedAt } : {}),
            tokens: w.tokens || 0,
            cost: w.cost || 0,
          }
        }).filter((w) => w.open),
        renewal: r.renewal
          ? {
              ...r.renewal,
              end: r.renewal.end ?? r.renewal.endMs ?? null,
              endMs: r.renewal.endMs ?? r.renewal.end ?? null,
              periodMs: r.renewal.periodMs || 30 * 86400 * 1000,
              cost: r.renewal.cost || 0,
              tokens: r.renewal.tokens || 0,
            }
          : null,
      }
    })

    const result = {
      generatedAt: now,
      isCloudOverview: true,
      selectedDevice: eff,
      deviceView: { ...viewState, selectedDevice: eff },
      ranges,
      totals: {
        all: allScope.total,
        today: dayScope.total,
        week: weekScope.total,
        month: monthScope.total,
      },
      perCli: allScope.perCli,
      todayPerCli: dayScope.perCli,
      weekPerCli: weekScope.perCli,
      monthPerCli: monthScope.perCli,
      perModel: allScope.perModel,
      todayPerModel: dayScope.perModel,
      weekPerModel: weekScope.perModel,
      monthPerModel: monthScope.perModel,
      providers: [...providerMap.values()],
      cloudStatus: status,
      cloudResets: normalizedResets,
      chatgpt: status?.chatgpt || null,
    }
    this._cloudOverviewMemo = {
      seq: this._mutationSeq,
      tzKey,
      eff,
      activeCursorUserId: this._activeCursorUserId,
      lastIngested: this._lastIngestedRecords,
      nowKey,
      value: result,
    }
    return result
  }

  // ---- queries for the report ---------------------------------------------

  _rowsOnce(sql, params = []) {
    this._ensureOpen()
    let stmt = null
    try {
      stmt = this.db.prepare(sql)
      if (params && params.length) stmt.bind(sanitizeBindParams(params))
      const out = []
      while (stmt.step()) out.push(stmt.getAsObject())
      return out
    } catch (err) {
      throw normalizeSqlError(err)
    } finally {
      if (stmt) {
        try { stmt.free() } catch {}
      }
    }
  }

  rows(sql, params = []) {
    try {
      return this._rowsOnce(sql, params)
    } catch (err) {
      if (!this._recovering && /no such table/i.test(err?.message || '')) {
        this._recovering = true
        try {
          const check = this._rowsOnce(
            "SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name IN ('usage_hourly','cloud_sync')"
          )[0]
          if ((Number(check?.c) || 0) < 2) {
            console.error('usage db missing core tables; reopening from disk and re-running schema:', err.message)
            this._reopenFromDisk()
            return this._rowsOnce(sql, params)
          }
        } catch (recoverErr) {
          console.error('usage db table recovery failed:', recoverErr)
        } finally {
          this._recovering = false
        }
      }
      throw err
    }
  }

  // Per-hour-per-model rows for one local day (dayStart = local midnight ms).
  hourly(dayStartMs, deviceId = null) {
    const end = dayStartMs + 24 * 3600 * 1000
    const eff = this.resolveDeviceId(deviceId)
    if (eff === 'local') {
      return this.rows(
        'SELECT hour, cli, model, total, cost, turns FROM usage_hourly WHERE hour >= ? AND hour < ? ORDER BY hour',
        [dayStartMs, end]
      )
    }
    return this.cloudFilteredRows(eff, dayStartMs, end).map((r) => ({
      hour: r.hour,
      cli: r.cli,
      model: r.model,
      total: r.total,
      cost: r.cost,
      turns: r.turns,
    }))
  }

  // Per-day-per-cli totals across a range (for the trend chart).
  daily(fromMs, toMs, deviceId = null) {
    const eff = this.resolveDeviceId(deviceId)
    const rows =
      eff === 'local'
        ? this.rows(
            'SELECT hour, cli, SUM(total) AS total, SUM(cost) AS cost, SUM(turns) AS turns FROM usage_hourly WHERE hour >= ? AND hour < ? GROUP BY hour, cli',
            [fromMs, toMs]
          )
        : this.cloudFilteredRows(eff, fromMs, toMs)
    // collapse hours into local days
    const byDay = new Map()
    for (const r of rows) {
      const day = floorDayLocal(r.hour)
      const k = day + '|' + r.cli
      const cur = byDay.get(k) || { day, cli: r.cli, total: 0, cost: 0, turns: 0 }
      cur.total += r.total
      cur.cost += r.cost
      cur.turns += r.turns
      byDay.set(k, cur)
    }
    return [...byDay.values()].sort((a, b) => a.day - b.day)
  }

  // Per-model totals across a range (for the breakdown table / pie).
  models(fromMs, toMs, deviceId = null) {
    const eff = this.resolveDeviceId(deviceId)
    if (eff === 'local') {
      return this.rows(
        `SELECT cli, model,
                SUM(input) AS input, SUM(output) AS output,
                SUM(cache_read) AS cacheRead, SUM(cache_create) AS cacheCreate,
                SUM(total) AS total, SUM(cost) AS cost, SUM(turns) AS turns
         FROM usage_hourly WHERE hour >= ? AND hour < ? GROUP BY cli, model ORDER BY total DESC`,
        [fromMs, toMs]
      ).map((m) => ({ ...m, pricing: pricingInfoFor(m.model, m.cli) }))
    }
    const rows = this.cloudFilteredRows(eff, fromMs, toMs)
    const byModel = new Map()
    for (const r of rows) {
      const k = `${r.cli}|${r.model}`
      const cur = byModel.get(k) || {
        cli: r.cli,
        model: r.model,
        pricing: pricingInfoFor(r.model, r.cli),
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreate: 0,
        total: 0,
        cost: 0,
        turns: 0,
      }
      cur.input += r.input || 0
      cur.output += r.output || 0
      cur.cacheRead += r.cache_read || 0
      cur.cacheCreate += r.cache_create || 0
      cur.total += r.total || 0
      cur.cost += r.cost || 0
      cur.turns += r.turns || 0
      byModel.set(k, cur)
    }
    return [...byModel.values()].sort((a, b) => b.total - a.total)
  }

  // Earliest recorded hour (for default ranges / "since" label).
  span(deviceId = null) {
    const eff = this.resolveDeviceId(deviceId)
    if (eff === 'local') {
      const r = this.rows('SELECT MIN(hour) AS min, MAX(hour) AS max FROM usage_hourly')[0]
      return { min: r?.min ?? null, max: r?.max ?? null }
    }
    const rows = this.cloudFilteredRows(eff)
    if (!rows.length) return { min: null, max: null }
    return { min: rows[0].hour, max: rows[rows.length - 1].hour }
  }
}

const _floorHourCache = new Map()
const _floorDayCache = new Map()
const _tzProbeA = new Date(1704067200000)
const _tzProbeB = new Date(1719792000000)
let _tzEnv = undefined
let _tzOffA = 0
let _tzOffB = 0
let _tzKey = ''

function currentTzKey() {
  const env = process.env.TZ || ''
  _tzProbeA.setTime(1704067200000)
  _tzProbeB.setTime(1719792000000)
  const offA = _tzProbeA.getTimezoneOffset()
  const offB = _tzProbeB.getTimezoneOffset()
  if (env !== _tzEnv || offA !== _tzOffA || offB !== _tzOffB) {
    _tzEnv = env
    _tzOffA = offA
    _tzOffB = offB
    let iana = ''
    try {
      iana = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
    } catch {}
    _tzKey = `${env}|${offA}|${offB}|${iana}`
    _floorHourCache.clear()
    _floorDayCache.clear()
  }
  return _tzKey
}

function floorHourLocalFast(ts) {
  const q = Math.floor(ts / 900000)
  let h = _floorHourCache.get(q)
  if (h !== undefined) return h
  const d = new Date(ts)
  d.setMinutes(0, 0, 0)
  h = d.getTime()
  if (_floorHourCache.size > 50000) _floorHourCache.clear()
  _floorHourCache.set(q, h)
  return h
}

export function floorHourLocal(ts) {
  currentTzKey()
  return floorHourLocalFast(ts)
}

function encodePartsJson(parts) {
  if (!Array.isArray(parts) || !parts.length) return null
  const raw = JSON.stringify(parts)
  return raw.length > 512 ? encodeArchiveJson(raw) : raw
}

function fnv1aUpdate(h, str) {
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h
}

function rootBucketSignature(rb) {
  let ph = 2166136261
  for (let i = 0; i < rb.parts.length; i++) {
    const p = rb.parts[i]
    if (p.dedupKey) ph = fnv1aUpdate(ph, p.dedupKey)
    ph = Math.imul(ph ^ (p.total || 0), 16777619) >>> 0
    ph = Math.imul(ph ^ (p.turns || 1), 16777619) >>> 0
    if (p.minTs != null) ph = Math.imul(ph ^ (p.minTs % 2147483647), 16777619) >>> 0
    if (p.maxTs != null) ph = Math.imul(ph ^ (p.maxTs % 2147483647), 16777619) >>> 0
  }
  return `${rb.input}|${rb.output}|${rb.cacheRead}|${rb.cacheCreate}|${rb.reasoning}|${rb.total}|${rb.turns}|${Math.round(rb.cost * 1e6)}|${rb.parts.length}|${ph}`
}

export function floorDayLocal(ts) {
  currentTzKey()
  const q = Math.floor(ts / 900000)
  let day = _floorDayCache.get(q)
  if (day !== undefined) return day
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  day = d.getTime()
  if (_floorDayCache.size > 50000) _floorDayCache.clear()
  _floorDayCache.set(q, day)
  return day
}

function localDateIso(ms = Date.now()) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function mapProviderRow(r) {
  return {
    id: r.id,
    name: r.name,
    baseUrl: r.base_url,
    apiKey: r.api_key,
    color: r.color,
    syncMinutes: r.sync_minutes,
    enabled: !!r.enabled,
    archived: !!r.archived,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function mapSettingRow(r) {
  return { model: r.model, visible: !!r.visible, displayName: r.display_name || null }
}

// Always a canonically-ordered, valid subset — a malformed or hand-edited value
// degrades to "no quota windows" rather than throwing on the popup's hot path.
function parseResetPeriods(raw) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return RESET_PERIODS.filter((p) => parsed.includes(p))
  } catch {
    return []
  }
}

// Always an object keyed by anchored periods only; malformed JSON degrades to
// "no anchors" rather than throwing on the popup's hot path.
function parseResetAnchors(raw) {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const p of ANCHORED_PERIODS) if (typeof parsed[p] === 'string' && parsed[p]) out[p] = parsed[p]
    return out
  } catch {
    return {}
  }
}

// ChatGPT is no longer a statistics source. Existing plans that still bind
// `chatgpt` are treated as Codex bindings so live quota, fees, and usage
// ownership stay on the Codex / ChatGPT Plus card.
function normalizeSubscriptionBindings(bindings) {
  const out = []
  const seen = new Set()
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (!binding || !binding.cli) continue
    const cli = binding.cli === 'chatgpt' ? 'codex' : binding.cli
    const next = { ...binding, cli }
    const key = JSON.stringify([cli, next.keyAlias || '', Array.isArray(next.models) ? next.models : null])
    if (seen.has(key)) continue
    seen.add(key)
    out.push(next)
  }
  return out
}

function mapSubscriptionRow(r) {
  let bindings = []
  try {
    const parsed = JSON.parse(r.bindings)
    if (Array.isArray(parsed)) bindings = parsed
  } catch {
    // malformed JSON in a hand-edited DB: treat as no bindings
  }
  bindings = normalizeSubscriptionBindings(bindings)
  return {
    id: r.id,
    name: r.name,
    monthlyUsd: r.monthly_usd,
    groupId: r.group_id || r.id,
    startDate: r.start_date,
    active: !!r.active,
    endDate: r.end_date || null,
    bindings,
    resetPeriods: parseResetPeriods(r.reset_periods),
    resetAnchors: parseResetAnchors(r.reset_anchors),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function normalizeLitellmBaseUrl(raw) {
  let s = String(raw || '').trim().replace(/\/+$/, '').toLowerCase()
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s
  return s
}

function deterministicLitellmId(baseUrl) {
  const normUrl = normalizeLitellmBaseUrl(baseUrl)
  if (!normUrl) return crypto.randomUUID()
  const h = crypto.createHash('sha256').update('litellm-provider:' + normUrl).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

function sameCloudRow(er, loc) {
  if (!er) return false
  const locCacheRead = loc.cacheRead ?? loc.cache_read ?? 0
  const locCacheCreate = loc.cacheCreate ?? loc.cache_create ?? 0
  return (
    er.input === (loc.input || 0) &&
    er.output === (loc.output || 0) &&
    er.cache_read === locCacheRead &&
    er.cache_create === locCacheCreate &&
    er.reasoning === (loc.reasoning || 0) &&
    er.total === (loc.total || 0) &&
    er.turns === (loc.turns || 0) &&
    Math.abs((er.cost || 0) - (loc.cost || 0)) <= 1e-6
  )
}

// High-water-mark check mirroring tokenstat-web/src/lib/sync.js: local usage
// updates a cloud row only when local has strictly more tokens, or equal tokens
// with >= turns and changed breakdown/cost. Higher server totals win by default.
function shouldLocalReplaceCloudRow(er, loc) {
  if (!er) return true
  const locTotal = Number(loc.total) || 0
  const erTotal = Number(er.total) || 0
  if (locTotal > erTotal) return true
  if (locTotal < erTotal) return false
  const locTurns = Number(loc.turns) || 0
  const erTurns = Number(er.turns) || 0
  if (locTurns > erTurns) return true
  if (locTurns < erTurns) return false
  return !sameCloudRow(er, loc)
}

function isServerSourceCli(cli) {
  return cli === 'cursor' || (typeof cli === 'string' && cli.startsWith('litellm:'))
}

function hashCursorAccount(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (/^[0-9a-f]{16,64}$/i.test(s)) return s.toLowerCase()
  return crypto.createHash('sha256').update('cursor-account:' + s).digest('hex').slice(0, 24)
}

function serverSourceBucketMs(hour) {
  return Math.floor(Number(hour) / 86400000) * 86400000
}

function keepCloudRow(r, deviceId, owners) {
  if (deviceId && deviceId !== 'account') return r.key_id === deviceId
  if (isServerSourceCli(r.cli)) {
    const idKey = owners?.identityFor ? owners.identityFor(r.key_id, r.cli) : r.cli
    if (owners?.ownerForHour) return owners.ownerForHour(idKey, r.hour) === r.key_id
    return owners.get(idKey) === r.key_id
  }
  return true
}

function addWeightedBucket(b, r, w = 1) {
  b.input += (r.input || 0) * w
  b.output += (r.output || 0) * w
  b.cacheRead += (r.cache_read || 0) * w
  b.cacheCreate += (r.cache_create || 0) * w
  b.reasoning += (r.reasoning || 0) * w
  b.total += (r.total || 0) * w
  b.cost += (r.cost || 0) * w
  b.turns += (r.turns || 0) * w
  b.count += (r.turns || 0) * w
}

function roundWeightedBucket(b) {
  b.input = Math.round(b.input)
  b.output = Math.round(b.output)
  b.cacheRead = Math.round(b.cacheRead)
  b.cacheCreate = Math.round(b.cacheCreate)
  b.reasoning = Math.round(b.reasoning)
  b.total = Math.round(b.total)
  b.cost = Math.round(b.cost * 100) / 100
  b.turns = Math.round(b.turns)
  b.count = Math.round(b.count)
}

const FALLBACK_MAX_AGE_MS = 30 * 24 * 3600 * 1000

function windowIsPast(w, now) {
  const end = w?.endMs ?? w?.end
  return Number.isFinite(end) && end <= now
}

function appendArchivePart(rb, part) {
  if (!part) return
  const key = part.dedupKey || null
  const isSession = typeof key === 'string' && key.startsWith('session:')
  const hasMin = isSession && Number.isFinite(part.minTs)
  const hasMax = isSession && Number.isFinite(part.maxTs)
  const entry = {
    dedupKey: key,
    input: part.input || 0,
    output: part.output || 0,
    cacheRead: part.cacheRead || 0,
    cacheCreate: part.cacheCreate || 0,
    reasoning: part.reasoning || 0,
    total: part.total || 0,
    turns: part.turns || 1,
    ...(hasMin ? { minTs: part.minTs } : {}),
    ...(hasMax ? { maxTs: part.maxTs } : {}),
  }
  if (!key) {
    rb.parts.push(entry)
    return
  }
  const existing = rb.partsByKey.get(key)
  if (!existing) {
    rb.partsByKey.set(key, entry)
    rb.parts.push(entry)
    return
  }
  if (isSession || key.startsWith('history:')) {
    existing.input += entry.input
    existing.output += entry.output
    existing.cacheRead += entry.cacheRead
    existing.cacheCreate += entry.cacheCreate
    existing.reasoning += entry.reasoning
    existing.total += entry.total
    existing.turns += entry.turns
    if (isSession) {
      if (hasMin) existing.minTs = Number.isFinite(existing.minTs) ? Math.min(existing.minTs, entry.minTs) : entry.minTs
      if (hasMax) existing.maxTs = Number.isFinite(existing.maxTs) ? Math.max(existing.maxTs, entry.maxTs) : entry.maxTs
    }
  }
}

function mergeCloudStatus(devicesWithStatus) {
  if (!devicesWithStatus.length) return null
  const sorted = [...devicesWithStatus].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
  const cliMeta = {}
  for (const d of sorted) Object.assign(cliMeta, d.status?.cliMeta || {})
  const newest = sorted[sorted.length - 1]
  const cutoff = (newest.updatedAt || 0) - FALLBACK_MAX_AGE_MS
  const eligible = [...sorted].reverse().filter((d) => (d.updatedAt || 0) >= cutoff)
  const newestWith = (field) =>
    eligible.find((d) => Array.isArray(d.status?.[field]) && d.status[field].length) || null
  const resetsSrc = newestWith('resets')

  const entryClis = (item) =>
    new Set(
      (item?.bindings || [])
        .map((b) => b?.cli)
        .concat(item?.clis || [])
        .filter(Boolean)
    )
  const clisOverlap = (a, b) => {
    for (const c of a) {
      if (b.has(c)) return true
    }
    return false
  }
  const sameResetEntry = (a, b) => {
    if (
      (a.id && (b.id === a.id || b.groupId === a.id)) ||
      (a.groupId && (b.groupId === a.groupId || b.id === a.groupId))
    ) {
      return true
    }
    const nameA = String(a.planName || a.name || '').trim().toLowerCase()
    const nameB = String(b.planName || b.name || '').trim().toLowerCase()
    const clisA = entryClis(a)
    const clisB = entryClis(b)
    if (nameA && nameA === nameB && (!clisA.size || !clisB.size || clisOverlap(clisA, clisB))) {
      return true
    }
    if (!(Number(a.monthlyUsd) > 0) && !(Number(b.monthlyUsd) > 0) && clisA.size && clisOverlap(clisA, clisB)) {
      return true
    }
    return false
  }

  const now = Date.now()
  const mergedResets = []
  let mergedChatgpt = null
  for (const d of eligible) {
    const devUpdatedAt = Number(d.updatedAt || d.lastSyncAt || d.status?.generatedAt) || 0
    if (d.status?.chatgpt) {
      const candidate =
        Number(d.status.chatgpt.fetchedAt) > 0
          ? d.status.chatgpt
          : { ...d.status.chatgpt, fetchedAt: devUpdatedAt }
      mergedChatgpt = pickFresherChatgptSnapshot(mergedChatgpt, candidate)
    }
    for (const r of d.status?.resets || []) {
      if (!r || typeof r !== 'object') continue
      const existing = mergedResets.find((m) => sameResetEntry(m, r))
      const freshWindows = (r.windows || [])
        .filter((w) => !windowIsPast(w, now))
        .map((w) => {
          const period =
            w.period ||
            (w.label === '5小时' || w.label === '5h'
              ? '5h'
              : w.label === '每周' || w.label === 'wk'
                ? 'weekly'
                : w.label === '每月' || w.label === 'mo'
                  ? 'monthly'
                  : w.label)
          const obs = Number.isFinite(w.observedAt) && w.observedAt > 0 ? w.observedAt : devUpdatedAt
          return { ...w, period, ...(obs > 0 ? { observedAt: obs } : {}) }
        })
      const freshRenewal = r.renewal && !windowIsPast(r.renewal, now) ? r.renewal : null
      if (!existing) {
        mergedResets.push({ ...r, windows: freshWindows, renewal: freshRenewal, _updatedAt: devUpdatedAt })
      } else {
        if (freshWindows.length) {
          existing.windows = mergeFresherLiveWindows(existing.windows || [], freshWindows, {
            fallbackA: existing._updatedAt || 0,
            fallbackB: devUpdatedAt,
            preferAOnTie: true,
            now,
          })
        }
        if (!existing.renewal && freshRenewal) {
          existing.renewal = freshRenewal
        }
      }
    }
  }

  return {
    updatedAt: newest.updatedAt,
    appVersion: newest.status?.appVersion || newest.appVersion || null,
    cliMeta,
    resets: foldChatgptLiveIntoCodex(mergedResets, { now }),
    plans: newestWith('plans')?.status?.plans || [],
    resetsTz: resetsSrc?.tz || null,
    ...(mergedChatgpt ? { chatgpt: mergedChatgpt } : {}),
  }
}
