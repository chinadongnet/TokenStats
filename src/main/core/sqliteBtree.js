import fsp from 'node:fs/promises'

// Pure-Node SQLite 3 B-tree + WAL reader for read-only table scans.
// Reads only the specific table B-tree pages (and only the column prefix up to
// `maxCol`) directly via random-access file reads, avoiding loading whole
// 50-75 MB conversation DBs into RAM or instantiating sql.js WASM heaps.
//
// Format reference: https://www.sqlite.org/fileformat2.html

const SQLITE_MAGIC = 'SQLite format 3\0'
const WAL_MAGIC_LE = 0x377f0682
const WAL_MAGIC_BE = 0x377f0683
const MAX_WAL_BYTES = 256 * 1024 * 1024
const MAX_BTREE_PAGES = 100000
const MAX_OVERFLOW_HOPS = 4096
const PAGE_CACHE_LIMIT = 128
const WAL_INDEX_CACHE_LIMIT = 64
const WAL_CHUNK_TARGET_BYTES = 256 * 1024

// Bounded LRU of lightweight WAL frame indexes (zero page bytes retained in RAM):
//   walPath -> { headerHex, pageSize, bigEndian, salt1, salt2, walSize, walMtimeMs,
//                walCtimeMs, committedEndOffset, s0, s1, lastFrameHdrHex,
//                dbSizePages, pageOffsets: Map<pgno, frameDataOffset> }
// Allows incremental scanning of only newly appended WAL frames instead of
// re-reading and re-checksumming an entire 8+ MB -wal file on every write.
const walIndexCache = new Map()

function getCachedWalIndex(walPath) {
  const entry = walIndexCache.get(walPath)
  if (!entry) return null
  walIndexCache.delete(walPath)
  walIndexCache.set(walPath, entry)
  return entry
}

function setCachedWalIndex(walPath, entry) {
  if (!entry) {
    walIndexCache.delete(walPath)
    return
  }
  if (walIndexCache.has(walPath)) walIndexCache.delete(walPath)
  else if (walIndexCache.size >= WAL_INDEX_CACHE_LIMIT) {
    const oldest = walIndexCache.keys().next().value
    if (oldest !== undefined) walIndexCache.delete(oldest)
  }
  walIndexCache.set(walPath, entry)
}

function readVarint(buf, off) {
  let val = 0n
  for (let i = 0; i < 9; i++) {
    if (off + i >= buf.length) return [0, off + i]
    const b = buf[off + i]
    if (i === 8) {
      val = BigInt.asIntN(64, (val << 8n) | BigInt(b))
      return [Number(val), off + 9]
    }
    val = (val << 7n) | BigInt(b & 0x7f)
    if ((b & 0x80) === 0) return [Number(val), off + i + 1]
  }
  return [Number(val), off + 9]
}

function sqliteSerialLen(serialType) {
  if (serialType === 0 || serialType === 8 || serialType === 9) return 0
  if (serialType >= 1 && serialType <= 4) return serialType
  if (serialType === 5) return 6
  if (serialType === 6 || serialType === 7) return 8
  if (serialType >= 12 && serialType % 2 === 0) return (serialType - 12) / 2
  if (serialType >= 13 && serialType % 2 === 1) return (serialType - 13) / 2
  return -1
}

function walChecksumUpdate(buf, start, end, bigEndian, state) {
  let a = state.s0 >>> 0
  let b = state.s1 >>> 0
  if (bigEndian) {
    for (let off = start; off + 8 <= end; off += 8) {
      a = (a + buf.readUInt32BE(off) + b) >>> 0
      b = (b + buf.readUInt32BE(off + 4) + a) >>> 0
    }
  } else {
    for (let off = start; off + 8 <= end; off += 8) {
      a = (a + buf.readUInt32LE(off) + b) >>> 0
      b = (b + buf.readUInt32LE(off + 4) + a) >>> 0
    }
  }
  state.s0 = a
  state.s1 = b
}

