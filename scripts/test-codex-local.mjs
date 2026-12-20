// Codex local sources: compressed rollouts and desktop ephemeral logs.
// The same turn (timestamp + model + token total) is counted once even when
// it exists as both rollout-*.jsonl and rollout-*.jsonl.zst, or is repeated
// in a rotated desktop log.
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fsp from 'node:fs/promises'
import zlib from 'node:zlib'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'tokenstats-codex-'))
const sessions = path.join(root, 'sessions', '2026', '12', '01')
const logs = path.join(root, 'Library', 'Logs', 'com.openai.codex', '2026', '12')
await fsp.mkdir(sessions, { recursive: true })
await fsp.mkdir(logs, { recursive: true })

for (const cli of ['CLAUDE', 'CODEX', 'GEMINI', 'AGY', 'CURSOR']) {
  process.env[`AIMON_${cli}_ROOT`] = path.join(root, 'empty', cli)
}
process.env.AIMON_CODEX_ROOT = path.join(root, 'sessions')
process.env.AIMON_CODEX_LOG_ROOT = path.join(root, 'Library', 'Logs', 'com.openai.codex')
process.env.AIMON_AGY_DESKTOP_ROOT = path.join(root, 'empty', 'AGY_DESKTOP')
process.env.AIMON_CONFIG = path.join(root, 'config.json')
await fsp.writeFile(process.env.AIMON_CONFIG, '{}')

const ts1 = '2026-12-01T01:00:00.000Z'
const ts2 = '2026-12-01T02:00:00.000Z'
const usage = (ts, cum) =>
  JSON.stringify({
    type: 'event_msg',
    timestamp: ts,
    payload: {
      type: 'token_count',
      info: { total_token_usage: cum },
    },
  })
const rollout = [
  JSON.stringify({
    type: 'session_meta',
    timestamp: ts1,
    payload: { id: 'sess-1', model: 'gpt-test', cwd: '/tmp/proj' },
  }),
  usage(ts1, {
    input_tokens: 80,
    cached_input_tokens: 30,
    output_tokens: 20,
    reasoning_output_tokens: 5,
    total_tokens: 100,
  }),
  usage(ts2, {
    input_tokens: 200,
    cached_input_tokens: 50,
    output_tokens: 50,
    reasoning_output_tokens: 10,
    total_tokens: 250,
  }),
].join('\n') + '\n'

const rolloutName = 'rollout-2026-12-01T01-00-00-sess-1.jsonl'
await fsp.writeFile(path.join(sessions, rolloutName), rollout)
await fsp.writeFile(path.join(sessions, `${rolloutName}.zst`), zlib.zstdCompressSync(Buffer.from(rollout)))
// A log dropped inside the sessions tree must not be treated as a desktop log.
await fsp.writeFile(
  path.join(sessions, 'noise.log'),
  `${ts1} info ephemeral_generation_token_usage model=gpt-test totalTokens=999999 inputTokens=1 outputTokens=1\n`
)

const ephUnique = `${ts1.replace('01:00', '03:00')} info [ephemeral-generation] ephemeral_generation_token_usage cachedInputTokens=40 event=ephemeral_generation_token_usage feature=desktop_turn inputTokens=70 model=gpt-6-luna outputTokens=10 reasoningOutputTokens=2 totalTokens=80`
const ephSameTurn = `${ts2} info [ephemeral-generation] ephemeral_generation_token_usage cachedInputTokens=20 event=ephemeral_generation_token_usage feature=desktop_turn inputTokens=120 model=gpt-test outputTokens=30 reasoningOutputTokens=5 totalTokens=150`
const ephAmbient = `${ts1.replace('01:00', '04:00')} info [ephemeral-generation] ephemeral_generation_token_usage cachedInputTokens=43500 event=ephemeral_generation_token_usage feature=ambient_suggestions inputTokens=61592 model=gpt-6-luna outputTokens=194 reasoningOutputTokens=0 totalTokens=61786`
const logBody = ['ignore this line', ephUnique, ephSameTurn, ephAmbient, 'user text without usage'].join('\n') + '\n'
await fsp.writeFile(path.join(logs, 'codex-desktop-a.log'), logBody)
await fsp.writeFile(path.join(logs, 'codex-desktop-b.log'), `${ephUnique}\n`)

const { Store } = await import('../src/main/core/store.js')
const store = new Store()
await store.scanAll()
const records = store.dedupedRecords().filter((r) => r.cli === 'codex')
const total = records.reduce((s, r) => s + r.total, 0)

assert.equal(records.length, 3, `expected 3 turns, got ${records.length}`)
assert.equal(total, 330, `expected 330 tokens, got ${total}`)
const models = [...new Set(records.map((r) => r.model))].sort()
assert.deepEqual(models, ['gpt-6-luna', 'gpt-test'])
const keys = records.map((r) => r.dedupKey)
assert.equal(new Set(keys).size, keys.length)

// Archived ambient hours must not return after the parser skipped those lines.
const ambientTs = Date.parse('2026-12-01T04:00:00.000Z')
store.seedHistory('codex', [
  {
    hour: Date.parse('2026-12-01T04:00:00.000Z'),
    cli: 'codex',
    root: process.env.AIMON_CODEX_LOG_ROOT,
    model: 'gpt-6-luna',
    input: 18092,
    output: 194,
    cacheRead: 43500,
    cacheCreate: 0,
    reasoning: 0,
    total: 61786,
    turns: 1,
    parts: [
      {
        dedupKey: `codex|turn|${ambientTs}|gpt-6-luna|61786`,
        input: 18092,
        output: 194,
        cacheRead: 43500,
        cacheCreate: 0,
        reasoning: 0,
        total: 61786,
        turns: 1,
      },
    ],
  },
])
const afterHistory = store.dedupedRecords().filter((r) => r.cli === 'codex')
const afterTotal = afterHistory.reduce((s, r) => s + r.total, 0)
assert.equal(afterHistory.length, 3, `ambient history revived turns: ${afterHistory.length}`)
assert.equal(afterTotal, 330, `ambient history revived tokens: ${afterTotal}`)
console.log('codex local dedup ok', records.length, 'turns', total, 'tokens')
