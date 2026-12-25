export type VersionSource = 'create' | 'manual' | 'api' | 'import' | 'sync' | 'rollback'

export type BackgroundMode = 'aurora' | 'flow' | 'nebula' | 'video'

export interface VaultMeta {
  id: string
  name: string
  color: string
  createdAt: number
  updatedAt: number
  /** 内置 Logo 为 "logo:<key>"，上传头像为极限压缩后的 "data:image/..." */
  avatar?: string
  /** 运行时附加的未删除密码项数量（仅 listVaultSummaries 返回，不写入 vaults.json） */
  entryCount?: number
}

export interface Category {
  id: string
  name: string
  sortOrder: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface EntrySnapshot {
  title: string
  account: string
  url: string
  password: string
  secondaryPassword: string | null
  note: string
  avatar?: string
}

export interface Entry extends EntrySnapshot {
  id: string
  categoryId: string
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  currentVersionId: string
}

export interface EntryVersion {
  id: string
  entryId: string
  seq: number
  prevId: string | null
  nextId: string | null
  createdAt: number
  source: VersionSource
  changedFields: string[]
  snapshot: EntrySnapshot
}

export interface VaultData {
  categories: Category[]
  entries: Entry[]
}

export type VersionsData = Record<string, EntryVersion[]>

export interface Settings {
  background: BackgroundMode
  videoPath: string
  entryPassword: string
  autoStart: boolean
}

export interface EntryInput {
  categoryId: string
  title: string
  account?: string
  password?: string
  secondaryPassword?: string | null
  url?: string
  note?: string
  avatar?: string
}

export interface EntryPatch {
  categoryId?: string
  title?: string
  account?: string
  password?: string
  secondaryPassword?: string | null
  url?: string
  note?: string
  avatar?: string
}

export interface AvatarProcessInput {
  /** 原始图片字节的 base64（纯内存处理，不落盘） */
  imageBase64?: string
  /** 内置 Logo key（如 squirrel、wechat、qq）；传了 logo 则直接使用 logo:<key>，不做图片压缩 */
  logo?: string
  /** 裁剪框左上角相对短边归一化坐标（与手机端一致），不传则居中 */
  cropX?: number
  cropY?: number
  /** 裁剪框边长相对短边的比例（0.05~1），不传默认 1 */
  cropSize?: number
  /** 可选：处理完直接写入哪个头像 */
  target?: 'entry' | 'vault'
  vaultId?: string
  entryId?: string
  /** 通用 id 参数（target=vault 时为 vaultId，target=entry 时为 entryId），API 里与 id 对应 */
  idHint?: string
  /** 可选：直接处理磁盘上的某个原始图片文件路径（仅配合 replaceOriginalFile=true 使用） */
  sourceFilePath?: string
  /** 设为 true 时：先把压缩结果写成 .compressed.jpg 文件并校验非空，再删除原始大图文件 */
  replaceOriginalFile?: boolean
}

export interface AvatarProcessResult {
  ok: boolean
  message?: string
  mode: 'builtin_logo' | 'image_compress_replace' | 'image_compress_only'
  target?: string
  id?: string
  avatar?: string
  dataUri?: string
  mimeType?: string
  width?: number
  height?: number
  sourceBytes?: number
  compressedBytes?: number
  savedPercent?: number
  cropLeftPx?: number
  cropTopPx?: number
  cropSizePx?: number
  /** 原图仅在内存处理，不写磁盘副本 */
  originalWrittenToDisk?: boolean
  originalFileSize?: number
  originalFileDeleted?: boolean
  originalFileStillExists?: boolean
  compressedFilePath?: string
}

export interface VaultSnapshot {
  meta: VaultMeta
  data: VaultData
  versions: VersionsData
  /** 发生自动数据恢复时的一次性提示文案 */
  notice?: string
}

export interface ApiInfo {
  port: number
  url: string
  running: boolean
}

/* ================= 附近设备与同步 ================= */

export type SyncAction = 'send' | 'receive' | 'sync'

export type SyncPhase =
  | 'connecting'
  | 'waiting-peer'
  | 'incoming'
  | 'connected'
  | 'transferring'
  | 'done'
  | 'error'

export interface SyncDeviceInfo {
  deviceId: string
  deviceName: string
  platform: 'pc' | 'android'
  model: string
  version: string
  port: number
  via: 'wifi' | 'usb'
  host: string
  lastSeen: number
  /** 同一物理设备合并去重后被收拢的其它连接标识（例如 WiFi deviceId） */
  altDeviceIds?: string[]
  /** 该设备同时也在 WiFi 上可见 */
  alsoOnWifi?: boolean
}

export interface SyncPeerView {
  deviceId: string
  deviceName: string
  platform: string
  model: string
  via: string
}

export interface SyncSummary {
  added: number
  updated: number
  categories: number
}

export interface SyncSessionView {
  role: 'initiator' | 'responder'
  phase: SyncPhase
  peer: SyncPeerView
  pairCode: string
  summary?: SyncSummary
  message?: string
}

export interface SyncState {
  devices: SyncDeviceInfo[]
  session: SyncSessionView | null
}

export interface SyncResult {
  ok: boolean
  message?: string
}

export const VAULT_COLORS = [
  'linear-gradient(150deg,#5aa0ff,#2f6bff 58%,#5b4bff)',
  'linear-gradient(140deg,#818cf8,#6366f1)',
  'linear-gradient(140deg,#34d399,#0d9488)',
  'linear-gradient(140deg,#fb923c,#ea580c)',
  'linear-gradient(140deg,#fb7185,#e11d48)',
  'linear-gradient(140deg,#a78bfa,#7c3aed)',
]

export const CATEGORY_ICONS = ['gamepad', 'mail', 'briefcase', 'card', 'bag', 'chat'] as const

export const CATEGORY_COLORS = [
  'linear-gradient(140deg,#5aa0ff,#2f6bff)',
  'linear-gradient(140deg,#34d399,#0d9488)',
  'linear-gradient(140deg,#818cf8,#6366f1)',
  'linear-gradient(140deg,#fb7185,#e11d48)',
  'linear-gradient(140deg,#fb923c,#ea580c)',
  'linear-gradient(140deg,#f472b6,#db2777)',
]

/** 窗口 → 主进程 的接口（由 preload 暴露为 window.nima） */
export interface NimaApi {
  listVaults(): Promise<VaultMeta[]>
  createVault(input: { name: string; color?: string; avatar?: string }): Promise<VaultMeta>
  updateVault(id: string, patch: { name?: string; color?: string; avatar?: string }): Promise<VaultMeta>
  deleteVault(id: string): Promise<void>

