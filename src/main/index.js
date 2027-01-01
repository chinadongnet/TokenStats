import { app, BrowserWindow, Tray, Menu, ipcMain, shell, screen, dialog, clipboard, net } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Store } from './core/store.js'
import { UsageDb, floorDayLocal, ARCHIVED_LOCAL_CLIS } from './core/db.js'
import { CLI_META, CONFIG_DIR, ensureConfigFile, CONFIG_FILE, loadLanguage, saveLanguage } from './core/paths.js'
import { createLitellmPoller, listModels } from './core/parsers/litellm.js'
import { codexResetWindows } from './core/parsers/codex.js'
import { chatgptResetWindows, chatgptSnapshot, chatgptUsageState, refreshChatgptUsage } from './core/chatgptUsage.js'
import { cursor, cursorResetWindows, configureCursorArchive } from './core/parsers/cursor.js'
import { claudeResetWindows, primeClaudeLimits } from './core/claudeLimits.js'
import { primeAgyLimits } from './core/agyLimits.js'
import {
  computeCycleDashboard,
  computeAllSubscriptionStats,
  computePlanBreakdown,
  computePlanTimeline,
  computeResetWindows,
  mergeLiveLimits,
  mergeFresherLiveWindows,
  reconcileOpenAiQuotaWindows,
  pickFresherChatgptSnapshot,
  foldChatgptLiveIntoCodex,
  hydrateResetWindowUsage,
  planRecordIndex,
} from './core/subscriptions.js'
import { migrateLegacyLitellmConfig } from './core/migrateLitellm.js'
import { isAutoLaunch, setAutoLaunch, ensureAutoLaunch, migrateLegacyRunKeys } from './autoLaunch.js'
import { agyResetWindows, getAgyQuotaState, enableAgyQuota, disableAgyQuota, ensureAgyHook, AGY_MIRROR_PATH } from './agyQuota.js'
import { makeTrayIcon } from './trayIcon.js'
import { performSync, testCloudSync, normalizeEndpoint, DEFAULT_ENDPOINT } from './core/cloudSync.js'
import { checkForUpdate, downloadUpdate, launchInstaller, UPDATE_REPO, RELEASES_URL } from './updater.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Fixed logical (DIP) size of the tray popup's content area. Re-applied on every
// show and on display changes so a resolution/DPI switch can't shrink it.
const POPUP_W = 380
const POPUP_H = 640
const INGEST_THROTTLE_VISIBLE_MS = 4000
const INGEST_THROTTLE_IDLE_MS = 30000
const POPUP_IDLE_DESTROY_MS = 5 * 60 * 1000

// Tray-only 2D UI with flat SVG charts: disabling GPU hardware acceleration
// avoids spawning a heavy ANGLE/D3D GPU process (~70+ MB) for an idle tray app.
app.disableHardwareAcceleration()

let tray = null
let win = null
let popupIdleTimer = null
let popupReady = false
let popupShowPending = false
let reportWin = null
let settingsWin = null
let cyclesWin = null
let store = null
let db = null
let lastSnapshot = null
let lastDayStart = floorDayLocal(Date.now())
let lastIngest = 0
let ingestTimer = null
let lastTrayTooltip = ''
let lastTrayColor = ''
let agyMirrorWatched = false

const MAIN_ERROR_LOG = path.join(CONFIG_DIR, 'main-error.log')
const MAX_ERROR_LOG_BYTES = 256 * 1024

function formatError(err) {
  if (err instanceof Error) return err.stack || `${err.name}: ${err.message}`
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}

function logMainError(context, err) {
  const detail = formatError(err)
  console.error(`[tokenstats] ${context}:`, detail)
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    try {
      const st = fs.statSync(MAIN_ERROR_LOG)
      if (st.size > MAX_ERROR_LOG_BYTES) {
        const tail = fs.readFileSync(MAIN_ERROR_LOG, 'utf8').slice(-Math.floor(MAX_ERROR_LOG_BYTES / 2))
        fs.writeFileSync(MAIN_ERROR_LOG, tail, 'utf8')
      }
    } catch {
      // file does not exist yet
    }
    const m = process.memoryUsage()
    const mem = `rss=${(m.rss / 1e6).toFixed(1)}MB heap=${(m.heapUsed / 1e6).toFixed(1)}MB ext=${(m.external / 1e6).toFixed(1)}MB`
    fs.appendFileSync(MAIN_ERROR_LOG, `[${new Date().toISOString()}] [${context}] (${mem})\n${detail}\n\n`, 'utf8')
  } catch {
    // logging must never throw
  }
}

// Replace Electron's default uncaughtException listener (which pops up a
// blocking modal dialog and formats non-Error throws like sql.js strings as
// "Uncaught Exception: undefined: undefined") with structured logging.
process.removeAllListeners('uncaughtException')
process.on('uncaughtException', (err) => logMainError('uncaughtException', err))
process.on('unhandledRejection', (reason) => logMainError('unhandledRejection', reason))
// Label/color for active LiteLLM provider pseudo-CLI ids (litellm:<id>), kept
// in sync by refreshLitellmPollers() — used wherever a static CLI_META lookup
// alone wouldn't know about a dynamic provider (tray recolor, open-data-dir).
let dynamicCliMeta = {}
// Installer downloaded by the Settings updater, waiting for the user to confirm
// the (app-quitting) install. Cleared only by restarting — a stale path is
// re-validated by launchInstaller().
let pendingInstaller = null
// UI language for the native tray menu/tooltip. The renderer owns its own copy
// (localStorage); this mirror is updated by the 'set-language' IPC and read when
// the tray context menu is (re)built on each right-click.
let lang = loadLanguage()
// Tray-only strings — the renderer has its own full dictionary (src/renderer/
// src/i18n.js); this covers just the native menu/tooltip the main process draws.
const TRAY_STRINGS = {
  en: {
    open: 'Open TokenStats',
    report: 'Token report…',
    cycles: 'Subscription cycles…',
    settings: 'Settings…',
    refresh: 'Refresh now',
    editSources: 'Edit data sources… (other devices)',
    startAtLogin: 'Start at login',
    quit: 'Quit',
    todayTokens: 'today {n} tokens',
  },
  zh: {
    open: '打开 TokenStats',
    report: '用量报表…',
    cycles: '订阅周期…',
    settings: '设置…',
    refresh: '立即刷新',
    editSources: '编辑数据源…（其他设备）',
    startAtLogin: '开机启动',
    quit: '退出',
    todayTokens: '今日 {n} tokens',
  },
}
const tray_t = (key, params) => {
  let s = (TRAY_STRINGS[lang] || TRAY_STRINGS.en)[key] || TRAY_STRINGS.en[key] || key
  if (params) for (const k in params) s = s.split('{' + k + '}').join(String(params[k]))
  return s
}
// True while the popup's screenshot save dialog is open — the dialog steals
// focus, and without this the popup's hide-on-blur would close it mid-export.
let popupExporting = false

const wantsQuit = process.argv.includes('--quit')

// Single instance — a tray app should never run twice.
if (!app.requestSingleInstanceLock()) {
  // Dev and the installed build share userData (%APPDATA%\tokenstats), so they
  // share this lock: if the autostarted app is running, `npm run dev` exits here
  // and the OLD window pops up instead. Quit TokenStats from the tray first.
  console.error(`[tokenstats] another instance holds the lock (${app.getPath('userData')}) — exiting.`)
  app.quit()
} else if (wantsQuit) {
  app.isQuitting = true
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    if (Array.isArray(argv) && argv.includes('--quit')) {
      app.isQuitting = true
      app.quit()
      return
    }
    showWindow()
  })
  app.whenReady().then(init)
}

// Route main-process fetch() through Chromium's network stack so Windows
// system proxies (WinINET/PAC) and OS root certificates apply automatically.
// Core modules keep using globalThis.fetch without importing electron.
function installSystemNetworkFetch() {
  if (typeof net?.fetch !== 'function') return
  const nodeFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    try {
      return await net.fetch(String(input), init)
    } catch (err) {
      if (err?.name === 'AbortError' || init?.signal?.aborted) throw err
      return nodeFetch(input, init)
    }
  }
}

