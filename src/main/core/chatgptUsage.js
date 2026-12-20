import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

// ChatGPT desktop (ChatGPT.app, bundle com.openai.codex) keeps Work/Codex
// quota and per-model usage on the ChatGPT account, not in ~/.codex/sessions.
// The Codex card reads local rollout token logs and non-ambient desktop
// generations. ChatGPT usage endpoints expose account-wide quota percents and
// peak-normalized daily model shares, not token integers, so this module
// normalizes shares per time scope and never invents token counts.
//
// On macOS, SimpleCache (*_0 entries) under ~/Library/Caches/Codex can be
// decoded directly; on Windows, Codex uses Chromium's Blockfile cache so
// Windows relies on the live backend API using ~/.codex/auth.json.
// Tokens and raw account IDs are never logged or written anywhere else.

const home = os.homedir()
const CACHE_DIR =
  process.env.AIMON_CHATGPT_CACHE ||
  (process.platform === 'darwin'
    ? path.join(home, 'Library', 'Caches', 'Codex', 'Default', 'Cache', 'Cache_Data')
    : null)
const AUTH_FILE = process.env.AIMON_CHATGPT_AUTH || path.join(home, '.codex', 'auth.json')
const EOF_MAGIC = Buffer.from('d8410d97456ffaf4', 'hex')
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const BREAKDOWN_URL = 'https://chatgpt.com/backend-api/wham/usage/daily-token-usage-breakdown'
const MIN_FETCH_INTERVAL_MS = 5 * 60 * 1000
const ERROR_RETRY_MS = 2 * 60 * 1000
const FETCH_TIMEOUT_MS = 15000
const FETCH_MAX_ATTEMPTS = 3
const BREAKDOWN_DAYS = 90
const PRESERVE_STATE_MAX_AGE_MS = 2 * 60 * 60 * 1000
const MIN_DISPLAY_SHARE_PCT = 0.05

let state = emptyState()
let fetchedAt = 0
let retryAt = 0
let inFlight = null

function emptyScopes() {
  return {
    day: { models: [], range: null, isFallback: false, activeDays: 0 },
    week: { models: [], range: null, isFallback: false, activeDays: 0 },
    month: { models: [], range: null, isFallback: false, activeDays: 0 },
    all: { models: [], range: null, isFallback: false, activeDays: 0 },
  }
}

function emptyState() {
  return {
    ok: false,
    source: null,
    fetchedAt: 0,
    planType: null,
    accountHash: null,
    authMode: null,
    windows: [],
    models: [],
    scopes: emptyScopes(),
    currentModel: null,
    modelRange: null,
    creditsBalance: null,
    tokenCountsAvailable: false,
  }
}

export function hashChatgptAccount(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/^[0-9a-f]{16,64}$/i.test(s)) return s.toLowerCase()
  return crypto.createHash('sha256').update('chatgpt-account:' + s).digest('hex').slice(0, 24)
}

export function chatgptUsageState() {
  return state
}

export function chatgptResetWindows() {
  const now = Date.now()
  if (state.fetchedAt && now - state.fetchedAt > PRESERVE_STATE_MAX_AGE_MS && state.source !== 'cache') {
    return []
  }
  return (state.windows || []).filter((w) => w.resetsAt == null || w.resetsAt > now)
}

export function chatgptSnapshot() {
  return {
    ok: !!state.ok,
    source: state.source,
    fetchedAt: state.fetchedAt || 0,
    planType: state.planType,
    accountHash: state.accountHash || null,
    currentModel: state.currentModel,
    modelRange: state.modelRange,
    models: state.models || [],
    scopes: state.scopes || emptyScopes(),
    creditsBalance: state.creditsBalance,
    tokenCountsAvailable: false,
  }
}

function windowLabel(seconds) {
  if (seconds === 18000) return '5h'
  if (seconds === 604800) return 'weekly'
  if (seconds > 0 && seconds % 86400 === 0) return `${seconds / 86400}d`
  if (seconds > 0 && seconds % 3600 === 0) return `${seconds / 3600}h`
  return 'quota'
}

