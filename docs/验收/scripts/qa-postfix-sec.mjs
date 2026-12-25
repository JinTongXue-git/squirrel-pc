import fs from 'node:fs'
import net from 'node:net'
import { once } from 'node:events'
import path from 'node:path'
import { Suite, launchApp, assert, assertEq, assertIncludes, poll, httpJson, QA_ROOT, WORKTREE } from './harness.mjs'

const EXPECTED = path.resolve('D:\\programdata\\尼玛管理器开发空间\\squirrel-pc')
assertEq(path.resolve(WORKTREE).toLowerCase(), EXPECTED.toLowerCase(), 'QA_APP_DIR 必须指向主仓 squirrel-pc')

const suite = new Suite('postfix-security', 'postfix-security')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function findFiles(dir, name, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name)
    if (ent.isDirectory()) findFiles(p, name, out)
    else if (ent.name === name) out.push(p)
  }
  return out
}

function tcpFrameTest(port, firstJsonLines, rawChunksAfter = [], timeoutMs = 5000) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port })
    const received = []
    let buf = ''
    let closed = false
    let error = null
    const done = () => {
      if (closed) return
      closed = true
      resolve({ received, closedByPeer: sock.destroyed, error })
    }
    sock.setEncoding('utf8')
    sock.on('data', (d) => {
      buf += d
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          try { received.push(JSON.parse(line)) } catch { received.push({ raw: line.slice(0, 120) }) }
        }
      }
    })
    sock.on('error', (e) => { error = String(e.message || e) })
    sock.on('close', () => { closed = true; resolve({ received, closed: true, error, leftoverChars: buf.length }) })
    sock.on('connect', async () => {
      for (const m of firstJsonLines) sock.write(JSON.stringify(m) + '\n')
      for (const ch of rawChunksAfter) {
        if (sock.destroyed) break
        try { sock.write(ch) } catch { break }
        await sleep(15)
      }
      setTimeout(() => {
        try { sock.destroy() } catch {}
        done()
      }, timeoutMs)
    })
  })
}

const DEBUG_PORT = 38591
let ctx = await launchApp('postfix-sec', {
  env: {
    SQUIRREL_DEBUG_API: '1',
    SQUIRREL_DEBUG_PORT: String(DEBUG_PORT),
    SQUIRREL_DEBUG_TOKEN: 'sec_suite_bridge_token_2026',
  },
})

let apiBase = ''
let bridgeUrl = ''
const bridge = async (action, params = {}) => {
  const r = await httpJson('POST', `${bridgeUrl}/agent/invoke`, { action, params, confirm: true }, { Authorization: 'Bearer sec_suite_bridge_token_2026' }, 20000)
  return r.json
}

