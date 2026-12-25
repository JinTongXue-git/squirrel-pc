import fs from 'node:fs'
import path from 'node:path'
import dgram from 'node:dgram'
import {
  QA_ROOT, Suite, launchApp, assert, assertEq, assertIncludes, poll, realDataDirSnapshot,
} from './harness.mjs'

let seqN = 0
function uid(p = 'U') { seqN += 1; return `${p}${seqN}${Math.random().toString(36).slice(2, 5)}` }

async function nima(ctx, m, ...a) {
  return ctx.page.evaluate(async ({ m, a }) => {
    try { return { ok: true, data: JSON.parse(JSON.stringify(await window.nima[m](...a) ?? null)) } }
    catch (e) { return { ok: false, err: String(e?.message || e) } }
  }, { m, a })
}

// 优先等真实交互稳定后点击（等抽屉滑动动画落定），超时或不可见时才 DOM click 兜底
async function clickLoc(loc) {
  try { await loc.click({ timeout: 5000 }) }
  catch { await loc.evaluate((el) => el.click()) }
  await loc.page().waitForTimeout(150)
}

async function fillLoc(loc, val) {
  try { await loc.fill(val, { force: true, timeout: 2000 }) }
  catch {
    await loc.evaluate((el, v) => {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
      setter.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }, val)
  }
  await loc.page().waitForTimeout(50)
}

async function fillField(scope, labelPrefix, val) {
  const lbl = scope.locator('label').filter({ hasText: new RegExp('^' + labelPrefix) }).first()
  const inp = lbl.locator('input, textarea').first()
  await fillLoc(inp, val)
}

async function resetHome(ctx) {
  await ctx.ensureCleanUi()
  await ctx.page.reload()
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 12000 })
  // 等附近设备触发的抽屉自动弹出动画（约0.3s）完全落定，避免位移中点卡片导致 mousedown/mouseup 错位
  await ctx.page.waitForTimeout(950)
}

async function openVaultUI(ctx, vname) {
  await resetHome(ctx)
  await clickLoc(ctx.page.locator('.vault-card').filter({ hasText: vname }).first())
  await ctx.page.getByTitle('新建分类').waitFor({ state: 'visible', timeout: 6000 })
  await ctx.page.waitForTimeout(200)
}

async function makeVaultOpen(ctx, vname, catNames = []) {
  const r = await nima(ctx, 'createVault', { name: vname })
  assert(r.ok, `建库 ${vname} 失败`, true, r.err)
  for (const cn of catNames) {
    await nima(ctx, 'createCategory', r.data.id, { name: cn })
  }
  await openVaultUI(ctx, vname)
  if (catNames.length) await selectCat(ctx, catNames[0])
  return r.data
}

async function selectCat(ctx, name) {
  await clickLoc(ctx.page.locator('button.cat').filter({ hasText: name }).first())
  await ctx.page.waitForTimeout(200)
}

async function newEntryUI(ctx, { title, account = '', password = '', secondary = '', url = '', note = '', categoryName }) {
  if (categoryName) await selectCat(ctx, categoryName)
  await clickLoc(ctx.page.getByTitle('新建密码项'))
  const m = ctx.page.locator('.modal.show').last()
  await m.locator('input').first().waitFor({ state: 'visible' })
  await fillField(m, '标题', title)
  await fillField(m, '账号', account)
  await fillField(m, '密码', password)
  if (secondary) await fillField(m, '二级密码', secondary)
  if (url) await fillField(m, '官网', url)
  if (note) await fillField(m, '备注', note)
  await clickLoc(m.locator('button').filter({ hasText: /^保存$/ }).last())
  await poll(async () => (await ctx.page.locator('.modal.show h3').filter({ hasText: /新建密码项/ }).count()) === 0, { timeout: 4000, message: `新建条目 ${title} 弹层未关闭` })
  await ctx.page.waitForTimeout(200)
}

async function clickItem(ctx, title) {
  await clickLoc(ctx.page.locator('.item').filter({ hasText: title }).first())
  await ctx.page.waitForTimeout(200)
}

const realBefore = realDataDirSnapshot()
const suite = new Suite('qa2-functional-gaps', 'qa2-functional-gaps')
const ctx = await launchApp('qa2-func')

