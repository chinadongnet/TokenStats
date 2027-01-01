import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { EventEmitter, once } from 'node:events'
import { claude } from './parsers/claude.js'
import { codex, exportCodexLimitsState, importCodexLimitsState } from './parsers/codex.js'
import { zstdToString } from './zstdText.js'
import { geminiJsonl, geminiJson } from './parsers/gemini.js'
import { antigravity } from './parsers/antigravity.js'
import { cursor } from './parsers/cursor.js'
import { costFor, pricingInfoFor } from './pricing.js'
import { CLIS } from './paths.js'
import { renameAtomic, writeFileAtomicSync } from './atomicWrite.js'

const JSONL_CHUNK_BYTES = 1024 * 1024
const CACHE_BATCH_FILES = 250

const PARSERS = [claude, codex, geminiJsonl, geminiJson, antigravity, cursor]

// How often the local sweep re-checks hot open files (see start()). Native
// recursive fs.watch handles creates/deletes/normal writes within ~400ms; this
// sweep is the fallback for Windows writers that append without advancing mtime
// (Codex rollouts, open SQLite WAL files). Routine 8s sweeps check ONLY hot
// files already in `this.files` (zero `readdir` when watchers are active); full
// directory walk + stat runs every ~5m; 24h-warm DB header sweep every ~15m.
export const SWEEP_MS = 8 * 1000
const FULL_STAT_EVERY_SWEEPS = 38 // ~5 min full walk + stat across all roots
const FULL_SIG_EVERY_SWEEPS = 112 // ~15 min header sweep for 24h-warm DBs
const HOT_STAT_WINDOW_MS = 2 * 3600 * 1000
const CODEX_HOT_WINDOW_MS = 24 * 3600 * 1000
const CODEX_HOT_NEWEST_KEEP = 8
const RECENT_SIG_WINDOW_MS = 15 * 60 * 1000
const COLD_FULL_SIG_WINDOW_MS = 24 * 3600 * 1000
const PATH_WATCH_MIN_COOLDOWN_MS = 2000
const LARGE_WATCH_BYTES = 4 * 1024 * 1024
const LARGE_WATCH_COOLDOWN_MS = 10000
const CACHE_SAVE_DELAY_MS = 5 * 60 * 1000
const JSONL_NOOP_DIRTY_BYTES = 64 * 1024
const SCAN_CONCURRENCY = 8
// v4: string-pooled compact tuple cache (~6x smaller raw JSON & peak RSS vs v3).
// loadCache() still reads v3 caches seamlessly so upgrades avoid a cold rescan.
const PARSE_CACHE_VERSION = 4

// Intern repeated low-cardinality strings (cli, model, project, root) so V8
// shares string storage across 150k+ records instead of duplicating them.
const _internMap = new Map()
function internStr(s) {
  if (typeof s !== 'string' || s.length === 0) return s
  const hit = _internMap.get(s)
  if (hit !== undefined) return hit
  if (_internMap.size > 20000) _internMap.clear()
  _internMap.set(s, s)
  return s
}

function internRecord(r, normRoot) {
  if (!r || typeof r !== 'object') return r
  if (r.cli) r.cli = internStr(r.cli)
  if (r.model) r.model = internStr(r.model)
  if (r.project) r.project = internStr(r.project)
  if (normRoot && !r.root) r.root = normRoot
  else if (r.root) r.root = internStr(r.root)
  return r
}

// Only Claude (repeated content-block lines) and Gemini (re-appended message
// arrays) emit true intra-file duplicates. Codex turn keys are for cross-file
// (.jsonl vs .jsonl.zst / desktop log) dedup and must stay intact per file.
const INTRA_FILE_DEDUP_CLIS = new Set(['claude', 'gemini'])

function dedupeWithinFile(records, cli) {
  if (!INTRA_FILE_DEDUP_CLIS.has(cli)) return records || []
  if (!Array.isArray(records) || records.length <= 1) return records || []
  let seen = null
  let out = null
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    const dk = r?.dedupKey
    if (dk) {
      if (!seen) seen = new Set()
      if (seen.has(dk)) {
        if (!out) out = records.slice(0, i)
        continue
      }
      seen.add(dk)
    }
    if (out) out.push(r)
  }
  return out || records
}

function parseSidecarBytes(sidecarsSig) {
  if (typeof sidecarsSig !== 'string' || !sidecarsSig) return 0
  let sum = 0
  for (const part of sidecarsSig.split('|')) {
    if (!part || part.endsWith(':missing')) continue
    const firstColon = part.indexOf(':')
    if (firstColon < 0) continue
    const secondColon = part.indexOf(':', firstColon + 1)
    const sz = Number(secondColon > firstColon ? part.slice(firstColon + 1, secondColon) : part.slice(firstColon + 1))
    if (Number.isFinite(sz) && sz > 0) sum += sz
  }
  return sum
}

function defaultSessionIdForFile(file, baseName) {
  const b = baseName || path.basename(file)
  if (b.endsWith('.db')) return b.slice(0, -3)
  if (b.endsWith('.jsonl.zst')) return b.slice(0, -10)
  if (b.endsWith('.jsonl')) return b.slice(0, -6)
  if (b.endsWith('.json')) return b.slice(0, -5)
  return b
}

