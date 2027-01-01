// GitHub-release updater — the ONE channel TokenStats ships through.
//
// `npm run release` builds the Windows NSIS installer, tags the commit and
// publishes the release to https://github.com/<REPO>/releases (see
// scripts/release.ps1); GitHub Actions (.github/workflows/release-mac.yml) then
// builds and attaches the macOS arm64 & x64 `.zip` bundles to the same release.
// This module is the client half: Settings → Version checks GitHub for the
// newest release, downloads the platform-matching asset (verifying Content-
// Length + SHA-256), and applies it cleanly before relaunching:
// - Windows: spawns the NSIS installer silently with `/S --updated --force-run`.
// - macOS: pre-extracts the `.zip` with `/usr/bin/ditto` (preserving framework
//   symlinks), validates the `.app` bundle, strips quarantine, and hands off to
//   a detached `/bin/sh` helper that waits for this process to exit, atomically
//   swaps the `.app` bundle (with rollback on error), and relaunches via `open`.
//
// Deliberately hand-rolled instead of electron-updater: builds are unsigned,
// there is no latest.yml/staging feed to maintain, and nothing here imports
// `electron` (app.quit() stays in index.js) so it can be tested headlessly.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Override for forks/testing; format is 'owner/repo'.
export const UPDATE_REPO = process.env.AIMON_UPDATE_REPO || 'chinadongnet/TokenStats'
export const RELEASES_URL = `https://github.com/${UPDATE_REPO}/releases`
const API_LATEST = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`
// GitHub rejects API requests without one.
const UA = 'TokenStats-Updater'
const REQUEST_TIMEOUT_MS = Number(process.env.AIMON_UPDATE_TIMEOUT_MS) || 20000
const DOWNLOAD_TIMEOUT_MS = Number(process.env.AIMON_UPDATE_DOWNLOAD_TIMEOUT_MS) || 10 * 60 * 1000

// ---- version compare --------------------------------------------------------

// Numeric, part-by-part; a trailing pre-release tag ('-beta.1') makes a version
// LOWER than the same numbers without one, so 0.3.0-rc1 never supersedes 0.3.0.
export function compareVersions(a, b) {
  const split = (v) => {
    const [core, pre] = String(v || '0').replace(/^v/, '').split('-')
    return { nums: core.split('.').map((n) => parseInt(n, 10) || 0), pre: pre || '' }
  }
  const x = split(a)
  const y = split(b)
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0)
    if (d) return d < 0 ? -1 : 1
  }
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1 // a release outranks its own pre-releases
  if (!y.pre) return -1
  return x.pre < y.pre ? -1 : 1
}

// ---- http -------------------------------------------------------------------

// Uses global fetch so Electron's main process can route requests through
// Chromium's network stack (Windows system proxy & OS certificate store) while
// headless scripts still use Node's fetch. Keeps the abort timer active across
// both the initial fetch() AND full response body consumption (`consume`), so a
// server/proxy that sends headers and stalls mid-body still times out cleanly.
async function withFetchTimeout(url, { headers = {}, timeoutMs = REQUEST_TIMEOUT_MS } = {}, consume) {
  const ctrl = new AbortController()
  let timer = null
  let timedOut = false
  let response = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      const err = new Error('request timed out')
      ctrl.abort(err)
      if (response?.body && !response.body.locked && typeof response.body.cancel === 'function') {
        try {
          Promise.resolve(response.body.cancel()).catch(() => {})
        } catch {}
      }
      reject(err)
    }, timeoutMs)
  })
  const work = (async () => {
    try {
      response = await fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': UA, ...headers },
        signal: ctrl.signal,
      })
      return await consume(response, ctrl.signal)
    } catch (err) {
      if (timedOut || err?.name === 'AbortError' || ctrl.signal.aborted) {
        throw new Error('request timed out')
      }
      throw err
    }
  })()
  work.catch(() => {})
  try {
    return await Promise.race([work, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function getJson(url, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return withFetchTimeout(
    url,
    { headers: { Accept: 'application/vnd.github+json' }, timeoutMs },
    async (res) => {
      const body = await res.text()
      if (res.status === 404) throw new Error('no published release yet')
      if (res.status !== 200) {
        // 403 here is almost always the unauthenticated 60/hour rate limit.
        throw new Error(`GitHub returned ${res.status}`)
      }
      try {
        return JSON.parse(body)
      } catch {
        throw new Error('malformed response from GitHub')
      }
    }
  )
}

// ---- platform & bundle helpers ---------------------------------------------

// Resolve `/path/to/TokenStats.app` from a packaged macOS Electron execPath
// (`/path/to/TokenStats.app/Contents/MacOS/TokenStats`). Returns null when not
// running inside a standard `.app` bundle (e.g. unpackaged dev run).
export function resolveMacAppBundlePath(execPath = process.execPath) {
  if (typeof execPath !== 'string' || !execPath) return null
  const normalized = execPath.replace(/\\/g, '/')
  const match = normalized.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/i)
  return match ? match[1] : null
}

// Check whether the current installation supports one-click in-app self-update.
// Returns `{ ok: true, targetPath? }` or `{ ok: false, reason }`:
// - 'dev': unpackaged dev build (out/)
// - 'unsupported': non-Windows, non-macOS platform
// - 'readonly': macOS app launched directly from a mounted /Volumes/* image
// - 'translocated': macOS Gatekeeper AppTranslocation read-only sandbox path
// - 'unwritable': current user cannot write to the .app or its parent folder
export function canSelfUpdate({
  isPackaged = false,
  platform = process.platform,
  execPath = process.execPath,
  checkWritable = true,
} = {}) {
  if (!isPackaged) return { ok: false, reason: 'dev' }
  if (platform === 'win32') return { ok: true, targetPath: execPath || null }
  if (platform !== 'darwin') return { ok: false, reason: 'unsupported' }

  const bundlePath = resolveMacAppBundlePath(execPath)
  if (!bundlePath) return { ok: false, reason: 'dev' }
  if (/^\/Volumes\//i.test(bundlePath)) return { ok: false, reason: 'readonly', targetPath: bundlePath }
  if (/\/AppTranslocation\//i.test(bundlePath)) return { ok: false, reason: 'translocated', targetPath: bundlePath }
  if (checkWritable) {
    try {
      fs.accessSync(bundlePath, fs.constants.W_OK)
      fs.accessSync(path.dirname(bundlePath), fs.constants.W_OK)
    } catch {
      return { ok: false, reason: 'unwritable', targetPath: bundlePath }
    }
  }
  return { ok: true, targetPath: bundlePath }
}

// ---- check ------------------------------------------------------------------

// Pick the platform/architecture-appropriate installer asset from a GitHub
// release:
// - Windows: `TokenStats-Setup-<ver>-<stamp>.exe` (or any Setup `.exe` / `.exe`)
// - macOS: matching-arch `.zip` (`arm64` / `x64`, or `universal` fallback; on
//   `x64`, electron-builder's default `*-mac.zip` without `arm64` also matches)
export function pickAsset(assets, version, { platform = process.platform, arch = process.arch } = {}) {
  const list = Array.isArray(assets) ? assets.filter((a) => a && typeof a.name === 'string') : []
  const v = String(version || '').replace(/^v/, '')

  if (platform === 'win32') {
    const exes = list.filter((a) => /\.exe$/i.test(a.name))
    return (
      exes.find((a) => v && a.name.includes(v) && /setup/i.test(a.name)) ||
      exes.find((a) => /setup/i.test(a.name)) ||
      exes[0] ||
      null
    )
  }

  if (platform === 'darwin') {
    const zips = list.filter(
      (a) =>
        /\.zip$/i.test(a.name) &&
        !/(?:^|[-_.])(win|win32|win64|windows|linux|appimage)(?:[-_.]|$)/i.test(a.name)
    )
    const isArm64 = (name) => /(?:^|[-_.])(arm64|aarch64)(?:[-_.]|$)/i.test(name)
    const isX64 = (name) => /(?:^|[-_.])(x64|x86_64|amd64|intel)(?:[-_.]|$)/i.test(name)
    const isUniversal = (name) => /(?:^|[-_.])universal(?:[-_.]|$)/i.test(name)
    const isMacNamed = (name) => /(?:^|[-_.])(mac|darwin|osx)(?:[-_.]|$)/i.test(name)
    const hasVer = (name) => Boolean(v && name.includes(v))

    if (arch === 'arm64') {
      return (
        zips.find((a) => hasVer(a.name) && isArm64(a.name)) ||
        zips.find((a) => isArm64(a.name)) ||
        zips.find((a) => hasVer(a.name) && isUniversal(a.name)) ||
        zips.find((a) => isUniversal(a.name)) ||
        null
      )
    }
    if (arch === 'x64') {
      return (
        zips.find((a) => hasVer(a.name) && isX64(a.name)) ||
        zips.find((a) => isX64(a.name)) ||
        zips.find((a) => hasVer(a.name) && isUniversal(a.name)) ||
        zips.find((a) => isUniversal(a.name)) ||
        zips.find((a) => hasVer(a.name) && isMacNamed(a.name) && !isArm64(a.name)) ||
        zips.find((a) => isMacNamed(a.name) && !isArm64(a.name)) ||
        null
      )
    }
    return zips.find((a) => hasVer(a.name) && isUniversal(a.name)) || zips.find((a) => isUniversal(a.name)) || null
  }

  return null
}

// { hasUpdate, current, latest, name, notes, publishedAt, htmlUrl, asset } — or
// { error } when GitHub couldn't be reached. Never throws: the Settings UI shows
// the message inline rather than the window blowing up on a flaky network.
export async function checkForUpdate(currentVersion, opts = {}) {
  try {
    const rel = await getJson(API_LATEST, opts)
    const latest = String(rel.tag_name || rel.name || '').replace(/^v/, '')
    if (!latest) return { error: 'release has no version tag', current: currentVersion }
    const asset = pickAsset(rel.assets, latest, {
      platform: opts.platform ?? process.platform,
      arch: opts.arch ?? process.arch,
    })
    return {
      current: currentVersion,
      latest,
      hasUpdate: compareVersions(latest, currentVersion) > 0,
      name: rel.name || `v${latest}`,
      notes: rel.body || '',
      publishedAt: rel.published_at || null,
      htmlUrl: rel.html_url || RELEASES_URL,
      // No platform installer attached (source-only or other-OS release): the UI
      // falls back to "open the release page" instead of offering one-click install.
      asset: asset
        ? {
            name: asset.name,
            url: asset.browser_download_url,
            size: asset.size,
            digest: asset.digest || null,
          }
        : null,
    }
  } catch (e) {
    return { error: e.message || String(e), current: currentVersion, htmlUrl: RELEASES_URL }
  }
}

// ---- download ---------------------------------------------------------------

const downloadDir = () => path.join(os.tmpdir(), 'tokenstats-update')

function cleanupOldDownloads(dir, keepName) {
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry === keepName) continue
      try {
        fs.rmSync(path.join(dir, entry), { force: true, recursive: true })
      } catch {
        // ignore locked/in-use files
      }
    }
  } catch {
    // dir may not exist yet
  }
}

// Downloads `asset` to a temp dir, calling onProgress({received, total, pct}).
// Verifies Content-Length and SHA-256 digest when provided by GitHub.
// Returns the local path. A partial or mismatched file is removed so a retry
// can't run a truncated or tampered installer.
export async function downloadUpdate(asset, onProgress, { timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  if (!asset || !asset.url) throw new Error('this release has no installer attached')
  const dir = downloadDir()
  fs.mkdirSync(dir, { recursive: true })
  const baseName = path.basename(asset.name)
  const dest = path.join(dir, baseName)
  const tmp = `${dest}.part`
  cleanupOldDownloads(dir, baseName)

  let out = null
  let reader = null
  try {
    await withFetchTimeout(asset.url, { timeoutMs }, async (res, signal) => {
      if (res.status !== 200) {
        try { await res.body?.cancel() } catch {}
        throw new Error(`download failed (HTTP ${res.status})`)
      }
      const total = Number(res.headers.get('content-length')) || asset.size || 0
      const hash = crypto.createHash('sha256')
      out = fs.createWriteStream(tmp)
      let received = 0
      let lastPct = -1

      reader = res.body?.getReader()
      if (!reader) throw new Error('download stream unavailable')
      let writeErr = null
      out.on('error', (err) => { writeErr = err })
      while (true) {
        if (signal.aborted) throw new Error('request timed out')
        const { done, value } = await reader.read()
        if (done) break
        if (signal.aborted) throw new Error('request timed out')
        if (writeErr) throw writeErr
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        hash.update(buf)
        received += buf.length
        if (!out.write(buf)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => { out.off('error', onErr); resolve() }
            const onErr = (err) => { out.off('drain', onDrain); reject(err) }
            out.once('drain', onDrain)
            out.once('error', onErr)
          })
        }
        const pct = total ? Math.floor((received / total) * 100) : 0
        // Throttled to whole percents — an 85 MB installer is ~1400 chunks.
        if (onProgress && pct !== lastPct) {
          lastPct = pct
          onProgress({ received, total, pct })
        }
      }
      await new Promise((resolve, reject) => {
        out.once('finish', resolve)
        out.once('error', reject)
        out.end()
      })
      if (writeErr) throw writeErr
      if (total > 0 && received !== total) {
        throw new Error('incomplete download')
      }
      if (typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')) {
        const expected = asset.digest.slice('sha256:'.length).trim().toLowerCase()
        const actual = hash.digest('hex').toLowerCase()
        if (expected && actual !== expected) {
          throw new Error('checksum mismatch')
        }
      }
    })
  } catch (e) {
    try { await reader?.cancel?.() } catch {}
    try { out?.destroy() } catch {}
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw e
  }

  fs.rmSync(dest, { force: true })
  fs.renameSync(tmp, dest)
  return dest
}

// ---- install ----------------------------------------------------------------

const MAC_APPLY_SCRIPT = `#!/bin/sh
set -u
OLD_PID="$1"
STAGED_APP="$2"
TARGET_APP="$3"
STAGE_DIR="$4"
ZIP_FILE="$5"
SELF_SCRIPT="$6"
LOG_FILE="$7"

