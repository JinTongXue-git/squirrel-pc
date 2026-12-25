import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const QA_ROOT = path.resolve(__dirname, '..')
export const WORKTREE = process.env.QA_APP_DIR ? path.resolve(process.env.QA_APP_DIR) : path.join(QA_ROOT, 'worktrees', 'pc-qa')
export const ELECTRON_EXE = path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')
const { _electron } = require(path.join(QA_ROOT, 'tools', 'node_modules', 'playwright-core'))

export class CheckError extends Error {
  constructor(message, expected, actual) {
    super(message)
    this.name = 'CheckError'
    this.expected = expected
    this.actual = actual
  }
}

export function assert(cond, message, expected, actual) {
  if (!cond) throw new CheckError(message, expected, actual)
}

export function assertEq(actual, expected, message = '值不相等') {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new CheckError(`${message}：期望 ${e}，实际 ${a}`, expected, actual)
}

export function assertIncludes(haystack, needle, message = '未包含期望内容') {
  const ok = typeof haystack === 'string' ? haystack.includes(needle) : Array.isArray(haystack) && haystack.includes(needle)
  if (!ok) throw new CheckError(`${message}：期望包含 ${JSON.stringify(needle)}，实际 ${JSON.stringify(haystack)?.slice(0, 500)}`, needle, haystack)
}

export async function poll(fn, { timeout = 5000, interval = 80, message = '条件等待超时' } = {}) {
  const start = Date.now()
  let last
  while (Date.now() - start < timeout) {
    try {
      last = await fn()
      if (last) return last
    } catch (err) {
      last = err
    }
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new CheckError(`${message}（${timeout}ms）`, '条件成立', last instanceof Error ? last.message : last)
}

export function realDataDirSnapshot() {
  const appData = process.env.APPDATA
  const out = {}
  for (const name of ['SquirrelVault', 'NimaVault']) {
    const dir = path.join(appData, name)
    if (!fs.existsSync(dir)) {
      out[name] = { exists: false }
      continue
    }
    const files = []
    const walk = (d, depth) => {
      if (depth > 4) return
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name)
        if (ent.isDirectory()) walk(p, depth + 1)
        else if (ent.isFile()) {
          const st = fs.statSync(p)
          // 只记录文件名、大小、mtime，绝不读取用户真实密码内容
          files.push({ rel: path.relative(dir, p), size: st.size, mtimeMs: st.mtimeMs })
        }
      }
    }
    walk(dir, 0)
    out[name] = { exists: true, files }
  }
  return out
}

export function httpJson(method, url, body, headers = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const payload = body !== undefined ? (Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')) : null
    const reqHeaders = { ...headers }
    if (payload && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) reqHeaders['Content-Type'] = 'application/json; charset=utf-8'
    if (payload) reqHeaders['Content-Length'] = payload.length
    const req = httpRequest(u, {
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      let total = 0
      res.on('data', (c) => {
        total += c.length
        if (total < 50 * 1024 * 1024) chunks.push(c)
      })
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        let json = null
        try { json = JSON.parse(buf.toString('utf8')) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buffer: buf, text: buf.toString('utf8'), json })
      })
    })
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

import http from 'node:http'
function httpRequest(u, opts, cb) {
  const headers = { ...(opts.headers || {}) }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'connection')) headers.Connection = 'close'
  return http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, agent: false, ...opts, headers }, cb)
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

const MAIN_INSTRUMENT = ({ shell, dialog, app, BrowserWindow }) => {
  const g = globalThis
  if (g.__qaInstrumented) return true
  g.__qaInstrumented = true
  g.__qa = { openExternal: [], openPath: [], dialogCalls: [], dialogQueue: [], loginItemCalls: [] }
  try {
    app.setLoginItemSettings = (opts) => {
      g.__qa.loginItemCalls.push({ ...(opts || {}), time: Date.now() })
    }
    app.getLoginItemSettings = () => ({ openAtLogin: false, openAsHidden: false, restoreState: false, args: [], launchItems: [], executableWillLaunchAtLogin: false })
  } catch {}
  try {
    shell.openExternal = async (url) => {
      g.__qa.openExternal.push({ url, time: Date.now() })
      return
    }
    if (shell.openPath) {
      shell.openPath = async (p) => {
        g.__qa.openPath.push({ path: p, time: Date.now() })
        return ''
      }
    }
  } catch {}
  try {
    dialog.showOpenDialog = async (...args) => {
      g.__qa.dialogCalls.push({ kind: 'open', time: Date.now() })
      if (g.__qa.dialogQueue.length) return g.__qa.dialogQueue.shift()
      return { canceled: true, filePaths: [] }
    }
    dialog.showOpenDialogSync = () => {
      const next = g.__qa.dialogQueue.length ? g.__qa.dialogQueue.shift() : { canceled: true, filePaths: [] }
      return next.canceled ? undefined : next.filePaths
    }
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  } catch {}
  // 测试窗口完全透明且不挡鼠标，但保持真实位置/尺寸/未最小化以便精确测几何和截图
  const hideWin = (w) => {
    try { w.showInactive() } catch {}
    try { w.setIgnoreMouseEvents(true, { forward: true }) } catch {}
    try { w.setOpacity(0) } catch {}
  }
  app.on('browser-window-created', (_e, w) => {
    hideWin(w)
    try {
      w.webContents.on('did-finish-load', () => hideWin(w))
      w.on('ready-to-show', () => hideWin(w))
      w.on('show', () => { try { w.setOpacity(0); w.setIgnoreMouseEvents(true, { forward: true }) } catch {} })
    } catch {}
  })
  for (const w of BrowserWindow.getAllWindows()) hideWin(w)
  globalThis.__qaHideWindows = () => { for (const w of BrowserWindow.getAllWindows()) hideWin(w) }
  return true
}

