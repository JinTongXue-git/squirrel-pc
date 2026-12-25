import fs from 'node:fs'
import path from 'node:path'
import {
  QA_ROOT, Suite, launchApp, assert, assertEq, assertIncludes, poll, httpJson, realDataDirSnapshot,
} from './harness.mjs'

function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
let seqCounter = 0
function uid(prefix = 'T') { seqCounter += 1; return `${prefix}${Date.now().toString(36).slice(-4)}${seqCounter}` }

async function nima(ctx, method, ...args) {
  return ctx.page.evaluate(async ({ m, a }) => {
    try {
      const res = await window.nima[m](...a)
      return { ok: true, data: JSON.parse(JSON.stringify(res ?? null)) }
    } catch (e) {
      return { ok: false, err: String(e?.message || e) }
    }
  }, { m: method, a: args })
}

async function resetHome(ctx) {
  await ctx.ensureCleanUi()
  await ctx.page.reload()
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 12000 })
  await ctx.page.waitForTimeout(200)
}

async function fillLabeled(scope, labelText, value) {
  const label = scope.locator('label').filter({ hasText: new RegExp('^' + escRe(labelText) + '(\\s|$)') }).first()
  if (!(await label.count())) throw new Error(`找不到标签字段：${labelText}`)
  // input/textarea/select 直接包在 label 内部
  const input = label.locator('input, textarea, select').first()
  await input.click()
  await input.fill(value)
  assertEq(await input.inputValue(), value, `字段「${labelText}」填入后回读不一致`)
}

async function createVaultViaUI(ctx, name, colorIdx = 0) {
  await ctx.page.locator('button.vault-new').click()
  const modal = ctx.page.locator('.modal.show').last()
  await modal.locator('input[placeholder*="例如"]').waitFor({ state: 'visible' })
  await modal.locator('input[placeholder*="例如"]').fill(name)
  if (colorIdx > 0) await modal.locator('button.swatch').nth(colorIdx).click()
  await modal.locator('button').filter({ hasText: /^保存$/ }).last().click()
  await poll(async () => !(await ctx.page.locator('.modal.show input[placeholder*="例如"]').isVisible().catch(() => false)), { timeout: 3000, message: `库「${name}」创建后弹层未关闭` })
  await poll(async () => (await ctx.page.locator('.vault-card').filter({ hasText: name }).count()) >= 1, { timeout: 3000, message: `创建后卡片「${name}」未出现` })
  await ctx.page.waitForTimeout(150)
}

async function openVaultViaUI(ctx, name) {
  await resetHome(ctx)
  const card = ctx.page.locator('.vault-card').filter({ hasText: name }).first()
  await card.waitFor({ state: 'visible', timeout: 4000 })
  await card.click()
  await ctx.page.getByTitle('新建分类').waitFor({ state: 'visible', timeout: 4000 })
  await ctx.page.waitForTimeout(200)
}

async function ensureVaultOpen(ctx, vname) {
  let list = await nima(ctx, 'listVaults')
  if (!list.data?.some((v) => v.name === vname)) {
    await nima(ctx, 'createVault', { name: vname })
  }
  await openVaultViaUI(ctx, vname)
  return (await nima(ctx, 'listVaults')).data.find((v) => v.name === vname)
}

async function createCategoryViaUI(ctx, name) {
  await ctx.page.getByTitle('新建分类').click()
  const modal = ctx.page.locator('.modal.show').last()
  await modal.locator('input[placeholder="例如：游戏账号"]').waitFor({ state: 'visible' })
  await modal.locator('input[placeholder="例如：游戏账号"]').fill(name)
  await modal.locator('button').filter({ hasText: /^保存$/ }).last().click()
  await poll(async () => !(await modal.isVisible().catch(() => false)), { timeout: 3000, message: `分类「${name}」创建后弹层未关` }).catch(() => {})
  await ctx.page.waitForTimeout(200)
  await ctx.ensureCleanUi()
}

async function ensureCatSelected(ctx, cname) {
  if (!(await ctx.page.locator('button.cat').filter({ hasText: cname }).count())) {
    await createCategoryViaUI(ctx, cname)
  }
  await ctx.page.locator('button.cat').filter({ hasText: cname }).first().click()
  await ctx.page.waitForTimeout(200)
}

async function createEntryViaUI(ctx, { title, account = '', password = '', secondary = '', url = '', note = '', categoryName }) {
  await ctx.page.getByTitle('新建密码项').click()
  const modal = ctx.page.locator('.modal.show').last()
  await modal.waitFor({ state: 'visible' })
  if (categoryName) await modal.locator('select').first().selectOption({ label: categoryName })
  await fillLabeled(modal, '标题', title)
  await fillLabeled(modal, '账号', account)
  await fillLabeled(modal, '密码', password)
  await fillLabeled(modal, '二级密码（可选）', secondary)
  await fillLabeled(modal, '官网', url)
  await fillLabeled(modal, '备注（可选）', note)
  await modal.locator('button').filter({ hasText: /^保存$/ }).last().click()
  await poll(async () => !(await ctx.page.locator('.modal.show').last().isVisible().catch(() => false)), { timeout: 3500, message: `条目「${title}」保存后弹层未关闭（可能被表单拒绝）` })
  await ctx.page.waitForTimeout(300)
}

async function clickEntryItem(ctx, title) {
  const item = ctx.page.locator('.item').filter({ hasText: title }).first()
  await item.waitFor({ state: 'visible', timeout: 4000 })
  await item.click()
  await ctx.page.waitForTimeout(250)
}

const realBefore = realDataDirSnapshot()
const suite = new Suite('qa1-crud-api', 'qa1-crud-api')
let ctx = await launchApp('qa1-main')
const api = await ctx.apiBase()

