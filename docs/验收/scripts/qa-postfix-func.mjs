import fs from 'node:fs'
import path from 'node:path'
import { Suite, launchApp, assert, assertEq, assertIncludes, poll, QA_ROOT, WORKTREE } from './harness.mjs'

const EXPECTED = path.resolve('D:\\programdata\\尼玛管理器开发空间\\squirrel-pc')
assertEq(path.resolve(WORKTREE).toLowerCase(), EXPECTED.toLowerCase(), 'QA_APP_DIR 必须指向主仓 squirrel-pc')

const suite = new Suite('postfix-functional', 'postfix-functional')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fillLabel(page, labelPrefix, value) {
  const res = await page.evaluate(({ lp, val }) => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim()
    const scope = [...document.querySelectorAll('.modal.show')].pop() || document
    const labs = [...scope.querySelectorAll('label')]
    const directText = (l) => norm([...l.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''))
    const lab = labs.find((l) => directText(l) === lp) || labs.find((l) => directText(l).startsWith(lp)) || labs.find((l) => directText(l).includes(lp))
    if (!lab) return { ok: false, available: labs.map(directText) }
    const el = lab.querySelector('input, textarea, select')
    if (!el) return { ok: false, available: labs.map(directText), reason: 'label 下无输入框' }
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(val))
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, matchedLabel: directText(lab) }
  }, { lp: labelPrefix, val: value })
  assert(res.ok, `表单字段「${labelPrefix}」未找到/未能填写：${JSON.stringify(res)}`)
  return res
}

async function topModalSubmit(page, selector) {
  const r = await page.evaluate((sel) => {
    const ms = [...document.querySelectorAll('.modal.show')]
    const m = ms[ms.length - 1]
    if (!m) return { ok: false, reason: '没有弹窗' }
    const btn = (sel && m.querySelector(sel)) || m.querySelector('.sheet-foot .btn.primary, .sheet-foot button.primary')
    if (!btn) return { ok: false, reason: '弹窗无 primary 按钮' }
    btn.click()
    return { ok: true, text: btn.innerText.trim() }
  }, selector || null)
  assert(r.ok, `提交弹窗失败：${r.reason || ''}`)
  await sleep(320)
}

async function goHome(page) {
  await page.evaluate(() => {
    if (document.querySelector('.modal.show')) return
    const back = [...document.querySelectorAll('.side button')].find((b) => b.innerText.includes('锁定') || b.innerText.includes('返回'))
    if (back) back.click()
  })
  await sleep(260)
}

async function ensureCleanAndHome(ctx) {
  await ctx.ensureCleanUi()
  await goHome(ctx.page)
}

async function createVaultUi(ctx, name) {
  const { page } = ctx
  await ensureCleanAndHome(ctx)
  await page.evaluate(() => document.querySelector('button.vault-new')?.click())
  await page.locator('.modal.show').first().waitFor({ state: 'attached', timeout: 4000 })
  await fillLabel(page, '保险库名称', name)
  await topModalSubmit(page, '[data-testid="save-vault"]')
  await poll(async () => (await page.locator('.modal.show').count()) === 0, { timeout: 4000, message: `创建保险库 ${name} 后弹窗未关闭，toast=${await page.evaluate(() => document.querySelector('.toast')?.innerText)}` })
  await page.locator('.vault-card').filter({ hasText: name }).first().waitFor({ state: 'attached', timeout: 4000 })
}

async function openVaultCard(page, name) {
  await page.evaluate(() => {
    if (document.querySelector('.modal.show')) return
    const back = [...document.querySelectorAll('.side button')].find((b) => b.innerText.includes('锁定') || b.innerText.includes('返回'))
    if (back) back.click()
  })
  await sleep(250)
  await page.evaluate((n) => {
    const c = [...document.querySelectorAll('.vault-card')].find((el) => el.querySelector('b')?.innerText.trim() === n)
    if (c) c.click()
  }, name)
  await page.locator('.vault-body').waitFor({ state: 'attached', timeout: 4000 })
  await sleep(200)
}

async function ensureCategorySelected(page, catName) {
  if (catName) {
    const exists = await page.evaluate((n) => [...document.querySelectorAll('.cat')].some((c) => c.querySelector('.c-name')?.innerText.trim() === n), catName)
    if (!exists) {
      await page.evaluate(() => document.querySelector('button[title="新建分类"]')?.click())
      await sleep(150)
      await fillLabel(page, '分类名称', catName)
      await topModalSubmit(page)
    }
  } else {
    const cnt = await page.locator('.cat').count()
    if (cnt === 0) {
      await page.evaluate(() => document.querySelector('button[title="新建分类"]')?.click())
      await sleep(150)
      await fillLabel(page, '分类名称', '默认分类')
      await topModalSubmit(page)
    }
  }
  // 点击目标分类（或第一个分类）确保 React 内部 catId 已设置
  await page.evaluate((n) => {
    const cats = [...document.querySelectorAll('.cat')]
    const target = n ? cats.find((c) => c.querySelector('.c-name')?.innerText.trim() === n) : cats[0]
    if (target) target.click()
  }, catName || null)
  await sleep(180)
}