export async function launchApp(label, options = {}) {
  const runId = `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const userDataDir = options.userDataDir ? path.resolve(options.userDataDir) : path.join(QA_ROOT, 'tmp', runId)
  fs.mkdirSync(userDataDir, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.SQUIRREL_DEBUG_API
  env.ELECTRON_ENABLE_SECURITY_WARNINGS = '1'
  delete env.ELECTRON_DISABLE_SECURITY_WARNINGS
  Object.assign(env, options.env || {})

  const electronApp = await _electron.launch({
    executablePath: ELECTRON_EXE,
    args: [
      '.',
      `--user-data-dir=${userDataDir}`,
      '--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
    cwd: WORKTREE,
    env,
    timeout: 20000,
  })
  const proc = electronApp.process()
  const pid = proc.pid
  // 父进程退出兜底：强制清理本实例整个进程树，绝不把窗口留在用户桌面上
  const cleanupSync = () => {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 })
    } catch {}
  }
  const onSig = () => { cleanupSync(); process.exit(1) }
  process.once('exit', cleanupSync)
  process.once('SIGINT', onSig)
  process.once('SIGTERM', onSig)
  process.once('uncaughtException', (err) => { console.error(err); try { cleanupSync() } finally { process.exit(1) } })
  const stdout = []
  const stderr = []
  proc.stdout?.on('data', (d) => stdout.push({ t: Date.now(), s: d.toString() }))
  proc.stderr?.on('data', (d) => stderr.push({ t: Date.now(), s: d.toString() }))
  proc.on('exit', (code, signal) => stderr.push({ t: Date.now(), s: `[PROCESS_EXIT code=${code} signal=${signal}]` }))

  await electronApp.evaluate(MAIN_INSTRUMENT)
  if (options.allowVisible !== true) {
    await electronApp.evaluate(() => { globalThis.__qaHideWindows?.() })
    await new Promise((r) => setTimeout(r, 120))
    const opacities = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getOpacity()))
    if (opacities.some((o) => o !== 0)) {
      try { execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
      throw new Error(`测试隐藏保护失效：窗口 opacity=${opacities.join(',')} 不为 0，已立即终止进程树`)
    }
  }
  const parkTimer = null

  const appUserData = await electronApp.evaluate(({ app }) => app.getPath('userData'))
  if (path.resolve(appUserData).toLowerCase() !== path.resolve(userDataDir).toLowerCase()) {
    await electronApp.close().catch(() => {})
    throw new Error(`严重隔离失败：app.getPath(userData)=${appUserData} 与预期隔离目录 ${userDataDir} 不符，已终止`)
  }

  const page = await electronApp.firstWindow()
  page.setDefaultTimeout(8000)
  page.setDefaultNavigationTimeout(8000)
  const consoleLogs = []
  const pageErrors = []
  page.on('console', (msg) => {
    consoleLogs.push({ t: Date.now(), type: msg.type(), text: msg.text(), loc: msg.location() })
  })
  page.on('pageerror', (err) => pageErrors.push({ t: Date.now(), message: err.message, stack: err.stack }))
  page.on('crash', () => pageErrors.push({ t: Date.now(), message: 'RENDERER_CRASH' }))
  await page.waitForLoadState('domcontentloaded')
  await poll(() => page.locator('body').innerText().then((t) => t.trim().length > 0), { timeout: 15000, message: '首屏渲染超时' })

  const ctx = {
    label,
    runId,
    userDataDir,
    electronApp,
    page,
    stdout,
    stderr,
    consoleLogs,
    pageErrors,
    extraProcesses: [],
    async main(fn, arg) {
      return electronApp.evaluate(fn, arg)
    },
    async bounds() {
      return electronApp.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0]
        return {
          bounds: w.getBounds(),
          contentSize: w.getContentSize(),
          isMinimized: w.isMinimized(),
          isVisible: w.isVisible(),
          isFocused: w.isFocused(),
          isMaximized: w.isMaximized(),
          isFullScreen: w.isFullScreen(),
          opacity: w.getOpacity(),
          prefs: w.webContents.getLastWebPreferences(),
          url: w.webContents.getURL(),
        }
      })
    },
    async clipboardRead() {
      return electronApp.evaluate(({ clipboard }) => clipboard.readText())
    },
    async clipboardWrite(text) {
      return electronApp.evaluate(({ clipboard }, t) => clipboard.writeText(t), text)
    },
    async setDialogQueue(queue) {
      return electronApp.evaluate(({ }, q) => { globalThis.__qa.dialogQueue.push(...q) }, queue)
    },
    async getInstrumentState() {
      return electronApp.evaluate(() => ({
        openExternal: globalThis.__qa.openExternal.slice(),
        openPath: globalThis.__qa.openPath.slice(),
        dialogCalls: globalThis.__qa.dialogCalls.slice(),
      }))
    },
    async clearInstrument() {
      return electronApp.evaluate(() => {
        globalThis.__qa.openExternal.length = 0
        globalThis.__qa.openPath.length = 0
      })
    },
    async apiBase() {
      // 从监听端口里找到属于本实例 Electron 进程树的 API 端口
      const { execFileSync } = await import('node:child_process')
      const out = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8' })
      const pids = new Set([proc.pid])
      try {
        const wmi = execFileSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -in @(${proc.pid}) } | Select-Object -ExpandProperty ProcessId`], { encoding: 'utf8' })
        for (const line of wmi.split(/\r?\n/)) { const n = Number(line.trim()); if (n) pids.add(n) }
      } catch {}
      const candidatePorts = new Set()
      for (const line of out.split(/\r?\n/)) {
        const m = line.trim().match(/^TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i)
        if (m && pids.has(Number(m[2]))) candidatePorts.add(Number(m[1]))
      }
      for (const port of candidatePorts) {
        try {
          const r = await httpJson('GET', `http://127.0.0.1:${port}/api/status`, undefined, {}, 1500)
          if (r.json && (r.json.name === 'squirrel-vault' || r.json?.data?.name === 'squirrel-vault')) {
            return { port, url: `http://127.0.0.1:${port}`, status: r.json }
          }
        } catch {}
      }
      // 兜底扫 38470..38479 后用 PID 对照
      for (let port = 38470; port <= 38479; port++) {
        try {
          const r = await httpJson('GET', `http://127.0.0.1:${port}/api/status`, undefined, {}, 500)
          if (r.json && (r.json.name === 'squirrel-vault' || r.json?.data?.name === 'squirrel-vault')) {
            return { port, url: `http://127.0.0.1:${port}`, status: r.json, ambiguousFallback: true }
          }
        } catch {}
      }
      throw new Error('未找到本实例本地 API 端口')
    },
    async screenshot(name, opts = {}) {
      const dir = opts.dir || path.join(QA_ROOT, 'evidence', 'screenshots')
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, name.endsWith('.jpg') || name.endsWith('.png') ? name : `${name}.jpg`)
      const maxWidth = opts.maxWidth || 1280
      const quality = opts.quality || 85
      const b64 = await electronApp.evaluate(async ({ BrowserWindow }, { maxWidth, quality }) => {
        const w = BrowserWindow.getAllWindows()[0]
        if (!w) return null
        // 最小化时恢复（showInactive 不抢焦点）以便 own_surface 渲染
        if (w.isMinimized()) { w.restore(); w.showInactive() }
        try { w.setOpacity(0) } catch {}
        // 透明/遮挡时强制合成器重绘，杜绝拍到上一帧旧画面
        w.webContents.invalidate()
        await new Promise((r) => setTimeout(r, 150))
        const img = await w.webContents.capturePage()
        const size = img.getSize()
        const targetW = Math.min(maxWidth, size.width)
        const targetH = Math.round(size.height * (targetW / size.width))
        const resized = size.width > maxWidth ? img.resize({ width: targetW, height: targetH, quality: 'best' }) : img
        return resized.toJPEG(quality).toString('base64')
      }, { maxWidth, quality })
      if (!b64) throw new Error('截图失败：无窗口')
      const buf = Buffer.from(b64, 'base64')
      fs.writeFileSync(file, buf)
      return { file, sha256: sha256(buf), bytes: buf.length }
    },
    async ensureCleanUi() {
      try {
        for (let i = 0; i < 6; i++) {
          const closeBtn = page.locator('.modal.show button').filter({ hasText: /^(取消|完成|知道了|关闭)$/ }).last()
          if (await closeBtn.count() && await closeBtn.isVisible().catch(() => false)) {
            await closeBtn.click({ timeout: 1200 }).catch(() => {})
            await new Promise((r) => setTimeout(r, 80))
          } else break
        }
        const left = await page.locator('.modal.show').count().catch(() => 0)
        if (left > 0) {
          await page.reload({ timeout: 8000 }).catch(() => {})
          await page.locator('button.vault-new, .side-btn').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        }
      } catch {}
    },
    async close() {
      try { clearInterval(parkTimer) } catch {}
      try { await electronApp.close() } catch { cleanupSync() }
      try { process.removeListener('exit', cleanupSync); process.removeListener('SIGINT', onSig); process.removeListener('SIGTERM', onSig) } catch {}
      // 若仍有残留子进程，强杀该测试进程树
      try { if (!proc.killed) execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 3000 }) } catch {}
    },
    logsSnapshot() {
      return {
        console: consoleLogs.slice(-200),
        pageErrors: pageErrors.slice(-50),
        stderr: stderr.slice(-120),
        stdout: stdout.slice(-120),
      }
    },
  }
  return ctx
}

