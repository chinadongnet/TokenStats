// GitHub-release updater — the ONE channel TokenStats ships through.
//
// `npm run release` builds the NSIS installer, tags the commit and publishes both
// to https://github.com/<REPO>/releases (see scripts/release.ps1). This module is
// the other half: Settings → App asks GitHub what the newest release is, compares
// it to the running version, downloads that release's installer and runs it
// silently over the current install.
//
// Deliberately hand-rolled instead of electron-updater: the NSIS build is
// unsigned and per-user, there is no latest.yml/staging feed to maintain, and the
// whole flow is three HTTPS calls. Nothing here imports `electron` (except the
// caller's app.quit(), which stays in index.js) so it can be exercised headlessly.
//
// The installer is one-click + `runAfterFinish`, so `/S` reinstalls over the old
// copy and relaunches the app by itself — the caller just has to quit first, or
// NSIS will fail to replace a locked TokenStats.exe.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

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

// ---- check ------------------------------------------------------------------

// The installer asset to download. release.ps1 uploads a dated
// `TokenStats-Setup-<ver>-<stamp>.exe`; prefer one carrying this release's
// version, then any Setup .exe, then any .exe at all.
function pickAsset(assets, version) {
  const exes = (assets || []).filter((a) => /\.exe$/i.test(a.name || ''))
  const v = String(version || '').replace(/^v/, '')
  return (
    exes.find((a) => v && a.name.includes(v) && /setup/i.test(a.name)) ||
    exes.find((a) => /setup/i.test(a.name)) ||
    exes[0] ||
    null
  )
}

// { hasUpdate, current, latest, name, notes, publishedAt, htmlUrl, asset } — or
// { error } when GitHub couldn't be reached. Never throws: the Settings UI shows
// the message inline rather than the window blowing up on a flaky network.
export async function checkForUpdate(currentVersion, opts = {}) {
  try {
    const rel = await getJson(API_LATEST, opts)
    const latest = String(rel.tag_name || rel.name || '').replace(/^v/, '')
    if (!latest) return { error: 'release has no version tag', current: currentVersion }
    const asset = pickAsset(rel.assets, latest)
    return {
      current: currentVersion,
      latest,
      hasUpdate: compareVersions(latest, currentVersion) > 0,
      name: rel.name || `v${latest}`,
      notes: rel.body || '',
      publishedAt: rel.published_at || null,
      htmlUrl: rel.html_url || RELEASES_URL,
      // No .exe attached (source-only release): the UI falls back to "open the
      // release page" instead of offering a one-click install.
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

// Runs the downloaded installer silently and detached, so it outlives the app it
// is about to overwrite. The CALLER must quit right after — NSIS can't replace a
// running TokenStats.exe.
//
// The flags are not optional, and `runAfterFinish` alone does NOT cover them:
//   --force-run  electron-builder's one-click installer only relaunches the app
//                when `${ifNot} ${Silent} ${orIf} ${isForceRun}`
//                (app-builder-lib/templates/nsis/installSection.nsh). `/S` makes
//                it silent, so without this the update installs and the app just
//                never comes back — which is exactly what 0.2.30 → 0.2.31 did.
//   --updated    tells the installer this is an update, not a first install: it
//                then waits for the running app to exit instead of prompting
//                about it, removes the old dir atomically, and keeps the user's
//                existing shortcuts rather than recreating deleted ones.
// Both are the same flags electron-updater passes; NSIS parses them via
// StdUtils.TestParameter, which wants the `--flag` form.
export function launchInstaller(file) {
  if (!file || !fs.existsSync(file)) throw new Error('installer file is missing')
  const child = spawn(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' })
  child.unref()
  return true
}
