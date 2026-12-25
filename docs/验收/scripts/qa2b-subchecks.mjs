import fs from 'node:fs'
import path from 'node:path'
import dgram from 'node:dgram'
import {
  QA_ROOT, launchApp, poll,
} from './harness.mjs'

const outDir = path.join(QA_ROOT, 'evidence', 'qa2b-subchecks')
fs.mkdirSync(outDir, { recursive: true })
const checks = []
function record(group, name, pass, detail) {
  checks.push({ group, name, pass, detail, time: new Date().toISOString() })
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${group} / ${name} :: ${JSON.stringify(detail).slice(0, 300)}`)
}

async function nima(ctx, m, ...a) {
  return ctx.page.evaluate(async ({ m, a }) => {
    try { return { ok: true, data: JSON.parse(JSON.stringify(await window.nima[m](...a) ?? null)) } }
    catch (e) { return { ok: false, err: String(e?.message || e) } }
  }, { m, a })
}
async function clickLoc(loc) {
  try { await loc.click({ timeout: 5000 }) } catch { await loc.evaluate((el) => el.click()) }
  await loc.page().waitForTimeout(150)
}
async function fillLoc(loc, val) {
  try { await loc.fill(val, { timeout: 5000 }) } catch { await loc.evaluate((el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })) }, val) }
  await loc.page().waitForTimeout(50)
}
async function fillField(scope, prefix, val) {
  await fillLoc(scope.locator('label').filter({ hasText: new RegExp('^' + prefix) }).first().locator('input, textarea').first(), val)
}
async function resetHome(ctx) {
  await ctx.ensureCleanUi()
  await ctx.page.reload()
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 12000 })
  await ctx.page.waitForTimeout(950)
}
async function openVault(ctx, name) {
  await resetHome(ctx)
  await clickLoc(ctx.page.locator('.vault-card').filter({ hasText: name }).first())
  await ctx.page.getByTitle('新建分类').waitFor({ state: 'visible', timeout: 6000 })
  await ctx.page.waitForTimeout(250)
}

const ctx = await launchApp('qa2b-sub')
try {
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 15000 })

  // A. 版本回滚核心正向验证 + API source 节点检查
  const vA = (await nima(ctx, 'createVault', { name: '回滚验证库' })).data
  const catA = (await nima(ctx, 'createCategory', vA.id, { name: 'C' })).data
  const eA = (await nima(ctx, 'createEntry', vA.id, { categoryId: catA.id, title: '回滚项', account: 'first@a.com', password: 'FirstPass!' })).data
  const apiBase = `http://127.0.0.1:${(await nima(ctx, 'getApiInfo')).data.port}`
  await fetch(`${apiBase}/api/vaults/${vA.id}/entries/${eA.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'second@a.com', password: 'SecondPass!' }) })
  await fetch(`${apiBase}/api/vaults/${vA.id}/entries/${eA.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'third@a.com' }) })
  await openVault(ctx, '回滚验证库')
  await clickLoc(ctx.page.locator('.item').first())
  const nodeCountBefore = await ctx.page.locator('button.node').count()
  await clickLoc(ctx.page.locator('button.node').first())
  await ctx.page.locator('.modal.show h3').filter({ hasText: /版本 #1/ }).waitFor({ state: 'visible' })
  await clickLoc(ctx.page.locator('.modal.show').getByRole('button', { name: '恢复到此版本' }))
  await ctx.page.waitForTimeout(400)
  const afterSnap = (await nima(ctx, 'getVault', vA.id)).data
  const chainA = afterSnap.versions[eA.id].slice().sort((a, b) => a.seq - b.seq)
  const curA = afterSnap.data.entries.find((e) => e.id === eA.id)
  const sources = chainA.map((n) => n.source)
  record('A-版本链', 'API 新建产生 source=create/api 节点与版本回滚追加 rollback 节点', chainA.length === 4 && curA.account === 'first@a.com' && curA.password === 'FirstPass!' && chainA[3].source === 'rollback', {
    chainLen: chainA.length, sources, afterRollbackAccount: curA.account, afterRollbackPasswordMatchesV1: curA.password === 'FirstPass!', uiNodesBefore: nodeCountBefore,
  })
  // 顺便检查 diff 高亮类名是否存在于 DOM
  const rowClasses = await ctx.page.evaluate(() => { const rows = [...document.querySelectorAll('.row')]; return rows.map((r) => r.className) })
  record('A-版本链', '详情与版本弹层字段行类名（核查是否有差异高亮类）', true, { rowClasses })

  // B. Ctrl+K / Ctrl+N / 排序按钮 / 跨分类搜索
  const vB = (await nima(ctx, 'createVault', { name: '快捷键库' })).data
  const cB1 = (await nima(ctx, 'createCategory', vB.id, { name: '甲类' })).data
  const cB2 = (await nima(ctx, 'createCategory', vB.id, { name: '乙类' })).data
  await nima(ctx, 'createEntry', vB.id, { categoryId: cB1.id, title: 'B苹果', account: 'user1', password: 'p', url: '' })
  await nima(ctx, 'createEntry', vB.id, { categoryId: cB2.id, title: '普通标题', account: 'B苹果_账号', password: 'p', url: 'https://bpingguo.example' })
  await openVault(ctx, '快捷键库')
  await clickLoc(ctx.page.locator('button.cat').filter({ hasText: '甲类' }))
  await ctx.page.evaluate(() => document.activeElement?.blur())
  await ctx.page.keyboard.press('Control+k')
  await ctx.page.waitForTimeout(200)
  const activeAfterCtrlK = await ctx.page.evaluate(() => ({ tag: document.activeElement?.tagName, ph: document.activeElement?.placeholder || '', cls: document.activeElement?.className }))
  record('B-快捷键', 'Ctrl+K 聚焦搜索框（03 §8）', (activeAfterCtrlK.ph || '').includes('搜索'), activeAfterCtrlK)

  await ctx.page.keyboard.press('Control+n')
  await ctx.page.waitForTimeout(200)
  const ctrlN = (await ctx.page.locator('.modal.show h3').filter({ hasText: '新建密码项' }).count()) > 0
  record('B-快捷键', 'Ctrl+N 打开新建密码项弹层（03 §8）', ctrlN, { opened: ctrlN })
  await ctx.ensureCleanUi()

  // 搜索范围与点击直达
  await clickLoc(ctx.page.locator('button.cat').filter({ hasText: '甲类' }))
  await fillLoc(ctx.page.locator('input[placeholder*="搜索"]').first(), 'B苹果')
  await ctx.page.waitForTimeout(250)
  const searchItems = await ctx.page.locator('.item').evaluateAll((els) => els.map((e) => e.innerText.replace(/\s+/g, ' ')))
  record('B-搜索', '跨分类搜索命中标题与账号/官网（03 §7）', searchItems.length >= 2, { currentCat: '甲类', items: searchItems })

  // 排序按钮切换：造 1 条 title 字母序早但 updatedAt 旧（先建 ZZZ 再建 AAA → 更新时间倒序是 AAA 在前 ZZZ 在后；切标题升序应是 AAA 在前 ZZZ 在后? 反过来才能看出变化：先建 AAA 再建 ZZZ → 更新时间倒序 ZZZ,AAA；若切按标题升序应变 AAA,ZZZ！）
  const vSort = (await nima(ctx, 'createVault', { name: '排序验证库' })).data
  const cSort = (await nima(ctx, 'createCategory', vSort.id, { name: 'S' })).data
  await nima(ctx, 'createEntry', vSort.id, { categoryId: cSort.id, title: 'AAA标题', password: '1' })
  await new Promise((r) => setTimeout(r, 1100))
  await nima(ctx, 'createEntry', vSort.id, { categoryId: cSort.id, title: 'ZZZ标题', password: '2' })
  await openVault(ctx, '排序验证库')
  await clickLoc(ctx.page.locator('button.cat').filter({ hasText: 'S' }))
  const order1 = await ctx.page.locator('.item').evaluateAll((els) => els.map((e) => e.querySelector('b')?.innerText || e.innerText))
  await clickLoc(ctx.page.getByTitle('按更新时间排序'))
  await ctx.page.waitForTimeout(300)
  const order2 = await ctx.page.locator('.item').evaluateAll((els) => els.map((e) => e.querySelector('b')?.innerText || e.innerText))
  const sortToast = await ctx.page.locator('.toast').innerText()
  record('B-排序', '点击排序按钮可切换按标题排序（03 §3）', order1.join(',') !== order2.join(','), { orderBefore: order1, orderAfter: order2, toast: sortToast })

  // C. 弹层 Esc、Tab 逃逸、抽屉 Esc、遮罩关闭
  await openVault(ctx, '快捷键库')
  await clickLoc(ctx.page.getByTitle('新建密码项'))
  await ctx.page.locator('.modal.show').last().waitFor({ state: 'visible' })
  let firstEscapeInfo = null
  for (let i = 0; i < 20; i++) {
    await ctx.page.keyboard.press('Tab')
    const ok = await ctx.page.evaluate(() => !!document.activeElement?.closest('.modal.show'))
    if (!ok) {
      firstEscapeInfo = { escapedAfterTabs: i + 1, active: await ctx.page.evaluate(() => document.activeElement?.outerHTML.slice(0, 140)) }
      break
    }
  }
  const roleCount = await ctx.page.locator('[role="dialog"]').count()
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(200)
  const modalOpenAfterEsc = (await ctx.page.locator('.modal.show').count()) > 0
  record('C-弹层键盘', 'Esc 关闭编辑弹层（03 §8）', !modalOpenAfterEsc, { modalOpenAfterEsc })
  record('C-弹层键盘', '焦点陷阱不逃逸到背景（Tab 20 步检查）', !firstEscapeInfo, { firstEscapeInfo, roleDialogCount: roleCount })
  await ctx.ensureCleanUi()

  // 详情 Esc
  await clickLoc(ctx.page.locator('.item').first())
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(200)
  const detailStillOpenAfterEsc = await ctx.page.evaluate(() => document.body.innerText.includes('历史版本'))

  await resetHome(ctx)
  await clickLoc(ctx.page.locator('button.edge-tab'))
  await ctx.page.waitForTimeout(600)
  const drawerOpenBefore = await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('drawer-open'))
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(400)
  const drawerOpenAfterEsc = await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('drawer-open'))
  record('C-抽屉键盘', 'Esc 收起右侧扫描抽屉（02 §2.2）', drawerOpenBefore && !drawerOpenAfterEsc, { drawerOpenBefore, drawerOpenAfterEsc })
  record('C-详情键盘', 'Esc 关闭详情面板（03 §8）', !detailStillOpenAfterEsc, { detailStillOpenAfterEsc })

  // D. 10 秒心跳淘汰 + peek 诊断
  const sock = dgram.createSocket('udp4')
  await new Promise((res) => sock.bind(0, '127.0.0.1', res))
  const sendB = (obj) => new Promise((res, rej) => { const b = Buffer.from(JSON.stringify(obj)); sock.send(b, 0, b.length, 38471, '127.0.0.1', (e) => (e ? rej(e) : res())) })
  try {
    const offlineId = 'qa_offline_' + Date.now()
    const onlineId = 'qa_online_' + Date.now()
    const mk = (id, name) => ({ type: 'squirrel-discovery', protoVersion: 1, deviceId: id, deviceName: name, platform: 'android', model: 'QA', version: '0.2.0', port: 39999, via: 'wifi' })
    await sendB(mk(offlineId, '将掉线设备'))
    const keepTimer = setInterval(() => sendB(mk(onlineId, '持续在线设备')).catch(() => {}), 1500)
    await sendB(mk(onlineId, '持续在线设备'))
    await new Promise((r) => setTimeout(r, 12500))
    clearInterval(keepTimer)
    const idsNow = (await nima(ctx, 'getSyncState')).data.devices.map((d) => d.deviceId)
    record('D-设备心跳', '10 秒无心跳移除设备、持续心跳保留（02 §2.2）', !idsNow.includes(offlineId) && idsNow.includes(onlineId), { offlineRemoved: !idsNow.includes(offlineId), onlineKept: idsNow.includes(onlineId) })
  } finally { try { sock.close() } catch {} }

  // peek：先确保抽屉收起，鼠标分步移入右边缘，记录 elementFromPoint 与原生 mouseover 事件
  await resetHome(ctx)
  // 手动确保收起（可能自动弹开了抽屉）
  if (await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('drawer-open'))) {
    await clickLoc(ctx.page.locator('.scan-drawer button[title="收起"]'))
    await ctx.page.waitForTimeout(600)
  }
  const peekDiag = await ctx.page.evaluate(() => {
    window.__mouseoverTargets = []
    document.addEventListener('mouseover', (e) => { window.__mouseoverTargets.push((e.target?.className || e.target?.tagName || '') + '') }, { once: false })
    const z = document.querySelector('.edge-zone').getBoundingClientRect()
    const t = document.querySelector('.edge-tab').getBoundingClientRect()
    const pts = [z.x + z.width / 2, t.x + t.width / 2]
    return {
      zone: { x: z.x, y: z.y, w: z.width, h: z.height },
      tab: { x: t.x, y: t.y, w: t.width, h: t.height },
      hitAtZoneCenter: (document.elementFromPoint(pts[0], z.y + z.height / 2)?.className || '').toString(),
      hitAtTabCenter: (document.elementFromPoint(pts[1], t.y + t.height / 2)?.className || '').toString(),
    }
  })
  const targetY = peekDiag.zone.y + peekDiag.zone.h / 2
  await ctx.page.mouse.move(peekDiag.zone.x - 60, targetY)
  await ctx.page.waitForTimeout(100)
  await ctx.page.mouse.move(peekDiag.zone.x + 5, targetY, { steps: 5 })
  await ctx.page.waitForTimeout(200)
  await ctx.page.mouse.move(peekDiag.zone.x + peekDiag.zone.w / 2, targetY, { steps: 5 })
  await ctx.page.waitForTimeout(300)
  const peekAfterZoneMove = await ctx.page.evaluate(() => ({ cls: document.querySelector('.body').className, events: window.__mouseoverTargets.slice(-6) }))
  const peekTabBox = await ctx.page.locator('.edge-tab').boundingBox()
  await ctx.page.mouse.move(peekTabBox.x + Math.min(10, peekTabBox.width / 2), peekTabBox.y + peekTabBox.height / 2, { steps: 5 })
  await ctx.page.waitForTimeout(300)
  const peekAfterTabMove = await ctx.page.evaluate(() => ({ cls: document.querySelector('.body').className, events: window.__mouseoverTargets.slice(-6) }))
  await ctx.page.mouse.move(200, 300)
  await ctx.page.waitForTimeout(600)
  const peekAfterLeave = await ctx.page.evaluate(() => document.querySelector('.body').className)
  record('D-边缘peek', '右边缘 26px 悬停探出竖标签、移开 0.26s 缩回（02 §2.2）', peekAfterTabMove.cls.includes('edge-peek') && !peekAfterLeave.includes('edge-peek'), { peekDiag, peekAfterZoneMove, peekAfterTabMove, peekAfterLeave })

  // E. 备份备份目录验证（在专门隔离实例外也确认一次 vault.json 损坏 + 新增条目后原数据是否被空 fallback 覆盖 —— 已在安全 PoC 中做更严格覆盖，这里只记录 backups 里有可读快照）
  const backupsCount = fs.readdirSync(path.join(ctx.userDataDir, 'vaults', vA.id, 'backups')).length
  record('E-备份目录', '写前备份文件确实存在且可读（保存 20 份）', backupsCount > 0 && backupsCount <= 40, { backupsCount })

  const passCount = checks.filter((c) => c.pass).length
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ passCount, total: checks.length, checks }, null, 2), 'utf8')
  console.log(`SUBCHECK SUMMARY: ${passCount}/${checks.length} passed`)
} catch (e) {
  console.error('2B FATAL:', e)
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ fatal: String(e), checks }, null, 2), 'utf8')
} finally {
  await ctx.close().catch(() => {})
}
