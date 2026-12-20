import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const resolvedCache = new Map()

function fileExists(p) {
  try {
    return Boolean(p) && fs.existsSync(p)
  } catch {
    return false
  }
}

function whereWindows(name) {
  try {
    const out = execFileSync('where.exe', [name], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const lines = String(out || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && fileExists(l))
    const exe = lines.find((l) => /\.exe$/i.test(l))
    if (exe) return exe
    const script = lines.find((l) => /\.(cmd|bat)$/i.test(l))
    if (script) return script
    return lines[0] || null
  } catch {
    return null
  }
}

export function resolveBin(name, candidates = []) {
  const key = `${name}|${candidates.filter(Boolean).join('|')}`
  const cached = resolvedCache.get(key)
  if (cached && fileExists(cached)) return cached

  for (const c of candidates) {
    if (c && fileExists(c)) {
      resolvedCache.set(key, c)
      return c
    }
  }
  if (process.platform === 'win32') {
    const found = whereWindows(name)
    if (found) {
      resolvedCache.set(key, found)
      return found
    }
  }
  return process.platform === 'win32' ? `${name}.exe` : name
}

export function needsShell(bin) {
  if (process.platform !== 'win32') return false
  const ext = path.extname(String(bin || '')).toLowerCase()
  return ext === '.cmd' || ext === '.bat'
}
