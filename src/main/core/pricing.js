// Rough USD cost estimates, in dollars per 1,000,000 tokens.
// These are approximate list prices and are EDITABLE — adjust to your plan.
// Matching is by longest substring of the model id (case-insensitive).
// Cached/cache-read input is billed cheaper than fresh input for most vendors.

const TABLE = [
  // [modelSubstring, inputPerM, outputPerM, cacheReadPerM, cacheWritePerM]
  ['claude-opus', 15, 75, 1.5, 18.75],
  ['claude-sonnet', 3, 15, 0.3, 3.75],
  ['claude-haiku', 0.8, 4, 0.08, 1],
  ['claude-fable', 3, 15, 0.3, 3.75],
  ['gpt-5', 1.25, 10, 0.125, 1.25],
  // Cursor's in-house Composer models (via the Cursor API price list).
  ['composer', 1.25, 10, 0.125, 1.25],
  ['o3', 2, 8, 0.5, 2],
  ['codex', 1.25, 10, 0.125, 1.25],
  // Gemini 4 family (official Google AI / Vertex AI global standard tier;
  // output includes thinking, cache read = 5% of input, cache write = 1.25x
  // input; gemini-4-argon routes to gemini-4-carbon rates).
  ['gemini 4 carbon', 4, 20, 0.2, 5],
  ['gemini-4-carbon', 4, 20, 0.2, 5],
  ['gemini 4 argon', 4, 20, 0.2, 5],
  ['gemini-4-argon', 4, 20, 0.2, 5],
  ['gemini 4 neon', 3, 15, 0.15, 3.75],
  ['gemini-4-neon', 3, 15, 0.15, 3.75],
  ['gemini 4 hydrogen', 1.5, 7.5, 0.075, 1.875],
  ['gemini-4-hydrogen', 1.5, 7.5, 0.075, 1.875],
  // Antigravity records carry display names ("Gemini 3.1 Pro (High)",
  // "Claude Opus 4.6 (Thinking)"), hence the space-separated keys.
  ['gemini 3.1 pro', 2.5, 15, 0.25, 2.5],
  ['gemini-3.1-pro', 2.5, 15, 0.25, 2.5],
  ['gemini 3', 0.3, 2.5, 0.03, 0.3],
  ['claude opus', 15, 75, 1.5, 18.75],
  ['claude sonnet', 3, 15, 0.3, 3.75],
  ['gemini-3-pro', 2.5, 15, 0.25, 2.5],
  ['gemini-3-flash', 0.3, 2.5, 0.03, 0.3],
  ['gemini-2.5-pro', 1.25, 10, 0.125, 1.25],
  ['gemini-2.5-flash', 0.3, 2.5, 0.03, 0.3],
  ['gemini', 0.3, 2.5, 0.03, 0.3],
]

const DEFAULT = [1, 5, 0.1, 1]
const _ratesCache = new Map()
const _infoCache = new Map()

export function ratesFor(model) {
  const raw = model || ''
  let cached = _ratesCache.get(raw)
  if (cached) return cached
  const m = raw.toLowerCase()
  for (const [key, ...rates] of TABLE) {
    if (m.includes(key)) {
      cached = rates
      break
    }
  }
  if (!cached) cached = DEFAULT
  if (_ratesCache.size > 2000) _ratesCache.clear()
  _ratesCache.set(raw, cached)
  return cached
}

// Per-model unit-pricing metadata (USD per 1,000,000 tokens) for UI display.
// LiteLLM sources carry real spend reported by the proxy rather than estimates
// from TABLE, so they are tagged `source: 'actual'`.
export function pricingInfoFor(model, cli = null) {
  const isActual = typeof cli === 'string' && cli.startsWith('litellm:')
  const raw = model || ''
  const cacheKey = (isActual ? '1:' : '0:') + raw
  let cached = _infoCache.get(cacheKey)
  if (cached) return cached
  if (isActual) {
    cached = Object.freeze({
      source: 'actual',
      matchedKey: null,
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
    })
  } else {
    const m = raw.toLowerCase()
    for (const [key, input, output, cacheRead, cacheWrite] of TABLE) {
      if (m.includes(key)) {
        cached = Object.freeze({ source: 'table', matchedKey: key, input, output, cacheRead, cacheWrite })
        break
      }
    }
    if (!cached) {
      const [input, output, cacheRead, cacheWrite] = DEFAULT
      cached = Object.freeze({ source: 'default', matchedKey: null, input, output, cacheRead, cacheWrite })
    }
  }
  if (_infoCache.size > 2000) _infoCache.clear()
  _infoCache.set(cacheKey, cached)
  return cached
}

// Estimate USD cost for one normalized usage record. A record may carry a
// real `cost` (currently: litellm, which reports actual spend) — prefer that
// over the estimate table since it's exact, not a guess.
export function costFor(rec) {
  if (typeof rec.cost === 'number') return rec.cost
  const [inP, outP, cacheReadP, cacheWriteP] = ratesFor(rec.model)
  return (
    (rec.input * inP +
      rec.output * outP +
      rec.cacheRead * cacheReadP +
      rec.cacheCreate * cacheWriteP +
      (rec.reasoningIncludedInOutput ? 0 : rec.reasoning) * outP) /
    1_000_000
  )
}
