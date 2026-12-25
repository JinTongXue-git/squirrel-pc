import fs from 'node:fs'
import path from 'node:path'
import { launchApp, QA_ROOT } from './harness.mjs'

const ctx = await launchApp('warn-capture')
const messages = []
try {
  const client = await ctx.page.context().newCDPSession(ctx.page)
  await client.send('Log.enable')
  await client.send('Runtime.enable')
  client.on('Log.entryAdded', (ev) => { messages.push({ source: ev.entry.source, level: ev.entry.level, text: ev.entry.text }) })
  client.on('Runtime.consoleAPICalled', (ev) => {
    messages.push({ source: 'console', level: ev.type, text: ev.args.map((a) => a.value || a.description || '').join(' ') })
  })
  await ctx.page.reload({ waitUntil: 'load' })
  await ctx.page.waitForTimeout(2000)
  const secWarn = messages.filter((m) => /security warning|unsandboxed|content-security-policy|nodeintegration|contextisolation|websecurity/i.test(m.text))
  const out = { allCount: messages.length, securityWarnings: secWarn, envDisable: await ctx.main(() => process.env.ELECTRON_DISABLE_SECURITY_WARNINGS || null), isPackaged: await ctx.main(({ app }) => app.isPackaged) }
  fs.mkdirSync(path.join(QA_ROOT, 'evidence', 'static-scan'), { recursive: true })
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'static-scan', 'electron-runtime-warnings-cdp.json'), JSON.stringify(out, null, 2), 'utf8')
  console.log('ELECTRON WARNINGS CAPTURE:', JSON.stringify(out, null, 2))
} finally {
  await ctx.close().catch(() => {})
}
