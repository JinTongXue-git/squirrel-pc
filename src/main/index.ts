import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, net, protocol, session } from 'electron'
import { startApiServer, type ApiServer } from './api'
import { registerIpc } from './ipc'
import { VaultService } from './service'
import { Store } from './store'
import { SyncService } from './sync'
import { createMainWindow } from './window'

// 自定义协议：把用户显式选择的本地视频文件喂给渲染进程 <video> 播放。
// 只开 stream 权限，不开 supportFetchAPI / bypassCSP，配合白名单与 CSP 收紧攻击面。
protocol.registerSchemesAsPrivileged([
  { scheme: 'nima-video', privileges: { stream: true } },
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
let closeDebugBridge: (() => void) | null = null

const allowedVideoPaths = new Set<string>()
function videoKey(p: string): string {
  const abs = resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}
function allowVideoPath(p: string): void {
  if (p && typeof p === 'string') allowedVideoPaths.add(videoKey(p))
}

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
    // 密码管理器不需要摄像头、麦克风、定位、通知等权限，默认全部拒绝
    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)

    protocol.handle('nima-video', (request) => {
      try {
        const rawPath = new URL(request.url).searchParams.get('path')
        if (!rawPath || typeof rawPath !== 'string') return new Response('missing path', { status: 400 })
        // 仅允许白名单内（设置持久化的背景视频或用户通过文件选择器显式选择的文件）且扩展名为视频的路径
        if (!allowedVideoPaths.has(videoKey(rawPath)) || !/\.(mp4|webm|mov|m4v)$/i.test(rawPath)) {
          return new Response('forbidden', { status: 403 })
        }
        const abs = resolve(rawPath)
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return new Response('not found', { status: 404 })
        return net.fetch(pathToFileURL(abs).toString())
      } catch (err) {
        return new Response(String(err), { status: 500 })
      }
    })

    const store = new Store(app.getPath('userData'))
    store.init()
    const service = new VaultService(store)
    const savedVideo = service.getSettings().videoPath
    if (savedVideo) allowVideoPath(savedVideo)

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
        allowVideoPath(result.filePaths[0])
        return result.filePaths[0]
      },
      sync: syncService,
    })

    createMainWindow()

    // 调试挂载点：只有带环境变量 SQUIRREL_DEBUG_API=1 启动时才加载调试接口，正常运行不加载
    const debugSync = syncService
    if (process.env.SQUIRREL_DEBUG_API === '1' && debugSync) {
      void import('./debug-bridge').then((m) => {
        const bridge = m.startDebugBridge({ service, sync: debugSync }) as unknown as { close?: () => void } | undefined
        if (bridge && typeof bridge.close === 'function') closeDebugBridge = bridge.close
      })
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('before-quit', () => {
    try {
      closeDebugBridge?.()
    } catch {
      // 忽略关闭异常
    }
    syncService?.stop()
    void apiServer?.close()
  })
}
