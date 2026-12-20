// Regression tests for ChatGPT usage normalization, retry/state preservation,
// OpenAI shared quota reconciliation, and cross-device cloud sync accuracy.
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tokenstats-chatgpt-sync-'))
const authPath = path.join(tmp, 'auth.json')
await fsp.writeFile(
  authPath,
  JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: 'test-token-never-logged', account_id: 'acct-secret-12345' },
  })
)
process.env.AIMON_CHATGPT_AUTH = authPath
process.env.AIMON_CHATGPT_CACHE = path.join(tmp, 'no-cache')

const {
  parseBreakdownScopes,
  refreshChatgptUsage,
  chatgptSnapshot,
  chatgptResetWindows,
  hashChatgptAccount,
} = await import('../src/main/core/chatgptUsage.js')
const {
  mergeFresherLiveWindows,
  reconcileOpenAiQuotaWindows,
  pickFresherChatgptSnapshot,
  foldChatgptLiveIntoCodex,
  hydrateResetWindowUsage,
  planRecordIndex,
} = await import('../src/main/core/subscriptions.js')
const { buildStatusSnapshot } = await import('../src/main/core/cloudSync.js')
const { UsageDb } = await import('../src/main/core/db.js')

// 1. Peak-day scaling & multi-scope normalization + ambient subtraction
const breakdown7d = {
  units: 'percent',
  group_by: 'day',
  data: [
    {
      date: '2026-12-14',
      models: [
        { model: 'gpt-6.3-astra', speed: 'standard', credits: 29.4096 },
        { model: 'gpt-5.6-terra', speed: 'standard', credits: 0.6054 },
        { model: 'gpt-6-luna', speed: 'standard', credits: 0.0117 },
      ],
      attribution: [
        { thread_source: 'ambient_suggestions', turn_trigger: 'ambient_suggestions', model: 'gpt-6-luna', value: 0.011 },
        { thread_source: 'ambient_suggestion_safety', turn_trigger: 'ambient_suggestion_safety', model: 'gpt-6-luna', value: 0.0007 },
      ],
    },
    {
      date: '2026-12-18',
      models: [
        { model: 'gpt-5.6-terra', speed: 'standard', credits: 0.9671 },
        { model: 'gpt-6-luna', speed: 'standard', credits: 0.0036 },
      ],
      attribution: [
        { thread_source: 'ambient_suggestions', turn_trigger: 'ambient_suggestions', model: 'gpt-6-luna', value: 0.0036 },
      ],
    },
    {
      date: '2026-12-19',
      models: [
        { model: 'gpt-6.3-astra', speed: 'standard', credits: 98.9186 },
        { model: 'gpt-5.6-terra', speed: 'standard', credits: 1.0752 },
        { model: 'gpt-6-luna', speed: 'standard', credits: 0.0062 },
      ],
      attribution: [
        { thread_source: 'ambient_suggestions', turn_trigger: 'ambient_suggestions', model: 'gpt-6-luna', value: 0.0028 },
      ],
    },
    {
      date: '2026-12-20',
      models: [
        { model: 'gpt-6.3-astra', speed: 'standard', credits: 0 },
        { model: 'gpt-5.6-terra', speed: 'standard', credits: 0 },
      ],
    },
  ],
}

// 30d response scales every day by 0.9008 relative to a heavier earlier peak day
const scale = 0.9008
const breakdown30d = {
  units: 'percent',
  group_by: 'day',
  data: [
    {
      date: '2026-11-25',
      models: [{ model: 'gpt-6.2-sol', speed: 'standard', credits: 100 }],
    },
    ...breakdown7d.data.map((row) => ({
      ...row,
      models: row.models.map((m) => ({ ...m, credits: m.credits * scale })),
      attribution: (row.attribution || []).map((a) => ({ ...a, value: a.value * scale })),
    })),
  ],
}

const p7 = parseBreakdownScopes(breakdown7d, '2026-12-20')
const p30 = parseBreakdownScopes(breakdown30d, '2026-12-20')

