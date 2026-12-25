import fs from 'node:fs'
import path from 'node:path'
import { QA_ROOT, launchApp, poll } from './harness.mjs'

const out = {}
const ctx = await launchApp('probe2b')
const save = () => fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'baseline', 'probe2b.json'), JSON.stringify(out, null, 2), 'utf8')

async function activeInfo() {
  return ctx.page.evaluate(() => {
    const el = document.activeElement
    if (!el) return null
    const r = el.getBoundingClientRect()
    const cw = document.documentElement.clientWidth
    const ch = document.documentElement.clientHeight
    return {
      tag: el.tagName.toLowerCase(), cls: typeof el.className === 'string' ? el.className : '',
      text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 50),
      title: el.getAttribute('title'), type: el.getAttribute('type'),
      bbox: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      inViewport: r.left >= -2 && r.top >= -2 && r.right <= cw + 2 && r.bottom <= ch + 2,
      elementFromPointIsSelf: (() => { const hit = document.elementFromPoint(Math.min(cw - 1, Math.max(0, r.left + r.width / 2)), Math.min(ch - 1, Math.max(0, r.top + r.height / 2))); return hit === el || el.contains(hit) })(),
    }
  })
}

async function closeAllModals() {
  // 按可见弹层的「取消 / 完成 / 知道了」关掉
  for (let i = 0; i < 5; i++) {
    const btn = ctx.page.locator('.modal.show button').filter({ hasText: /^(取消|完成|知道了)$/ }).last()
    if (await btn.count() && await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => {})
      await ctx.page.waitForTimeout(150)
    } else break
  }
}

