import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import type { ApiInfo, AvatarProcessInput, EntryInput, EntryPatch, Settings, SyncAction } from '../shared/types'
import { applyAvatarProcess } from './avatar'
import { readClipboard, writeClipboard } from './clipboard'
import { AppError } from './errors'
import type { VaultService } from './service'
import type { SyncService } from './sync'
import { openExternalSafe, toggleMaximize } from './window'

/** 设置保存与开机自启同步的唯一处理函数（UI 按钮、IPC、内嵌 AI 接口共用同一实现） */
export function saveSettingsWithLoginItem(service: VaultService, patch: Partial<Settings>): Settings {
  const next = service.saveSettings(patch)
  try {
    app.setLoginItemSettings({ openAtLogin: next.autoStart })
  } catch {
    // 非打包环境可能不支持，忽略
  }
  return next
}

export interface IpcDeps {
  getApiInfo: () => ApiInfo
  broadcastChanged: () => void
  pickVideo: () => Promise<string | null>
  sync: SyncService
}

/** 校验 IPC 调用方必须是本应用自己的渲染页面（拒绝 data: / 外部网页 / 跨源 iframe） */
export function isTrustedIpcSenderUrl(url: string | undefined | null): boolean {
  if (!url || typeof url !== 'string') return false
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl && url.startsWith(devUrl)) return true
  if (!url.startsWith('file://')) return false
  try {
    const filePath = path.resolve(fileURLToPath(url))
    const rendererRoot = path.resolve(__dirname, '..', 'renderer')
    const rel = path.relative(rendererRoot, filePath)
    return rel === 'index.html' || (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel))
  } catch {
    return false
  }
}

function assertTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): void {
  const mainUrl = event.sender?.getURL()
  const frameUrl = event.senderFrame?.url || mainUrl
  if (!isTrustedIpcSenderUrl(mainUrl) || !isTrustedIpcSenderUrl(frameUrl)) {
    throw new AppError('forbidden_sender', '拒绝来自非本应用页面的 IPC 调用', 403)
  }
}

export function registerIpc(service: VaultService, deps: IpcDeps): void {
  const handle = (channel: string, fn: (...args: never[]) => unknown, mutate = false) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      assertTrustedSender(event)
      const result = await fn(...(args as never[]))
      if (mutate) deps.broadcastChanged()
      return result
    })
  }

  /* 保险库 */
  handle('vaults:list', () => service.listVaultSummaries())
  handle('vaults:create', (input: { name: string; color?: string; avatar?: string }) => service.createVault(input), true)
  handle('vaults:update', (id: string, patch: { name?: string; color?: string; avatar?: string }) => service.updateVault(id, patch), true)
  handle('vaults:delete', (id: string) => service.deleteVault(id), true)

  /* 保险库内容 */
  handle('vault:get', (vaultId: string) => service.getVault(vaultId))
  handle('category:create', (vaultId: string, input: { name: string; sortOrder?: number }) => service.createCategory(vaultId, input), true)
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

  /* 回收站 */
  handle('trash:list', (vaultId: string) => service.listTrashedEntries(vaultId))
  handle('trash:restore', (vaultId: string, entryId: string) => service.restoreTrashEntry(vaultId, entryId), true)
  handle('trash:purge', (vaultId: string, entryId: string) => service.purgeTrashEntry(vaultId, entryId), true)
  handle('trash:empty', (vaultId: string) => service.emptyTrash(vaultId), true)

  /* 设置与杂项 */
  handle('settings:get', () => service.getSettings())
  handle('settings:save', (patch: Partial<Settings>) => saveSettingsWithLoginItem(service, patch))
  handle('video:pick', () => deps.pickVideo())
  handle('api:info', () => deps.getApiInfo())

  /* 头像裁剪压缩、外链跳转、剪贴板（与调试接口共用同一处理函数） */
  handle(
    'avatar:process',
    (input: AvatarProcessInput) => {
      const result = applyAvatarProcess(service, input)
      service.audit({ ts: Date.now(), source: 'ui', action: 'avatar:process', target: result.target ?? 'none' })
      return result
    },
    true,
  )
  handle('shell:open-external', (url: string) => openExternalSafe(url))
  handle('clipboard:write', (text: string, autoClearMs?: number) => writeClipboard(text, autoClearMs))
  handle('clipboard:read', () => readClipboard())

  /* 附近设备与同步 */
  handle('sync:state', () => deps.sync.getState())
  handle('sync:connect', (deviceId: string) => deps.sync.connect(deviceId))
  handle('sync:accept', () => deps.sync.acceptPair())
  handle('sync:reject', () => deps.sync.rejectPair())
  handle('sync:action', (action: SyncAction, vaultId?: string) => deps.sync.chooseAction(action, vaultId))
  handle('sync:cancel', () => deps.sync.cancel())
  handle('sync:rescan', () => deps.sync.rescan())

  /* 窗口控制（同样校验来源） */
  ipcMain.on('win:minimize', (event) => {
    assertTrustedSender(event)
    BrowserWindow.fromWebContents(event.sender)?.minimize()
  })
  ipcMain.on('win:toggle-maximize', (event) => {
    assertTrustedSender(event)
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) toggleMaximize(win)
  })
  ipcMain.on('win:close', (event) => {
    assertTrustedSender(event)
    BrowserWindow.fromWebContents(event.sender)?.close()
  })
}
