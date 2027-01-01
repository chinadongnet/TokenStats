import React, { useEffect, useState } from 'react'
import { fmtCount, t, useLang, LANGS } from './i18n.js'

// Mirrors paths.js's LITELLM_DEFAULT_COLOR / parsers/litellm.js's DEFAULT_SYNC_MINUTES —
// the renderer can't import from the main process, so these literals stay in sync by hand.
const DEFAULT_COLOR = '#f59e0b'
const DEFAULT_SYNC_MINUTES = 60

// The 5 fixed built-in CLIs a subscription can bind to (mirrors Report.jsx's FIXED_CLI).
const FIXED_SOURCES = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'agy', label: 'Antigravity' },
  { id: 'cursor', label: 'Cursor' },
]

// Quick-add templates for the common plans; Mimo binds to a LiteLLM provider
// (picked by the user, with a key-alias + model filter) so it has no preset clis.
const SUB_PRESETS = [
  { key: 'claude', name: 'Claude', clis: ['claude'] },
  { key: 'chatgpt', name: 'ChatGPT', clis: ['codex'] },
  { key: 'google', name: 'Google AI', clis: ['gemini', 'agy'] },
  { key: 'cursor', name: 'Cursor', clis: ['cursor'] },
  { key: 'mimo', name: 'Mimo Token Plan', clis: [] },
]

const emptyDraft = () => ({
  id: null,
  name: '',
  baseUrl: '',
  apiKey: '',
  color: DEFAULT_COLOR,
  syncMinutes: DEFAULT_SYNC_MINUTES,
  enabled: true,
})

const todayIso = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Mirrors core/subscriptions.js's RESET_PERIODS — the renderer can't import from
// the main process, so these stay in sync by hand. A plan takes any SUBSET: Claude
// caps 5h + weekly, Cursor/Mimo only have a monthly allowance.
// `anchor` mirrors core/subscriptions.js's ANCHORED_PERIODS: 5h is rolling (its
// start is decided by usage, nothing to configure), weekly/monthly are pinned to
// a user-set date — weekly with a time of day, monthly by day-of-month.
const RESET_OPTIONS = [
  { value: '5h', labelKey: 'set.reset5h', hintKey: 'set.hintRolling' },
  { value: 'weekly', labelKey: 'set.resetWeekly', hintKey: 'set.hintFixedTime', anchor: 'datetime-local', anchorLabelKey: 'set.weeklyResetsAt' },
  { value: 'monthly', labelKey: 'set.resetMonthly', hintKey: 'set.hintFixedDay', anchor: 'date', anchorLabelKey: 'set.monthlyResetsOn' },
]
const resetLabel = (v) => { const o = RESET_OPTIONS.find((o) => o.value === v); return o ? t(o.labelKey) : v }
// A `datetime-local` input needs 'YYYY-MM-DDTHH:mm'; a bare start date has no time.
const defaultAnchor = (period, startDate) =>
  period === 'weekly' ? `${startDate}T00:00` : startDate

const emptySubDraft = () => ({
  id: null,
  groupId: null,
  name: '',
  monthlyUsd: '',
  startDate: todayIso(),
  active: true,
  endDate: '',
  bindings: [],
  resetPeriods: [],
  resetAnchors: {},
})

const compact = (n) => fmtCount(n)
const usd = (n) => (Number(n) || 0).toFixed(2)
const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

function CurrentCycleCompare({ cycle }) {
  if (!cycle) return null
  const fee = Number(cycle.fee) || 0
  const cost = Number(cycle.cost) || 0
  const max = Math.max(fee, cost, 1e-9)
  const ratio = fee > 0 ? Math.round((100 * cost) / fee) : null
  const tone = ratio != null && ratio >= 100 ? 'good' : 'pending'
  const bar = (value, className) => (
    <span className="sub-cycle-track">
      <i className={className} style={{ width: `${(100 * value) / max}%` }} />
    </span>
  )

  return (
    <div className="sub-cycle-card">
      <div className="sub-cycle-head">
        <b>{t('set.currentCycle')}</b>
        <span>{shortDate(cycle.start)} – {shortDate(cycle.end - 1)}</span>
      </div>
      <div className="sub-cycle-row">
        <span>{t('set.subscriptionFee')}</span>
        {bar(fee, 'fee')}
        <b>${usd(fee)}</b>
      </div>
      <div className="sub-cycle-row">
        <span>{t('set.tokenUsageCost')}</span>
        {bar(cost, 'worth')}
        <b>${usd(cost)}</b>
      </div>
      <div className="sub-cycle-foot">
        <span>{t('set.cycleTokens', { tokens: compact(cycle.tokens) })}</span>
        <strong className={tone}>
          {ratio == null ? t('set.noFeeRatio') : t('set.cycleValueRatio', { ratio })}
        </strong>
      </div>
    </div>
  )
}