async function init() {
  installSystemNetworkFetch()
  app.setAppUserModelId('com.tokenstats.app')
  // Tray-only app: no Dock icon on macOS. The packaged .app also sets
  // LSUIElement (package.json build.mac.extendInfo), but dev runs from out/
  // with Electron's own Info.plist, so hide programmatically too.
  if (process.platform === 'darwin') app.dock?.hide()
  migrateLegacyRunKeys() // one-time: drop the pre-rename com.tokenstatus.app Run value
  ensureConfigFile() // create ~/.tokenstats/config.json template on first run
  ensureAutoLaunch() // reconcile login item with config.json (defaults to enabled on install)

  // Register all IPC handlers BEFORE any BrowserWindow can be created so the
  // renderer can never race a missing handler. The tray popup BrowserWindow is
  // created lazily on first tray click (saving ~140 MB of idle Renderer + GPU
  // memory at boot) unless AIMON_NO_HIDE is set for dev/test convenience.
  registerIpcHandlers()
  if (process.env.AIMON_NO_HIDE) createWindow()
  createTray()

  // A resolution/DPI change can rescale the popup's physical size and clip its
  // content. Re-assert the fixed content size (and reposition if it's showing).
  screen.on('display-metrics-changed', () => {
    if (!win || win.isDestroyed()) return
    sizeWindow()
    if (win.isVisible()) positionWindow()
  })

  // Open the hourly-usage SQLite database (best-effort; app still works without).
  try {
    db = await new UsageDb({ dbPath: process.env.AIMON_DB_PATH }).open()
    migrateLegacyLitellmConfig(db) // one-time config.json -> DB import, no-op after the first run
  } catch (e) {
    logMainError('db.open', e)
  }

  const parseCachePath = process.env.AIMON_DB_PATH
    ? `${process.env.AIMON_DB_PATH}.parse-cache.gz`
    : path.join(CONFIG_DIR, 'parse-cache.v1.gz')
  store = new Store({ cachePath: parseCachePath })
  await store.loadCache()
  if (db) {
    for (const cli of ARCHIVED_LOCAL_CLIS) {
      store.seedHistory(cli, db.cliHistory(cli))
    }
    const legacyRows = db.hourlySince(0).filter((r) => r.cli === 'cursor')
    const records = legacyRows.map((r) => ({ ...r, ts: r.hour, sessionId: 'cloud', project: 'cursor', dedupKey: `cursor-legacy:${r.hour}:${r.model}` }))
    store.files.set('bootstrap:cursor', { parser: cursor, records })
    configureCursorArchive({
      load: (userId) => db.listCursorUsage(userId, legacyRows),
      save: (userId, rows, backfillBeforeMs) => db.saveCursorUsage(userId, rows, backfillBeforeMs),
      activate: (userId) => db.setActiveCursorUser(userId),
    })
  }
  store.on('update', (snap) => {
    snap.chatgpt = chatgptSnapshot()
    lastSnapshot = snap
    if (!scheduleIngest(snap)) {
      sendPopupSnapshot(snap)
    }
  })

  ensureAgyHook() // re-assert the agy statusLine hook file if the user enabled it
  watchAgyMirror() // pick up quota-only refreshes (agy rewrites the mirror without any new usage)
  refreshLitellmPollers() // populate store.pollers before the initial scan/poll
  await store.start()
  await refreshChatgptUsage({ force: true, includeBreakdown: false }).catch((err) => {
    console.warn('ChatGPT usage refresh failed:', err?.message || err)
  })
  ingestNow({ persist: true }) // first full ingest after the initial local scan
  broadcastDeviceView()
  const migratedAgy = [
    db?.markMigration('agy-output-cost-and-response-id-v1', { persist: false }),
    db?.markMigration('agy-desktop-conversations-v1', { persist: false }),
    db?.markMigration('gemini-4-pricing-v1', { persist: false }),
  ].some(Boolean)
  if (migratedAgy) {
    // Corrected historical AGY costs or newly indexed desktop AGY conversations
    // can lie outside the normal 7-day sync window. Single persist via
    // updateCloudSyncState covers all three migration flags in one export.
    db.updateCloudSyncState({ fullResync: true })
  }
  startCloudRefreshTimer() // hourly cloud/network refresh when idle
  // Run one initial cloud refresh on startup; afterwards cloud/network sources
  // refresh only once per hour, when opening an app window, or on manual refresh.
  triggerCloudRefresh({ force: true })
  setInterval(() => {
    const todayStart = floorDayLocal(Date.now())
    if (todayStart !== lastDayStart) {
      lastDayStart = todayStart
      broadcastSnapshot()
      notifyReportUpdated()
    }
  }, 15000)
  if (process.env.AIMON_AUTO_REPORT) openReport() // dev/test convenience
  if (process.env.AIMON_AUTO_CYCLES) openCycles()
  if ('AIMON_SET_AUTOLAUNCH' in process.env) setAutoLaunch(process.env.AIMON_SET_AUTOLAUNCH === '1') // headless toggle
}

