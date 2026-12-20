import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = os.homedir()

export const CONFIG_DIR = path.join(home, '.tokenstats')
// Pre-rename locations, oldest first: AIMon -> TokenStatus -> TokenStats.
const LEGACY_CONFIG_DIRS = [path.join(home, '.tokenstatus'), path.join(home, '.aimonitor')]
// AIMON_CONFIG lets tests / portable installs point at a different config file.
export const CONFIG_FILE = process.env.AIMON_CONFIG || path.join(CONFIG_DIR, 'config.json')

// One-time migration from an old ~/.tokenstatus or ~/.aimonitor folder so existing
// config (extra device roots) and the usage DB carry over after each rename.
function migrateLegacyDir() {
  try {
    if (fs.existsSync(CONFIG_DIR)) return
    const legacyDir = LEGACY_CONFIG_DIRS.find((dir) => fs.existsSync(dir))
    if (!legacyDir) return
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
    for (const name of ['config.json', 'usage.sqlite']) {
      const from = path.join(legacyDir, name)
      const to = path.join(CONFIG_DIR, name)
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.copyFileSync(from, to)
    }
  } catch {
    // best-effort; a fresh config will be created if this fails
  }
}
migrateLegacyDir()

// Cursor's globalStorage dir (holds state.vscdb) lives at a different path per
// OS, unlike the other CLIs' dotfile-style homedir folders.
const CURSOR_STORAGE_DIR =
  process.platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage')
    : process.platform === 'win32'
      ? path.join(home, 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage')
      : path.join(home, '.config', 'Cursor', 'User', 'globalStorage')

// Primary (local) data dirs for each CLI; overridable via env for testing.
const AGY_CLI_ROOT = process.env.AIMON_AGY_ROOT || path.join(home, '.gemini', 'antigravity-cli', 'conversations')
export const AGY_DESKTOP_ROOT =
  process.env.AIMON_AGY_DESKTOP_ROOT || path.join(home, '.gemini', 'antigravity', 'conversations')
const AGY_LOCAL_ROOTS =
  process.env.AIMON_AGY_ROOT && !process.env.AIMON_AGY_DESKTOP_ROOT
    ? [AGY_CLI_ROOT]
    : process.env.AIMON_AGY_DESKTOP_ROOT && !process.env.AIMON_AGY_ROOT
      ? [AGY_DESKTOP_ROOT]
      : [AGY_CLI_ROOT, AGY_DESKTOP_ROOT]

// Codex desktop writes ambient/ephemeral generations only to its log files,
// not to ~/.codex/sessions. AIMON_CODEX_LOG_ROOT="" disables it.
function codexDesktopLogRoot() {
  if (process.env.AIMON_CODEX_LOG_ROOT === '') return null
  if (process.env.AIMON_CODEX_LOG_ROOT) return process.env.AIMON_CODEX_LOG_ROOT
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Logs', 'com.openai.codex')
  }
  if (process.platform === 'win32') {
    try {
      const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
      const packagesDir = path.join(localAppData, 'Packages')
      const pkg = fs.readdirSync(packagesDir).find((name) => /^OpenAI\.Codex_/i.test(name))
      if (pkg) return path.join(packagesDir, pkg, 'LocalCache', 'Local', 'Codex', 'Logs')
    } catch {
      // MSIX package not installed or inaccessible
    }
  }
  return null
}
const CODEX_LOG_ROOT = codexDesktopLogRoot()

const PRIMARY = {
  claude: process.env.AIMON_CLAUDE_ROOT || path.join(home, '.claude', 'projects'),
  codex: process.env.AIMON_CODEX_ROOT || path.join(home, '.codex', 'sessions'),
  gemini: process.env.AIMON_GEMINI_ROOT || path.join(home, '.gemini', 'tmp'),
  agy: process.env.AIMON_AGY_ROOT || (fs.existsSync(AGY_CLI_ROOT) ? AGY_CLI_ROOT : AGY_DESKTOP_ROOT),
  cursor: process.env.AIMON_CURSOR_ROOT || CURSOR_STORAGE_DIR,
}

// Extra roots come from config.extraRoots — typically the same CLI folders
// copied here from OTHER devices, so their usage gets merged into the totals.
function loadExtraRoots() {
  const empty = { claude: [], codex: [], gemini: [], agy: [], cursor: [] }
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    const e = cfg.extraRoots || {}
    const norm = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : [])
    return {
      claude: norm(e.claude),
      codex: norm(e.codex),
      gemini: norm(e.gemini),
      agy: norm(e.agy),
      cursor: norm(e.cursor),
    }
  } catch {
    return empty
  }
}

const extra = loadExtraRoots()

// LiteLLM is a self-hosted proxy with no local footprint at all — usage lives
// only in its admin API — so unlike every other CLI it has no roots/files,
// just a base URL + admin key. As of the multi-provider Settings feature,
// LiteLLM providers are stored in the usage.sqlite DB instead (see db.js's
// litellm_providers table), not config.json. This single-provider config.json
// reader is kept ONLY so migrateLitellm.js can do a one-time import of a
// pre-existing config into the DB on first run after upgrading.
function loadLitellmConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    const l = cfg.litellm || {}
    const baseUrl = typeof l.baseUrl === 'string' ? l.baseUrl.trim().replace(/\/+$/, '') : ''
    const apiKey = typeof l.apiKey === 'string' ? l.apiKey.trim() : ''
    return baseUrl && apiKey ? { baseUrl, apiKey } : null
  } catch {
    return null
  }
}