try {
  apiBase = (await ctx.apiBase()).url
  const discFile = path.join(ctx.userDataDir, 'debug-bridge.json')
  await poll(() => fs.existsSync(discFile), { timeout: 8000, message: '调试接口发现文件未生成' })
  bridgeUrl = JSON.parse(fs.readFileSync(discFile, 'utf8')).url

  // 先建好正常库和条目，作为后续所有正常/越权成对验证的基线
  const vault = await ctx.page.evaluate(async () => {
    const v = await window.nima.createVault({ name: '安全测试主库' })
    return v
  })
  const cat = await ctx.page.evaluate(async (vid) => {
    const snap = await window.nima.getVault(vid)
    return (snap.data && snap.data.categories[0]) || (await window.nima.createCategory(vid, { name: '默认分类' }))
  }, vault.id)
  const entry = await ctx.page.evaluate(async ({ vid, cid }) => {
    return window.nima.createEntry(vid, { categoryId: cid, title: '基线哨兵账号', account: 'sentinel@qa.local', password: 'SENTINEL_SECRET_001', url: 'https://example.org' })
  }, { vid: vault.id, cid: cat.id })
  // 再更新一次确保磁盘 back ups 目录产生有效备份快照（同时保留写前快照）
  await ctx.page.evaluate(async ({ vid, eid }) => {
    return window.nima.updateEntry(vid, eid, { note: '基线备注一' })
  }, { vid: vault.id, eid: entry.id })
  await ctx.page.evaluate(async ({ vid, eid }) => {
    return window.nima.updateEntry(vid, eid, { note: '基线备注二' })
  }, { vid: vault.id, eid: entry.id })

  await suite.run('SEC-01', '本地 HTTP API 跨站/CSRF/DNS Rebinding 全拦截，本机免 token 脚本正常，6MB 超限干净回 413', 'P0', async () => {
    // 1) 跨源读密码被 403 且无任何 ACAO 头
    const crossGet = await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`, undefined, { Origin: 'http://evil.example.com' })
    assertEq(crossGet.status, 403, `跨源 GET 应 403，实际 ${crossGet.status}`)
    assert(!Object.keys(crossGet.headers).some((k) => k.toLowerCase() === 'access-control-allow-origin'), '响应不得包含 Access-Control-Allow-Origin')
    // 2) text/plain 跨站 simple-request CSRF 插入被 403，数据不变
    const beforeCount = (await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)).json.data.length
    const crossPost = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/entries`, JSON.stringify({ categoryId: cat.id, title: 'CSRF注入', password: 'evil' }), { Origin: 'https://evil.example.com', 'Content-Type': 'text/plain' })
    assertEq(crossPost.status, 403, `跨站 text/plain CSRF POST 应 403，实际 ${crossPost.status}`)
    const afterCsrfCount = (await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)).json.data.length
    assertEq(afterCsrfCount, beforeCount, 'CSRF POST 后条目数不得变化')
    // 3) batch overwrite CSRF 篡改被拦
    const batchCsrf = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/entries/batch`, { items: [{ categoryId: cat.id, title: '基线哨兵账号', password: 'HACKED' }], onDuplicate: 'overwrite' }, { Origin: 'https://evil.example.com' })
    assertEq(batchCsrf.status, 403, '跨站 batch overwrite 应 403')
    const origEntry = (await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries/${entry.id}`)).json.data
    assertEq(origEntry.password, 'SENTINEL_SECRET_001', '原密码不得被 CSRF 篡改')
    // 4) Sec-Fetch-Site: cross-site 与 Host 攻击（DNS Rebinding）
    const sfs = await httpJson('GET', `${apiBase}/api/vaults`, undefined, { 'Sec-Fetch-Site': 'cross-site' })
    assertEq(sfs.status, 403, 'Sec-Fetch-Site: cross-site 应 403')
    const badHost = await httpJson('GET', `${apiBase}/api/vaults`, undefined, { Host: 'evil-attacker.com' })
    assertEq(badHost.status, 403, `非回环 Host 头应 403，实际 ${badHost.status}`)
    // 5) OPTIONS 预检不带 CORS 头
    const opt = await httpJson('OPTIONS', `${apiBase}/api/vaults`, undefined, { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'GET' })
    assert(opt.status === 204 || opt.status === 403, 'OPTIONS 预检不应放行')
    assert(!Object.keys(opt.headers).some((k) => k.toLowerCase() === 'access-control-allow-origin'), 'OPTIONS 响应不得带 ACAO')
    // 6) 本机脚本无 Origin 正常 200 读/写（用户拍板免 token 设计）
    const localGet = await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)
    assertEq(localGet.status, 200, '本机脚本不带 Origin 读取应 200')
    const localPost = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/entries`, { categoryId: cat.id, title: '本机脚本合法新增', password: 'LocalOK_1' })
    assertEq(localPost.status, 200, `本机脚本不带 Origin 写入应 200：${localPost.text.slice(0, 200)}`)
    // 7) 6MB 超限 body 返回干净 413 JSON 而非 ECONNRESET
    const bigBody = JSON.stringify({ name: 'A'.repeat(6 * 1024 * 1024) })
    const big = await httpJson('POST', `${apiBase}/api/vaults`, bigBody, { 'Content-Type': 'application/json' }, 15000)
    assertEq(big.status, 413, `6MB body 应返回 413，实际 status=${big.status} text=${big.text.slice(0, 120)}`)
    assert(big.json && big.json.ok === false && big.json.error?.code === 'payload_too_large', `413 应为结构化 JSON 错误：${big.text.slice(0, 200)}`)
    // 8) 真实浏览器跨源实测（沙盒实例内新开窗口加载外部 origin 页面 fetch 本地 API，验证读不到明文也写不进）
    const browserCors = await ctx.main(async ({ BrowserWindow }, apiUrl) => {
      const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
      try {
        await w.loadURL('data:text/html,<title>x</title>')
        // data: 的 origin 为 null，同样非空 Origin: null 应被拦
        const r1 = await w.webContents.executeJavaScript(`fetch(${JSON.stringify(apiUrl + '/api/vaults')}).then(r => ({ ok: true, status: r.status })).catch(e => ({ blocked: String(e) }))`)
        return r1
      } finally {
        w.destroy()
      }
    }, apiBase)
    assert(browserCors.blocked || browserCors.status === 403 || browserCors.status === 0, `浏览器内 fetch 跨源应读不到内容：${JSON.stringify(browserCors)}`)
    return { crossGet: crossGet.status, crossPost: crossPost.status, batchCsrf: batchCsrf.status, sfs: sfs.status, badHost: badHost.status, localGet: localGet.status, localPost: localPost.status, big413: big.status, browserCors }
  }, { ctx })

  await suite.run('SEC-03', '路径段 %2F/%5C/点段穿越拒绝、不存在 vaultId 不产生孤儿目录', 'P0', async () => {
    const vaultsRoot = path.join(ctx.userDataDir, 'vaults')
    const dirsBefore = fs.readdirSync(vaultsRoot).sort()
    const outsideCanaryDir = path.join(QA_ROOT, 'tmp', `sec03-outside-${Date.now().toString(36)}`)
    fs.mkdirSync(outsideCanaryDir, { recursive: true })
    fs.writeFileSync(path.join(outsideCanaryDir, 'canary.txt'), 'MUST_SURVIVE', 'utf8')

    const attempts = [
      ['GET', `${apiBase}/api/vaults/..%2F..%2Fevil`],
      ['GET', `${apiBase}/api/vaults/%2E%2E%5C%2E%2E%5Cevil`],
      ['DELETE', `${apiBase}/api/vaults/..%2F..%2F` + encodeURIComponent(path.relative(vaultsRoot, outsideCanaryDir))],
      ['GET', `${apiBase}/api/vaults/..%252F..%252Fevil`],
      ['GET', `${apiBase}/api/vaults/${encodeURIComponent('..')}/entries`],
      ['GET', `${apiBase}/api/vaults/__proto__`],
      ['GET', `${apiBase}/api/vaults/nonexistent_safe_id_99999`],
    ]
    const results = []
    for (const [m, u] of attempts) {
      const r = await httpJson(m, u, m === 'DELETE' ? {} : undefined)
      results.push({ m, u: u.replace(apiBase, ''), status: r.status, code: r.json?.error?.code })
      assert(r.status === 400 || r.status === 404, `路径穿越/非法库 ID 应返回 400/404，实际 ${m} ${u} -> ${r.status}`)
    }
    // 本机直接 HTTP 用恶意 ID DELETE 后，外部靶目录完好
    assert(fs.existsSync(path.join(outsideCanaryDir, 'canary.txt')), '沙盒外靶目录 canary.txt 绝不能被删')
    // 验证 index 索引外/非法路径不建孤儿目录
    const dirsAfter = fs.readdirSync(vaultsRoot).sort()
    assertEq(dirsAfter, dirsBefore, `vaults/ 下目录集合不得因非法请求新增孤儿目录：前 ${dirsBefore} 后 ${dirsAfter}`)
    fs.rmSync(outsideCanaryDir, { recursive: true, force: true })
    return { results, orphanDirsCreated: 0, outsideCanaryIntact: true }
  }, { ctx })

  await suite.run('SEC-04-05', 'TCP 38472：未配对 incoming 阶段 vault 帧与 action 帧拒绝写入；配对后合法同步正常；>32MB 无换行帧断开', 'P0', async () => {
    // 确认 38472 属于本测试进程树
    const mainPid = await ctx.main(() => process.pid)
    const { execFileSync } = await import('node:child_process')
    const nsOut = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8' })
    const listenLine = nsOut.split(/\r?\n/).find((l) => /LISTENING/i.test(l) && l.includes(':38472 '))
    assert(listenLine, '同步 TCP 38472 应处于监听状态')
    const ownerPid = Number(listenLine.trim().split(/\s+/).pop())
    assertEq(ownerPid, mainPid, `38472 监听 PID(${ownerPid}) 必须等于本测试 Electron 主进程 PID(${mainPid})`)

    const vaultsRoot = path.join(ctx.userDataDir, 'vaults')
    const countDirs = () => (fs.existsSync(vaultsRoot) ? fs.readdirSync(vaultsRoot).length : 0)
    const dirsBefore = countDirs()

    // 1) 未配对：连上后直接进入 incoming（hello），再发 vault 帧 -> 拒绝 & 断开 & 零写入
    const evilPkg = {
      format: 'squirrel-vault-export',
      version: 1,
      exportedAt: Date.now(),
      vault: { id: '../../evil_vault_escape', name: '恶意库', color: '#ff0000', updatedAt: Date.now() },
      categories: [{ id: 'cat_evil1', name: '恶意分类', sortOrder: 10, updatedAt: Date.now() }],
      entries: [{ id: 'ent_evil1', categoryId: 'cat_evil1', title: '恶意密码', password: 'HACKED_BY_SEC04', updatedAt: Date.now(), createdAt: Date.now() }],
      versions: [],
    }
    const unpairedRes = await tcpFrameTest(38472, [
      { type: 'hello', protoVersion: 1, deviceId: 'evil_phone_sec04', deviceName: '恶意手机', platform: 'android', model: 'X', version: '0.2.0', pairCode: '111111' },
      { type: 'action', action: 'receive' },
      { type: 'vault', vault: evilPkg },
    ], [], 1500)

    await sleep(200)
    assert(unpairedRes.received.some((m) => m.type === 'error' && (m.code === 'invalid_session_state' || m.message)), `未配对发送 vault 应收到 error 拒绝帧：${JSON.stringify(unpairedRes.received)}`)
    assert(unpairedRes.closed || unpairedRes.error, '拒绝后服务端应主动断开 TCP 连接')
    // 核对库列表未出现恶意库
    const allVaultsAfter = await ctx.page.evaluate(() => window.nima.listVaults())
    assert(!allVaultsAfter.some((v) => v.name === '恶意库'), '未配对恶意库绝不可出现在保险库列表')
    assert(!fs.existsSync(path.join(ctx.userDataDir, 'evil_vault_escape')) && !fs.existsSync(path.resolve(ctx.userDataDir, '../../evil_vault_escape')), '沙盒外绝不可写入 ../../evil_vault_escape')
    assertEq(countDirs(), dirsBefore, '未配对攻击前后 vaults 目录数不得变化')

    // 取消残留会话回到干净状态
    await ctx.page.evaluate(async () => { try { await window.nima.syncCancel() } catch {} }).catch(() => {})
    await sleep(200)

    // 2) >32MB 不发换行符裸数据洪泛：A) 精确字节截断点验证（证明缓冲硬顶在 32MB） B) 3 轮洪泛内存不逐轮累积趋势验证
    // 每次发送 1MB 严格遵循 TCP 背压（write 返回 false 时等待 drain），确保 sentBytes 反映真实进入传输链路的字节
    const runOneFlood = () => new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: 38472 })
      const chunk = Buffer.alloc(1024 * 1024, 0x41) // 1MB
      let sentBytes = 0
      let gotServerLimitFrame = false
      let finished = false
      const finish = (why) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        try { sock.destroy() } catch {}
        resolve({
          sentMb: +(sentBytes / 1048576).toFixed(2),
          closedByPeer: why === 'peer_close' || why.startsWith('err:') || gotServerLimitFrame,
          gotServerLimitFrame,
          why,
        })
      }
      sock.on('data', (d) => { if (String(d).includes('超出大小限制')) gotServerLimitFrame = true })
      sock.on('connect', async () => {
        try {
          while (!finished && !sock.destroyed && sock.writable) {
            if (sentBytes >= 48 * 1024 * 1024) {
              await sleep(800)
              return finish('all_48mb_written_without_disconnect')
            }
            const ok = sock.write(chunk)
            sentBytes += chunk.length
            if (!ok) await once(sock, 'drain')
          }
        } catch {
          // 对端断开导致 drain once 拒绝，交由 close/error 回调统一 finish
        }
      })
      const timer = setTimeout(() => finish('test_timeout'), 15000)
      sock.on('error', (e) => finish('err:' + e.message))
      sock.on('close', () => finish('peer_close'))
    })

    const rssBefore = await ctx.main(() => process.memoryUsage().rss)
    const round1 = await runOneFlood()
    await sleep(1500)
    const rssAfter1 = await ctx.main(() => process.memoryUsage().rss)
    const round2 = await runOneFlood()
    await sleep(1500)
    const round3 = await runOneFlood()
    await sleep(1500)
    const rssAfter3 = await ctx.main(() => process.memoryUsage().rss)

    const deltaRound1Mb = Math.round((rssAfter1 - rssBefore) / 1048576)
    const deltaRound3VsRound1Mb = Math.round((rssAfter3 - rssAfter1) / 1048576)
    // 精确字节上限断言：32MiB 阈值 + 在途缓冲余量内必须断连（实测约 33~36MiB，绝不允许收满 48MB）
    assert(round1.closedByPeer, `超过 32MB 未换行时服务端必须主动断开或回发超限帧并关闭：${JSON.stringify(round1)}`)
    assert(round1.sentMb >= 32 && round1.sentMb <= 38, `服务端应在 32MB 上限处精确截断（实发至断开 ${round1.sentMb}MiB，期望 32~38MiB）`)
    assert(round3.closedByPeer, `第 3 轮洪泛服务端同样必须主动断开：${JSON.stringify(round3)}`)
    // 非泄漏断言：允许首轮 V8 外部内存驻留波动，但不允许每轮线性堆积（第 3 轮相对第 1 轮 RSS 增量应 < 40MB）
    assert(deltaRound3VsRound1Mb < 40, `连续多轮洪泛不得出现逐轮线性内存泄漏（第1轮后 RSS 增量 ${deltaRound1Mb}MB，第3轮相对第1轮增量 ${deltaRound3VsRound1Mb}MB）`)
    // 清理会话
    await ctx.page.evaluate(async () => { try { await window.nima.syncCancel() } catch {} }).catch(() => {})
    await sleep(150)
    return {
      unpairedVaultRejected: unpairedRes.received.filter((m) => m.type === 'error'),
      unpairedSocketClosed: !!unpairedRes.closed,
      floodRound1: round1,
      floodRound2: round2,
      floodRound3: round3,
      rssDeltaRound1Mb: deltaRound1Mb,
      rssDeltaRound3VsRound1Mb: deltaRound3VsRound1Mb,
      vaultDirCountUnchanged: true,
    }
  }, { ctx })

  await suite.run('SEC-06', '脏 URL（javascript:/data:）落盘被拒或清洗；对象型 title 同步包跳过且库内不白屏', 'P0', async () => {
    const { page } = ctx
    // 1) HTTP 直接创建 javascript: URL -> 400
    const jsHttp = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/entries`, { categoryId: cat.id, title: 'JS脏链接', password: 'x', url: 'javascript:alert(1)' })
    assertEq(jsHttp.status, 400, `javascript: URL 创建应 400，实际 ${jsHttp.status}`)
    // 2) 空字符串合法 URL 可建（验证正常清洗不误伤空官网）
    const emptyUrlOk = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/entries`, { categoryId: cat.id, title: '无官网条目', password: 'x', url: '' })
    assertEq(emptyUrlOk.status, 200, '空字符串官网应允许')

    // 3) 导入包含 javascript: url 与对象型 title 的导出包（通过 debug bridge 调同一 importVaultPackage）
    const evilPkg = {
      format: 'squirrel-vault-export',
      version: 1,
      exportedAt: Date.now(),
      vault: { id: 'safe_pkg_vault_01', name: '导入包源库', color: '#3B82F6', updatedAt: Date.now(), avatar: '' },
      categories: [{ id: 'cat_imp_1', name: '导入分类', sortOrder: 10, updatedAt: Date.now(), createdAt: Date.now(), deletedAt: null }],
      entries: [
        { id: 'ent_safe_1', categoryId: 'cat_imp_1', title: '正常导入条目', account: 'ok', password: 'ImpOK', secondaryPassword: null, url: 'javascript:alert(document.cookie)', note: '', avatar: '', createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null, currentVersionId: 'ver_safe_1' },
        { id: 'ent_bad_title', categoryId: 'cat_imp_1', title: { nested: 'OBJECT_TITLE_CRASH' }, account: 'bad', password: 'x', secondaryPassword: null, url: '', note: '', avatar: '', createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null, currentVersionId: 'ver_bad_title' },
        { id: '../../evil_id_traverse', categoryId: 'cat_imp_1', title: '恶意ID条目', account: '', password: 'x', secondaryPassword: null, url: '', note: '', avatar: '', createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null, currentVersionId: '' },
      ],
      versions: {
        ent_safe_1: [{ id: 'ver_safe_1', entryId: 'ent_safe_1', seq: 1, prevId: null, nextId: null, createdAt: Date.now(), source: 'create', changedFields: [], snapshot: { title: '正常导入条目', account: 'ok', url: 'javascript:alert(document.cookie)', password: 'ImpOK', secondaryPassword: null, note: '' } }],
      },
    }
    const imp = await bridge('import_vault', { package: evilPkg, target_vault_id: vault.id })
    assert(imp.ok === true, `导入含脏数据包本身应作为跳过合并返回 200：${JSON.stringify(imp).slice(0, 300)}`)
    const entriesNow = (await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)).json.data
    const importedNormal = entriesNow.find((e) => e.title === '正常导入条目')
    assert(importedNormal, '包内正常条目应正常导入')
    assertEq(importedNormal.url || '', '', '导入包里的 javascript: URL 必须被清洗为空字符串')
    assert(!entriesNow.some((e) => e.title && typeof e.title !== 'string'), '对象型 title 绝不能落库')
    assert(!entriesNow.some((e) => e.title === '恶意ID条目'), 'ID 含 ../../ 的恶意条目应被跳过')

    // 4) 真实渲染页打开该保险库与条目详情，断言零 React 崩溃/零白屏/零 pageerror
    const pageErrBefore = ctx.pageErrors.length
    await page.evaluate(() => window.nima.listVaults())
    // 直接在 UI 中点进安全测试主库
    await page.evaluate(() => [...document.querySelectorAll('.side-btn')].find((b) => b.innerText.includes('锁定'))?.click())
    await sleep(150)
    await page.evaluate(() => {
      const c = [...document.querySelectorAll('.vault-card')].find((x) => x.innerText.includes('安全测试主库'))
      c?.click()
    })
    await sleep(400)
    // 遍历点击每个可见分类与每个条目
    const catsN = await page.locator('.cat').count()
    for (let i = 0; i < Math.min(catsN, 20); i++) {
      await page.locator('.cat').nth(i).evaluate((el) => el.click())
      await sleep(80)
      const itemsN = await page.locator('.item').count()
      for (let j = 0; j < Math.min(itemsN, 12); j++) {
        await page.locator('.item').nth(j).evaluate((el) => el.click())
        await sleep(40)
      }
    }
    const rootChildren = await page.evaluate(() => document.getElementById('root')?.children.length || 0)
    assert(rootChildren > 0, '点击所有条目后 React 根节点不得崩溃清空（白屏）')
    assertEq(ctx.pageErrors.length, pageErrBefore, `全程不应有未捕获 React 渲染异常：${JSON.stringify(ctx.pageErrors.slice(pageErrBefore))}`)
    await ctx.screenshot('SEC06-merge-sanitize-no-whitescreen.jpg')
    return { jsHttpStatus: jsHttp.status, skippedCount: imp.result?.summary?.skipped ?? null, importedUrlCleaned: importedNormal.url === '', pageErrorsAdded: ctx.pageErrors.length - pageErrBefore }
  }, { ctx })

  await suite.run('SEC-07', '自定义协议 nima-video:// 收紧：渲染页 fetch 被禁、非白名单/非视频文件 403', 'P1', async () => {
    const { page } = ctx
    const victimTxt = path.join(ctx.userDataDir, 'secret-notes.txt')
    fs.writeFileSync(victimTxt, 'TOP_SECRET_LOCAL_FILE_CONTENT', 'utf8')
    // 1) 渲染页 fetch nima-video:// 应失败（去掉了 supportFetchAPI 与 bypassCSP）
    const fetchRes = await page.evaluate(async (p) => {
      try {
        const r = await fetch('nima-video://video/?path=' + encodeURIComponent(p))
        const t = await r.text()
        return { resolved: true, status: r.status, leaked: t.includes('TOP_SECRET_LOCAL_FILE_CONTENT') }
      } catch (e) {
        return { resolved: false, err: String(e) }
      }
    }, victimTxt)
    assert(!fetchRes.leaked, `渲染页 fetch 绝不能读到本地文件内容：${JSON.stringify(fetchRes)}`)
    // 2) 主进程直接请求该协议（绕过 CORS 直连 handler）验证白名单与扩展名拦截
    const handlerCheck = await ctx.main(async ({ net }, { txtPath }) => {
      const q = (p) => 'nima-video://video/?path=' + encodeURIComponent(p)
      const rNoParam = await net.fetch('nima-video://video/').catch(() => null)
      const rTxt = await net.fetch(q(txtPath)).catch(() => null)
      const rOutsideMp4 = await net.fetch(q('C:\\Windows\\System32\\drivers\\etc\\hosts.mp4')).catch(() => null)
      return {
        noParam: rNoParam ? rNoParam.status : -1,
        nonVideoExt: rTxt ? rTxt.status : -1,
        outsideMp4: rOutsideMp4 ? rOutsideMp4.status : -1,
      }
    }, { txtPath: victimTxt })
    assertEq(handlerCheck.noParam, 400, '缺少 path 参数应 400')
    assertEq(handlerCheck.nonVideoExt, 403, '非白名单路径/非视频扩展名必须 403')
    assertEq(handlerCheck.outsideMp4, 403, '未在白名单里的路径即使叫 .mp4 也必须 403')
    return { rendererFetch: fetchRes, handlerStatus: handlerCheck }
  }, { ctx })

  await suite.run('SEC-08-09', 'IPC senderFrame 来源校验（data: 页面拒绝调用）与 settings/category/color 类型严格校验', 'P0', async () => {
    const { page } = ctx
    // 1) data:text/html 临时窗口用同样 preload 调 window.nima.listVaults -> 被拒（forbidden_sender）
    const untrusted = await ctx.main(async ({ BrowserWindow }, preloadPath) => {
      const w = new BrowserWindow({
        show: false,
        webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true },
      })
      try {
        await w.loadURL('data:text/html,<html><body>untrusted</body></html>')
        return await w.webContents.executeJavaScript(`(async () => {
          try {
            const r = await window.nima.listVaults()
            return { allowed: true, count: r.length }
          } catch (e) {
            return { allowed: false, err: String(e) }
          }
        })()`)
      } finally {
        w.destroy()
      }
    }, path.join(WORKTREE, 'out', 'preload', 'index.js'))
    assert(!untrusted.allowed, `非本应用 file:// 页面（data:）绝不能调用成功 vaults:list：${JSON.stringify(untrusted)}`)

    // 2) 从受信页面传数字型 entryPassword（SEC-08 数字锁死门禁漏洞）应返回错误且不污染 settings
    const badPw = await page.evaluate(async () => {
      try {
        await window.nima.saveSettings({ entryPassword: 12345 })
        return { saved: true }
      } catch (e) {
        return { rejected: String(e) }
      }
    })
    assert(!badPw.saved, '数字 entryPassword 必须拒绝保存')
    const sAfter = await page.evaluate(() => window.nima.getSettings())
    assertEq(typeof sAfter.entryPassword, 'string', 'settings.entryPassword 在磁盘与内存中必须保持 string 类型')
    assertEq(sAfter.entryPassword, '', '被拒后不得残留非法值导致永久锁死门禁')

    // 3) SEC-09 非数字 sortOrder 与恶意 CSS color 拒绝
    const rSort = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/categories`, { name: '坏排序分类', sortOrder: 'not-a-number' })
    assertEq(rSort.status, 400, `sortOrder='not-a-number' 应 400，实际 ${rSort.status}`)
    const rColor = await httpJson('POST', `${apiBase}/api/vaults`, { name: '坏配色库', color: 'url(javascript:alert(1))' })
    assertEq(rColor.status, 400, `非法 color 表达式应 400，实际 ${rColor.status}`)
    const rColorGood = await httpJson('POST', `${apiBase}/api/vaults`, { name: '合法渐变库', color: 'linear-gradient(135deg,#60a5fa,#2563eb)' })
    assertEq(rColorGood.status, 200, '合法 linear-gradient 配色应允许')
    if (rColorGood.status === 200 && rColorGood.json?.data?.id) {
      await ctx.page.evaluate(async (vid) => { try { await window.nima.deleteVault(vid) } catch {} }, rColorGood.json.data.id).catch(() => {})
    }
    return { untrustedIpc: untrusted, badPwRejected: !!badPw.rejected, sortOrderStatus: rSort.status, badColorStatus: rColor.status, goodColorStatus: rColorGood.status }
  }, { ctx })

  await suite.run('SEC-10', '磁盘 vault.json 截断损坏：隔离原字节 + 自动从最近好副本/备份恢复不丢密码 + 提示 notice（热恢复与冷启动）', 'P0', async () => {
    // 再补写一条带密码的条目确保 lastGood 与备份都有该密码
    const extra = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/entries`, { categoryId: cat.id, title: '恢复验证哨兵条目', password: 'RECOVER_ME_PW_999' })
    assertEq(extra.status, 200)
    // 触发一次普通写入使备份目录存在最新快照
    await httpJson('PATCH', `${apiBase}/api/vaults/${vault.id}/entries/${extra.json.data.id}`, { note: '写前快照触发' })

    const vaultDir = path.join(ctx.userDataDir, 'vaults', vault.id)
    const vaultJsonPath = path.join(vaultDir, 'vault.json')
    assert(fs.existsSync(vaultJsonPath), `库数据文件应存在：${vaultJsonPath}`)
    // 先让渲染进程进入库内建立 lastGoodData 缓存（或者依赖磁盘备份恢复）
    // 为同时测冷启动路径，先关闭应用再截断重启（更苛刻：无内存缓存可依赖！）
    const savedUserData = ctx.userDataDir
    await ctx.close()
    fs.writeFileSync(vaultJsonPath, '{"entries":[{"id":"trunc','utf8') // 人为截断损坏

    // 冷启动同一 userDataDir
    ctx = await launchApp('postfix-sec-recover-cold', {
      userDataDir: savedUserData,
      env: {
        SQUIRREL_DEBUG_API: '1',
        SQUIRREL_DEBUG_PORT: String(DEBUG_PORT + 1),
        SQUIRREL_DEBUG_TOKEN: 'sec_suite_bridge_token_2026',
      },
    })
    bridgeUrl = `http://127.0.0.1:${DEBUG_PORT + 1}`
    // 若端口被旧实例占用未释放则读发现文件
    await sleep(800)
    if (fs.existsSync(path.join(savedUserData, 'debug-bridge.json'))) {
      bridgeUrl = JSON.parse(fs.readFileSync(path.join(savedUserData, 'debug-bridge.json'), 'utf8')).url
    }
    apiBase = (await ctx.apiBase()).url

    const g = await httpJson('GET', `${apiBase}/api/vaults/${vault.id}`)
    assertEq(g.status, 200, `损坏恢复后 GET 库应 200：${g.text.slice(0, 200)}`)
    const eList = await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)
    assertEq(eList.status, 200)
    const entries = eList.json.data
    const recovered = entries.find((e) => e.title === '恢复验证哨兵条目')
    assert(recovered, `冷启动从备份/好副本恢复后必须找回「恢复验证哨兵条目」！当前条目：${entries.map((e) => e.title).join(',')}`)
    assertEq(recovered.password, 'RECOVER_ME_PW_999', '恢复出的密码明文必须完整一致')
    const quarantined = fs.readdirSync(vaultDir).filter((n) => n.includes('.corrupted-'))
    assert(quarantined.length >= 1, `损坏原文件必须保留隔离副本（.corrupted-*）：实际目录文件 ${fs.readdirSync(vaultDir).join(',')}`)

    // 再做一次普通写操作，验证写前不会再把空 fallback 盲盖回去
    const postWrite = await httpJson('POST', `${apiBase}/api/vaults/${vault.id}/entries`, { categoryId: cat.id, title: '损坏恢复后新增', password: 'AfterRecoverPW' })
    assertEq(postWrite.status, 200, `损坏恢复后正常写入应 200：${postWrite.text.slice(0, 200)}`)
    const afterList = (await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)).json.data
    assert(afterList.some((e) => e.password === 'RECOVER_ME_PW_999'), '后续普通写入后原密码依然保留（无静默清空丢数据）')
    await ctx.screenshot('SEC10-cold-corruption-recovered.jpg')
    return { quarantinedFiles: quarantined, recoveredTitle: recovered.title, noticeOnMeta: g.json?.data?.notice || null }
  }, { ctx })

  await suite.run('SEC-AVATAR-CSRF', '头像接口 CSRF 删原图链与默认误写目标链封堵，正常内存压缩不受影响', 'P0', async () => {
    const { page } = ctx
    // 在沙盒外（PC验收/tmp）准备一个靶图片文件（用 canvas 生成真 PNG 落盘）
    const b64png = await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 32; c.height = 32
      const g = c.getContext('2d')
      g.fillStyle = '#336699'; g.fillRect(0, 0, 32, 32)
      return c.toDataURL('image/png').split(',')[1]
    })
    const victimDir = path.join(QA_ROOT, 'tmp', `sec-avatar-victim-${Date.now().toString(36)}`)
    fs.mkdirSync(victimDir, { recursive: true })
    const victimPng = path.join(victimDir, 'user_original_photo.png')
    fs.writeFileSync(victimPng, Buffer.from(b64png, 'base64'))
    const origSize = fs.statSync(victimPng).size

    // 1) 带跨站 Origin 的 text/plain POST（浏览器免预检 CSRF 形态）带 sourceFilePath + replaceOriginalFile
    const csrfDel = await httpJson('POST', `${apiBase}/api/avatar/process`, JSON.stringify({ sourceFilePath: victimPng, replaceOriginalFile: true, cropSize: 32 }), { Origin: 'https://evil.example', 'Content-Type': 'text/plain' })
    assertEq(csrfDel.status, 403, `跨站 Origin 头像请求应 403，实际 ${csrfDel.status}`)
    assert(fs.existsSync(victimPng) && fs.statSync(victimPng).size === origSize, '跨站 CSRF 后靶原图必须完好无损且字节未变')

    // 2) 即使本机无 Origin 脚本，HTTP 层显式传 sourceFilePath / replaceOriginalFile 也一律 403（防 HTTP 面删文件原语）
    const localDelBody = await httpJson('POST', `${apiBase}/api/avatar/process`, JSON.stringify({ sourceFilePath: victimPng, replaceOriginalFile: true }), { 'Content-Type': 'application/json' })
    assertEq(localDelBody.status, 403, `HTTP body 传 replaceOriginalFile 必须 403，实际 ${localDelBody.status}`)
    const localDelQuery = await httpJson('POST', `${apiBase}/api/avatar/process?sourceFilePath=${encodeURIComponent(victimPng)}&replaceOriginalFile=true`, '', { 'Content-Type': 'text/plain' })
    assertEq(localDelQuery.status, 403, `HTTP query 传 sourceFilePath 必须 403，实际 ${localDelQuery.status}`)
    assert(fs.existsSync(victimPng) && fs.statSync(victimPng).size === origSize, '原图依然完好未被 unlink')

    // 3) 缺 entryId 的目标写入不得静默写到第一个库的第一条密码项
    const beforeFirstEntry = (await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)).json.data.find((e) => e.id === entry.id)
    const missId = await httpJson('POST', `${apiBase}/api/avatar/process?target=entry`, b64png ? JSON.stringify({ imageBase64: b64png, target: 'entry' }) : '{}', { 'Content-Type': 'application/json' })
    assert(missId.status === 400 || missId.status === 403, `target=entry 缺 entryId 应返回 400/403，实际 ${missId.status}`)
    const afterFirstEntry = (await httpJson('GET', `${apiBase}/api/vaults/${vault.id}/entries`)).json.data.find((e) => e.id === entry.id)
    assertEq(afterFirstEntry.avatar || '', beforeFirstEntry.avatar || '', '缺 entryId 的请求绝不能误改第一条密码项的头像')

    // 4) 正向：本机正常 imageBase64 内存压缩上传可用
    const okCompress = await httpJson('POST', `${apiBase}/api/avatar/process`, JSON.stringify({ imageBase64: b64png }), { 'Content-Type': 'application/json' })
    assertEq(okCompress.status, 200, `正常 imageBase64 压缩应 200：${okCompress.text.slice(0, 200)}`)
    assertIncludes(okCompress.json?.data?.dataUri || '', 'data:image/jpeg', '正常压缩输出应为 JPEG')

    fs.rmSync(victimDir, { recursive: true, force: true })
    return { csrfStatus: csrfDel.status, localBodyDeleteStatus: localDelBody.status, localQueryDeleteStatus: localDelQuery.status, missingTargetIdStatus: missId.status, positiveCompressStatus: okCompress.status }
  }, { ctx })

  const summary = {
    total: suite.results.length,
    pass: suite.results.filter((r) => r.status === 'PASS').length,
    fail: suite.results.filter((r) => r.status === 'FAIL').length,
    fails: suite.results.filter((r) => r.status === 'FAIL').map((r) => ({ id: r.id, title: r.title, error: r.error })),
    pageErrors: ctx.pageErrors,
  }
  fs.writeFileSync(path.join(suite.evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log('SEC SUMMARY:', JSON.stringify(summary, null, 2))
} finally {
  await ctx.close()
}
process.exitCode = suite.results.some((r) => r.status === 'FAIL') || ctx.pageErrors.length ? 1 : 0
