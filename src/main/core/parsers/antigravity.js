import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { AGY_DESKTOP_ROOT, CLI_ROOTS } from '../paths.js'
import { readSqliteSnapshot, sqliteSignature } from '../sqliteSnapshot.js'
import { parseCreateTableSchema, withSqliteBtreeReader } from '../sqliteBtree.js'

const require = createRequire(import.meta.url)

// Antigravity CLI and desktop app store each conversation as a SQLite database:
//   ~/.gemini/antigravity-cli/conversations/<uuid>.db
//   ~/.gemini/antigravity/conversations/<uuid>.db
// Inside, the `gen_metadata` table has one protobuf blob per model turn. The
// blob layout (reverse-engineered, no published schema) that we rely on:
//   field 1 (message) = generation info
//     .4  (message) = token usage: 2=fresh input, 3=output total,
//                     5=cached context (absent on turn 1), 9=thinking (subset
//                     of 3), 10=visible output (3 = 9 + 10)
//     .9.4 (message) = timestamp {1: epoch seconds, 2: nanos}
//     .21 (string)  = model display name, e.g. "Gemini 3.1 Pro (High)"
//     .19 (string)  = model fallback id, e.g. "gemini-pro-default"
// The per-conversation workspace lives in `trajectory_metadata_blob` as a
// file:// URI. Whole-file re-parse on change (SQLite pages get rewritten in
// place, so there is no stable append offset to tail).
//
// Performance: primary path reads ONLY the needed SQLite table B-tree pages
// (`gen_metadata`, `trajectory_metadata_blob`, and column prefix 0..4 of
// `steps`) directly via pure-JS random-access reads (`sqliteBtree.js`),
// skipping ~30+ MB of unused `steps.step_payload` and `executor_metadata` blobs
// and eliminating sql.js WASM heap bloat across thousands of DBs. `sql.js` is
// retained strictly as a lazy fallback for unusual SQLite formats.

let wasmBinaryCache = null
let sqlPromise = null
let activeDbs = 0
const RECYCLE_AFTER_BYTES = 32 * 1024 * 1024

function getSql() {
  if (!sqlPromise) {
    const initSqlJs = require('sql.js')
    if (!wasmBinaryCache) {
      const wasmPath = path.join(path.dirname(require.resolve('sql.js')), 'sql-wasm.wasm')
      wasmBinaryCache = fs.readFileSync(wasmPath)
    }
    sqlPromise = initSqlJs({ wasmBinary: wasmBinaryCache }).catch((err) => {
      sqlPromise = null
      throw err instanceof Error ? err : new Error(String(err))
    })
  }
  return sqlPromise
}

function resetSqlInstance() {
  if (activeDbs === 0) {
    sqlPromise = null
  }
}

// Minimal protobuf wire-format walker: returns [field, wireType, value] tuples
// (varints as Number, length-delimited as Buffer), or null on malformed input.
function decodeProto(buf) {
  const out = []
  let i = 0
  try {
    while (i < buf.length) {
      let key = 0
      let shift = 0
      for (;;) {
        const b = buf[i++]
        key |= (b & 0x7f) << shift
        shift += 7
        if (!(b & 0x80)) break
      }
      const field = key >>> 3
      const wt = key & 7
      if (wt === 0) {
        let v = 0n
        let s = 0n
        for (;;) {
          const b = buf[i++]
          v |= BigInt(b & 0x7f) << s
          s += 7n
          if (!(b & 0x80)) break
        }
        out.push([field, 0, Number(v)])
      } else if (wt === 2) {
        let len = 0
        let s = 0
        for (;;) {
          const b = buf[i++]
          len |= (b & 0x7f) << s
          s += 7
          if (!(b & 0x80)) break
        }
        out.push([field, 2, buf.subarray(i, i + len)])
        i += len
      } else if (wt === 5) {
        i += 4
        out.push([field, 5, null])
      } else if (wt === 1) {
        i += 8
        out.push([field, 1, null])
      } else {
        return null
      }
    }
  } catch {
    return null
  }
  return i === buf.length ? out : null
}

const first = (msg, field) => msg?.find((t) => t[0] === field)?.[2]
const sub = (msg, field) => {
  const v = first(msg, field)
  return Buffer.isBuffer(v) ? decodeProto(v) : null
}

function timestamp(msg) {
  const seconds = first(msg, 1)
  if (typeof seconds !== 'number' || seconds < 1e9 || seconds > 1e10) return null
  return seconds * 1000 + Math.floor((first(msg, 2) || 0) / 1e6)
}

