// Refresh ChatGPT quota the same way the app does. Workspace token counts and
// model-share allocations are not a statistics source. Prints quota percents
// only — never tokens, cookies, or account identifiers.
import { refreshChatgptUsage, chatgptResetWindows, chatgptSnapshot } from '../src/main/core/chatgptUsage.js'

await refreshChatgptUsage({ force: true, includeBreakdown: false })
const snap = chatgptSnapshot()
const windows = chatgptResetWindows()
if (!windows.length) {
  console.error('ChatGPT refresh produced no live quota windows')
  process.exit(1)
}
if (snap.tokenCountsAvailable || snap.tokens || snap.days) {
  console.error('ChatGPT snapshot still exposes workspace token statistics')
  process.exit(1)
}

console.log('source', snap.source)
console.log('plan', snap.planType)
for (const w of windows) {
  console.log(`window ${w.label} used=${w.usedPercent}% left=${w.remainingPercent}% reset=${new Date(w.resetsAt).toISOString()}`)
}
console.log('ok')