export function parseUsage(json, fetchedAtMs = Date.now()) {
  const rl = json?.rate_limit
  const windows = []
  for (const slot of [rl?.primary_window, rl?.secondary_window]) {
    if (!slot || typeof slot.used_percent !== 'number') continue
    const used = Math.max(0, Math.min(100, slot.used_percent))
    const seconds = Number(slot.limit_window_seconds) || 0
    windows.push({
      label: windowLabel(seconds),
      windowMinutes: seconds > 0 ? Math.round(seconds / 60) : 0,
      usedPercent: used,
      remainingPercent: Math.max(0, 100 - used),
      resetsAt: typeof slot.reset_at === 'number' ? slot.reset_at * 1000 : null,
      observedAt: fetchedAtMs,
    })
  }
  windows.sort((a, b) => a.windowMinutes - b.windowMinutes)
  const balance = json?.credits?.balance
  return {
    planType: typeof json?.plan_type === 'string' ? json.plan_type : null,
    windows,
    creditsBalance: balance == null || balance === '' ? null : Number(balance),
    fetchedAt: fetchedAtMs,
  }
}

function ymd(d) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function ymdUtc(d) {
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function shiftYmd(dateStr, deltaDays) {
  const [y, m, d] = String(dateStr).split('-').map(Number)
  if (!y || !m || !d) return dateStr
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays))
  return ymdUtc(dt)
}

function isAmbientAttribution(entry) {
  const ts = String(entry?.thread_source || '')
  const tr = String(entry?.turn_trigger || '')
  return (
    ts === 'ambient_suggestions' ||
    ts.startsWith('ambient_') ||
    tr === 'ambient_suggestions' ||
    tr.startsWith('ambient_')
  )
}

// Compute net non-ambient relative credits per model for a single breakdown day.
// OpenAI's `daily-token-usage-breakdown` returns `units: "percent"` normalized
// so the PEAK day in the queried range sums to 100, NOT each individual day.
// Every day in a single response shares that same scalar factor, so summing
// net credits across any subset of days and normalizing to 100% cancels the
// unknown peak-day denominator exactly.
function netModelsFromDay(day) {
  const ambientByModel = new Map()
  for (const a of Array.isArray(day?.attribution) ? day.attribution : []) {
    if (!a?.model || !isAmbientAttribution(a)) continue
    const val = Number(a.value) || 0
    if (val > 0) ambientByModel.set(a.model, (ambientByModel.get(a.model) || 0) + val)
  }
  const byModel = new Map()
  for (const m of Array.isArray(day?.models) ? day.models : []) {
    if (!m?.model) continue
    const raw = Number(m.credits) || 0
    if (!(raw > 0)) continue
    const prev = byModel.get(m.model) || { model: m.model, credits: 0, speed: m.speed || null }
    prev.credits += raw
    if (!prev.speed && m.speed) prev.speed = m.speed
    byModel.set(m.model, prev)
  }
  const out = []
  for (const item of byModel.values()) {
    const ambient = ambientByModel.get(item.model) || 0
    const net = Math.max(0, item.credits - ambient)
    if (net > 0) out.push({ model: item.model, credits: net, speed: item.speed })
  }
  return out
}

function normalizeModelShares(entries) {
  const positive = entries.filter((e) => e.model && e.credits > 0)
  const total = positive.reduce((s, e) => s + e.credits, 0)
  if (!(total > 0)) return []
  const withRaw = positive.map((e) => ({
    model: e.model,
    rawPct: (e.credits / total) * 100,
    speed: e.speed || null,
  }))
  let kept = withRaw.filter((e) => e.rawPct >= MIN_DISPLAY_SHARE_PCT)
  if (!kept.length) kept = withRaw
  const keptSum = kept.reduce((s, e) => s + e.rawPct, 0) || 1
  return kept
    .map((e) => ({
      model: e.model,
      percent: Math.round(((e.rawPct / keptSum) * 100) * 10) / 10,
      speed: e.speed,
    }))
    .sort((a, b) => b.percent - a.percent)
}