function registerIpcHandlers() {
  // UI language: renderer owns the instant switch (localStorage); this persists
  // it for the tray menu and rebroadcasts to every window so all surfaces stay in
  // sync even if a cross-window storage event is missed.
  ipcMain.handle('get-language', () => lang)
  ipcMain.handle('set-language', (_e, l) => {
    lang = saveLanguage(l)
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('language', lang)
    }
    // The right-click menu is rebuilt on demand, but the tooltip string is not —
    // without this it keeps the old language until the next store snapshot.
    const snap = currentBaseSnapshot()
    if (snap) {
      try {
        updateTray(buildEffectiveSnapshot(snap))
      } catch (err) {
        logMainError('set-language.updateTray', err)
      }
    }
    return lang
  })

  ipcMain.handle('get-snapshot', () => buildEffectiveSnapshot(currentBaseSnapshot()))
  ipcMain.handle('devices:get', () =>
    db ? db.getDeviceViewState() : { selectedDevice: 'local', hasCloudData: false, currentKeyId: null, devices: [] }
  )
  ipcMain.handle('devices:select', (_e, deviceId) => {
    if (!db) return null
    const state = db.setSelectedDevice(deviceId)
    broadcastDeviceView()
    return state
  })
  ipcMain.handle('devices:refresh', async () => {
    if (!db) return null
    if (store) await store.scanAllLocal({ forceSignature: true })
    await triggerCloudRefresh({ force: true })
    return db.getDeviceViewState()
  })
  ipcMain.handle('open-data-dir', (_e, cli) => {
    if (typeof cli === 'string' && cli.startsWith('litellm:')) {
      const p = db?.getLitellmProvider(cli.slice('litellm:'.length))
      if (p?.baseUrl) shell.openExternal(p.baseUrl)
      return
    }
    const meta = CLI_META[cli]
    if (meta) shell.openPath(meta.root)
  })
  ipcMain.on('hide-window', () => win && !win.isDestroyed() && win.hide())
  ipcMain.on('quit-app', () => { app.isQuitting = true; app.quit() })
  ipcMain.on('open-report', () => openReport())
  ipcMain.on('open-settings', () => openSettings())

  // Auto-launch ("Start at login") toggle — shared by the tray menu and Settings.
  ipcMain.handle('autolaunch:get', () => ({ enabled: isAutoLaunch() }))
  ipcMain.handle('autolaunch:set', (_e, on) => {
    const enabled = setAutoLaunch(!!on)
    notifyReportUpdated()
    return { enabled }
  })

  // Antigravity (agy) live-quota integration — installs/removes a statusLine
  // hook in agy's own settings (see agyQuota.js). Broadcasting after a change
  // lets the popup pick up (or drop) the live Antigravity card right away.
  ipcMain.handle('agy:get-state', () => getAgyQuotaState())
  ipcMain.handle('agy:set-enabled', (_e, on) => {
    const res = on ? enableAgyQuota() : disableAgyQuota()
    broadcastSnapshot()
    if (on) refreshAgyLimits(true)
    return res
  })

  // Updates — GitHub releases are the one distribution channel (see updater.js
  // and scripts/release.ps1). Check is manual: no background polling, no auto
  // install, so the app never restarts itself behind the user's back.
  ipcMain.handle('update:app-info', () => ({
    version: __APP_VERSION__,
    buildTime: __BUILD_TIME__,
    repo: UPDATE_REPO,
    releasesUrl: RELEASES_URL,
    // Gates the one-click install button: dev runs from out/ and can't be
    // replaced by the installer, and the release asset is a Windows NSIS .exe,
    // so a packaged macOS build must fall back to "open the releases page" too.
    packaged: app.isPackaged && process.platform === 'win32',
  }))
  ipcMain.handle('update:check', () => checkForUpdate(__APP_VERSION__))
  ipcMain.handle('update:download', async (e, asset) => {
    try {
      const send = (p) => {
        if (!e.sender.isDestroyed()) e.sender.send('update:progress', p)
      }
      pendingInstaller = await downloadUpdate(asset, send)
      return { ok: true, file: pendingInstaller }
    } catch (err) {
      return { ok: false, error: err.message || String(err) }
    }
  })
  // Hands off to NSIS and quits: the installer can't overwrite a running exe.
  // It brings the new version back up only because launchInstaller passes
  // --force-run (runAfterFinish is suppressed by /S) — see updater.js.
  ipcMain.handle('update:install', () => {
    try {
      store?.saveCacheSync()
    } catch (err) {
      logMainError('update.install.saveCacheSync', err)
    }
    try {
      db?.flushPersist()
    } catch (err) {
      logMainError('update.install.flushPersist', err)
    }
    try {
      launchInstaller(pendingInstaller)
    } catch (err) {
      return { ok: false, error: err.message || String(err) }
    }
    app.isQuitting = true
    setTimeout(() => app.quit(), 300)
    return { ok: true }
  })
  ipcMain.handle('update:open-releases', (_e, url) => shell.openExternal(url || RELEASES_URL))

  // Report data queries (served from the SQLite hourly table, respecting the
  // active device view: 'account', '<keyId>', or 'local').
  ipcMain.handle('report:hourly', (_e, dayStartMs, deviceId) => db?.hourly(dayStartMs, deviceId) ?? [])
  ipcMain.handle('report:daily', (_e, fromMs, toMs, deviceId) => db?.daily(fromMs, toMs, deviceId) ?? [])
  ipcMain.handle('report:models', (_e, fromMs, toMs, deviceId) => db?.models(fromMs, toMs, deviceId) ?? [])
  ipcMain.handle('report:span', (_e, deviceId) => db?.span(deviceId) ?? { min: null, max: null })
  // Per-request log is served live from the store (not the hourly DB) so it
  // reflects the exact deduplicated records that drive the totals. Only
  // available when viewing this machine ('local' or the current device).
  ipcMain.handle('report:requests', (_e, opts) => {
    if (db) {
      const eff = db.resolveDeviceId(opts?.deviceId)
      const curKeyId = db.getDeviceViewState().currentKeyId
      if (eff !== 'local' && !(curKeyId && eff === curKeyId)) {
        return { rows: [], count: 0, localOnly: true }
      }
    }
    return store?.requestLog(opts) ?? { rows: [], count: 0 }
  })
  // Per-project totals are also served live from the store (the hourly DB has
  // no project dimension), so remote/account views return empty.
  ipcMain.handle('report:projects', (_e, fromMs, toMs, deviceId) => {
    if (db) {
      const eff = db.resolveDeviceId(deviceId)
      const curKeyId = db.getDeviceViewState().currentKeyId
      if (eff !== 'local' && !(curKeyId && eff === curKeyId)) {
        return []
      }
    }
    return store?.projectStats({ fromMs, toMs }) ?? []
  })
  ipcMain.handle('export-png', (_e, opts) => exportPng(opts))

  // LiteLLM multi-provider Settings CRUD (see core/db.js's litellm_providers /
  // litellm_model_settings tables and core/migrateLitellm.js for background).
  ipcMain.handle('litellm:list-providers', () => db?.listLitellmProviders() ?? [])
  ipcMain.handle('litellm:save-provider', async (_e, payload) => {
    if (!db) return null
    const prev = payload?.id ? db.getLitellmProvider(payload.id) : null
    const saved = db.upsertLitellmProvider(payload)
    refreshLitellmPollers()
    await store?.forcePoll('litellm:' + saved.id)
    broadcastSnapshot()
    // Toggling a provider's enabled state changes history far beyond the
    // rolling sync window: disabling drops all its rows from the next ingest,
    // enabling (re-)surfaces archive rows older than the window. Either way
    // the cloud needs a full push. Ingest synchronously first so the full
    // pass can't capture pre-change rows through the 4s ingest throttle.
    if (!!prev?.enabled !== !!saved.enabled) {
      ingestNow({ persist: true })
      db.updateCloudSyncState({ fullResync: true })
      runCloudSync()
    }
    return saved
  })
  ipcMain.handle('litellm:delete-provider', (_e, id) => {
    if (!db) return
    db.deleteLitellmProvider(id)
    refreshLitellmPollers()
    broadcastSnapshot()
    // The deleted provider's rows vanish locally on the next ingest, but the
    // cloud only replaces a rolling recent window per sync — do that ingest
    // NOW (past the 4s throttle) and schedule a full push so its older rows
    // don't linger on tokenstat-web forever.
    ingestNow({ persist: true })
    db.updateCloudSyncState({ fullResync: true })
    runCloudSync()
  })
  // Throttle-free live fetch for the Settings UI's "load models" action —
  // works for a not-yet-saved draft provider too.
  ipcMain.handle('litellm:list-models', async (_e, conn) => {
    try {
      return { ok: true, models: await listModels(conn) }
    } catch (e) {
      return { ok: false, error: String(e) }
    }
  })
  // Subscription plans (monthly flat fees vs actual usage cost). Stats are
  // computed live from the store's deduped records — the hourly DB has no
  // project (key-alias) dimension, which the LiteLLM key filter needs.
  ipcMain.handle('subs:list', () => db?.listSubscriptions() ?? [])
  // A save/delete pings the report window AND re-broadcasts the snapshot: the
  // popup's Quota windows section refetches `subs:resets` on each snapshot, so
  // without this an edit here wouldn't reach it until some CLI happened to write
  // a log file (the only other thing that fires an update).
  ipcMain.handle('subs:save', (_e, payload) => {
    if (!db) return null
    const saved = db.upsertSubscription(payload)
    notifyReportUpdated()
    broadcastSnapshot()
    scheduleCloudSync()
    return saved
  })
  ipcMain.handle('subs:delete', (_e, id) => {
    if (!db) return
    db.deleteSubscription(id)
    notifyReportUpdated()
    broadcastSnapshot()
    scheduleCloudSync()
  })
  ipcMain.handle('subs:merge', (_e, { groupIds, targetId }) => {
    if (!db) return []
    const result = db.mergeSubscriptions(groupIds, targetId)
    notifyReportUpdated()
    broadcastSnapshot()
    scheduleCloudSync()
    return result
  })
  ipcMain.handle('subs:separate', (_e, id) => {
    if (!db) return null
    const result = db.separateSubscription(id)
    notifyReportUpdated()
    broadcastSnapshot()
    scheduleCloudSync()
    return result
  })
  ipcMain.handle('subs:stats', (_e, deviceId) =>
    db && store ? computeAllSubscriptionStats(db.listSubscriptions(), recordsForView(deviceId), Date.now()) : []
  )
  ipcMain.handle('subs:cycles', (_e, deviceId) => ({
    ...computeCycleDashboard(db?.listSubscriptions() || [], recordsForView(deviceId)),
    cliLabels: Object.fromEntries(Object.entries({ ...CLI_META, ...dynamicCliMeta }).map(([id, meta]) => [id, meta.label])),
  }))
  // Quota-reset windows for the tray popup. Recomputed per call (cheap) so the
  // popup's countdown always reflects the newest records and selected device.
  ipcMain.handle('subs:resets', (_e, deviceId) => computeResetsForView(deviceId))

  // Cloud sync (token.chinadong.net / any self-hosted tokenstat-web).
  // Config lives in the cloud_sync DB table; the engine is core/cloudSync.js.
  ipcMain.handle('cloudsync:get', () => (db ? { ...db.getCloudSync(), defaultEndpoint: DEFAULT_ENDPOINT } : null))
  ipcMain.handle('cloudsync:save', async (_e, payload) => {
    if (!db) return null
    const saved = db.saveCloudSync({ ...payload, endpoint: normalizeEndpoint(payload.endpoint || DEFAULT_ENDPOINT) })
    if (saved.enabled) runCloudSync() // fire-and-forget; state lands in cloud_sync
    return saved
  })
  ipcMain.handle('cloudsync:test', (_e, conn) =>
    testCloudSync({ endpoint: normalizeEndpoint(conn?.endpoint || DEFAULT_ENDPOINT), apiKey: conn?.apiKey || '' })
  )
  ipcMain.handle('cloudsync:sync-now', async (_e, opts) => {
    const res = await runCloudSync({ fullOverride: !!opts?.full })
    return { ...res, state: db ? db.getCloudSync() : null }
  })
  ipcMain.handle('cloudsync:resolve-conflict', async (_e, strategy) => {
    const res = await runCloudSync({ resolveSubscriptionsStrategy: strategy })
    return { ...res, state: db ? db.getCloudSync() : null }
  })
  ipcMain.handle('subs:timeline', (_e, fromMs, toMs, deviceId) =>
    db && store
      ? computePlanTimeline(db.listSubscriptions(), recordsForView(deviceId), fromMs, toMs, Date.now())
      : null
  )
  ipcMain.handle('subs:breakdown', (_e, fromMs, toMs, deviceId) =>
    db && store
      ? computePlanBreakdown(db.listSubscriptions(), recordsForView(deviceId), fromMs, toMs, Date.now())
      : { totalCost: 0, plans: [], unplanned: { fees: 0, cost: 0, tokens: 0, turns: 0, models: [] } }
  )

  ipcMain.handle('litellm:get-model-settings', (_e, providerId) => db?.listModelSettings(providerId) ?? [])
  // Historical models (from the hourly table) for the Settings model list — so
  // a model deleted from the proxy can still be hidden/renamed.
  ipcMain.handle('litellm:known-models', (_e, providerId) => db?.modelsForCli('litellm:' + providerId) ?? [])
  ipcMain.handle('litellm:save-model-setting', (_e, payload) => {
    if (!db) return
    // The Settings UI fires this on every rename-input blur, edited or not —
    // bail on no-ops, or focusing and leaving a field would schedule a full
    // history resync each time. Compare against the same normalization
    // saveModelSetting applies (visible defaults true, name trimmed-or-null).
    const prev = db.getModelSettingsMap(payload.providerId).get(payload.model)
    const nextVisible = payload.visible !== false
    const nextName =
      typeof payload.displayName === 'string' && payload.displayName.trim() ? payload.displayName.trim() : null
    if ((prev ? prev.visible : true) === nextVisible && (prev?.displayName || null) === nextName) return
    db.saveModelSetting(payload)
    if (store?.reapplyPoller('litellm:' + payload.providerId)) broadcastSnapshot()
    // Hiding/renaming a model rewrites the WHOLE local history (the archive
    // keeps raw ids and settings re-apply on load), but a normal sync only
    // replaces the recent window server-side — without a full push the cloud
    // would keep showing the old name (or a hidden model's rows) beyond it.
    // Ingest synchronously first so the full pass can't capture pre-change
    // rows through the 4s ingest throttle.
    ingestNow({ persist: true })
    db.updateCloudSyncState({ fullResync: true })
    runCloudSync()
  })
}

