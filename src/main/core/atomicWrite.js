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

// Writes to a sibling temp file and atomically renames over the target, retrying
// on transient Windows sharing violations (AV / search indexer). Never falls
// back to a direct truncating overwrite of the target file.
export function writeFileAtomicSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmpPath = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, data)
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
  await fsp.writeFile(tmpPath, data)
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
