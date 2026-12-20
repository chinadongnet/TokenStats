import path from 'node:path'
import { app, net } from 'electron'
import { resolveAccessToken } from '../src/main/core/parsers/cursor.js'
import { CLI_ROOTS } from '../src/main/core/paths.js'

app.commandLine.appendSwitch('no-sandbox')

function decodeSub(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return typeof payload?.sub === 'string' ? payload.sub : ''
  } catch {
    return ''
  }
}

app.whenReady().then(async () => {
  try {
    const gh = await net.fetch('https://api.github.com/repos/chinadongnet/TokenStats/releases/latest', {
      headers: { 'User-Agent': 'TokenStats-Verify' },
    })
    console.log('github:', gh.status)

    const token = await resolveAccessToken(path.join(CLI_ROOTS.cursor[0], 'state.vscdb'))
    if (!token) {
      console.log('cursor: no-token')
    } else {
      const sub = decodeSub(token)
      const userId = sub.split('|').pop()
      const cookie = `WorkosCursorSessionToken=${encodeURIComponent(userId + '::' + token)}`
      const res = await net.fetch('https://cursor.com/api/usage-summary', {
        headers: { Cookie: cookie, Accept: 'application/json' },
      })
      console.log('cursor:', res.status)
    }
  } catch (err) {
    console.error('verify-net-fetch error:', err?.message || err)
    process.exitCode = 1
  } finally {
    app.quit()
  }
})