function sendPopupSnapshot(snap = currentBaseSnapshot()) {
  if (!snap) return
  let eff = snap
  try {
    eff = buildEffectiveSnapshot(snap)
  } catch (err) {
    logMainError('sendPopupSnapshot.buildEffectiveSnapshot', err)
  }
  if (win && !win.isDestroyed() && win.isVisible()) {
    try {
      win.webContents.send('snapshot', eff)
    } catch (err) {
      logMainError('sendPopupSnapshot.send', err)
    }
  }
  try {
    updateTray(eff)
  } catch (err) {
    logMainError('sendPopupSnapshot.updateTray', err)
  }
}

function refreshClaudeLimits(force = false) {
  return primeClaudeLimits({ force })
    .then(() => {
      sendPopupSnapshot()
    })
    .catch(() => {})
}

function refreshAgyLimits(force = false) {
  if (!getAgyQuotaState().enabled) return Promise.resolve()
  return primeAgyLimits({ force })
    .then(() => {
      sendPopupSnapshot()
    })
    .catch(() => {})
}

// Live per-CLI quota windows, shared by the popup's subs:resets handler and
// the cloud-sync status snapshot so both always show identical numbers.
// OpenAI's wham/usage quota feeds the Codex / ChatGPT Plus card. ChatGPT
// workspace usage and model-share percentages are not a statistics source,
// and the popup never draws a standalone ChatGPT card.
function buildLiveByCli() {
  const cgState = chatgptUsageState()
  const sharedOpenAi = cgState.source === 'live' || cgState.authMode === 'chatgpt'
  const { chatgpt, codex } = reconcileOpenAiQuotaWindows(chatgptResetWindows(), codexResetWindows(), {
    sharedAccount: sharedOpenAi,
  })
  return {
    chatgpt: [],
    codex: codex.length ? codex : chatgpt,
    claude: claudeResetWindows(),
    cursor: cursorResetWindows(),
    agy: agyResetWindows(),
  }
}

// One in-flight cloud sync at a time. A call while one runs does NOT just
// coalesce onto it: the caller's reason (typically a Settings change that
// rewrote rows and flagged full_resync) refers to state the running pass
// already captured, so exactly one follow-up pass is queued behind it.
let cloudSyncInFlight = null
let cloudSyncQueued = null
let cloudSyncQueuedFull = false
let cloudSyncQueuedResolve = null
let cloudSyncLastAttempt = 0
let cloudSyncRetryAt = 0
let cloudSyncTimer = null

function scheduleCloudSync() {
  const cfg = db?.getCloudSync()
  if (!cfg?.enabled || !cfg.apiKey || !cfg.endpoint || cloudSyncTimer) return
  // Run after the DB ingest, coalescing bursts while keeping new CLI usage
  // within the 30s target under normal network conditions.
  const delay = Math.max(1000, cloudSyncLastAttempt + 5000 - Date.now(), cloudSyncRetryAt - Date.now())
  cloudSyncTimer = setTimeout(() => {
    cloudSyncTimer = null
    runCloudSync()
  }, delay)
}
function runCloudSync(opts = {}) {
  if (!db || !store) return Promise.resolve({ ok: false, skipped: true })
  if (cloudSyncInFlight) {
    // Merge every joiner's intent into the one queued pass — a later
    // { fullOverride: true } must upgrade it, not silently ride an
    // incremental one.
    cloudSyncQueuedFull = cloudSyncQueuedFull || !!opts.fullOverride
    if (opts.resolveSubscriptionsStrategy) cloudSyncQueuedResolve = opts.resolveSubscriptionsStrategy
    if (!cloudSyncQueued) {
      cloudSyncQueued = cloudSyncInFlight
        .catch(() => {})
        .then(() => {
          const full = cloudSyncQueuedFull
          const resolveStrategy = cloudSyncQueuedResolve
          cloudSyncQueued = null
          cloudSyncQueuedFull = false
          cloudSyncQueuedResolve = null
          return runCloudSync({ fullOverride: full, resolveSubscriptionsStrategy: resolveStrategy })
        })
    }
    return cloudSyncQueued
  }
  cloudSyncLastAttempt = Date.now()
  cloudSyncInFlight = performSync({
    db,
    store,
    liveByCli: buildLiveByCli(),
    chatgpt: chatgptSnapshot(),
    appVersion: __APP_VERSION__,
    fullOverride: !!opts.fullOverride,
    resolveSubscriptionsStrategy: opts.resolveSubscriptionsStrategy || null,
  })
    .catch((e) => ({ ok: false, error: String(e) }))
    .then((result) => {
      cloudSyncRetryAt = result.error ? Date.now() + 30000 : 0
      notifyReportUpdated()
      if (result.pulledSubscriptions || result.subscriptionSync || result.pulledAccount) {
        broadcastDeviceView()
      }
      return result
    })
    .finally(() => { cloudSyncInFlight = null })
  return cloudSyncInFlight
}

const HOURLY_CLOUD_REFRESH_MS = 60 * 60 * 1000
const OPEN_REFRESH_COOLDOWN_MS = 30 * 1000
const POLLER_REFRESH_TIMEOUT_MS = 45 * 1000
let cloudRefreshInFlight = null
let lastFullCloudRefreshAt = 0

