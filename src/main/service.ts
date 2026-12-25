import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  CATEGORY_COLORS,
  type Category,
  type Entry,
  type EntryInput,
  type EntryPatch,
  type EntrySnapshot,
  type EntryVersion,
  type Settings,
  VAULT_COLORS,
  type VaultData,
  type VaultMeta,
  type VaultSnapshot,
  type VersionSource,
  type VersionsData,
} from '../shared/types'
import { DEFAULT_SETTINGS, type Store } from './store'
import { mergeVaultData, validatePackage, type MergeSummary } from './merge'

export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

const vaultName = z.string().trim().min(1, '名称不能为空').max(20, '名称最多 20 字')
const categoryName = z.string().trim().min(1, '名称不能为空').max(30, '名称最多 30 字')
const entryTitle = z.string().trim().min(1, '标题不能为空').max(60, '标题最多 60 字')
const optionalText = z.string().max(2000, '内容过长').optional()

const avatarField = z.string().max(60_000, '头像数据过大').optional()

const entryInputSchema = z.object({
  categoryId: z.string().min(1),
  title: entryTitle,
  account: optionalText,
  password: z.string().max(500).optional(),
  secondaryPassword: z.string().max(500).nullable().optional(),
  url: optionalText,
  note: z.string().max(5000).optional(),
  avatar: avatarField,
})

const entryPatchSchema = z.object({
  categoryId: z.string().min(1).optional(),
  title: entryTitle.optional(),
  account: optionalText,
  password: z.string().max(500).optional(),
  secondaryPassword: z.string().max(500).nullable().optional(),
  url: optionalText,
  note: z.string().max(5000).optional(),
  avatar: avatarField,
})

const MAX_AVATAR_CHARS = 60_000

/** 头像只接受内置 logo:<key> 或压缩后的 data:image/(webp|jpeg|png);base64,...，并限制体积防止把未压缩原图塞进库 */
export function normalizeAvatar(raw: string | undefined): string {
  const v = (raw ?? '').trim()
  if (!v) return ''
  if (v.length > MAX_AVATAR_CHARS) {
    throw new AppError('invalid_args', '头像数据过大：请先使用头像处理接口裁剪并极限压缩（目标 ≤12KB）')
  }
  if (/^logo:[a-z0-9_-]{1,32}$/i.test(v)) return v
  if (/^data:image\/(webp|jpeg|jpg|png);base64,[A-Za-z0-9+/=]+$/.test(v)) {
    const approxBytes = Math.floor(((v.length - v.indexOf(',') - 1) * 3) / 4)
    if (approxBytes > 24 * 1024) {
      throw new AppError('invalid_args', `头像图片过大（约 ${Math.round(approxBytes / 1024)}KB）：请先用头像处理接口压缩到 12KB 以内`)
    }
    return v
  }
  throw new AppError('invalid_args', '头像格式不合法：仅支持内置 logo:<key> 或压缩后的 data:image/...')
}

/** 合并远端包时使用：非法头像静默忽略为 ''，不让恶意字段污染或中断同步 */
export function safeAvatar(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    return normalizeAvatar(raw)
  } catch {
    return ''
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    const first = result.error.issues[0]
    throw new AppError('invalid_args', first ? `${first.path.join('.') || '参数'}：${first.message}` : '参数不合法')
  }
  return result.data
}

function normalizeUrl(raw: string | undefined): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  // 带非 http(s) 协议头时直接拒绝（包括 javascript:、intent:、file: 等无 // 的危险 scheme）
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:\/\//i.test(value)) {
    throw new AppError('invalid_args', `官网地址不合法：${raw}`)
  }
  const withProto = /^https?:\/\//i.test(value) ? value : `https://${value}`
  try {
    const u = new URL(withProto)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol')
    return withProto
  } catch {
    throw new AppError('invalid_args', `官网地址不合法：${raw}`)
  }
}

function normalizeSecondary(value: string | null | undefined, fallback: string | null): string | null {
  if (value === undefined) return fallback
  if (value === null) return null
  const v = value.trim()
  return v ? v : null
}

const CONTENT_FIELDS = ['title', 'account', 'url', 'password', 'secondaryPassword', 'note', 'avatar'] as const

function snapshotOf(entry: EntrySnapshot): EntrySnapshot {
  return {
    title: entry.title,
    account: entry.account,
    url: entry.url,
    password: entry.password,
    secondaryPassword: entry.secondaryPassword,
    note: entry.note,
    avatar: entry.avatar ?? '',
  }
}