// Day falls back to 2026-12-19 with isFallback = true and identical shares across 7d and 30d
assert.equal(p7.scopes.day.isFallback, true)
assert.equal(p7.scopes.day.range, '2026-12-19')
assert.deepEqual(p7.scopes.day.models, p30.scopes.day.models)
assert.equal(p7.scopes.day.models.length, 2, '0.003% ambient dust should be excluded')
assert.equal(p7.scopes.day.models[0].model, 'gpt-6.3-astra')
assert.equal(p7.scopes.day.models[0].percent, 98.9)
assert.equal(p7.scopes.day.models[1].model, 'gpt-5.6-terra')
assert.equal(p7.scopes.day.models[1].percent, 1.1)

// Non-peak day (2026-12-18, sum=0.97) normalizes to 100% instead of showing 1%
const nonPeakOnly = parseBreakdownScopes({ data: [breakdown7d.data[1], breakdown7d.data[3]] }, '2026-12-20')
assert.equal(nonPeakOnly.scopes.day.range, '2026-12-18')
assert.deepEqual(nonPeakOnly.scopes.day.models, [{ model: 'gpt-5.6-terra', percent: 100, speed: 'standard' }])

// Week aggregates 12-14..12-19 and differs from single day and month
assert.equal(p30.scopes.week.range, '2026-12-14 – 2026-12-19')
assert.equal(p30.scopes.week.models[0].model, 'gpt-6.3-astra')
assert.equal(p30.scopes.week.models[1].model, 'gpt-5.6-terra')
assert.ok(p30.scopes.week.models[1].percent > 1.5, 'week share should include 12-14..12-18 terra usage')
assert.equal(p30.scopes.month.range, '2026-11-25 – 2026-12-19')
assert.ok(p30.scopes.month.models.some((m) => m.model === 'gpt-6.2-sol'), 'month scope includes 11-25 model')

// Today with real usage sets isFallback = false
const todayActive = parseBreakdownScopes(
  {
    data: [
      { date: '2026-12-19', models: [{ model: 'gpt-5.6-terra', credits: 100 }] },
      { date: '2026-12-20', models: [{ model: 'gpt-6.3-astra', credits: 20 }] },
    ],
  },
  '2026-12-20'
)
assert.equal(todayActive.scopes.day.isFallback, false)
assert.equal(todayActive.scopes.day.range, '2026-12-20')
assert.equal(todayActive.scopes.day.models[0].percent, 100)

// 2. Shared OpenAI quota reconciliation (chatgpt vs codex)
const now = Date.now()
const reset5h = now + 3 * 3600 * 1000
const resetWk = now + 5 * 86400 * 1000
const staleCodex = [
  { label: '5h', windowMinutes: 300, usedPercent: 12, remainingPercent: 88, resetsAt: reset5h, observedAt: now - 2 * 3600000 },
  { label: 'weekly', windowMinutes: 10080, usedPercent: 18, remainingPercent: 82, resetsAt: resetWk, observedAt: now - 2 * 3600000 },
]
const liveChatgpt = [
  { label: '5h', windowMinutes: 300, usedPercent: 52, remainingPercent: 48, resetsAt: reset5h, observedAt: now },
  { label: 'weekly', windowMinutes: 10080, usedPercent: 24, remainingPercent: 76, resetsAt: resetWk, observedAt: now },
]
const rec1 = reconcileOpenAiQuotaWindows(liveChatgpt, staleCodex, { sharedAccount: true, now })
assert.equal(rec1.codex[0].remainingPercent, 48, 'fresher wham/usage should update stale codex rollout')
assert.equal(rec1.chatgpt[0].remainingPercent, 48)

const newerCodex = [
  { label: '5h', windowMinutes: 300, usedPercent: 60, remainingPercent: 40, resetsAt: reset5h, observedAt: now + 120000 },
]
const rec2 = reconcileOpenAiQuotaWindows(liveChatgpt, newerCodex, { sharedAccount: true, now })
assert.equal(rec2.chatgpt[0].remainingPercent, 40, 'newer codex rollout should update older wham/usage cache')
assert.equal(rec2.codex[0].remainingPercent, 40)

// Non-shared API-key-only codex user must not fabricate chatgpt windows
const rec3 = reconcileOpenAiQuotaWindows([], staleCodex, { sharedAccount: false, now })
assert.equal(rec3.chatgpt.length, 0)
assert.equal(rec3.codex.length, 2)