function withTimeout(promise, ms, label) {
  let timer = null
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

// Unified coordinator for all cloud/network-backed refreshes (Cursor cloud CSV
// & quota, LiteLLM proxy pollers, Claude/AGY live quota CLIs, and tokenstat-web
// cloud sync). Triggered on startup, once per hour, when opening an app window,
// and on explicit manual refresh — never on background local file writes.
function triggerCloudRefresh({ force = false, respectIntervals = false } = {}) {
  if (cloudRefreshInFlight) return cloudRefreshInFlight
  const now = Date.now()
  if (!force && now - lastFullCloudRefreshAt < OPEN_REFRESH_COOLDOWN_MS) {
    return Promise.resolve({ ok: true, skipped: true })
  }
  lastFullCloudRefreshAt = now
  cloudRefreshInFlight = (async () => {
    try {
      const claudeTask = refreshClaudeLimits(true)
      const agyTask = refreshAgyLimits(true)
      const prevChatgptFetchedAt = chatgptSnapshot().fetchedAt || 0
      let syncedInitial = false
      const chatgptTask = refreshChatgptUsage({ force: !!force, includeBreakdown: false })
        .catch((err) => {
          console.warn('ChatGPT usage refresh failed:', err?.message || err)
        })
        .then(() => {
          sendPopupSnapshot()
          // If the live ChatGPT fetch settled after the initial cloud sync
          // timeout (e.g. cold-start retry), push one follow-up sync so cloud
          // receives the freshly updated quota windows.
          const curSnap = chatgptSnapshot()
          if (syncedInitial && curSnap.ok && (curSnap.fetchedAt || 0) > prevChatgptFetchedAt) {
            const cfg = db?.getCloudSync()
            if (cfg?.enabled && cfg.apiKey && cfg.endpoint) {
              runCloudSync().catch(() => {})
            }
          }
        })
      if (store) {
        const [netChanged, pollChanged] = await Promise.all([
          store.refreshNetworkParsers({ force: true }).catch((err) => {
            console.warn('network parser refresh failed:', err?.message || err)
            return false
          }),
          withTimeout(
            respectIntervals ? store.pollAll({ slackMs: 5000 }) : store.pollAll({ force: true }),
            POLLER_REFRESH_TIMEOUT_MS,
            'poller refresh'
          ).catch((err) => {
            console.warn('poller refresh failed:', err?.message || err)
            return false
          }),
        ])
        if (netChanged || pollChanged) {
          ingestNow()
        }
      }
      // Give live quota CLIs a short window to settle before pushing status to
      // cloud sync, without stalling sync if an external CLI is slow or absent.
      await Promise.race([
        Promise.allSettled([claudeTask, agyTask, chatgptTask]),
        new Promise((r) => setTimeout(r, 6000)),
      ])
      ingestNow()
      if (db) {
        const cfg = db.getCloudSync()
        const syncDue =
          !respectIntervals ||
          Date.now() >= cloudSyncLastAttempt + Math.max(1, cfg.syncMinutes) * 60000 - 5000
        if (cfg.enabled && cfg.apiKey && cfg.endpoint && syncDue) {
          syncedInitial = true
          await runCloudSync().catch(() => {})
        }
      }
      broadcastDeviceView()
      return { ok: true }
    } catch (err) {
      logMainError('triggerCloudRefresh', err)
      return { ok: false, error: formatError(err) }
    } finally {
      cloudRefreshInFlight = null
    }
  })()
  return cloudRefreshInFlight
}

// Check once a minute whether the hourly cloud refresh (or a user-configured
// custom syncMinutes interval) has elapsed. Zero network traffic when idle.
function startCloudRefreshTimer() {
  setInterval(async () => {
    try {
      const now = Date.now()
      if (now - lastFullCloudRefreshAt >= HOURLY_CLOUD_REFRESH_MS) {
        await triggerCloudRefresh({ force: true, respectIntervals: true })
        return
      }
      if (store && store.pollers.length > 0) {
        try {
          if (await store.pollAll({ slackMs: 5000 })) ingestNow()
        } catch (err) {
          console.warn('poller check failed:', err?.message || err)
        }
      }
      if (!db) return
      const cfg = db.getCloudSync()
      if (!cfg.enabled || !cfg.apiKey || !cfg.endpoint) return
      const due = cloudSyncLastAttempt + Math.max(1, cfg.syncMinutes) * 60000 - 5000
      if (Date.now() >= due) runCloudSync()
    } catch (err) {
      logMainError('cloudRefreshTimer', err)
    }
  }, 60000)
}

// Throttle background DB ingests: 4s when Report/Cycles is open, 30s when
// sitting idle in the tray. Explicit user actions call ingestNow() directly.
function hasOpenDetailWindow() {
  return Boolean(
    (reportWin && !reportWin.isDestroyed() && reportWin.isVisible()) ||
    (cyclesWin && !cyclesWin.isDestroyed() && cyclesWin.isVisible())
  )
}

function scheduleIngest(snap = null) {
  if (!db || !store) return false
  const interval = hasOpenDetailWindow() ? INGEST_THROTTLE_VISIBLE_MS : INGEST_THROTTLE_IDLE_MS
  const since = Date.now() - lastIngest
  if (since >= interval) {
    return ingestNow({ persist: false, snap })
  }
  if (!ingestTimer) {
    ingestTimer = setTimeout(() => { ingestTimer = null; ingestNow({ persist: false }) }, interval - since)
  }
  return false
}

function ingestNow({ persist = false, snap = null } = {}) {
  if (!db || !store) return false
  lastIngest = Date.now()
  let sent = false
  try {
    db.ingest(store.dedupedRecords(), { persist })
    const baseSnap = snap || currentBaseSnapshot()
    if (baseSnap) {
      sendPopupSnapshot(baseSnap)
      sent = true
    }
    notifyReportUpdated()
  } catch (e) {
    logMainError('ingestNow', e)
  }
  return sent
}

// Rebuilds store.pollers from the current DB provider rows — called on
// startup and after any LiteLLM provider add/edit/delete/toggle so the live
// app reflects Settings changes without a restart.
function refreshLitellmPollers() {
  if (!db || !store) return
  const providers = db.listLitellmProviders().filter((p) => p.enabled)
  dynamicCliMeta = Object.fromEntries(providers.map((p) => ['litellm:' + p.id, { label: p.name, color: p.color }]))
  store.setPollers(
    providers.map((p) =>
      createLitellmPoller({
        id: p.id,
        name: p.name,
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        color: p.color,
        syncMinutes: p.syncMinutes,
        archived: p.archived,
        getModelSettings: () => db.getModelSettingsMap(p.id),
        // Local archive of the raw daily buckets — the proxy's admin API only
        // serves 35 days, so without this a provider's older usage would drop
        // out of usage_hourly on the next ingest (which rebuilds the table from
        // whatever the parsers currently hold).
        loadArchive: () => db.listLitellmUsage(p.id),
        saveArchive: (buckets, fromDay) => db.saveLitellmUsage(p.id, buckets, fromDay),
      })
    )
  )
}

// agy rewrites its quota mirror on every statusLine render — which happens on
// startup and while the user browses `/usage`, i.e. without producing any new
// token usage for the store to watch. Nothing else would ever fire, so the
// popup's Antigravity card would sit stale until unrelated usage landed. Poll
// the mirror's mtime and re-send the current snapshot, which is what makes the
// popup refetch subs:resets (see App.jsx). Cheap: one stat every 20s, and no
// snapshot recompute.
function watchAgyMirror() {
  if (agyMirrorWatched) return
  agyMirrorWatched = true
  fs.watchFile(AGY_MIRROR_PATH, { interval: 20000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return
    sendPopupSnapshot()
  })
}

function currentBaseSnapshot() {
  if (store) {
    lastSnapshot = store.snapshot()
    lastSnapshot.chatgpt = chatgptSnapshot()
    return lastSnapshot
  }
  return lastSnapshot
}

function buildEffectiveSnapshot(baseSnap) {
  if (!db || !baseSnap) return baseSnap
  const viewState = db.getDeviceViewState()
  if (!viewState.hasCloudData || viewState.selectedDevice === 'local') {
    return withoutChatgptStats({
      ...baseSnap,
      isCloudOverview: false,
      selectedDevice: 'local',
      deviceView: viewState,
    })
  }
  const cloudSnap = db.cloudOverview(viewState.selectedDevice)
  if (!cloudSnap) {
    return withoutChatgptStats({
      ...baseSnap,
      isCloudOverview: false,
      selectedDevice: 'local',
      deviceView: viewState,
    })
  }
  const provMap = new Map()
  for (const p of baseSnap.providers || []) provMap.set(p.id, p)
  for (const p of cloudSnap.providers || []) if (!provMap.has(p.id)) provMap.set(p.id, p)
  const isCurrent = Boolean(viewState.currentKeyId && viewState.selectedDevice === viewState.currentKeyId)
  const effChatgpt = isCurrent
    ? baseSnap.chatgpt
    : viewState.selectedDevice === 'account'
      ? pickFresherChatgptSnapshot(baseSnap.chatgpt, cloudSnap.chatgpt)
      : cloudSnap.chatgpt || null
  return withoutChatgptStats({
    ...baseSnap,
    ...cloudSnap,
    providers: [...provMap.values()],
    live: baseSnap.live,
    chatgpt: effChatgpt,
  })
}

function sumCliTotals(perCli) {
  const out = { total: 0, cost: 0, count: 0 }
  for (const row of Object.values(perCli || {})) {
    out.total += row?.total || 0
    out.cost += row?.cost || 0
    out.count += row?.count || 0
  }
  return out
}

function dropChatgptCli(perCli) {
  if (!perCli || !perCli.chatgpt) return perCli
  const next = { ...perCli }
  delete next.chatgpt
  return next
}

function dropChatgptModels(rows) {
  if (!Array.isArray(rows) || !rows.some((m) => m?.cli === 'chatgpt')) return rows
  return rows.filter((m) => m?.cli !== 'chatgpt')
}

// ChatGPT workspace totals and quota-share model allocations are not usage
// statistics. Strip them so day/week/month headers count Codex once.
function withoutChatgptStats(snap) {
  if (!snap) return snap
  const todayPerCli = dropChatgptCli(snap.todayPerCli)
  const weekPerCli = dropChatgptCli(snap.weekPerCli)
  const monthPerCli = dropChatgptCli(snap.monthPerCli)
  const perCli = dropChatgptCli(snap.perCli)
  const strippedCli =
    todayPerCli !== snap.todayPerCli ||
    weekPerCli !== snap.weekPerCli ||
    monthPerCli !== snap.monthPerCli ||
    perCli !== snap.perCli
  return {
    ...snap,
    todayPerCli,
    weekPerCli,
    monthPerCli,
    perCli,
    todayPerModel: dropChatgptModels(snap.todayPerModel),
    weekPerModel: dropChatgptModels(snap.weekPerModel),
    monthPerModel: dropChatgptModels(snap.monthPerModel),
    perModel: dropChatgptModels(snap.perModel),
    ...(strippedCli
      ? {
          totals: {
            ...(snap.totals || {}),
            today: sumCliTotals(todayPerCli),
            week: sumCliTotals(weekPerCli),
            month: sumCliTotals(monthPerCli),
            all: sumCliTotals(perCli),
          },
        }
      : {}),
  }
}

function recordsForView(deviceId = null) {
  if (!db || !store) return []
  const eff = db.resolveDeviceId(deviceId)
  const localRecs = store.dedupedRecords()
  if (eff === 'local') return localRecs
  return db.recordsForDevice(eff, localRecs)
}

function renewalEndMs(renewal) {
  const end = renewal?.end ?? renewal?.endMs
  return Number.isFinite(end) ? end : null
}

// Keep a cloud renewal while its end is still ahead. A Cursor plan with no
// local live cycle has its renewal cleared; the account overlay must then
// keep the other device's still-open renewal with the remote quota.
function openRenewal(renewal, now = Date.now()) {
  const end = renewalEndMs(renewal)
  if (!renewal || end == null || end <= now) return null
  return { ...renewal, end, endMs: renewal.endMs ?? end, msToRenew: Math.max(0, end - now) }
}

function mergeCloudResetsIntoEntries(baseEntries, cloudResets, { preferExistingLive = false } = {}) {
  const usedCloud = new Set()
  const entryClis = (item) =>
    new Set(
      (item?.bindings || [])
        .map((b) => b?.cli)
        .concat(item?.clis || [])
        .filter(Boolean)
    )
  const clisOverlap = (a, b) => {
    for (const c of a) {
      if (b.has(c)) return true
    }
    return false
  }
  const pickBest = (candidates) => {
    if (!candidates.length) return null
    return candidates.find((cr) => Array.isArray(cr.windows) && cr.windows.length > 0) || candidates[0]
  }
  const findMatchingCloud = (entry) => {
    const unused = cloudResets.filter((cr) => !usedCloud.has(cr))
    if (!unused.length) return null

    if (entry.id || entry.groupId) {
      const byId = unused.filter(
        (cr) =>
          (entry.id && (cr.id === entry.id || cr.groupId === entry.id)) ||
          (entry.groupId && (cr.groupId === entry.groupId || cr.id === entry.groupId))
      )
      if (byId.length) return pickBest(byId)
    }

    const targetName = String(entry.name || '').toLowerCase()
    const eClis = entryClis(entry)

    if (targetName && eClis.size) {
      const byNameAndCli = unused.filter(
        (cr) =>
          String(cr.name || cr.planName || '').toLowerCase() === targetName &&
          clisOverlap(eClis, entryClis(cr))
      )
      if (byNameAndCli.length) return pickBest(byNameAndCli)
    }

    if (targetName) {
      const byNameUnbound = unused.filter((cr) => {
        if (String(cr.name || cr.planName || '').toLowerCase() !== targetName) return false
        const crClis = entryClis(cr)
        return !eClis.size || !crClis.size
      })
      if (byNameUnbound.length) return pickBest(byNameUnbound)
    }

    if (!eClis.size) return null
    const bySyntheticCli = unused.filter(
      (cr) => !(Number(cr.monthlyUsd) > 0) && clisOverlap(eClis, entryClis(cr))
    )
    return pickBest(bySyntheticCli)
  }

  const now = Date.now()
  const freshLive = (ws) =>
    (ws || []).filter((w) => {
      const end = w?.end ?? w?.endMs
      return !(Number.isFinite(end) && end <= now)
    })
  const out = baseEntries.map((e) => {
    const cr = findMatchingCloud(e)
    if (cr) usedCloud.add(cr)
    const localLive = freshLive(e.windows).filter((w) => w.source === 'live')
    const fresh = freshLive(cr?.windows)
    if (preferExistingLive && localLive.length) {
      if (!fresh.length) return e
      const mergedLive = mergeFresherLiveWindows(localLive, fresh, { preferAOnTie: true, now })
      const livePeriods = new Set(mergedLive.map((w) => w.period))
      const keptEst = (e.windows || []).filter((w) => w.source !== 'live' && !livePeriods.has(w.period))
      const windows = [...mergedLive, ...keptEst].sort((a, b) => (a.periodMs || 0) - (b.periodMs || 0))
      return { ...e, windows, renewal: e.renewal || openRenewal(cr?.renewal, now) }
    }
    if (cr && fresh.length) {
      // Local live data sets e.renewal from the API. When that is missing,
      // keep the other device's still-open renewal so the countdown and
      // cycle-value row stay with the remote quota windows.
      return { ...e, windows: fresh, renewal: e.renewal || openRenewal(cr.renewal, now) }
    }
    return e
  })

  const liveCoveredClis = new Set()
  for (const e of out) {
    if (freshLive(e.windows).some((w) => w.source === 'live')) {
      for (const c of entryClis(e)) liveCoveredClis.add(c)
    }
  }

  for (const cr of cloudResets) {
    if (usedCloud.has(cr)) continue
    const fresh = freshLive(cr.windows)
    if (!fresh.length) continue
    const crClis = [...entryClis(cr)]
    if (preferExistingLive && crClis.length > 0 && crClis.every((c) => liveCoveredClis.has(c))) {
      continue
    }
    const bindings =
      Array.isArray(cr.bindings) && cr.bindings.length
        ? cr.bindings
        : crClis.map((cli) => ({ cli, models: null }))
    const fallbackId = cr.id || `live:${crClis[0] || String(cr.name || cr.planName || 'remote').toLowerCase()}`
    out.push({
      id: fallbackId,
      groupId: cr.groupId || fallbackId,
      name: cr.name || cr.planName || 'Plan',
      monthlyUsd: Number(cr.monthlyUsd) || 0,
      bindings,
      windows: fresh,
      renewal: openRenewal(cr.renewal),
    })
  }
  return out
}

function computeResetsForView(deviceId = null) {
  if (!db || !store) return []
  const now = Date.now()
  const subs = db.listSubscriptions()
  const eff = db.resolveDeviceId(deviceId)
  const recs = recordsForView(eff)
  const index = planRecordIndex(subs, recs, now)
  const entries = computeResetWindows(subs, recs, now, index)
  const labels = Object.fromEntries(Object.entries({ ...CLI_META, ...dynamicCliMeta }).map(([k, v]) => [k, v.label]))
  const viewState = db.getDeviceViewState()
  const isCurrentOrLocal = eff === 'local' || (viewState.currentKeyId && eff === viewState.currentKeyId)

  if (isCurrentOrLocal) {
    return foldChatgptLiveIntoCodex(mergeLiveLimits(entries, buildLiveByCli(), now, labels, index), { now })
  }

  const cloudSnap = db.cloudOverview(eff)
  const cloudResets = cloudSnap?.cloudResets || []

  if (eff === 'account') {
    const mergedLocal = mergeLiveLimits(entries, buildLiveByCli(), now, labels, index)
    const merged = foldChatgptLiveIntoCodex(
      mergeCloudResetsIntoEntries(mergedLocal, cloudResets, { preferExistingLive: true }),
      { now }
    )
    return hydrateResetWindowUsage(merged, index, now)
  }

  // Specific remote device: overlay that device's synced live quota windows and
  // append any remote-only synthetic live quota entries. Keep exact remote
  // per-turn counters when present; backfill from device records if empty
  // (e.g. when a synthetic live:chatgpt window folded into ChatGPT Plus).
  const remoteMerged = foldChatgptLiveIntoCodex(
    mergeCloudResetsIntoEntries(entries, cloudResets, { preferExistingLive: false }),
    { now }
  )
  return hydrateResetWindowUsage(remoteMerged, index, now, { onlyIfEmpty: true })
}

function broadcastDeviceView() {
  let state = null
  try {
    state = db ? db.getDeviceViewState() : null
  } catch (err) {
    logMainError('broadcastDeviceView', err)
  }
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && (w !== win || w.isVisible())) w.webContents.send('device-view', state)
  }
  sendPopupSnapshot()
  notifyReportUpdated()
}

