import fs from 'node:fs'
import path from 'node:path'
import { QA_ROOT, launchApp, realDataDirSnapshot } from './harness.mjs'

const realBefore = realDataDirSnapshot()
const ctx = await launchApp('probe-baseline')
const report = { steps: [] }

async function dumpControls(label) {
  const c = await ctx.page.evaluate(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect()
      const st = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0'
    }
    const els = [...document.querySelectorAll('button, input, select, textarea, a, [role], [tabindex]')]
    return els.filter(vis).map((el, i) => {
      const r = el.getBoundingClientRect()
      return {
        i,
        tag: el.tagName.toLowerCase(),
        cls: el.className && typeof el.className === 'string' ? el.className.slice(0, 120) : '',
        text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100),
        aria: el.getAttribute('aria-label'),
        title: el.getAttribute('title'),
        type: el.getAttribute('type'),
        placeholder: el.getAttribute('placeholder'),
        role: el.getAttribute('role'),
        tabindex: el.getAttribute('tabindex'),
        disabled: el.disabled ?? null,
        value: el.tagName === 'INPUT' && el.type === 'password' ? '[password]' : (el.value ?? '').slice(0, 60),
        bbox: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      }
    })
  })
  report.steps.push({ label, controls: c, text: (await ctx.page.locator('body').innerText()).slice(0, 2000) })
}

try {
  report.bounds = await ctx.bounds()
  report.viewport = await ctx.page.evaluate(() => {
    const stage = document.querySelector('.stage')
    const sr = stage?.getBoundingClientRect()
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      dpr: window.devicePixelRatio,
      docScrollW: document.documentElement.scrollWidth,
      docScrollH: document.documentElement.scrollHeight,
      stageRect: sr ? { x: sr.x, y: sr.y, w: sr.width, h: sr.height } : null,
      ratio: sr ? sr.width / sr.height : null,
    }
  })
  report.shotInitial = await ctx.screenshot('probe-01-initial.jpg')
  await dumpControls('initial')

  report.api = await ctx.apiBase().catch((e) => ({ error: String(e) }))

  // 打开设置弹层（纯界面点击）
  const settingsBtn = ctx.page.locator('button').filter({ hasText: /设置/ }).first()
  const gearCandidates = await ctx.page.locator('button[title*="设置"], button[aria-label*="设置"], button:has-text("设置")').count()
  report.settingsCandidates = { textBtn: await settingsBtn.count(), gearCandidates }
  const settingsLocator = gearCandidates > 0
    ? ctx.page.locator('button[title*="设置"], button[aria-label*="设置"], button:has-text("设置")').first()
    : settingsBtn
  if (await settingsLocator.count()) {
    await settingsLocator.click({ timeout: 5000 })
    await ctx.page.waitForTimeout(350)
    report.shotSettings = await ctx.screenshot('probe-02-settings.jpg')
    await dumpControls('settings-open')
    // 用 Esc 关设置
    await ctx.page.keyboard.press('Escape')
    await ctx.page.waitForTimeout(250)
    report.settingsClosedByEsc = !(await ctx.page.locator('text=设置').first().isVisible().catch(() => false))
    report.afterEscText = (await ctx.page.locator('body').innerText()).slice(0, 300)
  }

  // 新建保险库（真实键盘输入）
  const newVaultBtn = ctx.page.getByRole('button', { name: /新建保险库/ }).first()
  report.hasNewVaultBtn = await newVaultBtn.count()
  if (report.hasNewVaultBtn) {
    await newVaultBtn.click()
    await ctx.page.waitForTimeout(200)
    await dumpControls('new-vault-modal')
    report.shotNewVaultModal = await ctx.screenshot('probe-03-new-vault-modal.jpg')
    const inputs = ctx.page.locator('input:visible')
    const count = await inputs.count()
    if (count > 0) {
      await inputs.first().click()
      await inputs.first().pressSequentially('QA 探针保险库')
      report.titleInputFocused = await inputs.first().evaluate((el) => document.activeElement === el)
    }
    const saveBtn = ctx.page.getByRole('button', { name: /^(保存|确定|新建|创建)$/ }).last()
    if (await saveBtn.count()) await saveBtn.click()
    await ctx.page.waitForTimeout(400)
    report.afterCreateText = (await ctx.page.locator('body').innerText()).slice(0, 1000)
    await dumpControls('after-create-vault')
    report.shotAfterCreate = await ctx.screenshot('probe-04-after-create.jpg')

    // 点卡片进入库
    const card = ctx.page.locator('.vault-card, [class*="vault-card"]').filter({ hasText: 'QA 探针保险库' }).first()
    const cardCount = await card.count()
    report.cardCount = cardCount
    if (cardCount) {
      await card.click()
      await ctx.page.waitForTimeout(500)
      report.vaultPageText = (await ctx.page.locator('body').innerText()).slice(0, 1500)
      report.shotVaultPage = await ctx.screenshot('probe-05-vault-page.jpg')
      await dumpControls('vault-page')
    }
  }
} catch (err) {
  report.fatal = String(err.stack || err)
  report.shotFatal = await ctx.screenshot('probe-fatal.jpg').catch(() => null)
} finally {
  report.logs = ctx.logsSnapshot()
  await ctx.close()
  report.realDataUnchanged = JSON.stringify(realBefore) === JSON.stringify(realDataDirSnapshot())
  fs.writeFileSync(path.join(QA_ROOT, 'evidence', 'baseline', 'probe-baseline.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(JSON.stringify({ steps: report.steps.map((s) => ({ label: s.label, count: s.controls.length })), bounds: report.bounds, viewport: report.viewport, api: report.api, realDataUnchanged: report.realDataUnchanged, fatal: report.fatal }, null, 2))
}
