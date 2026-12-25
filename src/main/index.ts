import fs from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, net, protocol } from 'electron'
import { startApiServer, type ApiServer } from './api'
import { registerIpc } from './ipc'
import { VaultService } from './service'
import { Store } from './store'
import { SyncService } from './sync'
import { createMainWindow } from './window'

// 自定义协议：把本地视频文件安全地喂给渲染进程（dev 的 http 页面不能直接读 file://）
protocol.registerSchemesAsPrivileged([
  { scheme: 'nima-video', privileges: { stream: true, supportFetchAPI: true, bypassCSP: true } },
])

// 数据目录默认 %APPDATA%\SquirrelVault；若改名前旧目录 NimaVault 已有数据且新目录不存在，则沿用旧目录避免丢数据。
// --user-data-dir 仅供便携 / 测试隔离。
function resolveDataDir(): string {
  const appData = app.getPath('appData')
  const current = join(appData, 'SquirrelVault')
  const legacy = join(appData, 'NimaVault')
  if (!fs.existsSync(current) && fs.existsSync(legacy)) return legacy
  return current
}

const userDataArg = process.argv.find((a) => a.startsWith('--user-data-dir='))
app.setPath('userData', userDataArg ? userDataArg.slice('--user-data-dir='.length) : resolveDataDir())

let apiServer: ApiServer | null = null
let syncService: SyncService | null = null

function broadcastChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('nima:changed')
  }
}

function broadcastSyncState(): void {
  if (!syncService) return
  const state = syncService.getState()
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('nima:sync-state', state)
  }
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })

  app.whenReady().then(async () => {
    protocol.handle('nima-video', (request) => {
      try {
        const filePath = new URL(request.url).searchParams.get('path')
        if (!filePath) return new Response('missing path', { status: 400 })
        return net.fetch(pathToFileURL(filePath).toString())
      } catch (err) {
        return new Response(String(err), { status: 500 })
      }
    })

    const store = new Store(app.getPath('userData'))
    store.init()
    const service = new VaultService(store)

    try {
      apiServer = await startApiServer(service, broadcastChanged)
    } catch (err) {
      console.error('本地 API 启动失败：', err)
    }

    syncService = new SyncService(service, {
      onChange: broadcastChanged,
      onState: () => broadcastSyncState(),
      version: app.getVersion(),
    })
    await syncService.start()

    registerIpc(service, {
      getApiInfo: () => ({
        port: apiServer?.port ?? 0,
        url: apiServer?.url ?? '',
        running: Boolean(apiServer),
      }),
      broadcastChanged,
      pickVideo: async () => {
        const win = BrowserWindow.getAllWindows()[0]
        const result = await dialog.showOpenDialog(win, {
          title: '选择背景视频',
          properties: ['openFile'],
          filters: [{ name: '视频', extensions: ['mp4', 'webm', 'mov', 'm4v'] }],
        })
        if (result.canceled || !result.filePaths[0]) return null
        return result.filePaths[0]
      },
      sync: syncService,
    })

    createMainWindow()

    // 调试挂载点：只有带环境变量 SQUIRREL_DEBUG_API=1 启动时才加载调试接口（状态/截图/点击），正常运行不加载
    const debugSync = syncService
    if (process.env.SQUIRREL_DEBUG_API === '1' && debugSync) {
      void import('./debug-bridge').then((m) => m.startDebugBridge({ service, sync: debugSync }))
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('before-quit', () => {
    syncService?.stop()
    void apiServer?.close()
  })
}
