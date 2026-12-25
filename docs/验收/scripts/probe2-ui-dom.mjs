import fs from 'node:fs'
import path from 'node:path'
import { QA_ROOT, launchApp, assert, poll } from './harness.mjs'

const out = { checks: {}, errors: [] }
const ctx = await launchApp('probe2-ui')
const save = () => fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'baseline', 'probe2-ui-dom.json'), JSON.stringify(out, null, 2), 'utf8')

async function activeInfo() {
  return ctx.page.evaluate(() => {
    const el = document.activeElement
    if (!el) return null
    const r = el.getBoundingClientRect()
    return {
      tag: el.tagName.toLowerCase(),
      cls: typeof el.className === 'string' ? el.className : '',
      text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      title: el.getAttribute('title'),
      aria: el.getAttribute('aria-label'),
      type: el.getAttribute('type'),
      bbox: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      inViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
    }
  })
}

async function tabSeq(n) {
  const arr = []
  for (let i = 0; i < n; i++) {
    await ctx.page.keyboard.press('Tab')
    arr.push(await activeInfo())
  }
  return arr
}

try {
  // 等真实启动页渲染完成（而非 splash）
  await ctx.page.locator('button.vault-new').waitFor({ state: 'visible', timeout: 15000 })
  await poll(async () => !(await ctx.page.locator('body').innerText()).includes('正在启动…'), { timeout: 8000 })
  out.checks.startupReadyText = (await ctx.page.locator('body').innerText()).replace(/\s+/g, ' | ').slice(0, 500)

  out.checks.structure = await ctx.page.evaluate(() => {
    const bodyKids = [...document.body.querySelectorAll(':scope > div, #root > div')].map((el) => ({ tag: el.tagName, cls: el.className, id: el.id, childCount: el.children.length }))
    const rootDiv = document.getElementById('root')?.firstElementChild
    return {
      bodyKids,
      rootChildCls: rootDiv?.className,
      rootChildRect: rootDiv ? (() => { const r = rootDiv.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })() : null,
      roleElements: [...document.querySelectorAll('[role]')].map((el) => ({ role: el.getAttribute('role'), ariaModal: el.getAttribute('aria-modal'), ariaLabel: el.getAttribute('aria-label'), cls: el.className })),
      allButtonsCount: document.querySelectorAll('button').length,
      bodyClass: document.body.className,
      viewport: { w: window.innerWidth, h: window.innerHeight },
    }
  })

  // Tab 顺序：启动页 14 次
  await ctx.page.locator('body').click({ position: { x: 400, y: 100 } })
  await ctx.page.evaluate(() => document.activeElement?.blur())
  out.checks.tabSeqStartPage = await tabSeq(14)

  // 设置弹层：打开、Tab 15 次、Esc
  await ctx.page.getByTitle('设置').click()
  await ctx.page.waitForTimeout(300)
  out.checks.settingsDom = await ctx.page.evaluate(() => {
    const allBtns = [...document.querySelectorAll('button')].map((b) => ({
      cls: b.className, text: b.innerText.trim(), title: b.title, aria: b.getAttribute('aria-label'), role: b.getAttribute('role'), ariaChecked: b.getAttribute('aria-checked'), tab: b.tabIndex,
    }))
    const modals = [...document.querySelectorAll('[class*="modal"], [class*="Modal"]')].map((el) => ({ cls: el.className, role: el.getAttribute('role'), ariaModal: el.getAttribute('aria-modal') }))
    return { allBtns, modals, bodyClass: document.body.className }
  })
  // 点击弹层内第一个可见背景卡片再 Tab，检查焦点是否限制在弹层内
  await ctx.page.locator('button.bg-card').first().focus()
  out.checks.tabSeqInsideSettings = await tabSeq(16)
  out.checks.settingsTabEscaped = out.checks.tabSeqInsideSettings.some((a) => a && !['wc', 'wc close', 'icon-btn plain'].includes(a.cls) && (a.cls.includes('vault-new') || a.cls.includes('gear') || a.cls.includes('edge')))
  out.checks.settingsBgFocusLeaks = out.checks.tabSeqInsideSettings.filter((a) => a && (a.cls.includes('vault-new') || a.cls.includes('gear') || a.cls.includes('edge') || a.cls.includes('connect') || a.cls.includes('usb')))

  // Esc 关闭设置
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(200)
  out.checks.escClosesSettings = !(await ctx.page.locator('button.bg-card').first().isVisible().catch(() => false))
  if (!out.checks.escClosesSettings) {
    // 用 X 或完成关掉继续后续测试
    await ctx.page.locator('button.icon-btn.plain').first().click()
    await ctx.page.waitForTimeout(200)
  }

  // 帮助弹层 ? （先收起抽屉或用 DOM click 确保只点帮助）
  await ctx.page.locator('button.q-btn').click({ force: true })
  await ctx.page.waitForTimeout(250)
  out.checks.helpOpen = await ctx.page.evaluate(() => ({
    text: document.body.innerText.includes('连接') && document.querySelectorAll('[class*="modal"]').length,
    modalText: [...document.querySelectorAll('[class*="modal"]')].map((m) => m.innerText.slice(0, 500)),
  }))
  await ctx.screenshot('probe2-help.jpg')
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(200)
  out.checks.escClosesHelp = (await ctx.page.evaluate(() => [...document.querySelectorAll('[class*="modal"]')].every((m) => m.getBoundingClientRect().width === 0 || getComputedStyle(m).display === 'none')))

  // 新建保险库弹层 Esc + Enter 提交空表单
  await ctx.page.locator('button.vault-new').click()
  await ctx.page.waitForTimeout(200)
  await ctx.page.locator('input[placeholder*="例如"]').fill('   ')
  await ctx.page.getByRole('button', { name: '保存' }).click()
  await ctx.page.waitForTimeout(250)
  out.checks.blankVaultAfterSave = await ctx.page.evaluate(() => ({
    modalStillOpen: !!document.querySelector('input[placeholder*="例如"]'),
    text: document.body.innerText.slice(-300),
  }))
  // 超长名称 21 字（名称上限 20 字契约）
  const twentyOne = '超'.repeat(21)
  await ctx.page.locator('input[placeholder*="例如"]').fill(twentyOne)
  out.checks.input21Info = await ctx.page.locator('input[placeholder*="例如"]').evaluate((el) => ({ value: el.value, maxLength: el.maxLength }))
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(200)
  out.checks.escClosesNewVaultModal = !(await ctx.page.locator('input[placeholder*="例如"]').isVisible().catch(() => false))
  if (!out.checks.escClosesNewVaultModal) await ctx.page.getByRole('button', { name: '取消' }).click()

  // 建一个正常库并测 vault-card 键盘 Enter
  await ctx.page.locator('button.vault-new').click()
  await ctx.page.locator('input[placeholder*="例如"]').fill('键盘测试库')
  await ctx.page.getByRole('button', { name: '保存' }).click()
  await ctx.page.waitForTimeout(350)
  await ctx.page.locator('.vault-card').first().focus()
  await ctx.page.keyboard.press('Enter')
  await ctx.page.waitForTimeout(350)
  out.checks.vaultCardEnterOpens = (await ctx.page.locator('body').innerText()).includes('分类')
  out.checks.afterEnterText = (await ctx.page.locator('body').innerText()).replace(/\s+/g, ' | ').slice(0, 400)
  if (!out.checks.vaultCardEnterOpens) {
    // 还原未打开状态，点击卡片进入
    await ctx.page.locator('.vault-card').first().click()
    await ctx.page.waitForTimeout(350)
  }

  // 库内弹层：新建分类 Esc、新建密码项 Esc
  await ctx.page.getByTitle('新建分类').click()
  await ctx.page.waitForTimeout(200)
  out.checks.catModalInfo = await ctx.page.evaluate(() => ({
    inputs: [...document.querySelectorAll('input')].filter((i) => i.offsetParent).map((i) => ({ ph: i.placeholder, maxLength: i.maxLength })),
    buttons: [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => ({ text: b.innerText.trim(), title: b.title })),
  }))
  await ctx.screenshot('probe2-new-category.jpg')
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(200)
  out.checks.escClosesCategoryModal = !(await ctx.page.locator('input[placeholder]:visible').last().isVisible().catch(() => false))
  // 若 Esc 没关，判断具体有没有变化
  out.checks.catInputsAfterEsc = await ctx.page.locator('input:visible').evaluateAll((els) => els.map((e) => e.placeholder))

  await ctx.page.getByTitle('新建密码项').click()
  await ctx.page.waitForTimeout(250)
  out.checks.entryModalInfo = await ctx.page.evaluate(() => ({
    text: document.body.innerText.slice(-700),
    inputs: [...document.querySelectorAll('input, textarea')].filter((i) => i.offsetParent !== null).map((i) => ({ tag: i.tagName, ph: i.placeholder, type: i.type, maxLength: i.maxLength, name: i.name })),
    buttons: [...document.querySelectorAll('button')].filter((b) => b.offsetParent !== null).map((b) => ({ text: b.innerText.trim(), title: b.title, cls: b.className })),
  }))
  await ctx.screenshot('probe2-new-entry.jpg')
  await ctx.page.keyboard.press('Escape')
  await ctx.page.waitForTimeout(200)
  out.checks.entryInputsAfterEsc = await ctx.page.locator('input:visible, textarea:visible').evaluateAll((els) => els.map((e) => e.placeholder))

  // 返回启动页（锁定或直接导航）
  const lockBtn = ctx.page.locator('button.side-btn').filter({ hasText: '锁定' })
  if (await lockBtn.count()) { await lockBtn.click(); await ctx.page.waitForTimeout(300) }
  out.checks.afterLockWithoutPassword = (await ctx.page.locator('body').innerText()).slice(0, 300)

  // 窗口契约：初始、最大化按钮、还原、setSize、F11、Alt+Enter
  out.checks.winInitial = await ctx.bounds()
  await ctx.page.getByTitle('最大化').click()
  await ctx.page.waitForTimeout(350)
  out.checks.winMaximized = await ctx.bounds()
  out.checks.winMaximizedStage = await ctx.page.evaluate(() => {
    const root = document.getElementById('root')?.firstElementChild
    const r = root?.getBoundingClientRect()
    return { rootCls: root?.className, rect: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null, viewport: { w: window.innerWidth, h: window.innerHeight } }
  })
  await ctx.screenshot('probe2-maximized.jpg')
  await ctx.page.getByTitle('还原').or(ctx.page.getByTitle('最大化')).first().click()
  await ctx.page.waitForTimeout(350)
  out.checks.winRestored = await ctx.bounds()

  for (const [w, h] of [[900, 900], [1600, 600], [2000, 100]]) {
    await ctx.main(({ BrowserWindow }, { w, h }) => { BrowserWindow.getAllWindows()[0].setSize(w, h) }, { w, h })
    await ctx.page.waitForTimeout(250)
    const b = await ctx.bounds()
    const st = await ctx.page.evaluate(() => {
      const root = document.getElementById('root')?.firstElementChild
      const r = root?.getBoundingClientRect()
      return { rect: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null, scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight, viewport: { w: window.innerWidth, h: window.innerHeight } }
    })
    out.checks[`resize_${w}x${h}`] = { b, st }
  }
  // 恢复常用尺寸，测 F11 / Alt+Enter 全屏
  await ctx.main(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1280, 720) }, {})
  await ctx.page.waitForTimeout(200)
  await ctx.page.keyboard.press('F11')
  await ctx.page.waitForTimeout(350)
  out.checks.afterF11 = await ctx.bounds()
  if (out.checks.afterF11.isFullScreen) await ctx.page.keyboard.press('Escape')
  await ctx.page.keyboard.press('Alt+Enter')
  await ctx.page.waitForTimeout(350)
  out.checks.afterAltEnter = await ctx.bounds()
  if (out.checks.afterAltEnter.isFullScreen) await ctx.page.keyboard.press('Escape')
} catch (e) {
  out.fatal = String(e.stack || e)
  await ctx.screenshot('probe2-fatal.png').catch(() => {})
} finally {
  out.logs = { pageErrors: ctx.pageErrors, consoleErr: ctx.consoleLogs.filter((l) => l.type === 'error' || l.type === 'warning'), stderr: ctx.stderr }
  await ctx.close()
  save()
  console.log('done probe2, fatal=', out.fatal || null)
}