export default function Settings() {
  const { lang, setLang } = useLang() // re-render on language switch
  const [providers, setProviders] = useState(null) // null = loading
  const [editingId, setEditingId] = useState(null) // null | 'new' | providerId
  const [draft, setDraft] = useState(emptyDraft())
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null) // {ok, count} | {ok:false, error}
  const [expanded, setExpanded] = useState(null) // providerId whose model list is shown
  const [modelsByProvider, setModelsByProvider] = useState({}) // id -> {loading, error, rows}

  // Auto-launch (start at login) state
  const [autoLaunch, setAutoLaunch] = useState(null) // null = loading; else boolean
  const [autoLaunchBusy, setAutoLaunchBusy] = useState(false)

  // Antigravity (agy) live-quota integration state
  const [agy, setAgy] = useState(null) // null = loading; else getAgyQuotaState()
  const [agyBusy, setAgyBusy] = useState(false)
  const [agyError, setAgyError] = useState('')

  // subscription plans
  const [subs, setSubs] = useState(null) // null = loading
  const [subStats, setSubStats] = useState({}) // id -> stats
  const [subEditing, setSubEditing] = useState(null) // null | 'new' | subId
  const [subGroups, setSubGroups] = useState([])
  const [mergeSelected, setMergeSelected] = useState([])
  const [mergeTarget, setMergeTarget] = useState('')
  const [subError, setSubError] = useState('')
  const [subDraft, setSubDraft] = useState(emptySubDraft())
  const [subSaving, setSubSaving] = useState(false)

  async function load() {
    const rows = await window.api.litellmListProviders()
    setProviders(rows)
  }
  useEffect(() => { load() }, [])

  async function loadSubs() {
    const [rows, stats] = await Promise.all([window.api.subsList(), window.api.subsStats()])
    setSubs(rows)
    setSubGroups(stats || [])
    setSubStats(Object.fromEntries((stats || []).flatMap((s) => s.periods || [s]).map((s) => [s.id, s])))
  }
  useEffect(() => { loadSubs() }, [])
  useEffect(() => window.api.onReportUpdated(() => loadSubs()), [])

  async function loadAutoLaunch() {
    if (!window.api.autoLaunchGet) return
    try {
      const res = await window.api.autoLaunchGet()
      setAutoLaunch(!!res?.enabled)
    } catch {
      setAutoLaunch(false)
    }
  }
  useEffect(() => { loadAutoLaunch() }, [])
  useEffect(() => window.api.onReportUpdated(() => loadAutoLaunch()), [])

  async function toggleAutoLaunch(on) {
    setAutoLaunchBusy(true)
    try {
      const res = await window.api.autoLaunchSet(on)
      setAutoLaunch(!!res?.enabled)
    } finally {
      setAutoLaunchBusy(false)
    }
  }

  useEffect(() => { window.api.agyGetState().then(setAgy) }, [])
  async function toggleAgy(on) {
    setAgyBusy(true)
    setAgyError('')
    try {
      const res = await window.api.agySetEnabled(on)
      if (res && res.ok === false) {
        setAgyError(t('set.agyErr.' + res.reason))
      }
      // enable/disable returns the fresh state (minus the leading ok flag)
      setAgy(res && res.agyFound !== undefined ? res : await window.api.agyGetState())
    } finally {
      setAgyBusy(false)
    }
  }

  function startAdd() {
    setDraft(emptyDraft())
    setTestResult(null)
    setEditingId('new')
  }
  function startEdit(p) {
    setDraft({ id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: p.apiKey, color: p.color, syncMinutes: p.syncMinutes, enabled: p.enabled })
    setTestResult(null)
    setEditingId(p.id)
  }
  function cancelEdit() {
    setEditingId(null)
    setTestResult(null)
  }

  async function saveDraft() {
    if (!draft.name.trim() || !draft.baseUrl.trim() || !draft.apiKey.trim()) return
    setSaving(true)
    try {
      const saved = await window.api.litellmSaveProvider({
        id: draft.id || undefined,
        name: draft.name.trim(),
        baseUrl: draft.baseUrl.trim().replace(/\/+$/, ''),
        apiKey: draft.apiKey.trim(),
        color: draft.color,
        syncMinutes: Number(draft.syncMinutes) > 0 ? Number(draft.syncMinutes) : DEFAULT_SYNC_MINUTES,
        enabled: draft.enabled,
      })
      await load()
      setEditingId(null)
      if (saved) {
        setExpanded(saved.id)
        loadModels(saved)
      }
    } finally {
      setSaving(false)
    }
  }

  async function deleteProvider(p) {
    if (!window.confirm(t('set.deleteProviderConfirm', { name: p.name }))) return
    await window.api.litellmDeleteProvider(p.id)
    if (editingId === p.id) setEditingId(null)
    if (expanded === p.id) setExpanded(null)
    await load()
  }

  async function toggleEnabled(p) {
    await window.api.litellmSaveProvider({ ...p, enabled: !p.enabled })
    await load()
  }

  async function toggleArchived(p) {
    await window.api.litellmSaveProvider({ ...p, archived: !p.archived })
    await load()
  }

  async function testConnection() {
    const baseUrl = draft.baseUrl.trim().replace(/\/+$/, '')
    const apiKey = draft.apiKey.trim()
    if (!baseUrl || !apiKey) return
    setTesting(true)
    setTestResult(null)
    try {
      const res = await window.api.litellmListModels({ baseUrl, apiKey })
      setTestResult(res.ok ? { ok: true, count: res.models.length } : { ok: false, error: res.error })
    } finally {
      setTesting(false)
    }
  }

  async function loadModels(p) {
    setModelsByProvider((m) => ({ ...m, [p.id]: { loading: true, error: null, rows: m[p.id]?.rows || [] } }))
    try {
      const [res, settings, known] = await Promise.all([
        window.api.litellmListModels({ baseUrl: p.baseUrl, apiKey: p.apiKey }),
        window.api.litellmGetModelSettings(p.id),
        window.api.litellmKnownModels(p.id),
      ])
      if (!res.ok) {
        setModelsByProvider((m) => ({ ...m, [p.id]: { loading: false, error: res.error, rows: [] } }))
        return
      }
      const settingsMap = new Map(settings.map((s) => [s.model, s]))
      const rows = res.models.map((mo) => ({
        model: mo.model,
        total: mo.total,
        cost: mo.cost,
        visible: settingsMap.get(mo.model)?.visible ?? true,
        displayName: settingsMap.get(mo.model)?.displayName || '',
      }))
      // Models with historical usage that the proxy no longer registers: still
      // listed (tagged retired) so they can be hidden/renamed — otherwise a
      // removed model's old rows would be stuck visible forever.
      const registered = new Set(rows.map((r) => r.model))
      for (const k of known || []) {
        if (registered.has(k.model)) continue
        rows.push({
          model: k.model,
          total: k.total,
          cost: k.cost,
          visible: settingsMap.get(k.model)?.visible ?? true,
          displayName: settingsMap.get(k.model)?.displayName || '',
          retired: true,
        })
      }
      setModelsByProvider((m) => ({ ...m, [p.id]: { loading: false, error: null, rows } }))
    } catch (e) {
      setModelsByProvider((m) => ({ ...m, [p.id]: { loading: false, error: String(e), rows: [] } }))
    }
  }

  function toggleExpanded(p) {
    if (expanded === p.id) {
      setExpanded(null)
      return
    }
    setExpanded(p.id)
    if (!modelsByProvider[p.id]) loadModels(p)
  }

  async function setModelVisible(p, model, visible) {
    let displayName = ''
    setModelsByProvider((m) => {
      const rows = m[p.id].rows.map((r) => {
        if (r.model !== model) return r
        displayName = r.displayName
        return { ...r, visible }
      })
      return { ...m, [p.id]: { ...m[p.id], rows } }
    })
    await window.api.litellmSaveModelSetting({ providerId: p.id, model, visible, displayName: displayName || null })
  }

  function setModelDisplayNameLocal(p, model, displayName) {
    setModelsByProvider((m) => ({
      ...m,
      [p.id]: { ...m[p.id], rows: m[p.id].rows.map((r) => (r.model === model ? { ...r, displayName } : r)) },
    }))
  }

  async function commitModelDisplayName(p, model) {
    const row = modelsByProvider[p.id]?.rows.find((r) => r.model === model)
    if (!row) return
    await window.api.litellmSaveModelSetting({ providerId: p.id, model, visible: row.visible, displayName: row.displayName || null })
  }

  // ---- subscription plan actions ----

  function startAddSub() {
    setSubError('')
    setSubDraft(emptySubDraft())
    setSubEditing('new')
  }
  function startEditSub(s) {
    setSubError('')
    setSubDraft({
      id: s.id,
      groupId: s.groupId,
      name: s.name,
      monthlyUsd: String(s.monthlyUsd ?? ''),
      startDate: s.startDate,
      active: s.active,
      endDate: s.endDate || '',
      bindings: (s.bindings || []).map((b) => ({ ...b })),
      resetPeriods: [...(s.resetPeriods || [])],
      resetAnchors: { ...(s.resetAnchors || {}) },
    })
    setSubEditing(s.id)
  }
  function addPurchase(group) {
    const previous = (subs || []).filter((s) => s.groupId === group.id).sort((a, b) => b.startDate.localeCompare(a.startDate))[0]
    setSubDraft({ ...emptySubDraft(), ...previous, id: null, groupId: group.id,
      name: group.name, monthlyUsd: String(previous.monthlyUsd), startDate: todayIso(), endDate: '', active: true })
    setSubError('')
    setSubEditing('new')
    requestAnimationFrame(() => document.querySelector('.purchase-new')?.scrollIntoView({ block: 'center' }))
  }
  async function mergePurchases() {
    setSubError('')
    try {
      await window.api.subsMerge(mergeSelected, mergeTarget || mergeSelected[0])
      setMergeSelected([])
      setMergeTarget('')
      await loadSubs()
    } catch (err) { setSubError(err.message || String(err)) }
  }
  async function separatePurchase(id) {
    setSubError('')
    try {
      await window.api.subsSeparate(id)
      await loadSubs()
    } catch (err) { setSubError(err.message || String(err)) }
  }
  function cancelEditSub() {
    setSubEditing(null)
  }

  async function saveSubDraft() {
    if (!subDraft.name.trim() || !subDraft.startDate) return
    setSubSaving(true)
    try {
      await window.api.subsSave({
        id: subDraft.id || undefined,
        groupId: subDraft.groupId || undefined,
        name: subDraft.name.trim(),
        monthlyUsd: Number(subDraft.monthlyUsd) || 0,
        startDate: subDraft.startDate,
        active: subDraft.active,
        endDate: subDraft.active ? null : subDraft.endDate || todayIso(),
        resetPeriods: subDraft.resetPeriods,
        // Each anchored period falls back to the billing start date only if the
        // user never touched its field; db.js drops anchors for unticked periods.
        resetAnchors: Object.fromEntries(
          RESET_OPTIONS.filter((o) => o.anchor && subDraft.resetPeriods.includes(o.value)).map((o) => [
            o.value,
            subDraft.resetAnchors[o.value] || defaultAnchor(o.value, subDraft.startDate),
          ])
        ),
        bindings: subDraft.bindings.map((b) => ({
          cli: b.cli,
          keyAlias: b.keyAlias?.trim() || null,
          // empty selection means "all models" — store as null, not []
          models: Array.isArray(b.models) && b.models.length ? b.models : null,
        })),
      })
      await loadSubs()
      setSubEditing(null)
    } catch (err) {
      setSubError(err.message || String(err))
    } finally {
      setSubSaving(false)
    }
  }

  async function deleteSub(s) {
    if (!window.confirm(t('set.deletePlanConfirm', { name: s.name }))) return
    await window.api.subsDelete(s.id)
    if (subEditing === s.id) setSubEditing(null)
    await loadSubs()
  }

  // Deactivate = stop billing after today; reactivate resumes monthly billing.
  async function toggleSubActive(s) {
    if (!s.active) return addPurchase({ id: s.groupId, name: s.name })
    await window.api.subsSave({ ...s, active: !s.active, endDate: s.active ? todayIso() : null })
    await loadSubs()
  }

  const sourceLabel = (cli) => {
    const fixed = FIXED_SOURCES.find((f) => f.id === cli)
    if (fixed) return fixed.label
    if (cli.startsWith('litellm:')) {
      const p = (providers || []).find((p) => 'litellm:' + p.id === cli)
      return p ? p.name : t('common.deletedProvider')
    }
    return cli
  }

  // Human-readable status line under the agy toggle.
  const agyStatus = (() => {
    if (!agy) return ''
    if (!agy.agyFound) return t('set.agyNotFound')
    if (agy.foreign && !agy.enabled) return t('set.agyForeign')
    if (!agy.enabled) return t('set.agyQuotaHint')
    if (agy.mirrorAgeMs == null) return t('set.agyEnabledWaiting')
    const mins = Math.max(0, Math.round(agy.mirrorAgeMs / 60000))
    const base = t(agy.mirrorAgeMs > 2 * 3600000 ? 'set.agyEnabledStale' : 'set.agyEnabledFresh', { mins })
    return agy.hookActive === false ? `${base} · ${t('set.agyHookPaused')}` : base
  })()
  const agyDisabled = agyBusy || !agy || !agy.agyFound || (agy.foreign && !agy.enabled)

  return (
    <div className="report">
      <header className="rep-head">
        <div className="rep-title"><span className="logo" /> {t('set.title')}</div>
      </header>

      {/* ---------------- App / language ---------------- */}
      <div className="group-head">
        <h2>{t('set.appSection')}</h2>
      </div>
      <section className="card">
        <div className="field-row" style={{ alignItems: 'center' }}>
          <div className="field shrink" style={{ width: 200 }}>
            <label>{t('set.language')}</label>
            <select className="sel" value={lang} onChange={(e) => setLang(e.target.value)}>
              {LANGS.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
            </select>
          </div>
          <div className="field grow">
            <label>&nbsp;</label>
            <div className="muted small" style={{ marginTop: 7 }}>{t('set.languageHint')}</div>
          </div>
        </div>
        <div className="field-row" style={{ alignItems: 'center', marginTop: 4 }}>
          <div className="field shrink" style={{ width: 200 }}>
            <label>{t('set.autoLaunch')}</label>
            <label className="check" style={{ marginTop: 7 }}>
              <input
                type="checkbox"
                checked={!!autoLaunch}
                disabled={autoLaunchBusy || autoLaunch === null}
                onChange={(e) => toggleAutoLaunch(e.target.checked)}
              />
              {t('set.autoLaunchOn')}
            </label>
          </div>
          <div className="field grow">
            <label>&nbsp;</label>
            <div className="muted small" style={{ marginTop: 7 }}>{t('set.autoLaunchHint')}</div>
          </div>
        </div>
        <div className="field-row" style={{ alignItems: 'flex-start', marginTop: 4 }}>
          <div className="field shrink" style={{ width: 200 }}>
            <label>{t('set.agyQuota')}</label>
            <label className="check" style={{ marginTop: 7 }}>
              <input
                type="checkbox"
                checked={!!(agy && agy.enabled)}
                disabled={agyDisabled}
                onChange={(e) => toggleAgy(e.target.checked)}
              />
              {t('set.agyQuotaOn')}
            </label>
          </div>
          <div className="field grow">
            <label>&nbsp;</label>
            <div className="muted small" style={{ marginTop: 7 }}>{agyStatus}</div>
            {agyError && <div className="small" style={{ marginTop: 4, color: 'var(--crit)' }}>{agyError}</div>}
          </div>
        </div>
        <UpdateRow />
      </section>

      {/* ---------------- Cloud sync ---------------- */}
      <div className="group-head">
        <h2>{t('set.cloudSection')}</h2>
      </div>
      <section className="card">
        <CloudSyncCard />
      </section>

      {/* ---------------- Subscription plans ---------------- */}
      <div className="group-head">
        <h2>{t('set.tokenPlans')}</h2>
        <button className="btn primary" onClick={startAddSub} disabled={subEditing === 'new'}>{t('set.addPlan')}</button>
      </div>

      {subEditing === 'new' && (
        <section className="card purchase-new">
          <SubForm
            draft={subDraft} setDraft={setSubDraft} providers={providers || []}
            onSave={saveSubDraft} onCancel={cancelEditSub} saving={subSaving}
          />
        </section>
      )}

      {subs === null && <div className="empty">{t('common.loading')}</div>}
      {subs !== null && subs.length === 0 && subEditing !== 'new' && (
        <div className="empty">{t('set.noPlans')}</div>
      )}

      {subError && <div className="form-error" role="alert">{subError}</div>}
      {mergeSelected.length > 0 && (
        <section className="card merge-plans">
          <span>{t('set.mergeSelected', { n: mergeSelected.length })}</span>
          <label>{t('set.mergeInto')}
            <select value={mergeTarget || mergeSelected[0]} onChange={(e) => setMergeTarget(e.target.value)}>
              {subGroups.filter((g) => mergeSelected.includes(g.id)).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>
          <button className="btn primary" disabled={mergeSelected.length < 2} onClick={mergePurchases}>{t('set.mergePlans')}</button>
          <button className="btn" onClick={() => { setMergeSelected([]); setMergeTarget('') }}>{t('common.cancel')}</button>
          <div className="muted small">{t('set.mergeHint')}</div>
        </section>
      )}
      {subGroups.map((g) => {
        const periods = (subs || []).filter((s) => s.groupId === g.id)
        return (
          <section className="card subscription-group" key={g.id}>
            <div className="card-head">
              <label className="provider-title">
                <input type="checkbox" aria-label={t('set.selectMerge', { name: g.name })}
                  checked={mergeSelected.includes(g.id)} disabled={subEditing !== null}
                  onChange={(e) => {
                    setMergeSelected((selected) => e.target.checked ? [...selected, g.id] : selected.filter((id) => id !== g.id))
                    setMergeTarget('')
                  }} />
                {g.name}
                {g.active && <span className="muted small">${usd(g.monthlyUsd)}{t('set.perMo')}</span>}
              </label>
              <button className="btn" onClick={() => addPurchase(g)} disabled={subEditing !== null}>{t('set.addPurchase')}</button>
            </div>
            <div className="provider-meta">
              {t('set.purchaseCount', { n: periods.length })}
              {' · '}{t('set.paid', { usd: usd(g.totalPaid) })}
              {' · '}{t('set.usageWorth', { usd: usd(g.totalCost) })}
              {' · '}{compact(g.totalTokens)} tokens
            </div>
            {g.currentCycle && <CurrentCycleCompare cycle={g.currentCycle} />}
            <details className="purchase-periods" open={periods.some((p) => p.id === subEditing) || undefined}>
              <summary>{t('set.managePurchases')}</summary>
              {periods.map((s) => (
                <div className="purchase-period" key={s.id}>
                  {subEditing === s.id ? (
                    <SubForm draft={subDraft} setDraft={setSubDraft} providers={providers || []}
                      onSave={saveSubDraft} onCancel={cancelEditSub} saving={subSaving} />
                  ) : (
                    <>
                      <div className="card-head">
                        <span>{s.startDate} — {s.active ? t('set.ongoing') : s.endDate}</span>
                        <span className="muted small">${usd(s.monthlyUsd)}{t('set.perMo')}</span>
                        <div className="rep-actions">
                          <button className="btn" onClick={() => toggleSubActive(s)}>{s.active ? t('set.deactivate') : t('set.buyAgain')}</button>
                          <button className="btn" onClick={() => startEditSub(s)}>{t('common.edit')}</button>
                          {periods.length > 1 && <button className="btn" onClick={() => separatePurchase(s.id)}>{t('set.separatePurchase')}</button>}
                          <button className="btn danger" onClick={() => deleteSub(s)}>{t('common.delete')}</button>
                        </div>
                      </div>
                      <div className="provider-meta">
                        {(s.bindings || []).map((b) => sourceLabel(b.cli) + (b.keyAlias ? ` (${b.keyAlias})` : '')).join(', ') || t('set.noSources')}
                        {' · '}{t('set.usageWorth', { usd: usd(subStats[s.id]?.totalCost) })}
                        {' · '}{compact(subStats[s.id]?.totalTokens)} tokens
                      </div>
                    </>
                  )}
                </div>
              ))}
            </details>
          </section>
        )
      })}

      {/* ---------------- LiteLLM providers ---------------- */}
      <div className="group-head">
        <h2>{t('set.litellmProviders')}</h2>
        <button className="btn primary" onClick={startAdd} disabled={editingId === 'new'}>{t('set.addProvider')}</button>
      </div>

      {editingId === 'new' && (
        <section className="card">
          <ProviderForm
            draft={draft} setDraft={setDraft} onSave={saveDraft} onCancel={cancelEdit}
            saving={saving} onTest={testConnection} testing={testing} testResult={testResult}
          />
        </section>
      )}

      {providers === null && <div className="empty">{t('common.loading')}</div>}
      {providers !== null && providers.length === 0 && editingId !== 'new' && (
        <div className="empty">{t('set.noProviders')}</div>
      )}

      {(providers || []).map((p) => (
        <section className="card" key={p.id}>
          {editingId === p.id ? (
            <ProviderForm
              draft={draft} setDraft={setDraft} onSave={saveDraft} onCancel={cancelEdit}
              saving={saving} onTest={testConnection} testing={testing} testResult={testResult}
            />
          ) : (
            <>
              <div className="card-head">
                <div className="provider-title">
                  <span className="dot" style={{ background: p.color }} />
                  {p.name}
                  {p.archived && <span className="muted small"> {t('set.archivedTag')}</span>}
                  {!p.enabled && <span className="muted small"> {t('set.disabled')}</span>}
                </div>
                <div className="rep-actions">
                  <button className="btn" onClick={() => toggleExpanded(p)}>{expanded === p.id ? t('set.hideModels') : t('set.modelsBtn')}</button>
                  <button className="btn" onClick={() => toggleArchived(p)}>{p.archived ? t('set.unarchive') : t('set.archive')}</button>
                  <button className="btn" onClick={() => toggleEnabled(p)}>{p.enabled ? t('set.disable') : t('set.enable')}</button>
                  <button className="btn" onClick={() => startEdit(p)}>{t('common.edit')}</button>
                  <button className="btn danger" onClick={() => deleteProvider(p)}>{t('common.delete')}</button>
                </div>
              </div>
              <div className="provider-meta">{p.archived ? t('set.archivedMeta') : t('set.syncsEvery', { url: p.baseUrl, min: p.syncMinutes })}</div>

              {expanded === p.id && (
                <ModelList
                  state={modelsByProvider[p.id]}
                  onReload={() => loadModels(p)}
                  onToggle={(model, v) => setModelVisible(p, model, v)}
                  onRename={(model, v) => setModelDisplayNameLocal(p, model, v)}
                  onCommitRename={(model) => commitModelDisplayName(p, model)}
                />
              )}
            </>
          )}
        </section>
      ))}

      <footer className="rep-foot">
        {t('set.footer', { ver: __APP_VERSION__ })}
      </footer>
    </div>
  )
}

// Version + the GitHub-release update flow (main/updater.js). Three explicit
// steps — check, download, install — because installing quits the app; nothing
// here runs on its own, and no check happens until the user asks for one.
// Cloud sync (tokenstat-web): endpoint + per-device TokenStat Key. Save persists
// to the cloud_sync DB table and (when enabled) triggers an immediate push;
// the periodic push runs in main (see index.js startCloudSyncTimer).
function CloudSyncCard() {
  const [cfg, setCfg] = useState(null) // null = loading
  const [draft, setDraftState] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = async () => {
    const c = await window.api.cloudSyncGet()
    setCfg(c)
    setDraftState((d) => d && dirty ? d : {
      enabled: !!c?.enabled,
      endpoint: c?.endpoint || c?.defaultEndpoint || '',
      apiKey: c?.apiKey || '',
      syncMinutes: c?.syncMinutes || 60,
    })
  }
  useEffect(() => { load() }, [])
  useEffect(() => window.api.onReportUpdated(() => { load() }), [dirty])

  const setDraft = (patch) => { setDirty(true); setNotice(null); setDraftState((d) => ({ ...d, ...patch })) }

  async function resolveConflict(strategy) {
    setBusy(true)
    setNotice(t('set.cloudSyncing'))
    try {
      const res = await window.api.cloudSyncResolveConflict(strategy)
      if (res?.state) setCfg((c) => ({ ...c, ...res.state }))
      setNotice(res?.ok ? t('set.cloudResolved') : res?.error ? t('set.cloudLastError', { error: res.error }) : null)
    } finally {
      setBusy(false)
    }
  }

  async function save() {
    setBusy(true)
    try {
      const saved = await window.api.cloudSyncSave({
        enabled: draft.enabled,
        endpoint: draft.endpoint.trim(),
        apiKey: draft.apiKey.trim(),
        syncMinutes: Number(draft.syncMinutes) || 60,
      })
      setCfg((c) => ({ ...c, ...saved }))
      setDirty(false)
      setNotice(t('set.cloudSaved'))
    } finally {
      setBusy(false)
    }
  }

  async function test() {
    setBusy(true)
    setTestResult(null)
    try {
      setTestResult(await window.api.cloudSyncTest({ endpoint: draft.endpoint, apiKey: draft.apiKey }))
    } finally {
      setBusy(false)
    }
  }

  async function syncNow(full) {
    setBusy(true)
    setNotice(t('set.cloudSyncing'))
    try {
      const res = await window.api.cloudSyncNow({ full })
      if (res?.state) setCfg((c) => ({ ...c, ...res.state }))
      setNotice(res?.ok ? null : res?.error ? t('set.cloudLastError', { error: res.error }) : null)
    } finally {
      setBusy(false)
    }
  }

  if (!draft) return <div className="empty">{t('common.loading')}</div>

  const statusLine = cfg?.lastError
    ? t('set.cloudLastError', { error: cfg.lastError })
    : cfg?.lastSyncAt
      ? t('set.cloudLastSync', { time: new Date(cfg.lastSyncAt).toLocaleString() })
      : t('set.cloudNever')

  return (
    <>
      <div className="field-row" style={{ alignItems: 'center' }}>
        <div className="field shrink" style={{ width: 200 }}>
          <label>{t('set.cloudSection')}</label>
          <label className="check" style={{ marginTop: 7 }}>
            <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ enabled: e.target.checked })} />
            {t('set.cloudEnabled')}
          </label>
        </div>
        <div className="field grow">
          <label>&nbsp;</label>
          <div className="muted small" style={{ marginTop: 7 }}>{t('set.cloudHint')}</div>
        </div>
      </div>
      <div className="field-row" style={{ marginTop: 4 }}>
        <div className="field grow">
          <label>{t('set.cloudEndpoint')}</label>
          <input className="inp" value={draft.endpoint} placeholder={cfg?.defaultEndpoint}
            onChange={(e) => setDraft({ endpoint: e.target.value })} />
        </div>
        <div className="field shrink" style={{ width: 130 }}>
          <label>{t('set.cloudInterval')}</label>
          <input className="inp" type="number" min="1" value={draft.syncMinutes}
            onChange={(e) => setDraft({ syncMinutes: e.target.value })} />
        </div>
      </div>
      <div className="field-row" style={{ marginTop: 4 }}>
        <div className="field grow">
          <label>{t('set.cloudKey')}</label>
          <input className="inp" type="password" value={draft.apiKey} placeholder="tsk_…"
            onChange={(e) => setDraft({ apiKey: e.target.value })} />
          <div className="muted small" style={{ marginTop: 4 }}>
            {t('set.cloudKeyHint', { url: (draft.endpoint || cfg?.defaultEndpoint || '').replace(/\/$/, '') })}
          </div>
        </div>
      </div>
      <div className="field-row" style={{ marginTop: 8, alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn primary" onClick={save} disabled={busy || !dirty}>{t('set.save')}</button>
        <button className="btn" onClick={test} disabled={busy || !draft.apiKey.trim()}>{t('set.cloudTest')}</button>
        <button className="btn" onClick={() => syncNow(false)} disabled={busy || !cfg?.enabled}>{t('set.cloudSyncNow')}</button>
        <button className="btn" onClick={() => syncNow(true)} disabled={busy || !cfg?.enabled}>{t('set.cloudFullResync')}</button>
        <span className="muted small">{notice || statusLine}</span>
      </div>
      {testResult && (
        <div className={testResult.ok ? 'muted small' : 'small'} style={{ marginTop: 6, color: testResult.ok ? undefined : 'var(--crit)' }}>
          {testResult.ok
            ? t('set.cloudTestOk', { username: testResult.username, deviceName: testResult.deviceName, rows: testResult.rowCount })
            : t('set.cloudTestFail', { error: testResult.error })}
        </div>
      )}
      {cfg?.subsConflict && (
        <div
          style={{
            marginTop: 12,
            padding: 12,
            borderRadius: 8,
            border: '1px solid rgba(245, 158, 11, 0.55)',
            background: 'rgba(245, 158, 11, 0.08)',
          }}
        >
          <div style={{ fontWeight: 600, color: '#fbbf24', marginBottom: 4 }}>
            ⚠️ {t('set.cloudConflictTitle')}
          </div>
          <div className="muted small" style={{ marginBottom: 8 }}>
            {t('set.cloudConflictDesc', {
              cloudCount: (cfg.subsConflict.cloudSubs || []).length,
              localCount: (cfg.subsConflict.localSubs || []).length,
            })}
          </div>
          {cfg.subsConflict.diff && (
            <div className="small" style={{ marginBottom: 10, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {(cfg.subsConflict.diff.onlyInCloud || []).length > 0 && (
                <div>
                  <span className="muted">{t('set.cloudOnlyCloud')} </span>
                  {cfg.subsConflict.diff.onlyInCloud.map((s) => `${s.name} ($${s.monthlyUsd})`).join(', ')}
                </div>
              )}
              {(cfg.subsConflict.diff.onlyInLocal || []).length > 0 && (
                <div>
                  <span className="muted">{t('set.cloudOnlyLocal')} </span>
                  {cfg.subsConflict.diff.onlyInLocal.map((s) => `${s.name} ($${s.monthlyUsd})`).join(', ')}
                </div>
              )}
              {(cfg.subsConflict.diff.modified || []).map((m, idx) => (
                <div key={idx}>
                  <span className="muted">{t('set.cloudModified')} </span>
                  <b>{m.name}</b> — {(m.changes || []).join('；')}
                </div>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn primary" onClick={() => resolveConflict('merge')} disabled={busy}>
              {t('set.cloudResolveMerge')}
            </button>
            <button className="btn" onClick={() => resolveConflict('use_local')} disabled={busy}>
              {t('set.cloudResolveLocal')}
            </button>
            <button className="btn" onClick={() => resolveConflict('use_cloud')} disabled={busy}>
              {t('set.cloudResolveCloud')}
            </button>
          </div>
        </div>
      )}
    </>
  )
}

function UpdateRow() {
  const [info, setInfo] = useState(null)      // { version, buildTime, repo, releasesUrl, packaged, selfUpdateReason }
  const [state, setState] = useState('idle')  // idle | checking | checked | downloading | ready | installing
  const [res, setRes] = useState(null)        // checkForUpdate() result
  const [pct, setPct] = useState(0)
  const [error, setError] = useState(null)

  useEffect(() => { window.api.updateAppInfo().then(setInfo) }, [])
  // Download progress is pushed from main (one event per whole percent).
  useEffect(() => window.api.onUpdateProgress((p) => setPct(p.pct || 0)), [])

  async function check() {
    setState('checking')
    setError(null)
    setRes(await window.api.updateCheck())
    setState('checked')
  }

  async function download() {
    setState('downloading')
    setPct(0)
    setError(null)
    const r = await window.api.updateDownload(res.asset)
    if (!r.ok) {
      setError(t('set.downloadFailed', { error: r.error }))
      setState('checked')
      return
    }
    setState('ready')
  }

  async function install() {
    setState('installing')
    setError(null)
    // On success the app quits from under us, so only the failure path returns.
    const r = await window.api.updateInstall()
    if (r && !r.ok) {
      setError(t('set.installFailed', { error: r.error }))
      setState('ready')
    }
  }

  const releases = () => window.api.updateOpenReleases(res?.htmlUrl || info?.releasesUrl)

  let status = null
  if (state === 'checking') status = t('set.checking')
  else if (error) status = error
  else if (state === 'installing') status = t('set.installing')
  else if (state === 'ready') status = t('set.installReady')
  else if (state === 'downloading') status = t('set.downloading', { pct })
  else if (res?.error) status = t('set.updateCheckFailed', { error: res.error })
  else if (res && !res.hasUpdate) status = t('set.upToDate', { ver: res.latest })
  else if (res?.hasUpdate) status = t('set.updateAvailable', { ver: res.latest, cur: res.current })
  else status = t('set.updateHint', { repo: info?.repo || '' })

  const canInstall = res?.hasUpdate && res.asset && info?.packaged
  const nonPackagedHint =
    info?.selfUpdateReason === 'translocated' || info?.selfUpdateReason === 'readonly' || info?.selfUpdateReason === 'unwritable'
      ? t('set.updateMacMoveToApps')
      : info?.selfUpdateReason === 'unsupported'
        ? t('set.updateUnsupportedPlatform')
        : t('set.updateDevBuild')

  return (
    <div className="field-row" style={{ alignItems: 'flex-start', marginTop: 4 }}>
      <div className="field shrink" style={{ width: 200 }}>
        <label>{t('set.version')}</label>
        <button className="btn" style={{ marginTop: 7 }} onClick={check} disabled={state === 'checking' || state === 'downloading' || state === 'installing'}>
          {state === 'checking' ? t('set.checking') : t('set.checkUpdate')}
        </button>
      </div>
      <div className="field grow">
        <label>&nbsp;</label>
        <div className="muted small" style={{ marginTop: 7 }}>
          {t('set.versionLine', { ver: info?.version || __APP_VERSION__, built: info?.buildTime || __BUILD_TIME__ })}
        </div>
        <div className="muted small" style={{ marginTop: 4 }}>{status}</div>
        {res?.hasUpdate && info && !info.packaged && (
          <div className="muted small" style={{ marginTop: 4 }}>{nonPackagedHint}</div>
        )}
        {res?.hasUpdate && !res.asset && (
          <div className="muted small" style={{ marginTop: 4 }}>{t('set.updateNoAsset')}</div>
        )}
        {state === 'downloading' && (
          <div className="upbar" style={{ marginTop: 6 }}><i style={{ width: `${pct}%` }} /></div>
        )}
        {(res?.hasUpdate || res?.error) && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            {canInstall && state !== 'ready' && state !== 'installing' && (
              <button className="btn primary" onClick={download} disabled={state === 'downloading'}>
                {state === 'downloading' ? t('set.downloading', { pct }) : t('set.download')}
              </button>
            )}
            {(state === 'ready' || state === 'installing') && (
              <button className="btn primary" onClick={install} disabled={state === 'installing'}>
                {state === 'installing' ? t('set.installing') : t('set.installNow')}
              </button>
            )}
            <button className="btn" onClick={releases} disabled={state === 'installing'}>{t('set.openReleases')}</button>
          </div>
        )}
        {res?.hasUpdate && res.notes && (
          <details style={{ marginTop: 8 }}>
            <summary className="muted small" style={{ cursor: 'pointer' }}>{t('set.releaseNotes')}</summary>
            <pre className="relnotes">{res.notes}</pre>
          </details>
        )}
      </div>
    </div>
  )
}

// Add/edit form for one subscription plan: name, monthly USD fee, start date,
// active toggle (+ end date when inactive), and source bindings. A LiteLLM
// binding can additionally filter to one key alias and a subset of models —
// how a token plan (e.g. Mimo) that shares a proxy with other keys is isolated.
function SubForm({ draft, setDraft, providers, onSave, onCancel, saving }) {
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }))
  const canSave = draft.name.trim() && draft.startDate
  // cli id -> {loading, error, rows:[model...]} for the per-binding model picker
  const [modelsState, setModelsState] = useState({})

  const sources = [
    ...FIXED_SOURCES,
    ...(draft.bindings.some((b) => b.cli === 'chatgpt') ? [{ id: 'chatgpt', label: 'ChatGPT' }] : []),
    ...providers.filter((p) => p.enabled).map((p) => ({ id: 'litellm:' + p.id, label: p.name, provider: p })),
  ]

  const bindingFor = (cli) => draft.bindings.find((b) => b.cli === cli)

  function toggleReset(period) {
    setDraft((d) => ({
      ...d,
      resetPeriods: d.resetPeriods.includes(period)
        ? d.resetPeriods.filter((p) => p !== period)
        : [...d.resetPeriods, period],
    }))
  }

  function setResetAnchor(period, value) {
    setDraft((d) => ({ ...d, resetAnchors: { ...d.resetAnchors, [period]: value } }))
  }

  function toggleSource(cli) {
    setDraft((d) => {
      const has = d.bindings.some((b) => b.cli === cli)
      return { ...d, bindings: has ? d.bindings.filter((b) => b.cli !== cli) : [...d.bindings, { cli }] }
    })
  }

  function setBindingField(cli, key, value) {
    setDraft((d) => ({ ...d, bindings: d.bindings.map((b) => (b.cli === cli ? { ...b, [key]: value } : b)) }))
  }

  function applyPreset(e) {
    const preset = SUB_PRESETS.find((p) => p.key === e.target.value)
    if (!preset) return
    setDraft((d) => ({ ...d, name: preset.name, bindings: preset.clis.map((cli) => ({ cli })) }))
    e.target.value = ''
  }

  async function loadModelsFor(src) {
    const cli = src.id
    setModelsState((m) => ({ ...m, [cli]: { loading: true, error: null, rows: m[cli]?.rows || [] } }))
    try {
      const res = await window.api.litellmListModels({ baseUrl: src.provider.baseUrl, apiKey: src.provider.apiKey })
      if (!res.ok) {
        setModelsState((m) => ({ ...m, [cli]: { loading: false, error: res.error, rows: [] } }))
        return
      }
      setModelsState((m) => ({ ...m, [cli]: { loading: false, error: null, rows: res.models.map((mo) => mo.model) } }))
    } catch (e2) {
      setModelsState((m) => ({ ...m, [cli]: { loading: false, error: String(e2), rows: [] } }))
    }
  }

  function toggleModel(cli, model) {
    const b = bindingFor(cli)
    const cur = Array.isArray(b?.models) ? b.models : []
    const next = cur.includes(model) ? cur.filter((m) => m !== model) : [...cur, model]
    setBindingField(cli, 'models', next)
  }

  return (
    <div>
      <div className="field-row">
        <div className="field grow">
          <label>{t('set.name')}</label>
          <input type="text" value={draft.name} onChange={set('name')} placeholder={t('set.namePlaceholderPlan')} />
        </div>
        <div className="field shrink" style={{ width: 150 }}>
          <label>{t('set.preset')}</label>
          <select className="sel" defaultValue="" onChange={applyPreset}>
            <option value="" disabled>{t('set.pick')}</option>
            {SUB_PRESETS.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
          </select>
        </div>
        <div className="field shrink">
          <label>{t('set.usdMonth')}</label>
          <input type="number" min="0" step="0.01" value={draft.monthlyUsd} onChange={set('monthlyUsd')} placeholder="20" />
        </div>
      </div>
      <div className="field-row">
        <div className="field shrink" style={{ width: 150 }}>
          <label>{t('set.startDate')}</label>
          <input type="date" value={draft.startDate} onChange={set('startDate')} />
        </div>
        <div className="field shrink" style={{ width: 150 }}>
          <label>{t('set.status')}</label>
          <label className="check" style={{ marginTop: 7 }}>
            <input
              type="checkbox"
              checked={draft.active}
              onChange={(e) => setDraft((d) => ({ ...d, active: e.target.checked }))}
            />
            {t('set.activeBills')}
          </label>
        </div>
        {!draft.active && (
          <div className="field shrink" style={{ width: 150 }}>
            <label>{t('set.endDate')}</label>
            <input type="date" value={draft.endDate || todayIso()} onChange={set('endDate')} />
          </div>
        )}
      </div>
      {draft.active && (
        <>
          <div className="field" style={{ marginTop: 4 }}>
            <label>{t('set.quotaPick')}</label>
          </div>
          <div className="field-row" style={{ alignItems: 'center', gap: 14 }}>
            {RESET_OPTIONS.map((o) => (
              <label className="check" key={o.value}>
                <input
                  type="checkbox"
                  checked={draft.resetPeriods.includes(o.value)}
                  onChange={() => toggleReset(o.value)}
                />
                {t(o.labelKey)}
                <span className="muted small">{t(o.hintKey)}</span>
              </label>
            ))}
          </div>
          {RESET_OPTIONS.filter((o) => o.anchor && draft.resetPeriods.includes(o.value)).map((o) => (
            <div className="field-row" key={o.value}>
              <div className="field shrink" style={{ width: o.value === 'weekly' ? 210 : 160 }}>
                <label>{t(o.anchorLabelKey)}</label>
                <input
                  type={o.anchor}
                  value={draft.resetAnchors[o.value] || defaultAnchor(o.value, draft.startDate)}
                  onChange={(e) => setResetAnchor(o.value, e.target.value)}
                />
              </div>
              <div className="field grow">
                <label>&nbsp;</label>
                <div className="muted small" style={{ marginTop: 7 }}>
                  {o.value === 'weekly' ? t('set.weeklyHint') : t('set.monthlyHint')}
                </div>
              </div>
            </div>
          ))}
          {draft.resetPeriods.length > 0 && (
            <div className="muted small" style={{ marginBottom: 8 }}>
              {t('set.quotaNote')}
            </div>
          )}
        </>
      )}

      <div className="field">
        <label>{t('set.countsFrom')}</label>
      </div>
      {sources.map((src) => {
        const b = bindingFor(src.id)
        const ms = modelsState[src.id]
        const selected = Array.isArray(b?.models) ? b.models : []
        return (
          <div className={'src-box' + (b ? ' on' : '')} key={src.id}>
            <label className="check">
              <input type="checkbox" checked={!!b} onChange={() => toggleSource(src.id)} />
              {src.label}
              {src.provider && <span className="muted small">{t('set.litellmTag')}</span>}
            </label>
            {b && src.provider && (
              <div className="src-litellm">
                <div className="field-row" style={{ marginBottom: 6 }}>
                  <div className="field grow">
                    <label>{t('set.keyAliasLabel')}</label>
                    <input
                      type="text"
                      value={b.keyAlias || ''}
                      onChange={(e) => setBindingField(src.id, 'keyAlias', e.target.value)}
                      placeholder={t('set.keyAliasPlaceholder')}
                    />
                  </div>
                </div>
                <div className="field-row" style={{ alignItems: 'center', marginBottom: 6 }}>
                  <button className="btn" onClick={() => loadModelsFor(src)} disabled={ms?.loading}>
                    {ms?.loading ? t('set.loadingModels') : ms?.rows?.length ? t('set.reloadModels') : t('set.loadModelsFilter')}
                  </button>
                  <span className="muted small">
                    {selected.length ? t('set.modelsSelected', { n: selected.length, unit: selected.length === 1 ? t('common.model') : t('common.models') }) : t('set.allModelsCounted')}
                  </span>
                </div>
                {ms?.error && <div className="reqclip small">{t('set.failed', { error: ms.error })}</div>}
                {ms?.rows?.length > 0 && (
                  <div className="model-picker">
                    {ms.rows.map((model) => (
                      <label className="check" key={model}>
                        <input type="checkbox" checked={selected.includes(model)} onChange={() => toggleModel(src.id, model)} />
                        <span className="mname" title={model}>{model}</span>
                      </label>
                    ))}
                  </div>
                )}
                {/* models picked earlier but list not loaded this session */}
                {!ms?.rows?.length && selected.length > 0 && (
                  <div className="muted small">{t('set.filteredTo', { list: selected.join(', ') })}</div>
                )}
              </div>
            )}
          </div>
        )
      })}

      <div className="field-row" style={{ marginTop: 12 }}>
        <button className="btn primary" onClick={onSave} disabled={saving || !canSave}>{saving ? t('common.saving') : t('common.save')}</button>
        <button className="btn" onClick={onCancel} disabled={saving}>{t('common.cancel')}</button>
      </div>
    </div>
  )
}

function ProviderForm({ draft, setDraft, onSave, onCancel, saving, onTest, testing, testResult }) {
  const set = (k) => (e) => setDraft((d) => ({ ...d, [k]: e.target.value }))
  const canTest = draft.baseUrl.trim() && draft.apiKey.trim()
  const canSave = draft.name.trim() && draft.baseUrl.trim() && draft.apiKey.trim()
  return (
    <div>
      <div className="field-row">
        <div className="field grow">
          <label>{t('set.name')}</label>
          <input type="text" value={draft.name} onChange={set('name')} placeholder={t('set.namePlaceholderProvider')} />
        </div>
        <div className="field shrink">
          <label>{t('set.color')}</label>
          <input type="color" value={draft.color} onChange={set('color')} />
        </div>
        <div className="field shrink">
          <label>{t('set.syncMin')}</label>
          <input type="number" min="1" value={draft.syncMinutes} onChange={set('syncMinutes')} />
        </div>
      </div>
      <div className="field-row">
        <div className="field grow">
          <label>{t('set.baseUrl')}</label>
          <input type="text" value={draft.baseUrl} onChange={set('baseUrl')} placeholder="https://litellm.example.com" />
        </div>
      </div>
      <div className="field-row">
        <div className="field grow">
          <label>{t('set.adminKey')}</label>
          <input type="password" value={draft.apiKey} onChange={set('apiKey')} placeholder="sk-..." />
        </div>
      </div>
      <div className="field-row" style={{ alignItems: 'center' }}>
        <button className="btn" onClick={onTest} disabled={testing || !canTest}>
          {testing ? t('set.testing') : t('set.testConn')}
        </button>
        {testResult && (
          <span className={testResult.ok ? 'muted small' : 'reqclip'}>
            {testResult.ok ? t('set.testOk', { count: testResult.count, unit: testResult.count === 1 ? t('common.model') : t('common.models') }) : t('set.failed', { error: testResult.error })}
          </span>
        )}
      </div>
      <div className="field-row">
        <button className="btn primary" onClick={onSave} disabled={saving || !canSave}>{saving ? t('common.saving') : t('common.save')}</button>
        <button className="btn" onClick={onCancel} disabled={saving}>{t('common.cancel')}</button>
      </div>
    </div>
  )
}

function ModelList({ state, onReload, onToggle, onRename, onCommitRename }) {
  if (!state || state.loading) return <div className="empty mini">{t('set.loadingModels')}</div>
  if (state.error) {
    return (
      <div className="empty mini">
        {t('set.failedLoadModels', { error: state.error })} <button className="btn" onClick={onReload}>{t('set.retry')}</button>
      </div>
    )
  }
  return (
    <div className="models" style={{ marginTop: 10 }}>
      <div className="card-head">
        <span className="card-sub">{t('set.modelsSeen', { n: state.rows.length, unit: state.rows.length === 1 ? t('common.model') : t('common.models') })}</span>
        <button className="btn" onClick={onReload}>{t('set.refresh')}</button>
      </div>
      {state.rows.length === 0 && <div className="empty">{t('set.noProviderUsage')}</div>}
      {state.rows.map((r) => (
        <div className={'model-row' + (r.visible ? '' : ' hidden')} key={r.model}>
          <input
            type="checkbox"
            checked={r.visible}
            onChange={(e) => onToggle(r.model, e.target.checked)}
            title={t('set.showInApp')}
          />
          <span className="mname" title={r.model}>
            {r.model}
            {r.retired && <span className="muted small" style={{ marginLeft: 6 }}>({t('set.modelRetired')})</span>}
          </span>
          <span className="mtok">{compact(r.total)}</span>
          <span className="mcost">{usd(r.cost)}</span>
          <input
            type="text"
            placeholder={t('set.displayNamePlaceholder')}
            value={r.displayName}
            onChange={(e) => onRename(r.model, e.target.value)}
            onBlur={() => onCommitRename(r.model)}
          />
        </div>
      ))}
    </div>
  )
}
