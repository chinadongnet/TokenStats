// Decode the ChatGPT desktop cache and, when ~/.codex/auth.json is present,
// refresh the same account usage endpoints the app already calls.
// Prints quota percents and model shares only — never tokens or cookies.
import { refreshChatgptUsage, chatgptResetWindows, chatgptSnapshot, readChatgptCache } from '../src/main/core/chatgptUsage.js'

const cached = await readChatgptCache()
if (!cached.usage?.windows?.length) {
  console.error('no ChatGPT quota windows in the local cache')
  process.exit(1)
}

await refreshChatgptUsage({ force: true })
const snap = chatgptSnapshot()
const windows = chatgptResetWindows()
if (!windows.length) {
  console.error('ChatGPT refresh produced no live quota windows')
  process.exit(1)
}

console.log('source', snap.source)
console.log('plan', snap.planType)
console.log('currentModel', snap.currentModel)
console.log('modelRange', snap.modelRange)
for (const w of windows) {
  console.log(`window ${w.label} used=${w.usedPercent}% left=${w.remainingPercent}% reset=${new Date(w.resetsAt).toISOString()}`)
}
for (const m of snap.models) {
  console.log(`model ${m.model} ${m.percent.toFixed(2)}%`)
}
if (!snap.models.length) {
  console.error('no model usage rows')
  process.exit(1)
}
if (snap.currentModel !== 'gpt-6.3-astra-wm' && !snap.models.some((m) => String(m.model).includes('astra'))) {
  console.error('expected a ChatGPT Astra model in current model or usage rows')
  process.exit(1)
}
console.log('ok')
