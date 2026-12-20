// A rejected LiteLLM admin key must stay visible and must not drop the archive.
// Run with: node scripts/test-litellm-auth.mjs
import { Store } from '../src/main/core/store.js'
import { createLitellmPoller } from '../src/main/core/parsers/litellm.js'

const archive = [{
  dedupKey: 'litellm:p:2026-09-12:openai/mimo-v2.5:h',
  day: '2026-09-12',
  ts: Date.parse('2026-09-12T12:00:00Z'),
  model: 'openai/mimo-v2.5',
  keyHash: 'h',
  keyAlias: null,
  input: 4,
  output: 6,
  cacheRead: 0,
  cacheCreate: 0,
  total: 10,
  cost: 0.1,
  turns: 1,
}]

function poller() {
  return createLitellmPoller({
    id: 'p',
    name: 'Custom LiteLLM',
    baseUrl: 'https://llm.example.invalid',
    apiKey: 'not-a-real-key',
    color: '#f59e0b',
    syncMinutes: 60,
    loadArchive: () => archive,
  })
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const originalFetch = globalThis.fetch
let saved = 0
try {
  globalThis.fetch = async () => jsonResponse(401, { error: { code: '401' } })
  const store = new Store()
  const rejected = createLitellmPoller({
    id: 'p',
    name: 'Custom LiteLLM',
    baseUrl: 'https://llm.example.invalid',
    apiKey: 'not-a-real-key',
    color: '#f59e0b',
    syncMinutes: 60,
    loadArchive: () => archive,
    saveArchive: () => { saved += 1 },
  })
  store.setPollers([rejected])
  const changed = await store.pollAll({ force: true })
  if (!changed) throw new Error('401 did not mark the poller changed')
  if (rejected.lastError?.status !== 401) throw new Error(`expected lastError 401, got ${rejected.lastError?.status}`)
  if (saved !== 0) throw new Error('401 must not rewrite the usage archive')
  const snap = store.snapshot()
  const provider = snap.providers.find((p) => p.id === 'litellm:p')
  if (provider?.error?.status !== 401) throw new Error('snapshot provider is missing the auth error')
  const kept = snap.perCli['litellm:p']
  if (!kept || kept.total !== 10) throw new Error(`archive usage was dropped (total=${kept?.total})`)

  globalThis.fetch = async () => jsonResponse(500, { error: { code: '500' } })
  const blip = poller()
  await blip.forceRefresh()
  if (blip.lastError) throw new Error('a non-auth failure should keep the previous cache without an auth banner')

  globalThis.fetch = async () => jsonResponse(200, {
    results: [{
      date: '2026-12-13',
      breakdown: {
        models: {
          'openai/mimo-v2.5': {
            api_key_breakdown: {
              h: { metrics: { total_tokens: 5, prompt_tokens: 3, completion_tokens: 2, successful_requests: 1, spend: 0 } },
            },
          },
        },
      },
    }],
    metadata: { has_more: false },
  })
  await store.pollAll({ force: true })
  if (rejected.lastError) throw new Error('a successful fetch should clear the auth error')
  const after = store.snapshot()
  const cleared = after.providers.find((p) => p.id === 'litellm:p')
  if (cleared?.error) throw new Error('snapshot still carries the auth error after a successful fetch')
  if ((after.perCli['litellm:p']?.total || 0) < 15) {
    throw new Error(`expected archived 10 plus fetched 5, got ${after.perCli['litellm:p']?.total}`)
  }

  console.log('litellm auth: 401 is visible, archive kept, success clears the error')
} finally {
  globalThis.fetch = originalFetch
}