log() {
  printf '[%s] %s\\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$1" >> "$LOG_FILE" 2>/dev/null || true
}

cleanup() {
  rm -rf "$STAGE_DIR" "$ZIP_FILE" "$SELF_SCRIPT" 2>/dev/null || true
}

log "starting macOS update pid=$OLD_PID target=$TARGET_APP"

# Wait up to 30s for the running Electron main process to exit cleanly
i=0
while [ "$i" -lt 150 ]; do
  if ! kill -0 "$OLD_PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done
if kill -0 "$OLD_PID" 2>/dev/null; then
  log "timed out waiting for pid=$OLD_PID to exit; aborting swap"
  cleanup
  exit 1
fi
# Brief settle so helper processes release single-instance lock
sleep 0.4

NEW_APP="\${TARGET_APP}.new.$$"
BACKUP_APP="\${TARGET_APP}.bak.$$"
rm -rf "$NEW_APP" "$BACKUP_APP" 2>/dev/null || true

# Copy into TARGET_APP's parent directory first so the final mv swap is atomic
if ! /usr/bin/ditto "$STAGED_APP" "$NEW_APP" 2>>"$LOG_FILE"; then
  log "ditto to $NEW_APP failed"
  rm -rf "$NEW_APP" 2>/dev/null || true
  cleanup
  exit 1