try {
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 15000 })
  await poll(async () => !(await ctx.page.locator('body').innerText()).includes('正在启动…'))
  await ctx.page.waitForTimeout(500)

  out.domRoots = await ctx.page.evaluate(() => {
    return [...document.body.children].map((el) => {
      const r = el.getBoundingClientRect()
      const st = getComputedStyle(el)
      return {
        tag: el.tagName, id: el.id, cls: el.className, childCount: el.childElementCount,
        textLen: (el.innerText || '').length, textSample: (el.innerText || '').replace(/\s+/g, ' ').slice(0, 120),
        rect: { x: r.x, y: r.y, w: r.width, h: r.height },
        pos: st.position, zIndex: st.zIndex, pointerEvents: st.pointerEvents, opacity: st.opacity,
        htmlHead: el.outerHTML.slice(0, 400),
      }
    })
  })

  // 等自动弹出抽屉稳定后手动收起
  await poll(async () => {
    const w = await ctx.page.locator('button.vault-new').evaluate((el) => el.getBoundingClientRect().width)
    return w > 1000 || true
  }, { timeout: 2000 })
  const collapseBtn = ctx.page.getByTitle('收起')
  if (await collapseBtn.count()) {
    await collapseBtn.click({ force: true }).catch(() => {})
    await ctx.page.waitForTimeout(600)
  }
  out.afterManualCollapse = await ctx.page.evaluate(() => ({
    newVaultWidth: document.querySelector('button.vault-new')?.getBoundingClientRect().width,
    bodyCls: document.body.className,
    appRootCls: document.querySelector('#root .app-root')?.className,
  }))
  await ctx.page.evaluate(() => document.activeElement?.blur())
  out.tabClosedDrawer = []
  for (let i = 0; i < 12; i++) { await ctx.page.keyboard.press('Tab'); out.tabClosedDrawer.push(await activeInfo()) }

  // 设置弹层焦点逃逸：打开设置 -> Tab 到背景「新建保险库」-> Enter
  await ctx.page.getByTitle('设置').click()
  await ctx.page.waitForTimeout(250)
  // 从弹层内背景缩略图开始 Tab，找到背景 vault-new 时的步数
  await ctx.page.locator('button.bg-card').first().focus()
  let foundBg = false
  for (let i = 0; i < 20; i++) {
    await ctx.page.keyboard.press('Tab')
    const a = await activeInfo()
    if (a && a.cls.includes('vault-new')) { foundBg = true; break }
  }
  out.settingsCanTabToBackgroundNewVault = foundBg
  if (foundBg) {
    await ctx.page.keyboard.press('Enter')
    await ctx.page.waitForTimeout(300)
    out.afterEnterOnBgWhileSettingsOpen = await ctx.page.evaluate(() => ({
      showModals: document.querySelectorAll('.modal.show').length,
      allModals: document.querySelectorAll('.modal').length,
      textTail: document.body.innerText.slice(-250),
      inputs: [...document.querySelectorAll('input')].filter((i) => i.offsetParent).map((i) => i.placeholder),
    }))
    await ctx.screenshot('probe2b-stacked-modals.jpg')
  }
  await closeAllModals()
  out.modalsLeftAfterCloseAll = await ctx.page.locator('.modal.show').count()

  // 窗口测量
  const displayInfo = await ctx.main(({ screen }) => {
    const w = screen.getPrimaryDisplay()
    return { size: w.size, workArea: w.workArea, workAreaSize: w.workAreaSize, scaleFactor: w.scaleFactor }
  })
  out.displayInfo = displayInfo
  out.winInitial = await ctx.bounds()
  out.winInitialFullScreenable = await ctx.main(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    return { fullscreenable: w.isFullScreenable(), minimizable: w.isMinimizable(), maximizable: w.isMaximizable() }
  })

  await ctx.page.getByTitle('最大化').click()
  await ctx.page.waitForTimeout(400)
  out.winMaximized = await ctx.bounds()
  out.winMaximizedRoot = await ctx.page.evaluate(() => {
    const r = document.querySelector('#root .app-root').getBoundingClientRect()
    return { x: r.x, y: r.y, w: r.width, h: r.height, ratio: r.width / r.height }
  })
  await ctx.screenshot('probe2b-maximized.jpg')
  // 点还原（或双击标题栏区域）
  const restoreBtn = ctx.page.locator('button.wc').nth(1)
  await restoreBtn.click()
  await ctx.page.waitForTimeout(400)
  out.winRestoredByBtn = await ctx.bounds()

  out.resizeCases = []
  for (const [w, h] of [[900, 900], [1600, 600], [2000, 100], [300, 200]]) {
    await ctx.main(({ BrowserWindow }, s) => { BrowserWindow.getAllWindows()[0].setSize(s.w, s.h) }, { w, h })
    await ctx.page.waitForTimeout(300)
    const b = await ctx.bounds()
    const dom = await ctx.page.evaluate(() => {
      const r = document.querySelector('#root .app-root').getBoundingClientRect()
      return { root: { x: r.x, y: r.y, w: r.width, h: r.height, ratio: r.width / r.height }, scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight, cw: document.documentElement.clientWidth, ch: document.documentElement.clientHeight }
    })
    out.resizeCases.push({ req: { w, h }, outer: b.bounds, contentSize: b.contentSize, minSize: await ctx.main(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getMinimumSize()), dom })
  }

  // F11 与 Alt+Enter
  await ctx.main(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1280, 720); BrowserWindow.getAllWindows()[0].center() }, {})
  await ctx.page.waitForTimeout(200)
  await ctx.page.keyboard.press('F11')
  await ctx.page.waitForTimeout(300)
  out.afterF11 = { isFullScreen: (await ctx.bounds()).isFullScreen, bounds: (await ctx.bounds()).bounds }
  if (out.afterF11.isFullScreen) { await ctx.page.keyboard.press('Escape'); await ctx.page.waitForTimeout(300) }
  await ctx.page.keyboard.press('Alt+Enter')
  await ctx.page.waitForTimeout(300)
  out.afterAltEnter = { isFullScreen: (await ctx.bounds()).isFullScreen, bounds: (await ctx.bounds()).bounds }
  if (out.afterAltEnter.isFullScreen) { await ctx.page.keyboard.press('Escape'); await ctx.page.waitForTimeout(300) }
  out.afterFullscreenCleanup = (await ctx.bounds()).bounds

  // 建库 -> 建分类 -> 建密码项 -> 详情面板
  await closeAllModals()
  await ctx.page.locator('button.vault-new').click()
  await ctx.page.locator('input[placeholder*="例如"]').fill('CRUD 验收库')
  await ctx.page.getByRole('button', { name: '保存' }).click()
  await ctx.page.waitForTimeout(300)
  await ctx.page.locator('.vault-card').first().click()
  await ctx.page.waitForTimeout(350)

  await ctx.page.getByTitle('新建分类').click()
  await ctx.page.locator('input[placeholder="例如：游戏账号"]').fill('游戏')
  await ctx.page.getByRole('button', { name: '保存' }).click()
  await ctx.page.waitForTimeout(300)
  out.afterCreateCategory = await ctx.page.evaluate(() => ({
    text: document.body.innerText.slice(0, 600),
    categoryButtons: [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => ({ text: b.innerText.trim(), title: b.title, cls: b.className })),
  }))
  await ctx.screenshot('probe2b-category-created.jpg')

  await ctx.page.getByTitle('新建密码项').click()
  await ctx.page.waitForTimeout(250)
  out.entryForm = await ctx.page.evaluate(() => ({
    labels: [...document.querySelectorAll('label')].map((l) => l.innerText.trim()),
    fields: [...document.querySelectorAll('.modal.show input, .modal.show textarea, .modal.show select')].map((i) => ({ tag: i.tagName, type: i.type, ph: i.placeholder, maxLength: i.maxLength, name: i.name, value: i.value })),
    buttons: [...document.querySelectorAll('.modal.show button')].map((b) => ({ text: b.innerText.trim(), title: b.title, cls: b.className })),
    text: document.querySelector('.modal.show')?.innerText,
  }))
  await ctx.screenshot('probe2b-entry-form.jpg')

  // 填字段（按 placeholder 顺序）
  const visInputs = ctx.page.locator('.modal.show input:visible, .modal.show textarea:visible')
  const phs = await visInputs.evaluateAll((els) => els.map((e) => ({ ph: e.placeholder, type: e.type })))
  out.entryPlaceholders = phs
  for (let i = 0; i < phs.length; i++) {
    const loc = visInputs.nth(i)
    const ph = phs[i].ph || ''
    if (/标题|名称|例如/.test(ph) && !/官网|网址|链接/.test(ph)) await loc.fill('Steam 主号')
    else if (/账号|邮箱|用户名/.test(ph)) await loc.fill('qa_user@example.com')
    else if (/二级/.test(ph)) await loc.fill('SubPass_9988')
    else if (/密码/.test(ph) && phs[i].type !== 'search') await loc.fill('MainPass_12345!')
    else if (/网址|官网|链接|URL|url/i.test(ph)) await loc.fill('store.steam.com')
    else await loc.fill('备注测试说明')
  }
  // 点保存
  const saveEntryBtn = ctx.page.locator('.modal.show button').filter({ hasText: /^保存$/ }).last()
  await saveEntryBtn.click()
  await ctx.page.waitForTimeout(500)
  out.afterSaveEntry = await ctx.page.evaluate(() => ({
    bodyText: document.body.innerText.slice(-1200),
    entryItems: [...document.querySelectorAll('button, [role="button"], li, div')].filter((el) => el.innerText === 'Steam 主号' || (el.innerText || '').includes('qa_user@example.com') && el.children.length < 6).slice(0, 10).map((el) => ({ tag: el.tagName, cls: el.className, text: el.innerText.slice(0, 120) })),
  }))
  await ctx.screenshot('probe2b-entry-saved.jpg')

  // 点条目（若未自动选中）
  if (!(await ctx.page.locator('text=复制').first().isVisible().catch(() => false))) {
    await ctx.page.getByText('Steam 主号').first().click().catch(() => {})
    await ctx.page.waitForTimeout(300)
  }
  out.detailPanel = await ctx.page.evaluate(() => ({
    buttons: [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null).map((b) => ({ text: b.innerText.trim(), title: b.title, cls: b.className })),
    bodyTail: document.body.innerText.slice(-1500),
    passwordDotsCount: (document.body.innerText.match(/••+/g) || []).length,
    rawPasswordInDom: document.body.innerText.includes('MainPass_12345!'),
    rawPasswordInInputValue: [...document.querySelectorAll('input')].some((i) => i.value === 'MainPass_12345!'),
  }))
} catch (e) {
  out.fatal = String(e.stack || e)
  await ctx.screenshot('probe2b-fatal.jpg').catch(() => {})
} finally {
  out.pageErrors = ctx.pageErrors
  await ctx.close()
  save()
  console.log('probe2b finished; fatal=', out.fatal || null)
}
