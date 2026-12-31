import crypto from 'node:crypto'
import fsp from 'node:fs/promises'

const MAX_WAL_SNAPSHOT_BYTES = 1024 * 1024 * 1024 // 1 GiB safety cap

// sql.js cannot open a WAL beside a database. Overlay only checksum-valid,
// committed frames onto a private copy; never checkpoint or write to CLI data.
// Format: https://www.sqlite.org/fileformat2.html#walformat
export function applyWal(database, wal, { inPlace = false } = {}) {
  if (!wal || wal.length < 32) return database
  const magic = wal.readUInt32BE(0)
  if (![0x377f0682, 0x377f0683].includes(magic)) throw new Error('Invalid SQLite WAL header')
  const pageSize = wal.readUInt32BE(8)
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1))) throw new Error('Invalid WAL page size')
  const dbPageSize = database.readUInt16BE(16) === 1 ? 65536 : database.readUInt16BE(16)
  if (dbPageSize !== pageSize) throw new Error('WAL/database page size mismatch')
  const read = magic === 0x377f0682 ? 'readUInt32LE' : 'readUInt32BE'
  let s0 = 0, s1 = 0
  const checksum = (bytes) => {
    for (let i = 0; i < bytes.length; i += 8) {
      s0 = (s0 + bytes[read](i) + s1) >>> 0
      s1 = (s1 + bytes[read](i + 4) + s0) >>> 0
    }
  }
  checksum(wal.subarray(0, 24))
  if (s0 !== wal.readUInt32BE(24) || s1 !== wal.readUInt32BE(28)) throw new Error('Invalid WAL header checksum')
  const frames = []
  let committed = 0, pages = 0
  for (let offset = 32; offset + 24 + pageSize <= wal.length; offset += 24 + pageSize) {
    if (!wal.subarray(offset + 8, offset + 16).equals(wal.subarray(16, 24))) break
    const page = wal.readUInt32BE(offset)
    if (!page) break
    checksum(wal.subarray(offset, offset + 8))
    checksum(wal.subarray(offset + 24, offset + 24 + pageSize))
    if (s0 !== wal.readUInt32BE(offset + 16) || s1 !== wal.readUInt32BE(offset + 20)) break
    frames.push({ page, offset })
    const size = wal.readUInt32BE(offset + 4)
    if (size) { committed = frames.length; pages = size }
  }
  if (!committed) return database
  const targetBytes = pages * pageSize
  if (!Number.isSafeInteger(targetBytes) || targetBytes <= 0 || targetBytes > MAX_WAL_SNAPSHOT_BYTES) {
    throw new Error(`Invalid WAL snapshot size: ${targetBytes}`)
  }
  // When the caller owns `database` exclusively (readSqliteSnapshot) and the
  // page count matches, overlay frames in place to avoid duplicating huge DBs.
  let snapshot
  if (inPlace && targetBytes === database.length) {
    snapshot = database
  } else {
    snapshot = Buffer.alloc(targetBytes)
    database.copy(snapshot, 0, 0, Math.min(database.length, targetBytes))
  }
  for (const { page, offset } of frames.slice(0, committed)) {
    if (page <= pages) wal.copy(snapshot, (page - 1) * pageSize, offset + 24, offset + 24 + pageSize)
  }
  // The materialized copy has no sidecar and must open in rollback mode.
  snapshot[18] = snapshot[19] = 1
  return snapshot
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

export async function sqliteSignature(file, { hasWal } = {}) {
  const targets = hasWal === false ? [[file, 100]] : [[file, 100], [file + '-wal', 32]]
  const hash = crypto.createHash('sha1')
  for (const [target, length] of targets) {
    let handle
    try {
      handle = await fsp.open(target, 'r')
      const bytes = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(bytes, 0, length, 0)
      hash.update(bytes.subarray(0, bytesRead))
      hash.update(':')
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      hash.update('missing:')
    } finally {
      await handle?.close()
    }
  }
  if (hasWal === false) hash.update('missing:')
  // Compact 120-bit digest of SQLite's change counter + WAL salts (20 chars vs
  // 264 hex chars), cutting parse-cache signature memory by >10x across 28k+ DBs.
  return hash.digest('base64url').slice(0, 20)
}

export async function readSqliteSnapshot(file) {
  const paths = [file, file + '-wal', file + '-journal']
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await Promise.all(paths.map(stamp))
    // Rollback-mode writes can expose uncommitted pages in the main file.
    if (before[2] && Number(before[2].split(':')[0]) > 0) {
      const journal = await fsp.readFile(file + '-journal')
      if (journal.subarray(0, 8).some((b) => b !== 0)) throw new Error('SQLite transaction in progress')
    }
    const database = await fsp.readFile(file)
    let wal = null
    try { wal = await fsp.readFile(file + '-wal') } catch (err) { if (err.code !== 'ENOENT') throw err }
    const after = await Promise.all(paths.map(stamp))
    if (before.every((s, i) => s === after[i])) return applyWal(database, wal, { inPlace: true })
  }
  throw new Error('SQLite source changed during snapshot; retry on next sweep')
}
