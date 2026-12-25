import fs from 'node:fs'
import net from 'node:net'
import dgram from 'node:dgram'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Suite, launchApp, assert, assertEq, assertIncludes, poll, httpJson, QA_ROOT, WORKTREE } from './harness.mjs'

const EXPECTED = path.resolve('D:\\programdata\\尼玛管理器开发空间\\squirrel-pc')
assertEq(path.resolve(WORKTREE).toLowerCase(), EXPECTED.toLowerCase(), 'QA_APP_DIR 必须指向主仓 squirrel-pc')

const suite = new Suite('postfix-sync', 'postfix-sync')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 构造沙盒内原生假 adb.exe（用 Windows 自带 csc.exe 编译极小 C# 可执行文件），只响应 devices / forward，不动真 adb、不改网卡
const toolRoot = path.join(QA_ROOT, 'tmp', `fake-adb-${Date.now().toString(36)}`)
const platformTools = path.join(toolRoot, 'platform-tools')
fs.mkdirSync(platformTools, { recursive: true })
const csPath = path.join(toolRoot, 'FakeAdb.cs')
fs.writeFileSync(csPath, `
using System;
using System.Text.RegularExpressions;
public class FakeAdb {
  public static void Main(string[] args) {
    string all = string.Join(" ", args);
    if (all.Contains("devices") && !all.Contains("--list")) {
      Console.Write("List of devices attached\\nFAUX_SERIAL_01\\tdevice product:renoir model:Redmi_K50 device:renoir transport_id:1\\n");
      return;
    }
    if (all.Contains("forward")) {
      if (all.Contains("--list") || all.Contains("--remove")) return;
      Match m = Regex.Match(all, @"tcp:(\\d+)");
      if (m.Success) { Console.Write(m.Groups[1].Value + "\\n"); return; }
    }
  }
}
`, 'utf8')
execFileSync('C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe', ['/nologo', '/target:exe', `/out:${path.join(platformTools, 'adb.exe')}`, csPath], { stdio: 'pipe' })

function sendUdpDiscovery(port, obj) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4')
    const buf = Buffer.from(JSON.stringify(obj), 'utf8')
    sock.send(buf, 0, buf.length, port, '127.0.0.1', (err) => {
      sock.close()
      resolve(!err)
    })
  })
}

/** 模拟安卓 TCP 服务端（支持 PC 作为 initiator 多次连入） */
function createMockAndroidServer(onSession) {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let buf = ''
    let closed = false
    sockets.add(socket)
    const send = (obj) => { try { socket.write(JSON.stringify(obj) + '\n') } catch {} }
    socket.on('data', (d) => {
      buf += d
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          let msg
          try { msg = JSON.parse(line) } catch { continue }
          try { onSession(msg, { send, socket, close: () => socket.destroy() }) } catch (e) { onSession({ __handlerError: String(e) }, { send, socket }) }
        }
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => { closed = true; sockets.delete(socket) })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        port,
        close: async () => {
          for (const s of sockets) s.destroy()
          await new Promise((r) => server.close(() => r()))
        },
      })
    })
  })
}

const BRIDGE_TOKEN = 'sync_suite_bridge_token_2026'
let ctx = await launchApp('postfix-sync', {
  env: {
    SQUIRREL_DEBUG_API: '1',
    SQUIRREL_DEBUG_PORT: '38605',
    SQUIRREL_DEBUG_TOKEN: BRIDGE_TOKEN,
    ANDROID_HOME: toolRoot,
    ANDROID_SDK_ROOT: toolRoot,
  },
})

let bridgeUrl = ''
const bridge = async (action, params = {}) => {
  const r = await httpJson('POST', `${bridgeUrl}/agent/invoke`, { action, params, confirm: true }, { Authorization: `Bearer ${BRIDGE_TOKEN}` }, 20000)
  return r.json
}
const syncState = async () => (await bridge('get_sync_state')).result