export interface BatchItemResult {
  index: number
  status: 'created' | 'updated' | 'duplicate' | 'failed'
  id?: string
  title?: string
  error?: string
}

export class VaultService {
  constructor(private readonly store: Store) {}

  /* ================= 设置 ================= */

  getSettings(): Settings {
    const saved = this.store.readJson<Partial<Settings>>(this.store.settingsFile, {})
    return { ...DEFAULT_SETTINGS, ...saved }
  }

  saveSettings(patch: Partial<Settings>): Settings {
    const next: Settings = { ...this.getSettings(), ...patch }
    if (!['aurora', 'flow', 'nebula', 'video'].includes(next.background)) {
      throw new AppError('invalid_args', '背景模式不合法')
    }
    this.store.writeJson(this.store.settingsFile, next)
    return next
  }

  /* ================= 保险库 ================= */

  listVaults(): VaultMeta[] {
    return this.store.readJson<VaultMeta[]>(this.store.vaultsFile, [])
  }

  private writeVaults(vaults: VaultMeta[]): void {
    this.store.writeJson(this.store.vaultsFile, vaults)
  }

  getVaultMeta(vaultId: string): VaultMeta {
    const meta = this.listVaults().find((v) => v.id === vaultId)
    if (!meta) throw new AppError('not_found', '保险库不存在', 404)
    return meta
  }

  private touchVault(vaultId: string): void {
    const vaults = this.listVaults()
    const meta = vaults.find((v) => v.id === vaultId)
    if (meta) {
      meta.updatedAt = Date.now()
      this.writeVaults(vaults)
    }
  }

  createVault(input: { name: string; color?: string; avatar?: string }): VaultMeta {
    const name = parse(vaultName, input?.name)
    const vaults = this.listVaults()
    const now = Date.now()
    const meta: VaultMeta = {
      id: `vault_${randomUUID()}`,
      name,
      color: input?.color || VAULT_COLORS[vaults.length % VAULT_COLORS.length],
      createdAt: now,
      updatedAt: now,
      avatar: normalizeAvatar(input?.avatar),
    }
    vaults.push(meta)
    this.writeVaults(vaults)
    this.store.writeJson(this.store.vaultFile(meta.id), { categories: [], entries: [] } satisfies VaultData)
    this.store.writeJson(this.store.versionsFile(meta.id), {} satisfies VersionsData)
    return meta
  }

  updateVault(id: string, patch: { name?: string; color?: string; avatar?: string }): VaultMeta {
    const vaults = this.listVaults()
    const meta = vaults.find((v) => v.id === id)
    if (!meta) throw new AppError('not_found', '保险库不存在', 404)
    if (patch?.name !== undefined) meta.name = parse(vaultName, patch.name)
    if (patch?.color) meta.color = patch.color
    if (patch?.avatar !== undefined) meta.avatar = normalizeAvatar(patch.avatar)
    meta.updatedAt = Date.now()
    this.writeVaults(vaults)
    return meta
  }

  deleteVault(id: string): void {
    const vaults = this.listVaults()
    if (!vaults.some((v) => v.id === id)) throw new AppError('not_found', '保险库不存在', 404)
    this.writeVaults(vaults.filter((v) => v.id !== id))
    this.store.removeVaultDir(id)
  }

  getVault(vaultId: string): VaultSnapshot {
    const meta = this.getVaultMeta(vaultId)
    return { meta, data: this.readData(vaultId), versions: this.readVersions(vaultId) }
  }

  /* ================= 读写底层 ================= */

  private readData(vaultId: string): VaultData {
    const data = this.store.readJson<VaultData>(this.store.vaultFile(vaultId), { categories: [], entries: [] })
    return { categories: data.categories ?? [], entries: data.entries ?? [] }
  }

  private writeData(vaultId: string, data: VaultData): void {
    this.store.backup(vaultId, this.store.vaultFile(vaultId))
    this.store.writeJson(this.store.vaultFile(vaultId), data)
  }

  private readVersions(vaultId: string): VersionsData {
    return this.store.readJson<VersionsData>(this.store.versionsFile(vaultId), {})
  }

  private writeVersions(vaultId: string, versions: VersionsData): void {
    this.store.backup(vaultId, this.store.versionsFile(vaultId))
    this.store.writeJson(this.store.versionsFile(vaultId), versions)
  }

  /* ================= 分类 ================= */

  listCategories(vaultId: string): Category[] {
    this.getVaultMeta(vaultId)
    return this.readData(vaultId)
      .categories.filter((c) => !c.deletedAt)
      .sort((a, b) => a.sortOrder - b.sortOrder)
  }