fi
/usr/bin/xattr -dr com.apple.quarantine "$NEW_APP" 2>/dev/null || true

if [ -e "$TARGET_APP" ]; then
  if ! mv "$TARGET_APP" "$BACKUP_APP" 2>>"$LOG_FILE"; then
    log "mv $TARGET_APP -> $BACKUP_APP failed"
    rm -rf "$NEW_APP" 2>/dev/null || true
    cleanup
    exit 1
  fi
fi

if ! mv "$NEW_APP" "$TARGET_APP" 2>>"$LOG_FILE"; then
  log "mv $NEW_APP -> $TARGET_APP failed; rolling back"
  if [ -e "$BACKUP_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" 2>>"$LOG_FILE" || true
  fi
  rm -rf "$NEW_APP" 2>/dev/null || true
  cleanup
  exit 1
fi

rm -rf "$BACKUP_APP" 2>/dev/null || true
log "swap succeeded; relaunching $TARGET_APP"
/usr/bin/open -n "$TARGET_APP" 2>>"$LOG_FILE" || true
cleanup
exit 0
`

function findExtractedMacApp(stageDir) {
  const entries = fs.readdirSync(stageDir, { withFileTypes: true })
  const apps = entries.filter((e) => e.isDirectory() && /\.app$/i.test(e.name))
  if (!apps.length) return null
  const preferred = apps.find((e) => e.name.toLowerCase() === 'tokenstats.app') || apps[0]
  const appPath = path.join(stageDir, preferred.name)
  const plist = path.join(appPath, 'Contents', 'Info.plist')
  const macosDir = path.join(appPath, 'Contents', 'MacOS')
  if (!fs.existsSync(plist) || !fs.existsSync(macosDir)) return null
  return appPath
}

async function launchMacUpdater(zipFile, { execPath = process.execPath, pid = process.pid } = {}) {
  if (!/\.zip$/i.test(zipFile)) throw new Error('expected a .zip update package on macOS')
  const check = canSelfUpdate({ isPackaged: true, platform: 'darwin', execPath })
  if (!check.ok || !check.targetPath) {
    const msgs = {
      translocated: 'App is running from a translocated download path — move TokenStats.app to Applications first',
      readonly: 'App is running from a read-only disk image — copy TokenStats.app to Applications first',
      unwritable: 'Cannot write to TokenStats.app — check Applications folder permissions or install manually',
    }
    throw new Error(msgs[check.reason] || 'cannot determine macOS app bundle location')
  }
  const targetApp = check.targetPath
  const dir = downloadDir()
  fs.mkdirSync(dir, { recursive: true })
  const stamp = `${Date.now()}-${process.pid}`
  const stageDir = path.join(dir, `stage-${stamp}`)
  fs.mkdirSync(stageDir, { recursive: true })

  let stagedApp = null
  try {
    // Use macOS ditto (not unzip) so Electron framework symlinks and executable
    // bits inside the .app bundle remain intact.
    await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipFile, stageDir], { timeout: 120000 })
    stagedApp = findExtractedMacApp(stageDir)
    if (!stagedApp) {
      throw new Error('downloaded archive does not contain a valid TokenStats.app bundle')
    }
    try {
      await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', stagedApp], { timeout: 15000 })
    } catch {
      // quarantine attribute may not be present
    }
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }) } catch {}
    throw err
  }

  const scriptPath = path.join(dir, `apply-update-${stamp}.sh`)
  const logPath = path.join(dir, 'last-update.log')
  fs.writeFileSync(scriptPath, MAC_APPLY_SCRIPT.replace(/\r\n/g, '\n'), { encoding: 'utf8', mode: 0o700 })

  // Pass every path as a positional argument ($1..$7) rather than interpolating
  // into shell source so spaces/quotes/special characters are completely safe.
  const child = spawn(
    '/bin/sh',
    [scriptPath, String(pid), stagedApp, targetApp, stageDir, zipFile, scriptPath, logPath],
    { detached: true, stdio: 'ignore' }
  )
  child.unref()
  return true
}

// Runs the downloaded installer detached so it outlives the app it is about to
// overwrite. The CALLER must quit right after.
// - Windows: runs NSIS silently with `/S --updated --force-run` (replaces locked
//   TokenStats.exe once the app exits, keeps shortcuts, and relaunches).
// - macOS: pre-extracts and validates the `.zip` before returning, then spawns
//   a detached `/bin/sh` helper that waits for PID exit, atomically swaps the
//   `.app` bundle with rollback protection, and relaunches via `/usr/bin/open`.
export async function launchInstaller(file, opts = {}) {
  if (!file || !fs.existsSync(file)) throw new Error('installer file is missing')
  const platform = opts.platform ?? process.platform
  if (platform === 'darwin') {
    return await launchMacUpdater(file, opts)
  }
  if (platform === 'win32') {
    const child = spawn(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' })
    child.unref()
    return true
  }
  throw new Error(`in-app installer is not supported on ${platform}`)
}