export class Suite {
  constructor(name, evidenceSubdir) {
    this.name = name
    this.evidenceDir = path.join(QA_ROOT, 'evidence', evidenceSubdir)
    fs.mkdirSync(this.evidenceDir, { recursive: true })
    this.resultsFile = path.join(this.evidenceDir, 'results.json')
    if (fs.existsSync(this.resultsFile)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      fs.copyFileSync(this.resultsFile, path.join(this.evidenceDir, `results.prev-${stamp}.json`))
    }
    this.results = []
    this.runId = `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`
  }

  async run(id, title, priority, fn, options = {}) {
    const start = Date.now()
    const rec = { id, title, priority, category: options.category || 'functional', startedAt: new Date(start).toISOString(), status: 'UNKNOWN' }
    try {
      const evidence = await fn()
      rec.status = 'PASS'
      rec.evidence = evidence || null
    } catch (err) {
      rec.status = options.soft ? 'FAIL' : 'FAIL'
      rec.error = { name: err.name, message: err.message, expected: err.expected, actual: err.actual, stack: String(err.stack || '').split('\n').slice(0, 8).join('\n') }
      if (options.ctx) {
        try {
          rec.screenshot = await options.ctx.screenshot(`FAIL-${id}.png`, { maxWidth: 1440, dir: this.evidenceDir })
          rec.logs = options.ctx.logsSnapshot()
          rec.domText = (await options.ctx.page.locator('body').innerText()).slice(0, 3000)
        } catch (e) {
          rec.captureError = String(e)
        }
      }
      if (options.ctx?.ensureCleanUi) await options.ctx.ensureCleanUi()
    } finally {
      rec.durationMs = Date.now() - start
      rec.evidenceDir = this.evidenceDir
      this.results.push(rec)
      fs.writeFileSync(this.resultsFile, JSON.stringify({ suite: this.name, runId: this.runId, updatedAt: new Date().toISOString(), results: this.results }, null, 2), 'utf8')
      console.log(`[${rec.status}] ${id} ${title} (${rec.durationMs}ms)${rec.status === 'FAIL' ? ' :: ' + rec.error.message : ''}`)
    }
    return rec
  }
}

export async function launchWithTrace(label, options = {}) {
  const ctx = await launchApp(label, options)
  try {
    await ctx.electronApp.context().tracing.start({ screenshots: true, snapshots: true, sources: false })
    ctx.traceDir = path.join(QA_ROOT, 'evidence', 'traces')
    fs.mkdirSync(ctx.traceDir, { recursive: true })
  } catch (e) {
    ctx.traceError = String(e)
  }
  return ctx
}

export async function closeWithTrace(ctx, name, stopTrace = true) {
  if (!ctx) return
  try {
    if (stopTrace && !ctx.traceError) {
      const p = path.join(ctx.traceDir || path.join(QA_ROOT, 'evidence', 'traces'), `${name}.zip`)
      await ctx.electronApp.context().tracing.stop({ path: p })
    }
  } catch {}
  await ctx.close()
}
