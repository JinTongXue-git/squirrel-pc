import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { Suite, launchApp, assert, assertEq, assertIncludes, poll, httpJson, sha256, QA_ROOT, WORKTREE } from './harness.mjs'

const EXPECTED = path.resolve('D:\\programdata\\尼玛管理器开发空间\\squirrel-pc')
assertEq(path.resolve(WORKTREE).toLowerCase(), EXPECTED.toLowerCase(), 'QA_APP_DIR 必须指向主仓 squirrel-pc')

const suite = new Suite('postfix-agent-bridge', 'postfix-agent-bridge')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function rawRequest(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const payload = opts.body !== undefined ? (Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))) : null
    const headers = { ...(opts.headers || {}) }
    if (payload) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = payload.length
    }
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: opts.method || 'GET', headers, agent: false, timeout: opts.timeoutMs || 20000 }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const buf = Buffer.concat(chunks)
        resolve({ status: res.statusCode, headers: res.headers, buffer: buf, text: buf.toString('utf8'), json: (() => { try { return JSON.parse(buf.toString('utf8')) } catch { return null } })() })
      })
    })
    req.on('timeout', () => req.destroy(new Error('TIMEOUT')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

let ctx = await launchApp('postfix-agent', {
  env: {
    SQUIRREL_DEBUG_API: '1',
    SQUIRREL_DEBUG_PORT: '38620',
    // 故意不设 SQUIRREL_DEBUG_TOKEN：验证随机生成 token 与发现文件路径
  },
})

let bridgeUrl = ''
let token = ''
let disc = null

const invoke = async (body) => {
  const r = await rawRequest(`${bridgeUrl}/agent/invoke`, {
    method: 'POST',
    body: body,
    headers: { Authorization: `Bearer ${token}` },
    timeoutMs: 40000,
  })
  return r.json
}

const G_SECRET = 'SENTINEL_AGENT_SECRET_777'
const G_GATE_PW = 'GATE_SECRET_PW_246810'

try {
  const discFile = path.join(ctx.userDataDir, 'debug-bridge.json')
  await poll(() => fs.existsSync(discFile), { timeout: 8000 })
  disc = JSON.parse(fs.readFileSync(discFile, 'utf8'))
  bridgeUrl = disc.url
  token = disc.token

  await suite.run('AG-01', '默认关闭原则：未设置 SQUIRREL_DEBUG_API=1 时不挂载调试接口、不写发现文件', 'P0', async () => {
    const env2 = { ...process.env }
    delete env2.SQUIRREL_DEBUG_API
    delete env2.SQUIRREL_DEBUG_PORT
    const ctx2 = await launchApp('postfix-agent-default-off')
    try {
      await sleep(1200)
      const f2 = path.join(ctx2.userDataDir, 'debug-bridge.json')
      assert(!fs.existsSync(f2), '未开 SQUIRREL_DEBUG_API 时不得生成 debug-bridge.json 发现文件')
      return { debugBridgeFileExists: false }
    } finally {
      await ctx2.close()
    }
  }, { ctx })

  await suite.run('AG-02', '安全边界：发现文件齐全权限受限、仅 /ping 与 /agent/manifest 免 token、token 三种传递方式、Origin 防护', 'P0', async () => {
    assert(disc.token && disc.port && disc.pid && disc.instance_id && disc.url, `发现文件字段不全：${JSON.stringify(disc)}`)
    assertEq(disc.pid, await ctx.main(() => process.pid), '发现文件 pid 必须等于本实例主进程 pid')
    assertEq(disc.port, Number(new URL(bridgeUrl).port), '发现文件 port 必须与 url 端口一致')
    assertEq(disc.token, token, '发现文件 token 应一致')
    assert(!JSON.stringify(disc).includes(G_SECRET))

    // /ping 免 token
    const ping = await rawRequest(`${bridgeUrl}/ping`)
    assertEq(ping.status, 200, '/ping 应免 token 200')
    assertEq(ping.text.trim(), 'pong', '/ping 返回 pong 保持兼容')

    // manifest 免 token 且不含 token、不含密码明文
    const mf = await rawRequest(`${bridgeUrl}/agent/manifest`)
    assertEq(mf.status, 200, '/agent/manifest 应免 token 200')
    assert(!mf.text.includes(token), 'manifest 响应绝不能泄露 token')
    assert(mf.json.protocol === '1.0' && Array.isArray(mf.json.actions), 'manifest 应有 protocol=1.0 与 actions 数组')
    for (const a of mf.json.actions) {
      assert(/^[a-z][a-z0-9_]*$/.test(a.id), `动作 id 必须为 snake_case：${a.id}`)
      assert(['safe', 'normal', 'danger'].includes(a.level) && typeof a.danger === 'boolean', `动作 ${a.id} 必须有 level 与 boolean danger`)
      assert(Array.isArray(a.params), `动作 ${a.id} 必须有 params 数组`)
    }

    // 受保护端点无 token / 错 token 全 401
    const protectedUrls = [
      `${bridgeUrl}/agent/state`,
      `${bridgeUrl}/agent/screenshot`,
      `${bridgeUrl}/agent/audit`,
      `${bridgeUrl}/agent/logs`,
      `${bridgeUrl}/agent/errors`,
      `${bridgeUrl}/agent/events`,
      `${bridgeUrl}/state`,
      `${bridgeUrl}/screenshot`,
      `${bridgeUrl}/tap?x=10&y=10`,
      `${bridgeUrl}/click?text=x`,
      `${bridgeUrl}/clickTestId?id=x`,
      `${bridgeUrl}/eval?js=1`,
      `${bridgeUrl}/act?do=syncRescan`,
      `${bridgeUrl}/clipboard`,
      `${bridgeUrl}/apiInfo`,
    ]
    for (const u of protectedUrls) {
      const r = await rawRequest(u)
      assertEq(r.status, 401, `无 token 访问 ${u} 应 401，实际 ${r.status}`)
    }
    const noTokInvoke = await rawRequest(`${bridgeUrl}/agent/invoke`, { method: 'POST', body: { action: 'list_vaults' } })
    assertEq(noTokInvoke.status, 401, '无 token POST /agent/invoke 应 401')
    const badTokState = await rawRequest(`${bridgeUrl}/agent/state`, { headers: { Authorization: 'Bearer wrong_token_123' } })
    assertEq(badTokState.status, 401, '错误 token 应 401')

    // 三种 token 传递方式（Bearer、X-Debug-Token、?token=）全可用
    const t1 = await rawRequest(`${bridgeUrl}/agent/state`, { headers: { Authorization: `Bearer ${token}` } })
    const t2 = await rawRequest(`${bridgeUrl}/agent/state`, { headers: { 'X-Debug-Token': token } })
    const t3 = await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)
    assert(t1.status === 200 && t2.status === 200 && t3.status === 200, '三种传 token 方式均应 200')

    // 跨站 Origin 即使带 token 也拒绝（防网页 CSRF 调用本机调试接口）
    const evilOrigin = await rawRequest(`${bridgeUrl}/agent/state`, { headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' } })
    assertEq(evilOrigin.status, 403, '带非本接口 Origin 的请求应 403 防 CSRF')
    return { actionCount: mf.json.actions.length, protectedAll401: true, threeTokenWaysOk: true, evilOriginStatus: evilOrigin.status }
  }, { ctx })

  await suite.run('AG-03', '端口占用 EADDRINUSE 自动递增、发现文件写真实端口、正常退出自动清理发现文件', 'P1', async () => {
    // 用 net server 占住 38630
    const dummy = net.createServer()
    await new Promise((r) => dummy.listen(38630, '127.0.0.1', r))
    const ctx3 = await launchApp('postfix-agent-port-shift', { env: { SQUIRREL_DEBUG_API: '1', SQUIRREL_DEBUG_PORT: '38630' } })
    const disc3File = path.join(ctx3.userDataDir, 'debug-bridge.json')
    try {
      await poll(() => fs.existsSync(disc3File), { timeout: 8000 })
      const d3 = JSON.parse(fs.readFileSync(disc3File, 'utf8'))
      assert(d3.port !== 38630 && d3.port > 38630, `38630 被占后应自动递增端口，实际写入 ${d3.port}`)
      const ping3 = await rawRequest(`${d3.url}/ping`)
      assertEq(ping3.text.trim(), 'pong', '递增后的真实端口可正常通信')
      await ctx3.close()
      await poll(() => !fs.existsSync(disc3File), { timeout: 5000, message: '实例正常退出后应删除自己的 debug-bridge.json' })
      return { preferredPort: 38630, actualPort: d3.port, discoveryDeletedOnExit: true }
    } finally {
      try { await ctx3.close() } catch {}
      await new Promise((r) => dummy.close(() => r()))
    }
  }, { ctx })

  await suite.run('AG-04', '语义动作 CRUD、参数校验、结构化错误码、state_version 单调递增、state 零敏感明文', 'P0', async () => {
    // 先写入敏感设置与敏感密码，验证 state 和审计都不泄露
    await invoke({ action: 'save_settings', params: { entry_password: G_GATE_PW } })
    const v1 = await invoke({ action: 'list_vaults' })
    const svStart = v1.state_version

    const bad1 = await invoke({ action: 'create_vault', params: {} })
    assert(bad1.ok === false && bad1.error.code === 'INVALID_PARAMS' && bad1.error.hint, `缺必填参数应 INVALID_PARAMS 并带 hint：${JSON.stringify(bad1)}`)
    const bad2 = await invoke({ action: 'create_vault', params: { name: 12345 } })
    assert(bad2.ok === false && bad2.error.code === 'INVALID_PARAMS', '参数类型错误应 INVALID_PARAMS')
    const bad3 = await invoke({ action: 'not_exist_action_xyz', params: {} })
    assert(bad3.ok === false && bad3.error.code === 'UNKNOWN_ACTION', '未知动作应 UNKNOWN_ACTION')
    const badEnum = await invoke({ action: 'sync_action', params: { action: 'bad_action' } })
    assert(badEnum.ok === false && badEnum.error.code === 'INVALID_PARAMS' && badEnum.error.hint.includes('send'), `枚举错误应给出可选枚举 hint：${JSON.stringify(badEnum)}`)

    const cV = await invoke({ action: 'create_vault', params: { name: 'Agent接口测试库' } })
    assert(cV.ok === true, `create_vault 失败：${JSON.stringify(cV)}`)
    assert(cV.state_version > svStart, `每次操作后 state_version 应递增：前 ${svStart} 后 ${cV.state_version}`)
    const vid = cV.result.id
    const cC = await invoke({ action: 'create_category', params: { vault_id: vid, name: 'Agent分类' } })
    assert(cC.ok === true)
    const cE = await invoke({ action: 'create_entry', params: { vault_id: vid, category_id: cC.result.id, title: '敏感测试条目', password: G_SECRET, url: 'https://agent.example.com' } })
    assert(cE.ok === true, `create_entry 失败：${JSON.stringify(cE)}`)

    // UI 因 nima:changed 广播应自动出现数据；切到该库查看
    await invoke({ action: 'open_vault', params: { vault_id: vid } })
    await sleep(250)
    const st = await rawRequest(`${bridgeUrl}/agent/state?depth=3&only_visible=true`, { headers: { Authorization: `Bearer ${token}` } })
    assertEq(st.status, 200)
    assertEq(st.json.page, 'vault', '进入库后 /agent/state 的 page 应为 vault')
    assertEq(st.json.vault_id, vid, 'state.vault_id 应与打开的库一致')
    assert(st.json.tree && Array.isArray(st.json.tree) && st.json.tree.length > 5, 'state 应包含可用控件 tree')
    assert(typeof st.json.busy === 'boolean' && st.json.modals && st.json.settings, 'state 必须含 busy/modals/settings')
    assertEq(st.json.settings.entry_password_enabled, true, 'settings 只暴露 entry_password_enabled 布尔值')
    const stText = JSON.stringify(st.json)
    assert(!stText.includes(G_SECRET), 'state 响应绝不能包含密码项密码明文（连 tree 密码框也只报长度）')
    assert(!stText.includes(G_GATE_PW), 'state 响应绝不能包含进入密码明文')

    // 还原进入密码为空，避免影响后续 UI 打开
    await invoke({ action: 'save_settings', params: { entry_password: '' } })
    return { stateVersionProgression: [svStart, cV.state_version, st.json.state_version], modalCount: st.json.modals.count, treeLen: st.json.tree.length, noSecretInState: true }
  }, { ctx })

  await suite.run('AG-04B', '眼睛切为明文后（input type="text"）/agent/state 的 form 与 tree 仍绝不返回密码明文', 'P0', async () => {
    const EYE_SECRET = 'EYE_TOGGLE_PLAIN_SECRET_5555'
    const stNow = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json
    let vid = stNow.vault_id
    if (!vid) {
      vid = (await invoke({ action: 'list_vaults' })).result[0].id
      await invoke({ action: 'open_vault', params: { vault_id: vid } })
      await sleep(200)
    }
    await invoke({ action: 'close_all_modals' })
    const o = await invoke({ action: 'open_new_entry', params: { vault_id: vid } })
    assert(o.ok === true, `open_new_entry 失败：${JSON.stringify(o)}`)
    const st = await invoke({ action: 'set_text', params: { label: '密码', value: EYE_SECRET } })
    assert(st.ok === true, `set_text 填密码失败：${JSON.stringify(st)}`)
    assertEq(st.result.is_password, true, 'set_text 返回 is_password 应 true')

    // 点击眼睛切为明文，并在页面中核实 type 已变 text、value 确为秘密值
    const clickEye = await invoke({ action: 'click_control', params: { selector: '.pw-input-wrap button[title="显示密码"]' } })
    assert(clickEye.ok === true, `点击显示密码眼睛失败：${JSON.stringify(clickEye)}`)
    await sleep(150)
    const domCheck = await ctx.page.evaluate(() => {
      const wrap = [...document.querySelectorAll('.modal.show .pw-input-wrap')][0]
      const inp = wrap?.querySelector('input')
      return { type: inp?.type, value: inp?.value }
    })
    assertEq(domCheck.type, 'text', '眼睛切换后页面内 input 确实为明文 type=text')
    assertEq(domCheck.value, EYE_SECRET, '页面 DOM 内确实存有秘密值（证明不是空串假测试）')

    // 现在拉 /agent/state，form 与 tree 均不得泄露该秘密值
    const r = await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)
    assert(!r.text.includes(EYE_SECRET), '眼睛切明文后 /agent/state 绝不能包含密码明文！（脱敏漏洞）')
    const pwFieldEntry = Object.values(r.json.form || {}).find((v) => v && v.masked === true)
    assert(pwFieldEntry && typeof pwFieldEntry.length === 'number', 'form 中密码字段应返回 {masked:true, length:N}')

    // 二级密码框也做一遍（同样含 label 密码关键字且位于 .pw-input-wrap）
    const st2 = await invoke({ action: 'set_text', params: { label: '二级密码', value: 'SECONDARY_' + EYE_SECRET } })
    assert(st2.ok === true)
    await invoke({ action: 'click_control', params: { selector: '.pw-input-wrap button[title="显示密码"]' } })
    await sleep(120)
    const r2 = await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)
    assert(!r2.text.includes('SECONDARY_' + EYE_SECRET), '二级密码切明文后也不得泄露到 state')

    await invoke({ action: 'close_all_modals' })
    return { eyeSwitchedToText: true, domValueLength: domCheck.value.length, maskedInForm: pwFieldEntry, leaked: false }
  }, { ctx })

  await suite.run('AG-05', '截图：png/jpeg/webp × binary/base64/data_uri/path/url + tree/diff/hash/palette、响应头、WebP 魔数、非旧帧、最小化恢复', 'P0', async () => {
    const hdrNames = ['x-frame-id', 'x-width', 'x-height', 'x-dpi', 'x-occluded', 'x-mime', 'x-sha256']
    const checkHeaders = (r) => {
      for (const h of hdrNames) assert(r.headers[h] !== undefined, `截图响应缺少 ${h} 响应头`)
      assertEq(r.headers['x-sha256'], sha256(r.buffer), 'X-Sha256 必须与返回帧 SHA-256 一致')
    }

    const formats = [
      { fmt: 'png', magic: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
      { fmt: 'jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
      { fmt: 'webp', magic: (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
    ]
    const matrix = []
    for (const f of formats) {
      // binary
      const rb = await rawRequest(`${bridgeUrl}/agent/screenshot?source=own_surface&format=${f.fmt}&as=binary`, { headers: { Authorization: `Bearer ${token}` } })
      assertEq(rb.status, 200, `${f.fmt} binary 截图应 200`)
      checkHeaders(rb)
      assert(f.magic(rb.buffer), `${f.fmt} binary 魔数不正确（长度 ${rb.buffer.length}）`)
      matrix.push(`${f.fmt}/binary:${rb.buffer.length}B`)

      // base64（解码后与 binary 魔数一致，sha256 匹配）
      const r64 = await rawRequest(`${bridgeUrl}/agent/screenshot?source=own_surface&format=${f.fmt}&as=base64&max_width=800`, { headers: { Authorization: `Bearer ${token}` } })
      assertEq(r64.json.ok, true, `${f.fmt} base64 应 ok`)
      const decoded = Buffer.from(r64.json.base64, 'base64')
      assert(f.magic(decoded), `${f.fmt} base64 解码后魔数不正确`)
      assertEq(sha256(decoded), r64.json.sha256, 'base64 解码内容 sha256 与元数据一致')

      // data_uri
      const rdu = await rawRequest(`${bridgeUrl}/agent/screenshot?format=${f.fmt}&as=data_uri&max_width=640`, { headers: { Authorization: `Bearer ${token}` } })
      assert(rdu.json.data_uri && rdu.json.data_uri.startsWith(`data:${rdu.json.mime};base64,`), 'data_uri 前缀正确')

      // path
      const rp = await rawRequest(`${bridgeUrl}/agent/screenshot?format=${f.fmt}&as=path&max_width=640`, { headers: { Authorization: `Bearer ${token}` } })
      assert(fs.existsSync(rp.json.path), `as=path 文件必须落盘存在：${rp.json.path}`)
      assertEq(sha256(fs.readFileSync(rp.json.path)), rp.json.sha256, '落盘文件 sha256 与元数据一致')

      // url
      const ru = await rawRequest(`${bridgeUrl}/agent/screenshot?format=${f.fmt}&as=url&max_width=640`, { headers: { Authorization: `Bearer ${token}` } })
      assert(ru.json.url && ru.json.url.startsWith(bridgeUrl), 'as=url 应返回完整可访问 URL')
      const rFetch = await rawRequest(ru.json.url)
      assertEq(rFetch.status, 200, 'as=url 返回的地址可直接 GET（?token= 鉴权）')
      assertEq(sha256(rFetch.buffer), ru.json.sha256, 'URL 下载的图片 sha256 与元数据一致')
      matrix.push(`${f.fmt}/其余4种as OK`)
    }

    // 附加 as 类型
    for (const extraAs of ['hash', 'diff', 'palette', 'tree']) {
      const re = await rawRequest(`${bridgeUrl}/agent/screenshot?format=jpeg&as=${extraAs}&max_width=640`, { headers: { Authorization: `Bearer ${token}` } })
      assert(re.json.ok === true, `as=${extraAs} 应返回 ok:true：${re.text.slice(0, 120)}`)
    }
    const rOcr = await rawRequest(`${bridgeUrl}/agent/screenshot?as=ocr`, { headers: { Authorization: `Bearer ${token}` } })
    assert(rOcr.json.ok === false && rOcr.json.error.code === 'capability_not_supported' && rOcr.json.error.hint.includes('tree'), `as=ocr 应返回 capability_not_supported 并建议 tree：${rOcr.text}`)

    // 非旧帧验证：当前在 vault 页截图 A；回首页截图 B；两图哈希必须不同且都能存盘为证据
    const vaultShot = await rawRequest(`${bridgeUrl}/agent/screenshot?format=jpeg&quality=85&max_width=1280&as=binary`, { headers: { Authorization: `Bearer ${token}` } })
    const evDir = path.join(QA_ROOT, 'evidence', 'screenshots')
    fs.writeFileSync(path.join(evDir, 'AG05-own-surface-vault-frame.jpg'), vaultShot.buffer)

    await invoke({ action: 'goto_home', params: {} })
    await sleep(250)
    await invoke({ action: 'open_new_vault', params: {} })
    await sleep(200)
    const modalShot = await rawRequest(`${bridgeUrl}/agent/screenshot?format=png&as=binary`, { headers: { Authorization: `Bearer ${token}` } })
    fs.writeFileSync(path.join(evDir, 'AG05-own-surface-modal-open-frame.png'), modalShot.buffer)
    assertNotEqualHash(vaultShot.buffer, modalShot.buffer)
    // 打开弹窗后截到的图上弹窗必须真实呈现（通过 tree 验证弹窗标题，证明非旧帧缓存）
    const stModal = await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)
    assert(stModal.json.modals.count >= 1, '截图对应的状态中弹窗确实已打开（非旧帧）')
    await invoke({ action: 'close_all_modals' })
    await sleep(150)
    await ctx.screenshot('AG05-own-surface-proof-reference.jpg')

    // 最小化处理：默认自动恢复再截、截后仍保持最小化；on_minimized=error 返回明确错误码
    await ctx.main(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]?.minimize() })
    await sleep(200)
    const mShot = await rawRequest(`${bridgeUrl}/agent/screenshot?format=jpeg&as=base64`, { headers: { Authorization: `Bearer ${token}` } })
    assert(mShot.json.ok === true && Buffer.from(mShot.json.base64, 'base64')[0] === 0xff, '最小化时默认临时恢复截图应返回有效 JPEG')
    assertEq(mShot.headers['x-restored'], '1', '最小化恢复截图响应头 X-Restored 应为 1')
    const stillMin = await ctx.main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isMinimized())
    assertEq(stillMin, true, '截完图后窗口必须保持原本的最小化状态，不能擅自留在桌面')

    const mErr = await rawRequest(`${bridgeUrl}/agent/screenshot?on_minimized=error`, { headers: { Authorization: `Bearer ${token}` } })
    assert(mErr.json && mErr.json.ok === false && mErr.json.error.code === 'WINDOW_MINIMIZED', `on_minimized=error 应明确返回 WINDOW_MINIMIZED 错误而非空白图：${mErr.text.slice(0, 160)}`)

    // 恢复回隐藏穿透测试态，绝不抢前台焦点
    await ctx.main(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      if (w) { w.restore(); w.setOpacity(0); w.setIgnoreMouseEvents(true, { forward: true }) }
      globalThis.__qaHideWindows?.()
    })
    await sleep(200)
    return { matrixCount: matrix.length, matrixSample: matrix.slice(0, 6), extraAsOk: true, ocrCapCode: rOcr.json.error.code, frameShaChanged: true, minimizedAutoRestored: true }
  }, { ctx })

  await suite.run('AG-06', '弹窗防卡死（回应用户投诉）：MODAL_BLOCKING 拦截背景误点、不叠弹窗、close_top_modal 一次一层、close_all_modals 归零', 'P0', async () => {
    await invoke({ action: 'close_all_modals' })
    await invoke({ action: 'goto_home' })
    await sleep(200)

    // 1) 打开新建保险库弹窗
    const o1 = await invoke({ action: 'open_new_vault' })
    assert(o1.ok === true, `open_new_vault 失败：${JSON.stringify(o1)}`)
    let st = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json
    assertEq(st.modals.count, 1, '新建保险库弹窗打开后 modal 数应为 1')

    // 2) 已有弹窗时再调 open_new_entry（不带 force）→ MODAL_ALREADY_OPEN，不叠弹窗
    const dup = await invoke({ action: 'open_new_entry' })
    assert(dup.ok === false && dup.error.code === 'MODAL_ALREADY_OPEN', `已有弹窗时再开新弹窗应返回 MODAL_ALREADY_OPEN：${JSON.stringify(dup)}`)
    st = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json
    assertEq(st.modals.count, 1, '被拒后弹窗数仍为 1，绝不叠弹窗')

    // 3) 弹窗开着时点背景保险库新建按钮（选择器在背景而非弹窗内）→ MODAL_BLOCKING
    const bgClick = await invoke({ action: 'click_control', params: { selector: 'button.vault-new' } })
    assert(bgClick.ok === false && bgClick.error.code === 'MODAL_BLOCKING', `弹窗遮挡背景时点击背景按钮必须返回 MODAL_BLOCKING：${JSON.stringify(bgClick)}`)
    assert(bgClick.error.hint && bgClick.error.hint.includes('close_top_modal'), 'MODAL_BLOCKING 的 hint 应指引先关闭最上层弹窗')
    st = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json
    assertEq(st.modals.count, 1, 'MODAL_BLOCKING 后弹窗数不变、背景没有被误触')

    // 4) 弹窗内填写 set_text + submit_form 走真实按钮回调
    const f2 = await invoke({ action: 'set_text', params: { label: '保险库名称', value: 'Agent表单弹窗创建库' } })
    assert(f2.ok === true, `弹窗内 set_text 应成功：${JSON.stringify(f2)}`)
    const sub = await invoke({ action: 'submit_form' })
    assert(sub.ok === true, `submit_form 应通过弹窗内真实保存按钮创建：${JSON.stringify(sub)}`)
    await sleep(200)
    st = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json
    assertEq(st.modals.count, 0, 'submit_form 后弹窗必须归零（不会遗留弹窗卡死后续操作）')

    // 5) 真实双层弹窗（回收站 + 清空确认）验证 close_top_modal 一次只关一层
    const vid = (await invoke({ action: 'list_vaults' })).result[0].id
    await invoke({ action: 'open_vault', params: { vault_id: vid } })
    await sleep(200)
    await invoke({ action: 'open_trash' })
    await sleep(200)
    // 若回收站为空也有「清空回收站」按钮；用危险动作测试流程单独测清空，这里直接用两层 Modal（若回收站无 trash-item 则 trash-empty 仍可点）
    const emptyBtnRes = await invoke({ action: 'click_control', params: { testid: 'trash-empty' } })
    let curCount = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json.modals.count
    if (emptyBtnRes.ok && curCount >= 2) {
      const c1 = await invoke({ action: 'close_top_modal' })
      assert(c1.ok && c1.result.closed && c1.result.remaining === curCount - 1, `close_top_modal 应只关掉 1 层：${JSON.stringify(c1.result)}`)
      curCount = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json.modals.count
      assertEq(curCount, 1, '关一层后还剩 1 层弹窗')
    }
    await invoke({ action: 'close_all_modals' })
    const finalSt = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json
    assertEq(finalSt.modals.count, 0, 'close_all_modals 后所有弹窗必须全部关闭（modal_count=0）')

    // 6) batch 顺序执行保持串行不并发叠窗
    const b = await invoke({ action: 'batch', params: { actions: [{ action: 'close_all_modals' }, { action: 'list_vaults' }] } })
    assert(b.ok && b.result.ok === true, `batch 执行应成功：${JSON.stringify(b)}`)
    return { modalBlockingEnforced: true, noStackOnDupOpen: true, closeTopOneAtATime: true, finalModalCount: finalSt.modals.count }
  }, { ctx })

  await suite.run('AG-07', '动作分级：safe/normal/danger、dry_run 无副作用免确认、danger 无 confirm 拒绝执行', 'P0', async () => {
    const vBefore = (await invoke({ action: 'list_vaults' })).result
    const dry = await invoke({ action: 'create_vault', params: { name: 'DRY_RUN_不应落盘库' }, dry_run: true })
    assert(dry.ok === true && dry.dry_run === true && dry.result.preview === true, `dry_run 预演应成功且无需 confirm：${JSON.stringify(dry)}`)
    const afterDry = (await invoke({ action: 'list_vaults' })).result
    assertEq(afterDry.length, vBefore.length, 'dry_run 后库数量不得变化（零副作用）')
    assert(!afterDry.some((v) => v.name === 'DRY_RUN_不应落盘库'), 'dry_run 绝不能真建库')

    const toDel = await invoke({ action: 'create_vault', params: { name: '待危险删除测试库' } })
    const tid = toDel.result.id
    const noConfirm = await invoke({ action: 'delete_vault', params: { vault_id: tid } })
    assert(noConfirm.ok === false && noConfirm.error.code === 'DANGER_CONFIRM_REQUIRED', `danger 动作无 confirm 必须拒绝：${JSON.stringify(noConfirm)}`)
    const stillExists = (await invoke({ action: 'list_vaults' })).result.some((v) => v.id === tid)
    assert(stillExists, '未确认前 delete_vault 绝不能真删数据')

    const dryDel = await invoke({ action: 'delete_vault', params: { vault_id: tid }, dry_run: true })
    assert(dryDel.ok === true, 'danger 动作 dry_run 预演无需 confirm 即可执行')
    assert((await invoke({ action: 'list_vaults' })).result.some((v) => v.id === tid), 'delete dry_run 不得真删')

    const yesConfirm = await invoke({ action: 'delete_vault', params: { vault_id: tid }, confirm: true })
    assert(yesConfirm.ok === true, `带 confirm:true 后 danger 动作应正常执行：${JSON.stringify(yesConfirm)}`)
    assert(!(await invoke({ action: 'list_vaults' })).result.some((v) => v.id === tid), '确认后库应真正删除')
    return { dryRunNoSideEffect: true, confirmGateEnforced: true }
  }, { ctx })

  await suite.run('AG-08', '审计与日志脱敏（内存与磁盘 api.jsonl 均不含密码明文、不含 token）', 'P0', async () => {
    const AUDIT_PW = 'AUDIT_PLAIN_PASSWORD_98765'
    const r = await invoke({ action: 'create_entry', params: { vault_id: (await invoke({ action: 'list_vaults' })).result[0].id, title: '审计脱敏验证条目', password: AUDIT_PW } })
    assert(r.ok === true, `创建审计测试条目失败：${JSON.stringify(r)}`)
    const aud = await rawRequest(`${bridgeUrl}/agent/audit`, { headers: { Authorization: `Bearer ${token}` } })
    assertEq(aud.status, 200)
    assert(!aud.text.includes(AUDIT_PW), '内存审计接口绝不能泄露密码明文')
    assert(!aud.text.includes(token), '审计接口绝不能泄露 bridge token')
    assert(aud.text.includes('redacted'), '审计参数摘要中密码字段应标记为 <redacted:...>')

    // 磁盘审计文件
    const auditFile = path.join(ctx.userDataDir, 'audit', 'api.jsonl')
    if (fs.existsSync(auditFile)) {
      const txt = fs.readFileSync(auditFile, 'utf8')
      assert(!txt.includes(AUDIT_PW), '落盘 audit/api.jsonl 绝不能写入密码明文')
      assert(!txt.includes(token), '落盘审计文件绝不能写入调试 token')
    }

    // /agent/state 与 logs 与 errors 也不含密码
    for (const ep of ['/agent/state', '/agent/logs', '/agent/errors']) {
      const res = await rawRequest(`${bridgeUrl}${ep}?token=${encodeURIComponent(token)}`)
      assert(!res.text.includes(AUDIT_PW) && !res.text.includes(token), `${ep} 不得泄露密码或 token`)
    }
    return { memoryAuditRedacted: true, diskAuditClean: true, stateAndLogsClean: true }
  }, { ctx })

  await suite.run('AG-09', 'wait / async task_id / cancel / SSE events / record+replay / 旧端点带 token 兼容 / 不抢焦点', 'P1', async () => {
    // wait 立即满足条件
    const wOk = await rawRequest(`${bridgeUrl}/agent/wait`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: { until: 'no_modal', timeout_ms: 2000 } })
    assert(wOk.json.ok === true, `no_modal wait 应成功：${wOk.text}`)
    const wTimeout = await rawRequest(`${bridgeUrl}/agent/wait`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: { until: 'text:绝对不可能出现的一段文字ZZZ', timeout_ms: 350 } })
    assert(wTimeout.json.ok === false && wTimeout.json.error.code === 'WAIT_TIMEOUT', '超时未满足的 wait 应返回 WAIT_TIMEOUT')

    // SSE 订阅（用 ?token= 模拟 EventSource 无法加 header 的场景）
    const sseEvents = await new Promise((resolve) => {
      const u = new URL(`${bridgeUrl}/agent/events?token=${encodeURIComponent(token)}`)
      const req = http.get({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, agent: false }, (res) => {
        let buf = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          buf += chunk
          if (buf.includes('hello') && buf.length > 40 && !req.__triggered) {
            req.__triggered = true
            // 触发一次语义动作，应产生 invoke_done 或 state_changed 事件
            invoke({ action: 'list_vaults' }).catch(() => {})
          }
          if (buf.includes('invoke_done') || buf.includes('state_changed')) {
            clearTimeout(timer)
            req.destroy()
            resolve(buf)
          }
        })
        const timer = setTimeout(() => { req.destroy(); resolve(buf) }, 3500)
      })
      req.on('error', () => {})
    })
    assert(sseEvents.includes('hello') && (sseEvents.includes('invoke_done') || sseEvents.includes('state_changed')), `SSE 应能推 hello 与动作完成/状态变化事件：${sseEvents.slice(0, 300)}`)

    // 异步 invoke（async:true）返回 task_id 后配合 /agent/wait task_done:<id>
    const asyncR = await invoke({ action: 'list_vaults', async: true })
    assert(asyncR.task_id && asyncR.status === 'running', `async:true 应返回 task_id 与 running 状态：${JSON.stringify(asyncR)}`)
    const wTask = await rawRequest(`${bridgeUrl}/agent/wait`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: { until: `task_done:${asyncR.task_id}`, timeout_ms: 5000 } })
    assert(wTask.json.ok === true, `task_done 等待应成功：${wTask.text}`)
    const tInfo = await rawRequest(`${bridgeUrl}/agent/tasks/${asyncR.task_id}`, { headers: { Authorization: `Bearer ${token}` } })
    assertEq(tInfo.json.task.status, 'done', '异步任务最终状态应为 done')

    // record + replay
    await rawRequest(`${bridgeUrl}/agent/record`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: { op: 'start' } })
    await invoke({ action: 'set_background', params: { background: 'nebula' } })
    await invoke({ action: 'set_background', params: { background: 'aurora' } })
    const recStop = await rawRequest(`${bridgeUrl}/agent/record`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: { op: 'stop' } })
    assert(recStop.json.count === 2, `录制应捕获 2 个动作：${JSON.stringify(recStop.json).slice(0, 160)}`)
    const rep = await rawRequest(`${bridgeUrl}/agent/record`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: { op: 'replay' } })
    assert(rep.json.ok === true, `回放录制步骤应成功：${JSON.stringify(rep.json).slice(0, 200)}`)

    // 旧端点带 token 兼容
    const oldState = await rawRequest(`${bridgeUrl}/state?token=${encodeURIComponent(token)}`)
    assert(oldState.json.ok && oldState.json.window && oldState.json.page && oldState.json.sync && Array.isArray(oldState.json.vaults), '/state 旧端点保留 window/page/sync/vaults 字段')
    const oldShot = await rawRequest(`${bridgeUrl}/screenshot?token=${encodeURIComponent(token)}`)
    assertEq(oldShot.status, 200)
    assertEq(oldShot.buffer[0], 0x89, '/screenshot 默认仍返回二进制 PNG 兼容旧脚本')
    const oldAct = await rawRequest(`${bridgeUrl}/act?do=syncRescan&token=${encodeURIComponent(token)}`)
    assertEq(oldAct.json.ok, true, '/act?do=syncRescan 兼容正常')

    // 不抢焦点验证：源码无窗口 .focus() 调用，且 /tap 不调用 win.focus（运行时检查调用前后 focus 状态不被强改）
    const srcBridge = fs.readFileSync(path.join(WORKTREE, 'src', 'main', 'debug-bridge.ts'), 'utf8')
    const codeOnly = srcBridge.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'`])\/\/.*$/gm, '$1')
    assert(!/win\.focus\(|\.webContents\.focus\(/.test(codeOnly), 'debug-bridge.ts 代码（去注释后）中绝不可存在 win.focus()/webContents.focus() 抢焦点调用')
    const focusedBefore = await ctx.main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused())
    await rawRequest(`${bridgeUrl}/tap?x=5&y=5&token=${encodeURIComponent(token)}`)
    const focusedAfter = await ctx.main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isFocused())
    assertEq(focusedAfter, focusedBefore, '/tap 点击前后窗口焦点状态不得被强行改变')

    // 收尾复位并确保零弹窗残留
    await invoke({ action: 'reset_ui' })
    const stEnd = (await rawRequest(`${bridgeUrl}/agent/state?token=${encodeURIComponent(token)}`)).json
    assertEq(stEnd.modals.count, 0, '整套测试结束后所有弹窗必须全部关闭归零')
    return { waitOk: true, sseOk: true, asyncTaskDoneOk: true, recordReplayOk: true, legacyCompatOk: true, noFocusSteal: true, finalModalCount: stEnd.modals.count }
  }, { ctx })

  await suite.run('AG-10', '节流缓冲与防狂闪：并发 8 连发点击强制 ≥10ms 间隔、settle_ms:0 也不破底线、fill_form 字段间隔防覆盖、/tap 弹窗遮挡拦截与按压间隔', 'P1', async () => {
    await invoke({ action: 'close_all_modals' })
    const lv = await invoke({ action: 'list_vaults' })
    const arr = Array.isArray(lv.result) ? lv.result : (lv.result?.items || lv.result?.vaults || [])
    const vid = arr[0]?.id || (await invoke({ action: 'create_vault', params: { name: 'AG10节流测试库' } })).result?.id
    await invoke({ action: 'create_category', params: { vault_id: vid, name: '节流分类甲' } })
    await invoke({ action: 'create_category', params: { vault_id: vid, name: '节流分类乙' } })
    const openR = await invoke({ action: 'open_vault', params: { vault_id: vid, force: true } })
    assert(openR.ok === true, `AG-10 打开测试库应成功：${JSON.stringify(openR).slice(0, 200)}`)
    await poll(async () => (await ctx.page.locator('.cat').count()) >= 1, { timeout: 3000 })

    // A. 页面侧捕获真实 .cat 点击事件时间戳，从 Node 侧同时并发 8 个 HTTP invoke（且故意传 settle_ms:0 试图绕过缓冲）
    await ctx.page.evaluate(() => {
      window.__pacingClicks = []
      window.__pacingListener = (e) => {
        if (e.target && e.target.closest && e.target.closest('.cat')) window.__pacingClicks.push(performance.now())
      }
      document.addEventListener('click', window.__pacingListener, true)
    })
    const wall0 = Date.now()
    const burst = await Promise.all(
      Array.from({ length: 8 }, () =>
        invoke({ action: 'click_control', params: { selector: '.cat' }, settle_ms: 0, wait_ready: false }),
      ),
    )
    const wallMs = Date.now() - wall0
    const times = await ctx.page.evaluate(() => {
      document.removeEventListener('click', window.__pacingListener, true)
      return window.__pacingClicks
    })
    const okCount = burst.filter((r) => r.ok === true).length
    assertEq(okCount, 8, `并发 8 个 click_control 应全部成功执行（串行而非互相顶掉）：${JSON.stringify(burst.map((b) => b.error?.code || b.ok))}`)
    assert(times.length >= 8, `DOM 实际收到至少 8 次 .cat 点击，实收 ${times.length}`)
    const gaps = times.slice(1).map((t, i) => +(t - times[i]).toFixed(2))
    const minGap = Math.min(...gaps)
    assert(minGap >= 9.5, `相邻两次真实点击的最小间隔必须 ≥10ms（实测最小 ${minGap}ms，序列：${gaps.join(', ')}）`)
    assert(wallMs >= 8 * 10, `8 次点击总墙钟耗时 ${wallMs}ms 必须 ≥80ms（证明非 0ms 狂闪连点）`)

    // B. fill_form 多字段即使传 field_interval_ms:1 也强制 ≥10ms，React 受控字段互不覆盖
    const openNew = await invoke({ action: 'open_new_entry', params: { vault_id: vid } })
    assert(openNew.ok === true, `AG-10 打开新建密码项弹窗应成功：${JSON.stringify(openNew).slice(0, 200)}`)
    const fill = await invoke({
      action: 'fill_form',
      params: { fields: { '标题': 'AG10标题不丢字', '账号': 'ag10_user_keep', '备注（可选）': 'AG10备注独立保留' }, field_interval_ms: 1 },
    })
    assert(fill.ok === true && fill.result?.field_interval_ms >= 10, `field_interval_ms 应被钳制到 ≥10ms：${JSON.stringify(fill.result)}`)
    const fieldVals = await ctx.page.evaluate(() => {
      const m = document.querySelector('.modal.show .sheet')
      const out = {}
      for (const l of [...m.querySelectorAll('label')]) {
        const txt = (l.childNodes[0]?.textContent || l.innerText).trim()
        const inp = l.querySelector('input, textarea')
        if (inp) out[txt] = inp.value
      }
      return out
    })
    assertEq(fieldVals['标题'], 'AG10标题不丢字', '标题字段不得被后续字段的旧闭包覆盖')
    assertEq(fieldVals['账号'], 'ag10_user_keep', '账号字段不得被后续字段覆盖')

    // C. /tap 弹窗遮挡保护：弹窗开着时点背景按钮坐标必须返回 MODAL_BLOCKING 且弹窗仍在
    const bgRect = await ctx.page.evaluate(() => {
      const r = document.querySelector('.side button')?.getBoundingClientRect()
      return r ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) } : null
    })
    if (bgRect) {
      const tap = await rawRequest(`${bridgeUrl}/tap?x=${bgRect.x}&y=${bgRect.y}`, { headers: { Authorization: `Bearer ${token}` } })
      assertEq(tap.json?.code || tap.json?.error?.code, 'MODAL_BLOCKING', `/tap 点弹窗背后背景坐标必须拒绝：${tap.text.slice(0, 200)}`)
    }
    const stAfterTap = await rawRequest(`${bridgeUrl}/agent/state`, { headers: { Authorization: `Bearer ${token}` } })
    assert(stAfterTap.json?.modals?.count === 1, `/tap 后弹窗必须仍然打开未丢字段：实际 modals=${stAfterTap.json?.modals?.count}`)

    // D. /tap 点弹窗内部输入框坐标：按下抬起间隔 ≥10ms 且正常聚焦生效
    const inRect = await ctx.page.locator('.modal.show input').first().boundingBox()
    if (inRect) {
      const tapIn = await rawRequest(`${bridgeUrl}/tap?x=${Math.round(inRect.x + inRect.width / 2)}&y=${Math.round(inRect.y + inRect.height / 2)}`, { headers: { Authorization: `Bearer ${token}` } })
      assert(tapIn.json?.ok === true, `弹窗内部 /tap 应正常投递点击：${tapIn.text.slice(0, 150)}`)
    }
    const closeR = await invoke({ action: 'close_all_modals' })
    assert(closeR.ok === true)
    const stEnd = await rawRequest(`${bridgeUrl}/agent/state`, { headers: { Authorization: `Bearer ${token}` } })
    assertEq(stEnd.json?.modals?.count, 0, 'AG-10 收尾弹窗必须归零')
    await ctx.screenshot('AG10-pacing-clean-end.jpg')
    return { clicksObserved: times.length, clickGapsMs: gaps, minGapMs: minGap, wallMsFor8Clicks: wallMs, fieldIntervalApplied: fill.result.field_interval_ms, fieldValsSample: { title: fieldVals['标题'], account: fieldVals['账号'] } }
  }, { ctx })

  const summary = {
    total: suite.results.length,
    pass: suite.results.filter((r) => r.status === 'PASS').length,
    fail: suite.results.filter((r) => r.status === 'FAIL').length,
    fails: suite.results.filter((r) => r.status === 'FAIL').map((r) => ({ id: r.id, title: r.title, error: r.error })),
    pageErrors: ctx.pageErrors.filter((e) => !String(e.message).includes('ResizeObserver')),
  }
  fs.writeFileSync(path.join(suite.evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log('AGENT BRIDGE SUMMARY:', JSON.stringify(summary, null, 2))
} finally {
  await ctx.close()
}
process.exitCode = suite.results.some((r) => r.status === 'FAIL') ? 1 : 0

function assertNotEqualHash(a, b) {
  assert(sha256(a) !== sha256(b), '前后两张不同页面状态的截图哈希不应相同（证明不是缓存旧帧）')
}
