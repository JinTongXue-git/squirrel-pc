import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { QA_ROOT, launchApp, httpJson } from './harness.mjs'

const require = createRequire(import.meta.url)
const playwrightCore = require(path.join(QA_ROOT, 'tools', 'node_modules', 'playwright-core'))
const outDir = path.join(QA_ROOT, 'evidence', 'qa3-security-poc')
const SANDBOX = path.resolve(path.join(QA_ROOT, 'tmp', `sec-followup-${Date.now()}`))
fs.mkdirSync(SANDBOX, { recursive: true })
const assertInSandbox = (p) => {
  const abs = path.resolve(p)
  if (!abs.toLowerCase().startsWith((SANDBOX + path.sep).toLowerCase())) throw new Error('Guard stop: out of sandbox ' + abs)
  return abs
}

const out = {}
const userDataDir = path.join(SANDBOX, 'appdata')
const ctx = await launchApp('sec-followup', { userDataDir })

let evilServer = null
let edgeCtx = null
try {
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 15000 })
  const apiPort = (await (await ctx.page.evaluate(() => window.nima.getApiInfo())).port)
  const apiBase = `http://127.0.0.1:${apiPort}`
  const v = await ctx.page.evaluate(async () => {
    const v = await window.nima.createVault({ name: 'SEC1复测库' })
    const c = await window.nima.createCategory(v.id, { name: 'C' })
    await window.nima.createEntry(v.id, { categoryId: c.id, title: '复测条目', account: 'acc_x', password: 'CLEAN_EDGE_NO_FLAGS_SENTINEL_555', url: '' })
    return v
  })

  // 1) SEC-01 默认参数、不加任何 disable-features 的真实 Edge（同机 loopback 不同端口跨源）
  const html = `<!doctype html><html><body>test<script>window.run = async (b, vid) => {
    const r = {};
    try { const x = await fetch(b + '/api/vaults/' + vid + '/export'); r.exportStatus = x.status; const j = await x.json(); r.exportBodyHasSecret = JSON.stringify(j).includes('CLEAN_EDGE_NO_FLAGS_SENTINEL_555'); } catch (e) { r.exportError = String(e); }
    try {
      const p = await fetch(b + '/api/vaults/' + vid + '/entries/batch', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ items: [{ categoryId: '', title: 'edge-noflag-csrf', password: 'x' }] }) });
      r.postStatus = p.status;
    } catch (e) { r.postError = String(e); }
    return r;
  };</script></body></html>`
  evilServer = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html) })
  await new Promise((res) => evilServer.listen(0, '127.0.0.1', res))
  const evilOrigin = `http://127.0.0.1:${evilServer.address().port}`
  const edgePath = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p))
  edgeCtx = await playwrightCore.chromium.launchPersistentContext(path.join(SANDBOX, 'edge-profile-clean'), {
    executablePath: edgePath,
    headless: true, // 不传 args / ignoreDefaultArgs，完全默认配置
  })
  const ep = edgeCtx.pages()[0] || (await edgeCtx.newPage())
  await ep.goto(`${evilOrigin}/`)
  out.sec01EdgeDefaultArgs = await ep.evaluate(({ b, vid }) => window.run(b, vid), { b: apiBase, vid: v.id })
  out.sec01EdgeDefaultArgs.browserVersion = bVer(edgeCtx)
  await edgeCtx.close(); edgeCtx = null
  out.sec01EdgeDefaultArgs.note = '真实 Microsoft Edge 默认参数（未传任何 --disable-features），源 ' + evilOrigin + ' 跨源访问 API ' + apiBase
  function bVer(c) { try { return c.browser()?.version() } catch { return 'unknown' } }

  // 2) 正斜杠 '/' 的路径穿越也测一次（跨平台通用 ../）
  const fwdTarget = assertInSandbox(path.join(SANDBOX, 'fwd_slash_escape_dir'))
  const fwdRel = '../../fwd_slash_escape_dir'
  // 先核对 ../ 在当前层级正好落到 fwdTarget
  const computedFwd = path.resolve(userDataDir, 'vaults', fwdRel)
  if (computedFwd.toLowerCase() !== fwdTarget.toLowerCase()) {
    out.fwdSlash = { skipped: true, computedFwd, fwdTarget, reason: '层级计算非预期，护栏停止未发请求' }
  } else {
    const rFwd = await httpJson('POST', `${apiBase}/api/vaults/${encodeURIComponent(fwdRel)}/categories`, { name: '正斜杠穿越分类' })
    out.fwdSlash = {
      encodedSegment: encodeURIComponent(fwdRel),
      httpStatus: rFwd.status,
      computedFwd,
      vaultJsonExists: fs.existsSync(path.join(fwdTarget, 'vault.json')),
      versionsJsonExists: fs.existsSync(path.join(fwdTarget, 'versions.json')),
      insideSandbox: computedFwd.startsWith(SANDBOX + path.sep),
      outsideUserData: !computedFwd.startsWith(userDataDir + path.sep),
    }
  }

  // 3) SEC-07 精确诊断 nima-video://
  const canaryPath = path.join(SANDBOX, 'video_canary_content.txt')
  const canaryText = 'CANARY_FOR_PROTOCOL_HANDLER_888' + Math.random()
  fs.writeFileSync(canaryPath, canaryText, 'utf8')
  const videoUrl = 'nima-video://local/?path=' + encodeURIComponent(canaryPath)
  // 主进程 net.fetch 直接请求自定义协议（绕过渲染进程 CORS，看协议 handler 本身产出）
  const mainFetch = await ctx.main(async ({ net }, url) => {
    try {
      const r = await net.fetch(url)
      const t = await r.text()
      return { ok: true, status: r.status, headers: Object.fromEntries(r.headers.entries()), bodyStart: t.slice(0, 200), hasCanary: t.includes('CANARY_FOR_PROTOCOL_HANDLER_888') }
    } catch (e) { return { error: String(e), stack: e.stack } }
  }, videoUrl)
  // 渲染进程 <video> 标签加载非视频文件（看元素是否拿到文件字节而非网络错误）和 preload/fetch 错误事件
  const rendererVideo = await ctx.page.evaluate(async (u) => {
    return await new Promise((resolve) => {
      const v = document.createElement('video')
      v.preload = 'metadata'
      const done = (evt) => { resolve({ evt, errorCode: v.error?.code || null, networkState: v.networkState, readyState: v.readyState }); v.src = ''; v.remove() }
      v.onloadedmetadata = () => done('loadedmetadata')
      v.onerror = () => done('error')
      v.src = u
      document.body.appendChild(v)
      setTimeout(() => done('timeout'), 3000)
    })
  }, videoUrl)
  // 检查默认 session 的安全警告日志（CSP 等）
  out.sec07VideoProtocol = { videoUrl, mainFetch, rendererVideo, mainFetchHasExactCanary: mainFetch.bodyStart === canaryText }

  // 4) 正向测试正常视频文件路径（用户设置的合法 mp4/webm）是否通过 nima-video 正常播放，防止修复时一刀切误伤合法功能
  fs.writeFileSync(path.join(SANDBOX, 'dummy.mp4'), 'not-real-video-bytes')
  out.sec07DummyMp4 = await ctx.main(async ({ net }, p) => {
    try { const r = await net.fetch('nima-video://local/?path=' + encodeURIComponent(p)); return { status: r.status } } catch (e) { return { error: String(e) } }
  }, path.join(SANDBOX, 'dummy.mp4'))
} finally {
  if (edgeCtx) await edgeCtx.close().catch(() => {})
  if (evilServer) evilServer.close()
  await ctx.close().catch(() => {})
}
fs.writeFileSync(path.join(outDir, 'followup-results.json'), JSON.stringify(out, null, 2), 'utf8')
console.log('FOLLOWUP RESULTS:', JSON.stringify(out, null, 2))
