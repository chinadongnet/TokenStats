import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const MAX_RETRIES = 6

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function writeAllSync(fd, buf) {
  let off = 0
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off)
    if (n <= 0) throw new Error('short write')
    off += n
  }
}

// Writes to a sibling temp file, flushes data to disk (fsync) so a power loss
// or hard reboot on NTFS cannot leave a zero-filled file after rename, then
// atomically renames over the target (retrying transient Windows AV/indexer
// locks). Never falls back to a direct truncating overwrite of the target.
export function writeFileAtomicSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmpPath = `${file}.${process.pid}.tmp`
  const buf = Buffer.isBuffer(data)
    ? data
    : ArrayBuffer.isView(data)
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(String(data), 'utf8')
  const fd = fs.openSync(tmpPath, 'w')
  try {
    writeAllSync(fd, buf)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  for (let i = 1; i <= MAX_RETRIES; i++) {
    try {
      fs.renameSync(tmpPath, file)
      return true
    } catch {
      if (i < MAX_RETRIES) sleepSync(50 * i)
    }
  }
  try {
    fs.unlinkSync(tmpPath)
  } catch {
    // best-effort cleanup
  }
  return false
}

export async function writeFileAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmpPath = `${file}.${process.pid}.tmp`
  const handle = await fsp.open(tmpPath, 'w')
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  return renameAtomic(tmpPath, file)
}

export async function renameAtomic(tmpPath, file) {
  for (let i = 1; i <= MAX_RETRIES; i++) {
    try {
      await fsp.rename(tmpPath, file)
      return true
    } catch {
      if (i < MAX_RETRIES) await sleepAsync(50 * i)
    }
  }
  await fsp.unlink(tmpPath).catch(() => {})
  return false
}
