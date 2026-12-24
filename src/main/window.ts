import { join } from 'node:path'
import { BrowserWindow, screen, shell } from 'electron'

const maximizedState = new WeakMap<BrowserWindow, { maximized: boolean; prev: Electron.Rectangle | null }>()

export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    minWidth: 960,
    minHeight: 540,
    frame: false,
    fullscreenable: false,
    maximizable: false,
    show: false,
    backgroundColor: '#0a0d24',
    title: '松鼠',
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
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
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
