import { contextBridge, ipcRenderer } from 'electron'
import type { AvatarProcessInput } from '../shared/types'

const nima = {
  listVaults: () => ipcRenderer.invoke('vaults:list'),
  createVault: (input: { name: string; color?: string; avatar?: string }) => ipcRenderer.invoke('vaults:create', input),
  updateVault: (id: string, patch: { name?: string; color?: string; avatar?: string }) => ipcRenderer.invoke('vaults:update', id, patch),
  deleteVault: (id: string) => ipcRenderer.invoke('vaults:delete', id),

  getVault: (vaultId: string) => ipcRenderer.invoke('vault:get', vaultId),
  createCategory: (vaultId: string, input: { name: string; sortOrder?: number }) => ipcRenderer.invoke('category:create', vaultId, input),
  updateCategory: (vaultId: string, id: string, patch: { name?: string; sortOrder?: number }) =>
    ipcRenderer.invoke('category:update', vaultId, id, patch),
  deleteCategory: (vaultId: string, id: string, opts: { moveEntriesTo?: string; withEntries?: boolean }) =>
    ipcRenderer.invoke('category:delete', vaultId, id, opts),

  createEntry: (vaultId: string, input: unknown) => ipcRenderer.invoke('entry:create', vaultId, input),
  updateEntry: (vaultId: string, id: string, patch: unknown) => ipcRenderer.invoke('entry:update', vaultId, id, patch),
  deleteEntry: (vaultId: string, id: string) => ipcRenderer.invoke('entry:delete', vaultId, id),
  listTrash: (vaultId: string) => ipcRenderer.invoke('trash:list', vaultId),
  restoreTrashEntry: (vaultId: string, entryId: string) => ipcRenderer.invoke('trash:restore', vaultId, entryId),
  purgeTrashEntry: (vaultId: string, entryId: string) => ipcRenderer.invoke('trash:purge', vaultId, entryId),
  emptyTrash: (vaultId: string) => ipcRenderer.invoke('trash:empty', vaultId),
  restoreVersion: (vaultId: string, entryId: string, versionId: string) =>
    ipcRenderer.invoke('entry:restore-version', vaultId, entryId, versionId),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch: unknown) => ipcRenderer.invoke('settings:save', patch),
  pickVideo: () => ipcRenderer.invoke('video:pick'),
  getApiInfo: () => ipcRenderer.invoke('api:info'),

  processAvatar: (input: AvatarProcessInput) => ipcRenderer.invoke('avatar:process', input),
  openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  clipboardWrite: (text: string, autoClearMs?: number) => ipcRenderer.invoke('clipboard:write', text, autoClearMs),
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),

  getSyncState: () => ipcRenderer.invoke('sync:state'),
  syncConnect: (deviceId: string) => ipcRenderer.invoke('sync:connect', deviceId),
  syncAccept: () => ipcRenderer.invoke('sync:accept'),
  syncReject: () => ipcRenderer.invoke('sync:reject'),
  syncAction: (action: string, vaultId?: string) => ipcRenderer.invoke('sync:action', action, vaultId),
  syncCancel: () => ipcRenderer.invoke('sync:cancel'),
  syncRescan: () => ipcRenderer.invoke('sync:rescan'),
  onSyncState: (callback: (state: unknown) => void) => {
    const listener = (_event: unknown, state: unknown) => callback(state)
    ipcRenderer.on('nima:sync-state', listener)
    return () => {
      ipcRenderer.removeListener('nima:sync-state', listener)
    }
  },

  winMinimize: () => ipcRenderer.send('win:minimize'),
  winToggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  winClose: () => ipcRenderer.send('win:close'),

  onChanged: (callback: () => void) => {
    const listener = () => callback()
    ipcRenderer.on('nima:changed', listener)
    return () => {
      ipcRenderer.removeListener('nima:changed', listener)
    }
  },
}

contextBridge.exposeInMainWorld('nima', nima)
