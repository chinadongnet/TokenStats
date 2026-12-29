import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { EventEmitter } from 'node:events'
import { claude } from './parsers/claude.js'
import { codex, exportCodexLimitsState, importCodexLimitsState } from './parsers/codex.js'
import { zstdToString } from './zstdText.js'
import { geminiJsonl, geminiJson } from './parsers/gemini.js'
import { antigravity } from './parsers/antigravity.js'
import { cursor } from './parsers/cursor.js'
import { costFor, pricingInfoFor } from './pricing.js'
import { CLIS } from './paths.js'
import { writeFileAtomic, writeFileAtomicSync } from './atomicWrite.js'

const gzipAsync = promisify(zlib.gzip)
const gunzipAsync = promisify(zlib.gunzip)

const PARSERS = [claude, codex, geminiJsonl, geminiJson, antigravity, cursor]

// How often the local sweep re-checks known files (see start()). Native
// recursive fs.watch already handles normal writes within ~400ms; this sweep is
// the fallback for Windows writers that append without advancing mtime (Codex
// rollouts, open SQLite WAL files). Routine 8s sweeps only stat new, live-WAL,
// Codex, or recently-active (2h) files; every ~64s stats all files; every ~10m
// also checks headers of 24h-warm DBs.
export const SWEEP_MS = 8 * 1000
const FULL_STAT_EVERY_SWEEPS = 8 // ~64s full stat across all files
const FULL_SIG_EVERY_SWEEPS = 75 // ~10 min header sweep for 24h-warm DBs
const HOT_STAT_WINDOW_MS = 2 * 3600 * 1000
const RECENT_SIG_WINDOW_MS = 15 * 60 * 1000
const COLD_FULL_SIG_WINDOW_MS = 24 * 3600 * 1000
const LARGE_WATCH_BYTES = 4 * 1024 * 1024
const LARGE_WATCH_COOLDOWN_MS = 5000
const SCAN_CONCURRENCY = 8
// Bump when a parser starts ignoring records that older caches still hold
// (Codex ambient suggestion lines, including ignored turn keys in file state).
const PARSE_CACHE_VERSION = 3

// In-memory index of every parsed file:
//   path -> { parser, size, mtimeMs, state, records[] }
// JSONL files are tailed incrementally from the last byte offset; JSON files
// (Gemini) are re-parsed whole. Aggregation is computed on demand from records.
export class Store extends EventEmitter {
  constructor({ cachePath = null } = {}) {
    super()
    this.files = new Map()
    this.history = new Map()
    this.watchers = []
    this._scanTimer = null
    this._pollTimers = []
    this._ingesting = new Map()
    this._cachePath = cachePath
    this._cacheDirty = false
    this._cacheLoaded = false
    this._cacheSaveTimer = null
    this._cacheSaving = null
    // Pollers are usage sources with no local files to watch — currently just
    // LiteLLM providers, whose usage lives entirely on the proxy server(s).
    // Unlike PARSERS this is NOT a static list: each LiteLLM provider row in
    // the Settings DB becomes its own poller with a dynamic `litellm:<id>`
    // cli id, so index.js rebuilds this array (via setPollers()) whenever
    // providers are added/edited/removed/toggled. Each entry exposes `cli`
    // and an async `poll()` returning that source's current full record set.
    this.pollers = []
  }

  // ---- persistent per-file parse cache ------------------------------------

  async loadCache() {
    if (!this._cachePath) return false
    try {
      const gz = await fsp.readFile(this._cachePath)
      const raw = await gunzipAsync(gz)
      const doc = JSON.parse(raw.toString('utf8'))
      if (!doc || doc.version !== PARSE_CACHE_VERSION || !Array.isArray(doc.files)) return false
      if (doc.codexLimits) importCodexLimitsState(doc.codexLimits)
      const savedAt = Number(doc.savedAt) || 0
      let restored = 0
      for (const row of doc.files) {
        if (!Array.isArray(row) || row.length < 7) continue
        const [file, size, mtimeMs, sidecarsSig, signature, state, records] = row
        if (typeof file !== 'string' || !Array.isArray(records)) continue
        const parser = this.parserFor(file)
        if (!parser || parser.network) continue
        if (this.files.has(file)) continue
        this.files.set(file, {
          parser,
          size: Number(size) || 0,
          mtimeMs: Number(mtimeMs) || 0,
          sidecarsSig: typeof sidecarsSig === 'string' ? sidecarsSig : '',
          signature: typeof signature === 'string' ? signature : undefined,
          state: state && typeof state === 'object' ? state : {},
          records,
          lastParsedAt: savedAt,
          fromCache: true,
        })
        restored++
      }
      this._cacheLoaded = restored > 0
      return this._cacheLoaded
    } catch {
      return false
    }
  }

  _serializeCachePayload() {
    const files = []
    for (const [file, entry] of this.files.entries()) {
      if (!entry?.parser || entry.parser.network) continue
      if (file.startsWith('poller:') || file.startsWith('bootstrap:') || file.startsWith('virtual:')) continue
      if (entry.tail && entry.tail.length > 0) continue
      if (entry.signature === undefined) continue
      if (!Array.isArray(entry.records)) continue
      files.push([
        file,
        entry.size || 0,
        entry.mtimeMs || 0,
        entry.sidecarsSig || '',
        entry.signature ?? '',
        entry.state && Object.keys(entry.state).length ? entry.state : null,
        entry.records,
      ])
    }
    return JSON.stringify({
      version: PARSE_CACHE_VERSION,
      savedAt: Date.now(),
      codexLimits: exportCodexLimitsState(),
      files,
    })
  }

  scheduleCacheSave(delayMs = 30000) {
    if (!this._cachePath || !this._cacheDirty) return
    if (this._cacheSaveTimer) return
    this._cacheSaveTimer = setTimeout(() => {
      this._cacheSaveTimer = null
      this.saveCache().catch(() => {})
    }, Math.max(1000, delayMs))
    this._cacheSaveTimer.unref?.()
  }

  async saveCache() {
    if (!this._cachePath || !this._cacheDirty) return false
    if (this._cacheSaving) return this._cacheSaving
    this._cacheDirty = false
    const payload = this._serializeCachePayload()
    this._cacheSaving = (async () => {
      try {
        const gz = await gzipAsync(Buffer.from(payload, 'utf8'), { level: 1 })
        const ok = await writeFileAtomic(this._cachePath, gz)
        if (!ok) {
          this._cacheDirty = true
          return false
        }
        return true
      } catch {
        this._cacheDirty = true
        return false
      } finally {
        this._cacheSaving = null
        if (this._cacheDirty) this.scheduleCacheSave()
      }
    })()
    return this._cacheSaving
  }

  saveCacheSync() {
    if (this._cacheSaveTimer) {
      clearTimeout(this._cacheSaveTimer)
      this._cacheSaveTimer = null
    }
    if (!this._cachePath || !this._cacheDirty) return false
    try {
      const payload = this._serializeCachePayload()
      const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'), { level: 1 })
      const ok = writeFileAtomicSync(this._cachePath, gz)
      if (!ok) {
        this._cacheDirty = true
        return false
      }
      this._cacheDirty = false
      return true
    } catch {
      return false
    }
  }

  // Replaces the active poller set (called by index.js after any LiteLLM
  // provider CRUD). Immediately purges live records for any poller that's no
  // longer present (deleted/disabled provider) so it stops contributing to
  // totals right away instead of lingering until the next snapshot happens
  // to overwrite that key.
  setPollers(pollers) {
    const keep = new Set(pollers.map((p) => `poller:${p.cli}`))
    for (const key of this.files.keys()) {
      if (key.startsWith('poller:') && !keep.has(key)) this.files.delete(key)
    }
    this.pollers = pollers
    for (const p of pollers) {
      const key = `poller:${p.cli}`
      if (!this.files.has(key) && p.reapplySettings) {
        this.files.set(key, { parser: p, records: p.reapplySettings(), size: 0, mtimeMs: 0, state: {} })
      }
    }
  }

  parserFor(file) {
    const f = norm(file)
    return PARSERS.find((p) => p.roots.some((r) => inRoot(f, r)) && p.match(file))
  }

  seedHistory(cli, rows) {
    // Local CLIs (Claude Code, Codex, Gemini, AGY) can prune or lose old
    // transcript files. Preserve older hourly totals from the local DB while
    // current on-disk usage stays authoritative. Drop cached `cost` on local
    // CLIs so partial-hour `sumParts()` / `subtractLive()` slices and pricing
    // updates are always estimated from exact remaining token components.
    const isLocalEstimated = typeof cli === 'string' && !cli.startsWith('litellm:')
    this.history.set(
      cli,
      (rows || []).map((r) => ({
        ...r,
        ...(isLocalEstimated ? { cost: undefined } : {}),
        ...(cli === 'agy' ? { reasoningIncludedInOutput: true } : {}),
        ts: r.hour,
        root: r.root ? norm(r.root) : null,
        sessionId: 'archived',
        project: cli,
        dedupKey: `history:${cli}:${r.root ? norm(r.root) : 'default'}:${r.hour}:${r.model}`,
      }))
    )
  }