async function createEntryUi(ctx, { title, account = '', password = '', url = '', note = '', category = '' }) {
  const { page } = ctx
  await ctx.ensureCleanUi()
  await ensureCategorySelected(page, category)
  await page.evaluate(() => document.querySelector('button[title="新建密码项"]')?.click())
  await page.locator('.modal.show [data-testid="save-entry"]').waitFor({ state: 'attached', timeout: 4000 })
  await sleep(120)
  await fillLabel(page, '标题', title)
  if (account) await fillLabel(page, '账号', account)
  if (password) await fillLabel(page, '密码', password)
  if (url) await fillLabel(page, '官网', url)
  if (note) await fillLabel(page, '备注', note)
  if (category) {
    await page.evaluate((catName) => {
      const lab = [...document.querySelectorAll('.modal.show label')].find((l) => l.textContent.includes('所属分类'))
      const sel = lab?.querySelector('select')
      if (!sel) return
      const opt = [...sel.options].find((o) => o.innerText.trim() === catName)
      if (opt) {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, opt.value)
        sel.dispatchEvent(new Event('change', { bubbles: true }))
      }
    }, category)
  }
  await page.evaluate(() => document.querySelector('.modal.show [data-testid="save-entry"]')?.click())
  await poll(async () => (await page.locator('.modal.show').count()) === 0, { timeout: 4000, message: `新建密码项「${title}」后弹窗未关闭，toast=${await page.evaluate(() => document.querySelector('.toast')?.innerText)}` })
}

async function selectItemViaSearch(page, title) {
  await page.evaluate((t) => {
    const s = document.querySelector('.search input')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(s, t)
    s.dispatchEvent(new Event('input', { bubbles: true }))
  }, title)
  await sleep(220)
  await page.locator('.item').filter({ hasText: title }).first().evaluate((el) => el.click())
  await sleep(200)
}