  createCategory(vaultId: string, input: { name: string; sortOrder?: number }): Category {
    const name = parse(categoryName, input?.name)
    const data = this.readData(vaultId)
    const exists = data.categories.some((c) => !c.deletedAt && c.name.toLowerCase() === name.toLowerCase())
    if (exists) throw new AppError('category_exists', `分类「${name}」已存在`, 409)
    const now = Date.now()
    const maxOrder = data.categories.reduce((max, c) => Math.max(max, c.sortOrder), 0)
    const category: Category = {
      id: `cat_${randomUUID()}`,
      name,
      sortOrder: input?.sortOrder ?? maxOrder + 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    }
    data.categories.push(category)
    this.writeData(vaultId, data)
    this.touchVault(vaultId)
    return category
  }

  updateCategory(vaultId: string, id: string, patch: { name?: string; sortOrder?: number }): Category {
    const data = this.readData(vaultId)
    const category = data.categories.find((c) => c.id === id && !c.deletedAt)
    if (!category) throw new AppError('not_found', '分类不存在', 404)
    if (patch?.name !== undefined) {
      const name = parse(categoryName, patch.name)
      const dup = data.categories.some(
        (c) => !c.deletedAt && c.id !== id && c.name.toLowerCase() === name.toLowerCase(),
      )
      if (dup) throw new AppError('category_exists', `分类「${name}」已存在`, 409)
      category.name = name
    }
    if (patch?.sortOrder !== undefined) category.sortOrder = patch.sortOrder
    category.updatedAt = Date.now()
    this.writeData(vaultId, data)
    this.touchVault(vaultId)
    return category
  }

  deleteCategory(vaultId: string, id: string, opts: { moveEntriesTo?: string; withEntries?: boolean } = {}): void {
    const data = this.readData(vaultId)
    const category = data.categories.find((c) => c.id === id && !c.deletedAt)
    if (!category) throw new AppError('not_found', '分类不存在', 404)
    const now = Date.now()
    const entries = data.entries.filter((e) => e.categoryId === id && !e.deletedAt)
    if (entries.length > 0) {
      if (opts.moveEntriesTo) {
        const target = data.categories.find((c) => c.id === opts.moveEntriesTo && !c.deletedAt && c.id !== id)
        if (!target) throw new AppError('not_found', '目标分类不存在', 404)
        for (const e of entries) {
          e.categoryId = target.id
          e.updatedAt = now
        }
      } else if (opts.withEntries) {
        for (const e of entries) {
          e.deletedAt = now
          e.updatedAt = now
        }
      } else {
        throw new AppError('category_not_empty', '分类下还有密码项，请指定 moveEntriesTo 或 withEntries', 409)
      }
    }
    category.deletedAt = now
    category.updatedAt = now
    this.writeData(vaultId, data)
    this.touchVault(vaultId)
  }

  /* ================= 密码项 ================= */