try {
  const mainPid = await ctx.main(() => process.pid)
  await poll(async () => {
    const out = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], { encoding: 'utf8' })
    return out.split(/\r?\n/).some((l) => /LISTENING/i.test(l) && l.includes(':38472 ') && Number(l.trim().split(/\s+/).pop()) === mainPid)
  }, { timeout: 8000, message: '38472 未由本测试主进程监听' })

  bridgeUrl = JSON.parse(fs.readFileSync(path.join(ctx.userDataDir, 'debug-bridge.json'), 'utf8')).url

  // 准备 2 个本机保险库
  const sourceVault = await ctx.page.evaluate(() => window.nima.createVault({ name: '电脑源库' }))
  const targetVault = await ctx.page.evaluate(() => window.nima.createVault({ name: '电脑目标库' }))
  const targetCat = await ctx.page.evaluate(async (vid) => {
    const snap = await window.nima.getVault(vid)
    return snap.data.categories[0] || (await window.nima.createCategory(vid, { name: '默认分类' }))
  }, targetVault.id)
  await ctx.page.evaluate(async (vid) => {
    const snap = await window.nima.getVault(vid)
    return snap.data.categories[0] || (await window.nima.createCategory(vid, { name: '默认分类' }))
  }, sourceVault.id)
  await ctx.page.evaluate(async ({ vid, name, pw }) => {
    const snap = await window.nima.getVault(vid)
    await window.nima.createEntry(vid, { categoryId: snap.data.categories[0].id, title: name, password: pw })
  }, { vid: sourceVault.id, name: '电脑专属条目_SYNC', pw: 'PC_TO_PHONE_1' })
  await sleep(120)
  // 让 targetVault updatedAt 更晚，以便证明选择源库按指定 vaultId 而非盲目选最新库
  await ctx.page.evaluate(async ({ vid, cid }) => {
    await window.nima.createEntry(vid, { categoryId: cid, title: '电脑原有密码_KEEP', password: 'KEEP_ME_9' })
  }, { vid: targetVault.id, cid: targetCat.id })

  await suite.run('S-01', '同一台手机 USB 横条 + WiFi 广播合并为一张卡（显示 WiFi 已合并），不再双卡并列（初测 G-13 转 PASS）', 'P1', async () => {
    // 等 USB 设备被 adb 轮询发现
    await poll(async () => {
      const st = await syncState()
      return st.devices.some((d) => d.via === 'usb' && d.deviceName.includes('Redmi K50'))
    }, { timeout: 10000, message: 'USB 模拟手机未被发现' })

    // 发同型号 WiFi UDP 广播（多播几次避开广播回复间隔）
    for (let i = 0; i < 5; i++) {
      await sendUdpDiscovery(38471, {
        type: 'squirrel-discovery',
        protoVersion: 1,
        deviceId: 'wifi_k50_mock_01',
        deviceName: '手机 Redmi K50',
        platform: 'android',
        model: 'Redmi K50',
        version: '0.2.0',
        port: 38472,
        via: 'wifi',
      })
      await sleep(160)
    }
    await sleep(400)
    const st = await syncState()
    const matching = st.devices.filter((d) => d.model.replace(/\s+/g, '') === 'RedmiK50' || d.deviceName.includes('Redmi K50'))
    assertEq(matching.length, 1, `同一台 Redmi K50 在设备列表中只应有 1 个合并条目，实际：${JSON.stringify(st.devices)}`)
    assertEq(matching[0].via, 'usb', '合并后优先走 USB 直连（via=usb）')
    assertEq(matching[0].alsoOnWifi, true, '合并项 alsoOnWifi 应为 true')
    assert((matching[0].altDeviceIds || []).includes('wifi_k50_mock_01'), `altDeviceIds 应包含 WiFi 别名 id：${JSON.stringify(matching[0])}`)

    // UI 抽屉验证：1 个 .usb-bar，0 个同名 .dev-card，副标题写明 WiFi 已合并
    await bridge('open_sync_drawer')
    await sleep(400)
    const ui = await ctx.page.evaluate(() => ({
      usbBars: [...document.querySelectorAll('.usb-bar')].map((b) => b.innerText.replace(/\s+/g, ' ').trim()),
      devCards: [...document.querySelectorAll('.dev-card')].map((b) => b.innerText.replace(/\s+/g, ' ').trim()),
    }))
    const usbRedmi = ui.usbBars.filter((t) => t.includes('Redmi K50'))
    const devRedmi = ui.devCards.filter((t) => t.includes('Redmi K50'))
    assertEq(usbRedmi.length, 1, `UI 上同名手机应只有 1 条 USB 横条：${JSON.stringify(ui)}`)
    assertEq(devRedmi.length, 0, `USB+WiFi 合并后不应再并列渲染 WiFi 卡片：${JSON.stringify(ui)}`)
    assertIncludes(usbRedmi[0], '数据线直连 · WiFi 已合并', 'USB 横条副标题应提示 WiFi 已合并')
    await ctx.screenshot('S01-usb-wifi-merged-single-bar.jpg')
    return { mergedDevice: matching[0], ui }
  }, { ctx })

  await suite.run('S-02', 'PC 发起连接 → 配对码交换 → 点「从电脑同步到手机」UI 按钮 → 手机正确收到源库包', 'P0', async () => {
    await ctx.ensureCleanUi()
    await bridge('sync_cancel')
    await sleep(200)
    const wireFrames = []
    let curSend = null
    let resolveAction = null
    const mock = await createMockAndroidServer((msg, conn) => {
      wireFrames.push({ dir: 'in', type: msg.type, action: msg.action, vaultId: msg.vaultId, vaultName: msg.vault?.vault?.name, entryTitles: msg.vault?.entries?.map((e) => e.title) })
      if (msg.type === 'hello') {
        // 模拟手机端用户核对配对码并确认接受
        conn.send({ type: 'pair', accepted: true, deviceId: 'mock_phone_srv_1', deviceName: '测试手机Mock', platform: 'android', model: 'MockPhoneX', version: '0.2.0', via: 'wifi' })
      } else if (msg.type === 'vault') {
        if (msg.vault && curSend === 'send') {
          curSend = 'done'
          conn.send({ type: 'result', ok: true, summary: { added: 1, updated: 0, categories: 0 } })
        } else if (msg.vault) {
          conn.send({ type: 'result', ok: true, summary: { added: 0, updated: 0, categories: 0 } })
        }
      } else if (msg.type === 'action') {
        if (resolveAction) { const fn = resolveAction; resolveAction = null; fn(msg) }
      }
    })

    try {
      for (let i = 0; i < 4; i++) await sendUdpDiscovery(38471, { type: 'squirrel-discovery', protoVersion: 1, deviceId: 'mock_phone_srv_1', deviceName: '测试手机Mock', platform: 'android', model: 'MockPhoneX', version: '0.2.0', port: mock.port, via: 'wifi' })
      await sleep(300)

      const connR = await bridge('sync_connect', { device_id: 'mock_phone_srv_1' })
      assert(connR.ok === true, `sync_connect 调用失败：${JSON.stringify(connR)}`)
      await poll(async () => (await syncState()).session?.phase === 'connected', { timeout: 5000, message: '配对后 PC 未进入 connected 状态' })

      // UI 抽屉应显示两个同步按钮
      await bridge('open_sync_drawer')
      await sleep(250)
      const btns = await ctx.page.locator('.sync-actions button').allInnerTexts()
      assertIncludes(btns.map((s) => s.trim()).join('|'), '从电脑同步到手机')
      assertIncludes(btns.map((s) => s.trim()).join('|'), '从手机同步到电脑')
      await ctx.screenshot('S02-connected-two-sync-buttons.jpg')

      // 在 UI 下拉框选择「电脑源库」并真实点击「从电脑同步到手机」按钮
      await ctx.page.evaluate((vid) => {
        const sel = document.querySelector('.sync-pick select')
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, vid)
        sel.dispatchEvent(new Event('change', { bubbles: true }))
      }, sourceVault.id)
      await sleep(120)
      curSend = 'send'
      await ctx.page.evaluate(() => [...document.querySelectorAll('.sync-actions button')].find((b) => b.innerText.trim() === '从电脑同步到手机')?.click())
      await poll(async () => (await syncState()).session?.phase === 'done', { timeout: 5000, message: '点击「从电脑同步到手机」后会话未进入 done' })

      const vaultFrame = wireFrames.find((f) => f.type === 'vault')
      assert(vaultFrame, 'mock 手机应收到 PC 发来的 vault 帧')
      assert(vaultFrame.entryTitles?.includes('电脑专属条目_SYNC'), `发给手机的包里应包含源库条目「电脑专属条目_SYNC」，实际：${JSON.stringify(vaultFrame)}`)
      assertEq(vaultFrame.vaultName, '电脑源库', '发给手机的包名应为所选源库「电脑源库」')
      await ctx.screenshot('S03-send-complete-ui.jpg')
      await bridge('sync_cancel')
      return { buttons: btns.map((b) => b.trim()), wireFrames }
    } finally {
      await mock.close()
    }
  }, { ctx })

  await suite.run('S-03', '点「从手机同步到电脑」合并进所选本机目标库（不乱建新库、不清空原有密码），receive 帧不污染线上协议', 'P0', async () => {
    await bridge('sync_cancel')
    await sleep(250)
    let wireFrames = []
    const phonePkg = {
      format: 'squirrel-vault-export',
      version: 1,
      exportedAt: Date.now(),
      vault: { id: 'phone_orig_vault_xyz_001', name: '手机本地专用库名', color: '#10B981', avatar: '', updatedAt: Date.now() },
      categories: [{ id: 'cat_phone_01', name: '手机分类', sortOrder: 10, createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null }],
      entries: [{ id: 'ent_phone_pw_01', categoryId: 'cat_phone_01', title: '手机发来的密码_PHONE2PC', account: 'phone@qa', password: 'PHONE_SECRET_888', secondaryPassword: null, url: 'https://phone.example', note: '', avatar: '', createdAt: Date.now(), updatedAt: Date.now(), deletedAt: null, currentVersionId: 'ver_phone_01' }],
      versions: {
        ent_phone_pw_01: [{ id: 'ver_phone_01', entryId: 'ent_phone_pw_01', seq: 1, prevId: null, nextId: null, createdAt: Date.now(), source: 'create', changedFields: [], snapshot: { title: '手机发来的密码_PHONE2PC', account: 'phone@qa', url: 'https://phone.example', password: 'PHONE_SECRET_888', secondaryPassword: null, note: '' } }],
      },
    }
    const mock = await createMockAndroidServer((msg, conn) => {
      wireFrames.push({ type: msg.type, action: msg.action, hasVaultIdField: Object.prototype.hasOwnProperty.call(msg, 'vaultId'), vaultId: msg.vaultId })
      if (msg.type === 'hello') {
        conn.send({ type: 'pair', accepted: true, deviceId: 'mock_phone_srv_1', deviceName: '测试手机Mock', platform: 'android', model: 'MockPhoneX', version: '0.2.0' })
      } else if (msg.type === 'action' && msg.action === 'receive') {
        conn.send({ type: 'vault', vault: phonePkg })
      }
    })

    try {
      for (let i = 0; i < 4; i++) await sendUdpDiscovery(38471, { type: 'squirrel-discovery', protoVersion: 1, deviceId: 'mock_phone_srv_1', deviceName: '测试手机Mock', platform: 'android', model: 'MockPhoneX', version: '0.2.0', port: mock.port, via: 'wifi' })
      await sleep(250)
      await bridge('sync_connect', { device_id: 'mock_phone_srv_1' })
      await poll(async () => (await syncState()).session?.phase === 'connected', { timeout: 5000 })
      await bridge('open_sync_drawer')
      await sleep(200)

      const vaultsBefore = await ctx.page.evaluate(() => window.nima.listVaults())
      const countBefore = vaultsBefore.length

      // UI 选择本机目标库「电脑目标库」并点击「从手机同步到电脑」
      await ctx.page.evaluate((vid) => {
        const sel = document.querySelector('.sync-pick select')
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, vid)
        sel.dispatchEvent(new Event('change', { bubbles: true }))
      }, targetVault.id)
      await sleep(120)
      await ctx.page.evaluate(() => [...document.querySelectorAll('.sync-actions button')].find((b) => b.innerText.trim() === '从手机同步到电脑')?.click())
      await poll(async () => (await syncState()).session?.phase === 'done', { timeout: 6000, message: 'receive 同步未进入 done 状态' })
      await sleep(250)

      const vaultsAfter = await ctx.page.evaluate(() => window.nima.listVaults())
      assertEq(vaultsAfter.length, countBefore, `合并进指定目标库时保险库总数不应增加（手机库名不应另建新库）！前 ${countBefore} 后 ${vaultsAfter.length}`)
      assert(!vaultsAfter.some((v) => v.name === '手机本地专用库名'), '不应出现手机包名命名的孤儿保险库')

      // 通过本地 API 核对电脑目标库同时有原有密码与新合并进来的手机密码
      const apiBase = (await ctx.apiBase()).url
      const tEntries = (await httpJson('GET', `${apiBase}/api/vaults/${targetVault.id}/entries`)).json.data
      assert(tEntries.some((e) => e.title === '电脑原有密码_KEEP' && e.password === 'KEEP_ME_9'), '合并后目标库原有的密码必须保留不丢')
      const merged = tEntries.find((e) => e.title === '手机发来的密码_PHONE2PC')
      assert(merged, `目标库中应出现从手机合并来的密码项：实际条目 ${tEntries.map((e) => e.title).join(',')}`)
      assertEq(merged.password, 'PHONE_SECRET_888', '合并进来的密码内容必须准确')
      // 目标分类应是目标库下的合法分类而非孤儿分类 ID
      const targetCats = await ctx.page.evaluate(async (vid) => (await window.nima.getVault(vid)).data.categories, targetVault.id)
      assert(targetCats.some((c) => c.id === merged.categoryId) || merged.categoryId === targetCat.id, `合并条目的 categoryId 必须落在目标库合法分类内：实际 ${merged.categoryId}`)

      const actionFrame = wireFrames.find((f) => f.type === 'action')
      assert(actionFrame && actionFrame.action === 'receive', 'PC 应向手机发送 action=receive 帧')
      assertEq(actionFrame.hasVaultIdField, false, 'receive action 帧线上不应携带 vaultId（兼容安卓不读 msg.vaultId 的现状）')
      await ctx.screenshot('S04-receive-merged-target.jpg')
      await bridge('sync_cancel')
      return { vaultCountUnchanged: true, actionFrame, mergedPasswordOk: true, originalKept: true, targetCategories: targetCats.map((c) => c.name) }
    } finally {
      await mock.close()
    }
  }, { ctx })

  await suite.run('S-04', '对端（手机）发起 receive 拉取：PC 优先导出手机指定的 sourceVaultId 而非盲目取最新库', 'P1', async () => {
    await bridge('sync_cancel')
    await sleep(250)
    const receivedVaults = []
    const mock = await createMockAndroidServer((msg, conn) => {
      if (msg.type === 'hello') {
        // 注意：PC 是 initiator，手机发 pair accepted
        conn.send({ type: 'pair', accepted: true, deviceId: 'mock_phone_srv_1', deviceName: '测试手机Mock', platform: 'android', model: 'MockPhoneX', version: '0.2.0' })
      } else if (msg.type === 'vault' && msg.vault) {
        receivedVaults.push(msg.vault)
        conn.send({ type: 'result', ok: true, summary: { added: 1, updated: 0, categories: 0 } })
      } else if (msg.type === 'connected') {
        // noop
      }
    })
    // 改用主动推送：配对完成后由手机发 action:receive（需要 PC 处于 connected，mock 在 hello 后直接发 pair 再发 action）
    await mock.close()
    const sentPhoneCmd = []
    let readyPairResolve = null
    const phoneReady = new Promise((r) => { readyPairResolve = r })
    const mock2 = await createMockAndroidServer((msg, conn) => {
      if (msg.type === 'hello') {
        conn.send({ type: 'pair', accepted: true, deviceId: 'mock_phone_srv_1', deviceName: '测试手机Mock', platform: 'android', model: 'MockPhoneX', version: '0.2.0' })
        setTimeout(() => {
          // 手机主动发起拉取：要的是「电脑源库」sourceVault.id（尽管电脑目标库 updatedAt 更新）
          sentPhoneCmd.push({ type: 'action', action: 'receive', vaultId: sourceVault.id })
          conn.send({ type: 'action', action: 'receive', vaultId: sourceVault.id })
          readyPairResolve()
        }, 150)
      } else if (msg.type === 'vault' && msg.vault) {
        receivedVaults.push(msg.vault)
        conn.send({ type: 'result', ok: true, summary: { added: 1, updated: 0, categories: 0 } })
      }
    })
    try {
      for (let i = 0; i < 4; i++) await sendUdpDiscovery(38471, { type: 'squirrel-discovery', protoVersion: 1, deviceId: 'mock_phone_srv_1', deviceName: '测试手机Mock', platform: 'android', model: 'MockPhoneX', version: '0.2.0', port: mock2.port, via: 'wifi' })
      await sleep(250)
      await bridge('sync_connect', { device_id: 'mock_phone_srv_1' })
      await poll(async () => (await syncState()).session?.phase === 'connected', { timeout: 5000 })
      await phoneReady
      await poll(() => receivedVaults.length >= 1, { timeout: 5000, message: '手机发起 receive 后未收到 PC 导出的 vault 包' })
      await poll(async () => (await syncState()).session?.phase === 'done', { timeout: 5000 }).catch(() => {})
      assertEq(receivedVaults[0].vault?.name || '', '电脑源库', `手机明确指定 vaultId=${sourceVault.id} 时，PC 应导出「电脑源库」而不是最新修改的「电脑目标库」，实际导出：${JSON.stringify(receivedVaults[0].vault?.name)}`)
      await bridge('sync_cancel')
      return { requestedSourceVault: sourceVault.name, exportedVaultName: receivedVaults[0].vault?.name }
    } finally {
      await mock2.close()
    }
  }, { ctx })

  await suite.run('S-05', '未配对会话无法通过 action/vault 帧直接拉库或写库（反向 PC 作为 responder）', 'P0', async () => {
    await bridge('sync_cancel')
    await sleep(250)
    // 直接在 Node 里开 TCP client 连 PC 38472
    const replies = []
    await new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: 38472 })
      let buf = ''
      sock.setEncoding('utf8')
      sock.on('data', (d) => {
        buf += d
        let idx
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line) try { replies.push(JSON.parse(line)) } catch {}
        }
      })
      sock.on('connect', () => {
        sock.write(JSON.stringify({ type: 'hello', protoVersion: 1, deviceId: 'untrusted_phone_client', deviceName: '未受信客户端', platform: 'android', pairCode: '222222' }) + '\n')
        setTimeout(() => {
          // 在 incoming 未点击「接受」时，尝试 action:receive 拉取电脑库
          sock.write(JSON.stringify({ type: 'action', action: 'receive' }) + '\n')
          setTimeout(() => {
            sock.destroy()
            resolve()
          }, 700)
        }, 150)
      })
      sock.on('error', () => {})
      sock.on('close', () => { resolve() })
      setTimeout(() => { try { sock.destroy() } catch {} resolve() }, 2500)
    })
    assert(!replies.some((m) => m.type === 'vault'), `未点击接受配对前绝不能向 socket 导出电脑 vault 数据！实际回复：${JSON.stringify(replies.map((r) => r.type))}`)
    await bridge('sync_cancel')
    return { replyTypes: replies.map((r) => r.type), leakedVaultFrame: false }
  }, { ctx })

  const summary = {
    total: suite.results.length,
    pass: suite.results.filter((r) => r.status === 'PASS').length,
    fail: suite.results.filter((r) => r.status === 'FAIL').length,
    fails: suite.results.filter((r) => r.status === 'FAIL').map((r) => ({ id: r.id, title: r.title, error: r.error })),
    pageErrors: ctx.pageErrors,
  }
  fs.writeFileSync(path.join(suite.evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log('SYNC SUMMARY:', JSON.stringify(summary, null, 2))
} finally {
  await ctx.close()
  try { fs.rmSync(toolRoot, { recursive: true, force: true }) } catch {}
}
process.exitCode = suite.results.some((r) => r.status === 'FAIL') || ctx.pageErrors.length ? 1 : 0
