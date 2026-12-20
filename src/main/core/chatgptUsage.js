import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

// ChatGPT desktop (ChatGPT.app, bundle com.openai.codex) keeps Work/Codex
// quota and per-model usage on the ChatGPT account, not in ~/.codex/sessions.
// The Codex CLI card still reads local rollout/ephemeral token logs. Those
// two streams diverge: a ChatGPT thread can run gpt-6.3-astra-wm while the
// only local token line is an ambient gpt-6-luna suggestion.
//
// This module reads what the logged-in app already cached under
// ~/Library/Caches/Codex, and refreshes the same account endpoints the app
// calls, using the access token already stored in ~/.codex/auth.json.
// Tokens are never logged or written anywhere else.

const home = os.homedir()
// On macOS, SimpleCache (*_0 entries) can be decoded directly; Windows Codex
// uses Chromium's Blockfile cache (data_0..3 + f_*), which is not parsed here
// so Windows relies on the live backend API using ~/.codex/auth.json.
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

let state = emptyState()
let fetchedAt = 0
let retryAt = 0
let inFlight = null

function emptyState() {
  return {
    ok: false,
    source: null,
    fetchedAt: 0,
    planType: null,
    windows: [],
    models: [],
    currentModel: null,
    modelRange: null,
    creditsBalance: null,
  }
}

export function chatgptUsageState() {
  return state
}

export function chatgptResetWindows() {
  const now = Date.now()
  return (state.windows || []).filter((w) => w.resetsAt == null || w.resetsAt > now)
}

export function chatgptSnapshot() {
  return {
    ok: !!state.ok,
    source: state.source,
    fetchedAt: state.fetchedAt || 0,
    planType: state.planType,
    currentModel: state.currentModel,
    modelRange: state.modelRange,
    models: state.models || [],
    creditsBalance: state.creditsBalance,
  }
}

function windowLabel(seconds) {
  if (seconds === 18000) return '5h'
  if (seconds === 604800) return 'weekly'
  if (seconds > 0 && seconds % 86400 === 0) return `${seconds / 86400}d`
  if (seconds > 0 && seconds % 3600 === 0) return `${seconds / 3600}h`
  return 'quota'
}

function parseUsage(json, fetchedAtMs) {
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

function modelsFromDay(day) {
  return (day?.models || [])
    .map((m) => ({
      model: m.model,
      percent: Number(m.credits) || 0,
      speed: m.speed || null,
    }))
    .filter((m) => m.model && m.percent > 0)
    .sort((a, b) => b.percent - a.percent)
}

function parseBreakdown(json) {
  const rows = Array.isArray(json?.data) ? json.data : []
  if (!rows.length) return { models: [], modelRange: null }
  // Today's bucket often stays at 0 until the account report catches up.
  // Show the newest day that actually has a model share.
  for (let i = rows.length - 1; i >= 0; i--) {
    const models = modelsFromDay(rows[i])
    if (models.length) {
      return { models, modelRange: rows[i].date || null, units: json?.units || null }
    }
  }
  return { models: [], modelRange: rows[rows.length - 1]?.date || null, units: json?.units || null }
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
  const parsedModels = breakdown ? parseBreakdown(breakdown.json) : { models: [], modelRange: null }
  return {
    usage: parsedUsage,
    usageMtimeMs: usage?.mtimeMs || 0,
    models: parsedModels.models,
    modelRange: parsedModels.modelRange,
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
    if (typeof token !== 'string' || !token) return null
    return { token, accountId: typeof accountId === 'string' ? accountId : '' }
  } catch {
    return null
  }
}

async function fetchJson(url, auth) {
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${auth.token}`,
  }
  if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId
  const res = await fetch(url, { headers })
  if (!res.ok) {
    const err = new Error(`ChatGPT usage HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

function applyState(next) {
  state = { ...emptyState(), ...next, ok: !!(next.windows?.length || next.models?.length || next.currentModel) }
}

export async function refreshChatgptUsage({ force = false } = {}) {
  if (inFlight) return inFlight
  const now = Date.now()
  if (!force && now < retryAt) return state
  if (!force && fetchedAt && now - fetchedAt < MIN_FETCH_INTERVAL_MS && state.ok) return state
  inFlight = (async () => {
    const cached = await readChatgptCache()
    let usage = cached.usage
    let models = cached.models
    let modelRange = cached.modelRange
    let source = cached.usage || cached.models.length ? 'cache' : null
    const auth = loadAccessToken()
    const today = ymd(new Date())
    const cacheFresh = cached.usageMtimeMs && now - cached.usageMtimeMs < MIN_FETCH_INTERVAL_MS
    const breakdownFresh = cached.modelRange === today
    if (auth && (force || !cacheFresh || !breakdownFresh)) {
      try {
        const start = new Date()
        start.setDate(start.getDate() - 6)
        const [usageJson, breakdownJson] = await Promise.all([
          fetchJson(USAGE_URL, auth),
          fetchJson(`${BREAKDOWN_URL}?start_date=${ymd(start)}&end_date=${today}&group_by=day`, auth),
        ])
        usage = parseUsage(usageJson, Date.now())
        const parsed = parseBreakdown(breakdownJson)
        models = parsed.models
        modelRange = parsed.modelRange
        source = 'live'
        fetchedAt = Date.now()
        retryAt = 0
      } catch (err) {
        retryAt = Date.now() + ERROR_RETRY_MS
        console.warn('ChatGPT usage refresh failed; keeping cache:', err?.message || err)
      }
    }
    applyState({
      source,
      fetchedAt: usage?.fetchedAt || cached.usageMtimeMs || Date.now(),
      planType: usage?.planType || null,
      windows: usage?.windows || [],
      models,
      currentModel: cached.currentModel,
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