function aggregateBreakdownRows(rows) {
  const byModel = new Map()
  let firstActive = null
  let lastActive = null
  let activeDays = 0
  for (const row of rows) {
    const net = netModelsFromDay(row)
    if (!net.length) continue
    activeDays++
    if (!firstActive) firstActive = row.date
    lastActive = row.date
    for (const item of net) {
      const prev = byModel.get(item.model) || { model: item.model, credits: 0, speed: item.speed }
      prev.credits += item.credits
      if (!prev.speed && item.speed) prev.speed = item.speed
      byModel.set(item.model, prev)
    }
  }
  const models = normalizeModelShares([...byModel.values()])
  const range =
    firstActive && lastActive
      ? firstActive === lastActive
        ? firstActive
        : `${firstActive} – ${lastActive}`
      : null
  return { models, range, isFallback: false, activeDays }
}

export function parseBreakdownScopes(json, todayStr = ymd(new Date())) {
  const rows = (Array.isArray(json?.data) ? json.data : [])
    .filter((r) => r && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date))
    .sort((a, b) => a.date.localeCompare(b.date))
  if (!rows.length) {
    return { models: [], modelRange: null, scopes: emptyScopes(), units: json?.units || null }
  }

  // Day scope: prefer today (or UTC-ahead row if already populated). OpenAI's
  // daily aggregation often lags behind today, so fall back to the newest day
  // with real non-ambient usage and mark isFallback = true so the UI shows the
  // exact date instead of silently displaying yesterday as today.
  const todayRows = rows.filter((r) => r.date >= todayStr)
  let dayScope = aggregateBreakdownRows(todayRows)
  if (!dayScope.models.length) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].date >= todayStr) continue
      const candidate = aggregateBreakdownRows([rows[i]])
      if (candidate.models.length) {
        dayScope = { ...candidate, isFallback: true }
        break
      }
    }
  }

  const weekStart = shiftYmd(todayStr, -6)
  const monthStart = shiftYmd(todayStr, -29)
  const weekScope = aggregateBreakdownRows(rows.filter((r) => r.date >= weekStart))
  const monthScope = aggregateBreakdownRows(rows.filter((r) => r.date >= monthStart))
  const allScope = aggregateBreakdownRows(rows)

  return {
    models: dayScope.models,
    modelRange: dayScope.range || rows[rows.length - 1]?.date || null,
    scopes: {
      day: dayScope,
      week: weekScope,
      month: monthScope,
      all: allScope,
    },
    units: json?.units || null,
  }
}

export function parseBreakdown(json, todayStr = ymd(new Date())) {
  return parseBreakdownScopes(json, todayStr)
}

function decodeCacheFile(buf) {
  if (!buf || buf.length < 32) return null
  const keyLen = buf.readUInt32LE(12)
  const keyStart = 24
  const keyEnd = keyStart + keyLen
  if (keyEnd > buf.length) return null
  const key = buf.subarray(keyStart, keyEnd).toString('utf8')
  const eof = buf.indexOf(EOF_MAGIC)
  if (eof <= keyEnd) return null
  const body = buf.subarray(keyEnd, eof)
  let text = null
  try {
    text = zlib.brotliDecompressSync(body).toString('utf8')
  } catch {
    const trimmed = body.toString('utf8').trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) text = trimmed
  }
  if (!text) return null
  try {
    return { key, json: JSON.parse(text) }
  } catch {
    return null
  }
}

async function readCacheEntries() {
  if (!CACHE_DIR) return []
  let names = []
  try {
    names = await fsp.readdir(CACHE_DIR)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('_0')) continue
    const file = path.join(CACHE_DIR, name)
    let st
    try {
      st = await fsp.stat(file)
    } catch {
      continue
    }
    if (!st.isFile() || st.size < 32 || st.size > 12 * 1024 * 1024) continue
    let buf
    try {
      buf = await fsp.readFile(file)
    } catch {
      continue
    }
    const decoded = decodeCacheFile(buf)
    if (!decoded) continue
    out.push({ ...decoded, mtimeMs: st.mtimeMs, file })
  }
  return out
}

