import http from 'node:http'
import { BrowserWindow } from 'electron'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { VaultService } from './service'
import type { SyncService } from './sync'

/**
 * 电脑端调试接口（默认不启用，只有启动时带环境变量 SQUIRREL_DEBUG_API=1 才会加载）。
 *
 * 单独成文件、单独进程内端口，和业务代码隔离：业务代码只在 index.ts 里有一行挂载判断。
 * 监听 127.0.0.1:38474，用命令行直接访问：
 *   GET /ping                               探活
 *   GET /state                              当前页面文字/按钮、保险库列表、同步会话与附近设备
 *   GET /screenshot                         当前窗口画面 PNG
 *   GET /click?text=从电脑同步到手机         点击包含该文字的按钮
 *   GET /tap?x=100&y=200                    按窗口内容坐标点一下
 *   GET /act?do=syncConnect&deviceId=...     发起连接（其余动作：syncAccept / syncReject / syncCancel / syncRescan /
 *                                            syncAction&action=send|receive|sync&vaultId=...；已连接后任意一方都能发起 action）
 * 返回值一律是 JSON（/screenshot 为 PNG）。
 */
const DEBUG_PORT = 38474

export interface DebugBridgeDeps {
  service: VaultService
  sync: SyncService
}

export function startDebugBridge(deps: DebugBridgeDeps): http.Server {
  const server = http.createServer((req, res) => {
    void handle(req, res, deps).catch((err) => json(res, 500, { ok: false, message: String(err) }))
  })
  server.on('error', (err) => console.error('[debug-bridge] 调试接口启动失败：', err))
  server.listen(DEBUG_PORT, '127.0.0.1', () => {
    console.log(`[debug-bridge] 调试接口已启动：http://127.0.0.1:${DEBUG_PORT}`)
  })
  return server
}

function mainWindow(): BrowserWindow | null {
  return BrowserWindow.getAllWindows()[0] ?? null
}

function json(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

function text(res: ServerResponse, body: string, code = 200): void {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: DebugBridgeDeps): Promise<void> {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${DEBUG_PORT}`)
  const q = url.searchParams
  const path = url.pathname
  const win = mainWindow()

  if (path === '/ping') return text(res, 'pong')

  if (path === '/state') {
    let page: unknown = null
    if (win) {
      try {
        page = await win.webContents.executeJavaScript(PAGE_STATE_JS, true)
      } catch (err) {
        page = { error: String(err) }
      }
    }
    return json(res, 200, {
      ok: true,
      window: win ? { visible: win.isVisible(), focused: win.isFocused(), bounds: win.getBounds() } : null,
      page,
      sync: deps.sync.getState(),
      vaults: deps.service.listVaults().map((v) => ({ id: v.id, name: v.name, updatedAt: v.updatedAt })),
    })
  }

  if (path === '/screenshot') {
    if (!win) return json(res, 503, { ok: false, message: '没有窗口' })
    const img = await win.webContents.capturePage()
    const png = img.toPNG()
    res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length })
    res.end(png)
    return
  }

  if (path === '/click') {
    const target = q.get('text') ?? ''
    if (!target) return json(res, 400, { ok: false, message: '需要 text 参数' })
    if (!win) return json(res, 503, { ok: false, message: '没有窗口' })
    const script = `(() => {
      const target = ${JSON.stringify(target)}
      const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim()
      const els = [...document.querySelectorAll('button, [role="button"], a, .dev-card, .usb-bar, .connect, .usb-connect, .btn, .vault-card, .side-item')]
      const el = els.find((e) => norm(e.innerText).includes(target))
      if (!el) return { ok: false, message: '找不到包含该文字的按钮：' + target }
      el.click()
      return { ok: true, clicked: norm(el.innerText).slice(0, 60) }
    })()`
    const result = await win.webContents.executeJavaScript(script, true)
    return json(res, 200, result)
  }

  if (path === '/eval') {
    if (!win) return json(res, 503, { ok: false, message: '没有窗口' })
    const js = q.get('js') ?? ''
    if (!js) return json(res, 400, { ok: false, message: '需要 js 参数' })
    try {
      const result = await win.webContents.executeJavaScript(js, true)
      return json(res, 200, { ok: true, result: result ?? null })
    } catch (err) {
      return json(res, 200, { ok: false, message: String(err) })
    }
  }

  if (path === '/clickTestId') {
    const id = q.get('id') ?? ''
    if (!win) return json(res, 503, { ok: false, message: '没有窗口' })
    const result = await win.webContents.executeJavaScript(
      `(() => { const el = document.querySelector('[data-testid="${id.replace(/"/g, '')}"]'); if (!el) return { ok: false, message: '找不到 data-testid=${id}' }; el.click(); return { ok: true, clicked: el.getAttribute('data-testid') } })()`,
      true,
    )
    return json(res, 200, result)
  }

  if (path === '/clipboard') {
    if (!win) return json(res, 503, { ok: false, message: '没有窗口' })
    const textValue = await win.webContents.executeJavaScript('window.nima.clipboardRead()', true)
    return json(res, 200, { ok: true, text: textValue, length: String(textValue ?? '').length })
  }

  if (path === '/apiInfo') {
    if (!win) return json(res, 503, { ok: false, message: '没有窗口' })
    const info = await win.webContents.executeJavaScript('window.nima.getApiInfo()', true)
    return json(res, 200, { ok: true, info })
  }

  if (path === '/tap') {
    const x = Number(q.get('x'))
    const y = Number(q.get('y'))
    if (!Number.isFinite(x) || !Number.isFinite(y)) return json(res, 400, { ok: false, message: '需要 x、y 参数' })
    if (!win) return json(res, 503, { ok: false, message: '没有窗口' })
    win.focus()
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
    return json(res, 200, { ok: true, x, y })
  }

  if (path === '/act') {
    const what = q.get('do') ?? ''
    const out: Record<string, unknown> = { ok: true, action: what }
    switch (what) {
      case 'syncConnect': {
        const r = deps.sync.connect(q.get('deviceId') ?? '')
        out.result = r
        if (!r.ok) out.ok = false
        break
      }
      case 'syncAccept':
        deps.sync.acceptPair()
        break
      case 'syncReject':
        deps.sync.rejectPair()
        break
      case 'syncCancel':
        deps.sync.cancel()
        break
      case 'syncRescan':
        deps.sync.rescan()
        break
      case 'syncAction': {
        const action = q.get('action') ?? ''
        if (action !== 'send' && action !== 'receive' && action !== 'sync') {
          return json(res, 400, { ok: false, message: 'action 只能是 send / receive / sync' })
        }
        const r = deps.sync.chooseAction(action, q.get('vaultId') ?? undefined)
        out.result = r
        if (!r.ok) out.ok = false
        break
      }
      default:
        return json(res, 400, { ok: false, message: '不支持的动作：' + what })
    }
    out.sync = deps.sync.getState()
    return json(res, 200, out)
  }

  return json(res, 404, { ok: false, message: '未知接口：' + path })
}

const PAGE_STATE_JS = `(() => {
  return {
    hash: location.hash,
    title: document.title,
    text: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1500),
    // 抽屉面板一直挂在 DOM 里，是否展开要看 .body 上有没有 drawer-open 类
    drawerOpen: !!document.querySelector('.body.drawer-open'),
    buttons: [...document.querySelectorAll('button')].map((b) => (b.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean).slice(0, 80),
  }
})()`