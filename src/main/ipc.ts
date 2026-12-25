import { app, BrowserWindow, ipcMain } from 'electron'
import type { ApiInfo, EntryInput, EntryPatch, Settings, SyncAction } from '../shared/types'
import type { VaultService } from './service'
import type { SyncService } from './sync'
import { toggleMaximize } from './window'

export interface IpcDeps {
  getApiInfo: () => ApiInfo
  broadcastChanged: () => void
  pickVideo: () => Promise<string | null>
  sync: SyncService
}

export function registerIpc(service: VaultService, deps: IpcDeps): void {
  const handle = (channel: string, fn: (...args: never[]) => unknown, mutate = false) => {
    ipcMain.handle(channel, async (_event, ...args: unknown[]) => {
      const result = await fn(...(args as never[]))
      if (mutate) deps.broadcastChanged()
      return result
    })
  }

  /* 保险库 */
  handle('vaults:list', () => service.listVaults())
  handle('vaults:create', (input: { name: string; color?: string }) => service.createVault(input), true)
  handle('vaults:update', (id: string, patch: { name?: string; color?: string }) => service.updateVault(id, patch), true)
  handle('vaults:delete', (id: string) => service.deleteVault(id), true)

  /* 保险库内容 */
  handle('vault:get', (vaultId: string) => service.getVault(vaultId))
  handle('category:create', (vaultId: string, input: { name: string }) => service.createCategory(vaultId, input), true)
  handle('category:update', (vaultId: string, id: string, patch: { name?: string; sortOrder?: number }) => service.updateCategory(vaultId, id, patch), true)
  handle(
    'category:delete',
    (vaultId: string, id: string, opts: { moveEntriesTo?: string; withEntries?: boolean }) => service.deleteCategory(vaultId, id, opts),
    true,
  )

  handle('entry:create', (vaultId: string, input: EntryInput) => service.createEntry(vaultId, input, 'manual'), true)
  handle('entry:update', (vaultId: string, id: string, patch: EntryPatch) => service.updateEntry(vaultId, id, patch, 'manual'), true)
  handle('entry:delete', (vaultId: string, id: string) => service.deleteEntry(vaultId, id), true)
  handle('entry:restore-version', (vaultId: string, entryId: string, versionId: string) => service.restoreVersion(vaultId, entryId, versionId), true)

  /* 设置与杂项 */
  handle('settings:get', () => service.getSettings())
  handle('settings:save', (patch: Partial<Settings>) => {
    const next = service.saveSettings(patch)
    try {
      app.setLoginItemSettings({ openAtLogin: next.autoStart })
    } catch {
      // 非打包环境可能不支持，忽略
    }
    return next
  })
  handle('video:pick', () => deps.pickVideo())
  handle('api:info', () => deps.getApiInfo())

  /* 附近设备与同步 */
  handle('sync:state', () => deps.sync.getState())
  handle('sync:connect', (deviceId: string) => deps.sync.connect(deviceId))
  handle('sync:accept', () => deps.sync.acceptPair())
  handle('sync:reject', () => deps.sync.rejectPair())
  handle('sync:action', (action: SyncAction, vaultId?: string) => deps.sync.chooseAction(action, vaultId))
  handle('sync:cancel', () => deps.sync.cancel())
  handle('sync:rescan', () => deps.sync.rescan())

  /* 窗口控制 */
  ipcMain.on('win:minimize', (event) => BrowserWindow.fromWebContents(event.sender)?.minimize())
  ipcMain.on('win:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) toggleMaximize(win)
  })
  ipcMain.on('win:close', (event) => BrowserWindow.fromWebContents(event.sender)?.close())
}