  // Fold a just-deleted file's deduplicated records into `this.history` so
  // files created/updated and removed during the SAME app run (without a
  // restart) are preserved immediately instead of being wiped by the next
  // ingest. Reconciles overlapping already-archived parts across timezone
  // offset / DST changes (e.g. UTC -> Asia/Kolkata fractional-hour rebucketing)
  // while keeping legitimate multi-hour session parts intact. Only active for
  // CLIs opted into history tracking via seedHistory().
  _archiveDeletedEntry(file, entry) {
    const cli = entry?.parser?.cli
    if (!cli || entry.parser?.network || !this.history.has(cli)) return false
    const rawRecs = Array.isArray(entry.records) ? entry.records : []
    if (!rawRecs.length) return false
    const uniqueRecs = dedupe(rawRecs)
    if (!uniqueRecs.length) return false

    const root = findRoot(file, entry.parser?.roots)
    const normRoot = root ? norm(root) : null
    const isLocalEstimated = !cli.startsWith('litellm:')
    const allowMisalignedUnrooted = Boolean(entry.fromCache)

    const sessionGroups = new Map() // `${pKey}|${model}` -> { pKey, model, buckets: Map<hour, ...> }
    const otherGroups = new Map() // `${hour}|${model}` -> { hour, model, parts: Map<pKey, ...> }
    for (const r of uniqueRecs) {
      if (!r || r.cli !== cli) continue
      const hour = hourStartLocal(r.ts)
      const model = r.model || cli
      const turns = r.turns || 1
      const pKey =
        r.dedupKey ||
        (r.sessionId && r.sessionId !== 'archived'
          ? `session:${cli}:${r.sessionId}`
          : `history:${cli}:${normRoot || 'default'}:${hour}:${model}`)
      const recPart = {
        dedupKey: pKey,
        input: r.input || 0,
        output: r.output || 0,
        cacheRead: r.cacheRead || 0,
        cacheCreate: r.cacheCreate || 0,
        reasoning: r.reasoning || 0,
        total: r.total || 0,
        turns,
      }
      const rawItem = { ts: r.ts, hour, ...recPart }
      if (pKey.startsWith('session:')) {
        const sKey = `${pKey}|${model}`
        let sg = sessionGroups.get(sKey)
        if (!sg) {
          sg = { pKey, model, buckets: new Map() }
          sessionGroups.set(sKey, sg)
        }
        let b = sg.buckets.get(hour)
        if (!b) {
          b = {
            hour,
            part: {
              ...recPart,
              ...(Number.isFinite(r.ts) ? { minTs: r.ts, maxTs: r.ts } : {}),
            },
            timestamps: Number.isFinite(r.ts) ? [r.ts] : [],
            records: [rawItem],
          }
          sg.buckets.set(hour, b)
        } else {
          addPartTotals(b.part, recPart)
          if (Number.isFinite(r.ts)) {
            b.part.minTs = Number.isFinite(b.part.minTs) ? Math.min(b.part.minTs, r.ts) : r.ts
            b.part.maxTs = Number.isFinite(b.part.maxTs) ? Math.max(b.part.maxTs, r.ts) : r.ts
            b.timestamps.push(r.ts)
          }
          b.records.push(rawItem)
        }
      } else {
        const gKey = `${hour}|${model}`
        let g = otherGroups.get(gKey)
        if (!g) {
          g = { hour, model, parts: new Map() }
          otherGroups.set(gKey, g)
        }
        const prev = g.parts.get(pKey)
        if (!prev) {
          g.parts.set(pKey, { part: recPart, records: [rawItem] })
        } else if (pKey.startsWith('history:')) {
          addPartTotals(prev.part, recPart)
          prev.records.push(rawItem)
        }
      }
    }
    if (!sessionGroups.size && !otherGroups.size) return false

    const prevRows = this.history.get(cli) || []
    const nextRows = prevRows.map((row) => ({
      ...row,
      ...(Array.isArray(row.parts) ? { parts: row.parts.map((p) => ({ ...p })) } : {}),
    }))
    const rowIdxByKey = new Map()
    const dedupRowIdxs = new Map() // dedupKey -> number[] (within normRoot)
    const sessionRowIdxs = new Map() // `${pKey}|${model}` -> number[] (within normRoot)
    for (let i = 0; i < nextRows.length; i++) {
      const row = nextRows[i]
      if (row.root !== normRoot || !Array.isArray(row.parts)) continue
      rowIdxByKey.set(`${row.hour}|${row.model}`, i)
      const seenKeysInRow = new Set()
      for (const p of row.parts) {
        const key = p?.dedupKey
        if (!key || seenKeysInRow.has(key)) continue
        seenKeysInRow.add(key)
        if (key.startsWith('session:')) {
          const sk = `${key}|${row.model}`
          const list = sessionRowIdxs.get(sk)
          if (list) list.push(i)
          else sessionRowIdxs.set(sk, [i])
        } else if (!key.startsWith('history:')) {
          const list = dedupRowIdxs.get(key)
          if (list) list.push(i)
          else dedupRowIdxs.set(key, [i])
        }
      }
    }

    let mutated = false
    const removeKeyFromRow = (rowIdx, key) => {
      const row = nextRows[rowIdx]
      if (!row || !Array.isArray(row.parts)) return false
      const kept = row.parts.filter((p) => p?.dedupKey !== key)
      if (kept.length === row.parts.length) return false
      const recomputed = sumParts(row, kept)
      nextRows[rowIdx] = recomputed
      if (!recomputed) {
        const rk = `${row.hour}|${row.model}`
        if (rowIdxByKey.get(rk) === rowIdx) rowIdxByKey.delete(rk)
      }
      return true
    }

    const upsertPartInRow = (hour, model, part) => {
      const rk = `${hour}|${model}`
      const existingIdx = rowIdxByKey.get(rk)
      if (existingIdx !== undefined && nextRows[existingIdx]) {
        const row = nextRows[existingIdx]
        const nextParts = row.parts.filter((p) => p?.dedupKey !== part.dedupKey)
        if ((part.total || 0) > 0) nextParts.push({ ...part })
        const recomputed = sumParts(row, nextParts)
        nextRows[existingIdx] = recomputed
        if (!recomputed) rowIdxByKey.delete(rk)
        return Boolean((part.total || 0) > 0 && recomputed)
      }
      if ((part.total || 0) <= 0) return false
      const base = {
        hour,
        ts: hour,
        cli,
        root: normRoot,
        model,
        ...(isLocalEstimated ? { cost: undefined } : {}),
        ...(cli === 'agy' ? { reasoningIncludedInOutput: true } : {}),
        sessionId: 'archived',
        project: cli,
        dedupKey: `history:${cli}:${normRoot || 'default'}:${hour}:${model}`,
      }
      const summed = sumParts(base, [{ ...part }])
      if (!summed) return false
      rowIdxByKey.set(rk, nextRows.length)
      nextRows.push(summed)
      return true
    }

    // If a legacy unrooted fallback row exists for the same model, subtract
    // only newly-archived amounts without shifting rowIdxByKey.
    const subtractLegacyUnrooted = (model, items) => {
      for (const item of items) {
        if ((item.total || 0) <= 0) continue
        let targetIdx = -1
        for (let i = 0; i < nextRows.length; i++) {
          const row = nextRows[i]
          if (!row || row.root !== null || row.model !== model) continue
          if (row.hour === item.hour) {
            targetIdx = i
            break
          }
        }
        if (targetIdx === -1 && allowMisalignedUnrooted) {
          for (let i = 0; i < nextRows.length; i++) {
            const row = nextRows[i]
            if (!row || row.root !== null || row.model !== model) continue
            if (hourStartLocal(row.hour) !== row.hour && isArchivedHourOverlap(item.ts, row.hour, item.hour)) {
              targetIdx = i
              break
            }
          }
        }
        if (targetIdx !== -1) {
          nextRows[targetIdx] = subtractLive(nextRows[targetIdx], item)
          mutated = true
        }
      }
    }

    // 1. Reconcile explicit per-message dedupKeys and anonymous history fallbacks.
    for (const g of otherGroups.values()) {
      for (const [pKey, { part, records }] of g.parts.entries()) {
        if ((part.total || 0) <= 0) continue
        if (pKey.startsWith('history:')) {
          const existingIdx = rowIdxByKey.get(`${g.hour}|${g.model}`)
          const hasExisting =
            existingIdx !== undefined &&
            nextRows[existingIdx]?.parts?.some((p) => p?.dedupKey === pKey)
          if (!hasExisting && upsertPartInRow(g.hour, g.model, part)) {
            mutated = true
            subtractLegacyUnrooted(g.model, records)
          }
          continue
        }
        const liveIdxs = (dedupRowIdxs.get(pKey) || []).filter((idx) =>
          nextRows[idx]?.parts?.some((p) => p?.dedupKey === pKey)
        )
        if (liveIdxs.length) {
          // Move already-archived per-message part if local hour rounding shifted.
          let alreadyInTarget = false
          let moved = false
          for (const idx of liveIdxs) {
            const row = nextRows[idx]
            if (!row || row.model !== g.model) continue
            if (row.hour === g.hour) {
              alreadyInTarget = true
            } else if (removeKeyFromRow(idx, pKey)) {
              moved = true
            }
          }
          if (moved && !alreadyInTarget) {
            upsertPartInRow(g.hour, g.model, part)
          }
          if (moved) {
            const nextIdx = rowIdxByKey.get(`${g.hour}|${g.model}`)
            dedupRowIdxs.set(pKey, nextIdx !== undefined ? [nextIdx] : [])
            mutated = true
          }
        } else if (upsertPartInRow(g.hour, g.model, part)) {
          const nextIdx = rowIdxByKey.get(`${g.hour}|${g.model}`)
          if (nextIdx !== undefined) dedupRowIdxs.set(pKey, [nextIdx])
          mutated = true
          subtractLegacyUnrooted(g.model, records)
        }
      }
    }

    // 2. Reconcile session-keyed parts (e.g. Codex) via overlap connected
    // components so fractional-hour timezone shifts and DST transitions replace
    // prior bucketings instead of double-counting, stale caches never shrink
    // fresher DB history, and non-overlapping multi-hour session parts survive.
    for (const [sKey, sg] of sessionGroups.entries()) {
      const incoming = [...sg.buckets.values()].filter((b) => (b.part.total || 0) > 0)
      if (!incoming.length) continue
      const existing = []
      for (const idx of sessionRowIdxs.get(sKey) || []) {
        const row = nextRows[idx]
        if (!row || !Array.isArray(row.parts)) continue
        const agg = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 0, turns: 0 }
        let matched = 0
        let minTs = Infinity
        let maxTs = -Infinity
        for (const p of row.parts) {
          if (p?.dedupKey !== sg.pKey) continue
          addPartTotals(agg, p)
          if (Number.isFinite(p.minTs) && p.minTs < minTs) minTs = p.minTs
          if (Number.isFinite(p.maxTs) && p.maxTs > maxTs) maxTs = p.maxTs
          matched++
        }
        if (matched > 0) {
          existing.push({
            rowIdx: idx,
            hour: row.hour,
            part: agg,
            minTs: Number.isFinite(minTs) ? minTs : null,
            maxTs: Number.isFinite(maxTs) ? maxTs : null,
          })
        }
      }

      const incAdj = Array.from({ length: incoming.length }, () => [])
      const extAdj = Array.from({ length: existing.length }, () => [])
      for (let a = 0; a < incoming.length; a++) {
        const inc = incoming[a]
        for (let b = 0; b < existing.length; b++) {
          const ext = existing[b]
          const overlaps =
            ext.hour === inc.hour ||
            inc.timestamps.some((ts) => matchesArchivedSessionRow(ts, ext, inc.hour))
          if (overlaps) {
            incAdj[a].push(b)
            extAdj[b].push(a)
          }
        }
      }

      const visitedInc = new Uint8Array(incoming.length)
      const visitedExt = new Uint8Array(existing.length)
      for (let start = 0; start < incoming.length; start++) {
        if (visitedInc[start]) continue
        const incIdxs = []
        const extIdxs = []
        const qInc = [start]
        visitedInc[start] = 1
        while (qInc.length) {
          const a = qInc.pop()
          incIdxs.push(a)
          for (const b of incAdj[a]) {
            if (visitedExt[b]) continue
            visitedExt[b] = 1
            extIdxs.push(b)
            for (const nextA of extAdj[b]) {
              if (!visitedInc[nextA]) {
                visitedInc[nextA] = 1
                qInc.push(nextA)
              }
            }
          }
        }

        const incSum = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 0, turns: 0 }
        const extSum = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 0, turns: 0 }
        for (const a of incIdxs) addPartTotals(incSum, incoming[a].part)
        for (const b of extIdxs) addPartTotals(extSum, existing[b].part)