// Pushes a fresh snapshot to the popup + tray + ingest, outside the normal
// store 'update' event (used after Settings changes that don't go through a
// file-watch/poll-timer trigger).
function broadcastSnapshot() {
  if (!store) return
  const s = currentBaseSnapshot()
  if (!scheduleIngest(s)) {
    sendPopupSnapshot(s)
  }
}

function clearPopupIdleTimer() {
  if (popupIdleTimer) {
    clearTimeout(popupIdleTimer)
    popupIdleTimer = null
  }
}

function schedulePopupIdleDestroy() {
  clearPopupIdleTimer()
  if (process.env.AIMON_NO_HIDE) return
  popupIdleTimer = setTimeout(() => {
    popupIdleTimer = null
    if (!win || win.isDestroyed() || win.isVisible() || popupExporting) return
    if (win.webContents.isDevToolsOpened()) return
    win.destroy()
    win = null
    popupReady = false
    popupShowPending = false
  }, POPUP_IDLE_DESTROY_MS)
  popupIdleTimer.unref?.()
}

function revealPopupWindow() {
  if (!win || win.isDestroyed()) return
  clearPopupIdleTimer()
  const wasVisible = win.isVisible()
  const snap = currentBaseSnapshot()
  if (snap) {
    let eff = snap
    try {
      eff = buildEffectiveSnapshot(snap)
    } catch (err) {
      logMainError('showWindow.buildEffectiveSnapshot', err)
    }
    if (win && !win.isDestroyed()) win.webContents.send('snapshot', eff)
    try {
      updateTray(eff)
    } catch (err) {
      logMainError('showWindow.updateTray', err)
    }
  }
  sizeWindow()
  positionWindow()
  win.show()
  win.focus()
  if (!wasVisible) triggerCloudRefresh()
}