function parseWorkspaceBlob(blob) {
  if (!(blob instanceof Uint8Array)) return null
  const m = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
    .toString('utf8')
    .match(/file:\/\/\/([A-Za-z0-9._~:/%@&+=,;!$'()*-]+)/)
  if (!m) return null
  try {
    return path.basename(decodeURIComponent(m[1]))
  } catch {
    return null
  }
}

function parseStepMeta(type, blob, byResponse, byIndex) {
  if (!(blob instanceof Uint8Array)) {
    if (type === 15) byIndex.push(null)
    return
  }
  const meta = decodeProto(Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength))
  const ts = timestamp(sub(meta, 8)) || timestamp(sub(meta, 7)) || timestamp(sub(meta, 6)) || timestamp(sub(meta, 1))
  const responseId = first(sub(meta, 9), 11)
  if (Buffer.isBuffer(responseId) && ts) byResponse.set(responseId.toString('utf8'), ts)
  if (type === 15) byIndex.push(ts)
}

function decodeGenRow(idx, blob) {
  if (!(blob instanceof Uint8Array)) return null
  const top = decodeProto(Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength))
  const gen = top && sub(top, 1)
  const usage = gen && sub(gen, 4)
  if (!usage) return null
  const input = first(usage, 2) || 0
  const output = first(usage, 3) || 0
  const cacheRead = first(usage, 5) || 0
  const reasoning = first(usage, 9) || 0
  const responseId = first(usage, 11)?.toString('utf8')
  const tsMsg = sub(sub(gen, 9) || [], 4)
  const modelRaw = first(gen, 21) || first(gen, 19)
  return {
    idx,
    tsDirect: timestamp(tsMsg),
    responseId,
    model: modelRaw ? modelRaw.toString('utf8') : 'antigravity',
    input,
    output,
    cacheRead,
    reasoning,
  }
}

function buildRecord(g, ts, sessionId, project) {
  return {
    cli: 'agy',
    ts,
    model: g.model,
    sessionId,
    project,
    input: g.input,
    output: g.output,
    cacheRead: g.cacheRead,
    cacheCreate: 0,
    reasoning: g.reasoning,
    reasoningIncludedInOutput: true,
    total: g.input + g.output + g.cacheRead,
    dedupKey: g.responseId ? `agy-response:${g.responseId}` : `agy:${sessionId}:${g.idx}`,
  }
}

function buildRecords(genEntries, stepTimes, sessionId, project, fallbackTs, prevTsByKey = null) {
  const records = []
  let unresolved = false
  for (const g of genEntries) {
    const key = g.responseId ? `agy-response:${g.responseId}` : `agy:${sessionId}:${g.idx}`
    const resolvedTs =
      g.tsDirect ||
      (prevTsByKey && prevTsByKey.get(key)) ||
      stepTimes.byResponse.get(g.responseId) ||
      (!g.responseId && stepTimes.byIndex[g.idx]) ||
      null
    if (!resolvedTs) unresolved = true
    records.push(buildRecord(g, resolvedTs || fallbackTs, sessionId, project))
  }
  return { records, unresolved }
}

function genMatchesRecord(g, rec, sessionId) {
  if (!g || !rec) return false
  const key = g.responseId ? `agy-response:${g.responseId}` : `agy:${sessionId}:${g.idx}`
  return (
    rec.dedupKey === key &&
    rec.model === g.model &&
    rec.input === g.input &&
    rec.output === g.output &&
    rec.cacheRead === g.cacheRead &&
    rec.reasoning === g.reasoning
  )
}

function colValue(vals, rowid, colIdx, rowidAliasIndex) {
  if (colIdx === rowidAliasIndex && vals[colIdx] == null) return rowid
  return vals[colIdx]
}

// Fast zero-WASM B-tree path with incremental tailing for active conversation
// DBs. When `prevContext` supplies prior records + `state.agyLastIdx`, seeks
// straight to the tail of `gen_metadata` and reverse-scans `steps` only for
// newly added generations (stopping as soon as their responseIds are found),
// cutting active-session re-parse I/O from ~25-40 MB to ~100-300 KB.
// Returns `records[]` on success, or `null` to signal sql.js fallback.
export async function parseFileBtree(file, fallbackTs, prevContext = null) {
  const sessionId = path.basename(file, '.db')
  const prevRecords = prevContext && Array.isArray(prevContext.prevRecords) ? prevContext.prevRecords : null
  const state = prevContext && prevContext.state && typeof prevContext.state === 'object' ? prevContext.state : null
  const force = Boolean(prevContext?.force)

  const res = await withSqliteBtreeReader(file, async ({ tables, scanTable }) => {
    const genTbl = tables.get('gen_metadata')
    if (!genTbl) {
      if (state) {
        delete state.agyLastIdx
        delete state.agyUnresolved
      }
      return []
    }
    const genSchema = parseCreateTableSchema(genTbl.sql)
    if (!genSchema) return null
    const genIdxCol = genSchema.columns.indexOf('idx')
    const genDataCol = genSchema.columns.indexOf('data')
    if (genIdxCol < 0 || genDataCol < 0) return null
    const genMaxCol = Math.max(genIdxCol, genDataCol)
    const isRowidGen = genIdxCol === genSchema.rowidAliasIndex

    const readProject = async (hint) => {
      if (hint && hint !== 'antigravity') return hint
      let project = 'antigravity'
      const tmbTbl = tables.get('trajectory_metadata_blob')
      if (tmbTbl) {
        const tmbSchema = parseCreateTableSchema(tmbTbl.sql)
        if (!tmbSchema) return null
        const dataCol = tmbSchema.columns.indexOf('data')
        if (dataCol >= 0) {
          const okTmb = await scanTable(
            tmbTbl.rootPage,
            (_rowid, vals) => {
              const p = parseWorkspaceBlob(vals[dataCol])
              if (p) project = p
              return true // LIMIT 1
            },
            { maxCol: dataCol }
          )
          if (!okTmb) return null
        }
      }
      return project
    }

    const resolveStepsByResponseReverse = async (missingIds) => {
      const byResponse = new Map()
      if (!missingIds.size) return byResponse
      const stepsTbl = tables.get('steps')
      if (!stepsTbl) return byResponse
      const stepsSchema = parseCreateTableSchema(stepsTbl.sql)
      if (!stepsSchema) return null
      const sIdxCol = stepsSchema.columns.indexOf('idx')
      const sTypeCol = stepsSchema.columns.indexOf('step_type')
      const sMetaCol = stepsSchema.columns.indexOf('metadata')
      if (sIdxCol < 0 || sTypeCol < 0 || sMetaCol < 0) return null
      const stepsMaxCol = Math.max(sIdxCol, sTypeCol, sMetaCol)
      const okSteps = await scanTable(
        stepsTbl.rootPage,
        (_rowid, vals) => {
          const blob = vals[sMetaCol]
          if (blob instanceof Uint8Array) {
            const meta = decodeProto(Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength))
            const responseId = first(sub(meta, 9), 11)
            if (Buffer.isBuffer(responseId)) {
              const idStr = responseId.toString('utf8')
              if (missingIds.has(idStr)) {
                const ts =
                  timestamp(sub(meta, 8)) ||
                  timestamp(sub(meta, 7)) ||
                  timestamp(sub(meta, 6)) ||
                  timestamp(sub(meta, 1))
                if (ts) {
                  byResponse.set(idStr, ts)
                  missingIds.delete(idStr)
                  if (missingIds.size === 0) return true
                }
              }
            }
          }
          return false
        },
        { maxCol: stepsMaxCol, reverse: true }
      )
      return okSteps ? byResponse : null
    }

    // Fast incremental tail path for active conversation DBs:
    // Seek straight to `state.agyLastIdx` in `gen_metadata`. If the anchor row
    // is intact and no newer rows exist (every non-generation step/UI/WAL
    // write), return `prevRecords` immediately without scanning `steps` at all.
    if (
      !force &&
      isRowidGen &&
      prevRecords &&
      prevRecords.length > 0 &&
      state &&
      Number.isInteger(state.agyLastIdx) &&
      !state.agyUnresolved
    ) {
      const tailRows = []
      let tailDefaultFallback = false
      const okTail = await scanTable(
        genTbl.rootPage,
        (rowid, vals) => {
          if (
            (vals.length <= genIdxCol && genSchema.hasNonNullDefault[genIdxCol]) ||
            (vals.length <= genDataCol && genSchema.hasNonNullDefault[genDataCol])
          ) {
            tailDefaultFallback = true
            return true
          }
          const idx = colValue(vals, rowid, genIdxCol, genSchema.rowidAliasIndex)
          const decoded = decodeGenRow(idx, vals[genDataCol])
          if (decoded) tailRows.push(decoded)
          return false
        },
        { maxCol: genMaxCol, minRowid: state.agyLastIdx }
      )
      if (!okTail || tailDefaultFallback) return null

      const prevLast = prevRecords[prevRecords.length - 1]
      if (tailRows.length >= 1 && tailRows[0].idx === state.agyLastIdx && genMatchesRecord(tailRows[0], prevLast, sessionId)) {
        if (tailRows.length === 1) {
          return prevRecords
        }
        const added = tailRows.slice(1)
        const needTs = added.filter((g) => !g.tsDirect)
        if (needTs.every((g) => Boolean(g.responseId))) {
          const project = await readProject(prevRecords[0]?.project)
          if (project === null) return null
          const missingIds = new Set(needTs.map((g) => g.responseId))
          const byResponse = await resolveStepsByResponseReverse(missingIds)
          if (byResponse === null) return null
          const { records: addedRecords, unresolved } = buildRecords(
            added,
            { byResponse, byIndex: [] },
            sessionId,
            project,
            fallbackTs
          )
          state.agyLastIdx = added[added.length - 1].idx
          if (unresolved) state.agyUnresolved = true
          else delete state.agyUnresolved
          return [...prevRecords, ...addedRecords]
        }
      }
    }

    // Full gen_metadata scan (cold parse, cache-seed without agyLastIdx, force,
    // or non-append mutation). Still reuses resolved timestamps from prevRecords
    // and reverse-scans `steps` only for unresolved responseIds.
    const genRows = []
    let genDefaultFallback = false
    const okGen = await scanTable(
      genTbl.rootPage,
      (rowid, vals) => {
        if (
          (vals.length <= genIdxCol && genSchema.hasNonNullDefault[genIdxCol]) ||
          (vals.length <= genDataCol && genSchema.hasNonNullDefault[genDataCol])
        ) {
          genDefaultFallback = true
          return true
        }
        const idx = colValue(vals, rowid, genIdxCol, genSchema.rowidAliasIndex)
        const blob = vals[genDataCol]
        const decoded = decodeGenRow(idx, blob)
        if (decoded) genRows.push(decoded)
        return false
      },
      { maxCol: genMaxCol }
    )
    if (!okGen || genDefaultFallback) return null
    if (genRows.length === 0) {
      if (state) {
        delete state.agyLastIdx
        delete state.agyUnresolved
      }
      return []
    }
    if (!isRowidGen) {
      genRows.sort((a, b) => (a.idx ?? 0) - (b.idx ?? 0))
    }

    const project = await readProject(!force ? prevRecords?.[0]?.project : null)
    if (project === null) return null

    let prevTsByKey = null
    if (!force && prevRecords && prevRecords.length > 0 && !state?.agyUnresolved) {
      prevTsByKey = new Map()
      for (const r of prevRecords) {
        if (r?.dedupKey && Number.isFinite(r.ts)) prevTsByKey.set(r.dedupKey, r.ts)
      }
    }

    const stepTimes = { byResponse: new Map(), byIndex: [] }
    const stillNeedTs = genRows.filter((g) => {
      if (g.tsDirect) return false
      const key = g.responseId ? `agy-response:${g.responseId}` : `agy:${sessionId}:${g.idx}`
      return !(prevTsByKey && prevTsByKey.has(key))
    })

    if (stillNeedTs.length > 0) {
      if (stillNeedTs.every((g) => Boolean(g.responseId))) {
        const missingIds = new Set(stillNeedTs.map((g) => g.responseId))
        const byResponse = await resolveStepsByResponseReverse(missingIds)
        if (byResponse === null) return null
        stepTimes.byResponse = byResponse
      } else {
        const stepsTbl = tables.get('steps')
        if (stepsTbl) {
          const stepsSchema = parseCreateTableSchema(stepsTbl.sql)
          if (!stepsSchema) return null
          const sIdxCol = stepsSchema.columns.indexOf('idx')
          const sTypeCol = stepsSchema.columns.indexOf('step_type')
          const sMetaCol = stepsSchema.columns.indexOf('metadata')
          if (sIdxCol < 0 || sTypeCol < 0 || sMetaCol < 0) return null
          const stepsMaxCol = Math.max(sIdxCol, sTypeCol, sMetaCol)
          if (sIdxCol === stepsSchema.rowidAliasIndex) {
            const okSteps = await scanTable(
              stepsTbl.rootPage,
              (_rowid, vals) => {
                parseStepMeta(vals[sTypeCol], vals[sMetaCol], stepTimes.byResponse, stepTimes.byIndex)
                return false
              },
              { maxCol: stepsMaxCol }
            )
            if (!okSteps) return null
          } else {
            const rawSteps = []
            const okSteps = await scanTable(
              stepsTbl.rootPage,
              (rowid, vals) => {
                rawSteps.push([colValue(vals, rowid, sIdxCol, stepsSchema.rowidAliasIndex), vals[sTypeCol], vals[sMetaCol]])
                return false
              },
              { maxCol: stepsMaxCol }
            )
            if (!okSteps) return null
            rawSteps.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0))
            for (const [, type, blob] of rawSteps) {
              parseStepMeta(type, blob, stepTimes.byResponse, stepTimes.byIndex)
            }
          }
        }
      }
    }

    const { records, unresolved } = buildRecords(genRows, stepTimes, sessionId, project, fallbackTs, prevTsByKey)
    if (state) {
      if (isRowidGen && genRows.length > 0) state.agyLastIdx = genRows[genRows.length - 1].idx
      else delete state.agyLastIdx
      if (unresolved) state.agyUnresolved = true
      else delete state.agyUnresolved
    }
    return records
  })
  return res.ok ? res.value : null
}