// In-memory index of every parsed file:
//   path -> { parser, normRoot, size, mtimeMs, sidecarBytes, sidecarsSig, signature, state, records[] }
// JSONL files are tailed incrementally from the last byte offset; JSON files
// (Gemini) are re-parsed whole. Aggregation is computed on demand from records.
export class Store extends EventEmitter {
  constructor({ cachePath = null } = {}) {
    super()
    this.files = new Map()
    this.history = new Map()
    this.watchers = []
    this._watchedRoots = new Set()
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

  _restoreV4Row(row, strs, savedAt) {
    if (!Array.isArray(row) || row.length < 8) return false
    const [dirIdx, baseName, size, mtimeMs, sidecarsSigIdx, signature, state, compactRecs] = row
    if (typeof baseName !== 'string' || !Array.isArray(compactRecs)) return false
    const sAt = (idx) => (idx >= 0 && idx < strs.length ? strs[idx] : '')
    const dir = sAt(dirIdx)
    const file = dir ? path.join(dir, baseName) : baseName
    const parser = this.parserFor(file)
    if (!parser || parser.network) return false
    if (this.files.has(file)) return false
    const normRoot = findNormRoot(file, parser)
    const defSid = defaultSessionIdForFile(file, baseName)
    const records = new Array(compactRecs.length)
    let outIdx = 0
    for (let i = 0; i < compactRecs.length; i++) {
      const c = compactRecs[i]
      if (!Array.isArray(c) || c.length < 12) continue
      const flags = c[11] || 0
      let dk = null
      if (flags & 8) {
        const rawDk = c[12]
        if (typeof rawDk === 'string') {
          if (flags & 16) dk = 'agy-response:' + rawDk
          else if (flags & 32) dk = 'codex|turn|' + rawDk
          else dk = rawDk
        }
      }
      const rec = {
        cli: internStr(sAt(c[0])),
        ts: c[1],
        model: internStr(sAt(c[2])),
        sessionId: c[3] === -1 ? defSid : sAt(c[3]),
        project: internStr(sAt(c[4])),
        input: c[5],
        output: c[6],
        cacheRead: c[7],
        cacheCreate: c[8],
        reasoning: c[9],
        total: c[10],
      }
      if (flags & 1) rec.reasoningIncludedInOutput = true
      if (dk) rec.dedupKey = dk
      if (flags & 2) rec.cost = c[13]
      if (flags & 4) rec.turns = c[14]
      if (normRoot) rec.root = normRoot
      records[outIdx++] = rec
    }
    if (outIdx < records.length) records.length = outIdx
    const sidecarsSig = sAt(sidecarsSigIdx)
    this.files.set(file, {
      parser,
      normRoot,
      size: Number(size) || 0,
      mtimeMs: Number(mtimeMs) || 0,
      sidecarBytes: parseSidecarBytes(sidecarsSig),
      sidecarsSig: typeof sidecarsSig === 'string' ? sidecarsSig : '',
      signature: typeof signature === 'string' ? signature : undefined,
      state: state && typeof state === 'object' ? state : {},
      records: dedupeWithinFile(records, parser.cli),
      lastParsedAt: savedAt,
      fromCache: true,
    })
    return true
  }

  _restoreV3Row(row, savedAt) {
    if (!Array.isArray(row) || row.length < 7) return false
    const [file, size, mtimeMs, sidecarsSig, signature, state, rawRecs] = row
    if (typeof file !== 'string' || !Array.isArray(rawRecs)) return false
    const parser = this.parserFor(file)
    if (!parser || parser.network) return false
    if (this.files.has(file)) return false
    const normRoot = findNormRoot(file, parser)
    const records = dedupeWithinFile(rawRecs, parser.cli)
    for (let i = 0; i < records.length; i++) internRecord(records[i], normRoot)
    const sigStr = typeof sidecarsSig === 'string' ? sidecarsSig : ''
    this.files.set(file, {
      parser,
      normRoot,
      size: Number(size) || 0,
      mtimeMs: Number(mtimeMs) || 0,
      sidecarBytes: parseSidecarBytes(sigStr),
      sidecarsSig: sigStr,
      signature: typeof signature === 'string' ? signature : undefined,
      state: state && typeof state === 'object' ? state : {},
      records,
      lastParsedAt: savedAt,
      fromCache: true,
    })
    return true
  }

  async loadCache() {
    if (!this._cachePath) return false
    let rs = null
    let gunzip = null
    let rl = null
    try {
      await fsp.access(this._cachePath)
      rs = fs.createReadStream(this._cachePath, { highWaterMark: 64 * 1024 })
      gunzip = zlib.createGunzip({ chunkSize: 64 * 1024 })
      // Forward stream errors into gunzip so the readline async iterator rejects cleanly.
      rs.on('error', (err) => gunzip.destroy(err))
      rs.pipe(gunzip)
      rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity })

      let header = null
      let strs = null
      let savedAt = 0
      let restored = 0
      let isNdjsonV4 = false

      for await (const line of rl) {
        if (!line) continue
        if (!header) {
          header = JSON.parse(line)
          if (!header || typeof header !== 'object') return false
          if (header.version !== PARSE_CACHE_VERSION && header.version !== 3) return false
          if (header.codexLimits) importCodexLimitsState(header.codexLimits)
          savedAt = Number(header.savedAt) || 0
          if (header.version === PARSE_CACHE_VERSION && header.format === 'ndjson' && Array.isArray(header.strings)) {
            isNdjsonV4 = true
            strs = header.strings
          } else if (header.version === PARSE_CACHE_VERSION && Array.isArray(header.strings) && Array.isArray(header.files)) {
            for (const row of header.files) {
              if (this._restoreV4Row(row, header.strings, savedAt)) restored++
            }
            if (restored > 0) this._cacheDirty = true
            break
          } else if (header.version === 3 && Array.isArray(header.files)) {
            for (const row of header.files) {
              if (this._restoreV3Row(row, savedAt)) restored++
            }
            if (restored > 0) this._cacheDirty = true
            break
          } else {
            return false
          }
          continue
        }
        if (isNdjsonV4) {
          const batch = JSON.parse(line)
          if (!Array.isArray(batch)) continue
          for (let i = 0; i < batch.length; i++) {
            if (this._restoreV4Row(batch[i], strs, savedAt)) restored++
          }
        }
      }
      this._cacheLoaded = restored > 0
      return this._cacheLoaded
    } catch {
      return false
    } finally {
      rl?.close()
      rs?.destroy()
      gunzip?.destroy()
    }
  }

  _collectCacheEncodingContext() {
    const strings = []
    const strIdx = new Map()
    const putStr = (s) => {
      const val = typeof s === 'string' ? s : ''
      let idx = strIdx.get(val)
      if (idx === undefined) {
        idx = strings.length
        strings.push(val)
        strIdx.set(val, idx)
      }
      return idx
    }
    const entries = []
    for (const [file, entry] of this.files.entries()) {
      if (!entry?.parser || entry.parser.network) continue
      if (file.startsWith('poller:') || file.startsWith('bootstrap:') || file.startsWith('virtual:')) continue
      if (entry.tail && entry.tail.length > 0) continue
      if (entry.signature === undefined) continue
      if (!Array.isArray(entry.records)) continue
      const dir = path.dirname(file)
      const baseName = path.basename(file)
      const defSid = defaultSessionIdForFile(file, baseName)
      putStr(dir)
      putStr(entry.sidecarsSig || '')
      for (let i = 0; i < entry.records.length; i++) {
        const r = entry.records[i]
        putStr(r.cli)
        putStr(r.model)
        if (r.sessionId !== defSid) putStr(r.sessionId)
        putStr(r.project)
      }
      entries.push([file, dir, baseName, defSid, entry])
    }
    return { strings, strIdx, entries }
  }

  _encodeCacheRow(dir, baseName, defSid, entry, strIdx) {
    const getIdx = (s) => strIdx.get(typeof s === 'string' ? s : '') ?? 0
    const compactRecs = new Array(entry.records.length)
    for (let i = 0; i < entry.records.length; i++) {
      const r = entry.records[i]
      let flags = 0
      if (r.reasoningIncludedInOutput) flags |= 1
      const hasCost = typeof r.cost === 'number'
      if (hasCost) flags |= 2
      const hasTurns = typeof r.turns === 'number' && r.turns !== 1
      if (hasTurns) flags |= 4
      let dkOut = null
      if (typeof r.dedupKey === 'string' && r.dedupKey.length > 0) {
        flags |= 8
        if (r.dedupKey.startsWith('agy-response:')) {
          flags |= 16
          dkOut = r.dedupKey.slice(13)
        } else if (r.dedupKey.startsWith('codex|turn|')) {
          flags |= 32
          dkOut = r.dedupKey.slice(11)
        } else {
          dkOut = r.dedupKey
        }
      }
      const sidIdx = r.sessionId === defSid ? -1 : getIdx(r.sessionId)
      const tuple = [
        getIdx(r.cli),
        r.ts,
        getIdx(r.model),
        sidIdx,
        getIdx(r.project),
        r.input || 0,
        r.output || 0,
        r.cacheRead || 0,
        r.cacheCreate || 0,
        r.reasoning || 0,
        r.total || 0,
        flags,
      ]
      if (hasTurns) {
        tuple.push(dkOut, hasCost ? r.cost : null, r.turns)
      } else if (hasCost) {
        tuple.push(dkOut, r.cost)
      } else if (flags & 8) {
        tuple.push(dkOut)
      }
      compactRecs[i] = tuple
    }
    return [
      getIdx(dir),
      baseName,
      entry.size || 0,
      entry.mtimeMs || 0,
      getIdx(entry.sidecarsSig || ''),
      entry.signature ?? '',
      entry.state && Object.keys(entry.state).length ? entry.state : null,
      compactRecs,
    ]
  }

  scheduleCacheSave(delayMs = CACHE_SAVE_DELAY_MS) {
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
    const ctx = this._collectCacheEncodingContext()
    const savedAt = Date.now()
    const codexLimits = exportCodexLimitsState()
    this._cacheSaving = (async () => {
      const tmpPath = `${this._cachePath}.${process.pid}.tmp`
      let handle = null
      try {
        await fsp.mkdir(path.dirname(this._cachePath), { recursive: true })
        handle = await fsp.open(tmpPath, 'w')
        const gz = zlib.createGzip({ level: 1, chunkSize: 64 * 1024 })
        let writeErr = null
        const sinkDone = (async () => {
          try {
            for await (const chunk of gz) {
              await handle.write(chunk)
            }
          } catch (err) {
            writeErr = err
            gz.destroy()
          }
        })()
        const writeLine = async (str) => {
          if (writeErr) throw writeErr
          if (!gz.write(str)) await once(gz, 'drain')
        }
        await writeLine(
          JSON.stringify({
            version: PARSE_CACHE_VERSION,
            format: 'ndjson',
            savedAt,
            codexLimits,
            strings: ctx.strings,
          }) + '\n'
        )
        const { entries, strIdx } = ctx
        for (let i = 0; i < entries.length; i += CACHE_BATCH_FILES) {
          const end = Math.min(entries.length, i + CACHE_BATCH_FILES)
          const batch = new Array(end - i)
          for (let j = i; j < end; j++) {
            const [, dir, baseName, defSid, entry] = entries[j]
            batch[j - i] = this._encodeCacheRow(dir, baseName, defSid, entry, strIdx)
          }
          await writeLine(JSON.stringify(batch) + '\n')
        }
        gz.end()
        await sinkDone
        if (writeErr) throw writeErr
        await handle.sync()
        await handle.close()
        handle = null
        const ok = await renameAtomic(tmpPath, this._cachePath)
        if (!ok) {
          this._cacheDirty = true
          return false
        }
        return true
      } catch {
        if (handle) await handle.close().catch(() => {})
        await fsp.unlink(tmpPath).catch(() => {})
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
      const ctx = this._collectCacheEncodingContext()
      const parts = [
        Buffer.from(
          JSON.stringify({
            version: PARSE_CACHE_VERSION,
            format: 'ndjson',
            savedAt: Date.now(),
            codexLimits: exportCodexLimitsState(),
            strings: ctx.strings,
          }) + '\n',
          'utf8'
        ),
      ]
      const { entries, strIdx } = ctx
      for (let i = 0; i < entries.length; i += CACHE_BATCH_FILES) {
        const end = Math.min(entries.length, i + CACHE_BATCH_FILES)
        const batch = new Array(end - i)
        for (let j = i; j < end; j++) {
          const [, dir, baseName, defSid, entry] = entries[j]
          batch[j - i] = this._encodeCacheRow(dir, baseName, defSid, entry, strIdx)
        }
        parts.push(Buffer.from(JSON.stringify(batch) + '\n', 'utf8'))
      }
      const gz = zlib.gzipSync(Buffer.concat(parts), { level: 1 })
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
      entry = {
        parser,
        normRoot: findNormRoot(file, parser),
        size: 0,
        mtimeMs: 0,
        sidecarBytes: 0,
        state: {},
        records: [],
      }
      this.files.set(file, entry)
    } else if (entry.normRoot === undefined) {
      entry.normRoot = findNormRoot(file, parser)
    }
    if (honorCooldown && !force && parser.kind === 'path' && !parser.network && entry.lastParsedAt) {
      const totalBytes = (entry.size || 0) + (entry.sidecarBytes || 0)
      const cooldownMs = totalBytes >= LARGE_WATCH_BYTES ? LARGE_WATCH_COOLDOWN_MS : PATH_WATCH_MIN_COOLDOWN_MS
      if (Date.now() - entry.lastParsedAt < cooldownMs) {
        return false
      }
    }
    let sidecarBytes = 0
    let walSize = 0
    let hasNonEmptySidecar = false
    const sidecars = await Promise.all((parser.sidecars || []).map(async (suffix) => {
      const sidePath = file + suffix
      if (existingSidecars && !existingSidecars.has(sidePath)) {
        return `${suffix}:missing`
      }
      try {
        const s = await fsp.stat(sidePath)
        const sz = s.size || 0
        sidecarBytes += sz
        if (sz > 0) hasNonEmptySidecar = true
        if (suffix === '-wal') walSize = sz
        return `${suffix}:${sz}:${s.mtimeMs}:${s.ctimeMs}`
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
        return `${suffix}:missing`
      }
    }))
    const sidecarsSig = sidecars.join('|')
    const hasWal = walSize > 0
    // Skip opening thousands of old, untouched SQLite DBs on routine sweeps:
    // files with a non-empty WAL/journal or moved stat ALWAYS check; a 0-byte
    // idle -wal file that has not moved since the last sweep is treated as idle.
    // Otherwise check headers within 15m on routine sweeps, within 24h on
    // periodic full sweeps, and across all files only on explicit forceSignature.
    const ageMs = Date.now() - stat.mtimeMs
    const sigWindow = fullSignature ? COLD_FULL_SIG_WINDOW_MS : RECENT_SIG_WINDOW_MS
    if (
      !force &&
      !forceSignature &&
      entry.signature !== undefined &&
      stat.mtimeMs === entry.mtimeMs &&
      stat.size === entry.size &&
      sidecarsSig === entry.sidecarsSig &&
      !hasNonEmptySidecar &&
      ageMs > sigWindow
    ) {
      entry.sidecarBytes = sidecarBytes
      return false
    }
    const signature = sidecarsSig + (parser.signature ? await parser.signature(file, { hasWal }) : '')
    if (!force && stat.mtimeMs === entry.mtimeMs && stat.size === entry.size && signature === entry.signature) {
      entry.sidecarBytes = sidecarBytes
      return false
    }

    const prevRecords = entry.records
    const prevSignature = entry.signature
    const prevSize = entry.size
    const prevAgyLastIdx = entry.state?.agyLastIdx
    const beforeCodexLimits = parser === codex ? exportCodexLimitsState() : null
    const normRoot = entry.normRoot
    let recordsChanged = true
    let nextSize = stat.size
    try {
      if (parser.kind === 'json') {
        const text = await fsp.readFile(file, 'utf8')
        const nextRecords = dedupeWithinFile(parser.parseFile(text, file), parser.cli)
        for (let i = 0; i < nextRecords.length; i++) internRecord(nextRecords[i], normRoot)
        if (recordsEqual(prevRecords, nextRecords)) {
          recordsChanged = false
        } else {
          entry.records = nextRecords
        }
      } else if (parser.kind === 'binary') {
        const buf = await fsp.readFile(file)
        const nextRecords = dedupeWithinFile(await parser.parseFile(buf, file), parser.cli)
        for (let i = 0; i < nextRecords.length; i++) internRecord(nextRecords[i], normRoot)
        if (recordsEqual(prevRecords, nextRecords)) {
          recordsChanged = false
        } else {
          entry.records = nextRecords
        }
      } else if (parser.kind === 'path') {
        // File-backed parsers that need random/streamed access rather than a
        // whole-file Buffer. Cursor's state.vscdb can grow well past 2 GiB, and
        // Antigravity DBs stream only needed B-tree pages (tailing incrementally).
        if (stat.size < entry.size && entry.state) {
          delete entry.state.agyLastIdx
          delete entry.state.agyUnresolved
        }
        const rawNext = await parser.parseFile(file, { prevRecords, state: entry.state, force })
        if (rawNext === prevRecords) {
          recordsChanged = false
        } else {
          const nextRecords = dedupeWithinFile(rawNext, parser.cli)
          for (let i = 0; i < nextRecords.length; i++) internRecord(nextRecords[i], normRoot)
          if (recordsEqual(prevRecords, nextRecords)) {
            recordsChanged = false
          } else {
            entry.records = nextRecords
          }
        }
      } else if (file.endsWith('.jsonl.zst')) {
        // A zstd frame is not an append-only byte tail. Re-decode the whole
        // file whenever its size or mtime moves, and rebuild cumulative
        // deltas from a fresh state so a rewrite is not added twice.
        const text = zstdToString(await fsp.readFile(file))
        const state = {}
        const nextRecords = []
        const dedupIntra = INTRA_FILE_DEDUP_CLIS.has(parser.cli)
        const seenKeys = dedupIntra ? new Set() : null
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          const rec = parser.parseLine(line, state, file)
          if (!rec) continue
          if (seenKeys && rec.dedupKey) {
            if (seenKeys.has(rec.dedupKey)) continue
            seenKeys.add(rec.dedupKey)
          }
          internRecord(rec, normRoot)
          nextRecords.push(rec)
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
          // Stream large JSONL tails in bounded 1 MiB chunks so a 200-350 MB
          // Claude/Codex transcript never spikes working set by 500+ MB.
          const totalLen = stat.size - start
          const dedupIntra = INTRA_FILE_DEDUP_CLIS.has(parser.cli)
          let seenKeys = null
          const processCompleteBytes = (buf, end) => {
            if (end < 0) return
            const lines = buf.subarray(0, end).toString('utf8').split('\n')
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i]
              if (!line || !line.trim()) continue
              const rec = parser.parseLine(line, entry.state, file)
              if (!rec) continue
              if (dedupIntra && rec.dedupKey) {
                if (!seenKeys) {
                  seenKeys = new Set()
                  for (let k = 0; k < entry.records.length; k++) {
                    const dk = entry.records[k]?.dedupKey
                    if (dk) seenKeys.add(dk)
                  }
                }
                if (seenKeys.has(rec.dedupKey)) continue
                seenKeys.add(rec.dedupKey)
              }
              internRecord(rec, normRoot)
              entry.records.push(rec)
            }
          }
          if (totalLen <= JSONL_CHUNK_BYTES) {
            const chunk = await readRange(file, start, stat.size)
            nextSize = start + chunk.length
            const bytes = entry.tail?.length ? Buffer.concat([entry.tail, chunk]) : chunk
            const end = bytes.lastIndexOf(10)
            entry.tail = end + 1 < bytes.length ? Buffer.from(bytes.subarray(end + 1)) : null
            processCompleteBytes(bytes, end)
          } else {
            const handle = await fsp.open(file, 'r')
            try {
              const readBuf = Buffer.allocUnsafe(JSONL_CHUNK_BYTES)
              let pos = start
              let tail = entry.tail?.length ? entry.tail : null
              while (pos < stat.size) {
                const want = Math.min(JSONL_CHUNK_BYTES, stat.size - pos)
                const { bytesRead } = await handle.read(readBuf, 0, want, pos)
                if (!bytesRead) break
                pos += bytesRead
                const view = readBuf.subarray(0, bytesRead)
                const bytes = tail ? Buffer.concat([tail, view]) : view
                const end = bytes.lastIndexOf(10)
                if (end >= 0) {
                  processCompleteBytes(bytes, end)
                  tail = end + 1 < bytes.length ? Buffer.from(bytes.subarray(end + 1)) : null
                } else {
                  tail = tail ? bytes : Buffer.from(bytes)
                }
              }
              nextSize = pos
              entry.tail = tail
            } finally {
              await handle.close()
            }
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
    entry.sidecarBytes = sidecarBytes
    entry.sidecarsSig = sidecarsSig
    entry.signature = signature
    entry.lastParsedAt = Date.now()
    if (!parser.network) {
      const stateMoved = entry.state?.agyLastIdx !== prevAgyLastIdx
      const significantJsonlTail =
        parser.kind === 'jsonl' && Math.abs(nextSize - prevSize) >= JSONL_NOOP_DIRTY_BYTES
      if (recordsChanged || prevSignature === undefined || stateMoved || significantJsonlTail) {
        this._cacheDirty = true
      }
    }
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
    const walkedRootKeys = new Set()
    const seenFiles = new Set()
    const failedDirs = []
    const now = Date.now()
    const canSkipWalk = hotOnly && !forceSignature && !fullSignature && this.watchers.length > 0

    // Pre-collect hot targets from `this.files` in one fast in-memory pass so
    // routine 8s sweeps skip walking 34k+ files across watched roots entirely.
    let hotByParserRoot = null
    if (canSkipWalk) {
      hotByParserRoot = new Map()
      const codexCandidates = []
      const pushHot = (parser, normRoot, file) => {
        const key = `${parser.cli}:${parser.kind}:${normRoot}`
        let arr = hotByParserRoot.get(key)
        if (!arr) {
          arr = []
          hotByParserRoot.set(key, arr)
        }
        arr.push(file)
      }
      for (const [file, entry] of this.files.entries()) {
        if (!entry?.parser || entry.parser.network) continue
        if (file.startsWith('poller:') || file.startsWith('bootstrap:') || file.startsWith('virtual:')) continue
        const nr = entry.normRoot ?? findNormRoot(file, entry.parser)
        if (!nr || !this._watchedRoots.has(nr)) continue
        if (entry.parser === codex && !file.endsWith('.zst')) {
          if (now - entry.mtimeMs <= CODEX_HOT_WINDOW_MS || entry.signature === undefined) {
            pushHot(entry.parser, nr, file)
          } else {
            codexCandidates.push([entry.mtimeMs, nr, file])
          }
          continue
        }
        if (
          entry.signature === undefined ||
          (entry.sidecarBytes || 0) > 0 ||
          now - entry.mtimeMs <= HOT_STAT_WINDOW_MS
        ) {
          pushHot(entry.parser, nr, file)
        }
      }
      // Keep sweeping the newest few older Codex rollouts too in case a session
      // stayed open across multiple days without advancing mtime.
      if (codexCandidates.length) {
        codexCandidates.sort((a, b) => b[0] - a[0])
        for (let i = 0; i < Math.min(CODEX_HOT_NEWEST_KEEP, codexCandidates.length); i++) {
          pushHot(codex, codexCandidates[i][1], codexCandidates[i][2])
        }
      }
    }

    // Cache directory walks within one scanAll() call so parsers sharing a root
    // (geminiJsonl + geminiJson on ~/.gemini/tmp) only walk the tree once.
    const rawWalkCache = new Map()
    const walkRootRaw = async (root, sidecarSuffixes) => {
      const nr = normRootCached(root)
      const cacheKey = `${nr}|${sidecarSuffixes.join(',')}`
      if (rawWalkCache.has(cacheKey)) return rawWalkCache.get(cacheKey)
      const res = await walkAll(root, sidecarSuffixes)
      rawWalkCache.set(cacheKey, res)
      return res
    }

    for (const parser of PARSERS) {
      if (localOnly && parser.network) continue
      scannedParsers.add(parser)
      const sidecarSuffixes = parser.sidecars || []
      for (const root of parser.roots) {
        const nr = normRootCached(root)
        if (canSkipWalk && !parser.network && this._watchedRoots.has(nr)) {
          const targets = hotByParserRoot.get(`${parser.cli}:${parser.kind}:${nr}`)
          if (!targets || !targets.length) continue
          await mapWithConcurrency(targets, SCAN_CONCURRENCY, async (file) => {
            if (await this.ingestFile(file, { fullSignature, forceSignature, existingSidecars: null, honorCooldown })) {
              changed = true
            }
          })
          continue
        }
        walkedRootKeys.add(`${parser.cli}:${parser.kind}:${nr}`)
        const { allFiles, existingSidecars, failedDirs: walkFailed } = await walkRootRaw(root, sidecarSuffixes)
        if (walkFailed.length) failedDirs.push(...walkFailed)
        const files = allFiles.filter((f) => parser.match(f))
        if (!files.length) continue
        for (const f of files) seenFiles.add(f)
        const targets =
          hotOnly && !forceSignature && !fullSignature && !parser.network
            ? files.filter((file) => {
                if (parser === codex && !file.endsWith('.zst')) {
                  const entry = this.files.get(file)
                  return !entry || entry.signature === undefined || now - entry.mtimeMs <= CODEX_HOT_WINDOW_MS
                }
                const entry = this.files.get(file)
                if (!entry || entry.signature === undefined) return true
                if (sidecarSuffixes.some((s) => existingSidecars?.has(file + s))) return true
                if ((entry.sidecarBytes || 0) > 0) return true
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
    // Prune deleted or stale cached files belonging to parsers/roots we walked.
    // Never prune entries under roots we intentionally skipped in hotOnly mode
    // or directories whose readdir failed (e.g. transient EACCES on extra root).
    if (walkedRootKeys.size > 0) {
      for (const [key, entry] of [...this.files.entries()]) {
        if (key.startsWith('poller:') || key.startsWith('bootstrap:') || key.startsWith('virtual:')) continue
        if (!entry?.parser || !scannedParsers.has(entry.parser)) continue
        const entryRoot = entry.normRoot ?? findNormRoot(key, entry.parser)
        if (!entryRoot || !walkedRootKeys.has(`${entry.parser.cli}:${entry.parser.kind}:${entryRoot}`)) continue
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
    currentTzKey()
    const out = []
    const rootEarliest = new Map()
    const hasHistory = this.history.size > 0
    const ignoredByCli = hasHistory ? new Map() : null
    for (const [file, entry] of this.files.entries()) {
      if (entry.normRoot === undefined && entry.parser?.roots) {
        entry.normRoot = findNormRoot(file, entry.parser)
      }
      const normRoot = entry.normRoot || null
      if (hasHistory) {
        const keys = entry.state?.ignoredTurnKeys
        if (Array.isArray(keys) && keys.length && entry.parser?.cli) {
          let set = ignoredByCli.get(entry.parser.cli)
          if (!set) {
            set = new Set()
            ignoredByCli.set(entry.parser.cli, set)
          }
          for (let k = 0; k < keys.length; k++) if (keys[k]) set.add(keys[k])
        }
      }
      const recs = entry.records
      if (!recs || !recs.length) continue
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i]
        const rec = normRoot && !r.root ? { ...r, root: normRoot } : r
        out.push(rec)
        if (hasHistory) {
          const rk = rec.root ? (rec.root === normRoot ? normRoot : norm(rec.root)) : null
          if (rk) {
            const key = `${rec.cli}|${rk}`
            const prev = rootEarliest.get(key)
            if (prev === undefined || rec.ts < prev) rootEarliest.set(key, rec.ts)
          }
        }
      }
    }
    if (!hasHistory) return out

    // Single pass over `out` to index live dedupKeys, sessionIds, and earliest
    // timestamps per CLI instead of rescanning all 170k+ records per CLI.
    const liveDedupByCli = new Map()
    const liveSessionByCli = new Map()
    const earliestByCli = new Map()
    const unrootedHistoryClis = new Set()
    for (const [cli, rows] of this.history) {
      if (!rows || !rows.length) continue
      for (let i = 0; i < rows.length; i++) {
        if (!rows[i].root) {
          unrootedHistoryClis.add(cli)
          break
        }
      }
    }
    const legacyRecordsByCli = unrootedHistoryClis.size ? new Map() : null
    const desktopRootByCli = new Map()
    for (const cli of this.history.keys()) {
      const parser = PARSERS.find((p) => p.cli === cli)
      if (parser?.desktopRoot) desktopRootByCli.set(cli, norm(parser.desktopRoot))
    }

    for (let i = 0; i < out.length; i++) {
      const r = out[i]
      const cli = r.cli
      if (!this.history.has(cli)) continue
      const prevMin = earliestByCli.get(cli)
      if (prevMin === undefined || r.ts < prevMin) earliestByCli.set(cli, r.ts)
      if (r.dedupKey) {
        let s = liveDedupByCli.get(cli)
        if (!s) {
          s = new Set()
          liveDedupByCli.set(cli, s)
        }
        s.add(r.dedupKey)
      }
      if (r.sessionId && r.sessionId !== 'archived') {
        let s = liveSessionByCli.get(cli)
        if (!s) {
          s = new Set()
          liveSessionByCli.set(cli, s)
        }
        s.add(`session:${cli}:${r.sessionId}`)
      }
      if (legacyRecordsByCli && unrootedHistoryClis.has(cli)) {
        const dRoot = desktopRootByCli.get(cli)
        if (!dRoot || r.root !== dRoot) {
          let arr = legacyRecordsByCli.get(cli)
          if (!arr) {
            arr = []
            legacyRecordsByCli.set(cli, arr)
          }
          arr.push(r)
        }
      }
    }

    for (const [cli, rows] of this.history) {
      if (!rows || !rows.length) continue
      const parser = PARSERS.find((p) => p.cli === cli)
      const primaryRoot = parser?.roots?.[0]
      const defaultRoot = primaryRoot ? norm(primaryRoot) : null
      const desktopRoot = desktopRootByCli.get(cli) || null
      let hasAnyRootCutoff = false
      let legacyMaxCutoff = -Infinity
      for (const [key, earliest] of rootEarliest) {
        if (!key.startsWith(cli + '|')) continue
        hasAnyRootCutoff = true
        const rk = key.slice(cli.length + 1)
        if (rk !== desktopRoot) {
          const c = hourStartLocalFast(earliest)
          if (c > legacyMaxCutoff) legacyMaxCutoff = c
        }
      }
      if (defaultRoot && !rootEarliest.has(`${cli}|${defaultRoot}`)) {
        legacyMaxCutoff = Infinity
      }
      if (!hasAnyRootCutoff) {
        const earliest = earliestByCli.get(cli)
        legacyMaxCutoff = earliest !== undefined ? hourStartLocalFast(earliest) : Infinity
      }
      let legacyLiveBuckets = null
      if (unrootedHistoryClis.has(cli)) {
        legacyLiveBuckets = new Map()
        for (const r of dedupe(legacyRecordsByCli.get(cli) || [])) {
          const bKey = `${hourStartLocalFast(r.ts)}|${r.model}`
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
      }
      const liveSessionKeys = liveSessionByCli.get(cli) || EMPTY_SET
      const ignoredTurnKeys = ignoredByCli.get(cli) || EMPTY_SET
      const seenPartKeys = new Set(liveDedupByCli.get(cli) || EMPTY_SET)
      for (const r of rows) {
        if (r.root) {
          const earliest = rootEarliest.get(`${cli}|${r.root}`)
          const cutoff = earliest !== undefined ? hourStartLocalFast(earliest) : Infinity
          if (Array.isArray(r.parts) && r.parts.length) {
            const kept = r.parts.filter((p) => {
              const key = p.dedupKey
              if (!key || key.startsWith('history:')) return r.ts < cutoff
              if (key.startsWith('session:')) {
                if (liveSessionKeys.has(key)) return false
                const seenKey = `${key}|${r.hour ?? hourStartLocalFast(r.ts)}|${r.model}`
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
          legacyLiveBuckets?.get(`${hourStartLocalFast(r.ts)}|${r.model}`)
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
      const sf = prev.stampFiles
      const sr = prev.stampRecs
      const sl = prev.stampLens
      const sx = prev.stampLasts
      for (const [file, entry] of this.files.entries()) {
        const recs = entry?.records
        const len = Array.isArray(recs) ? recs.length : 0
        const last = len ? recs[len - 1] : null
        if (sf[i] !== file || sr[i] !== recs || sl[i] !== len || sx[i] !== last) {
          same = false
          break
        }
        i++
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
    const n = this.files.size
    const stampFiles = new Array(n)
    const stampRecs = new Array(n)
    const stampLens = new Array(n)
    const stampLasts = new Array(n)
    let idx = 0
    for (const [file, entry] of this.files.entries()) {
      const recs = entry?.records
      const len = Array.isArray(recs) ? recs.length : 0
      stampFiles[idx] = file
      stampRecs[idx] = recs
      stampLens[idx] = len
      stampLasts[idx] = len ? recs[len - 1] : null
      idx++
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
      stampFiles,
      stampRecs,
      stampLens,
      stampLasts,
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
    const dynamicIdsKey = dynamicIds.join('\0')
    const allCliIds = [...CLIS, ...dynamicIds]
    // Poller (LiteLLM) records carry synthetic timestamps — noon UTC of the
    // usage day, which can even sit in the local future — so they must never
    // win the "live" race below; pollers report real sync times instead.
    const pollerClis = new Set(dynamicIds)
    const blank = () => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, cost: 0, count: 0 })

    // Tier-1 memo: all-time aggregates (perCli, perModel, perDay, sessions,
    // projects, latest) depend ONLY on `(tzKey, records, dynamicIdsKey)` — not
    // on `nowMs`. Nested per-CLI Maps avoid 500k+ temporary key concatenations
    // per snapshot. On a base miss, window buckets are populated in the SAME
    // single pass so we never loop twice over recent records.
    const getNestedMap = (outer, cli) => {
      let m = outer.get(cli)
      if (!m) {
        m = new Map()
        outer.set(cli, m)
      }
      return m
    }
    const flattenNested = (outer) => {
      const out = []
      for (const inner of outer.values()) {
        for (const v of inner.values()) out.push(v)
      }
      return out
    }

    const todayPerCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
    const weekPerCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
    const monthPerCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
    const todayPerModel = new Map()
    const weekPerModel = new Map()
    const monthPerModel = new Map()
    const todaySessionsMap = new Map()

    let base = this._snapshotBaseMemo
    if (
      !base ||
      base.tzKey !== tzKey ||
      base.records !== records ||
      base.dynamicIdsKey !== dynamicIdsKey
    ) {
      const perCli = Object.fromEntries(allCliIds.map((c) => [c, blank()]))
      const perModelByCli = new Map()
      const perDay = new Map()
      const sessionsByCli = new Map()
      const projectsByCli = new Map()
      const cliZeroTemplate = Object.fromEntries(allCliIds.map((c) => [c, 0]))
      let latest = null
      const recentCutoff = Math.min(Date.now(), nowMs) - 32 * 86400000
      const recentRecords = []

      for (let i = 0; i < records.length; i++) {
        const r = records[i]
        const cli = r.cli
        const cost = costFor(r)
        if (perCli[cli]) add(perCli[cli], r, cost)
        const dk = dayKeyFast(r.ts)
        if (r.ts >= recentCutoff) recentRecords.push(r)

        const isToday = r.ts >= dayStart && r.ts < dayEnd
        const inWeek = r.ts >= weekStart
        const inMonth = r.ts >= monthStart

        // Model IDs are shared across CLIs/providers. Nested per-CLI Maps keep
        // source identity without allocating 170k concatenated key strings.
        const cliModels = getNestedMap(perModelByCli, cli)
        let pm = cliModels.get(r.model)
        if (!pm) {
          pm = { model: r.model, cli, pricing: pricingInfoFor(r.model, cli), ...blank() }
          cliModels.set(r.model, pm)
        }
        add(pm, r, cost)

        if (isToday) {
          if (todayPerCli[cli]) add(todayPerCli[cli], r, cost)
          const tModels = getNestedMap(todayPerModel, cli)
          let tm = tModels.get(r.model)
          if (!tm) {
            tm = { model: r.model, cli, pricing: pm.pricing, ...blank() }
            tModels.set(r.model, tm)
          }
          add(tm, r, cost)
          const tSess = getNestedMap(todaySessionsMap, cli)
          let ts = tSess.get(r.sessionId)
          if (!ts) {
            ts = { cli, sessionId: r.sessionId, project: r.project, model: r.model, total: 0, cost: 0, lastTs: 0 }
            tSess.set(r.sessionId, ts)
          }
          ts.total += r.total
          ts.cost += cost
          if (r.ts > ts.lastTs) {
            ts.lastTs = r.ts
            ts.model = r.model
            ts.project = r.project
          }
        }
        if (inWeek) {
          if (weekPerCli[cli]) add(weekPerCli[cli], r, cost)
          const wModels = getNestedMap(weekPerModel, cli)
          let wm = wModels.get(r.model)
          if (!wm) {
            wm = { model: r.model, cli, pricing: pm.pricing, ...blank() }
            wModels.set(r.model, wm)
          }
          add(wm, r, cost)
        }
        if (inMonth) {
          if (monthPerCli[cli]) add(monthPerCli[cli], r, cost)
          const mModels = getNestedMap(monthPerModel, cli)
          let mm = mModels.get(r.model)
          if (!mm) {
            mm = { model: r.model, cli, pricing: pm.pricing, ...blank() }
            mModels.set(r.model, mm)
          }
          add(mm, r, cost)
        }

        let d = perDay.get(dk)
        if (!d) {
          d = { day: dk, total: 0, ...cliZeroTemplate }
          perDay.set(dk, d)
        }
        if (cli in d) d[cli] += r.total
        d.total += r.total

        const cliSessions = getNestedMap(sessionsByCli, cli)
        let s = cliSessions.get(r.sessionId)
        if (!s) {
          s = { cli, sessionId: r.sessionId, project: r.project, model: r.model, total: 0, cost: 0, lastTs: 0 }
          cliSessions.set(r.sessionId, s)
        }
        s.total += r.total
        s.cost += cost
        if (r.ts > s.lastTs) {
          s.lastTs = r.ts
          s.model = r.model
          s.project = r.project
        }

        const proj = r.project || '(unknown)'
        const cliProjects = getNestedMap(projectsByCli, cli)
        let p = cliProjects.get(proj)
        if (!p) {
          p = { cli, sessionId: cli + '|' + proj, project: proj, total: 0, cost: 0, lastTs: 0 }
          cliProjects.set(proj, p)
        }
        p.total += r.total
        p.cost += cost
        if (r.ts > p.lastTs) p.lastTs = r.ts

        if (!pollerClis.has(cli) && (!latest || r.ts > latest.ts)) latest = r
      }

      let sessionCount = 0
      const allSessionIter = (function* () {
        for (const inner of sessionsByCli.values()) {
          sessionCount += inner.size
          for (const v of inner.values()) yield v
        }
      })()
      const allProjectIter = (function* () {
        for (const inner of projectsByCli.values()) {
          for (const v of inner.values()) yield v
        }
      })()

      base = {
        tzKey,
        records,
        dynamicIdsKey,
        recentCutoff,
        recentRecords,
        perCli,
        allTotals: sumCli(perCli),
        perModelList: flattenNested(perModelByCli).sort((a, b) => b.total - a.total),
        perModelByCli,
        perDayList: [...perDay.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-30),
        recentSessions: topK(allSessionIter, 12, (a, b) => b.lastTs - a.lastTs),
        recentProjects: topK(allProjectIter, 12, (a, b) => b.total - a.total),
        sessionCount,
        latest,
      }
      this._snapshotBaseMemo = base
    } else {
      // Tier-2 warm path: reuse cached all-time base and scan only recentRecords.
      const windowSrc =
        Math.min(dayStart, monthStart) >= base.recentCutoff ? base.recentRecords : records
      for (let i = 0; i < windowSrc.length; i++) {
        const r = windowSrc[i]
        const isToday = r.ts >= dayStart && r.ts < dayEnd
        const inWeek = r.ts >= weekStart
        const inMonth = r.ts >= monthStart
        if (!isToday && !inWeek && !inMonth) continue
        const cli = r.cli
        const cost = costFor(r)
        const pricing = base.perModelByCli.get(cli)?.get(r.model)?.pricing || pricingInfoFor(r.model, cli)

        if (isToday) {
          if (todayPerCli[cli]) add(todayPerCli[cli], r, cost)
          const tModels = getNestedMap(todayPerModel, cli)
          let tm = tModels.get(r.model)
          if (!tm) {
            tm = { model: r.model, cli, pricing, ...blank() }
            tModels.set(r.model, tm)
          }
          add(tm, r, cost)
          const tSess = getNestedMap(todaySessionsMap, cli)
          let ts = tSess.get(r.sessionId)
          if (!ts) {
            ts = { cli, sessionId: r.sessionId, project: r.project, model: r.model, total: 0, cost: 0, lastTs: 0 }
            tSess.set(r.sessionId, ts)
          }
          ts.total += r.total
          ts.cost += cost
          if (r.ts > ts.lastTs) {
            ts.lastTs = r.ts
            ts.model = r.model
            ts.project = r.project
          }
        }
        if (inWeek) {
          if (weekPerCli[cli]) add(weekPerCli[cli], r, cost)
          const wModels = getNestedMap(weekPerModel, cli)
          let wm = wModels.get(r.model)
          if (!wm) {
            wm = { model: r.model, cli, pricing, ...blank() }
            wModels.set(r.model, wm)
          }
          add(wm, r, cost)
        }
        if (inMonth) {
          if (monthPerCli[cli]) add(monthPerCli[cli], r, cost)
          const mModels = getNestedMap(monthPerModel, cli)
          let mm = mModels.get(r.model)
          if (!mm) {
            mm = { model: r.model, cli, pricing, ...blank() }
            mModels.set(r.model, mm)
          }
          add(mm, r, cost)
        }
      }
    }

    // Pollers compete for "live" via their real last-sync-with-new-usage time.
    let latest = base.latest
    for (const p of this.pollers) {
      const lc = p.liveCandidate?.()
      if (lc && (!latest || lc.ts > latest.ts)) latest = lc
    }

    const todaySessIter = (function* () {
      for (const inner of todaySessionsMap.values()) {
        for (const v of inner.values()) yield v
      }
    })()

    const value = {
      generatedAt: now.getTime(),
      // Scope boundaries: day is local 00:00 -> 24:00 ([dayStart, dayEnd));
      // weekStart and monthStart are rolling 7d / 30d cutoffs before now.
      ranges: { dayStart, dayEnd, weekStart, monthStart },
      totals: {
        all: base.allTotals,
        today: sumCli(todayPerCli),
        week: sumCli(weekPerCli),
        month: sumCli(monthPerCli),
      },
      perCli: base.perCli,
      todayPerCli,
      weekPerCli,
      monthPerCli,
      perModel: base.perModelList,
      todayPerModel: flattenNested(todayPerModel).sort((a, b) => b.total - a.total),
      weekPerModel: flattenNested(weekPerModel).sort((a, b) => b.total - a.total),
      monthPerModel: flattenNested(monthPerModel).sort((a, b) => b.total - a.total),
      perDay: base.perDayList,
      recentSessions: base.recentSessions,
      todayRecentSessions: topK(todaySessIter, 12, (a, b) => b.lastTs - a.lastTs),
      recentProjects: base.recentProjects,
      sessionCount: base.sessionCount,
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
    if (this._cacheDirty) this.scheduleCacheSave(15000)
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
    this._watchedRoots.clear()
    for (const root of roots) {
      if (!fs.existsSync(root)) continue
      const nr = normRootCached(root)
      try {
        const watcher = fs.watch(root, { recursive: true }, (_eventType, filename) => {
          if (typeof filename !== 'string' || !filename) return
          onWatchFile(path.join(root, filename))
        })
        watcher.on('error', (err) => {
          this._watchedRoots.delete(nr)
          console.warn(`fs.watch error for ${root}:`, err?.message || err)
        })
        this.watchers.push(watcher)
        this._watchedRoots.add(nr)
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
        this._watchedRoots.add(nr)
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
            entry.lastParsedAt
          ) {
            const totalBytes = (entry.size || 0) + (entry.sidecarBytes || 0)
            const cooldownMs = totalBytes >= LARGE_WATCH_BYTES ? LARGE_WATCH_COOLDOWN_MS : PATH_WATCH_MIN_COOLDOWN_MS
            const waitMs = cooldownMs - (Date.now() - entry.lastParsedAt)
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
    this._watchedRoots.clear()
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

const EMPTY_SET = new Set()

function dayKeyFast(ms) {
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

function dayKey(ms) {
  currentTzKey()
  return dayKeyFast(ms)
}

function hourStartLocalFast(ms) {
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

function hourStartLocal(ms) {
  currentTzKey()
  return hourStartLocalFast(ms)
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
const _normRootCache = new Map()
function norm(p) {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase()
}

function normRootCached(r) {
  let nr = _normRootCache.get(r)
  if (nr === undefined) {
    nr = internStr(norm(r).replace(/\/+$/, ''))
    if (_normRootCache.size > 2000) _normRootCache.clear()
    _normRootCache.set(r, nr)
  }
  return nr
}

function inRoot(normFile, root) {
  const nr = normRootCached(root)
  return normFile === nr || normFile.startsWith(nr + '/')
}

function findRoot(file, roots) {
  if (!Array.isArray(roots)) return null
  const f = norm(file)
  let best = null
  let bestLen = -1
  for (const r of roots) {
    const nr = normRootCached(r)
    if ((f === nr || f.startsWith(nr + '/')) && nr.length > bestLen) {
      best = r
      bestLen = nr.length
    }
  }
  return best
}

function findNormRoot(file, parser) {
  const roots = parser?.roots
  if (!Array.isArray(roots) || !roots.length) return null
  const f = norm(file)
  let best = null
  for (const r of roots) {
    const nr = normRootCached(r)
    if ((f === nr || f.startsWith(nr + '/')) && (!best || nr.length > best.length)) best = nr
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

async function walkAll(root, sidecarSuffixes = []) {
  const allFiles = []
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
      else {
        allFiles.push(full)
        if (existingSidecars && sidecarSuffixes.some((s) => e.name.endsWith(s))) {
          existingSidecars.add(full)
        }
      }
    }
  }
  await rec(root)
  return { allFiles, existingSidecars, failedDirs }
}

async function walk(root, match, sidecarSuffixes = []) {
  const { allFiles, existingSidecars, failedDirs } = await walkAll(root, sidecarSuffixes)
  return { files: allFiles.filter((f) => match(f)), existingSidecars, failedDirs }
}

// Select top-K items according to `cmp(a, b) < 0` in O(N * K) without sorting
// all 29k+ session/project objects.
function topK(iterable, k, cmp) {
  const top = []
  for (const item of iterable) {
    if (top.length < k) {
      top.push(item)
      let i = top.length - 1
      while (i > 0 && cmp(top[i], top[i - 1]) < 0) {
        const tmp = top[i]
        top[i] = top[i - 1]
        top[i - 1] = tmp
        i--
      }
    } else if (cmp(item, top[k - 1]) < 0) {
      top[k - 1] = item
      let i = k - 1
      while (i > 0 && cmp(top[i], top[i - 1]) < 0) {
        const tmp = top[i]
        top[i] = top[i - 1]
        top[i - 1] = tmp
        i--
      }
    }
  }
  return top
}