// 3. Cross-device status sync: live wham/usage feeds ChatGPT Plus (codex)
//    without emitting a duplicate live:chatgpt card, and legacy MacBook
//    live:chatgpt entries fold cleanly into ChatGPT Plus by observedAt.
const db = await new UsageDb({ dbPath: path.join(tmp, 'test.sqlite') }).open()
db.upsertSubscription({
  id: 'sub-plus',
  name: 'ChatGPT Plus',
  monthlyUsd: 20,
  startDate: '2026-10-23',
  active: true,
  bindings: [{ cli: 'codex' }],
  resetPeriods: ['5h', 'weekly'],
})
const fakeStore = { dedupedRecords: () => [] }
const statusWin = buildStatusSnapshot({
  db,
  store: fakeStore,
  liveByCli: { chatgpt: [], codex: liveChatgpt },
  chatgpt: {
    ok: true,
    source: 'live',
    fetchedAt: now,
    planType: 'plus',
    accountHash: hashChatgptAccount('acct-secret-12345'),
    currentModel: null,
    modelRange: null,
    models: [],
    tokenCountsAvailable: false,
  },
  appVersion: '0.2.58',
})
assert.equal(statusWin.chatgpt, undefined, 'codex-backed sync should not bloat status with unused chatgpt breakdown')
assert.equal(statusWin.resets.some((r) => r.id === 'live:chatgpt'), false, 'should not emit duplicate live:chatgpt alongside ChatGPT Plus')
assert.ok(!JSON.stringify(statusWin).includes('acct-secret-12345'), 'raw account id must never be synced')
assert.equal(statusWin.resets.find((r) => r.id === 'sub-plus').windows[0].observedAt, now)
assert.equal(statusWin.cliMeta.codex.accountId, hashChatgptAccount('acct-secret-12345'))

// Simulate legacy MacBook syncing slightly later with OLDER observedAt in live:chatgpt
const statusMacStale = {
  generatedAt: now + 10000,
  cliMeta: { chatgpt: { label: 'ChatGPT', color: '#10a37f' } },
  resets: [
    {
      id: 'sub-plus',
      planName: 'ChatGPT Plus',
      monthlyUsd: 20,
      clis: ['codex'],
      windows: [],
    },
    {
      id: 'live:chatgpt',
      planName: 'ChatGPT',
      monthlyUsd: 0,
      clis: ['chatgpt'],
      windows: [
        { label: '5小时', period: '5h', remainingPct: 100, endMs: reset5h + 60000, observedAt: now - 3600000 },
        { label: '每周', period: 'weekly', remainingPct: 89, endMs: resetWk, observedAt: now - 3600000 },
      ],
    },
  ],
  plans: [],
}
db.saveCloudAccountSync({
  currentKeyId: 'dev-win',
  devices: [
    { id: 'dev-win', name: 'CDH-3090', isCurrent: true, lastSyncAt: now },
    { id: 'dev-mac', name: 'MacBook', isCurrent: false, lastSyncAt: now + 10000 },
    { id: 'dev-mini', name: 'Mac mini', isCurrent: false, lastSyncAt: now - 60000 },
  ],
  snapshots: [
    { keyId: 'dev-win', status: statusWin, updatedAt: now },
    { keyId: 'dev-mac', status: statusMacStale, updatedAt: now + 10000 },
    { keyId: 'dev-mini', status: { generatedAt: now - 60000, cliMeta: {}, resets: [], plans: [] }, updatedAt: now - 60000 },
  ],
  hours: [],
})

const accOverview = db.cloudOverview('account', now + 20000)
assert.equal(accOverview.cloudResets.some((r) => r.id === 'live:chatgpt'), false, 'legacy live:chatgpt must fold into ChatGPT Plus in account view')
const accPlus = accOverview.cloudResets.find((r) => r.id === 'sub-plus')
assert.equal(accPlus.windows[0].remainingPercent, 48, 'fresher observedAt (Windows 48%) must beat MacBook stale live:chatgpt (100%)')
assert.equal(accPlus.windows[1].remainingPercent, 76)