function modelStepTimesSqlJs(db) {
  let stmt = null
  try {
    const byResponse = new Map()
    const byIndex = []
    stmt = db.prepare('SELECT step_type, metadata FROM steps ORDER BY idx')
    while (stmt.step()) {
      const [type, blob] = stmt.get()
      parseStepMeta(type, blob, byResponse, byIndex)
    }
    return { byResponse, byIndex }
  } catch {
    return { byResponse: new Map(), byIndex: [] }
  } finally {
    if (stmt) {
      try { stmt.free() } catch {}
    }
  }
}

function workspaceOfSqlJs(db) {
  let stmt = null
  try {
    stmt = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1')
    if (!stmt.step()) return null
    const [blob] = stmt.get()
    return parseWorkspaceBlob(blob)
  } catch {
    return null
  } finally {
    if (stmt) {
      try { stmt.free() } catch {}
    }
  }
}

export async function parseFileSqlJs(file, fallbackTs) {
  const buf = await readSqliteSnapshot(file)
  const SQL = await getSql()
  const bufBytes = buf?.length || 0
  let db = null
  let shouldReset = bufBytes >= RECYCLE_AFTER_BYTES
  activeDbs++
  try {
    try {
      db = new SQL.Database(buf)
    } catch (err) {
      shouldReset = true
      throw err instanceof Error ? err : new Error(String(err))
    }
    const sessionId = path.basename(file, '.db')
    const genRows = []
    let stmt = null
    try {
      stmt = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx')
      while (stmt.step()) {
        const [idx, blob] = stmt.get()
        const decoded = decodeGenRow(idx, blob)
        if (decoded) genRows.push(decoded)
      }
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err))
    } finally {
      if (stmt) {
        try { stmt.free() } catch {}
      }
    }
    if (genRows.length === 0) return []
    const project = workspaceOfSqlJs(db) || 'antigravity'
    const stepTimes = genRows.some((g) => !g.tsDirect)
      ? modelStepTimesSqlJs(db)
      : { byResponse: new Map(), byIndex: [] }
    return buildRecords(genRows, stepTimes, sessionId, project, fallbackTs).records
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        shouldReset = true
      }
    }
    activeDbs--
    if (shouldReset) resetSqlInstance()
  }
}

export const antigravity = {
  cli: 'agy',
  roots: CLI_ROOTS.agy,
  desktopRoot: AGY_DESKTOP_ROOT,
  kind: 'path',
  sidecars: ['-wal', '-journal'],
  signature: sqliteSignature,
  match: (file) => file.endsWith('.db'),
  async parseFile(file, prevContext = null) {
    const fallbackTs = (await fs.promises.stat(file)).mtimeMs
    const fast = await parseFileBtree(file, fallbackTs, prevContext)
    if (fast !== null) return fast
    if (prevContext?.state && typeof prevContext.state === 'object') {
      delete prevContext.state.agyLastIdx
      delete prevContext.state.agyUnresolved
    }
    return parseFileSqlJs(file, fallbackTs)
  },
}