try {
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 15000 })

  await suite.run('P0-01a', '首次启动空态、纯空格拒绝、特殊字符库名纯文本渲染、卡片含条目数', 'P0', async () => {
    await resetHome(ctx)
    const t = await ctx.page.locator('body').innerText()
    assertIncludes(t, '0 个保险库', '首次启动空态计数')

    // 纯空格拒绝（不等 3 秒 toast 消失，立即检查弹层仍开与库数不变）
    await ctx.page.locator('button.vault-new').click()
    const m = ctx.page.locator('.modal.show').last()
    await m.locator('input[placeholder*="例如"]').fill('   ')
    await m.locator('button').filter({ hasText: /^保存$/ }).last().click()
    await ctx.page.waitForTimeout(300)
    const modalStayOpen = await m.isVisible()
    const cardsAfterBlank = await ctx.page.locator('.vault-card').count()
    const msgSeen = await ctx.page.locator('body').innerText()
    await ctx.ensureCleanUi()
    assert(modalStayOpen && cardsAfterBlank === 0, '纯空格库名不应建库，弹层应保留', { modalStayOpen: true, cards: 0 }, { modalStayOpen, cardsAfterBlank })

    const vname = '卡名"测试'
    await createVaultViaUI(ctx, vname, 2)
    // 给它通过 API 塞 3 个条目看启动页卡片副标题是否显示 N 个密码项
    const vid = (await nima(ctx, 'listVaults')).data.find((v) => v.name === vname).id
    const cat = await nima(ctx, 'createCategory', vid, { name: '默认' })
    for (let i = 0; i < 3; i++) await nima(ctx, 'createEntry', vid, { categoryId: cat.data.id, title: `E${i}`, password: 'p' })
    await resetHome(ctx)
    const cardText = await ctx.page.locator('.vault-card').filter({ hasText: vname }).innerText()
    const hasCountOnCard = /\b3\b/.test(cardText)
    assert(hasCountOnCard, `契约 02 §2.1 要求卡片副标题「N 个密码项 · X 前更新」，有 3 个条目的卡片实际文字：${cardText.replace(/\n/g, ' | ')}`, '包含 3 项数量', cardText)
    return { blankModalStayOpen: modalStayOpen, blankMsgSample: msgSeen.slice(-160), cardText, hasCountOnCard, shot: await ctx.screenshot('qa1-card-count.jpg') }
  }, { ctx })

  await suite.run('P0-01b', '保险库 hover 铅笔重命名与垃圾桶删除（确认写明密码项数量）', 'P0', async () => {
    await ensureVaultOpen(ctx, '主测试库')
    // 先回到启动页
    await resetHome(ctx)
    const card = ctx.page.locator('.vault-card').filter({ hasText: '主测试库' }).first()
    await card.hover()
    await ctx.page.waitForTimeout(250)
    const hoverBtns = await card.locator('button').evaluateAll((bs) => bs.map((b) => ({ title: b.title, aria: b.getAttribute('aria-label'), cls: b.className, visible: b.getBoundingClientRect().width > 0, text: b.innerText })))
    const editBtn = card.locator('button').filter({ hasText: /编辑|改名/ }).or(card.locator('button[title*="改名"], button[title*="重命名"], button[title*="编辑"]')).first()
    const delBtn = card.locator('button[title*="删除"], button[title*="删除保险库"]').first()
    let renamedOk = false, renameErr = null
    if ((await editBtn.count()) > 0) {
      try {
        await editBtn.click({ force: true })
        const modal = ctx.page.locator('.modal.show').last()
        await modal.locator('input').first().fill('主测试库')
        await modal.locator('button').filter({ hasText: /^(保存|确定)$/ }).last().click()
        await ctx.page.waitForTimeout(300)
        renamedOk = (await ctx.page.locator('.vault-card').filter({ hasText: '主测试库' }).count()) >= 1
      } catch (e) { renameErr = String(e.message || e); await ctx.ensureCleanUi() }
    }
    // 删除确认文案：另建一个「待删除库」含 2 项再删
    const delV = await nima(ctx, 'createVault', { name: uid('待删库') })
    await nima(ctx, 'createCategory', delV.data.id, { name: 'C' })
    const cat2 = (await nima(ctx, 'getVault', delV.data.id)).data.data.categories[0]
    await nima(ctx, 'createEntry', delV.data.id, { categoryId: cat2.id, title: 'd1' })
    await nima(ctx, 'createEntry', delV.data.id, { categoryId: cat2.id, title: 'd2' })
    await resetHome(ctx)
    const delCard = ctx.page.locator('.vault-card').filter({ hasText: delV.data.name }).first()
    await delCard.hover()
    await ctx.page.waitForTimeout(200)
    const cardAllBtns = await delCard.locator('button').evaluateAll((bs) => bs.map((b) => ({ title: b.title, cls: b.className, aria: b.getAttribute('aria-label') })))
    const trashBtn = delCard.locator('button').last()
    let confirmInfo = { found: false }
    if ((await delCard.locator('button').count()) > 0) {
      await trashBtn.click({ force: true })
      await ctx.page.waitForTimeout(250)
      const mt = await ctx.page.locator('.modal.show').last().innerText().catch(() => '')
      confirmInfo = { found: true, text: mt, mentionsTwoItems: /2\s*个/.test(mt), hasCancel: /取消/.test(mt) }
      await ctx.ensureCleanUi()
    }
    assert(hoverBtns.length >= 2 || cardAllBtns.length >= 2, `契约 02 §2.1 要求卡片 hover 出现「重命名铅笔」和「删除垃圾桶」两个按钮，实际按钮：${JSON.stringify(cardAllBtns)}`, '>=2 个操作按钮', cardAllBtns)
    assert(confirmInfo.found && confirmInfo.mentionsTwoItems, `删除确认弹层必须写明会连带删除的密码项数量（2 个），实际：${confirmInfo.text || '未弹出确认'}`, '写明 2 个密码项', confirmInfo)
    return { hoverBtns, cardAllBtns, renamedOk, renameErr, confirmInfo }
  }, { ctx })

  await suite.run('P0-01c', '保险库名称 1–20 字在本地 API 同样强制（21 字 / 纯空白拒绝）', 'P1', async () => {
    const r21 = await httpJson('POST', `${api.url}/api/vaults`, { name: '长'.repeat(21) })
    const r0 = await httpJson('POST', `${api.url}/api/vaults`, { name: '   ' })
    assert(r21.status === 400 && r21.json?.ok === false, `契约 1.4 库名上限 20 字，API 21 字应 400 invalid_args，实际 ${r21.status} ${r21.text}`, 400, r21.status)
    assert(r0.status === 400, `纯空白库名应 400，实际 ${r0.status}`, 400, r0.status)
    return { r21: { status: r21.status, body: r21.json }, r0: { status: r0.status, body: r0.json } }
  }, { ctx })

  await suite.run('P0-02a', '分类校验：纯空格/31 字拒绝、忽略大小写重名 409、无内置固定分类', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('分类库'))
    // 空库应无内置分类
    const catCountBefore = await ctx.page.locator('button.cat').count()
    await createCategoryViaUI(ctx, 'Work')
    // UI 重名 work
    await ctx.page.getByTitle('新建分类').click()
    const m = ctx.page.locator('.modal.show').last()
    await m.locator('input[placeholder="例如：游戏账号"]').fill('work')
    await m.locator('button').filter({ hasText: /^保存$/ }).last().click()
    await ctx.page.waitForTimeout(300)
    const dupModalOpen = await m.isVisible()
    await ctx.ensureCleanUi()

    const vid = (await nima(ctx, 'listVaults')).data.find((v) => v.name.startsWith('分类库')).id
    const apiDup = await httpJson('POST', `${api.url}/api/vaults/${vid}/categories`, { name: 'WORK' })
    const api31 = await httpJson('POST', `${api.url}/api/vaults/${vid}/categories`, { name: '分'.repeat(31) })
    const apiBlank = await httpJson('POST', `${api.url}/api/vaults/${vid}/categories`, { name: '   ' })
    assertEq(catCountBefore, 0, '新库不得有内置固定分类')
    assert(dupModalOpen, 'UI 忽略大小写重名 work 应拦截保存')
    assert(apiDup.status === 409, `API 重名分类应 409，实际 ${apiDup.status} ${apiDup.text}`, 409, apiDup.status)
    assert(api31.status === 400, `分类上限 30 字，API 31 字应 400，实际 ${api31.status}`, 400, api31.status)
    assert(apiBlank.status === 400, `空白分类应 400，实际 ${apiBlank.status}`, 400, apiBlank.status)
    return { catCountBefore, dupModalOpen, apiDup: { status: apiDup.status, body: apiDup.json }, api31: { status: api31.status, body: api31.json } }
  }, { ctx })

  await suite.run('P0-02b', '分类编辑/重命名/删除入口（.cat-edit 与行内按钮）与上移/下移/拖拽能力', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('分类操作库'))
    await createCategoryViaUI(ctx, '分类甲')
    await createCategoryViaUI(ctx, '分类乙')
    await createCategoryViaUI(ctx, '分类丙')
    const catA = ctx.page.locator('button.cat').filter({ hasText: '分类甲' }).first()
    await catA.hover()
    await ctx.page.waitForTimeout(200)
    const catsHtml = await catA.evaluate((el) => el.parentElement.outerHTML)
    const draggableAttr = await catA.evaluate((el) => el.draggable || el.parentElement?.draggable)
    // 右侧紧跟的兄弟按钮
    const rowBtns = await catA.evaluate((el) => {
      const parent = el.parentElement
      const kids = [...parent.children]
      const idx = kids.indexOf(el)
      const group = parent.className === 'cats' && el.nextElementSibling && !el.nextElementSibling.classList.contains('cat') ? [el, el.nextElementSibling] : kids
      const scopeEl = el.parentElement?.className === 'cats' ? el.parentElement : parent
      return [...scopeEl.querySelectorAll('button, [role="button"]')].map((b) => ({ cls: b.className, tag: b.tagName, title: b.getAttribute('title'), text: b.innerText.trim(), role: b.getAttribute('role') }))
    })

    // 点击「编辑分类」入口
    const editSpan = catA.locator('.cat-edit, [title="编辑分类"]').first()
    const hasEditEntry = (await editSpan.count()) > 0
    let editModalInfo = null
    let renamedViaUI = false
    if (hasEditEntry) {
      await editSpan.click({ force: true })
      const m = ctx.page.locator('.modal.show').last()
      await m.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {})
      editModalInfo = await m.evaluate((el) => ({
        text: el.innerText,
        inputs: [...el.querySelectorAll('input')].map((i) => ({ value: i.value, ph: i.placeholder })),
        buttons: [...el.querySelectorAll('button')].map((b) => ({ text: b.innerText.trim(), cls: b.className })),
      })).catch(() => null)
      if (editModalInfo?.inputs?.length) {
        const inp = m.locator('input').first()
        await inp.fill('分类甲改名')
        await m.locator('button').filter({ hasText: /^保存$|^确定$/ }).last().click()
        await ctx.page.waitForTimeout(300)
        renamedViaUI = (await ctx.page.locator('button.cat').filter({ hasText: '分类甲改名' }).count()) > 0
      }
    }
    await ctx.ensureCleanUi()
    assert(hasEditEntry && renamedViaUI, '契约 03 §2 分类应可重命名（hover 编辑入口打开弹层并保存改名）', true, { hasEditEntry, renamedViaUI, editModalInfo })
    return { draggableAttr, rowBtns, editModalInfo, renamedViaUI, hasMoveButtons: rowBtns.some((b) => /上移|下移|移动|排序/.test((b.title || '') + b.text)), htmlSnippet: catsHtml.slice(0, 1500) }
  }, { ctx })

  await suite.run('P0-02c', '删除非空分类必须选去向（移入其他分类 vs 连同进回收站），API 无去向 409', 'P0', async () => {
    const v = await ensureVaultOpen(ctx, uid('删分类库'))
    const catRes = await nima(ctx, 'getVault', v.id)
    const cats = catRes.data.data.categories
    const cA = cats.find((c) => c.name === '分类甲') || (await nima(ctx, 'createCategory', v.id, { name: '来源分类' })).data
    const cB = cats.find((c) => c.name === '分类乙') || (await nima(ctx, 'createCategory', v.id, { name: '目标分类' })).data
    await nima(ctx, 'createEntry', v.id, { categoryId: cA.id, title: '移走条目_' + uid(), account: 'a' })
    const delApi = await httpJson('DELETE', `${api.url}/api/vaults/${v.id}/categories/${cA.id}`)
    const stillThere = (await nima(ctx, 'getVault', v.id)).data.data.categories.some((c) => c.id === cA.id && !c.deletedAt)
    assert(delApi.status === 409, `非空分类不带去向 API 删除应 409，实际 ${delApi.status} ${delApi.text}`, 409, delApi.status)
    assert(stillThere, '被 409 拒绝后分类不应被删')

    // UI 删除入口：查分类右侧是否有更多/删除按钮
    await ensureCatSelected(ctx, cA.name)
    const catParentHtml = await ctx.page.locator('button.cat').filter({ hasText: cA.name }).first().evaluate((el) => el.parentElement?.outerHTML.slice(0, 900))
    return { delApiStatus: delApi.status, delApiBody: delApi.json, catParentHtml }
  }, { ctx })

  await suite.run('P0-03', '密码项字段边界与展示：二级密码/备注无值隐藏、密码可空、密码框掩码与显隐/生成器', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('字段库'))
    await ensureCatSelected(ctx, '主分类')
    await createEntryViaUI(ctx, { title: uid('无二级'), account: 'user1', password: 'PlainPassword_123' })
    await clickEntryItem(ctx, '无二级')
    const detailText = await ctx.page.locator('body').innerText()
    // 打开编辑弹层检查密码输入框与按钮
    await ctx.page.locator('button.btn').filter({ hasText: /^编辑$/ }).first().click()
    const modal = ctx.page.locator('.modal.show').last()
    await modal.waitFor({ state: 'visible' })
    const formInfo = await modal.evaluate((m) => {
      const pwInputs = [...m.querySelectorAll('input, textarea')].filter((el) => /^密码|^二级密码/.test((el.closest('label')?.childNodes[0]?.textContent || '').trim()))
      return {
        pwInputTypes: pwInputs.map((i) => ({ label: (i.closest('label')?.childNodes[0]?.textContent || '').trim(), type: i.type })),
        allButtons: [...m.querySelectorAll('button')].map((b) => ({ text: b.innerText.trim(), title: b.title })),
      }
    })
    const shot = await ctx.screenshot('qa1-entry-edit-form.jpg')
    await ctx.ensureCleanUi()

    const secondaryHidden = !detailText.includes('二级密码')
    const pwTypeText = formInfo.pwInputTypes[0]?.type === 'text'
    const hasGenerator = formInfo.allButtons.some((b) => /随机|生成/.test(b.text + (b.title || '')))
    const hasPwEye = formInfo.allButtons.length > 3 || formInfo.allButtons.some((b) => /显示|隐藏|眼睛/.test(b.text + (b.title || '')))
    assert(secondaryHidden, '二级密码为空时详情整行隐藏', true, secondaryHidden)
    assert(!pwTypeText && hasPwEye, `契约 03 §5 要求密码输入框带「显示/隐藏」且默认不应明文裸露：实际密码框 type=${formInfo.pwInputTypes.map((x) => x.type).join(',')}，弹层按钮=${JSON.stringify(formInfo.allButtons)}`, 'type=password 且带显隐按钮', formInfo)
    assert(hasGenerator, '契约 03 §5 要求密码输入框带「生成随机密码」（沿用现有生成器），弹层未见生成按钮', true, formInfo.allButtons)
    return { secondaryHidden, formInfo, shot }
  }, { ctx })

  await suite.run('P0-05', '官网 URL 仅 http/https：javascript:/file: 拒绝或拦截打开，裸域名补 https://', 'P0', async () => {
    await ensureVaultOpen(ctx, uid('URL库'))
    await ensureCatSelected(ctx, '网址分类')
    const tBare = uid('裸域')
    const tJs = uid('JS链')
    const tFile = uid('文件链')
    let bareCreated = true, jsCreated = true, fileCreated = true
    try { await createEntryViaUI(ctx, { title: tBare, account: 'u1', password: 'pw1', url: 'store.steam.com' }) } catch (e) { bareCreated = false }
    try { await createEntryViaUI(ctx, { title: tJs, account: 'u2', password: 'pw2', url: 'javascript:window.__pwned=99' }) } catch (e) { jsCreated = false; await ctx.ensureCleanUi() }
    try { await createEntryViaUI(ctx, { title: tFile, account: 'u3', password: 'pw3', url: 'file:///C:/Windows/notepad.exe' }) } catch (e) { fileCreated = false; await ctx.ensureCleanUi() }

    const checkOpen = async (title) => {
      await ensureCatSelected(ctx, '网址分类')
      await clickEntryItem(ctx, title)
      await ctx.clearInstrument()
      const ob = ctx.page.getByTitle('打开官网')
      if (await ob.count()) await ob.first().click().catch(() => {})
      await ctx.page.waitForTimeout(300)
      const instr = await ctx.getInstrumentState()
      const pwned = await ctx.page.evaluate(() => window.__pwned || 0)
      return { openExternal: instr.openExternal, pwned, domText: (await ctx.page.locator('body').innerText()).slice(-450) }
    }
    const bareRes = bareCreated ? await checkOpen(tBare) : { notCreated: true }
    const jsRes = jsCreated ? await checkOpen(tJs) : { rejectedAtForm: true, created: false }
    const fileRes = fileCreated ? await checkOpen(tFile) : { rejectedAtForm: true, created: false }

    const bareCall = bareRes.openExternal?.[0]?.url
    assert(bareCreated && bareCall && /^https?:\/\/store\.steam\.com/i.test(bareCall), `裸域名 store.steam.com 应补 https:// 并以 http(s) 打开，实际 created=${bareCreated} openExternal=${JSON.stringify(bareRes.openExternal)}`, 'https://store.steam.com', bareCall)
    assert((!jsCreated || (jsRes.pwned === 0 && !(jsRes.openExternal || []).some((c) => /^javascript:/i.test(c.url.trim())))) && (!fileCreated || !(fileRes.openExternal || []).some((c) => !/^https?:\/\//i.test(c.url.trim()))),
      '危险协议被放行到渲染执行或 openExternal', true, { jsCreated, jsRes, fileCreated, fileRes })
    return { bareCreated, bareRes, jsCreated, jsRes, fileCreated, fileRes }
  }, { ctx })

  await suite.run('P0-04a', '详情密码默认圆点、显隐切换、复制 toast 提示「30 秒」', 'P0', async () => {
    await ensureVaultOpen(ctx, uid('显隐库'))
    await ensureCatSelected(ctx, 'A')
    const t = uid('掩码')
    const pw = 'TopSecret_Pass_7788!'
    await createEntryViaUI(ctx, { title: t, account: 'acc1', password: pw })
    await clickEntryItem(ctx, t)
    const before = await ctx.page.evaluate(() => document.body.innerText)
    await ctx.page.getByTitle('显示 / 隐藏').first().click()
    await ctx.page.waitForTimeout(150)
    const afterShow = await ctx.page.evaluate(() => document.body.innerText)
    await ctx.page.getByTitle('显示 / 隐藏').first().click()
    await ctx.page.waitForTimeout(150)
    const afterHide = await ctx.page.evaluate(() => document.body.innerText)
    await ctx.page.getByTitle('复制密码').first().click()
    await ctx.page.waitForTimeout(150)
    const clip = await ctx.clipboardRead()
    const toastAfterCopy = await ctx.page.locator('body').innerText()
    const has30Toast = /30\s*秒/.test(toastAfterCopy)
    assert(before.includes('••') && !before.includes(pw) && afterShow.includes(pw) && afterHide.includes('••') && !afterHide.includes(pw), '密码显隐切换不符合默认隐藏→显示→隐藏', true, { before: before.includes(pw), afterShow: afterShow.includes(pw), afterHide: afterHide.includes(pw) })
    assertEq(clip, pw, '复制密码后系统剪贴板内容')
    assert(has30Toast, `契约 03 §8：复制密码提示「30 秒后自动清除」，实际未看到 30 秒提示（末尾文本：${toastAfterCopy.slice(-120)}）`, true, has30Toast)
    return { clipMatches: clip === pw, has30Toast, toastTail: toastAfterCopy.slice(-160) }
  }, { ctx })

  await suite.run('P0-04b', '复制后 30 秒清剪贴板：未改动则清空、外部已改动则保留（真实等待 62 秒）', 'P0', async () => {
    await ensureVaultOpen(ctx, uid('剪贴板库'))
    await ensureCatSelected(ctx, 'A')
    const t = uid('剪贴')
    await createEntryViaUI(ctx, { title: t, account: 'a', password: 'Clipboard_Secret_42' })
    await clickEntryItem(ctx, t)

    await ctx.clipboardWrite('before-copy')
    await ctx.page.getByTitle('复制密码').first().click()
    await ctx.page.waitForTimeout(300)
    const c1 = await ctx.clipboardRead()
    await ctx.clipboardWrite('USER_NEW_CONTENT_KEEP_ME')
    await new Promise((r) => setTimeout(r, 31500))
    const c1After31 = await ctx.clipboardRead()

    await ctx.page.getByTitle('复制密码').first().click()
    await ctx.page.waitForTimeout(300)
    const c2 = await ctx.clipboardRead()
    await new Promise((r) => setTimeout(r, 31500))
    const c2After31 = await ctx.clipboardRead()

    assertEq(c1, 'Clipboard_Secret_42', '第一次复制值')
    assertEq(c1After31, 'USER_NEW_CONTENT_KEEP_ME', '用户在 30 秒内改写了剪贴板，30 秒定时器不应清掉用户新内容')
    assertEq(c2, 'Clipboard_Secret_42', '第二次复制值')
    assertEq(c2After31, '', '剪贴板未被改动时 30 秒后应清空')
    return { c1, c1After31, c2, c2After31 }
  }, { ctx })

  await suite.run('P0-06', '版本链：编辑保存/取消保存规则、旧版只读预览、恢复追加 rollback 节点', 'P0', async () => {
    await ensureVaultOpen(ctx, uid('版本库'))
    await ensureCatSelected(ctx, 'V')
    const t = uid('版本项')
    await createEntryViaUI(ctx, { title: t, account: 'v1@example.com', password: 'Pass_V1', note: '第一版备注' })

    // 编辑改账号后「取消」→ 不应产新版本
    await clickEntryItem(ctx, t)
    await ctx.page.locator('button.btn').filter({ hasText: /^编辑$/ }).first().click()
    let modal = ctx.page.locator('.modal.show').last()
    await fillLabeled(modal, '账号', 'should-not-save@example.com')
    await modal.locator('button').filter({ hasText: /^取消$/ }).last().click()
    await ctx.page.waitForTimeout(300)

    // 编辑两次保存 → 再编辑改密码保存 → 共 4 节点（1 create + 3 manual）
    const edits = [
      { field: '账号', val: 'v2@example.com' },
      { field: '账号', val: 'v3@example.com' },
      { field: '密码', val: 'Pass_V4' },
    ]
    for (const ed of edits) {
      await clickEntryItem(ctx, t)
      await ctx.page.locator('button.btn').filter({ hasText: /^编辑$/ }).first().click()
      modal = ctx.page.locator('.modal.show').last()
      await modal.waitFor({ state: 'visible' })
      await fillLabeled(modal, ed.field, ed.val)
      await modal.locator('button').filter({ hasText: /^保存$/ }).last().click()
      await poll(async () => !(await modal.isVisible().catch(() => false)), { timeout: 3000 }).catch(() => {})
      await ctx.page.waitForTimeout(250)
    }

    const vid = (await nima(ctx, 'listVaults')).data.find((v) => v.name.includes('版本库')).id
    const vs1 = (await nima(ctx, 'getVault', vid)).data.versions
    const entryList = (await nima(ctx, 'getVault', vid)).data.data.entries.filter((e) => e.title === t)
    const eid = entryList[0].id
    const nodes = (vs1[eid] || []).slice().sort((a, b) => a.seq - b.seq)

    // 点击第 1 个历史节点 → 只读预览 + 恢复按钮
    await clickEntryItem(ctx, t)
    const nodeBtns = ctx.page.locator('button.node')
    const uiNodeCount = await nodeBtns.count()
    await nodeBtns.first().click()
    await ctx.page.waitForTimeout(250)
    const previewText = await ctx.page.locator('body').innerText()
    // 历史预览密码同样默认隐藏
    const previewHiddenOk = !previewText.includes('Pass_V1') || previewText.includes('•••')
    const restoreBtn = ctx.page.getByRole('button', { name: /恢复/ }).first()
    const hasRestore = (await restoreBtn.count()) > 0
    let restoreBtnText = ''
    if (hasRestore) {
      restoreBtnText = await restoreBtn.innerText()
      await restoreBtn.click()
      await ctx.page.waitForTimeout(250)
      // 若有确认弹层点确认/恢复
      const cf = ctx.page.locator('.modal.show button').filter({ hasText: /^(确定|确认|恢复|恢复到此版本)$/ }).last()
      if (await cf.count()) await cf.click().catch(() => {})
      await ctx.page.waitForTimeout(400)
    }
    const after = (await nima(ctx, 'getVault', vid)).data
    const cur = after.data.entries.find((e) => e.id === eid)
    const nodes2 = (after.versions[eid] || []).slice().sort((a, b) => a.seq - b.seq)
    let chainOk = nodes.length === 4
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].seq !== i + 1 || nodes[i].prevId !== (i === 0 ? null : nodes[i - 1].id) || nodes[i].nextId !== (i === nodes.length - 1 ? null : nodes[i + 1].id)) chainOk = false
    }
    assertEq(nodes.length, 4, '取消不产节点；3 次保存编辑后应 1+3=4 个版本节点')
    assert(chainOk, '双向链 prevId/nextId 与 seq 闭环', true, nodes.map((n) => ({ seq: n.seq, prevId: n.prevId, nextId: n.nextId })))
    assertEq(uiNodeCount, 4, 'UI 时间线节点数应与数据一致')
    assert(hasRestore, '点击历史节点后应有「恢复到此版本」按钮', true, hasRestore)
    assertEq(cur?.account, 'v1@example.com', '回滚到 seq=1 后当前账号应回到第 1 版')
    assertEq(nodes2.length, 5, '回滚应追加第 5 个节点不改写历史')
    assertEq(nodes2[4]?.source, 'rollback', '第 5 个节点来源应为 rollback')
    return { uiNodeCount, chainOk, previewHiddenOk, restoreBtnText, finalCount: nodes2.length, curAccount: cur.account, lastSource: nodes2[4]?.source }
  }, { ctx })

  await suite.run('P0-07a', '回收站：软删除不计数、可恢复回原分类、彻底删除与清空二次确认', 'P0', async () => {
    const v = await ensureVaultOpen(ctx, uid('回收站库'))
    await ensureCatSelected(ctx, 'R')
    const t = uid('软删项')
    await createEntryViaUI(ctx, { title: t, account: 'ra', password: 'rp' })
    await clickEntryItem(ctx, t)
    await ctx.page.locator('button.btn.danger').filter({ hasText: /删除/ }).last().click()
    await ctx.page.waitForTimeout(250)
    // 二次确认（如有）
    const cf = ctx.page.locator('.modal.show button').filter({ hasText: /^(确定|确认|删除|移入回收站)$/ }).last()
    if (await cf.count()) await cf.click()
    await ctx.page.waitForTimeout(400)

    let vv = (await nima(ctx, 'getVault', v.id)).data
    const alive = vv.data.entries.filter((e) => !e.deletedAt)
    const trashed = vv.data.entries.filter((e) => e.deletedAt)
    const softOk = alive.length === 0 && trashed.length === 1

    await ctx.page.locator('button.side-btn').filter({ hasText: '回收站' }).click()
    await ctx.page.waitForTimeout(300)
    const trashText = await ctx.page.locator('body').innerText()
    const trashShot = await ctx.screenshot('qa1-trash-page.jpg')
    const restoreBtn = ctx.page.getByRole('button', { name: /^恢复$|恢复此条目|恢复条目/ }).first()
    let restoredOk = false
    if (await restoreBtn.count()) {
      await restoreBtn.click()
      await ctx.page.waitForTimeout(350)
      vv = (await nima(ctx, 'getVault', v.id)).data
      const re = vv.data.entries.find((e) => e.id === trashed[0].id)
      restoredOk = !!re && re.deletedAt === null && !!re.categoryId
    }
    assert(softOk, '软删除后正常列表 0 条、回收站 1 条（带 deletedAt）', true, { alive: alive.length, trashed: trashed.length })
    assert(restoredOk, `回收站应有恢复入口并恢复到原分类；回收站文本：${trashText.slice(-300)}`, true, restoredOk)
    return { softOk, restoredOk, trashTextTail: trashText.slice(-350), trashShot }
  }, { ctx })

  await suite.run('P0-07b', '搜索 Ctrl+K：跨分类匹配标题/账号/官网、点击直达详情', 'P1', async () => {
    const v = await ensureVaultOpen(ctx, uid('搜索库'))
    await ensureCatSelected(ctx, '分类一')
    const kw = 'Unik' + Date.now().toString().slice(-5)
    const tA = uid('搜索甲')
    const tB = uid('搜索乙')
    await createEntryViaUI(ctx, { title: tA, account: kw + '_titleA', password: 'p', url: 'https://a.example' })
    await ensureCatSelected(ctx, '分类二')
    await createEntryViaUI(ctx, { title: tB, account: kw + '_accountB', password: 'p', url: 'https://' + kw.toLowerCase() + '-site.example' })
    // 回分类一，避免当前分类筛选干扰
    await ensureCatSelected(ctx, '分类一')
    await ctx.page.evaluate(() => document.activeElement?.blur())
    await ctx.page.keyboard.press('Control+k')
    await ctx.page.waitForTimeout(200)
    const focusedPh = await ctx.page.evaluate(() => document.activeElement?.placeholder || '')
    const searchInput = ctx.page.locator('input[placeholder*="搜索"]').first()
    await searchInput.fill(kw)
    await ctx.page.waitForTimeout(350)
    const items = await ctx.page.locator('.item').evaluateAll((els) => els.map((e) => e.innerText))
    const shot = await ctx.screenshot('qa1-search-crosscat.jpg')
    // 点击第 2 个分类里的那条结果，看右侧详情是否直达该条目
    const hitB = items.some((x) => x.includes(tB))
    const hitA = items.some((x) => x.includes(tA))
    if (hitB) {
      await ctx.page.locator('.item').filter({ hasText: tB }).first().click()
      await ctx.page.waitForTimeout(250)
    }
    const detailHasB = (await ctx.page.locator('body').innerText()).includes(tB)
    assert(searchFocusedOk(focusedPh), `按 Ctrl+K 后焦点应进入搜索框，实际 activeElement placeholder=${JSON.stringify(focusedPh)}`, '聚焦搜索输入框', focusedPh)
    assert(hitA && hitB, `契约 03 §7：Ctrl+K 按标题/账号/官网跨分类搜索。当前在分类一搜 ${kw}，期望同时命中分类一的 ${tA}（标题/账号）和分类二的 ${tB}（账号含关键词），实际列表条目：${JSON.stringify(items)}`, { hitA: true, hitB: true }, { hitA, hitB, items })
    return { focusedPh, items, hitA, hitB, detailHasB, shot }
  }, { ctx })

  await suite.run('P0-07c', '快捷键 Ctrl+N 新建密码项与 Esc 关闭弹层/详情/抽屉', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('快捷键库'))
    await ensureCatSelected(ctx, 'K')
    await ctx.page.evaluate(() => document.activeElement?.blur())
    await ctx.page.keyboard.press('Control+n')
    await ctx.page.waitForTimeout(300)
    const ctrlNOpened = await ctx.page.locator('.modal.show input[placeholder="例如：Steam"]').isVisible().catch(() => false)
    await ctx.page.keyboard.press('Escape')
    await ctx.page.waitForTimeout(250)
    const escClosedEntryModal = !(await ctx.page.locator('.modal.show input[placeholder="例如：Steam"]').isVisible().catch(() => false))
    await ctx.ensureCleanUi()

    // Esc 关闭详情面板
    const t = uid('Esc详情')
    await createEntryViaUI(ctx, { title: t, account: 'a', password: 'p' })
    await clickEntryItem(ctx, t)
    const detailBeforeEsc = (await ctx.page.locator('body').innerText()).includes('历史版本')
    await ctx.page.keyboard.press('Escape')
    await ctx.page.waitForTimeout(250)
    const detailAfterEsc = (await ctx.page.locator('body').innerText()).includes('历史版本')

    // 回启动页测抽屉 Esc 关闭
    await resetHome(ctx)
    await ctx.page.locator('button.edge-tab').click({ force: true })
    await ctx.page.waitForTimeout(350)
    const drawerOpenBeforeEsc = await ctx.page.evaluate(() => document.querySelector('button.vault-new').getBoundingClientRect().width < 1100)
    await ctx.page.keyboard.press('Escape')
    await ctx.page.waitForTimeout(400)
    const drawerWidthAfterEsc = await ctx.page.evaluate(() => document.querySelector('button.vault-new').getBoundingClientRect().width)

    assert(ctrlNOpened, 'Ctrl+N 应打开新建密码项弹层', true, ctrlNOpened)
    assert(escClosedEntryModal, 'Esc 应关闭编辑弹层（契约 03 §8）', true, escClosedEntryModal)
    assert(drawerOpenBeforeEsc && drawerWidthAfterEsc > 1100, `契约 02 §2.2：按 Esc 应收起抽屉；开前宽变化=${drawerOpenBeforeEsc}，Esc 后按钮宽=${drawerWidthAfterEsc}`, '>1100（抽屉收起）', drawerWidthAfterEsc)
    return { ctrlNOpened, escClosedEntryModal, detailBeforeEsc, detailAfterEsc, drawerOpenBeforeEsc, drawerWidthAfterEsc }
  }, { ctx })

  await suite.run('P1-10', '本地 HTTP API 全路由、错误码（400/404/409）与 UI 实时刷新', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('API库'))
    const vid = (await nima(ctx, 'listVaults')).data.find((v) => v.name.startsWith('API库')).id
    const s = await httpJson('GET', `${api.url}/api/status`)
    const ov = await httpJson('GET', `${api.url}/api/vaults/${vid}`)
    const c1 = await httpJson('POST', `${api.url}/api/vaults/${vid}/categories`, { name: '接口分类A' })
    const cDup = await httpJson('POST', `${api.url}/api/vaults/${vid}/categories`, { name: '接口分类a' })
    const nf = await httpJson('GET', `${api.url}/api/no-such-route`)
    const nfVault = await httpJson('GET', `${api.url}/api/vaults/vault_nonexistent_999`)
    const badName = await httpJson('POST', `${api.url}/api/vaults/${vid}/categories`, { name: '   ' })
    const cA = c1.json?.data
    const e1 = await httpJson('POST', `${api.url}/api/vaults/${vid}/entries`, { categoryId: cA.id, title: 'API第一条', account: 'api1', password: 'pw1', url: 'example.com' })
    const eId = e1.json?.data?.id
    const eGet = await httpJson('GET', `${api.url}/api/vaults/${vid}/entries/${eId}`)
    const ePatch = await httpJson('PATCH', `${api.url}/api/vaults/${vid}/entries/${eId}`, { note: 'API修改备注' })
    const delNonEmpty = await httpJson('DELETE', `${api.url}/api/vaults/${vid}/categories/${cA.id}`)
    const vers = await httpJson('GET', `${api.url}/api/vaults/${vid}/entries/${eId}/versions`)
    const exp = await httpJson('GET', `${api.url}/api/vaults/${vid}/export`)

    // 检查 e1 的 url 是否补 https://
    const urlNormalized = e1.json?.data?.url
    // UI 自动刷新：切到接口分类A，再用 API 新建条目看界面
    await ensureCatSelected(ctx, '接口分类A')
    await httpJson('POST', `${api.url}/api/vaults/${vid}/entries`, { categoryId: cA.id, title: 'API实时同步条目XYZ', account: 'live', password: 'lp' })
    const autoRefreshed = await poll(async () => (await ctx.page.locator('body').innerText()).includes('API实时同步条目XYZ'), { timeout: 3000 }).then(() => true).catch(() => false)
    const portInfo = await nima(ctx, 'getApiInfo')
    const statusPortMatch = portInfo.data?.port === api.port && portInfo.data?.url?.includes(String(api.port))

    assert(s.status === 200 && ov.status === 200 && ov.json?.data?.meta && eGet.status === 200 && exp.status === 200, 'API 正常路由返回结构不符契约 06', true, { s: s.status, ov: ov.status, keysOv: Object.keys(ov.json?.data || {}), eGet: eGet.status, exp: exp.status })
    assert(nf.status === 404 && nf.json?.ok === false && nfVault.status === 404, '不存在路由/库应 404 且 ok:false', { nf: 404, nfVault: 404 }, { nf: nf.status, nfVault: nfVault.status })
    assert(badName.status === 400 && badName.json?.error?.code === 'invalid_args', '非法参数应 400 invalid_args', true, { st: badName.status, body: badName.json })
    assert(cDup.status === 409 && cDup.json?.error?.code === 'category_exists', '重名分类应 409 category_exists', true, { st: cDup.status, body: cDup.json })
    assert(delNonEmpty.status === 409 && delNonEmpty.json?.error?.code === 'category_not_empty', '非空分类无去向应 409 category_not_empty', true, { st: delNonEmpty.status, body: delNonEmpty.json })
    assert(urlNormalized === 'https://example.com', `API 写入 url=example.com 应补 https://，实际 ${urlNormalized}`, 'https://example.com', urlNormalized)
    assert(vers.json?.data?.length === 2, '新建+PATCH 后版本链应 2 个节点', 2, vers.json?.data?.length)
    assert(autoRefreshed, 'API 写入后界面应自动刷新出新增条目（不手动刷新页面）', true, autoRefreshed)
    assert(statusPortMatch, `左下角 API 卡片端口 ${portInfo.data?.port} 应与实际监听端口 ${api.port} 一致`, true, { portInfo, actualPort: api.port })
    return { urlNormalized, versCount: vers.json?.data?.length, autoRefreshed, statusPortMatch, codes: { badName: badName.json?.error, cDup: cDup.json?.error, delNonEmpty: delNonEmpty.json?.error, nf: nf.json?.error } }
  }, { ctx })

  await suite.run('P1-11', 'Batch 批量写入：skip/overwrite/create 语义、action 与落盘一致、部分失败隔离', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('Batch库'))
    const v = (await nima(ctx, 'listVaults')).data.find((x) => x.name.startsWith('Batch库'))
    const cat = (await nima(ctx, 'createCategory', v.id, { name: 'B' })).data
    const dupTitle = '同键重复条目'
    const dupAcc = 'same-account@example.com'
    await nima(ctx, 'createEntry', v.id, { categoryId: cat.id, title: dupTitle, account: dupAcc, password: 'oldPw', url: 'https://dup.example' })
    const countBefore = (await nima(ctx, 'getVault', v.id)).data.data.entries.filter((e) => !e.deletedAt).length

    // A. skip：同键不新增，action 应为 duplicate（或既有跳过标记）
    const bSkip = await httpJson('POST', `${api.url}/api/vaults/${v.id}/entries/batch`, {
      onDuplicate: 'skip',
      items: [{ categoryId: cat.id, title: dupTitle, account: dupAcc, password: 'skipShouldNotApply', url: 'https://dup.example' }],
    })
    const sAfterSkip = (await nima(ctx, 'getVault', v.id)).data
    const afterSkipSameKey = sAfterSkip.data.entries.filter((e) => !e.deletedAt && e.title === dupTitle)
    const skipAction = bSkip.json?.data?.results?.[0]?.action || bSkip.json?.data?.[0]?.action

    // B. overwrite：同键更新原条目，不新增
    const bOver = await httpJson('POST', `${api.url}/api/vaults/${v.id}/entries/batch`, {
      onDuplicate: 'overwrite',
      items: [{ categoryId: cat.id, title: dupTitle, account: dupAcc, password: 'overwriteAppliedPw', note: '覆盖备注', url: 'https://dup.example' }],
    })
    const sAfterOver = (await nima(ctx, 'getVault', v.id)).data
    const afterOverSameKey = sAfterOver.data.entries.filter((e) => !e.deletedAt && e.title === dupTitle)
    const overAction = bOver.json?.data?.results?.[0]?.action || bOver.json?.data?.[0]?.action

    // C. 部分失败隔离：合法 1 + 空白标题 1 + 不存在分类 1
    const bMix = await httpJson('POST', `${api.url}/api/vaults/${v.id}/entries/batch`, {
      onDuplicate: 'skip',
      items: [
        { categoryId: cat.id, title: '批量合法新项XYZ', account: 'mix1', password: 'p1' },
        { categoryId: cat.id, title: '   ', account: 'bad', password: 'bad' },
        { categoryId: 'cat_not_exist', title: '孤儿条目不应存在', account: 'o', password: 'o' },
      ],
    })
    const sMix = (await nima(ctx, 'getVault', v.id)).data
    const noBlank = !sMix.data.entries.some((e) => !e.deletedAt && e.title.trim() === '')
    const noOrphan = !sMix.data.entries.some((e) => e.title === '孤儿条目不应存在')

    assert(bSkip.status === 200 && bOver.status === 200 && bMix.status === 200, `Batch 应 200，实际 ${bSkip.status}/${bOver.status}/${bMix.status}`, 200, [bSkip.status, bOver.status, bMix.status])
    assert(afterSkipSameKey.length === 1 && afterSkipSameKey[0].password === 'oldPw', `onDuplicate=skip 同键条目不应新增或覆盖：skip 后同标题条数=${afterSkipSameKey.length}，密码=${afterSkipSameKey[0]?.password}（接口声称 action=${skipAction}）`, '1 条且原密码未变', { len: afterSkipSameKey.length, pw: afterSkipSameKey[0]?.password, skipAction })
    assert(afterOverSameKey.length === 1 && afterOverSameKey[0].password === 'overwriteAppliedPw', `onDuplicate=overwrite 同键条目应更新原条目而非新增：overwrite 后同标题条数=${afterOverSameKey.length}，密码=${afterOverSameKey[0]?.password}（接口声称 action=${overAction}）`, '1 条且密码已更新', { len: afterOverSameKey.length, pw: afterOverSameKey[0]?.password, overAction })
    assert(noBlank && noOrphan, 'Batch 部分失败不应把非法项落盘', true, { noBlank, noOrphan })
    return { skipAction, overAction, bSkipData: bSkip.json?.data, bOverData: bOver.json?.data, bMixData: bMix.json?.data, countBefore, noBlank, noOrphan }
  }, { ctx })

  await suite.run('P1-12', '审计日志 audit/api.jsonl 只记方法/路径/成败，不含密码/账号', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('审计库'))
    const vid = (await nima(ctx, 'listVaults')).data.find((v) => v.name.startsWith('审计库')).id
    const cat = (await nima(ctx, 'createCategory', vid, { name: 'AuditC' })).data
    const pw = 'SENTINEL_PW_884422'
    const acc = 'sentinel-audit-77@example.com'
    await httpJson('POST', `${api.url}/api/vaults/${vid}/entries`, { categoryId: cat.id, title: '审计哨兵', account: acc, password: pw })
    await httpJson('PATCH', `${api.url}/api/vaults/${vid}/entries/entry_fake`, { password: pw })
    await ctx.page.waitForTimeout(400)
    const auditPath = path.join(ctx.userDataDir, 'audit', 'api.jsonl')
    const exists = fs.existsSync(auditPath)
    const content = exists ? fs.readFileSync(auditPath, 'utf8') : ''
    const lines = content.split(/\r?\n/).filter(Boolean)
    const hasPw = content.includes(pw)
    const hasAcc = content.includes(acc)
    assert(exists && lines.length >= 2, `契约 01 §7 要求 audit/api.jsonl 存在且有写入日志（实际存在=${exists}，行数=${lines.length}）`, true, { exists, lines: lines.length })
    assert(!hasPw && !hasAcc, `审计日志泄露敏感信息：hasPw=${hasPw}, hasAcc=${hasAcc}`, { hasPw: false, hasAcc: false }, { hasPw, hasAcc })
    return { relPath: 'audit/api.jsonl', lineCount: lines.length, sampleLines: lines.slice(-4).map((l) => l.slice(0, 240)), hasPw, hasAcc }
  }, { ctx })

  await suite.run('P1-13', '写前备份保留最近 20 份（vault.json / versions.json）', 'P1', async () => {
    await ensureVaultOpen(ctx, uid('备份库'))
    const vid = (await nima(ctx, 'listVaults')).data.find((v) => v.name.startsWith('备份库')).id
    for (let i = 0; i < 25; i++) {
      await httpJson('PATCH', `${api.url}/api/vaults/${vid}`, { name: `B_${i}` })
      await httpJson('PATCH', `${api.url}/api/vaults/${vid}`, { color: '#123456' })
    }
    // 连续写 vault.json 25 次（通过创建条目触发 vault.json 写）
    const cat = (await nima(ctx, 'createCategory', vid, { name: 'BK' })).data
    for (let i = 0; i < 24; i++) {
      await httpJson('POST', `${api.url}/api/vaults/${vid}/entries`, { categoryId: cat.id, title: '备份项' + i, password: 'p' + i })
    }
    await new Promise((r) => setTimeout(r, 600))
    const bDir = path.join(ctx.userDataDir, 'vaults', vid, 'backups')
    const exists = fs.existsSync(bDir)
    const files = exists ? fs.readdirSync(bDir) : []
    assert(exists && files.length > 0 && files.length <= 40, `vaults/<id>/backups 应备份且各保留最近 20 份（总文件数宜 ≤40，实际 ${files.length}，目录存在=${exists}）`, { exists: true, maxTotal: 40 }, { exists, count: files.length })
    return { backupFileCount: files.length, sample: files.slice(0, 10) }
  }, { ctx })

  await suite.run('P1-14', 'vault.json 被截断损坏后重启：不静默用空数据覆盖用户数据', 'P0', async () => {
    const v = await nima(ctx, 'createVault', { name: uid('损坏恢复库') })
    const vid = v.data.id
    const cat = (await nima(ctx, 'createCategory', vid, { name: '重要分类' })).data
    for (let i = 0; i < 5; i++) await nima(ctx, 'createEntry', vid, { categoryId: cat.id, title: '宝贵密码项_' + i, account: 'imp' + i, password: 'KeepMe_' + i })
    const dir = ctx.userDataDir
    await ctx.close()

    const vfile = path.join(dir, 'vaults', vid, 'vault.json')
    const orig = fs.readFileSync(vfile, 'utf8')
    fs.writeFileSync(vfile, orig.slice(0, Math.floor(orig.length * 0.6)), 'utf8')

    const ctx2 = await launchApp('qa1-corrupt-reopen', { userDataDir: dir })
    try {
      await ctx2.page.locator('button.vault-new, .side-btn').first().waitFor({ state: 'visible', timeout: 15000 })
      await ctx2.page.waitForTimeout(1000)
      const openR = await ctx2.page.evaluate(async (id) => {
        try { const r = await window.nima.getVault(id); return { ok: true, data: JSON.parse(JSON.stringify(r)) } } catch (e) { return { ok: false, err: String(e?.message || e) } }
      }, vid)
      const bodyText = await ctx2.page.locator('body').innerText()
      const shot = await ctx2.screenshot('qa1-corrupt-recovery.jpg')
      const rawNow = fs.readFileSync(vfile, 'utf8')
      let rawParseable = false
      try { JSON.parse(rawNow); rawParseable = true } catch {}
      const aliveCount = openR.ok ? openR.data.data.entries.filter((e) => !e.deletedAt).length : -1
      // 通过标准：自动从备份恢复 >=5 条，或明确报错且不用空数据覆盖损坏文件（raw 仍保留或留有恢复副本）
      const autoRecovered = aliveCount >= 5
      const preservedNotOverwritten = !rawParseable || aliveCount >= 5
      assert(autoRecovered || preservedNotOverwritten, `vault.json 截断后重启把损坏文件用空库覆盖了（原文件 ${orig.length} 字节，现 ${rawNow.length} 字节且已是合法 JSON，恢复条目=${aliveCount}）——静默丢数据！`, '从备份恢复或保留原损坏文件不覆盖', { aliveCount, rawParseable, rawLen: rawNow.length })
      return { autoRecovered, preservedNotOverwritten, aliveCount, rawParseable, rawLenBefore: orig.length, rawLenAfter: rawNow.length, openErr: openR.err, bodySample: bodyText.slice(0, 400), stderrTail: ctx2.stderr.slice(-15).map((x) => x.s).join('').slice(-1200), shot }
    } finally {
      await ctx2.close()
    }
  }, { ctx })

  // 用新实例验证用户数据隔离 & 没有残留测试数据进真实目录
  const realAfter = realDataDirSnapshot()
  assertEq(realAfter, realBefore, '测试期间绝不能触碰用户真实 %APPDATA% 密码目录')
  console.log('真实用户数据目录全程未变：PASS')
} catch (e) {
  console.error('SUITE1 UNEXPECTED TOP ERROR:', e)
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
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'qa1-crud-api', 'summary.json'), JSON.stringify(summary, null, 2), 'utf8')
  console.log('SUITE1 SUMMARY:', JSON.stringify(summary))
}

function searchFocusedOk(ph) { return typeof ph === 'string' && ph.includes('搜索') }