        if (incIdxs.length === extIdxs.length) {
          const sInc = [...incIdxs].sort((x, y) => incoming[x].hour - incoming[y].hour)
          const sExt = [...extIdxs].sort((x, y) => existing[x].hour - existing[y].hour)
          let identical = true
          for (let k = 0; k < sInc.length; k++) {
            const inc = incoming[sInc[k]]
            const ext = existing[sExt[k]]
            if (ext.hour !== inc.hour || !partsStatsEqual(ext.part, inc.part)) {
              identical = false
              break
            }
          }
          if (identical) continue
        }

        const shouldReplace =
          incSum.total > extSum.total ||
          (incSum.total === extSum.total && incSum.turns >= extSum.turns)
        if (!shouldReplace) continue

        for (const b of extIdxs) removeKeyFromRow(existing[b].rowIdx, sg.pKey)
        for (const a of incIdxs) upsertPartInRow(incoming[a].hour, sg.model, incoming[a].part)
        mutated = true

        if (extIdxs.length === 0) {
          for (const a of incIdxs) subtractLegacyUnrooted(sg.model, incoming[a].records)
        } else if (incSum.total > extSum.total) {
          const targetHour = Math.max(...incIdxs.map((a) => incoming[a].hour))
          subtractLegacyUnrooted(sg.model, [
            {
              ts: targetHour,
              hour: targetHour,
              input: Math.max(0, incSum.input - extSum.input),
              output: Math.max(0, incSum.output - extSum.output),
              cacheRead: Math.max(0, incSum.cacheRead - extSum.cacheRead),
              cacheCreate: Math.max(0, incSum.cacheCreate - extSum.cacheCreate),
              reasoning: Math.max(0, incSum.reasoning - extSum.reasoning),
              total: incSum.total - extSum.total,
              turns: Math.max(0, incSum.turns - extSum.turns),
            },
          ])
        }
      }
    }

    if (mutated) {
      this.history.set(cli, nextRows.filter(Boolean))
    }
    return mutated
  }

  async ingestFile(file, opts) {
    // Watch events, sweeps and manual refresh can target the same file. Never
    // tail one byte range twice or replace a newer parse with an older result.
    const previous = this._ingesting.get(file) || Promise.resolve()
    const next = previous.catch(() => {}).then(() => this._ingestFile(file, opts))
    this._ingesting.set(file, next)
    try {
      return await next
    } finally {
      if (this._ingesting.get(file) === next) this._ingesting.delete(file)
    }
  }

  async _ingestFile(
    file,
    { force = false, fullSignature = true, forceSignature = false, existingSidecars = null, honorCooldown = false } = {}
  ) {
    const parser = this.parserFor(file)
    if (!parser) return false
    let stat
    try {
      stat = await fsp.stat(file)
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return false
      const prev = this.files.get(file)
      if (prev) this._archiveDeletedEntry(file, prev)
      const deleted = this.files.delete(file)
      if (deleted) this._cacheDirty = true
      return Boolean(deleted && prev?.records?.length)
    }
    if (!stat.isFile()) return false

    let entry = this.files.get(file)
    if (!entry) {
      entry = { parser, size: 0, mtimeMs: 0, state: {}, records: [] }
      this.files.set(file, entry)
    }
    if (
      honorCooldown &&
      !force &&
      parser.kind === 'path' &&
      !parser.network &&
      entry.size >= LARGE_WATCH_BYTES &&
      entry.lastParsedAt &&
      Date.now() - entry.lastParsedAt < LARGE_WATCH_COOLDOWN_MS
    ) {
      return false
    }
    const sidecars = await Promise.all((parser.sidecars || []).map(async (suffix) => {
      const sidePath = file + suffix
      if (existingSidecars && !existingSidecars.has(sidePath)) {
        return `${suffix}:missing`
      }
      try {
        const s = await fsp.stat(sidePath)
        return `${suffix}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
        return `${suffix}:missing`
      }
    }))
    const sidecarsSig = sidecars.join('|')
    const hasLiveSidecar = sidecars.some((s) => !s.endsWith(':missing'))
    const hasWal = !sidecars.some((s) => s === '-wal:missing')
    // Skip opening thousands of old, untouched SQLite DBs on routine sweeps:
    // files with a live WAL/journal or moved stat ALWAYS check; otherwise check
    // headers within 15m on routine sweeps, within 24h on periodic full sweeps,
    // and across all files only on explicit forceSignature (manual Refresh).
    const ageMs = Date.now() - stat.mtimeMs
    const sigWindow = fullSignature ? COLD_FULL_SIG_WINDOW_MS : RECENT_SIG_WINDOW_MS
    if (
      !force &&
      !forceSignature &&
      entry.signature !== undefined &&
      stat.mtimeMs === entry.mtimeMs &&
      stat.size === entry.size &&
      sidecarsSig === entry.sidecarsSig &&
      !hasLiveSidecar &&
      ageMs > sigWindow
    ) {
      return false
    }
    const signature = sidecarsSig + (parser.signature ? await parser.signature(file, { hasWal }) : '')
    if (!force && stat.mtimeMs === entry.mtimeMs && stat.size === entry.size && signature === entry.signature) return false

    const prevRecords = entry.records
    const beforeCodexLimits = parser === codex ? exportCodexLimitsState() : null
    let recordsChanged = true
    let nextSize = stat.size
    try {
      if (parser.kind === 'json') {
        const text = await fsp.readFile(file, 'utf8')
        const nextRecords = parser.parseFile(text, file)
        if (recordsEqual(prevRecords, nextRecords)) {
          recordsChanged = false
        } else {
          entry.records = nextRecords
        }
      } else if (parser.kind === 'binary') {
        const buf = await fsp.readFile(file)
        const nextRecords = await parser.parseFile(buf, file)
        if (recordsEqual(prevRecords, nextRecords)) {
          recordsChanged = false
        } else {
          entry.records = nextRecords
        }
      } else if (parser.kind === 'path') {
        // File-backed parsers that need random/streamed access rather than a
        // whole-file Buffer. Cursor's state.vscdb can grow well past 2 GiB, and
        // Antigravity DBs stream only needed B-tree pages.
        const nextRecords = await parser.parseFile(file)
        if (recordsEqual(prevRecords, nextRecords)) {
          recordsChanged = false
        } else {
          entry.records = nextRecords
        }
      } else if (file.endsWith('.jsonl.zst')) {
        // A zstd frame is not an append-only byte tail. Re-decode the whole
        // file whenever its size or mtime moves, and rebuild cumulative
        // deltas from a fresh state so a rewrite is not added twice.
        const text = zstdToString(await fsp.readFile(file))
        const state = {}
        const nextRecords = []
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          const rec = parser.parseLine(line, state, file)
          if (rec) nextRecords.push(rec)
        }
        entry.state = state
        entry.tail = null
        if (recordsEqual(prevRecords, nextRecords)) recordsChanged = false
        else entry.records = nextRecords
        const limitsChanged = parser === codex && exportCodexLimitsState() !== beforeCodexLimits
        recordsChanged = recordsChanged || limitsChanged
        nextSize = stat.size
      } else {
        // jsonl: if the file shrank/rotated, restart from scratch
        let start = entry.size
        let shrank = false
        const prevLen = entry.records.length
        if (stat.size < entry.size) {
          shrank = prevLen > 0
          entry.records = []
          entry.state = {}
          entry.tail = null
          start = 0
        }
        if (stat.size > start) {
          const chunk = await readRange(file, start, stat.size)
          nextSize = start + chunk.length
          const bytes = entry.tail?.length ? Buffer.concat([entry.tail, chunk]) : chunk
          const end = bytes.lastIndexOf(10)
          // Keep incomplete JSON AND split UTF-8 bytes until the writer appends
          // the newline. Advancing the offset used to silently lose that turn.
          entry.tail = end + 1 < bytes.length ? Buffer.from(bytes.subarray(end + 1)) : null
          const lines = end < 0 ? [] : bytes.subarray(0, end).toString('utf8').split('\n')
          for (const line of lines) {
            if (!line.trim()) continue
            const rec = parser.parseLine(line, entry.state, file)
            if (rec) entry.records.push(rec)
          }
        }
        const limitsChanged = parser === codex && exportCodexLimitsState() !== beforeCodexLimits
        recordsChanged = shrank || entry.records.length !== prevLen || limitsChanged
      }
      entry.lastError = null
      entry.fromCache = false
      if (parser.network) this.files.delete(`bootstrap:${parser.cli}`)
    } catch (err) {
      // A broken/oversized source must not abort scanAll(): that used to stop
      // the shared sweep before it could emit updates for every other CLI.
      const message = err?.message || String(err)
      if (entry.lastError !== message) console.warn(`${parser.cli} parser failed for ${file}:`, message)
      entry.lastError = message
      return false
    }
    entry.size = nextSize
    entry.mtimeMs = stat.mtimeMs
    entry.sidecarsSig = sidecarsSig
    entry.signature = signature
    entry.lastParsedAt = Date.now()
    if (!parser.network) this._cacheDirty = true
    return recordsChanged
  }

  // Runs every poller once and stores its full record set under a synthetic
  // key, the same shape as a file entry so allRecords()/dedupedRecords() pick
  // it up unchanged. Pass { force: true } (e.g. on app open / manual refresh)
  // to bypass each poller's interval throttle.
  async pollAll({ force = false, slackMs = 0 } = {}) {
    let changed = false
    await Promise.all(
      this.pollers.map(async (p) => {
        try {
          const key = `poller:${p.cli}`
          const prev = this.files.get(key)
          const prevStatus = prev?.parser?.lastError?.status ?? null
          const records = await (force && p.forceRefresh ? p.forceRefresh() : p.poll({ slackMs }))
          const nextStatus = p.lastError?.status ?? null
          if (!prev || prev.records !== records || prevStatus !== nextStatus) changed = true
          this.files.set(key, { parser: p, size: 0, mtimeMs: Date.now(), state: {}, records })
        } catch (err) {
          console.warn(`poller ${p.cli} failed:`, err?.message || err)
        }
      })
    )
    return changed
  }

  // Forces one poller to refresh immediately (bypassing its own throttle),
  // used right after a provider is saved so the UI updates without waiting
  // for the next timer tick. Returns false if no matching poller is active.
  async forcePoll(cli) {
    const p = this.pollers.find((x) => x.cli === cli)
    if (!p) return false
    const records = await (p.forceRefresh ? p.forceRefresh() : p.poll())
    this.files.set(`poller:${cli}`, { parser: p, size: 0, mtimeMs: Date.now(), state: {}, records })
    return true
  }

  // Re-applies a poller's live settings (LiteLLM model visibility/rename)
  // against its already-cached data, with no network call — used right after
  // a per-model Settings edit. Returns false if no matching poller is active.
  reapplyPoller(cli) {
    const p = this.pollers.find((x) => x.cli === cli)
    if (!p || !p.reapplySettings) return false
    const records = p.reapplySettings()
    this.files.set(`poller:${cli}`, { parser: p, size: 0, mtimeMs: Date.now(), state: {}, records })
    return true
  }

  // Walks every root and re-ingests anything whose size or mtime moved.
  // Returns true if any file's records changed, so callers (the sweep timer in
  // start(), the tray's "refresh") can decide whether to emit an update.
  async scanAll({
    localOnly = false,
    fullSignature = false,
    forceSignature = false,
    honorCooldown = false,
    hotOnly = false,
  } = {}) {
    let changed = false
    const scannedParsers = new Set()
    const seenFiles = new Set()
    const failedDirs = []
    const now = Date.now()
    for (const parser of PARSERS) {
      if (localOnly && parser.network) continue
      scannedParsers.add(parser)
      const sidecarSuffixes = parser.sidecars || []
      for (const root of parser.roots) {
        const { files, existingSidecars, failedDirs: walkFailed } = await walk(root, parser.match, sidecarSuffixes)
        if (walkFailed.length) failedDirs.push(...walkFailed)
        if (!files.length) continue
        for (const f of files) seenFiles.add(f)
        // On routine 8s sweeps (`hotOnly`), avoid calling fsp.stat() on
        // thousands of months-old untouched files: readdir already catches new
        // files, deletions, and newly appeared WAL/journal sidecars, while
        // fs.watch handles normal writes within ~400ms and a full stat sweep
        // runs every ~64s. Always stat new files, live-sidecar files, Codex
        // rollouts, and files modified within HOT_STAT_WINDOW_MS.
        const targets =
          hotOnly && !forceSignature && !fullSignature && !parser.network
            ? files.filter((file) => {
                // Always stat active Codex .jsonl/.log files (open writers can
                // append without moving mtime on Windows); compressed .zst
                // archives follow the normal hot-window rule.
                if (parser === codex && !file.endsWith('.zst')) return true
                const entry = this.files.get(file)
                if (!entry || entry.signature === undefined) return true
                if (sidecarSuffixes.some((s) => existingSidecars?.has(file + s))) return true
                if (entry.sidecarsSig && entry.sidecarsSig.split('|').some((s) => !s.endsWith(':missing'))) return true
                return now - entry.mtimeMs <= HOT_STAT_WINDOW_MS
              })
            : files
        if (!targets.length) continue
        // Bounded concurrency accelerates cold scans and stat sweeps on SSDs
        // without opening thousands of file descriptors at once.
        const concurrency = parser.network ? 1 : SCAN_CONCURRENCY
        await mapWithConcurrency(targets, concurrency, async (file) => {
          if (await this.ingestFile(file, { fullSignature, forceSignature, existingSidecars, honorCooldown })) {
            changed = true
          }
        })
      }
    }
    // Prune deleted or stale cached files belonging to parsers we just walked.
    // Never prune entries under directories whose readdir failed (e.g. transient
    // EACCES on an extra root), and confirm missing status via stat before deleting.
    for (const [key, entry] of [...this.files.entries()]) {
      if (key.startsWith('poller:') || key.startsWith('bootstrap:') || key.startsWith('virtual:')) continue
      if (!entry?.parser || !scannedParsers.has(entry.parser)) continue
      if (seenFiles.has(key)) continue
      const nk = norm(key)
      if (failedDirs.some((d) => inRoot(nk, d))) continue
      let missing = false
      try {
        await fsp.stat(key)
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') missing = true
      }
      if (missing) {
        this._archiveDeletedEntry(key, entry)
        this.files.delete(key)
        if (!entry.parser.network) this._cacheDirty = true
        if (entry.records?.length) changed = true
      }
    }
    if (this._cacheDirty) this.scheduleCacheSave()
    return changed
  }

  scanAllLocal(opts = {}) {
    return this.scanAll({ localOnly: true, ...opts })
  }

  // Force-refresh the network-backed file parsers (currently just Cursor, whose
  // "file" is only a token store — the real usage is fetched from cursor.com).
  // ingestFile normally short-circuits when a file's mtime/size is unchanged,
  // which is correct for genuine on-disk formats but wrong here: Cursor's cloud
  // usage keeps growing while state.vscdb sits untouched, so we clear the cached
  // stat to force a re-parse (and thus a re-fetch). The parser self-throttles
  // actual HTTP calls and backs off on rate limits, so timer calls are cheap.
  // "Refresh now" is cheap. Returns true if any record set actually changed.
  async refreshNetworkParsers({ force = false } = {}) {
    let changed = false
    for (const parser of PARSERS) {
      if (!parser.network) continue
      if (force) parser.forceRefresh?.()
      for (const root of parser.roots) {
        const { files } = await walk(root, parser.match)
        for (const file of files) {
          const entry = this.files.get(file)
          const beforeRecords = entry?.records
          const beforeLen = Array.isArray(beforeRecords) ? beforeRecords.length : 0
          const beforeRevision = parser.revision
          const beforeJson = beforeRevision === undefined ? JSON.stringify(beforeRecords) : null
          if (entry) {
            entry.mtimeMs = 0
            entry.size = 0
          }
          await this.ingestFile(file, { force: true })
          const afterRecords = this.files.get(file)?.records
          const afterLen = Array.isArray(afterRecords) ? afterRecords.length : 0
          if (beforeRevision !== undefined) {
            if (parser.revision !== beforeRevision || afterLen !== beforeLen) changed = true
          } else if (JSON.stringify(afterRecords) !== beforeJson) {
            changed = true
          }
        }
      }
    }
    return changed
  }

  // All normalized records across every file, newest last. Includes the
  // on-disk duplicates (Claude content-block lines, Gemini re-appends); use
  // dedupedRecords() for anything that aggregates token counts.
  allRecords() {
    const out = []
    const rootEarliest = new Map()
    for (const [file, entry] of this.files.entries()) {
      const root = findRoot(file, entry.parser?.roots)
      const normRoot = root ? norm(root) : null
      for (const r of entry.records) {
        const rec = normRoot && !r.root ? { ...r, root: normRoot } : r
        out.push(rec)
        const rk = rec.root ? norm(rec.root) : null
        if (!rk) continue
        const key = `${rec.cli}|${rk}`
        const prev = rootEarliest.get(key)
        if (prev === undefined || rec.ts < prev) rootEarliest.set(key, rec.ts)
      }
    }
    for (const [cli, rows] of this.history) {
      let parser = null
      for (const entry of this.files.values()) {
        if (entry.parser?.cli === cli) {
          parser = entry.parser
          break
        }
      }
      parser = parser || PARSERS.find((p) => p.cli === cli)
      const primaryRoot = parser?.roots?.[0]
      const defaultRoot = primaryRoot ? norm(primaryRoot) : null
      const desktopRoot = parser?.desktopRoot ? norm(parser.desktopRoot) : null
      let hasAnyRootCutoff = false
      let legacyMaxCutoff = -Infinity
      for (const [key, earliest] of rootEarliest) {
        if (!key.startsWith(cli + '|')) continue
        hasAnyRootCutoff = true
        const rk = key.slice(cli.length + 1)
        if (rk !== desktopRoot) {
          const c = hourStartLocal(earliest)
          if (c > legacyMaxCutoff) legacyMaxCutoff = c
        }
      }
      if (defaultRoot && !rootEarliest.has(`${cli}|${defaultRoot}`)) {
        legacyMaxCutoff = Infinity
      }
      if (!hasAnyRootCutoff) {
        let earliest = Infinity
        for (const r of out) if (r.cli === cli && r.ts < earliest) earliest = r.ts
        legacyMaxCutoff = Number.isFinite(earliest) ? hourStartLocal(earliest) : Infinity
      }
      const legacyLiveBuckets = new Map()
      for (const r of dedupe(out.filter((x) => x.cli === cli && (!desktopRoot || x.root !== desktopRoot)))) {
        const bKey = `${hourStartLocal(r.ts)}|${r.model}`
        let b = legacyLiveBuckets.get(bKey)
        if (!b) {
          b = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, total: 0, turns: 0 }
          legacyLiveBuckets.set(bKey, b)
        }
        b.input += r.input
        b.output += r.output
        b.cacheRead += r.cacheRead
        b.cacheCreate += r.cacheCreate
        b.reasoning += r.reasoning
        b.total += r.total
        b.turns += r.turns || 1
      }
      const liveDedupKeys = new Set()
      const liveSessionKeys = new Set()
      const ignoredTurnKeys = new Set()
      for (const r of out) {
        if (r.cli !== cli) continue
        if (r.dedupKey) liveDedupKeys.add(r.dedupKey)
        if (r.sessionId && r.sessionId !== 'archived') {
          liveSessionKeys.add(`session:${cli}:${r.sessionId}`)
        }
      }
      // Turns the current parser saw on disk and chose not to count (Codex
      // ambient suggestions) must not come back from usage_root_hourly parts.
      // Deleted-file history still restores: those source lines are gone, so
      // their keys are absent from ignoredTurnKeys.
      for (const entry of this.files.values()) {
        if (entry.parser?.cli !== cli) continue
        const keys = entry.state?.ignoredTurnKeys
        if (!Array.isArray(keys)) continue
        for (const k of keys) if (k) ignoredTurnKeys.add(k)
      }
      const seenPartKeys = new Set(liveDedupKeys)
      for (const r of rows) {
        if (r.root) {
          const earliest = rootEarliest.get(`${cli}|${r.root}`)
          const cutoff = earliest !== undefined ? hourStartLocal(earliest) : Infinity
          if (Array.isArray(r.parts) && r.parts.length) {
            const kept = r.parts.filter((p) => {
              const key = p.dedupKey
              if (!key || key.startsWith('history:')) return r.ts < cutoff
              if (key.startsWith('session:')) {
                if (liveSessionKeys.has(key)) return false
                const seenKey = `${key}|${r.hour ?? hourStartLocal(r.ts)}|${r.model}`
                if (seenPartKeys.has(seenKey)) return false
                seenPartKeys.add(seenKey)
                return true
              }
              if (seenPartKeys.has(key)) return false
              if (ignoredTurnKeys.has(key)) return false
              seenPartKeys.add(key)
              return true
            })
            const summed = sumParts(r, kept)
            if (summed) out.push(summed)
            continue
          }
          if (r.ts >= cutoff) continue
          out.push(r)
          continue
        }
        if (r.ts >= legacyMaxCutoff) continue
        const rem = subtractLive(
          defaultRoot ? { ...r, root: defaultRoot } : r,
          legacyLiveBuckets.get(`${hourStartLocal(r.ts)}|${r.model}`)
        )
        if (rem) out.push(rem)
      }
    }
    return out
  }

  // Records with the per-message duplicates collapsed. Records that carry a
  // `dedupKey` are counted once per key (first occurrence wins; the duplicates
  // are byte-identical so the choice is immaterial); records without a key
  // (Codex, Antigravity) always pass through.
  dedupedRecords() {
    const tzKey = currentTzKey()
    const prev = this._dedupedMemo
    if (
      prev &&
      prev.tzKey === tzKey &&
      prev.filesSize === this.files.size &&
      prev.historySize === this.history.size
    ) {
      let same = true
      let i = 0
      for (const [file, entry] of this.files.entries()) {
        const recs = entry?.records
        const len = Array.isArray(recs) ? recs.length : 0
        const last = len ? recs[len - 1] : null
        const s = prev.filesStamp[i++]
        if (!s || s.file !== file || s.recs !== recs || s.len !== len || s.last !== last) {
          same = false
          break
        }
      }
      if (same) {
        let j = 0
        for (const [cli, rows] of this.history.entries()) {
          const len = Array.isArray(rows) ? rows.length : 0
          const s = prev.historyStamp[j++]
          if (!s || s.cli !== cli || s.rows !== rows || s.len !== len) {
            same = false
            break
          }
        }
      }
      if (same) return prev.result
    }
    const filesStamp = []
    for (const [file, entry] of this.files.entries()) {
      const recs = entry?.records
      const len = Array.isArray(recs) ? recs.length : 0
      filesStamp.push({ file, recs, len, last: len ? recs[len - 1] : null })
    }
    const historyStamp = []
    for (const [cli, rows] of this.history.entries()) {
      const len = Array.isArray(rows) ? rows.length : 0
      historyStamp.push({ cli, rows, len })
    }
    const result = dedupe(this.allRecords())
    this._dedupedMemo = {
      tzKey,
      filesSize: this.files.size,
      historySize: this.history.size,
      filesStamp,
      historyStamp,
      result,
    }
    return result
  }

  // Per-request rows for the report's request log. One deduped record per
  // request (exactly what feeds the totals), optionally filtered to a single
  // local day and/or CLI, newest first. Returns { rows, count } where `count`
  // is the unclamped total so the UI can show "showing N of M".
  requestLog({ dayStartMs = null, cli = null, limit = 2000 } = {}) {
    const dayEnd = dayStartMs != null ? dayStartMs + 24 * 3600 * 1000 : null
    const out = []
    for (const r of this.dedupedRecords()) {
      if (r.cli === 'chatgpt') continue
      if (cli && r.cli !== cli) continue
      if (dayStartMs != null && (r.ts < dayStartMs || r.ts >= dayEnd)) continue
      out.push({
        ts: r.ts,
        cli: r.cli,
        model: r.model,
        sessionId: r.sessionId,
        project: r.project,
        input: r.input,
        output: r.output,
        cacheRead: r.cacheRead,
        cacheCreate: r.cacheCreate,
        reasoning: r.reasoning,
        total: r.total,
        cost: costFor(r),
      })
    }
    out.sort((a, b) => b.ts - a.ts)
    return { rows: out.slice(0, limit), count: out.length }
  }

  // Per-project (directory) token totals over an optional time range / CLI.
  // Served live from the deduped records (the DB only buckets by cli/model, so
  // it can't answer this). One row per (cli, project), biggest first.
  projectStats({ fromMs = null, toMs = null, cli = null } = {}) {
    const records = this.dedupedRecords()
    const cacheKey = `${fromMs ?? ''}|${toMs ?? ''}|${cli ?? ''}`
    if (!this._projectStatsMemo || this._projectStatsMemo.records !== records) {
      this._projectStatsMemo = { records, map: new Map() }
    } else if (this._projectStatsMemo.map.has(cacheKey)) {
      return this._projectStatsMemo.map.get(cacheKey)
    }
    const map = new Map() // key: cli|project
    for (const r of records) {
      if (cli && r.cli !== cli) continue
      if (fromMs != null && r.ts < fromMs) continue
      if (toMs != null && r.ts >= toMs) continue
      const project = r.project || '(unknown)'
      const key = r.cli + '|' + project
      let p = map.get(key)
      if (!p) {
        p = { cli: r.cli, project, total: 0, cost: 0, turns: 0, lastTs: 0 }
        map.set(key, p)
      }
      p.total += r.total
      p.cost += costFor(r)
      p.turns += r.turns || 1
      if (r.ts > p.lastTs) p.lastTs = r.ts
    }
    const result = [...map.values()].sort((a, b) => b.total - a.total)
    if (this._projectStatsMemo.map.size >= 16) this._projectStatsMemo.map.clear()
    this._projectStatsMemo.map.set(cacheKey, result)
    return result
  }

  // Build the snapshot consumed by the UI.
  snapshot(nowMs) {
    const explicitNow = nowMs !== undefined
    if (!explicitNow) nowMs = Date.now()
    const tzKey = currentTzKey()
    const records = this.dedupedRecords()
    const now = new Date(nowMs)
    const todayKey = dayKey(now.getTime())
    const nowKey = explicitNow ? `exact:${nowMs}` : `bucket:${Math.floor(nowMs / 1000)}`
    const pollerStamp = this.pollers
      .map((p) => {
        const lc = p.liveCandidate?.()
        return `${p.cli}|${p.meta?.label || ''}|${p.meta?.color || ''}|${lc?.ts || 0}|${lc?.model || ''}|${p.lastError?.status || 0}`
      })
      .join('\n')
    if (
      this._snapshotMemo &&
      this._snapshotMemo.tzKey === tzKey &&
      this._snapshotMemo.records === records &&
      this._snapshotMemo.todayKey === todayKey &&
      this._snapshotMemo.nowKey === nowKey &&
      this._snapshotMemo.pollerStamp === pollerStamp
    ) {
      return { ...this._snapshotMemo.value, generatedAt: now.getTime() }
    }
    // Day covers local 00:00 -> 24:00 ([dayStart, dayEnd)); week and month are
    // rolling 7d / 30d windows ending now; all covers all records. Matches
    // db.cloudOverview() and tokenstat-web.
    const midnight = new Date(now)
    midnight.setHours(0, 0, 0, 0)
    const nextMidnight = new Date(midnight)
    nextMidnight.setDate(nextMidnight.getDate() + 1)
    const dayStart = midnight.getTime()
    const dayEnd = nextMidnight.getTime()
    const weekStart = nowMs - 7 * 86400000
    const monthStart = nowMs - 30 * 86400000

    // 5 fixed built-in CLIs + whatever LiteLLM providers are currently active,
    // so a dynamic `litellm:<id>` cli id never hits a missing blank accumulator.
    const dynamicIds = this.pollers.map((p) => p.cli)
    const allCliIds = [...CLIS, ...dynamicIds]
    // Poller (LiteLLM) records carry synthetic timestamps — noon UTC of the
    // usage day, which can even sit in the local future — so they must never
    // win the "live" race below; pollers report real sync times instead.
    const pollerClis = new Set(dynamicIds)
    const blank = () => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, cost: 0, count: 0 })
    const perCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
    const todayPerCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
    const weekPerCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
    const monthPerCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
    const perModel = new Map()
    const todayPerModel = new Map()
    const weekPerModel = new Map()
    const monthPerModel = new Map()
    const perDay = new Map() // dayKey -> { [cli]: total }
    const sessionsMap = new Map()
    const todaySessionsMap = new Map()
    const projectsMap = new Map()
    const cliZeroTemplate = Object.fromEntries(allCliIds.map((c) => [c, 0]))
    let latest = null

    for (const r of records) {
      const cost = costFor(r)
      if (perCli[r.cli]) add(perCli[r.cli], r, cost)
      const dk = dayKey(r.ts)
      const isToday = r.ts >= dayStart && r.ts < dayEnd
      // Keep week/month upper-unbounded so synthetic noon-UTC daily buckets
      // (LiteLLM) in UTC+12..UTC+14 are not dropped when they land past local
      // midnight, matching the prior >= weekStart / >= monthStart semantics.
      const inWeek = r.ts >= weekStart
      const inMonth = r.ts >= monthStart
      if (isToday && todayPerCli[r.cli]) add(todayPerCli[r.cli], r, cost)
      if (inWeek && weekPerCli[r.cli]) add(weekPerCli[r.cli], r, cost)
      if (inMonth && monthPerCli[r.cli]) add(monthPerCli[r.cli], r, cost)

      // Model IDs are shared across CLIs/providers. Keep source identity so
      // Cursor bootstrap rows cannot absorb AGY's use of the same Opus model.
      const modelKey = JSON.stringify([r.cli, r.model])
      const pricing = pricingInfoFor(r.model, r.cli)
      if (!perModel.has(modelKey)) perModel.set(modelKey, { model: r.model, cli: r.cli, pricing, ...blank() })
      add(perModel.get(modelKey), r, cost)

      if (isToday) {
        if (!todayPerModel.has(modelKey)) todayPerModel.set(modelKey, { model: r.model, cli: r.cli, pricing, ...blank() })
        add(todayPerModel.get(modelKey), r, cost)
      }
      if (inWeek) {
        if (!weekPerModel.has(modelKey)) weekPerModel.set(modelKey, { model: r.model, cli: r.cli, pricing, ...blank() })
        add(weekPerModel.get(modelKey), r, cost)
      }
      if (inMonth) {
        if (!monthPerModel.has(modelKey)) monthPerModel.set(modelKey, { model: r.model, cli: r.cli, pricing, ...blank() })
        add(monthPerModel.get(modelKey), r, cost)
      }

      let d = perDay.get(dk)
      if (!d) {
        d = { day: dk, total: 0, ...cliZeroTemplate }
        perDay.set(dk, d)
      }
      if (r.cli in d) d[r.cli] += r.total
      d.total += r.total

      const sKey = r.cli + '|' + r.sessionId
      let s = sessionsMap.get(sKey)
      if (!s) {
        s = { cli: r.cli, sessionId: r.sessionId, project: r.project, model: r.model, total: 0, cost: 0, lastTs: 0 }
        sessionsMap.set(sKey, s)
      }
      s.total += r.total
      s.cost += cost
      if (r.ts > s.lastTs) {
        s.lastTs = r.ts
        s.model = r.model
        s.project = r.project
      }

      if (isToday) {
        let ts = todaySessionsMap.get(sKey)
        if (!ts) {
          ts = { cli: r.cli, sessionId: r.sessionId, project: r.project, model: r.model, total: 0, cost: 0, lastTs: 0 }
          todaySessionsMap.set(sKey, ts)
        }
        ts.total += r.total
        ts.cost += cost
        if (r.ts > ts.lastTs) {
          ts.lastTs = r.ts
          ts.model = r.model
          ts.project = r.project
        }
      }

      const proj = r.project || '(unknown)'
      const pKey = r.cli + '|' + proj
      let p = projectsMap.get(pKey)
      if (!p) {
        p = { cli: r.cli, sessionId: pKey, project: proj, total: 0, cost: 0, lastTs: 0 }
        projectsMap.set(pKey, p)
      }
      p.total += r.total
      p.cost += cost
      if (r.ts > p.lastTs) p.lastTs = r.ts

      if (!pollerClis.has(r.cli) && (!latest || r.ts > latest.ts)) latest = r
    }

    // Pollers compete for "live" via their real last-sync-with-new-usage time.
    for (const p of this.pollers) {
      const lc = p.liveCandidate?.()
      if (lc && (!latest || lc.ts > latest.ts)) latest = lc
    }

    const sessions = [...sessionsMap.values()].sort((a, b) => b.lastTs - a.lastTs)
    const todaySessions = [...todaySessionsMap.values()].sort((a, b) => b.lastTs - a.lastTs)

    const value = {
      generatedAt: now.getTime(),
      // Scope boundaries: day is local 00:00 -> 24:00 ([dayStart, dayEnd));
      // weekStart and monthStart are rolling 7d / 30d cutoffs before now.
      ranges: { dayStart, dayEnd, weekStart, monthStart },
      totals: {
        all: sumCli(perCli),
        today: sumCli(todayPerCli),
        week: sumCli(weekPerCli),
        month: sumCli(monthPerCli),
      },
      perCli,
      todayPerCli,
      weekPerCli,
      monthPerCli,
      perModel: [...perModel.values()].sort((a, b) => b.total - a.total),
      todayPerModel: [...todayPerModel.values()].sort((a, b) => b.total - a.total),
      weekPerModel: [...weekPerModel.values()].sort((a, b) => b.total - a.total),
      monthPerModel: [...monthPerModel.values()].sort((a, b) => b.total - a.total),
      perDay: [...perDay.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-30),
      recentSessions: sessions.slice(0, 12),
      todayRecentSessions: todaySessions.slice(0, 12),
      recentProjects: [...projectsMap.values()].sort((a, b) => b.total - a.total).slice(0, 12),
      sessionCount: sessions.length,
      live: latest
        ? { cli: latest.cli, model: latest.model, project: latest.project, ts: latest.ts }
        : null,
      // Active LiteLLM providers, for the renderer to merge onto its 5 fixed
      // built-in CLI entries so each shows up as its own labeled/colored row.
      providers: this.pollers.map((p) => ({
        id: p.cli,
        label: p.meta.label,
        color: p.meta.color,
        ...(p.archived ? { archived: true } : {}),
        ...(p.lastError?.status ? { error: { status: p.lastError.status } } : {}),
      })),
    }
    this._snapshotMemo = {
      tzKey,
      records,
      todayKey,
      nowKey,
      pollerStamp,
      value,
    }
    return value
  }

  // ---- live watching -------------------------------------------------------

  async start() {
    // Only local files are watched and swept in real time. Network-backed
    // parsers (Cursor) and remote proxy pollers (LiteLLM) are refreshed by the
    // main process on app open, once per hour, and on manual refresh.
    await this.scanAllLocal({ fullSignature: false })
    if (this._cacheDirty) this.scheduleCacheSave(2000)
    // Stat-sweep fallback for writers the fs-event path goes deaf on. Codex
    // holds its rollout file open for the whole session and appends without
    // the mtime ever changing: the OS event does fire, but chokidar stats the
    // file, sees neither mtime nor its own cached size move, and drops the
    // event — so a session's usage only ever landed when a NEW rollout file
    // was created. ingestFile() compares size as well as mtime, so a plain
    // stat sweep catches exactly what chokidar throws away. Polling mode
    // (usePolling) does NOT help — it makes the same stat comparison.
    this._sweepCount = 0
    const sweepTimer = setInterval(async () => {
      if (this._sweeping) return // a cold-ish sweep must not stack up
      this._sweeping = true
      try {
        this._sweepCount++
        const fullSignature = this._sweepCount % FULL_SIG_EVERY_SWEEPS === 0
        const hotOnly = !fullSignature && this._sweepCount % FULL_STAT_EVERY_SWEEPS !== 0
        if (await this.scanAllLocal({ fullSignature, honorCooldown: true, hotOnly })) {
          this.emit('update', this.snapshot())
        }
      } catch (err) {
        console.warn('local sweep failed:', err?.message || err)
      } finally {
        this._sweeping = false
      }
    }, SWEEP_MS)
    this._pollTimers.push(sweepTimer)

    // Prefer Node's native recursive fs.watch (single OS ReadDirectoryChangesW
    // handle on Windows / FSEvents on macOS -> ~1ms startup, ~0% idle CPU vs
    // chokidar indexing 10k+ files and burning ~67% CPU on Windows). Fall back
    // to chokidar only on platforms/kernels lacking recursive fs.watch.
    const roots = [...new Set(PARSERS.filter((p) => !p.network).flatMap((p) => p.roots))]
    const onWatchFile = (file) => {
      const base = file.replace(/-(wal|journal)$/, '')
      const parser = this.parserFor(base)
      if (parser && !parser.network) this._queueRescan(base)
    }
    let chokidarMod = null
    for (const root of roots) {
      if (!fs.existsSync(root)) continue
      try {
        const watcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
          if (typeof filename !== 'string' || !filename) return
          onWatchFile(path.join(root, filename))
        })
        watcher.on('error', (err) => {
          console.warn(`fs.watch error for ${root}:`, err?.message || err)
        })
        this.watchers.push(watcher)
      } catch {
        if (!chokidarMod) chokidarMod = (await import('chokidar')).default
        const watcher = chokidarMod.watch(root, {
          ignoreInitial: true,
          ignored: (filePath, stats) => {
            if (!stats?.isFile()) return false
            const base = filePath.replace(/-(wal|journal)$/, '')
            const p = this.parserFor(base)
            return !p || Boolean(p.network)
          },
        })
        watcher.on('add', onWatchFile).on('change', onWatchFile).on('unlink', onWatchFile)
        this.watchers.push(watcher)
      }
    }
    this.emit('update', this.snapshot())
  }

  _queueRescan(file, delayMs = 400) {
    // Debounce bursts of fs events into one snapshot emit without stacking
    // overlapping drains while a large SQLite file is still being parsed.
    this._pending = this._pending || new Set()
    this._pending.add(file)
    if (this._scanTimer || this._drainingPending) return
    this._scanTimer = setTimeout(() => {
      this._scanTimer = null
      this._drainPending()
    }, delayMs)
  }

  async _drainPending() {
    if (this._drainingPending) return
    this._drainingPending = true
    let deferredDelay = null
    try {
      while (this._pending && this._pending.size > 0) {
        const files = [...this._pending]
        this._pending.clear()
        let changed = false
        const deferred = []
        for (const f of files) {
          const entry = this.files.get(f)
          if (
            entry &&
            entry.parser?.kind === 'path' &&
            !entry.parser.network &&
            entry.size >= LARGE_WATCH_BYTES &&
            entry.lastParsedAt
          ) {
            const waitMs = LARGE_WATCH_COOLDOWN_MS - (Date.now() - entry.lastParsedAt)
            if (waitMs > 0) {
              deferred.push(f)
              deferredDelay = deferredDelay == null ? waitMs : Math.min(deferredDelay, waitMs)
              continue
            }
          }
          changed = (await this.ingestFile(f)) || changed
        }
        if (changed) this.emit('update', this.snapshot())
        if (this._cacheDirty) this.scheduleCacheSave()
        if (deferred.length) {
          const hadImmediate = this._pending.size > 0
          for (const f of deferred) this._pending.add(f)
          if (hadImmediate) deferredDelay = null
          break
        }
      }
    } catch (err) {
      console.warn('queued rescan failed:', err?.message || err)
    } finally {
      this._drainingPending = false
      if (this._pending && this._pending.size > 0 && !this._scanTimer && this.watchers.length > 0) {
        const nextDelay = deferredDelay != null ? Math.max(400, deferredDelay) : 400
        this._scanTimer = setTimeout(() => {
          this._scanTimer = null
          this._drainPending()
        }, nextDelay)
      }
    }
  }

  async stop() {
    clearTimeout(this._scanTimer)
    this._scanTimer = null
    if (this._cacheSaveTimer) {
      clearTimeout(this._cacheSaveTimer)
      this._cacheSaveTimer = null
    }
    if (this._pending) this._pending.clear()
    for (const w of this.watchers) await w.close()
    this.watchers = []
    for (const t of this._pollTimers) clearInterval(t)
    this._pollTimers = []
  }
}

// Collapse records that share a `dedupKey` to a single occurrence. Parsers set
// the key on formats that write the same usage row to disk more than once
// (Claude per-content-block lines + resume copies, Gemini re-appended logs).
// Keyless records (Antigravity turns) are always kept. Codex turns carry a
// dedupKey so a .jsonl and its .jsonl.zst, or a rollout turn repeated in a
// desktop ephemeral log, are counted once.
function dedupe(records) {
  const seen = new Set()
  const out = []
  for (const r of records) {
    if (r.dedupKey) {
      if (seen.has(r.dedupKey)) continue
      seen.add(r.dedupKey)
    }
    out.push(r)
  }
  return out
}

function add(acc, r, cost) {
  acc.total += r.total
  acc.input += r.input
  acc.output += r.output
  acc.cacheRead += r.cacheRead
  acc.cacheCreate += r.cacheCreate
  acc.reasoning += r.reasoning
  acc.cost += cost
  acc.count += r.turns || 1
}

function sumCli(perCli) {
  const out = { total: 0, cost: 0, count: 0 }
  for (const c of Object.values(perCli)) {
    out.total += c.total
    out.cost += c.cost
    out.count += c.count
  }
  return out
}

// Local-day key (YYYY-MM-DD) so "today" matches the user's wall clock.
// Memoized by 15-minute bucket (900,000 ms), the finest timezone offset
// granularity on Earth, so 60k+ records share ~3k cached Date conversions.
const _dayKeyCache = new Map()
const _hourStartCache = new Map()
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
    _dayKeyCache.clear()
    _hourStartCache.clear()
  }
  return _tzKey
}

function dayKey(ms) {
  currentTzKey()
  const q = Math.floor(ms / 900000)
  let k = _dayKeyCache.get(q)
  if (k !== undefined) return k
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  k = `${y}-${m}-${day}`
  if (_dayKeyCache.size > 50000) _dayKeyCache.clear()
  _dayKeyCache.set(q, k)
  return k
}

function hourStartLocal(ms) {
  currentTzKey()
  const q = Math.floor(ms / 900000)
  let h = _hourStartCache.get(q)
  if (h !== undefined) return h
  const d = new Date(ms)
  d.setMinutes(0, 0, 0)
  h = d.getTime()
  if (_hourStartCache.size > 50000) _hourStartCache.clear()
  _hourStartCache.set(q, h)
  return h
}

const ARCHIVE_HOUR_MS = 3600 * 1000
const ARCHIVE_DST_SPRING_SLACK_MS = 15 * 60 * 1000

function isArchivedHourOverlap(ts, existingHour, incomingHour) {
  if (existingHour === incomingHour) return true
  if (!Number.isFinite(ts) || !Number.isFinite(existingHour)) return false
  const diff = ts - existingHour
  if (diff >= 0 && diff < ARCHIVE_HOUR_MS) return true
  // Fractional-hour DST spring-forward (e.g. Pacific/Chatham +12:45 -> +13:45)
  // can push `setMinutes(0, 0, 0)` up to 15 minutes ahead of `ts`.
  if (diff >= -ARCHIVE_DST_SPRING_SLACK_MS && diff < 0 && hourStartLocal(existingHour) !== existingHour) {
    return true
  }
  return false
}

function matchesArchivedSessionRow(ts, existing, incomingHour) {
  if (isArchivedHourOverlap(ts, existing.hour, incomingHour)) return true
  if (
    Number.isFinite(ts) &&
    Number.isFinite(existing.minTs) &&
    Number.isFinite(existing.maxTs) &&
    ts >= existing.minTs &&
    ts <= existing.maxTs
  ) {
    return true
  }
  return false
}

function addPartTotals(dst, src) {
  dst.input += src.input || 0
  dst.output += src.output || 0
  dst.cacheRead += src.cacheRead || 0
  dst.cacheCreate += src.cacheCreate || 0
  dst.reasoning += src.reasoning || 0
  dst.total += src.total || 0
  dst.turns += src.turns || 1
}

function partsStatsEqual(a, b) {
  return (
    (a.input || 0) === (b.input || 0) &&
    (a.output || 0) === (b.output || 0) &&
    (a.cacheRead || 0) === (b.cacheRead || 0) &&
    (a.cacheCreate || 0) === (b.cacheCreate || 0) &&
    (a.reasoning || 0) === (b.reasoning || 0) &&
    (a.total || 0) === (b.total || 0) &&
    (a.turns || 1) === (b.turns || 1)
  )
}

function subtractLive(r, live) {
  if (!live) return r
  const total = r.total - live.total
  if (total <= 0) return null
  return {
    ...r,
    input: Math.max(0, r.input - live.input),
    output: Math.max(0, r.output - live.output),
    cacheRead: Math.max(0, r.cacheRead - live.cacheRead),
    cacheCreate: Math.max(0, r.cacheCreate - live.cacheCreate),
    reasoning: Math.max(0, r.reasoning - live.reasoning),
    total,
    turns: Math.max(1, (r.turns || 1) - (live.turns || 1)),
  }
}

function sumParts(r, parts) {
  if (!parts.length) return null
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheCreate = 0
  let reasoning = 0
  let total = 0
  let turns = 0
  for (const p of parts) {
    input += p.input || 0
    output += p.output || 0
    cacheRead += p.cacheRead || 0
    cacheCreate += p.cacheCreate || 0
    reasoning += p.reasoning || 0
    total += p.total || 0
    turns += p.turns || 1
  }
  if (total <= 0) return null
  return { ...r, input, output, cacheRead, cacheCreate, reasoning, total, turns, parts }
}

// Canonical path form for slash/case-insensitive prefix matching on Windows,
// so config roots tolerate forward or back slashes.
function norm(p) {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase()
}

function inRoot(normFile, root) {
  const nr = norm(root).replace(/\/+$/, '')
  return normFile === nr || normFile.startsWith(nr + '/')
}

function findRoot(file, roots) {
  if (!Array.isArray(roots)) return null
  const f = norm(file)
  let best = null
  for (const r of roots) {
    if (inRoot(f, r) && (!best || norm(r).length > norm(best).length)) best = r
  }
  return best
}

function recordsEqual(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.cli !== y.cli ||
      x.ts !== y.ts ||
      x.model !== y.model ||
      x.sessionId !== y.sessionId ||
      x.project !== y.project ||
      x.total !== y.total ||
      x.input !== y.input ||
      x.output !== y.output ||
      x.cacheRead !== y.cacheRead ||
      x.cacheCreate !== y.cacheCreate ||
      x.reasoning !== y.reasoning ||
      x.reasoningIncludedInOutput !== y.reasoningIncludedInOutput ||
      x.cost !== y.cost ||
      x.turns !== y.turns ||
      x.dedupKey !== y.dedupKey ||
      x.root !== y.root
    ) {
      return false
    }
  }
  return true
}

async function mapWithConcurrency(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency, items.length))
  if (limit === 1) {
    for (const item of items) await fn(item)
    return
  }
  let idx = 0
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (idx < items.length) {
        const cur = items[idx++]
        await fn(cur)
      }
    })
  )
}

export async function readRange(file, start, end) {
  const len = end - start
  if (len <= 0) return Buffer.alloc(0)
  const handle = await fsp.open(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(len)
    let off = 0
    while (off < len) {
      const { bytesRead } = await handle.read(buf, off, len - off, start + off)
      if (!bytesRead) break
      off += bytesRead
    }
    return off === len ? buf : buf.subarray(0, off)
  } finally {
    await handle.close()
  }
}

async function walk(root, match, sidecarSuffixes = []) {
  const files = []
  const existingSidecars = sidecarSuffixes.length ? new Set() : null
  const failedDirs = []
  async function rec(dir) {
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') failedDirs.push(dir)
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) await rec(full)
      else if (match(full)) files.push(full)
      else if (existingSidecars && sidecarSuffixes.some((s) => e.name.endsWith(s))) {
        existingSidecars.add(full)
      }
    }
  }
  await rec(root)
  return { files, existingSidecars, failedDirs }
}