  listEntries(vaultId: string, opts: { categoryId?: string; query?: string } = {}): Entry[] {
    this.getVaultMeta(vaultId)
    let list = this.readData(vaultId).entries.filter((e) => !e.deletedAt)
    if (opts.categoryId) list = list.filter((e) => e.categoryId === opts.categoryId)
    const q = (opts.query ?? '').trim().toLowerCase()
    if (q) {
      list = list.filter((e) => `${e.title} ${e.account} ${e.url}`.toLowerCase().includes(q))
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  getEntry(vaultId: string, entryId: string): Entry {
    const entry = this.readData(vaultId).entries.find((e) => e.id === entryId)
    if (!entry) throw new AppError('not_found', '密码项不存在', 404)
    return entry
  }

  private appendVersion(
    versions: VersionsData,
    entryId: string,
    source: VersionSource,
    snapshot: EntrySnapshot,
    changedFields: string[],
    now: number,
  ): EntryVersion {
    const chain = versions[entryId] ?? []
    const last = chain[chain.length - 1]
    const node: EntryVersion = {
      id: `ver_${randomUUID()}`,
      entryId,
      seq: last ? last.seq + 1 : 1,
      prevId: last ? last.id : null,
      nextId: null,
      createdAt: now,
      source,
      changedFields,
      snapshot,
    }
    if (last) last.nextId = node.id
    chain.push(node)
    versions[entryId] = chain
    return node
  }

  createEntry(vaultId: string, input: EntryInput, source: VersionSource = 'manual'): Entry {
    const parsed = parse(entryInputSchema, input)
    const data = this.readData(vaultId)
    const category = data.categories.find((c) => c.id === parsed.categoryId && !c.deletedAt)
    if (!category) throw new AppError('not_found', '所属分类不存在', 404)
    const now = Date.now()
    const versions = this.readVersions(vaultId)
    const entryId = `ent_${randomUUID()}`
    const snapshot: EntrySnapshot = {
      title: parsed.title,
      account: (parsed.account ?? '').trim(),
      url: normalizeUrl(parsed.url),
      password: parsed.password ?? '',
      secondaryPassword: normalizeSecondary(parsed.secondaryPassword, null),
      note: parsed.note ?? '',
      avatar: normalizeAvatar(parsed.avatar),
    }
    const node = this.appendVersion(versions, entryId, source === 'manual' ? 'create' : source, snapshot, [], now)
    const entry: Entry = {
      id: entryId,
      categoryId: parsed.categoryId,
      ...snapshot,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      currentVersionId: node.id,
    }
    data.entries.push(entry)
    this.writeData(vaultId, data)
    this.writeVersions(vaultId, versions)
    this.touchVault(vaultId)
    return entry
  }

  updateEntry(vaultId: string, entryId: string, patch: EntryPatch, source: VersionSource = 'manual'): Entry {
    const parsed = parse(entryPatchSchema, patch)
    const data = this.readData(vaultId)
    const entry = data.entries.find((e) => e.id === entryId && !e.deletedAt)
    if (!entry) throw new AppError('not_found', '密码项不存在', 404)

    const before = snapshotOf(entry)
    if (parsed.categoryId !== undefined) {
      const category = data.categories.find((c) => c.id === parsed.categoryId && !c.deletedAt)
      if (!category) throw new AppError('not_found', '所属分类不存在', 404)
      entry.categoryId = parsed.categoryId
    }
    if (parsed.title !== undefined) entry.title = parsed.title
    if (parsed.account !== undefined) entry.account = parsed.account.trim()
    if (parsed.url !== undefined) entry.url = normalizeUrl(parsed.url)
    if (parsed.password !== undefined) entry.password = parsed.password
    if (parsed.secondaryPassword !== undefined) entry.secondaryPassword = normalizeSecondary(parsed.secondaryPassword, entry.secondaryPassword)
    if (parsed.note !== undefined) entry.note = parsed.note
    if (parsed.avatar !== undefined) entry.avatar = normalizeAvatar(parsed.avatar)

    const after = snapshotOf(entry)
    const changedFields = CONTENT_FIELDS.filter((f) => before[f] !== after[f])
    if (changedFields.length === 0) return entry

    const now = Date.now()
    const versions = this.readVersions(vaultId)
    const node = this.appendVersion(versions, entryId, source, after, changedFields, now)
    entry.updatedAt = now
    entry.currentVersionId = node.id
    this.writeData(vaultId, data)
    this.writeVersions(vaultId, versions)
    this.touchVault(vaultId)
    return entry
  }

  deleteEntry(vaultId: string, entryId: string): void {
    const data = this.readData(vaultId)
    const entry = data.entries.find((e) => e.id === entryId && !e.deletedAt)
    if (!entry) throw new AppError('not_found', '密码项不存在', 404)
    const now = Date.now()
    entry.deletedAt = now
    entry.updatedAt = now
    this.writeData(vaultId, data)
    this.touchVault(vaultId)
  }

  batchCreateEntries(
    vaultId: string,
    items: EntryInput[],
    onDuplicate: 'skip' | 'overwrite' | 'create' = 'skip',
  ): BatchItemResult[] {
    if (!Array.isArray(items)) throw new AppError('invalid_args', 'items 必须是数组')
    const results: BatchItemResult[] = []
    items.forEach((item, index) => {
      try {
        const data = this.readData(vaultId)
        const dup = data.entries.find(
          (e) =>
            !e.deletedAt &&
            e.categoryId === item.categoryId &&
            e.title.toLowerCase() === (item.title ?? '').trim().toLowerCase() &&
            e.account.toLowerCase() === (item.account ?? '').trim().toLowerCase(),
        )
        if (dup && onDuplicate === 'skip') {
          results.push({ index, status: 'duplicate', id: dup.id, title: dup.title })
          return
        }
        if (dup && onDuplicate === 'overwrite') {
          const updated = this.updateEntry(
            vaultId,
            dup.id,
            {
              title: item.title,
              account: item.account,
              password: item.password,
              secondaryPassword: item.secondaryPassword,
              url: item.url,
              note: item.note,
            },
            'api',
          )
          results.push({ index, status: 'updated', id: updated.id, title: updated.title })
          return
        }
        const created = this.createEntry(vaultId, item, 'api')
        results.push({ index, status: 'created', id: created.id, title: created.title })
      } catch (err) {
        results.push({
          index,
          status: 'failed',
          title: typeof item?.title === 'string' ? item.title : undefined,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })
    return results
  }

  /* ================= 版本链 ================= */

  listVersions(vaultId: string, entryId: string): EntryVersion[] {
    this.getEntry(vaultId, entryId)
    return this.readVersions(vaultId)[entryId] ?? []
  }

  restoreVersion(vaultId: string, entryId: string, versionId: string): Entry {
    const data = this.readData(vaultId)
    const entry = data.entries.find((e) => e.id === entryId && !e.deletedAt)
    if (!entry) throw new AppError('not_found', '密码项不存在', 404)
    const versions = this.readVersions(vaultId)
    const chain = versions[entryId] ?? []
    const target = chain.find((v) => v.id === versionId)
    if (!target) throw new AppError('not_found', '版本不存在', 404)

    const before = snapshotOf(entry)
    const snap = target.snapshot
    entry.title = snap.title
    entry.account = snap.account
    entry.url = snap.url
    entry.password = snap.password
    entry.secondaryPassword = snap.secondaryPassword
    entry.note = snap.note
    entry.avatar = safeAvatar(snap.avatar)
    const after = snapshotOf(entry)
    const changedFields = CONTENT_FIELDS.filter((f) => before[f] !== after[f])
    const now = Date.now()
    const node = this.appendVersion(versions, entryId, 'rollback', after, changedFields, now)
    entry.updatedAt = now
    entry.currentVersionId = node.id
    this.writeData(vaultId, data)
    this.writeVersions(vaultId, versions)
    this.touchVault(vaultId)
    return entry
  }

  audit(line: Record<string, unknown>): void {
    this.store.appendAudit(line)
  }

  /* ================= 导出 ================= */

  exportVault(vaultId: string) {
    const snapshot = this.getVault(vaultId)
    return {
      format: 'squirrel-vault-export',
      version: 3,
      exportedAt: Date.now(),
      vault: { id: snapshot.meta.id, name: snapshot.meta.name, color: snapshot.meta.color, avatar: snapshot.meta.avatar ?? '' },
      categories: snapshot.data.categories,
      entries: snapshot.data.entries,
      versions: snapshot.versions,
    }
  }

  /** 导入（合并）对方发来的导出包：按保险库 id 找本地库，没有就按包里的信息新建；返回目标保险库 id 与合并统计 */
  importVaultPackage(pkg: unknown): { vaultId: string; summary: MergeSummary } {
    const checked = validatePackage(pkg)
    let meta = this.listVaults().find((v) => v.id === checked.vault.id)
    if (!meta) {
      const now = Date.now()
      const name = String(checked.vault.name ?? '').trim().slice(0, 20) || '来自手机的保险库'
      const rawColor = String(checked.vault.color ?? '')
      meta = {
        id: checked.vault.id,
        name,
        color: rawColor.includes('linear-gradient') ? rawColor : VAULT_COLORS[this.listVaults().length % VAULT_COLORS.length],
        createdAt: now,
        updatedAt: now,
        avatar: safeAvatar(checked.vault.avatar),
      }
      const vaults = this.listVaults()
      vaults.push(meta)
      this.writeVaults(vaults)
      this.store.writeJson(this.store.vaultFile(meta.id), { categories: [], entries: [] } satisfies VaultData)
      this.store.writeJson(this.store.versionsFile(meta.id), {} satisfies VersionsData)
    } else {
      const current = meta
      const incomingAvatar = safeAvatar(checked.vault.avatar)
      if (incomingAvatar && incomingAvatar !== current.avatar) {
        const updatedMeta: VaultMeta = { ...current, avatar: incomingAvatar }
        meta = updatedMeta
        const vaults = this.listVaults().map((v) => (v.id === updatedMeta.id ? updatedMeta : v))
        this.writeVaults(vaults)
      }
    }

    const localData = this.readData(meta.id)
    const localVersions = this.readVersions(meta.id)
    const merged = mergeVaultData(localData, localVersions, checked)
    this.writeData(meta.id, merged.data)
    this.writeVersions(meta.id, merged.versions)
    this.touchVault(meta.id)
    return { vaultId: meta.id, summary: merged.summary }
  }
}