function createWindow({ showWhenReady = false } = {}) {
  clearPopupIdleTimer()
  popupReady = false
  popupShowPending = showWhenReady
  win = new BrowserWindow({
    width: POPUP_W,
    height: POPUP_H,
    useContentSize: true, // size the web content area, not the outer frame
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    transparent: false,
    backgroundColor: '#0e0f13',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      sandbox: false,
    },
  })

  win.once('ready-to-show', () => {
    popupReady = true
    if (popupShowPending && win && !win.isDestroyed()) {
      popupShowPending = false
      revealPopupWindow()
    }
  })

  // Hide instead of close; hide when focus is lost (popup behaviour).
  // Reclaim the hidden renderer process after POPUP_IDLE_DESTROY_MS of inactivity.
  win.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault()
      win.hide()
    }
  })
  win.on('hide', () => {
    popupShowPending = false
    schedulePopupIdleDestroy()
  })
  win.on('show', () => {
    clearPopupIdleTimer()
  })
  win.on('closed', () => {
    clearPopupIdleTimer()
    win = null
    popupReady = false
    popupShowPending = false
  })
  win.on('blur', () => {
    if (popupExporting) return
    if (process.env.AIMON_NO_HIDE) return // dev/test convenience: keep the popup up
    if (!win.webContents.isDevToolsOpened()) win.hide()
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) win.loadURL(devUrl)
  else win.loadFile(path.join(__dirname, '../renderer/index.html'))
}

function openReport() {
  if (reportWin && !reportWin.isDestroyed()) {
    const wasVisible = reportWin.isVisible() && !reportWin.isMinimized()
    if (!ingestNow()) notifyReportUpdated()
    reportWin.show()
    reportWin.focus()
    if (!wasVisible) triggerCloudRefresh()
    return
  }
  triggerCloudRefresh()
  reportWin = new BrowserWindow({
    width: 940,
    height: 760,
    minWidth: 720,
    minHeight: 560,
    show: false,
    backgroundColor: '#0e0f13',
    title: 'TokenStats — Token Report',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      sandbox: false,
    },
  })
  reportWin.removeMenu()
  // Surface renderer warnings/errors from the report window to the main log.
  reportWin.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.error('[report]', message)
  })
  reportWin.webContents.on('render-process-gone', (_e, d) => console.error('[report] render gone:', d.reason))
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) reportWin.loadURL(devUrl + '#report')
  else reportWin.loadFile(path.join(__dirname, '../renderer/index.html'), { hash: 'report' })
  reportWin.once('ready-to-show', () => {
    ingestNow() // make sure the DB reflects the latest before first paint
    reportWin.show()
  })
  reportWin.on('closed', () => { reportWin = null })
}

function openSettings() {
  if (settingsWin && !settingsWin.isDestroyed()) {
    const wasVisible = settingsWin.isVisible() && !settingsWin.isMinimized()
    settingsWin.show()
    settingsWin.focus()
    if (!wasVisible) triggerCloudRefresh()
    return
  }
  triggerCloudRefresh()
  settingsWin = new BrowserWindow({
    width: 720,
    height: 720,
    minWidth: 560,
    minHeight: 480,
    show: false,
    backgroundColor: '#0e0f13',
    title: 'TokenStats — Settings',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      sandbox: false,
    },
  })
  settingsWin.removeMenu()
  settingsWin.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.error('[settings]', message)
  })
  settingsWin.webContents.on('render-process-gone', (_e, d) => console.error('[settings] render gone:', d.reason))
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) settingsWin.loadURL(devUrl + '#settings')
  else settingsWin.loadFile(path.join(__dirname, '../renderer/index.html'), { hash: 'settings' })
  settingsWin.once('ready-to-show', () => settingsWin.show())
  settingsWin.on('closed', () => { settingsWin = null })
}

function openCycles() {
  if (cyclesWin && !cyclesWin.isDestroyed()) {
    const wasVisible = cyclesWin.isVisible() && !cyclesWin.isMinimized()
    if (!ingestNow()) notifyReportUpdated()
    cyclesWin.show()
    cyclesWin.focus()
    if (!wasVisible) triggerCloudRefresh()
    return
  }
  triggerCloudRefresh()
  cyclesWin = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 640,
    minHeight: 480,
    show: false,
    backgroundColor: '#0e0f13',
    title: 'TokenStats — Subscription Cycles',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      sandbox: false,
    },
  })
  cyclesWin.removeMenu()
  cyclesWin.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.error('[cycles]', message)
  })
  cyclesWin.webContents.on('render-process-gone', (_e, d) => console.error('[cycles] render gone:', d.reason))
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) cyclesWin.loadURL(devUrl + '#cycles')
  else cyclesWin.loadFile(path.join(__dirname, '../renderer/index.html'), { hash: 'cycles' })
  cyclesWin.once('ready-to-show', () => cyclesWin.show())
  cyclesWin.on('closed', () => { cyclesWin = null })
}

function notifyReportUpdated() {
  for (const target of [reportWin, settingsWin, cyclesWin]) {
    if (target && !target.isDestroyed()) target.webContents.send('report-updated')
  }
}