// On MacBook single-device view where codex windows are empty, folding promotes MacBook's own live:chatgpt into ChatGPT Plus
const macOverview = db.cloudOverview('dev-mac', now + 20000)
const macFolded = foldChatgptLiveIntoCodex(macOverview.cloudResets, { now: now + 20000 })
assert.equal(macFolded.some((r) => r.id === 'live:chatgpt'), false)
assert.equal(macFolded.find((r) => r.id === 'sub-plus').windows[0].remainingPercent, 100)

// Pure ChatGPT-only view (no codex entry at all) keeps live:chatgpt fallback intact
const chatgptOnly = foldChatgptLiveIntoCodex([
  { id: 'live:chatgpt', name: 'ChatGPT', monthlyUsd: 0, bindings: [{ cli: 'chatgpt' }], windows: liveChatgpt },
], { now })
assert.equal(chatgptOnly.length, 1)
assert.equal(chatgptOnly[0].id, 'live:chatgpt')

// Explicit zero-cost user subscription bound to chatgpt must NOT be misclassified as synthetic
const explicitZeroSub = foldChatgptLiveIntoCodex([
  { id: 'sub-codex', name: 'Codex Plan', monthlyUsd: 20, bindings: [{ cli: 'codex' }], windows: [] },
  { id: 'sub-free-cg', name: 'ChatGPT Free', monthlyUsd: 0, bindings: [{ cli: 'chatgpt' }], windows: liveChatgpt },
], { now })
assert.equal(explicitZeroSub.length, 2, 'explicit $0 chatgpt subscription must be preserved alongside codex')
assert.equal(explicitZeroSub.some((e) => e.id === 'sub-free-cg'), true)

const miniOverview = db.cloudOverview('dev-mini', now + 20000)
assert.equal(miniOverview.chatgpt, null, 'remote device without chatgpt status must not inherit another device')

// 4. Lightweight default refresh skips breakdown, retries transient failure,
//    and preserves previous good state on later outage.
const origFetch = globalThis.fetch
let usageCalls = 0
let breakdownCalls = 0
try {
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/wham/usage/daily-token-usage-breakdown')) {
      breakdownCalls++
      return { ok: true, status: 200, json: async () => breakdown30d }
    }
    if (u.includes('/wham/usage')) {
      usageCalls++
      if (usageCalls === 1) throw new Error('net::ERR_CONNECTION_CLOSED')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan_type: 'plus',
          rate_limit: {
            primary_window: { used_percent: 52, limit_window_seconds: 18000, reset_at: Math.floor(reset5h / 1000) },
            secondary_window: { used_percent: 24, limit_window_seconds: 604800, reset_at: Math.floor(resetWk / 1000) },
          },
          credits: { balance: '0' },
        }),
      }
    }
    throw new Error('unexpected url: ' + u)
  }
  await refreshChatgptUsage({ force: true })
  assert.equal(usageCalls, 2, 'should retry cold-start ERR_CONNECTION_CLOSED once and succeed')
  assert.equal(breakdownCalls, 0, 'default lightweight quota refresh should not fetch breakdown')
  assert.equal(chatgptSnapshot().ok, true)
  assert.equal(chatgptResetWindows().length, 2)
  assert.equal(chatgptResetWindows()[0].remainingPercent, 48)
  assert.ok(chatgptResetWindows()[0].observedAt > 0)

  // Explicit includeBreakdown still populates normalized scopes when requested
  await refreshChatgptUsage({ force: true, includeBreakdown: true })
  assert.equal(breakdownCalls, 1)
  assert.equal(chatgptSnapshot().scopes.month.models.length > 0, true)

  // Later total network outage for the SAME account must preserve previous good state
  globalThis.fetch = async () => {
    throw new Error('offline')
  }
  await refreshChatgptUsage({ force: true })
  assert.equal(chatgptSnapshot().ok, true, 'transient outage for same account must preserve previous good state')
  assert.equal(chatgptResetWindows().length, 2)
  assert.equal(chatgptSnapshot().scopes.month.models.length > 0, true)

  // Switching auth.json to a DIFFERENT account that fails (HTTP 401) must NOT
  // preserve Account A's windows or relabel them under Account B's accountHash.
  await fsp.writeFile(
    authPath,
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'account-b-token', account_id: 'acct-other-99999' },
    })
  )
  globalThis.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) })
  await refreshChatgptUsage({ force: false })
  assert.equal(chatgptSnapshot().ok, false, 'account switch + 401 must not preserve previous account state')
  assert.equal(chatgptResetWindows().length, 0, 'account switch + 401 must clear previous account windows')
  assert.equal(chatgptSnapshot().planType, null)
  assert.equal(chatgptSnapshot().accountHash, hashChatgptAccount('acct-other-99999'))
} finally {
  globalThis.fetch = origFetch
  await fsp.rm(tmp, { recursive: true, force: true })
}