async function readExact(handle, buf, offset, length) {
  let got = 0
  while (got < length) {
    const { bytesRead } = await handle.read(buf, got, length - got, offset + got)
    if (!bytesRead) break
    got += bytesRead
  }
  return got
}

// Index committed WAL frames into a Map<pgno, frameDataOffset> plus committed DB
// page count without retaining page bytes in RAM. Reuses a previously validated
// committed prefix when the WAL only appended new frames (same salt1/salt2 and
// matching last committed frame header). Returns { handle, pageOffsets,
// dbSizePages, nextCacheEntry } or null if WAL is malformed/oversized.
async function openCommittedWalIndex(walPath, expectedPageSize) {
  let stat
  try {
    stat = await fsp.stat(walPath)
  } catch (err) {
    if (err.code === 'ENOENT') return { handle: null, pageOffsets: new Map(), dbSizePages: null, nextCacheEntry: null }
    return null
  }
  if (!stat.isFile() || stat.size === 0) {
    return { handle: null, pageOffsets: new Map(), dbSizePages: null, nextCacheEntry: null }
  }
  if (stat.size < 32 || stat.size > MAX_WAL_BYTES) return null

  let walHandle
  try {
    walHandle = await fsp.open(walPath, 'r')
  } catch {
    return null
  }

  try {
    const hdr = Buffer.allocUnsafe(32)
    if ((await readExact(walHandle, hdr, 0, 32)) < 32) {
      await walHandle.close()
      return { handle: null, pageOffsets: new Map(), dbSizePages: null, nextCacheEntry: null }
    }
    const magic = hdr.readUInt32BE(0)
    if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) {
      await walHandle.close()
      return null
    }
    const bigEndian = magic === WAL_MAGIC_BE
    const walPageSize = hdr.readUInt32BE(8)
    if (walPageSize !== expectedPageSize) {
      await walHandle.close()
      return null
    }
    const salt1 = hdr.readUInt32BE(16)
    const salt2 = hdr.readUInt32BE(20)
    const cs = { s0: 0, s1: 0 }
    walChecksumUpdate(hdr, 0, 24, bigEndian, cs)
    if (cs.s0 !== hdr.readUInt32BE(24) || cs.s1 !== hdr.readUInt32BE(28)) {
      await walHandle.close()
      return null
    }

    const headerHex = hdr.toString('hex')
    const frameSize = 24 + walPageSize
    let startOffset = 32
    let pageOffsets = new Map()
    let dbSizePages = null
    let committedEndOffset = 32
    let committedS0 = cs.s0
    let committedS1 = cs.s1
    let lastFrameHdrHex = ''

    const prev = getCachedWalIndex(walPath)
    if (
      prev &&
      prev.headerHex === headerHex &&
      prev.pageSize === walPageSize &&
      prev.bigEndian === bigEndian &&
      prev.committedEndOffset > 32 &&
      stat.size >= prev.committedEndOffset &&
      // Reuse prefix when WAL grew (normal append) or stat is identical; on
      // same-or-smaller size with moved mtime, rescan from 32 defensively.
      (stat.size > prev.committedEndOffset ||
        (stat.size === prev.walSize && stat.mtimeMs === prev.walMtimeMs && stat.ctimeMs === prev.walCtimeMs))
    ) {
      const checkHdr = Buffer.allocUnsafe(24)
      const got = await readExact(walHandle, checkHdr, prev.committedEndOffset - frameSize, 24)
      if (got === 24 && checkHdr.toString('hex') === prev.lastFrameHdrHex) {
        pageOffsets = new Map(prev.pageOffsets)
        dbSizePages = prev.dbSizePages
        committedEndOffset = prev.committedEndOffset
        committedS0 = prev.s0
        committedS1 = prev.s1
        lastFrameHdrHex = prev.lastFrameHdrHex
        cs.s0 = prev.s0
        cs.s1 = prev.s1
        startOffset = prev.committedEndOffset
      }
    }

    // Fast path: nothing new after committedEndOffset and WAL unchanged.
    const framesPerChunk = Math.max(1, Math.floor(WAL_CHUNK_TARGET_BYTES / frameSize))
    const chunkBytes = framesPerChunk * frameSize
    let pending = new Map()
    let fileOff = startOffset
    if (fileOff + frameSize <= stat.size) {
      const chunkBuf = Buffer.allocUnsafe(Math.min(chunkBytes, stat.size - fileOff))
      let stopped = false
      while (!stopped && fileOff + frameSize <= stat.size) {
        const want = Math.min(chunkBuf.length, Math.floor((stat.size - fileOff) / frameSize) * frameSize)
        if (want < frameSize) break
        const got = await readExact(walHandle, chunkBuf, fileOff, want)
        const availFrames = Math.floor(got / frameSize)
        if (availFrames === 0) break
        for (let f = 0; f < availFrames; f++) {
          const off = f * frameSize
          const fSalt1 = chunkBuf.readUInt32BE(off + 8)
          const fSalt2 = chunkBuf.readUInt32BE(off + 12)
          if (fSalt1 !== salt1 || fSalt2 !== salt2) {
            stopped = true
            break
          }
          walChecksumUpdate(chunkBuf, off, off + 8, bigEndian, cs)
          walChecksumUpdate(chunkBuf, off + 24, off + frameSize, bigEndian, cs)
          if (cs.s0 !== chunkBuf.readUInt32BE(off + 16) || cs.s1 !== chunkBuf.readUInt32BE(off + 20)) {
            stopped = true
            break
          }
          const pgno = chunkBuf.readUInt32BE(off)
          if (pgno === 0) {
            stopped = true
            break
          }
          const dbSizeAfterCommit = chunkBuf.readUInt32BE(off + 4)
          const frameFileOff = fileOff + off
          pending.set(pgno, frameFileOff + 24)
          if (dbSizeAfterCommit > 0) {
            for (const [p, dataOff] of pending) pageOffsets.set(p, dataOff)
            pending = new Map()
            dbSizePages = dbSizeAfterCommit
            committedEndOffset = frameFileOff + frameSize
            committedS0 = cs.s0
            committedS1 = cs.s1
            lastFrameHdrHex = chunkBuf.subarray(off, off + 24).toString('hex')
          }
        }
        fileOff += availFrames * frameSize
      }
    }

    const nextCacheEntry =
      committedEndOffset > 32
        ? {
            headerHex,
            pageSize: walPageSize,
            bigEndian,
            salt1,
            salt2,
            walSize: stat.size,
            walMtimeMs: stat.mtimeMs,
            walCtimeMs: stat.ctimeMs,
            committedEndOffset,
            s0: committedS0,
            s1: committedS1,
            lastFrameHdrHex,
            dbSizePages,
            pageOffsets,
          }
        : null

    if (pageOffsets.size === 0) {
      await walHandle.close()
      return { handle: null, pageOffsets, dbSizePages, nextCacheEntry }
    }
    return { handle: walHandle, pageOffsets, dbSizePages, nextCacheEntry }
  } catch {
    await walHandle.close().catch(() => {})
    return null
  }
}

