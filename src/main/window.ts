import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow, app, screen, shell } from 'electron'

const maximizedState = new WeakMap<BrowserWindow, { maximized: boolean; prev: Electron.Rectangle | null }>()

export function resolveAppIcon(): string | undefined {
  const candidates = [
    join(app.getAppPath(), 'resources', 'icon.png'),
    join(__dirname, '..', '..', 'resources', 'icon.png'),
    join(process.resourcesPath || '', 'icon.png'),
  ]
  return candidates.find((p) => existsSync(p))
}

/** 校验并打开外部网页：只允许 http/https，拦截 javascript:/file: 等危险协议 */
export async function openExternalSafe(rawUrl: string): Promise<{ ok: boolean; message?: string }> {
  const value = (rawUrl || '').trim()
  const withProto = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`
  try {
    const u = new URL(withProto)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return { ok: false, message: `不允许打开非 http(s) 链接：${value}` }
    }
    await shell.openExternal(u.toString())
    return { ok: true }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

export function createMainWindow(): BrowserWindow {
  const iconPath = resolveAppIcon()
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    minWidth: 960,
    minHeight: 540,
    frame: false,
    fullscreenable: false,
    maximizable: false,
    show: false,
    backgroundColor: '#F5F6F8',
    title: '松鼠密码',
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  // 16:9 锁定（Windows 可用；代码 setBounds 不受它约束，见 toggleMaximize）
  win.setAspectRatio(16 / 9)
  maximizedState.set(win, { maximized: false, prev: null })

  win.once('ready-to-show', () => win.show())

  // 外部链接一律交给系统浏览器，窗口内不允许跳转
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openExternalSafe(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (devUrl && url.startsWith(devUrl)) return
    event.preventDefault()
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

/** 最大化 = 当前屏幕工作区内最大的 16:9 居中矩形；再点一次还原 */
export function toggleMaximize(win: BrowserWindow): void {
  const state = maximizedState.get(win) ?? { maximized: false, prev: null }
  if (!state.maximized) {
    const display = screen.getDisplayMatching(win.getBounds())
    const area = display.workArea
    const width = Math.min(area.width, Math.floor((area.height * 16) / 9))
    const height = Math.round((width * 9) / 16)
    state.prev = win.getBounds()
    state.maximized = true
    win.setBounds({
      x: area.x + Math.round((area.width - width) / 2),
      y: area.y + Math.round((area.height - height) / 2),
      width,
      height,
    })
  } else {
    state.maximized = false
    if (state.prev) win.setBounds(state.prev)
  }
  maximizedState.set(win, state)
}