// Screenshot a window as PNG, then either save it to disk or copy it to the
// clipboard. Both windows scroll their content in an inner region (body is
// overflow:hidden), so a plain capture would clip everything below the fold —
// the popup's off-screen model cards, the report's lower charts. So we grow the
// window to fit its full content first, capped to the display, then restore.
async function exportPng({ which = 'report', mode = 'save' } = {}) {
  const targetWin = which === 'popup' ? win : reportWin
  if (!targetWin || targetWin.isDestroyed()) return { ok: false }
  const isPopup = which === 'popup'
  let restore = null
  // Hold off the blur-hide for the WHOLE popup export: growing the window and
  // capturing must not let the always-on-top popup vanish out from under us.
  if (isPopup) popupExporting = true
  try {
    // Extra height needed to reveal everything currently scrolled out of view.
    // The popup's overflow lives in `.scroll` (header/footer pinned), so its
    // hidden overflow is what to add; the report scrolls `.report` as a whole.
    const extra = await targetWin.webContents.executeJavaScript(
      isPopup
        ? "(() => { const e = document.querySelector('.scroll'); return e ? e.scrollHeight - e.clientHeight : 0 })()"
        : "Math.max(0, (document.querySelector('.report')?.scrollHeight ?? document.body.scrollHeight) - document.documentElement.clientHeight)"
    )
    const bounds = targetWin.getBounds()
    const display = screen.getDisplayMatching(bounds)
    const target = Math.min(bounds.height + Math.ceil(extra) + (isPopup ? 0 : 8), display.workArea.height)
    if (target > bounds.height + 1) {
      restore = bounds
      // The popup is created non-resizable, which makes setBounds a no-op on
      // Windows — flip it on for the duration of the capture, then back.
      if (isPopup) targetWin.setResizable(true)
      targetWin.setBounds({ ...bounds, height: target })
      await new Promise((r) => setTimeout(r, isPopup ? 120 : 250))
    }
    const img = await targetWin.webContents.capturePage()
    if (mode === 'copy') {
      clipboard.writeImage(img)
      return { ok: true, copied: true }
    }
    const defaultPath = path.join(
      app.getPath('pictures'),
      `tokenstats-${which}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`
    )
    const { canceled, filePath } = await dialog.showSaveDialog(targetWin, {
      title: 'Export screenshot as PNG',
      defaultPath,
      filters: [{ name: 'PNG image', extensions: ['png'] }],
    })
    if (canceled || !filePath) return { ok: false }
    fs.writeFileSync(filePath, img.toPNG())
    shell.showItemInFolder(filePath)
    return { ok: true, filePath }
  } catch (e) {
    console.error('export png failed:', e)
    return { ok: false, error: String(e) }
  } finally {
    if (restore) targetWin.setBounds(restore)
    if (isPopup && restore) targetWin.setResizable(false)
    if (isPopup) popupExporting = false
  }
}

function createTray() {
  tray = new Tray(makeTrayIcon({ color: [217, 119, 87] }))
  tray.setToolTip(`TokenStats v${__APP_VERSION__} (${__BUILD_TIME__})`)
  tray.on('click', () => toggleWindow())
  tray.on('right-click', () => {
    const menu = Menu.buildFromTemplate([
      { label: tray_t('open'), click: () => showWindow() },
      { label: tray_t('report'), click: () => openReport() },
      { label: tray_t('cycles'), click: () => openCycles() },
      { label: tray_t('settings'), click: () => openSettings() },
      { type: 'separator' },
      {
        label: tray_t('refresh'),
        click: async () => {
          try {
            if (store) await store.scanAllLocal({ forceSignature: true })
            await triggerCloudRefresh({ force: true })
          } catch (err) {
            logMainError('tray.refresh', err)
          }
        },
      },
      { label: tray_t('editSources'), click: () => { ensureConfigFile(); shell.openPath(CONFIG_FILE) } },
      { type: 'separator' },
      {
        label: tray_t('startAtLogin'),
        type: 'checkbox',
        checked: isAutoLaunch(),
        click: (item) => {
          setAutoLaunch(item.checked)
          notifyReportUpdated()
        },
      },
      { type: 'separator' },
      { label: tray_t('quit'), click: () => { app.isQuitting = true; app.quit() } },
    ])
    tray.popUpContextMenu(menu)
  })
}

function updateTray(snap) {
  if (!tray || tray.isDestroyed()) return
  const today = snap?.totals?.today?.total || 0
  // Build time, not just version: dev iterates without bumping, so the version
  // alone can't tell a fresh install from a stale one.
  const tip = `TokenStats v${__APP_VERSION__} (${__BUILD_TIME__}) — ${tray_t('todayTokens', { n: compact(today) })}`
  if (tip !== lastTrayTooltip) {
    lastTrayTooltip = tip
    tray.setToolTip(tip)
  }
  // Recolour by the most recently active CLI (built-in or a dynamic LiteLLM provider).
  const cli = snap?.live?.cli
  const meta = cli && (CLI_META[cli] || dynamicCliMeta[cli])
  if (meta?.color && meta.color !== lastTrayColor) {
    lastTrayColor = meta.color
    tray.setImage(makeTrayIcon({ color: hexToRgb(meta.color) }))
  }
}

function toggleWindow() {
  if (!win || win.isDestroyed()) {
    showWindow()
    return
  }
  if (win.isVisible()) win.hide()
  else showWindow()
}

function showWindow() {
  try {
    if (!app.isReady()) return
    if (!win || win.isDestroyed()) {
      createWindow({ showWhenReady: true })
      return
    }
    if (!popupReady) {
      popupShowPending = true
      return
    }
    revealPopupWindow()
  } catch (err) {
    logMainError('showWindow', err)
    if (win && !win.isDestroyed()) {
      try {
        win.show()
        win.focus()
      } catch {}
    }
  }
}

function validTrayBounds() {
  if (!tray || tray.isDestroyed()) return null
  try {
    const tb = tray.getBounds()
    if (tb && Number.isFinite(tb.x) && Number.isFinite(tb.y) && (tb.width > 0 || tb.height > 0)) {
      return tb
    }
  } catch {
    // tray bounds unavailable (e.g. taskbar restart / RDP display switch)
  }
  return null
}

// Re-assert the fixed content size, but cap the height to the current display's
// work area so a low-resolution / high-DPI screen can't push the window off-screen
// (the renderer scrolls internally when the content is taller than this).
function sizeWindow() {
  if (!win || win.isDestroyed()) return
  const tb = validTrayBounds()
  const display = tb
    ? screen.getDisplayMatching(tb)
    : screen.getDisplayMatching(win.getBounds())
  const maxH = Math.max(240, display.workArea.height - 8)
  const h = Math.min(POPUP_H, maxH)
  if (process.platform === 'win32') {
    // Non-resizable windows ignore setContentSize on Windows; toggle briefly.
    win.setResizable(true)
    win.setContentSize(POPUP_W, h)
    win.setResizable(false)
  } else {
    win.setContentSize(POPUP_W, h)
  }
}

// Anchor the popup to the tray / bottom-right work area.
function positionWindow() {
  if (!win || win.isDestroyed()) return
  const tb = validTrayBounds()
  const display = tb ? screen.getDisplayMatching(tb) : screen.getPrimaryDisplay()
  const area = display.workArea
  const [w, h] = win.getContentSize()
  let x = tb ? Math.round(tb.x + tb.width / 2 - w / 2) : area.x + area.width - w - 8
  let y = tb ? Math.round(tb.y - h - 8) : area.y + area.height - h - 8
  // Keep on-screen; if taskbar is at the bottom, place above it.
  x = Math.min(Math.max(x, area.x + 4), area.x + area.width - w - 4)
  if (y < area.y) y = area.y + 4
  if (y + h > area.y + area.height) y = area.y + area.height - h - 4
  win.setPosition(x, y, false)
}

app.on('window-all-closed', () => {
  // Tray app: keep running even with no windows.
})

app.on('before-quit', () => {
  app.isQuitting = true
  clearPopupIdleTimer()
  if (ingestTimer) {
    clearTimeout(ingestTimer)
    ingestTimer = null
  }
  if (agyMirrorWatched) {
    agyMirrorWatched = false
    try { fs.unwatchFile(AGY_MIRROR_PATH) } catch {}
  }
  try {
    store?.saveCacheSync()
  } catch (err) {
    logMainError('before-quit.saveCacheSync', err)
  }
  try {
    db?.flushPersist()
  } catch (err) {
    logMainError('before-quit.flushPersist', err)
  }
  store?.stop().catch(() => {})
})

function compact(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(n)
}

function hexToRgb(hex) {
  const m = hex.replace('#', '')
  return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)]
}
