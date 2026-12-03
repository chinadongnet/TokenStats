// Shared formatting helpers for per-model unit pricing (USD per 1M tokens)
// across the tray popup (App.jsx), Report window (Report.jsx), and Cycles view.

export function fmtRate(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return '0'
  return String(parseFloat(v.toFixed(4)))
}

// Effective blended USD cost per 1M tokens (cost ÷ (total / 1e6)).
export function fmtUnitUsd(cost, total) {
  const tok = Number(total) || 0
  const c = Number(cost)
  if (!(tok > 0) || !Number.isFinite(c)) return null
  const perM = c / (tok / 1e6)
  if (perM <= 0) return '0'
  if (perM < 0.01) return perM.toFixed(4)
  if (perM < 0.1) return perM.toFixed(3)
  return perM.toFixed(2)
}

// Compact single-line rate summary for a model row, e.g.
// "入$3 · 出$15 · 缓$0.15 /1M" or "in $3 · out $15 · cr $0.15 /1M".
export function formatModelRate(m, t) {
  const p = m?.pricing
  if (!p) return null
  if (p.source === 'actual') {
    return { text: t('rate.actual'), isDefault: false, isActual: true }
  }
  const hasWrite = (Number(m?.cacheCreate) || 0) > 0
  const params = {
    in: fmtRate(p.input),
    out: fmtRate(p.output),
    cr: fmtRate(p.cacheRead),
    cw: fmtRate(p.cacheWrite),
  }
  return {
    text: t(hasWrite ? 'rate.shortWithWrite' : 'rate.short', params),
    isDefault: p.source === 'default',
    isActual: false,
  }
}

export function formatModelAvg(m, t) {
  const avg = fmtUnitUsd(m?.cost, m?.total)
  return avg != null ? t('rate.avg', { avg }) : null
}

// Multi-line native tooltip detailing token breakdown, pricing rule & unit rates.
export function formatModelTooltip(m, t, compact, usd) {
  const lines = [`${m.model} · ${compact(m.total)} ${t('common.tokens')} · $${usd(m.cost)}`]
  const hasBreakdown =
    Number(m?.input) > 0 || Number(m?.output) > 0 || Number(m?.cacheRead) > 0 || Number(m?.cacheCreate) > 0
  if (hasBreakdown) {
    const hasWrite = (Number(m?.cacheCreate) || 0) > 0
    lines.push(
      t(hasWrite ? 'rate.tipBreakdownWrite' : 'rate.tipBreakdown', {
        in: compact(m.input || 0),
        out: compact(m.output || 0),
        cr: compact(m.cacheRead || 0),
        cw: compact(m.cacheCreate || 0),
      })
    )
  }
  const p = m?.pricing
  if (p) {
    if (p.source === 'actual') {
      lines.push(t('rate.tipActual'))
    } else {
      lines.push(
        t(p.source === 'default' ? 'rate.tipDefault' : 'rate.tipTable', {
          key: p.matchedKey || '',
          in: fmtRate(p.input),
          out: fmtRate(p.output),
          cr: fmtRate(p.cacheRead),
          cw: fmtRate(p.cacheWrite),
        })
      )
    }
  }
  const avg = fmtUnitUsd(m?.cost, m?.total)
  if (avg != null) lines.push(t('rate.tipAvg', { avg }))
  return lines.join('\n')
}
