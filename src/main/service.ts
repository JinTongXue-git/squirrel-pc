import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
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
import {
  ValidationError,
  assertSafeId,
  isSafeId,
  normalizeAvatar as rawNormalizeAvatar,
  normalizeColor,
  normalizeUrl as rawNormalizeUrl,
  safeAvatar,
  safeColor,
  safeUrl,
} from '../shared/validation'
import { AppError } from './errors'
import { DEFAULT_SETTINGS, type Store } from './store'
import { mergeVaultData, validatePackage, type MergeSummary } from './merge'

// 保持原有 import 路径兼容（avatar.ts、测试、ipc 等都从 ./service 引入），并统一抛 AppError
export { AppError, safeAvatar }

function v<T>(fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof ValidationError) throw new AppError(err.code, err.message, err.status)
    throw err
  }
}

export function normalizeAvatar(value: unknown): string {
  return v(() => rawNormalizeAvatar(value as string | undefined | null))
}

export function normalizeUrl(value: unknown): string {
  return v(() => rawNormalizeUrl(value as string | undefined | null))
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

const settingsPatchSchema = z
  .object({
    background: z.enum(['aurora', 'flow', 'nebula', 'video']).optional(),
    videoPath: z.string().max(2000).optional(),
    entryPassword: z.string().max(64, '进入密码最长 64 字符').optional(),
    autoStart: z.boolean().optional(),
  })
  .strict()

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    const first = result.error.issues[0]
    throw new AppError('invalid_args', first ? `${first.path.join('.') || '参数'}：${first.message}` : '参数不合法')
  }
  return result.data
}

function finiteSortOrder(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AppError('invalid_args', 'sortOrder 必须是有限数字')
  }
  return value
}

function strOr(value: unknown, fallback = '', max = 5000): string {
  return typeof value === 'string' ? value.slice(0, max) : fallback
}

function tsOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function normalizeSecondary(value: string | null | undefined, fallback: string | null): string | null {
  if (value === undefined) return fallback
  if (value === null) return null
  const s = value.trim()
  return s ? s : null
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

/** 清洗从磁盘读出的本地数据结构，确保即使磁盘 JSON 字段异常也不会把 React UI 弄崩溃 */
function sanitizeDiskSnapshot(raw: unknown): EntrySnapshot {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<EntrySnapshot>
  return {
    title: strOr(s.title, '未命名', 60) || '未命名',
    account: strOr(s.account, '', 2000),
    url: safeUrl(s.url),
    password: strOr(s.password, '', 500),
    secondaryPassword: typeof s.secondaryPassword === 'string' && s.secondaryPassword.trim() ? s.secondaryPassword.slice(0, 500) : null,
    note: strOr(s.note, '', 5000),
    avatar: safeAvatar(s.avatar),
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

export interface BatchItemResult {
  index: number
  status: 'created' | 'updated' | 'duplicate' | 'failed'
  id?: string
  title?: string
  error?: string
}

export class VaultService {
  private readonly lastGoodData = new Map<string, VaultData>()
  private readonly lastGoodVersions = new Map<string, VersionsData>()
  private readonly recoveryNotices = new Map<string, string>()

  constructor(private readonly store: Store) {}

  /* ================= 设置 ================= */

  getSettings(): Settings {
    const saved = this.store.readJson<unknown>(this.store.settingsFile, {})
    if (!isPlainObject(saved)) return { ...DEFAULT_SETTINGS }
    const base = { ...DEFAULT_SETTINGS }
    if (typeof saved.background === 'string' && ['aurora', 'flow', 'nebula', 'video'].includes(saved.background)) {
      base.background = saved.background as Settings['background']
    }
    if (typeof saved.videoPath === 'string') base.videoPath = saved.videoPath
    if (typeof saved.entryPassword === 'string') base.entryPassword = saved.entryPassword
    if (typeof saved.autoStart === 'boolean') base.autoStart = saved.autoStart
    return base
  }

  saveSettings(patch: Partial<Settings>): Settings {
    if (!isPlainObject(patch)) throw new AppError('invalid_args', '设置参数必须是对象')
    const parsed = parse(settingsPatchSchema, patch)
    const next: Settings = { ...this.getSettings(), ...parsed }
    this.store.writeJson(this.store.settingsFile, next)
    return next
  }

  /* ================= 保险库 ================= */

  listVaults(): VaultMeta[] {
    const list = this.store.readJson<unknown>(this.store.vaultsFile, [])
    if (!Array.isArray(list)) return []
    return list.filter((m): m is VaultMeta => isPlainObject(m) && isSafeId(m.id) && typeof m.name === 'string')
  }

  /** 给界面卡片/接口返回带未删除条目数的列表（附加字段不落盘） */
  listVaultSummaries(): VaultMeta[] {
    return this.listVaults().map((meta) => {
      try {
        const data = this.readData(meta.id)
        return { ...meta, entryCount: data.entries.filter((e) => !e.deletedAt).length }
      } catch {
        return { ...meta, entryCount: 0 }
      }
    })
  }

  private writeVaults(vaults: VaultMeta[]): void {
    // 绝不把运行时附加的 entryCount 写进索引文件
    this.store.writeJson(
      this.store.vaultsFile,
      vaults.map(({ entryCount: _entryCount, ...rest }) => rest),
    )
  }

  getVaultMeta(vaultId: string): VaultMeta {
    v(() => assertSafeId(vaultId, '保险库 ID'))
    const meta = this.listVaults().find((m) => m.id === vaultId)
    if (!meta) throw new AppError('not_found', '保险库不存在', 404)
    return meta
  }

  private touchVault(vaultId: string): void {
    const vaults = this.listVaults()
    const meta = vaults.find((m) => m.id === vaultId)
    if (meta) {
      meta.updatedAt = Date.now()
      this.writeVaults(vaults)
    }
  }

  createVault(input: { name: string; color?: string; avatar?: string }): VaultMeta {
    const name = parse(vaultName, input?.name)
    const vaults = this.listVaults()
    const now = Date.now()
    let color = VAULT_COLORS[vaults.length % VAULT_COLORS.length]
    if (input?.color !== undefined && input.color !== '') color = v(() => normalizeColor(input.color))
    const meta: VaultMeta = {
      id: `vault_${randomUUID()}`,
      name,
      color,
      createdAt: now,
      updatedAt: now,
      avatar: v(() => normalizeAvatar(input?.avatar)),
    }
    vaults.push(meta)
    this.writeVaults(vaults)
    this.store.writeJson(this.store.vaultFile(meta.id), { categories: [], entries: [] } satisfies VaultData)
    this.store.writeJson(this.store.versionsFile(meta.id), {} satisfies VersionsData)
    this.lastGoodData.set(meta.id, { categories: [], entries: [] })
    this.lastGoodVersions.set(meta.id, {})
    return meta
  }

  updateVault(id: string, patch: { name?: string; color?: string; avatar?: string }): VaultMeta {
    this.getVaultMeta(id)
    const vaults = this.listVaults()
    const meta = vaults.find((m) => m.id === id)
    if (!meta) throw new AppError('not_found', '保险库不存在', 404)
    if (patch && patch.name !== undefined) meta.name = parse(vaultName, patch.name)
    if (patch && patch.color !== undefined && patch.color !== '') meta.color = v(() => normalizeColor(patch.color))
    if (patch && patch.avatar !== undefined) meta.avatar = v(() => normalizeAvatar(patch.avatar))
    meta.updatedAt = Date.now()
    this.writeVaults(vaults)
    return meta
  }

  deleteVault(id: string): void {
    this.getVaultMeta(id)
    const vaults = this.listVaults()
    this.writeVaults(vaults.filter((m) => m.id !== id))
    this.store.removeVaultDir(id)
    this.lastGoodData.delete(id)
    this.lastGoodVersions.delete(id)
  }

  getVault(vaultId: string): VaultSnapshot {
    const meta = this.getVaultMeta(vaultId)
    const data = this.readData(vaultId)
    const versions = this.readVersions(vaultId)
    const notice = this.recoveryNotices.get(vaultId)
    if (notice) this.recoveryNotices.delete(vaultId)
    return notice ? { meta, data, versions, notice } : { meta, data, versions }
  }

  /* ================= 读写底层（含损坏检测与自动恢复，绝不静默空值覆盖） ================= */

  private setRecoveryNotice(vaultId: string, message: string, detail?: Record<string, unknown>): void {
    this.recoveryNotices.set(vaultId, message)
    this.audit({ ts: Date.now(), action: 'vault_data_recovery', vaultId, message, ...detail })
  }

  private looksLikeVaultData(v: unknown): v is VaultData {
    return isPlainObject(v) && Array.isArray(v.categories) && Array.isArray(v.entries)
  }

  private looksLikeVersionsData(v: unknown): v is VersionsData {
    if (!isPlainObject(v)) return false
    return Object.values(v).every((chain) => Array.isArray(chain))
  }

  private sanitizeData(raw: VaultData): VaultData {
    const now = Date.now()
    const categories: Category[] = []
    for (const c of raw.categories) {
      if (!isPlainObject(c) || !isSafeId(c.id) || typeof c.name !== 'string') continue
      categories.push({
        id: c.id,
        name: c.name.slice(0, 30),
        sortOrder: typeof c.sortOrder === 'number' && Number.isFinite(c.sortOrder) ? c.sortOrder : categories.length + 1,
        createdAt: tsOr(c.createdAt, now),
        updatedAt: tsOr(c.updatedAt, now),
        deletedAt: typeof c.deletedAt === 'number' && Number.isFinite(c.deletedAt) ? c.deletedAt : null,
      })
    }
    const entries: Entry[] = []
    for (const e of raw.entries) {
      if (!isPlainObject(e) || !isSafeId(e.id)) continue
      const snap = sanitizeDiskSnapshot(e)
      entries.push({
        id: e.id,
        categoryId: isSafeId(e.categoryId) ? e.categoryId : '',
        ...snap,
        createdAt: tsOr(e.createdAt, now),
        updatedAt: tsOr(e.updatedAt, now),
        deletedAt: typeof e.deletedAt === 'number' && Number.isFinite(e.deletedAt) ? e.deletedAt : null,
        currentVersionId: typeof e.currentVersionId === 'string' ? e.currentVersionId : '',
      })
    }
    return { categories, entries }
  }

  private sanitizeVersions(raw: VersionsData): VersionsData {
    const out: VersionsData = {}
    for (const [k, chain] of Object.entries(raw)) {
      if (!isSafeId(k) || !Array.isArray(chain)) continue
      const clean = chain.filter(isPlainObject).map((n, idx) => ({
        id: isSafeId(n.id) ? n.id : `ver_recovered_${k}_${idx}`,
        entryId: k,
        seq: typeof n.seq === 'number' && Number.isFinite(n.seq) ? n.seq : idx + 1,
        prevId: typeof n.prevId === 'string' ? n.prevId : null,
        nextId: typeof n.nextId === 'string' ? n.nextId : null,
        createdAt: tsOr(n.createdAt, Date.now()),
        source: (['create', 'manual', 'api', 'import', 'sync', 'rollback'].includes(String(n.source))
          ? n.source
          : 'manual') as VersionSource,
        changedFields: Array.isArray(n.changedFields) ? n.changedFields.filter((f): f is string => typeof f === 'string') : [],
        snapshot: sanitizeDiskSnapshot(n.snapshot),
      }))
      Object.defineProperty(out, k, { value: clean, enumerable: true, writable: true, configurable: true })
    }
    return out
  }

  private readData(vaultId: string): VaultData {
    v(() => assertSafeId(vaultId, '保险库 ID'))
    const file = this.store.vaultFile(vaultId)
    const strict = this.store.readJsonStrict(file)
    if (!strict.exists) {
      return { categories: [], entries: [] }
    }
    if (strict.ok && this.looksLikeVaultData(strict.value)) {
      const clean = this.sanitizeData(strict.value)
      this.lastGoodData.set(vaultId, structuredClone(clean))
      return clean
    }

    // 文件存在但损坏：优先内存最新完好快照 → 最近磁盘合法备份 → 隔离后初始化，绝不用空值直接覆盖坏文件
    const quarantinePath = this.store.quarantineFile(file)
    const fromMemory = this.lastGoodData.get(vaultId)
    if (fromMemory) {
      const restored = structuredClone(fromMemory)
      this.store.writeJson(file, restored)
      this.setRecoveryNotice(
        vaultId,
        '检测到保险库数据文件异常，已从内存中最近一次完好数据自动恢复（未丢失密码）；原异常文件已隔离保留',
        { source: 'memory', quarantinePath },
      )
      return restored
    }

    for (const backup of this.store.listBackups(vaultId, 'vault')) {
      const b = this.store.readJsonStrict(backup)
      if (b.ok && this.looksLikeVaultData(b.value)) {
        const restored = this.sanitizeData(b.value)
        this.store.writeJson(file, restored)
        this.lastGoodData.set(vaultId, structuredClone(restored))
        this.setRecoveryNotice(
          vaultId,
          '检测到保险库数据文件损坏，已自动从最近的备份快照恢复；原损坏文件已隔离保留，请核对最近一次修改',
          { source: 'backup', backup, quarantinePath },
        )
        return restored
      }
    }

    const empty: VaultData = { categories: [], entries: [] }
    this.store.writeJson(file, empty)
    this.setRecoveryNotice(
      vaultId,
      '保险库文件损坏且未找到可用备份，已将原损坏文件改名隔离保留（未删除原始字节），请尽快手动备份后检查',
      { source: 'quarantine', quarantinePath },
    )
    return empty
  }

  private writeData(vaultId: string, data: VaultData): void {
    v(() => assertSafeId(vaultId, '保险库 ID'))
    const file = this.store.vaultFile(vaultId)
    // 写前兜底：若磁盘上已存在的文件此刻损坏且未经过 readData 恢复，先走 readData 恢复/隔离流程，绝不用当前内存值盲盖
    if (this.store.readJsonStrict(file).exists) {
      const cur = this.store.readJsonStrict(file)
      if (!cur.ok || !this.looksLikeVaultData(cur.value)) {
        this.readData(vaultId)
      }
    }
    this.store.backup(vaultId, file)
    this.store.writeJson(file, data)
    this.lastGoodData.set(vaultId, structuredClone(data))
  }

  private readVersions(vaultId: string): VersionsData {
    v(() => assertSafeId(vaultId, '保险库 ID'))
    const file = this.store.versionsFile(vaultId)
    const strict = this.store.readJsonStrict(file)
    if (!strict.exists) return {}
    if (strict.ok && this.looksLikeVersionsData(strict.value)) {
      const clean = this.sanitizeVersions(strict.value)
      this.lastGoodVersions.set(vaultId, structuredClone(clean))
      return clean
    }

    const quarantinePath = this.store.quarantineFile(file)
    const fromMemory = this.lastGoodVersions.get(vaultId)
    if (fromMemory) {
      const restored = structuredClone(fromMemory)
      this.store.writeJson(file, restored)
      return restored
    }
    for (const backup of this.store.listBackups(vaultId, 'versions')) {
      const b = this.store.readJsonStrict(backup)
      if (b.ok && this.looksLikeVersionsData(b.value)) {
        const restored = this.sanitizeVersions(b.value)
        this.store.writeJson(file, restored)
        this.lastGoodVersions.set(vaultId, structuredClone(restored))
        return restored
      }
    }
    this.store.writeJson(file, {})
    void quarantinePath
    return {}
  }

  private writeVersions(vaultId: string, versions: VersionsData): void {
    v(() => assertSafeId(vaultId, '保险库 ID'))
    const file = this.store.versionsFile(vaultId)
    const cur = this.store.readJsonStrict(file)
    if (cur.exists && (!cur.ok || !this.looksLikeVersionsData(cur.value))) {
      this.readVersions(vaultId)
    }
    this.store.backup(vaultId, file)
    this.store.writeJson(file, versions)
    this.lastGoodVersions.set(vaultId, structuredClone(versions))
  }

  /* ================= 分类 ================= */

  listCategories(vaultId: string): Category[] {
    this.getVaultMeta(vaultId)
    return this.readData(vaultId)
      .categories.filter((c) => !c.deletedAt)
      .sort((a, b) => a.sortOrder - b.sortOrder)
  }

  createCategory(vaultId: string, input: { name: string; sortOrder?: number }): Category {
    this.getVaultMeta(vaultId)
    const name = parse(categoryName, input?.name)
    const sortOrder = input?.sortOrder !== undefined ? finiteSortOrder(input.sortOrder) : undefined
    const data = this.readData(vaultId)
    const exists = data.categories.some((c) => !c.deletedAt && c.name.toLowerCase() === name.toLowerCase())
    if (exists) throw new AppError('category_exists', `分类「${name}」已存在`, 409)
    const now = Date.now()
    const maxOrder = data.categories.reduce((max, c) => Math.max(max, c.sortOrder), 0)
    const category: Category = {
      id: `cat_${randomUUID()}`,
      name,
      sortOrder: sortOrder ?? maxOrder + 1,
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
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(id, '分类 ID'))
    const data = this.readData(vaultId)
    const category = data.categories.find((c) => c.id === id && !c.deletedAt)
    if (!category) throw new AppError('not_found', '分类不存在', 404)
    if (patch && patch.name !== undefined) {
      const name = parse(categoryName, patch.name)
      const dup = data.categories.some(
        (c) => !c.deletedAt && c.id !== id && c.name.toLowerCase() === name.toLowerCase(),
      )
      if (dup) throw new AppError('category_exists', `分类「${name}」已存在`, 409)
      category.name = name
    }
    if (patch && patch.sortOrder !== undefined) category.sortOrder = finiteSortOrder(patch.sortOrder)
    category.updatedAt = Date.now()
    this.writeData(vaultId, data)
    this.touchVault(vaultId)
    return category
  }

  deleteCategory(vaultId: string, id: string, opts: { moveEntriesTo?: string; withEntries?: boolean } = {}): void {
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(id, '分类 ID'))
    const data = this.readData(vaultId)
    const category = data.categories.find((c) => c.id === id && !c.deletedAt)
    if (!category) throw new AppError('not_found', '分类不存在', 404)
    const now = Date.now()
    const entries = data.entries.filter((e) => e.categoryId === id && !e.deletedAt)
    if (entries.length > 0) {
      if (opts?.moveEntriesTo) {
        const target = data.categories.find((c) => c.id === opts.moveEntriesTo && !c.deletedAt && c.id !== id)
        if (!target) throw new AppError('not_found', '目标分类不存在', 404)
        for (const e of entries) {
          e.categoryId = target.id
          e.updatedAt = now
        }
      } else if (opts?.withEntries) {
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
    if (opts?.categoryId) list = list.filter((e) => e.categoryId === opts.categoryId)
    const q = (opts?.query ?? '').trim().toLowerCase()
    if (q) {
      list = list.filter((e) => `${e.title} ${e.account} ${e.url}`.toLowerCase().includes(q))
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  getEntry(vaultId: string, entryId: string): Entry {
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(entryId, '密码项 ID'))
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
    const chain = Array.isArray(versions[entryId]) ? versions[entryId] : []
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
    Object.defineProperty(versions, entryId, { value: chain, enumerable: true, writable: true, configurable: true })
    return node
  }

  createEntry(vaultId: string, input: EntryInput, source: VersionSource = 'manual'): Entry {
    this.getVaultMeta(vaultId)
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
      url: v(() => normalizeUrl(parsed.url)),
      password: parsed.password ?? '',
      secondaryPassword: normalizeSecondary(parsed.secondaryPassword, null),
      note: parsed.note ?? '',
      avatar: v(() => normalizeAvatar(parsed.avatar)),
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
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(entryId, '密码项 ID'))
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
    if (parsed.url !== undefined) entry.url = v(() => normalizeUrl(parsed.url))
    if (parsed.password !== undefined) entry.password = parsed.password
    if (parsed.secondaryPassword !== undefined) entry.secondaryPassword = normalizeSecondary(parsed.secondaryPassword, entry.secondaryPassword)
    if (parsed.note !== undefined) entry.note = parsed.note
    if (parsed.avatar !== undefined) entry.avatar = v(() => normalizeAvatar(parsed.avatar))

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
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(entryId, '密码项 ID'))
    const data = this.readData(vaultId)
    const entry = data.entries.find((e) => e.id === entryId && !e.deletedAt)
    if (!entry) throw new AppError('not_found', '密码项不存在', 404)
    const now = Date.now()
    entry.deletedAt = now
    entry.updatedAt = now
    this.writeData(vaultId, data)
    this.touchVault(vaultId)
  }

  /* ================= 回收站（软删恢复、彻底删除清版本链、清空回收站） ================= */

  listTrashedEntries(vaultId: string): Entry[] {
    this.getVaultMeta(vaultId)
    return this.readData(vaultId)
      .entries.filter((e) => Boolean(e.deletedAt))
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
  }

  restoreTrashEntry(vaultId: string, entryId: string): Entry {
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(entryId, '密码项 ID'))
    const data = this.readData(vaultId)
    const entry = data.entries.find((e) => e.id === entryId)
    if (!entry) throw new AppError('not_found', '回收站中不存在该密码项', 404)
    if (!entry.deletedAt) throw new AppError('invalid_args', '该密码项不在回收站中')

    // 目标分类若仍有效则回到原分类；若分类已不存在/已删除则放回第一个活跃分类（没有则自动建一个默认分类）
    const now = Date.now()
    let cat = data.categories.find((c) => c.id === entry.categoryId && !c.deletedAt)
    if (!cat) {
      cat = data.categories
        .filter((c) => !c.deletedAt)
        .sort((a, b) => a.sortOrder - b.sortOrder)[0]
    }
    if (!cat) {
      cat = {
        id: `cat_${randomUUID()}`,
        name: '默认分类',
        sortOrder: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      }
      data.categories.push(cat)
    }
    entry.categoryId = cat.id
    entry.deletedAt = null
    entry.updatedAt = now
    this.writeData(vaultId, data)
    this.touchVault(vaultId)
    return entry
  }

  /** 彻底删除回收站里的单条密码项，并连同其版本链一起清除（07 §3/§8） */
  purgeTrashEntry(vaultId: string, entryId: string): void {
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(entryId, '密码项 ID'))
    const data = this.readData(vaultId)
    const idx = data.entries.findIndex((e) => e.id === entryId && Boolean(e.deletedAt))
    if (idx < 0) throw new AppError('not_found', '回收站中不存在该密码项（不在回收站中的条目不会被彻底删除）', 404)
    data.entries.splice(idx, 1)
    const versions = this.readVersions(vaultId)
    delete versions[entryId]
    this.writeData(vaultId, data)
    this.writeVersions(vaultId, versions)
    this.touchVault(vaultId)
  }

  /** 清空回收站：物理移除所有已软删条目并清除其版本链，返回清除条数 */
  emptyTrash(vaultId: string): number {
    this.getVaultMeta(vaultId)
    const data = this.readData(vaultId)
    const trashIds = new Set(data.entries.filter((e) => Boolean(e.deletedAt)).map((e) => e.id))
    if (trashIds.size === 0) return 0
    data.entries = data.entries.filter((e) => !trashIds.has(e.id))
    const versions = this.readVersions(vaultId)
    for (const id of trashIds) delete versions[id]
    this.writeData(vaultId, data)
    this.writeVersions(vaultId, versions)
    this.touchVault(vaultId)
    return trashIds.size
  }

  batchCreateEntries(
    vaultId: string,
    items: EntryInput[],
    onDuplicate: 'skip' | 'overwrite' | 'create' = 'skip',
  ): BatchItemResult[] {
    this.getVaultMeta(vaultId)
    if (!Array.isArray(items)) throw new AppError('invalid_args', 'items 必须是数组')
    if (onDuplicate !== 'skip' && onDuplicate !== 'overwrite' && onDuplicate !== 'create') {
      throw new AppError('invalid_args', "onDuplicate 只能是 'skip' | 'overwrite' | 'create'")
    }
    const results: BatchItemResult[] = []
    items.forEach((item, index) => {
      try {
        if (!isPlainObject(item)) throw new AppError('invalid_args', '条目必须是对象')
        const data = this.readData(vaultId)
        const dup = data.entries.find(
          (e) =>
            !e.deletedAt &&
            e.categoryId === item.categoryId &&
            e.title.toLowerCase() === (typeof item.title === 'string' ? item.title : '').trim().toLowerCase() &&
            e.account.toLowerCase() === (typeof item.account === 'string' ? item.account : '').trim().toLowerCase(),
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
          title: isPlainObject(item) && typeof item.title === 'string' ? item.title : undefined,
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
    this.getVaultMeta(vaultId)
    v(() => assertSafeId(entryId, '密码项 ID'))
    v(() => assertSafeId(versionId, '版本 ID'))
    const data = this.readData(vaultId)
    const entry = data.entries.find((e) => e.id === entryId && !e.deletedAt)
    if (!entry) throw new AppError('not_found', '密码项不存在', 404)
    const versions = this.readVersions(vaultId)
    const chain = versions[entryId] ?? []
    const target = chain.find((n) => n.id === versionId)
    if (!target) throw new AppError('not_found', '版本不存在', 404)

    const before = snapshotOf(entry)
    const snap = sanitizeDiskSnapshot(target.snapshot)
    entry.title = snap.title
    entry.account = snap.account
    entry.url = snap.url
    entry.password = snap.password
    entry.secondaryPassword = snap.secondaryPassword
    entry.note = snap.note
    entry.avatar = snap.avatar ?? ''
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

  /* ================= 导出 / 导入合并 ================= */

  exportVault(vaultId: string) {
    const snapshot = this.getVault(vaultId)
    return {
      format: 'squirrel-vault-export',
      version: 3,
      exportedAt: Date.now(),
      vault: {
        id: snapshot.meta.id,
        name: snapshot.meta.name,
        color: snapshot.meta.color,
        avatar: snapshot.meta.avatar ?? '',
        updatedAt: snapshot.meta.updatedAt,
      },
      categories: snapshot.data.categories,
      entries: snapshot.data.entries,
      versions: snapshot.versions,
    }
  }

  /**
   * 导入（合并）对方发来的导出包：
   * - 默认按包内 vault.id（已做严格安全 ID 校验）匹配本地库，没有就新建
   * - 若传入 targetVaultId（例如「从手机同步到电脑」时用户在下拉框选中的本机目标库），则明确合并进该目标库
   */
  importVaultPackage(pkg: unknown, targetVaultId?: string): { vaultId: string; summary: MergeSummary } {
    const checked = validatePackage(pkg)
    let meta: VaultMeta | undefined
    if (targetVaultId !== undefined && targetVaultId !== null && targetVaultId !== '') {
      meta = this.getVaultMeta(targetVaultId)
    } else {
      meta = this.listVaults().find((m) => m.id === checked.vault.id)
    }

    if (!meta) {
      const now = Date.now()
      const name = strOr(checked.vault.name, '来自手机的保险库', 20).trim() || '来自手机的保险库'
      const vaults = this.listVaults()
      meta = {
        id: checked.vault.id,
        name,
        color: safeColor(checked.vault.color, VAULT_COLORS[vaults.length % VAULT_COLORS.length]),
        createdAt: now,
        updatedAt: now,
        avatar: safeAvatar(checked.vault.avatar),
      }
      vaults.push(meta)
      this.writeVaults(vaults)
      this.store.writeJson(this.store.vaultFile(meta.id), { categories: [], entries: [] } satisfies VaultData)
      this.store.writeJson(this.store.versionsFile(meta.id), {} satisfies VersionsData)
    } else {
      // 仅当本地头像为空、或远端包确实比本地新时才更新已有库头像；不随意覆盖用户本地设置的头像
      const current = meta
      const incomingAvatar = safeAvatar(checked.vault.avatar)
      const pkgUpdatedAt = typeof checked.vault.updatedAt === 'number' && Number.isFinite(checked.vault.updatedAt) ? checked.vault.updatedAt : 0
      if (incomingAvatar && incomingAvatar !== current.avatar && (!current.avatar || pkgUpdatedAt >= current.updatedAt - 1000)) {
        const updatedMeta: VaultMeta = { ...current, avatar: incomingAvatar }
        meta = updatedMeta
        const vaults = this.listVaults().map((m) => (m.id === updatedMeta.id ? updatedMeta : m))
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