// Parse column values [0..maxCol] from a SQLite record payload (or all columns
// when maxCol is omitted). Returns null if malformed or truncated.
function parseRecordPrefix(payload, maxCol = Infinity) {
  if (!payload || payload.length < 1) return null
  const [hdrSize, hdrStart] = readVarint(payload, 0)
  if (hdrSize < 1 || hdrSize > payload.length) return null
  const types = []
  let p = hdrStart
  while (p < hdrSize) {
    const [st, np] = readVarint(payload, p)
    if (np <= p || np > hdrSize) return null
    types.push(st)
    p = np
  }
  const limit = Math.min(types.length, maxCol + 1)
  const vals = new Array(limit)
  let d = hdrSize
  for (let i = 0; i < limit; i++) {
    const st = types[i]
    const len = sqliteSerialLen(st)
    if (len < 0 || d + len > payload.length) return null
    if (st === 0) {
      vals[i] = null
    } else if (st === 8) {
      vals[i] = 0
    } else if (st === 9) {
      vals[i] = 1
    } else if (st >= 1 && st <= 6) {
      let v = payload[d] & 0x80 ? -1n : 0n
      for (let k = 0; k < len; k++) v = (v << 8n) | BigInt(payload[d + k])
      vals[i] = Number(v)
    } else if (st === 7) {
      vals[i] = payload.readDoubleBE(d)
    } else if (st >= 13 && st % 2 === 1) {
      vals[i] = payload.subarray(d, d + len).toString('utf8')
    } else if (st >= 12 && st % 2 === 0) {
      // Copy slice so retaining the buffer doesn't pin an entire 4 KB page/overflow buffer.
      vals[i] = Buffer.from(payload.subarray(d, d + len))
    } else {
      return null
    }
    d += len
  }
  return vals
}