  getVault(vaultId: string): Promise<VaultSnapshot>
  createCategory(vaultId: string, input: { name: string; sortOrder?: number }): Promise<Category>
  updateCategory(vaultId: string, id: string, patch: { name?: string; sortOrder?: number }): Promise<Category>
  deleteCategory(vaultId: string, id: string, opts: { moveEntriesTo?: string; withEntries?: boolean }): Promise<void>

  createEntry(vaultId: string, input: EntryInput): Promise<Entry>
  updateEntry(vaultId: string, id: string, patch: EntryPatch): Promise<Entry>
  deleteEntry(vaultId: string, id: string): Promise<void>
  listTrash(vaultId: string): Promise<Entry[]>
  restoreTrashEntry(vaultId: string, entryId: string): Promise<Entry>
  purgeTrashEntry(vaultId: string, entryId: string): Promise<void>
  emptyTrash(vaultId: string): Promise<number>
  restoreVersion(vaultId: string, entryId: string, versionId: string): Promise<Entry>

  getSettings(): Promise<Settings>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  pickVideo(): Promise<string | null>
  getApiInfo(): Promise<ApiInfo>

  /* 头像、外链与剪贴板 */
  processAvatar(input: AvatarProcessInput): Promise<AvatarProcessResult>
  openExternal(url: string): Promise<{ ok: boolean; message?: string }>
  clipboardWrite(text: string, autoClearMs?: number): Promise<boolean>
  clipboardRead(): Promise<string>

  /* 附近设备与同步 */
  getSyncState(): Promise<SyncState>
  syncConnect(deviceId: string): Promise<SyncResult>
  syncAccept(): Promise<SyncResult>
  syncReject(): Promise<SyncResult>
  syncAction(action: SyncAction, vaultId?: string): Promise<SyncResult>
  syncCancel(): Promise<SyncResult>
  syncRescan(): Promise<void>
  onSyncState(callback: (state: SyncState) => void): () => void

  winMinimize(): void
  winToggleMaximize(): void
  winClose(): void

  onChanged(callback: () => void): () => void
}