export const LITELLM_CONFIG = loadLitellmConfig()

// UI language ('en' | 'zh'), persisted in config.json so the native tray menu
// (main process) can read it too. The renderer keeps its own localStorage copy
// for instant switching; setLanguage() below keeps config.json in sync.
export function loadLanguage() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    return cfg.language === 'zh' ? 'zh' : 'en'
  } catch {
    return 'en'
  }
}

export function saveLanguage(lang) {
  const l = lang === 'zh' ? 'zh' : 'en'
  try {
    let cfg = {}
    try {
      cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    } catch {
      // no/invalid file yet — write a fresh one below
    }
    cfg.language = l
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true })
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2))
  } catch {
    // best-effort; ignore if the dir isn't writable
  }
  return l
}

// Auto-launch ("Start at login") preference persisted in config.json so it
// survives installer upgrades and stays in sync between the tray menu and Settings.
// Returns true/false when explicitly configured, or null if not set yet.
export function loadAutoLaunch() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    return typeof cfg.autoLaunch === 'boolean' ? cfg.autoLaunch : null
  } catch {
    return null
  }
}

export function saveAutoLaunch(enabled) {
  const on = Boolean(enabled)
  try {
    let cfg = {}
    try {
      cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
    } catch {
      // no/invalid file yet — write a fresh one below
    }
    cfg.autoLaunch = on
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true })
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2))
  } catch {
    // best-effort; ignore if the dir isn't writable
  }
  return on
}

// Optional user-provided Cursor session cookie/token (WorkosCursorSessionToken)
// in config.json (or AIMON_CURSOR_SESSION). Used as a fallback when state.vscdb
// cannot be decrypted (e.g. macOS, future safe-storage formats, or rejected IDE
// session tokens).
export function loadCursorSession() {
  if (typeof process.env.AIMON_CURSOR_SESSION === 'string') {
    return process.env.AIMON_CURSOR_SESSION.trim()
  }
  try {
    const cfgPath = process.env.AIMON_CONFIG || CONFIG_FILE
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    const raw = cfg?.cursor?.sessionToken
    return typeof raw === 'string' ? raw.trim() : ''
  } catch {
    return ''
  }
}

// Default color for the LiteLLM Settings UI's "add provider" form and for the
// one-time config.json migration — the single canonical source other than the
// (necessarily duplicated) literal copies in App.jsx/Report.jsx/Settings.jsx.
export const LITELLM_DEFAULT_COLOR = '#f59e0b'

// All roots to scan per CLI: local first, then extra dirs from other devices.
export const CLI_ROOTS = {
  claude: [PRIMARY.claude, ...extra.claude],
  codex: [PRIMARY.codex, ...(CODEX_LOG_ROOT ? [CODEX_LOG_ROOT] : []), ...extra.codex],
  gemini: [PRIMARY.gemini, ...extra.gemini],
  agy: [...AGY_LOCAL_ROOTS, ...extra.agy],
  cursor: [PRIMARY.cursor, ...extra.cursor],
}

// The 5 fixed, hardcoded CLIs. LiteLLM providers are NOT listed here — they're
// dynamic, DB-backed pseudo-CLIs (`litellm:<providerId>`) built at runtime by
// store.js from the Settings UI's provider rows, so N of them can exist
// alongside these 5 without any code change per provider.
export const CLI_META = {
  claude: { label: 'Claude Code', color: '#d97757', root: PRIMARY.claude },
  chatgpt: {
    label: 'ChatGPT',
    color: '#10a37f',
    root: process.platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'Codex') : path.join(home, '.codex'),
  },
  codex: { label: 'Codex', color: '#0f8f6f', root: PRIMARY.codex },
  gemini: { label: 'Gemini', color: '#4285f4', root: PRIMARY.gemini },
  agy: { label: 'Antigravity', color: '#a142f4', root: PRIMARY.agy },
  cursor: { label: 'Cursor', color: '#6366f1', root: PRIMARY.cursor },
}

export const CLIS = Object.keys(CLI_META)

// Number of extra (other-device) roots configured, for display.
export const EXTRA_ROOT_COUNT =
  extra.claude.length + extra.codex.length + extra.gemini.length + extra.agy.length + extra.cursor.length

// Create a commented template on first run so users know what to edit.
export function ensureConfigFile() {
  try {
    if (fs.existsSync(CONFIG_FILE)) return CONFIG_FILE
    fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true })
    const template = {
      _comment:
        'Merge usage from OTHER devices: copy that device\'s CLI data folder here, ' +
        'then list the path under the matching CLI below. Restart TokenStats after editing.',
      _examples: {
        codex: 'D:/from-laptop/.codex/sessions',
        gemini: 'D:/from-laptop/.gemini/tmp',
        claude: 'D:/from-laptop/.claude/projects',
        agy: 'D:/from-laptop/.gemini/antigravity-cli/conversations',
        cursor: 'D:/from-laptop/AppData/Roaming/Cursor/User/globalStorage',
      },
      extraRoots: { claude: [], codex: [], gemini: [], agy: [], cursor: [] },
      _litellmComment:
        'Optional: track usage from a self-hosted LiteLLM proxy via its admin API. ' +
        'Leave apiKey empty to disable. apiKey is an admin/management key, not a per-user key.',
      litellm: { baseUrl: '', apiKey: '' },
    }
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(template, null, 2))
  } catch {
    // best-effort; ignore if the dir isn't writable
  }
  return CONFIG_FILE
}