// Compute the exact byte length needed from a record payload to cover columns
// [0..maxCol], using only the record header bytes. Returns null if the header
// itself exceeds the available prefix bytes.
function neededRecordBytes(prefixBuf, maxCol) {
  if (!prefixBuf || prefixBuf.length < 1) return null
  const [hdrSize, hdrStart] = readVarint(prefixBuf, 0)
  if (hdrSize < 1 || hdrSize > prefixBuf.length) return null
  let p = hdrStart
  let col = 0
  let endByte = hdrSize
  while (p < hdrSize && col <= maxCol) {
    const [st, np] = readVarint(prefixBuf, p)
    if (np <= p || np > hdrSize) return null
    const len = sqliteSerialLen(st)
    if (len < 0) return null
    endByte += len
    p = np
    col++
  }
  return endByte
}

// Parse top-level column names from a CREATE TABLE statement so we can map
// columns by name (and detect INTEGER PRIMARY KEY aliases for rowid).
// Returns null if WITHOUT ROWID or unparseable (triggering sql.js fallback).
export function parseCreateTableSchema(sql) {
  if (typeof sql !== 'string') return null
  if (/\bwithout\s+rowid\b/i.test(sql)) return null
  const open = sql.indexOf('(')
  const close = sql.lastIndexOf(')')
  if (open < 0 || close <= open) return null
  const inner = sql.slice(open + 1, close)
  // Split top-level comma-separated clauses respecting nested parens and quotes.
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      quote = c === '[' ? ']' : c
      continue
    }
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ',' && depth === 0) {
      parts.push(inner.slice(start, i).trim())
      start = i + 1
    }
  }
  const last = inner.slice(start).trim()
  if (last) parts.push(last)

  const columns = []
  const types = []
  const hasNonNullDefault = []
  let pkColName = null
  let inlineIntPk = null

  const unquote = (ident) => {
    const s = ident.trim()
    if (s.length >= 2 && ((s[0] === '`' && s.at(-1) === '`') || (s[0] === '"' && s.at(-1) === '"') || (s[0] === '[' && s.at(-1) === ']'))) {
      return s.slice(1, -1)
    }
    return s
  }

  for (const part of parts) {
    if (!part) continue
    if (/^(primary\s+key|unique|check|foreign\s+key|constraint)\b/i.test(part)) {
      const m = part.match(/^(?:constraint\s+(?:`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s+)?primary\s+key\s*\(([^)]+)\)/i)
      if (m) {
        const rawPkCols = m[1].split(',').map((x) => x.trim())
        if (rawPkCols.length === 1 && !/\bdesc\b/i.test(rawPkCols[0])) {
          pkColName = unquote(rawPkCols[0].replace(/\basc\b/gi, '').trim()).toLowerCase()
        }
      }
      continue
    }
    const m = part.match(/^(`[^`]+`|"[^"]+"|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s*(.*)$/s)
    if (!m) return null
    const name = unquote(m[1]).toLowerCase()
    const rest = (m[2] || '').trim()
    const typeMatch = rest.match(/^([A-Za-z]+)/)
    const typeWord = typeMatch ? typeMatch[1].toLowerCase() : ''
    const idx = columns.length
    columns.push(name)
    types.push(typeWord)
    const defMatch = rest.match(/\bdefault\s+([^\s,]+)/i)
    hasNonNullDefault.push(Boolean(defMatch && defMatch[1].toLowerCase() !== 'null'))
    // In SQLite, `INTEGER PRIMARY KEY DESC` is NOT a rowid alias.
    if (/\bprimary\s+key\b(?!\s+desc\b)/i.test(rest) && typeWord === 'integer') {
      inlineIntPk = idx
    }
  }

  let rowidAliasIndex = inlineIntPk
  if (rowidAliasIndex == null && pkColName) {
    const idx = columns.indexOf(pkColName)
    if (idx >= 0 && types[idx] === 'integer') rowidAliasIndex = idx
  }
  return { columns, rowidAliasIndex, hasNonNullDefault }
}

async function stamp(file) {
  try {
    const s = await fsp.stat(file)
    return `${s.size}:${s.mtimeMs}:${s.ctimeMs}`
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

// Open a SQLite 3 database for pure-JS read-only B-tree table scans.
// Validates file+WAL+journal consistency around `fn(reader)` (retrying up to
// 3 times on concurrent writes). Throws on active rollback journal or retry
// exhaustion; returns `{ ok: false }` if the file needs a sql.js fallback.
export async function withSqliteBtreeReader(file, fn) {
  const paths = [file, file + '-wal', file + '-journal']
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await Promise.all(paths.map(stamp))
    if (!before[0]) return { ok: false, reason: 'missing' }
    // Rollback-mode writes can expose uncommitted pages in the main file.
    if (before[2] && Number(before[2].split(':')[0]) > 0) {
      const journal = await fsp.readFile(file + '-journal')
      if (journal.subarray(0, 8).some((b) => b !== 0)) {
        throw new Error('SQLite transaction in progress')
      }
    }

    let handle
    try {
      handle = await fsp.open(file, 'r')
    } catch {
      return { ok: false, reason: 'open-failed' }
    }

    let result
    let fallback = false
    let walHandle = null
    let walNextCacheEntry = undefined
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size < 100) {
        return { ok: false, reason: 'too-small' }
      }
      const hdr = Buffer.alloc(100)
      const { bytesRead } = await handle.read(hdr, 0, 100, 0)
      if (bytesRead < 100 || hdr.subarray(0, 16).toString('utf8') !== SQLITE_MAGIC) {
        return { ok: false, reason: 'not-sqlite' }
      }

      let pageSize = hdr.readUInt16BE(16)
      if (pageSize === 1) pageSize = 65536
      if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
        return { ok: false, reason: 'bad-page-size' }
      }
      const reserved = hdr[20]
      const usableSize = pageSize - reserved
      if (usableSize < 480) return { ok: false, reason: 'bad-usable-size' }
      const textEncoding = hdr.readUInt32BE(56)
      if (textEncoding !== 1) return { ok: false, reason: 'non-utf8' }

      const walPath = file + '-wal'
      const wal = before[1]
        ? await openCommittedWalIndex(walPath, pageSize)
        : { handle: null, pageOffsets: new Map(), dbSizePages: null, nextCacheEntry: null }
      if (!wal) return { ok: false, reason: 'wal-fallback' }
      walHandle = wal.handle
      walNextCacheEntry = wal.nextCacheEntry

      const walPageOffsets = wal.pageOffsets
      const maxPagesFromFile = Math.floor(stat.size / pageSize)
      const totalPages = wal.dbSizePages != null ? wal.dbSizePages : maxPagesFromFile
      const pageCache = new Map()

      const readPage = async (pgno) => {
        if (pgno < 1 || pgno > totalPages) return null
        if (pageCache.has(pgno)) return pageCache.get(pgno)
        const walDataOff = walPageOffsets.get(pgno)
        if (walDataOff !== undefined) {
          if (!walHandle) return null
          const buf = Buffer.allocUnsafe(pageSize)
          if ((await readExact(walHandle, buf, walDataOff, pageSize)) < pageSize) return null
          if (pageCache.size >= PAGE_CACHE_LIMIT) pageCache.clear()
          pageCache.set(pgno, buf)
          return buf
        }
        const offset = (pgno - 1) * pageSize
        if (offset + pageSize > stat.size) return null
        const buf = Buffer.allocUnsafe(pageSize)
        if ((await readExact(handle, buf, offset, pageSize)) < pageSize) return null
        if (pageCache.size >= PAGE_CACHE_LIMIT) pageCache.clear()
        pageCache.set(pgno, buf)
        return buf
      }

      const maxInline = usableSize - 35
      const minLocal = Math.floor(((usableSize - 12) * 32) / 255) - 23

      const readTableCellPayload = async (buf, payloadStart, payloadLen, maxCol = Infinity) => {
        if (payloadLen <= 0) return Buffer.alloc(0)
        if (payloadLen <= maxInline) {
          if (payloadStart + payloadLen > usableSize) return null
          return buf.subarray(payloadStart, payloadStart + payloadLen)
        }
        const k = minLocal + ((payloadLen - minLocal) % (usableSize - 4))
        const localLen = k <= maxInline ? k : minLocal
        if (payloadStart + localLen + 4 > usableSize) return null

        const localChunk = buf.subarray(payloadStart, payloadStart + localLen)
        let targetLen = payloadLen
        if (Number.isFinite(maxCol)) {
          const needed = neededRecordBytes(localChunk, maxCol)
          if (needed != null && needed <= payloadLen) {
            targetLen = needed
            if (targetLen <= localLen) {
              return localChunk.subarray(0, targetLen)
            }
          }
        }

        const chunks = [localChunk]
        let remaining = targetLen - localLen
        let overflowPage = buf.readUInt32BE(payloadStart + localLen)
        let hops = 0
        let resolvedNeed = targetLen !== payloadLen
        while (remaining > 0 && overflowPage > 0 && hops < MAX_OVERFLOW_HOPS) {
          hops++
          const obuf = await readPage(overflowPage)
          if (!obuf) return null
          const take = Math.min(remaining, usableSize - 4)
          chunks.push(Buffer.from(obuf.subarray(4, 4 + take)))
          remaining -= take
          overflowPage = obuf.readUInt32BE(0)
          // If the record header itself spilled into overflow page 1, refine targetLen now.
          if (!resolvedNeed && Number.isFinite(maxCol)) {
            const combined = Buffer.concat(chunks)
            const needed = neededRecordBytes(combined, maxCol)
            if (needed != null && needed <= payloadLen) {
              resolvedNeed = true
              if (needed <= combined.length) return combined.subarray(0, needed)
              remaining = needed - combined.length
            }
          }
        }
        if (remaining > 0) return null
        return Buffer.concat(chunks)
      }

      // Walk a table B-tree in ascending (or descending with `reverse: true`)
      // rowid order, optionally pruning subtrees/rows with rowid < `minRowid`.
      // Calls onRow(rowid, vals). Returning true stops traversal early.
      const scanTable = async (rootPgno, onRow, { maxCol = Infinity, minRowid = null, reverse = false } = {}) => {
        const visited = new Set()
        let pagesRead = 0
        let stop = false
        let failed = false

        const visit = async (pgno) => {
          if (stop || failed || visited.has(pgno)) return
          if (pagesRead >= MAX_BTREE_PAGES) {
            failed = true
            return
          }
          visited.add(pgno)
          pagesRead++
          const buf = await readPage(pgno)
          if (!buf) {
            failed = true
            return
          }
          const base = pgno === 1 ? 100 : 0
          const pageType = buf[base]
          const cellCount = buf.readUInt16BE(base + 3)
          if (pageType === 0x05) {
            const rightChild = buf.readUInt32BE(base + 8)
            const ptrStart = base + 12
            if (ptrStart + cellCount * 2 > usableSize) {
              failed = true
              return
            }
            if (reverse) {
              if (!stop && !failed && rightChild > 0) await visit(rightChild)
              for (let i = cellCount - 1; i >= 0 && !stop && !failed; i--) {
                const coff = buf.readUInt16BE(ptrStart + i * 2)
                if (coff + 4 > usableSize) {
                  failed = true
                  return
                }
                const leftChild = buf.readUInt32BE(coff)
                if (minRowid != null) {
                  const [key] = readVarint(buf, coff + 4)
                  if (key < minRowid) break
                }
                await visit(leftChild)
              }
            } else {
              for (let i = 0; i < cellCount && !stop && !failed; i++) {
                const coff = buf.readUInt16BE(ptrStart + i * 2)
                if (coff + 4 > usableSize) {
                  failed = true
                  return
                }
                const leftChild = buf.readUInt32BE(coff)
                if (minRowid != null) {
                  const [key] = readVarint(buf, coff + 4)
                  if (key < minRowid) continue
                }
                await visit(leftChild)
              }
              if (!stop && !failed && rightChild > 0) await visit(rightChild)
            }
          } else if (pageType === 0x0d) {
            const ptrStart = base + 8
            if (ptrStart + cellCount * 2 > usableSize) {
              failed = true
              return
            }
            const step = reverse ? -1 : 1
            const startIdx = reverse ? cellCount - 1 : 0
            for (let i = startIdx; i >= 0 && i < cellCount && !stop && !failed; i += step) {
              const coff = buf.readUInt16BE(ptrStart + i * 2)
              if (coff >= usableSize) {
                failed = true
                return
              }
              const [payloadLen, a] = readVarint(buf, coff)
              const [rowid, payloadStart] = readVarint(buf, a)
              if (minRowid != null && rowid < minRowid) {
                if (reverse) break
                continue
              }
              const payload = await readTableCellPayload(buf, payloadStart, payloadLen, maxCol)
              if (!payload) {
                failed = true
                return
              }
              const vals = parseRecordPrefix(payload, maxCol)
              if (!vals) {
                failed = true
                return
              }
              if (onRow(rowid, vals) === true) {
                stop = true
                return
              }
            }
          } else {
            failed = true
          }
        }

        await visit(rootPgno)
        return !failed
      }

      // Discover tables in sqlite_master (root page 1).
      const tables = new Map()
      const okMaster = await scanTable(1, (_rowid, vals) => {
        if (vals[0] === 'table' && typeof vals[1] === 'string' && Number.isInteger(vals[3]) && vals[3] > 0) {
          tables.set(vals[1], { rootPage: vals[3], sql: typeof vals[4] === 'string' ? vals[4] : '' })
        }
        return false
      })
      if (!okMaster) {
        fallback = true
      } else {
        result = await fn({ tables, scanTable })
        if (result === null) fallback = true
      }
    } finally {
      await walHandle?.close().catch(() => {})
      await handle.close()
    }

    const after = await Promise.all(paths.map(stamp))
    if (before.every((s, i) => s === after[i])) {
      if (walNextCacheEntry !== undefined) setCachedWalIndex(file + '-wal', walNextCacheEntry)
      if (fallback) return { ok: false, reason: 'btree-fallback' }
      return { ok: true, value: result }
    }
  }
  throw new Error('SQLite source changed during snapshot; retry on next sweep')
}