try {
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 15000 })

  await suite.run('G-01', '复制密码后 30 秒自动清剪贴板（全程不碰剪贴板的干净 PoC）', 'P0', async () => {
    await makeVaultOpen(ctx, uid('剪贴库'), ['C'])
    const pw = 'REAL_SECRET_DoNotKeep_99'
    await newEntryUI(ctx, { title: '剪贴真实测试', account: 'u', password: pw, categoryName: 'C' })
    await clickItem(ctx, '剪贴真实测试')
    await ctx.clipboardWrite('INITIAL_EMPTY_SENTINEL')
    await clickLoc(ctx.page.getByTitle('复制密码').first())
    await ctx.page.waitForTimeout(300)
    const cNow = await ctx.clipboardRead()
    const toastNow = await ctx.page.locator('.toast').innerText().catch(() => '')
    await new Promise((r) => setTimeout(r, 32500))
    const cAfter32 = await ctx.clipboardRead()
    assertEq(cNow, pw, '点击复制密码后剪贴板应立即变为密码')
    assert(cAfter32 === '', `契约 03 §8 要求复制密码 30 秒后自动清除剪贴板（期间无任何剪贴板操作），实际 32 秒后剪贴板仍为密码明文：${JSON.stringify(cAfter32)}；当时 toast 为「${toastNow}」`, '剪贴板为空', { after32: cAfter32, toast: toastNow })
    return { cAfter32, toastNow }
  }, { ctx })

  await suite.run('G-02', '复制账号/官网/二级密码均一键复制且有「已复制」反馈', 'P1', async () => {
    await makeVaultOpen(ctx, uid('复制库'), ['C'])
    await newEntryUI(ctx, { title: '复制项', account: 'copy_acc@qq.com', password: 'p123', secondary: '999888', url: 'example.com', categoryName: 'C' })
    await clickItem(ctx, '复制项')
    const buttons = await ctx.page.locator('button[title]').evaluateAll((bs) => bs.map((b) => b.title).filter(Boolean))
    const results = {}
    for (const [key, titleSub, expected] of [
      ['acc', '复制账号', 'copy_acc@qq.com'],
      ['pw', '复制密码', 'p123'],
      ['url', '复制官网', 'https://example.com'],
      ['sec', '复制二级密码', '999888'],
    ]) {
      const b = ctx.page.locator(`button[title*="${titleSub}"]`).first()
      const exists = (await b.count()) > 0
      let clip = null, toast = ''
      if (exists) {
        await clickLoc(b)
        clip = await ctx.clipboardRead()
        toast = await ctx.page.locator('.toast').innerText().catch(() => '')
      }
      results[key] = { exists, clip, toast, ok: exists && (key === 'url' ? (clip || '').includes('example.com') : clip === expected) && toast.includes('已复制') }
    }
    const bad = Object.entries(results).filter(([, v]) => !v.ok)
    assert(bad.length === 0, `部分复制按钮缺失或复制结果/提示不符：${JSON.stringify(results)}（详情可用按钮 title：${buttons.join(',')}）`, '4 项均可一键复制且 toast 含已复制', results)
    return { buttons, results }
  }, { ctx })

  await suite.run('G-03', '版本链：新建/取消/无变化保存/编辑/回滚规则与 prev-next 链完整', 'P0', async () => {
    await makeVaultOpen(ctx, uid('版本链库'), ['V'])
    const title = '版本链主角'
    await newEntryUI(ctx, { title, account: 'acc_v1', password: 'pass_v1', note: 'note1', categoryName: 'V' })

    // 1. 编辑改后取消 → 不产节点
    await clickItem(ctx, title)
    await clickLoc(ctx.page.locator('button.btn').filter({ hasText: /^编辑$/ }).first())
    let m = ctx.page.locator('.modal.show').last()
    await fillField(m, '账号', 'cancel_should_not_persist')
    await clickLoc(m.locator('button').filter({ hasText: /^取消$/ }).last())

    // 2. 内容完全没变直接保存 → 按 07 §3 不产节点（实现 changedFields.length===0 直接 return）
    await clickItem(ctx, title)
    await clickLoc(ctx.page.locator('button.btn').filter({ hasText: /^编辑$/ }).first())
    m = ctx.page.locator('.modal.show').last()
    await m.locator('input').first().waitFor({ state: 'visible' })
    await clickLoc(m.locator('button').filter({ hasText: /^保存$/ }).last())

    // 3. 连续 5 次有效修改 → 加新建应 6 个节点
    const updates = [
      ['账号', 'acc_v2'], ['密码', 'pass_v3'], ['备注', 'note_v4'], ['官网', 'ver.example.com'], ['账号', 'acc_v6'],
    ]
    for (const [field, val] of updates) {
      await clickItem(ctx, title)
      await clickLoc(ctx.page.locator('button.btn').filter({ hasText: /^编辑$/ }).first())
      m = ctx.page.locator('.modal.show').last()
      await m.locator('input').first().waitFor({ state: 'visible' })
      await fillField(m, field, val)
      await clickLoc(m.locator('button').filter({ hasText: /^保存$/ }).last())
      await ctx.page.waitForTimeout(200)
    }

    const vlist = (await nima(ctx, 'listVaults')).data.find((v) => v.name.startsWith('版本链库'))
    const snap1 = (await nima(ctx, 'getVault', vlist.id)).data
    const eid = snap1.data.entries.find((e) => e.title === title).id
    const chain1 = (snap1.versions[eid] || []).slice().sort((a, b) => a.seq - b.seq)
    let chainClosed = chain1.length === 6
    for (let i = 0; i < chain1.length; i++) {
      if (chain1[i].seq !== i + 1 || chain1[i].prevId !== (i === 0 ? null : chain1[i - 1].id) || chain1[i].nextId !== (i === chain1.length - 1 ? null : chain1[i + 1].id)) chainClosed = false
    }
    // 4. 历史节点预览（点第一个节点）→ 只读 + 密码隐藏/显示/复制 + 差异高亮
    await clickItem(ctx, title)
    await clickLoc(ctx.page.locator('button.node').first())
    await ctx.page.locator('.modal.show h3').filter({ hasText: /版本 #1/ }).waitFor({ state: 'visible', timeout: 4000 })
    const vm = ctx.page.locator('.modal.show').last()
    const vmInfo = await vm.evaluate((el) => ({
      text: el.innerText,
      inputs: el.querySelectorAll('input, textarea, select').length,
      buttons: [...el.querySelectorAll('button')].map((b) => (b.innerText || b.title || '').trim()),
      highlightedRows: [...el.querySelectorAll('.row')].filter((r) => {
        const cs = getComputedStyle(r)
        return cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'rgb(255, 255, 255)'
      }).length,
    }))
    const shot = await ctx.screenshot('g03-version-preview-modal.jpg')
    const pwPlainInPreview = vmInfo.text.includes('pass_v1') && !vmInfo.text.includes('••••')
    const hasShowToggle = vmInfo.buttons.some((b) => /显示|隐藏/.test(b))
    const hasCopyPw = vmInfo.buttons.some((b) => /复制密码/.test(b))

    // 5. 回滚到第 1 版
    await clickLoc(vm.getByRole('button', { name: '恢复到此版本' }))
    await ctx.page.waitForTimeout(400)
    const snap2 = (await nima(ctx, 'getVault', vlist.id)).data
    const e2 = snap2.data.entries.find((x) => x.id === eid)
    const chain2 = (snap2.versions[eid] || []).slice().sort((a, b) => a.seq - b.seq)
    const lastNode = chain2[chain2.length - 1]

    assertEq(chain1.length, 6, '新建1 + 取消不产 + 无变化不产 + 5次有效修改 = 6 个版本节点（07 §3）')
    assert(chainClosed, '链 prevId/nextId 闭环且 seq 连续（07 §8）', true, chainClosed)
    assert(vmInfo.inputs === 0, '历史版本预览应为只读', 0, vmInfo.inputs)
    assert(!pwPlainInPreview && hasShowToggle && hasCopyPw, `契约 07 §5 明确要求历史节点「密码默认隐藏，可点显示/复制」。实测弹层直接明文显示旧密码 pass_v1，显隐按钮=${hasShowToggle}，复制按钮=${hasCopyPw}，按钮清单=${JSON.stringify(vmInfo.buttons)}`, { maskedByDefault: true, hasShowToggle: true, hasCopyPw: true }, { pwPlainInPreview, hasShowToggle, hasCopyPw, buttons: vmInfo.buttons })
    assertEq(e2.account, 'acc_v1', '恢复到 seq=1 后账号应回到 acc_v1')
    assertEq(chain2.length, 7, '回滚应在第 6 节点后追加第 7 节点（07 §4）')
    assertEq(lastNode.source, 'rollback', '回滚新节点 source 应为 rollback')
    return { chainLenBefore: chain1.length, chainClosed, sources: chain1.map((n) => n.source), vmInfo, pwPlainInPreview, hasShowToggle, hasCopyPw, shot, afterRollbackLen: chain2.length, lastSource: lastNode.source, currentAccount: e2.account }
  }, { ctx })

  await suite.run('G-04', '删除密码项：确认弹窗承诺进回收站，回收站能否找回', 'P0', async () => {
    await makeVaultOpen(ctx, uid('删除库'), ['D'])
    const t = uid('待找回项')
    await newEntryUI(ctx, { title: t, account: 'del_acc', password: 'del_pw_secret', categoryName: 'D' })
    await clickItem(ctx, t)
    await clickLoc(ctx.page.locator('button.btn.danger').filter({ hasText: /删除/ }).last())
    const dm = ctx.page.locator('.modal.show').last()
    await dm.waitFor({ state: 'visible' })
    const confirmText = await dm.innerText()
    await clickLoc(dm.locator('button.danger-solid').filter({ hasText: /^删除$/ }))
    await ctx.page.waitForTimeout(300)

    await clickLoc(ctx.page.locator('button.side-btn').filter({ hasText: '回收站' }))
    await ctx.page.waitForTimeout(300)
    const afterTrashClick = await ctx.page.locator('body').innerText()
    const toastTxt = await ctx.page.locator('.toast').innerText().catch(() => '')
    const shot = await ctx.screenshot('g04-trash-stub-evidence.jpg')

    const vlist = (await nima(ctx, 'listVaults')).data.find((v) => v.name.startsWith('删除库'))
    const snap = (await nima(ctx, 'getVault', vlist.id)).data
    const deletedEntry = snap.data.entries.find((e) => e.title === t)
    const hasRestoreUI = /恢复此|还原|恢复条目|彻底删除|清空回收站/.test(afterTrashClick)

    // 也检查 IPC 是否存在恢复已删除条目的通道（preload 里无 restoreEntry）
    const restoreApiInPreload = await ctx.page.evaluate(() => typeof window.nima.restoreEntry === 'function' || typeof window.nima.purgeTrash === 'function')
    assert(hasRestoreUI || restoreApiInPreload, `删除确认弹窗承诺「${confirmText.replace(/\n/g, ' ')}」、toast 也提示已移入回收站，数据在磁盘确实存在（deletedAt=${deletedEntry?.deletedAt}），但点左侧「回收站」仅弹出提示「${toastTxt}」，无任何恢复/彻底删除/清空 UI 或 IPC 接口——用户误删的密码在 PC 端永远无法找回！`, '回收站页面可恢复/彻底删除', { toastTxt, hasRestoreUI, restoreApiInPreload })
    return { confirmText, toastTxt, hasRestoreUI, restoreApiInPreload, deletedAtInFile: deletedEntry?.deletedAt, shot }
  }, { ctx })

  await suite.run('G-05', '删除非空分类 UI：可选择移入其他分类（不误删条目）与连同删除选项', 'P0', async () => {
    const v = await makeVaultOpen(ctx, uid('分类去向库'), ['源类A', '目标类B'])
    await newEntryUI(ctx, { title: '搬家条目Q', account: 'qa', password: 'qp', categoryName: '源类A' })
    await selectCat(ctx, '源类A')
    const catA = ctx.page.locator('button.cat').filter({ hasText: '源类A' }).first()
    await clickLoc(catA.locator('.cat-edit'))
    const rm = ctx.page.locator('.modal.show').last()
    await rm.locator('button').filter({ hasText: '删除分类' }).click()
    await ctx.page.waitForTimeout(200)
    const dm = ctx.page.locator('.modal.show').last()
    const delDialogText = await dm.innerText()
    const shot = await ctx.screenshot('g05-delete-category-choice.jpg')
    // 默认应为 move（因存在其他分类），直接确认删除（不选连同删除）
    await clickLoc(dm.locator('button').filter({ hasText: /^删除$/ }).last())
    await ctx.page.waitForTimeout(350)
    const snap = (await nima(ctx, 'getVault', v.id)).data
    const targetB = snap.data.categories.find((c) => c.name === '目标类B' && !c.deletedAt)
    const entryQ = snap.data.entries.find((e) => e.title === '搬家条目Q')
    const catGone = !snap.data.categories.some((c) => c.name === '源类A' && !c.deletedAt)
    const movedOk = catGone && entryQ && !entryQ.deletedAt && entryQ.categoryId === targetB.id
    assert(movedOk, 'UI 删除非空分类默认移到目标类时，条目应全部移入目标类且未被删除', true, { catGone, entryQ })
    assert(delDialogText.includes('1') || delDialogText.includes('搬家') || /条目|密码项/.test(delDialogText), '删除分类弹层应说明分类内条目数量/去向', '说明条目与去向', delDialogText)
    return { delDialogText, catGone, movedOk, movedCategoryId: entryQ?.categoryId, targetId: targetB.id, shot }
  }, { ctx })

  await suite.run('G-06', '搜索范围（03 §7 跨分类）与排序切换（03 §3 可切按标题）', 'P1', async () => {
    await makeVaultOpen(ctx, uid('搜索排序库'), ['排一', '排二'])
    const kw = 'Kiwi' + Math.floor(Math.random() * 10000)
    await newEntryUI(ctx, { title: `${kw}_条目甲`, account: 'accA', password: 'p', categoryName: '排一' })
    await newEntryUI(ctx, { title: uid('普通标题'), account: `${kw}_账号乙`, password: 'p', url: `https://${kw.toLowerCase()}.example`, categoryName: '排二' })
    await selectCat(ctx, '排一')
    const sInput = ctx.page.locator('input[placeholder*="搜索"]').first()
    await fillLoc(sInput, kw)
    await ctx.page.waitForTimeout(250)
    const itemsVisible = await ctx.page.locator('.item').evaluateAll((els) => els.map((e) => e.innerText.replace(/\s+/g, ' ')))
    // Ctrl+K 是否聚焦搜索框
    await ctx.page.evaluate(() => { document.activeElement?.blur(); const i = document.querySelector('input[placeholder*="搜索"]'); if (i) i.value = ''; })
    // 先清空受控输入：直接 fill ''
    await fillLoc(sInput, '')
    await ctx.page.locator('.item').first().click().catch(() => {})
    await ctx.page.evaluate(() => document.activeElement?.blur())
    await ctx.page.keyboard.press('Control+k')
    await ctx.page.waitForTimeout(200)
    const activePhAfterCtrlK = await ctx.page.evaluate(() => document.activeElement?.placeholder || document.activeElement?.tagName)

    // 排序按钮切换验证：造两条 updatedAt 顺序与标题字典序相反的条目
    await fillLoc(sInput, '')
    await newEntryUI(ctx, { title: 'AAA最前标题', account: 'a1', password: 'p', categoryName: '排一' })
    await ctx.page.waitForTimeout(1100)
    await newEntryUI(ctx, { title: 'ZZZ最后标题', account: 'a2', password: 'p', categoryName: '排一' })
    await selectCat(ctx, '排一')
    const orderBefore = await ctx.page.locator('.item').evaluateAll((els) => els.map((e) => e.innerText.split('\n')[1] || e.innerText))
    await clickLoc(ctx.page.getByTitle('按更新时间排序'))
    await ctx.page.waitForTimeout(200)
    const orderAfter = await ctx.page.locator('.item').evaluateAll((els) => els.map((e) => e.innerText.split('\n')[1] || e.innerText))
    const toastAfterSort = await ctx.page.locator('.toast').innerText().catch(() => '')
    const shot = await ctx.screenshot('g06-sort-button-toast-only.jpg')

    assert(itemsVisible.some((t) => t.includes('账号乙') || itemsVisible.length >= 2), `契约 03 §7 要求按标题/账号/官网「跨分类」搜索（同文档 03 第41行与占位符又写「搜索此分类」，两处文档表述冲突）。当前在「排一」搜 ${kw}，列表只显示 ${JSON.stringify(itemsVisible)}，「排二」里的关键词匹配条目（账号/官网含 ${kw}）未出现在列表`, '跨分类命中排二条目（或确认按分类内搜索并统一契约文案）', { itemsVisible, kw })
    assert(activePhAfterCtrlK.includes('搜索'), `契约 03 §8：Ctrl+K 聚焦搜索。实测按 Ctrl+K 后 activeElement 为 ${activePhAfterCtrlK}`, '聚焦搜索框', activePhAfterCtrlK)
    const orderChangedOrTitleSorted = orderAfter.join(',') !== orderBefore.join(',')
    assert(orderChangedOrTitleSorted, `契约 03 §3：列表可切换按标题排序。实测点击排序按钮后顺序完全没变（前=${JSON.stringify(orderBefore)}，后=${JSON.stringify(orderAfter)}），仅弹出 toast「${toastAfterSort}」`, '切换为按标题排序', { orderBefore, orderAfter, toastAfterSort })
    return { itemsVisible, activePhAfterCtrlK, orderBefore, orderAfter, toastAfterSort, shot }
  }, { ctx })

  await suite.run('G-07', '快捷键与弹层键盘可达：Ctrl+N、Esc 关弹层/抽屉、Tab 焦点陷阱、键盘编辑分类', 'P1', async () => {
    await makeVaultOpen(ctx, uid('键盘库'), ['键一'])
    await ctx.page.evaluate(() => document.activeElement?.blur())
    await ctx.page.keyboard.press('Control+n')
    await ctx.page.waitForTimeout(200)
    const ctrlNOpened = (await ctx.page.locator('.modal.show h3').filter({ hasText: '新建密码项' }).count()) > 0
    await ctx.ensureCleanUi()

    // 打开新建密码项弹层：记录初始焦点、Tab 是否逃逸到背景、Esc 是否关闭、点遮罩是否关闭
    await clickLoc(ctx.page.getByTitle('新建密码项'))
    const m = ctx.page.locator('.modal.show').last()
    await m.locator('input').first().waitFor({ state: 'visible' })
    const roleDialogCount = await ctx.page.locator('[role="dialog"]').count()
    // Tab 遍历 18 次看是否有焦点离开 modal
    const tabEscaped = await ctx.page.evaluate(async () => false) || await (async () => {
      for (let i = 0; i < 18; i++) {
        await ctx.page.keyboard.press('Tab')
        const inside = await ctx.page.evaluate(() => !!document.activeElement?.closest('.modal.show'))
        if (!inside) return { escapedAtTab: i + 1, tag: await ctx.page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120)) }
      }
      return null
    })()
    // Esc 关闭
    await ctx.page.keyboard.press('Escape')
    await ctx.page.waitForTimeout(200)
    const escClosedModal = !(await ctx.page.locator('.modal.show').count())
    await ctx.ensureCleanUi()

    // 抽屉 Esc 收回
    await resetHome(ctx)
    await clickLoc(ctx.page.locator('button.edge-tab'))
    await ctx.page.waitForTimeout(400)
    const drawerOpenW = await ctx.page.locator('button.vault-new').evaluate((el) => el.getBoundingClientRect().width)
    await ctx.page.keyboard.press('Escape')
    await ctx.page.waitForTimeout(400)
    const drawerEscW = await ctx.page.locator('button.vault-new').evaluate((el) => el.getBoundingClientRect().width)

    // 分类编辑 span 是否可 Tab 聚焦
    await openVaultUI(ctx, (await nima(ctx, 'listVaults')).data.find((v) => v.name.startsWith('键盘库')).name)
    const spanInfo = await ctx.page.locator('button.cat .cat-edit').first().evaluate((el) => ({ tabIndex: el.tabIndex, tag: el.tagName, hasParentButton: el.parentElement?.tagName }))

    // 点遮罩关闭（正向能力验证）：打开新建库弹层后点左上角遮罩空白
    await resetHome(ctx)
    await clickLoc(ctx.page.locator('button.vault-new'))
    await ctx.page.locator('.modal.show').last().waitFor({ state: 'visible' })
    await ctx.page.mouse.click(8, 300)
    await ctx.page.waitForTimeout(250)
    const backdropClickClosesModal = (await ctx.page.locator('.modal.show').count()) === 0
    await ctx.ensureCleanUi()

    assert(ctrlNOpened, '契约 03 §8：Ctrl+N 新建密码项。实测按 Ctrl+N 未打开新建密码项弹层', true, ctrlNOpened)
    assert(backdropClickClosesModal, '点弹层遮罩空白应关闭弹层', true, backdropClickClosesModal)
    assert(!tabEscaped && roleDialogCount > 0, `弹层可访问性/焦点管理缺失：role="dialog" 数=${roleDialogCount}，Tab 焦点逃逸详情=${JSON.stringify(tabEscaped)}（用户已反馈弹窗叠弹窗后点不动其他东西）`, '焦点限制在弹层内且有 dialog 语义', { tabEscaped, roleDialogCount })
    assert(escClosedModal && drawerEscW > drawerOpenW + 150, `契约 03 §8 / 02 §2.2：Esc 应关闭弹层并收起抽屉。实测弹层 Esc 后仍开=${!escClosedModal}；抽屉按钮宽开时=${drawerOpenW}，Esc 后=${drawerEscW}（未收回）`, 'Esc 关弹层并收抽屉', { escClosedModal, drawerOpenW, drawerEscW })
    return { ctrlNOpened, tabEscaped, roleDialogCount, escClosedModal, backdropClickClosesModal, drawerOpenW, drawerEscW, spanInfo }
  }, { ctx })

  await suite.run('G-08', '分类排序 UI（上移/下移或拖拽）与分类 span 键盘 Tab 可达', 'P2', async () => {
    await makeVaultOpen(ctx, uid('排分类库'), ['第一排', '第二排', '第三排'])
    const cats = await ctx.page.locator('button.cat').evaluateAll((els) => els.map((e) => ({ text: e.innerText.split('\n')[0], draggable: e.draggable, childSpanTabIndex: e.querySelector('.cat-edit')?.tabIndex })))
    // 右键菜单尝试
    await ctx.page.locator('button.cat').first().click({ button: 'right', force: true }).catch(() => {})
    await ctx.page.waitForTimeout(150)
    const bodyHasRenameMenu = await ctx.page.evaluate(() => [...document.querySelectorAll('[role="menu"], .context-menu, .menu, .dropdown')].some((el) => el.getBoundingClientRect().width > 0))
    // 重命名弹层里是否有上移下移
    await clickLoc(ctx.page.locator('button.cat .cat-edit').first())
    const mText = await ctx.page.locator('.modal.show').last().innerText().catch(() => '')
    await ctx.ensureCleanUi()
    const hasOrderUI = /上移|下移/.test(mText) || cats.some((c) => c.draggable) || bodyHasRenameMenu
    assert(hasOrderUI, `契约 03 §2 要求分类支持「上移、下移（或拖拽排序）」与右键/更多菜单。实测分类 draggable=false，右键无菜单，编辑分类弹层只有重命名和删除分类（文本：${mText.replace(/\n/g, ' | ')}）；且「编辑分类」是 tabIndex=${cats[0]?.childSpanTabIndex} 的 <span>，键盘 Tab 无法聚焦`, '可通过 UI 上移/下移或拖拽排序', { cats, hasOrderUI, mText })
    return { cats, hasOrderUI, mText }
  }, { ctx })

  await suite.run('G-09', '空态内联按钮（03 §2/§3 要求空态带按钮而非只提示右上角）', 'P2', async () => {
    const v = await nima(ctx, 'createVault', { name: uid('空态库') })
    await openVaultUI(ctx, v.data.name)
    await ctx.page.waitForTimeout(200)
    const midEmpty = await ctx.page.locator('.mid .empty-tip').evaluateAll((els) => els.map((e) => ({ text: e.innerText, buttons: e.querySelectorAll('button').length })))
    const leftEmpty = await ctx.page.locator('.empty-tip').evaluateAll((els) => els.map((e) => ({ text: e.innerText, buttons: e.querySelectorAll('button').length })))
    const anyInlineBtn = [...midEmpty, ...leftEmpty].some((x) => x.buttons > 0)
    assert(anyInlineBtn, `契约 03 §2/§3 要求无分类/无条目空状态提供可直接点击的「新建分类 / 新建密码项」按钮，实测空态只有纯文字提示右上角 +：${JSON.stringify(leftEmpty)}`, '空态内含可点击按钮', leftEmpty)
    return { leftEmpty, anyInlineBtn }
  }, { ctx })

  await suite.run('G-10', '进入密码：开关设置/空值拦截/错误拒绝/正确进入/锁定按钮/重启持久化', 'P1', async () => {
    const v = await makeVaultOpen(ctx, uid('门禁库'), ['门'])
    const pw = 'GatePw_' + Math.floor(Math.random() * 10000)
    await resetHome(ctx)
    await clickLoc(ctx.page.getByTitle('设置').or(ctx.page.locator('button.icon-btn')).last())
    const sm = ctx.page.locator('.modal.show').last()
    await sm.locator('h3').filter({ hasText: '设置' }).waitFor({ state: 'visible' })
    const sw = sm.locator('.set-row').filter({ hasText: '进入密码' }).locator('.switch').first()
    await clickLoc(sw)
    await ctx.page.waitForTimeout(150)
    // 直接点确定空密码应拒绝
    await clickLoc(sm.locator('button').filter({ hasText: /^确定$/ }).last())
    await ctx.page.waitForTimeout(100)
    const stillEmptySetting = (await nima(ctx, 'getSettings')).data.entryPassword === ''
    const pwInputType = await sm.locator('input[placeholder*="1234"]').getAttribute('type').catch(() => null)
    await fillLoc(sm.locator('input[placeholder*="1234"]'), pw)
    await clickLoc(sm.locator('button').filter({ hasText: /^确定$/ }).last())
    await ctx.page.waitForTimeout(200)
    await clickLoc(sm.locator('button').filter({ hasText: '完成' }).last())
    await ctx.page.waitForTimeout(200)

    // 点库卡片 → 弹输入进入密码 → 错密码
    await clickLoc(ctx.page.locator('.vault-card').filter({ hasText: v.name }).first())
    await ctx.page.locator('.modal.show h3').filter({ hasText: '输入进入密码' }).waitFor({ state: 'visible' })
    const gateInput = ctx.page.locator('.modal.show input[type="password"]').first()
    await fillLoc(gateInput, 'wrong_pw_000')
    await clickLoc(ctx.page.locator('.modal.show button').filter({ hasText: /^进入$/ }))
    await ctx.page.waitForTimeout(200)
    const wrongBlocked = (await ctx.page.locator('.modal.show h3').filter({ hasText: '输入进入密码' }).count()) === 1
    const errToast = await ctx.page.locator('.toast').innerText().catch(() => '')

    // 正确密码进入
    await fillLoc(gateInput, pw)
    await clickLoc(ctx.page.locator('.modal.show button').filter({ hasText: /^进入$/ }))
    await ctx.page.getByTitle('新建分类').waitFor({ state: 'visible', timeout: 4000 })
    const entered = true
    // 点「锁定」按钮回启动页
    await clickLoc(ctx.page.locator('button.side-btn').filter({ hasText: '锁定' }).first())
    await ctx.page.locator('button.vault-new').waitFor({ state: 'visible' })
    // 再点库卡片仍需要密码 → 再次输对进入后重载验证持久化
    await clickLoc(ctx.page.locator('.vault-card').filter({ hasText: v.name }).first())
    await ctx.page.locator('.modal.show input[type="password"]').first().fill(pw)
    await clickLoc(ctx.page.locator('.modal.show button').filter({ hasText: /^进入$/ }))
    await ctx.page.getByTitle('新建分类').waitFor({ state: 'visible' })
    await resetHome(ctx)
    const persisted = (await nima(ctx, 'getSettings')).data.entryPassword === pw
    // 关回进入密码避免影响后续测试
    await nima(ctx, 'saveSettings', { entryPassword: '' })
    assert(stillEmptySetting && wrongBlocked && errToast.includes('密码错误') && entered && persisted, `进入密码流程某项不符合预期`, true, { stillEmptySetting, wrongBlocked, errToast, entered, persisted })
    return { stillEmptySetting, pwSettingInputType: pwInputType, wrongBlocked, errToast, entered, persisted, idleLockPresent: false, idleLockNote: 'SettingsModal 中无「空闲自动锁定」开关（契约 02 §2.4 列为可选功能）' }
  }, { ctx })

  await suite.run('G-11', '背景模式切换与持久化、本地视频路径选择、开机自启调用（拦截真实注册表写入）', 'P1', async () => {
    // 在主进程拦截 app.setLoginItemSettings，保护用户真实注册表 Run 项不被测试改动
    await ctx.main(({ app }) => {
      globalThis.__qaLoginItemCalls = []
      app.setLoginItemSettings = (opts) => { globalThis.__qaLoginItemCalls.push(opts) }
    })
    await resetHome(ctx)
    await clickLoc(ctx.page.getByTitle('设置'))
    const sm = ctx.page.locator('.modal.show').last()
    await sm.locator('h3').filter({ hasText: '设置' }).waitFor({ state: 'visible' })
    const modes = {}
    for (const label of ['流光', '星云', '默认渐变']) {
      await clickLoc(sm.locator('.bg-card').filter({ hasText: label }))
      await ctx.page.waitForTimeout(150)
      modes[label] = (await nima(ctx, 'getSettings')).data.background
    }
    // 本地视频：队列塞一个测试路径（stub dialog）
    const fakeVideo = path.join(ctx.userDataDir, 'qa-bg-test.mp4')
    fs.writeFileSync(fakeVideo, Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]))
    await ctx.setDialogQueue([{ canceled: false, filePaths: [fakeVideo] }])
    await clickLoc(sm.locator('.bg-card').filter({ hasText: '本地视频' }))
    await ctx.page.waitForTimeout(250)
    const afterVideo = (await nima(ctx, 'getSettings')).data
    const videoElSrc = await ctx.page.evaluate(() => document.querySelector('video')?.getAttribute('src') || null)

    // 开机自启开关（通过 UI .switch）
    const autoSwitch = sm.locator('.set-row').filter({ hasText: '开机自动启动' }).locator('.switch')
    await clickLoc(autoSwitch)
    await ctx.page.waitForTimeout(200)
    const calls1 = await ctx.main(() => globalThis.__qaLoginItemCalls)
    await clickLoc(autoSwitch)
    await ctx.page.waitForTimeout(200)
    const calls2 = await ctx.main(() => globalThis.__qaLoginItemCalls)
    const afterAutoOff = (await nima(ctx, 'getSettings')).data.autoStart

    // 恢复默认背景并验证 settings.json 持久化
    await nima(ctx, 'saveSettings', { background: 'aurora' })
    const diskSettings = JSON.parse(fs.readFileSync(path.join(ctx.userDataDir, 'settings.json'), 'utf8'))
    const ok = modes['流光'] === 'flow' && modes['星云'] === 'nebula' && modes['默认渐变'] === 'aurora' &&
      afterVideo.background === 'video' && afterVideo.videoPath === fakeVideo && (videoElSrc || '').includes('nima-video:') &&
      calls1.some((c) => c.openAtLogin === true) && calls2.some((c) => c.openAtLogin === false) && afterAutoOff === false && diskSettings.background === 'aurora'
    assert(ok, '背景/本地视频/自启设置未按预期生效', true, { modes, afterVideo, videoElSrc, calls1, calls2, afterAutoOff, diskBg: diskSettings.background })
    return { modes, afterVideo, videoElSrc, calls1, calls2, afterAutoOff, registryTouched: false }
  }, { ctx })

  await suite.run('G-12', '附近设备抽屉：自过滤回环广播、手动收起同批不重弹、边缘 peek、10s 心跳消失', 'P1', async () => {
    const net = await import('node:net')
    // 先取消可能存在的会话，通过 TCP hello→accept 从 pair 回包里拿 PC 真实 deviceId
    await nima(ctx, 'syncCancel')
    await new Promise((r) => setTimeout(r, 300))
    const tcpClient = net.default.createConnection({ host: '127.0.0.1', port: 38472 })
    const inbox = []
    let tcpBuf = ''
    tcpClient.setEncoding('utf8')
    tcpClient.on('data', (c) => {
      tcpBuf += c
      let i = tcpBuf.indexOf('\n')
      while (i >= 0) { try { inbox.push(JSON.parse(tcpBuf.slice(0, i))) } catch {} tcpBuf = tcpBuf.slice(i + 1); i = tcpBuf.indexOf('\n') }
    })
    await new Promise((res, rej) => { tcpClient.once('connect', res); tcpClient.once('error', rej) })
    let pcSelfId = null
    try {
      tcpClient.write(JSON.stringify({ type: 'hello', protoVersion: 1, deviceId: 'qa_self_probe_' + Date.now(), deviceName: '自测探针', platform: 'pc', model: 'qa', version: '0.2.0', pairCode: '135790', via: 'wifi' }) + '\n')
      await poll(async () => (await nima(ctx, 'getSyncState')).data.session?.phase === 'incoming', { timeout: 4000, message: '本实例应进入 incoming 配对等待（证明 38472 属于本测试实例）' })
      await nima(ctx, 'syncAccept')
      await poll(async () => inbox.some((m) => m.type === 'pair' && m.deviceId), { timeout: 4000, message: 'accept 后 socket 应收到 pair 包含 PC deviceId' })
      pcSelfId = inbox.find((m) => m.type === 'pair' && m.deviceId).deviceId
    } finally {
      await nima(ctx, 'syncCancel').catch(() => {})
      try { tcpClient.destroy() } catch {}
    }

    const sock = dgram.createSocket('udp4')
    await new Promise((res) => sock.bind(0, '127.0.0.1', res))
    const sendBeacon = (payload) => new Promise((res, rej) => {
      const buf = Buffer.from(JSON.stringify(payload), 'utf8')
      sock.send(buf, 0, buf.length, 38471, '127.0.0.1', (err) => (err ? rej(err) : res()))
    })

    try {
      await resetHome(ctx)
      // 1) 把 PC 自己的 deviceId 包成局域网广播从别的端口发回来（模拟回环/跨网段回流）
      const selfReflector = dgram.createSocket('udp4')
      await new Promise((res) => selfReflector.bind(0, '127.0.0.1', res))
      const selfB = { type: 'squirrel-discovery', protoVersion: 1, deviceId: pcSelfId, deviceName: '本机回环反射', platform: 'pc', model: 'qa', version: '0.2.0', port: 38472, via: 'wifi' }
      for (let i = 0; i < 3; i++) {
        await new Promise((res) => selfReflector.send(Buffer.from(JSON.stringify(selfB)), 0, Buffer.byteLength(JSON.stringify(selfB)), 38471, '127.0.0.1', res))
        await new Promise((r) => setTimeout(r, 150))
      }
      selfReflector.close()
      const selfInDevices = (await nima(ctx, 'getSyncState')).data.devices.some((d) => d.deviceId === pcSelfId)

      // 2) 注入一个全新的 mock 设备 → 自动弹出抽屉；手动点「收起」→ 持续心跳不反复弹
      const mockId = 'qa_mock_android_' + Math.random().toString(36).slice(2, 8)
      const mockBeacon = { type: 'squirrel-discovery', protoVersion: 1, deviceId: mockId, deviceName: 'QA虚拟测试手机B', platform: 'android', model: 'QA-Model', version: '0.2.0', port: 39999, via: 'wifi' }
      await sendBeacon(mockBeacon)
      await poll(async () => await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('drawer-open')), { timeout: 4000, message: '新设备出现后抽屉应自动弹出' })
      await ctx.page.waitForTimeout(500)
      await clickLoc(ctx.page.locator('.scan-drawer button[title="收起"]'))
      await ctx.page.waitForTimeout(500)
      const closedAfterClick = !(await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('drawer-open')))
      for (let i = 0; i < 4; i++) {
        await sendBeacon(mockBeacon)
        await ctx.page.waitForTimeout(1000)
      }
      const stillClosedAfterHeartbeats = !(await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('drawer-open')))

      // 3) 边缘 peek
      const zoneBox = await ctx.page.locator('.edge-zone').evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })
      await ctx.page.mouse.move(zoneBox.x + zoneBox.w / 2, zoneBox.y + zoneBox.h / 2)
      await ctx.page.waitForTimeout(400)
      const peekShown = await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('edge-peek'))
      await ctx.page.mouse.move(150, 200)
      await ctx.page.waitForTimeout(550)
      const peekHiddenAfterLeave = !(await ctx.page.evaluate(() => document.querySelector('.body').classList.contains('edge-peek')))

      // 4) 10s 无心跳淘汰（期间另外每 2s 发另一个「持续在线」设备心跳，避免 prune 对全表不跑干扰，验证只淘汰离线那台）
      const keepId = 'qa_mock_keepalive_' + Math.random().toString(36).slice(2, 6)
      const keepBeacon = { ...mockBeacon, deviceId: keepId, deviceName: '持续在线对照机' }
      const keepTimer = setInterval(() => { sendBeacon(keepBeacon).catch(() => {}) }, 2000)
      await new Promise((r) => setTimeout(r, 12000))
      clearInterval(keepTimer)
      const devsEnd = (await nima(ctx, 'getSyncState')).data.devices.map((d) => d.deviceId)
      const mockPrunedAfter10s = !devsEnd.includes(mockId)
      const keepAliveStillPresent = devsEnd.includes(keepId)

      assert(!selfInDevices, '本机自己的广播回环时不应把本机显示进附近设备', false, selfInDevices)
      assert(closedAfterClick && stillClosedAfterHeartbeats, `手动收起后同批设备持续心跳不应反复弹：点收起后立刻收起=${closedAfterClick}，4秒心跳后仍收起=${stillClosedAfterHeartbeats}`, true, { closedAfterClick, stillClosedAfterHeartbeats })
      assert(peekShown && peekHiddenAfterLeave, `边缘 peek 行为不符：hover 展开=${peekShown}，离开后收起=${peekHiddenAfterLeave}`, true, { peekShown, peekHiddenAfterLeave })
      assert(mockPrunedAfter10s && keepAliveStillPresent, `10s 心跳淘汰不符：离线的 mock 应被淘汰=${mockPrunedAfter10s}，持续心跳对照机应保留=${keepAliveStillPresent}`, true, { mockPrunedAfter10s, keepAliveStillPresent })
      return { selfFiltered: !selfInDevices, closedAfterClick, stillClosedAfterHeartbeats, peekShown, peekHiddenAfterLeave, mockPrunedAfter10s, keepAliveStillPresent }
    } finally {
      try { sock.close() } catch {}
    }
  }, { ctx })

  await suite.run('G-13', 'USB 与 WiFi 同名手机是否重复显示两张卡（02 §2.2 要求优先 USB 只显示一张）', 'P1', async () => {
    await resetHome(ctx)
    await ctx.page.waitForTimeout(1500)
    const st = (await nima(ctx, 'getSyncState')).data
    const allCardsText = await ctx.page.evaluate(() => {
      const usb = [...document.querySelectorAll('.usb-bar')].map((e) => e.innerText.replace(/\s+/g, ' '))
      const dev = [...document.querySelectorAll('.dev-card, .device-card')].map((e) => e.innerText.replace(/\s+/g, ' '))
      return { usb, dev, drawerOpen: document.querySelector('.body')?.classList.contains('drawer-open') }
    })
    // 找出同时出现在 USB 与 WiFi 列表的同名手机
    const usbNames = st.devices.filter((d) => d.via === 'usb').map((d) => d.deviceName)
    const wifiNames = st.devices.filter((d) => d.via !== 'usb').map((d) => d.deviceName)
    const duplicated = usbNames.filter((n) => wifiNames.includes(n))
    const shot = await ctx.screenshot('g13-usb-wifi-duplicate-cards.jpg')
    assert(duplicated.length === 0, `契约 02 §2.2 要求同一设备 USB/WiFi 都可见时优先展示 USB、只显示一张卡。实测设备列表里「${duplicated.join(',')}」同时出现 USB 卡和 WiFi 卡（deviceId 分别为 usb_serial 与手机 UUID，未合并）：USB=${JSON.stringify(usbNames)}，WiFi=${JSON.stringify(wifiNames)}`, '同名设备只显示一张（USB 优先）', { usbNames, wifiNames, allCardsText })
    return { usbNames, wifiNames, allCardsText, shot }
  }, { ctx })

  await suite.run('G-14', '16:9 窗口稳定态：自定义最大化比例、最小 960×540 溢出、外部非 16:9 SetBounds 与全屏键', 'P1', async () => {
    await resetHome(ctx)
    const initial = await ctx.bounds()
    // 自定义最大化（点 title 或窗口第2个按钮）→ 1.5s 稳定后截图与测量
    await ctx.main(({ BrowserWindow }) => {
      // 用窗口自身代码 toggleMaximize 路径：点 title="最大化" 按钮
    })
    await clickLoc(ctx.page.locator('button[title="最大化"]').first())
    await ctx.page.waitForTimeout(1500)
    const maxB = await ctx.bounds()
    const maxRatio = maxB.contentSize[0] / maxB.contentSize[1]
    const maxShot = await ctx.screenshot('g14-maximized-settled.jpg')

    // 恢复
    await clickLoc(ctx.page.locator('button[title="向下还原"], button[title="最大化"]').first())
    await ctx.page.waitForTimeout(800)

    // 最小尺寸 960×540（设外框为 960×540 保持 16:9）
    await ctx.main(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      w.setBounds({ x: Math.round(w.getBounds().x), y: Math.round(w.getBounds().y), width: 960, height: 540 })
    })
    await ctx.page.waitForTimeout(600)
    const minInfo = await ctx.page.evaluate(() => ({
      iw: window.innerWidth, ih: window.innerHeight,
      docScrollW: document.documentElement.scrollWidth,
      bodyScrollW: document.body.scrollWidth,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
    }))
    const minShot = await ctx.screenshot('g14-min-960x540.jpg')

    // 模拟 Windows Snap / 外部 SetWindowPos 强制改为非 16:9 尺寸（setBounds 等价外部窗口管理器调用）
    await ctx.main(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]
      w.setBounds({ x: w.getBounds().x, y: w.getBounds().y, width: 1100, height: 800 })
    })
    await ctx.page.waitForTimeout(500)
    const nonRatio = await ctx.page.evaluate(() => {
      const root = document.querySelector('.app-root')
      const glass = document.querySelector('.glass')
      const rr = root?.getBoundingClientRect(), gr = glass?.getBoundingClientRect()
      return { iw: window.innerWidth, ih: window.innerHeight, ratio: +(window.innerWidth / window.innerHeight).toFixed(4), rootBox: rr ? { w: rr.width, h: rr.height } : null, glassBox: gr ? { w: gr.width, h: gr.height } : null }
    })
    const nonRatioShot = await ctx.screenshot('g14-forced-non16-9-layout.jpg')

    // F11 全屏检查
    await ctx.page.keyboard.press('F11')
    await ctx.page.waitForTimeout(300)
    const afterF11 = (await ctx.bounds()).isFullScreen

    // 恢复 16:9 默认
    await ctx.main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 200, y: 120, width: 1280, height: 720 }))

    assert(Math.abs(maxRatio - 16 / 9) < 0.01, `自定义最大化应保持 16:9，实际 contentSize=${maxB.contentSize} ratio=${maxRatio.toFixed(4)}`, 1.7778, maxRatio)
    assert(!minInfo.overflowX, `最小 960×540 窗口下出现横向溢出：innerWidth=${minInfo.iw} scrollWidth=${minInfo.docScrollW}`, false, minInfo)
    assert(!afterF11, 'F11 不应进入非 16:9 全屏', false, afterF11)
    return { maxRatio, maxContent: maxB.contentSize, minInfo, afterF11, nonRatioObserved: nonRatio, shots: [maxShot.file, minShot.file, nonRatioShot.file] }
  }, { ctx })

  await suite.run('G-14b', '外部非 16:9 强制尺寸下是否有 16:9 舞台兜底（03 §8.5）', 'P2', async () => {
    await ctx.main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 150, y: 100, width: 1100, height: 800 }))
    await ctx.page.waitForTimeout(500)
    const nonRatio = await ctx.page.evaluate(() => {
      const glass = document.querySelector('.glass')?.getBoundingClientRect()
      return { iw: window.innerWidth, ih: window.innerHeight, ratio: +(window.innerWidth / window.innerHeight).toFixed(4), glassRatio: glass ? +(glass.width / glass.height).toFixed(4) : null }
    })
    await ctx.main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 200, y: 120, width: 1280, height: 720 }))
    assert(nonRatio.glassRatio && Math.abs(nonRatio.glassRatio - 16 / 9) < 0.02, `03 §8.5 与技术方案要求 16:9 硬约束：setAspectRatio 只约束拖边框，外部/Windows 分屏强制 1100×800 后窗口比=${nonRatio.ratio}，页面主容器 .glass 比=${nonRatio.glassRatio}（弹性重排无重叠，但失去 16:9 画幅锁定）`, 1.7778, nonRatio.glassRatio)
    return { nonRatio }
  }, { ctx })

  await suite.run('G-15', '列表页全量加载版本链性能契约（07 §6）实测负载测试', 'P2', async () => {
    const v = await nima(ctx, 'createVault', { name: uid('负载库') })
    const vid = v.data.id
    const cat = (await nima(ctx, 'createCategory', vid, { name: '压测' })).data
    // 造 100 条目 × 10 个版本节点（用本地 API 连续 PATCH）
    const portInfo = (await nima(ctx, 'getApiInfo')).data
    const base = `http://127.0.0.1:${portInfo.port}`
    for (let i = 0; i < 100; i++) {
      const e = (await nima(ctx, 'createEntry', vid, { categoryId: cat.id, title: `负载条目${i}`, account: 'a' + i, password: 'p' + i })).data
      for (let k = 0; k < 9; k++) {
        await fetch(`${base}/api/vaults/${vid}/entries/${e.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ note: `note_${i}_${k}` }) })
      }
    }
    const snap = (await nima(ctx, 'getVault', vid)).data
    const totalNodes = Object.values(snap.versions || {}).reduce((s, arr) => s + arr.length, 0)
    // 测前端单次 getVault 序列化 IPC 往返耗时
    const ipcMs = await ctx.page.evaluate(async (id) => {
      const t0 = performance.now()
      const s = await window.nima.getVault(id)
      return { ms: performance.now() - t0, versionKeys: Object.keys(s.versions || {}).length }
    }, vid)
    // 模拟打开库页 load()（含 IPC + React 状态更新）
    const loadMs = await ctx.page.evaluate(async (id) => {
      const t0 = performance.now()
      const s = await window.nima.getVault(id)
      const cats = s.data.categories.length
      return { ms: performance.now() - t0, cats }
    }, vid)
    // 实测 1000 节点 IPC 往返约 10ms，性能足够快，不当作卡顿 bug 报；仅记录与 07 §6「列表页不加载版本链」的架构差异说明
    assert(totalNodes === 1000 && ipcMs.ms < 300, '版本节点加载完整性或 IPC 耗时异常', true, { totalNodes, ms: ipcMs.ms })
    return { totalNodes, getVaultMs: +ipcMs.ms.toFixed(1), versionKeysReturned: ipcMs.versionKeys, note: '1000 节点实测约 10ms 往返很快（无卡顿风险）；但与 07 §6「列表页不加载版本链、按需读取」架构约定不同，列表 load 每次都会拉全部版本对象（含密码快照），仅作架构备注' }
  }, { ctx })
} catch (e) {
  console.error('SUITE2 TOP ERROR:', e)
} finally {
  await ctx.close().catch(() => {})
  const realAfter = realDataDirSnapshot()
  const summary = {
    suite: suite.name,
    total: suite.results.length,
    pass: suite.results.filter((r) => r.status === 'PASS').length,
    fail: suite.results.filter((r) => r.status === 'FAIL').length,
    realDataUnchanged: JSON.stringify(realBefore) === JSON.stringify(realAfter),
  }
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'qa2-functional-gaps', 'summary.json'), JSON.stringify(summary, null, 2), 'utf8')
  console.log('SUITE2 SUMMARY:', JSON.stringify(summary))
}