function newest(entries, pred) {
  let best = null
  for (const e of entries) {
    if (!pred(e.key)) continue
    if (!best || e.mtimeMs > best.mtimeMs) best = e
  }
  return best
}

function currentModelFromEntries(entries) {
  let best = null
  for (const e of entries) {
    if (!e.key.includes('/backend-api/conversations/')) continue
    const slug = e.json?.default_model_slug
    const updated = Number(e.json?.update_time)
    if (!slug || !Number.isFinite(updated)) continue
    if (!best || updated > best.updated) best = { model: slug, updated, mtimeMs: e.mtimeMs }
  }
  return best
}

export async function readChatgptCache() {
  const entries = await readCacheEntries()
  const usage = newest(entries, (k) => k.includes('/backend-api/wham/usage') && !k.includes('/wham/usage/'))
  const breakdown = newest(entries, (k) => k.includes('/backend-api/wham/usage/daily-token-usage-breakdown'))
  const current = currentModelFromEntries(entries)
  const parsedUsage = usage ? parseUsage(usage.json, usage.mtimeMs) : null
  const parsedModels = breakdown
    ? parseBreakdownScopes(breakdown.json)
    : { models: [], modelRange: null, scopes: emptyScopes() }
  return {
    usage: parsedUsage,
    usageMtimeMs: usage?.mtimeMs || 0,
    models: parsedModels.models,
    modelRange: parsedModels.modelRange,
    scopes: parsedModels.scopes,
    breakdownMtimeMs: breakdown?.mtimeMs || 0,
    currentModel: current?.model || null,
    currentModelAt: current?.updated ? current.updated * 1000 : 0,
  }
}