// 5. pickFresherChatgptSnapshot prefers ok+models and newer fetchedAt
const freshSnap = pickFresherChatgptSnapshot(
  { ok: false, models: [], fetchedAt: 200 },
  { ok: true, models: [{ model: 'gpt-6.3-astra', percent: 100 }], fetchedAt: 100 }
)
assert.equal(freshSnap.ok, true)

// 6. mergeFresherLiveWindows prefers lower remaining% within 60s on same cycle
const mergedTie = mergeFresherLiveWindows(
  [{ period: '5h', periodMs: 18000000, end: reset5h, remainingPercent: 52, observedAt: now }],
  [{ period: '5h', periodMs: 18000000, end: reset5h + 20000, remainingPercent: 48, observedAt: now - 10000 }],
  { now }
)
assert.equal(mergedTie[0].remainingPercent, 48)

// 7. hydrateResetWindowUsage recomputes account-wide tokens/cost after a
//    fresher remote window wins (never replacing 300 account tokens with a
//    single remote device's 100 tokens).
const acctSubs = [
  {
    id: 'sub-acct-plus',
    name: 'ChatGPT Plus',
    monthlyUsd: 20,
    startDate: '2026-10-01',
    active: true,
    bindings: [{ cli: 'codex' }],
    resetPeriods: ['5h'],
  },
]
const winStart = reset5h - 5 * 3600 * 1000
const acctRecords = [
  { cli: 'codex', model: 'gpt-6.3-astra', ts: now - 20 * 60000, input: 150, output: 50, cacheRead: 0, cacheCreate: 0, total: 200, cost: 2.0, turns: 2 },
  { cli: 'codex', model: 'gpt-6.3-astra', ts: now - 10 * 60000, input: 80, output: 20, cacheRead: 0, cacheCreate: 0, total: 100, cost: 1.0, turns: 1 },
]
const acctIdx = planRecordIndex(acctSubs, acctRecords, now)
const localWin = {
  period: '5h',
  source: 'live',
  open: true,
  start: winStart,
  end: reset5h,
  periodMs: 5 * 3600 * 1000,
  remainingPercent: 80,
  usedPercent: 20,
  observedAt: now - 600000,
  tokens: 300,
  cost: 3.0,
  turns: 3,
}
const remoteFresherWin = {
  period: '5h',
  source: 'live',
  open: true,
  startMs: winStart,
  end: reset5h,
  endMs: reset5h,
  periodMs: 5 * 3600 * 1000,
  remainingPercent: 48,
  usedPercent: 52,
  observedAt: now,
  tokens: 100,
  cost: 1.0,
  turns: 1,
}
const winningWindows = mergeFresherLiveWindows([localWin], [remoteFresherWin], { preferAOnTie: true, now })
assert.equal(winningWindows[0].remainingPercent, 48)
assert.equal(winningWindows[0].tokens, 100, 'raw remote window carries single-device count before hydration')
const hydrated = hydrateResetWindowUsage(
  [{ id: 'sub-acct-plus', bindings: [{ cli: 'codex' }], windows: winningWindows }],
  acctIdx,
  now
)
assert.equal(hydrated[0].windows[0].remainingPercent, 48, 'hydrated window keeps fresher remote remaining%')
assert.equal(hydrated[0].windows[0].tokens, 300, 'hydrated window restores account-wide token total')
assert.equal(hydrated[0].windows[0].cost, 3.0, 'hydrated window restores account-wide cost')
assert.equal(hydrated[0].windows[0].turns, 3, 'hydrated window restores account-wide turns')

console.log('chatgpt sync & accuracy checks: ok')