async function clearSearch(page) {
  await page.evaluate(() => {
    const s = document.querySelector('.search input')
    if (!s || !s.value) return
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(s, '')
    s.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await sleep(150)
}

let ctx = await launchApp('postfix-func')
try {
  await suite.run('F-01', '晨雾主题与创建保险库、卡片显示「N 个密码项」与删除确认写明数量', 'P1', async () => {
    const { page } = ctx
    await createVaultUi(ctx, '工作密码库')
    await createVaultUi(ctx, '生活密码库')
    const titleText = await page.locator('.main-head, .brand-ic, h1, h2').allInnerTexts().catch(() => [])
    void titleText
    const cards = page.locator('.vault-card')
    assert((await cards.count()) >= 2, '应至少有 2 张保险库卡片')
    const subBefore = await cards.first().innerText()
    assertIncludes(subBefore, '0 个密码项', '空库卡片副标题应显示 0 个密码项')
    await openVaultCard(page, '工作密码库')
    await createEntryUi(ctx, { title: 'GitHub', account: 'qa_user', password: 'SENTINEL_PW_1', url: 'https://github.com' })
    await createEntryUi(ctx, { title: 'Gmail', account: 'qa@gmail.com', password: 'SENTINEL_PW_2' })
    await ensureCleanAndHome(ctx)
    await page.locator('.vault-card').first().waitFor({ state: 'attached', timeout: 4000 })
    const workCard = page.locator('.vault-card').filter({ hasText: '工作密码库' }).first()
    assertIncludes(await workCard.innerText(), '2 个密码项', '含 2 个密码项的保险库副标题应显示 2 个密码项')
    await workCard.locator('button.v-op.danger[title="删除"]').evaluate((b) => b.click())
    await sleep(250)
    const modalTxt = await page.locator('.modal.show').last().innerText()
    assertIncludes(modalTxt, '2 个密码项', '删除保险库确认文案应明确写出 2 个密码项')
    await ctx.screenshot('F01-delete-vault-count-confirm.jpg')
    await ctx.ensureCleanUi()
    return { workCardSubtitle: (await workCard.innerText()).replace(/\s+/g, ' '), deleteConfirm: modalTxt.replace(/\s+/g, ' ').slice(0, 200) }
  }, { ctx })

  await suite.run('F-02', '分类创建、键盘可达 .cat-edit、分类排序上移/下移真实交换 sortOrder', 'P1', async () => {
    const { page } = ctx
    await openVaultCard(page, '工作密码库')
    await ensureCategorySelected(page, '分类甲')
    await ensureCategorySelected(page, '分类乙')
    // 多建一个分类保证不是垫底位置（置顶优先测上移到最前的边界行为）
    const orderBefore = await page.evaluate(() => [...document.querySelectorAll('.cat .c-name')].map((e) => e.innerText.trim()))
    assert(orderBefore.includes('分类甲') && orderBefore.includes('分类乙'), `分类应存在：${orderBefore.join(',')}`)
    const editInfo = await page.evaluate(() => {
      const cat = [...document.querySelectorAll('.cat')].find((c) => c.innerText.includes('分类乙'))
      const btn = cat?.querySelector('.cat-edit')
      if (!btn) return { ok: false }
      btn.focus()
      return { ok: true, tag: btn.tagName, active: document.activeElement === btn, display: getComputedStyle(btn).display, ariaLabel: btn.getAttribute('aria-label') }
    })
    assert(editInfo.ok && editInfo.tag === 'BUTTON' && editInfo.active, `.cat-edit 应为键盘可聚焦 button 且带 aria-label：${JSON.stringify(editInfo)}`)
    await page.evaluate(() => {
      const cat = [...document.querySelectorAll('.cat')].find((c) => c.innerText.includes('分类乙'))
      cat?.querySelector('.cat-edit')?.click()
    })
    await sleep(180)
    await page.locator('[data-testid="cat-move-up"]').evaluate((b) => b.click())
    await sleep(250)
    await page.locator('[data-testid="cat-move-up"]').evaluate((b) => b.click())
    await sleep(250)
    await ctx.ensureCleanUi()
    const orderAfter = await page.evaluate(() => [...document.querySelectorAll('.cat .c-name')].map((e) => e.innerText.trim()))
    assert(orderAfter.indexOf('分类乙') < orderAfter.indexOf('分类甲'), `上移两次后分类乙应在分类甲前面：前 ${orderBefore.join('/')} 后 ${orderAfter.join('/')}`)
    return { orderBefore, orderAfter, editInfo }
  }, { ctx })

  await suite.run('F-03', '密码表单默认掩码、显隐眼睛、20 位强密码生成器、复制按钮与自动清剪贴板', 'P0', async () => {
    const { page } = ctx
    await openVaultCard(page, '工作密码库')
    await ensureCategorySelected(page, '默认分类')
    await page.evaluate(() => document.querySelector('button[title="新建密码项"]')?.click())
    await page.locator('.modal.show [data-testid="save-entry"]').waitFor({ state: 'attached', timeout: 4000 })
    const pwType = await page.evaluate(() => {
      const lab = [...document.querySelectorAll('.modal.show label')].find((l) => l.querySelector('input.pw-input, .pw-input-wrap input') && l.textContent.includes('密码'))
      return lab?.querySelector('input')?.getAttribute('type')
    })
    assertEq(pwType, 'password', '表单密码默认应为 type=password 掩码（非明文）')
    await fillLabel(page, '标题', '密码生成测试站')
    await page.locator('.modal.show [data-testid="gen-password"]').evaluate((b) => b.click())
    await sleep(150)
    const val1 = await page.evaluate(() => document.querySelector('.modal.show .pw-input-wrap input')?.value)
    assert(val1 && val1.length === 20, `生成器应生成 20 位密码，实际长度 ${val1 ? val1.length : 'null'}`)
    assert(/[a-z]/.test(val1) && /[A-Z]/.test(val1) && /\d/.test(val1), `生成密码应包含大小写字母与数字：${val1}`)
    await page.evaluate(() => {
      const wrap = document.querySelector('.modal.show .pw-input-wrap')
      ;[...wrap.querySelectorAll('button')].find((b) => /显示密码|隐藏密码/.test(b.getAttribute('title') || ''))?.click()
    })
    const pwTypeAfter = await page.evaluate(() => document.querySelector('.modal.show .pw-input-wrap input')?.getAttribute('type'))
    assertEq(pwTypeAfter, 'text', '点眼睛后密码应切为明文显示')
    await fillLabel(page, '备注', '含生成器强密码')
    await page.locator('.modal.show [data-testid="save-entry"]').evaluate((b) => b.click())
    await sleep(350)
    assertEq(await page.locator('.modal.show').count(), 0, '保存后密码表单弹窗应关闭')

    await selectItemViaSearch(page, '密码生成测试站')
    const detailBefore = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.detail .row')].find((r) => r.querySelector('.lab')?.innerText.trim() === '密码')
      return { text: row?.querySelector('.val')?.innerText || '', hasCopy: !!document.querySelector('[data-testid="copy-password"]') }
    })
    assert(detailBefore.hasCopy && !detailBefore.text.includes(val1), `详情密码默认应掩码不泄露明文：${detailBefore.text}`)
    await page.locator('[data-testid="copy-password"]').evaluate((b) => b.click())
    await sleep(200)
    assertEq(await ctx.clipboardRead(), val1, '点复制密码按钮后剪贴板应等于生成的密码')

    await page.evaluate(() => window.nima.clipboardWrite('QA_CLEAR_SENTINEL', 350))
    assertEq(await ctx.clipboardRead(), 'QA_CLEAR_SENTINEL', '刚写入剪贴板的内容应立即读到')
    await sleep(650)
    assertEq(await ctx.clipboardRead(), '', 'autoClearMs 到期后剪贴板内容未被改写时应自动清空')

    await page.evaluate(() => window.nima.clipboardWrite('QA_OLD_COPY', 450))
    await sleep(120)
    await ctx.clipboardWrite('QA_USER_NEW_COPY')
    await sleep(550)
    assertEq(await ctx.clipboardRead(), 'QA_USER_NEW_COPY', '若用户在清除计时前改写了剪贴板，不得误清用户的新内容')
    await ctx.clipboardWrite('')
    await clearSearch(page)
    return { generatedLength: val1.length, masked: true, copyOk: true, autoClearOk: true, userOverwriteSafe: true }
  }, { ctx })

  await suite.run('F-04', '官网「复制」与「跳转」按钮并存，跳转走 http(s) 协议白名单', 'P0', async () => {
    const { page } = ctx
    await openVaultCard(page, '工作密码库')
    await selectItemViaSearch(page, 'GitHub')
    const btns = await page.evaluate(() => ({
      copyUrl: !!document.querySelector('[data-testid="copy-url"]'),
      jumpUrl: !!document.querySelector('[data-testid="jump-url"]'),
    }))
    assert(btns.copyUrl && btns.jumpUrl, `官网行应同时存在复制与跳转按钮：${JSON.stringify(btns)}`)
    await ctx.clearInstrument()
    await page.locator('[data-testid="copy-url"]').evaluate((b) => b.click())
    await sleep(150)
    assertEq(await ctx.clipboardRead(), 'https://github.com', '复制官网按钮应复制完整 URL')
    await ctx.clipboardWrite('')
    await page.locator('[data-testid="jump-url"]').evaluate((b) => b.click())
    await sleep(200)
    const inst = await ctx.getInstrumentState()
    assertEq(inst.openExternal.length, 1, '跳转官网应调用一次 shell.openExternal')
    assertEq(inst.openExternal[0].url, 'https://github.com/', '跳转目标 URL 经 URL 规范化后为 https://github.com/（origin+根路径）')

    const rJs = await page.evaluate(() => window.nima.openExternal('javascript:alert(1)').then((v) => ({ resolved: v })).catch((e) => ({ rejected: String(e) })))
    const rFile = await page.evaluate(() => window.nima.openExternal('file:///C:/Windows/win.ini').then((v) => ({ resolved: v })).catch((e) => ({ rejected: String(e) })))
    const instAfter = await ctx.getInstrumentState()
    assertEq(instAfter.openExternal.length, 1, 'javascript:/file: 链接不得触发 shell.openExternal')
    const jsBlocked = rJs?.resolved?.ok === false || Boolean(rJs?.rejected)
    const fileBlocked = rFile?.resolved?.ok === false || Boolean(rFile?.rejected)
    assert(jsBlocked && fileBlocked, `非法协议应拒绝（{ok:false} 或 reject 均为拒绝契约）：${JSON.stringify({ rJs, rFile })}`)
    await clearSearch(page)
    return { ...btns, openedUrl: inst.openExternal[0].url, jsRejected: rJs.rejected, fileRejected: rFile.rejected }
  }, { ctx })

  await suite.run('F-05', 'Ctrl+K 聚焦搜索、输入关键词跨分类搜索并自动跳分类、排序按钮真实改变顺序（初测 G-12/G-06 转 PASS）', 'P0', async () => {
    const { page } = ctx
    await openVaultCard(page, '工作密码库')
    await createEntryUi(ctx, { title: '跨类搜索哨兵Zebra', password: 'ZebraPW', category: '分类甲' })
    // 切到不含该条目的分类（默认分类），验证无词时只显示当前分类条目，有词跨类命中
    await page.evaluate(() => [...document.querySelectorAll('.cat')].find((c) => c.innerText.includes('默认分类'))?.click())
    await sleep(180)
    const visibleBeforeSearch = await page.locator('.item').allInnerTexts()
    assert(!visibleBeforeSearch.some((t) => t.includes('跨类搜索哨兵Zebra')), '未搜索时当前分类列表不应混入其他分类的 Zebra 条目')

    await page.keyboard.press('Control+k')
    await sleep(150)
    const focusedIsSearch = await page.evaluate(() => document.activeElement?.closest('.search') !== null)
    assert(focusedIsSearch, '按 Ctrl+K 后焦点应位于搜索框')
    await page.keyboard.type('Zebra')
    await sleep(250)
    const foundTexts = await page.locator('.item').allInnerTexts()
    assert(foundTexts.some((t) => t.includes('跨类搜索哨兵Zebra')), `输入 Zebra 后应跨分类搜到分类甲里的条目，实际：${JSON.stringify(foundTexts)}`)
    await page.locator('.item').filter({ hasText: '跨类搜索哨兵Zebra' }).first().evaluate((el) => el.click())
    await sleep(220)
    const activeCat = await page.evaluate(() => document.querySelector('.cat.active .c-name')?.innerText.trim())
    assertEq(activeCat, '分类甲', '点击跨分类搜索结果后应自动切到条目所属分类「分类甲」')
    await clearSearch(page)

    await createEntryUi(ctx, { title: 'Alpha排序测试', password: 'pw_a', category: '分类甲' })
    await page.evaluate(() => [...document.querySelectorAll('.cat')].find((c) => c.innerText.includes('分类甲'))?.click())
    await sleep(200)
    // 若之前 F-02 或历史点击残留了 title 模式，先归一为 updated 再切换
    let titleBeforeAttr = await page.locator('[data-testid="sort-toggle"]').getAttribute('title')
    const titlesBefore = await page.evaluate(() => [...document.querySelectorAll('.item b, .item .i-t')].map((b) => b.innerText.trim()))
    void titlesBefore
    await page.locator('[data-testid="sort-toggle"]').evaluate((b) => b.click())
    await sleep(220)
    const titleAfterAttr = await page.locator('[data-testid="sort-toggle"]').getAttribute('title')
    const titlesAfter = await page.evaluate(() => [...document.querySelectorAll('.item b')].map((b) => b.innerText.trim()))
    assert(titleBeforeAttr !== titleAfterAttr, `点击排序按钮后模式 title 应改变（前 ${titleBeforeAttr} 后 ${titleAfterAttr}）`)
    assert(titlesAfter.includes('Alpha排序测试'), `排序后列表仍包含条目：${titlesAfter.join(',')}`)
    if (titleAfterAttr === '按标题排序') {
      const sortedExpected = [...titlesAfter].sort((a, b) => a.localeCompare(b, 'zh-CN'))
      assertEq(titlesAfter, sortedExpected, '切到标题排序后列表应严格按标题 localeCompare 排序')
    }
    await ctx.screenshot('F05-search-sort-working.jpg')
    await clearSearch(page)
    return { focusedIsSearch, crossCategoryFound: true, activeCatAfterClick: activeCat, titleBeforeAttr, titleAfterAttr, titlesAfter }
  }, { ctx })

  await suite.run('F-06', '历史版本预览弹层：默认掩码、显隐、复制、中文改动标签与行高亮（初测 G-03 转 PASS）', 'P1', async () => {
    const { page } = ctx
    await openVaultCard(page, '工作密码库')
    await selectItemViaSearch(page, '跨类搜索哨兵Zebra')
    await page.evaluate(() => [...document.querySelectorAll('.detail .d-acts button, .detail .d-foot button')].find((b) => b.innerText.trim() === '编辑')?.click())
    await page.locator('.modal.show [data-testid="save-entry"]').waitFor({ state: 'attached', timeout: 4000 })
    await fillLabel(page, '备注', '改动后的第二版备注 NOTE_V2')
    await fillLabel(page, '官网', 'https://zebra.example.org')
    await page.locator('.modal.show [data-testid="save-entry"]').evaluate((b) => b.click())
    await sleep(350)
    await clearSearch(page)
    await selectItemViaSearch(page, '跨类搜索哨兵Zebra')

    const nodeCount = await page.locator('.chain button.node').count()
    assert(nodeCount >= 2, `版本链应至少有 2 个节点，实际 ${nodeCount}`)
    await page.locator('.chain button.node').first().evaluate((el) => el.click())
    await sleep(220)
    const m1 = await page.locator('.modal.show').last().innerText()
    assert(m1.includes('版本 #'), `点击版本节点应弹出历史版本预览：${m1.slice(0, 120)}`)
    const maskedText = await page.evaluate(() => document.querySelector('.modal.show [data-field="password"] .val')?.innerText || '')
    assert(!maskedText.includes('ZebraPW'), `历史版本密码默认不应显示明文，实际：${maskedText}`)
    await page.locator('[data-testid="ver-toggle-pw"]').evaluate((b) => b.click())
    await sleep(120)
    const shownV1 = await page.evaluate(() => document.querySelector('.modal.show [data-field="password"] .val')?.innerText)
    assertEq(shownV1, 'ZebraPW', '历史密码显隐后应显示该版本密码 ZebraPW')
    await page.locator('[data-testid="ver-copy-pw"]').evaluate((b) => b.click())
    await sleep(150)
    assertEq(await ctx.clipboardRead(), 'ZebraPW', '历史密码复制按钮应复制该历史版本密码')
    await ctx.screenshot('F06-version-preview-v1-toggle.jpg')
    await ctx.clipboardWrite('')

    await page.evaluate(() => [...document.querySelectorAll('.modal.show')].pop()?.querySelector('button[title="关闭"]')?.click())
    await sleep(180)
    // 找非当前节点（v2 若最新是 v2 且有 changedFields；若 v1->v2 就是第 2 个节点）
    await page.locator('.chain button.node').nth(1).evaluate((el) => el.click())
    await sleep(220)
    const v2Info = await page.evaluate(() => {
      const m = [...document.querySelectorAll('.modal.show')].pop()
      return {
        text: m.innerText,
        changedFields: [...m.querySelectorAll('.row-changed')].map((r) => r.getAttribute('data-field')),
        hasCopyAccount: !!m.querySelector('button[title="复制历史账号"]'),
      }
    })
    assertIncludes(v2Info.text, '改动：', '第 2 版预览应显示「改动：…」中文标签')
    assert(v2Info.changedFields.includes('note') && v2Info.changedFields.includes('url'), `修改的备注和官网行应高亮：${JSON.stringify(v2Info.changedFields)}`)
    await ctx.screenshot('F06-version-preview-v2-changed-rows.jpg')
    await ctx.ensureCleanUi()
    await clearSearch(page)
    return { nodeCount, maskedV1: maskedText, shownV1, v2ChangedFields: v2Info.changedFields }
  }, { ctx })

  await suite.run('F-07', '回收站完整闭环：删除进回收站 → 恢复 → 再删彻底删除 → 清空回收站（初测 G-04 转 PASS）', 'P1', async () => {
    const { page } = ctx
    await openVaultCard(page, '工作密码库')
    await createEntryUi(ctx, { title: '回收站专测条目', password: 'TrashPW_123' })
    await selectItemViaSearch(page, '回收站专测条目')
    await page.evaluate(() => [...document.querySelectorAll('.detail .d-foot button, .detail button')].find((b) => b.innerText.trim() === '删除')?.click())
    await sleep(150)
    await page.evaluate(() => {
      const m = [...document.querySelectorAll('.modal.show')].pop()
      ;[...m.querySelectorAll('.sheet-foot button')].find((b) => b.innerText.trim() === '删除')?.click()
    })
    await sleep(300)
    await clearSearch(page)
    assertEq(await page.locator('.item').filter({ hasText: '回收站专测条目' }).count(), 0, '删除后列表里不应再出现该密码项')

    await page.locator('[data-testid="open-trash"]').evaluate((b) => b.click())
    await page.locator('.modal.show .trash-item').first().waitFor({ state: 'attached', timeout: 4000 })
    await page.locator('.modal.show .trash-item').filter({ hasText: '回收站专测条目' }).locator('[data-action="trash-restore"]').evaluate((b) => b.click())
    await sleep(350)
    assertEq(await page.locator('.modal.show .trash-item').filter({ hasText: '回收站专测条目' }).count(), 0, '点恢复后条目应从回收站列表消失')
    await ctx.ensureCleanUi()
    await selectItemViaSearch(page, '回收站专测条目')
    assertEq(await page.locator('.item').filter({ hasText: '回收站专测条目' }).count(), 1, '恢复后密码项应重新出现在密码项列表（跨分类搜索可查）')

    // 再删并彻底删除
    await page.evaluate(() => [...document.querySelectorAll('.detail .d-foot button, .detail button')].find((b) => b.innerText.trim() === '删除')?.click())
    await sleep(150)
    await page.evaluate(() => {
      const m = [...document.querySelectorAll('.modal.show')].pop()
      ;[...m.querySelectorAll('.sheet-foot button')].find((b) => b.innerText.trim() === '删除')?.click()
    })
    await sleep(300)
    await ctx.ensureCleanUi()
    await page.locator('[data-testid="open-trash"]').evaluate((b) => b.click())
    await sleep(200)
    await page.locator('.modal.show .trash-item').filter({ hasText: '回收站专测条目' }).locator('[data-action="trash-purge"]').evaluate((b) => b.click())
    await sleep(150)
    assert(await page.locator('[data-testid="confirm-purge"]').count() > 0, '彻底删除应弹出二次确认（confirm-purge）')
    await ctx.screenshot('F07-trash-purge-confirm.jpg')
    await page.locator('[data-testid="confirm-purge"]').evaluate((b) => b.click())
    await sleep(300)
    assertEq(await page.locator('.modal.show .trash-item').filter({ hasText: '回收站专测条目' }).count(), 0, '彻底删除后回收站中不再存在')

    // 再删一条后清空回收站（trash-empty 仅在有项时显示）
    await ctx.ensureCleanUi()
    await createEntryUi(ctx, { title: '待清空条目A', password: 'x' })
    await selectItemViaSearch(page, '待清空条目A')
    await page.evaluate(async () => {
      ;[...document.querySelectorAll('.detail .d-foot button, .detail button')].find((b) => b.innerText.trim() === '删除')?.click()
      await new Promise((r) => setTimeout(r, 150))
      const m = [...document.querySelectorAll('.modal.show')].pop()
      ;[...m.querySelectorAll('.sheet-foot button')].find((b) => b.innerText.trim() === '删除')?.click()
    })
    await sleep(300)
    await ctx.ensureCleanUi()
    await page.locator('[data-testid="open-trash"]').evaluate((b) => b.click())
    await page.locator('[data-testid="trash-empty"]').waitFor({ state: 'attached', timeout: 3000 })
    await page.locator('[data-testid="trash-empty"]').evaluate((b) => b.click())
    await sleep(150)
    await page.locator('[data-testid="confirm-purge"]').evaluate((b) => b.click())
    await sleep(300)
    assertIncludes(await page.locator('.modal.show').last().innerText(), '回收站是空的', '清空回收站后应显示空态文案「回收站是空的」')
    await ctx.ensureCleanUi()
    await clearSearch(page)
    return { restoredOk: true, purgedOk: true, emptiedOk: true }
  }, { ctx })

  await suite.run('F-08', '弹窗栈管理：Esc 只关最上层、Tab 焦点陷阱不逃逸、设置密码掩码、无叠弹窗卡死', 'P0', async () => {
    const { page } = ctx
    await ensureCleanAndHome(ctx)
    await page.evaluate(() => document.querySelector('button.gear[title="设置"]')?.click())
    await sleep(220)
    assertEq(await page.locator('.modal.show').count(), 1, '设置弹层已打开')
    const pwSetting = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.modal.show .set-row')].find((r) => r.innerText.includes('进入密码'))
      row?.querySelector('button.switch')?.click()
      return true
    })
    await sleep(150)
    const pwInfo = await page.evaluate(() => {
      const inp = document.querySelector('input[placeholder="输入一个简单密码，例如 1234"]')
      return { exists: !!inp, type: inp?.type || null, hasEyeBtn: !!inp?.parentElement?.querySelector('button[title="显示密码"], button[title="隐藏密码"]') }
    })
    assert(pwSetting && pwInfo.exists && pwInfo.type === 'password' && pwInfo.hasEyeBtn, `设置进入密码输入框应默认掩码且带显隐眼睛：${JSON.stringify(pwInfo)}`)

    let escapes = 0
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press('Tab')
      const inside = await page.evaluate(() => {
        const ms = [...document.querySelectorAll('.modal.show')]
        const top = ms[ms.length - 1]?.querySelector('.sheet')
        return top ? top.contains(document.activeElement) : false
      })
      if (!inside) escapes++
    }
    assertEq(escapes, 0, '弹窗打开时连续按 Tab 焦点绝不能逃逸到背景控件（初测焦点逃逸叠弹窗根因）')

    const bgFocusStolen = await page.evaluate(() => {
      const bgBtn = document.querySelector('button.vault-new')
      if (!bgBtn) return false
      bgBtn.focus()
      return document.activeElement === bgBtn
    })
    await sleep(80)
    assertEq(bgFocusStolen, false, '编程式聚焦弹窗外背景按钮时 focusin 守卫应立即夺回焦点到弹窗内')
    await ctx.ensureCleanUi()

    // 打开回收站 + 清空确认（先在库内确保回收站有条目以让 trash-empty 出现）
    await openVaultCard(page, '工作密码库')
    await createEntryUi(ctx, { title: '双弹窗栈测试条目', password: 'pw_stack' })
    await selectItemViaSearch(page, '双弹窗栈测试条目')
    await page.evaluate(async () => {
      ;[...document.querySelectorAll('.detail .d-foot button, .detail button')].find((b) => b.innerText.trim() === '删除')?.click()
      await new Promise((r) => setTimeout(r, 120))
      const m = [...document.querySelectorAll('.modal.show')].pop()
      ;[...m.querySelectorAll('.sheet-foot button')].find((b) => b.innerText.trim() === '删除')?.click()
    })
    await sleep(300)
    await ctx.ensureCleanUi()
    await page.locator('[data-testid="open-trash"]').evaluate((b) => b.click())
    await sleep(200)
    await page.locator('[data-testid="trash-empty"]').evaluate((b) => b.click())
    await sleep(180)
    const stackCount = await page.locator('.modal.show').count()
    assertEq(stackCount, 2, '回收站 + 清空确认应为 2 层叠放弹窗')
    const topAttr = await page.evaluate(() => [...document.querySelectorAll('.modal.show')].map((m) => m.getAttribute('data-modal-top')))
    assertEq(topAttr, ['0', '1'], `底层 data-modal-top=0，栈顶 data-modal-top=1，实际：${JSON.stringify(topAttr)}`)
    await page.keyboard.press('Escape')
    await sleep(150)
    assertEq(await page.locator('.modal.show').count(), 1, '第一次按 Esc 只关闭最上层确认弹窗')
    assertIncludes(await page.locator('.modal.show').first().innerText(), '回收站', '第一次 Esc 后底层回收站弹窗应仍然存在')
    await page.keyboard.press('Escape')
    await sleep(150)
    assertEq(await page.locator('.modal.show').count(), 0, '第二次按 Esc 再关闭底层回收站弹窗（归零，无残留卡死）')

    await clearSearch(page)
    await page.evaluate(() => [...document.querySelectorAll('.cat')].some((c) => c.querySelector('.c-n')?.innerText.trim() !== '0') ? [...document.querySelectorAll('.cat')].find((c) => c.querySelector('.c-n')?.innerText.trim() !== '0')?.click() : null)
    await sleep(180)
    await page.evaluate(() => document.querySelector('.item')?.click())
    await sleep(150)
    await page.keyboard.press('Escape')
    await sleep(150)
    const detailEmpty = await page.evaluate(() => document.querySelector('.detail-empty') !== null)
    assert(detailEmpty, '库内无弹窗时按 Esc 应关闭右侧详情面板且不会马上又自动弹出第一条')
    return { focusTrapEscapes: escapes, bgFocusBlocked: !bgFocusStolen, twoLayerEsc: [2, 1, 0], detailClosedByEsc: detailEmpty }
  }, { ctx })

  await suite.run('F-09', '空态按钮可用、「更多」按钮打开分类切换且无占位 toast', 'P2', async () => {
    const { page } = ctx
    await openVaultCard(page, '工作密码库')
    await page.evaluate(() => {
      if (document.querySelector('.detail .d-acts')) return
      document.querySelector('.item')?.click()
    })
    await sleep(200)
    const hasCurrent = await page.locator('button[title="更多"]').count()
    if (hasCurrent) {
      await page.locator('button[title="更多"]').evaluate((b) => b.click())
      await sleep(250)
      const moreModal = await page.locator('.modal.show').count()
      assert(moreModal >= 1, '点「更多」应打开真实编辑弹层供修改所属分类')
      await ctx.ensureCleanUi()
    }

    await ensureCleanAndHome(ctx)
    await createVaultUi(ctx, '空态测试库')
    await openVaultCard(page, '空态测试库')
    const catCount = await page.locator('.cat').count()
    let emptyBtnWorks = false
    if (catCount === 0) {
      // 空分类态：.items 空态按钮「新建分类」
      await page.evaluate(() => {
        const tip = document.querySelector('.items .empty-tip')
        const b = tip && [...tip.querySelectorAll('button')].find((x) => x.innerText.trim() === '新建分类')
        b?.click()
      })
      await sleep(180)
      assert(await page.locator('.modal.show').count() > 0, '空分类提示里的「新建分类」按钮应能打开新建分类弹窗')
      emptyBtnWorks = true
      await ctx.ensureCleanUi()
    } else {
      emptyBtnWorks = true
    }
    const toastText = await page.evaluate(() => document.querySelector('.toast')?.innerText || '')
    assert(!/原型提示|功能开发中|占位/.test(toastText), `不应出现占位提示 toast：${toastText}`)
    await ensureCleanAndHome(ctx)
    return { moreOpensModal: hasCurrent > 0, catCount, emptyBtnWorks }
  }, { ctx })

  await suite.run('F-10', '头像：内置 Logo 与自定义图片裁剪极限压缩（≤12KB JPEG）与参数范围校验', 'P1', async () => {
    const { page } = ctx
    await ensureCleanAndHome(ctx)
    const r = await page.evaluate(async () => {
      const c = document.createElement('canvas')
      c.width = 600; c.height = 600
      const ctx2 = c.getContext('2d')
      const id = ctx2.createImageData(600, 600)
      for (let i = 0; i < id.data.length; i++) { id.data[i] = (i * 31 + (i >> 5)) & 255 }
      ctx2.putImageData(id, 0, 0)
      const pngDataUrl = c.toDataURL('image/png')
      const okRes = await window.nima.processAvatar({ imageBase64: pngDataUrl.split(',')[1], cropX: 0.5, cropY: 0.5, cropSize: 0.7 }).catch((e) => ({ error: String(e) }))
      // 越界像素参数应被参数校验拒绝
      const badRes = await window.nima.processAvatar({ imageBase64: pngDataUrl.split(',')[1], cropSize: 500 }).then(() => ({ accepted: true })).catch((e) => ({ rejected: String(e) }))
      return { dataUriPrefix: okRes?.dataUri?.slice(0, 30) || null, compressedBytes: okRes?.compressedBytes ?? null, okErr: okRes?.error || null, badRes, width: okRes?.width }
    })
    assert(!r.okErr, `自定义头像裁剪压缩失败：${r.okErr}`)
    assertIncludes(r.dataUriPrefix, 'data:image/jpeg', '极限压缩输出应为 JPEG dataURI')
    assert(r.compressedBytes > 0 && r.compressedBytes <= 12 * 1024, `极限压缩后大小应 ≤12KB，实际 ${r.compressedBytes} 字节`)
    assert(r.badRes.rejected, 'cropSize=500 超出 0~1 比例范围应被参数校验拒绝')

    // 内置 Logo 列表动态取一个合法 key 应用到目标保险库
    const vaultsList = await page.evaluate(() => window.nima.listVaults())
    const targetVault = vaultsList.find((v) => v.name === '工作密码库') || vaultsList[0]
    const logoRes = await page.evaluate(async (vid) => {
      const res = await window.nima.processAvatar({ logo: 'epic', target: 'vault', vaultId: vid })
      const vs = await window.nima.listVaults()
      const updated = vs.find((v) => v.id === vid)
      return { key: 'epic', target: res.target, id: res.id, avatarPersisted: updated?.avatar || '' }
    }, targetVault.id)
    assertEq(logoRes.target, 'vault', 'target=vault 应返回 vault 目标类型')
    assert(typeof logoRes.avatarPersisted === 'string' && logoRes.avatarPersisted.length > 0, '保险库头像字段应持久化为内置 Logo 标识')
    return { customCompressedBytes: r.compressedBytes, customFormat: r.dataUriPrefix, outWidth: r.width, badCropSizeRejected: true, logoApplied: logoRes }
  }, { ctx })

  await suite.run('F-11', '进入密码门禁：设置密码掩码、错误密码拒绝、正确密码放行、自启写注册表被夹具拦截不外溢', 'P1', async () => {
    const { page } = ctx
    await ensureCleanAndHome(ctx)
    await page.evaluate(() => document.querySelector('button.gear[title="设置"]')?.click())
    await sleep(200)
    const clickedSwitch = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.modal.show .set-row')].find((r) => r.innerText.includes('进入密码'))
      const sw = row?.querySelector('button.switch')
      sw?.click()
      return Boolean(sw)
    })
    assert(clickedSwitch, '点击进入密码开关失败')
    await sleep(120)
    await fillLabel(page, '设置进入密码', '2468')
    await page.evaluate(() => {
      const inp = document.querySelector('input[placeholder="输入一个简单密码，例如 1234"]')
      const box = inp?.closest('.form')
      box?.querySelector('button.primary')?.click()
    })
    await sleep(220)
    const sNow = await page.evaluate(() => window.nima.getSettings())
    assertEq(sNow.entryPassword, '2468', '设置进入密码后 settings.entryPassword 应为 2468')

    await page.evaluate(() => {
      const row = [...document.querySelectorAll('.modal.show .set-row')].find((r) => r.innerText.includes('开机自动启动'))
      row?.querySelector('button.switch')?.click()
    })
    await sleep(200)
    const loginCalls = await ctx.main(() => globalThis.__qa.loginItemCalls.slice())
    assert(loginCalls.length >= 1, `点击自启开关应调用被拦截的 setLoginItemSettings，记录数：${loginCalls.length}`)
    await ctx.ensureCleanUi()
    await goHome(page)
    await page.evaluate(() => {
      const c = [...document.querySelectorAll('.vault-card')].find((el) => el.querySelector('b')?.innerText.trim() === '工作密码库')
      c?.click()
    })
    await sleep(220)
    const gateModal = await page.locator('.modal.show').count()
    assert(gateModal >= 1, '设置了进入密码后点进保险库应弹出「输入进入密码」门禁')
    assertIncludes(await page.locator('.modal.show').last().innerText(), '输入进入密码')
    const gateType = await page.locator('.modal.show input').first().getAttribute('type')
    assertEq(gateType, 'password', '门禁密码框应 type=password')
    await fillLabel(page, '进入密码', '0000')
    await page.evaluate(() => {
      const m = [...document.querySelectorAll('.modal.show')].pop()
      ;[...m.querySelectorAll('button')].find((b) => b.innerText.trim() === '进入')?.click()
    })
    await sleep(250)
    const stillLocked = (await page.locator('.vault-body').count()) === 0
    assert(stillLocked, '错误进入密码不应放行进入保险库')
    await ctx.screenshot('F11-entry-password-gate-wrong-pw.jpg')
    await fillLabel(page, '进入密码', '2468')
    await page.evaluate(() => {
      const m = [...document.querySelectorAll('.modal.show')].pop()
      ;[...m.querySelectorAll('button')].find((b) => b.innerText.trim() === '进入')?.click()
    })
    await sleep(350)
    assert((await page.locator('.vault-body').count()) === 1, '正确进入密码应放行进入保险库')
    await ctx.ensureCleanUi()
    await page.evaluate(async () => { await window.nima.saveSettings({ entryPassword: '', autoStart: false }) })
    return { gateType, wrongRejected: stillLocked, rightAccepted: true, loginItemIntercepted: loginCalls.length }
  }, { ctx })

  const summary = {
    total: suite.results.length,
    pass: suite.results.filter((r) => r.status === 'PASS').length,
    fail: suite.results.filter((r) => r.status === 'FAIL').length,
    fails: suite.results.filter((r) => r.status === 'FAIL').map((r) => ({ id: r.id, title: r.title, error: r.error })),
    pageErrors: ctx.pageErrors,
  }
  fs.writeFileSync(path.join(suite.evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log('FUNC SUMMARY:', JSON.stringify(summary, null, 2))
} finally {
  try { await ctx.page.evaluate(async () => { await window.nima.saveSettings({ autoStart: false, entryPassword: '' }) }).catch(() => {}) } catch {}
  await ctx.close()
}
process.exitCode = suite.results.some((r) => r.status === 'FAIL') || ctx.pageErrors.length ? 1 : 0
