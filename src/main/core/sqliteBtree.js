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

function walChecksum(buf, start, end, bigEndian, s0, s1) {
  let a = s0 >>> 0
  let b = s1 >>> 0
  for (let off = start; off + 8 <= end; off += 8) {
    const x0 = bigEndian ? buf.readUInt32BE(off) : buf.readUInt32LE(off)
    const x1 = bigEndian ? buf.readUInt32BE(off + 4) : buf.readUInt32LE(off + 4)
    a = (a + x0 + b) >>> 0
    b = (b + x1 + a) >>> 0
  }
  return [a, b]
}

// Parse committed WAL frames into a Map<pgno, Buffer> plus committed DB page count.
// Returns { pages, dbSizePages } or null if WAL is malformed/oversized (caller
// should fall back to sql.js).
async function readCommittedWal(walPath, expectedPageSize) {
  const pages = new Map()
  let stat
  try {
    stat = await fsp.stat(walPath)
  } catch (err) {
    if (err.code === 'ENOENT') return { pages, dbSizePages: null }
    return null
  }
  if (!stat.isFile()) return { pages, dbSizePages: null }
  if (stat.size === 0) return { pages, dbSizePages: null }
  if (stat.size < 32 || stat.size > MAX_WAL_BYTES) return null
  let wbuf
  try {
    wbuf = await fsp.readFile(walPath)
  } catch {
    return null
  }
  if (wbuf.length < 32) return { pages, dbSizePages: null }
  const magic = wbuf.readUInt32BE(0)
  if (magic !== WAL_MAGIC_LE && magic !== WAL_MAGIC_BE) return null
  const bigEndian = magic === WAL_MAGIC_BE
  const walPageSize = wbuf.readUInt32BE(8)
  if (walPageSize !== expectedPageSize) return null
  const salt1 = wbuf.readUInt32BE(16)
  const salt2 = wbuf.readUInt32BE(20)
  const [hc0, hc1] = walChecksum(wbuf, 0, 24, bigEndian, 0, 0)
  if (hc0 !== wbuf.readUInt32BE(24) || hc1 !== wbuf.readUInt32BE(28)) return null

  const frameSize = 24 + walPageSize
  let s0 = hc0
  let s1 = hc1
  let pending = new Map()
  let dbSizePages = null
  for (let off = 32; off + frameSize <= wbuf.length; off += frameSize) {
    const fSalt1 = wbuf.readUInt32BE(off + 8)
    const fSalt2 = wbuf.readUInt32BE(off + 12)
    if (fSalt1 !== salt1 || fSalt2 !== salt2) break
    ;[s0, s1] = walChecksum(wbuf, off, off + 8, bigEndian, s0, s1)
    ;[s0, s1] = walChecksum(wbuf, off + 24, off + frameSize, bigEndian, s0, s1)
    if (s0 !== wbuf.readUInt32BE(off + 16) || s1 !== wbuf.readUInt32BE(off + 20)) break
    const pgno = wbuf.readUInt32BE(off)
    if (pgno === 0) break
    const dbSizeAfterCommit = wbuf.readUInt32BE(off + 4)
    pending.set(pgno, Buffer.from(wbuf.subarray(off + 24, off + frameSize)))
    if (dbSizeAfterCommit > 0) {
      for (const [p, data] of pending) pages.set(p, data)
      pending = new Map()
      dbSizePages = dbSizeAfterCommit
    }
  }
  return { pages, dbSizePages }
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

      const wal = before[1] ? await readCommittedWal(file + '-wal', pageSize) : { pages: new Map(), dbSizePages: null }
      if (!wal) return { ok: false, reason: 'wal-fallback' }

      const walPages = wal.pages
      const maxPagesFromFile = Math.floor(stat.size / pageSize)
      const totalPages = wal.dbSizePages != null ? wal.dbSizePages : maxPagesFromFile
      const pageCache = new Map()

      const readPage = async (pgno) => {
        if (pgno < 1 || pgno > totalPages) return null
        if (walPages.has(pgno)) return walPages.get(pgno)
        if (pageCache.has(pgno)) return pageCache.get(pgno)
        const offset = (pgno - 1) * pageSize
        if (offset + pageSize > stat.size) return null
        const buf = Buffer.allocUnsafe(pageSize)
        const r = await handle.read(buf, 0, pageSize, offset)
        if (r.bytesRead < pageSize) return null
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

      // Walk a table B-tree in ascending rowid order (matching ORDER BY <rowid-pk>).
      // Calls onRow(rowid, vals). Returning true stops traversal early (for LIMIT 1).
      const scanTable = async (rootPgno, onRow, { maxCol = Infinity } = {}) => {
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
            for (let i = 0; i < cellCount && !stop && !failed; i++) {
              const coff = buf.readUInt16BE(ptrStart + i * 2)
              if (coff + 4 > usableSize) {
                failed = true
                return
              }
              const leftChild = buf.readUInt32BE(coff)
              await visit(leftChild)
            }
            if (!stop && !failed && rightChild > 0) await visit(rightChild)
          } else if (pageType === 0x0d) {
            const ptrStart = base + 8
            if (ptrStart + cellCount * 2 > usableSize) {
              failed = true
              return
            }
            for (let i = 0; i < cellCount && !stop && !failed; i++) {
              const coff = buf.readUInt16BE(ptrStart + i * 2)
              if (coff >= usableSize) {
                failed = true
                return
              }
              const [payloadLen, a] = readVarint(buf, coff)
              const [rowid, payloadStart] = readVarint(buf, a)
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
      await handle.close()
    }

    const after = await Promise.all(paths.map(stamp))
    if (before.every((s, i) => s === after[i])) {
      if (fallback) return { ok: false, reason: 'btree-fallback' }
      return { ok: true, value: result }
    }
  }
  throw new Error('SQLite source changed during snapshot; retry on next sweep')
}