function loadAccessToken() {
  try {
    const raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'))
    const token = raw?.tokens?.access_token
    const accountId = raw?.tokens?.account_id
    const authMode = typeof raw?.auth_mode === 'string' ? raw.auth_mode : null
    if (typeof token !== 'string' || !token) return null
    return {
      token,
      accountId: typeof accountId === 'string' ? accountId : '',
      accountHash: hashChatgptAccount(accountId),
      authMode,
    }
  } catch {
    return null
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchJsonOnce(url, auth, timeoutMs = FETCH_TIMEOUT_MS) {
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${auth.token}`,
  }
  if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId
  const ctrl = new AbortController()
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort()
      const err = new Error(`ChatGPT usage timeout after ${timeoutMs}ms`)
      err.name = 'AbortError'
      reject(err)
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      (async () => {
        const res = await fetch(url, { headers, signal: ctrl.signal })
        if (!res.ok) {
          const err = new Error(`ChatGPT usage HTTP ${res.status}`)
          err.status = res.status
          throw err
        }
        return await res.json()
      })(),
      timeoutPromise,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function fetchJson(url, auth) {
  let lastErr = null
  for (let attempt = 1; attempt <= FETCH_MAX_ATTEMPTS; attempt++) {
    try {
      return await fetchJsonOnce(url, auth)
    } catch (err) {
      lastErr = err
      const status = Number(err?.status) || 0
      const retryable = !status || status === 429 || status >= 500
      if (!retryable || attempt >= FETCH_MAX_ATTEMPTS) break
      await sleep(attempt === 1 ? 600 : 1500)
    }
  }
  throw lastErr
}

function hasScopeModels(scopes) {
  if (!scopes || typeof scopes !== 'object') return false
  return Object.values(scopes).some((s) => Array.isArray(s?.models) && s.models.length > 0)
}

function applyState(next) {
  const scopes = next.scopes || emptyScopes()
  state = {
    ...emptyState(),
    ...next,
    scopes,
    ok: !!(next.windows?.length || next.models?.length || hasScopeModels(scopes) || next.currentModel),
    tokenCountsAvailable: false,
  }
}

export async function refreshChatgptUsage({ force = false, includeBreakdown = false } = {}) {
  if (inFlight) return inFlight
  const now = Date.now()
  const auth = loadAccessToken()
  const curAccountHash = auth?.accountHash || null
  const prevAccountHash = state.accountHash || null
  const accountChanged = Boolean(state.ok) && curAccountHash !== prevAccountHash
  if (!force && !accountChanged && now < retryAt) return state
  if (!force && !accountChanged && fetchedAt && now - fetchedAt < MIN_FETCH_INTERVAL_MS && state.ok) return state
  inFlight = (async () => {
    const cached = await readChatgptCache()
    // Only reuse prior in-memory live state when the authenticated account
    // identity matches; after an account switch or sign-out, a failed fetch
    // must never relabel the previous account's windows with the new identity.
    const sameAccount =
      Boolean(auth) &&
      (curAccountHash && prevAccountHash
        ? curAccountHash === prevAccountHash
        : !curAccountHash && !prevAccountHash)
    const prevFresh =
      sameAccount && state.ok && state.fetchedAt && now - state.fetchedAt < PRESERVE_STATE_MAX_AGE_MS
    let usage = cached.usage || (prevFresh && state.windows?.length
      ? {
          planType: state.planType,
          windows: state.windows,
          creditsBalance: state.creditsBalance,
          fetchedAt: state.fetchedAt,
        }
      : null)
    let models = cached.models.length ? cached.models : (prevFresh ? state.models : [])
    let modelRange = cached.modelRange || (prevFresh ? state.modelRange : null)
    let scopes = hasScopeModels(cached.scopes) ? cached.scopes : (prevFresh ? state.scopes : emptyScopes())
    let source = cached.usage || cached.models.length ? 'cache' : (prevFresh ? state.source : null)
    const nowDate = new Date()
    const today = ymd(nowDate)
    const utcToday = ymdUtc(nowDate)
    const endDate = utcToday > today ? utcToday : today
    const startDate = shiftYmd(today, -(BREAKDOWN_DAYS - 1))
    const cacheFresh = cached.usageMtimeMs && now - cached.usageMtimeMs < MIN_FETCH_INTERVAL_MS
    const breakdownFresh = !includeBreakdown || cached.modelRange === today
    if (auth && (force || accountChanged || !cacheFresh || !breakdownFresh)) {
      let anyLiveOk = false
      let anyError = null
      // Fetch wham/usage (lightweight real-time OpenAI 5h/weekly quota).
      // Only fetch the 90d model-share breakdown when explicitly requested.
      try {
        const usageJson = await fetchJson(USAGE_URL, auth)
        usage = parseUsage(usageJson, Date.now())
        anyLiveOk = true
      } catch (err) {
        anyError = err
        console.warn('ChatGPT quota usage refresh failed:', err?.message || err)
      }
      if (includeBreakdown) {
        try {
          const breakdownJson = await fetchJson(
            `${BREAKDOWN_URL}?start_date=${startDate}&end_date=${endDate}&group_by=day`,
            auth
          )
          const parsed = parseBreakdownScopes(breakdownJson, today)
          models = parsed.models
          modelRange = parsed.modelRange
          scopes = parsed.scopes
          anyLiveOk = true
        } catch (err) {
          anyError = anyError || err
          console.warn('ChatGPT model breakdown refresh failed:', err?.message || err)
        }
      }
      if (anyLiveOk) {
        source = 'live'
        fetchedAt = Date.now()
        retryAt = anyError ? Date.now() + ERROR_RETRY_MS : 0
      } else if (anyError) {
        retryAt = Date.now() + ERROR_RETRY_MS
      }
    }
    applyState({
      source,
      fetchedAt:
        usage?.fetchedAt ||
        cached.usageMtimeMs ||
        (source === 'live' ? Date.now() : prevFresh ? state.fetchedAt || 0 : 0),
      planType: usage?.planType || (prevFresh ? state.planType : null),
      accountHash: curAccountHash || (prevFresh ? prevAccountHash : null),
      authMode: auth?.authMode || (prevFresh ? state.authMode : null),
      windows: usage?.windows || [],
      models,
      scopes,
      currentModel: cached.currentModel || (prevFresh ? state.currentModel : null),
      modelRange,
      creditsBalance: usage?.creditsBalance ?? null,
    })
    if (source === 'cache') fetchedAt = Date.now()
    return state
  })().finally(() => {
    inFlight = null
  })
  return inFlight
}
