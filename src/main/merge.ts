import type { Category, Entry, EntrySnapshot, EntryVersion, VersionsData, VaultData, VersionSource } from '../shared/types'
import { isSafeId, safeAvatar, safeUrl } from '../shared/validation'

export { safeAvatar }

/** 导出包（与本地 API 导出、安卓端导出格式一致） */
export interface VaultExportPackage {
  format: 'squirrel-vault-export'
  version: number
  exportedAt: number
  vault: { id: string; name: string; color: string; avatar?: string; updatedAt?: number }
  categories: Category[]
  entries: Entry[]
  versions: VersionsData
}

/** 一次合并的结果统计：新增条目、更新条目、合并后活跃分类总数（可选附带跳过的异常数据数） */
export interface MergeSummary {
  added: number
  updated: number
  categories: number
  skipped?: number
}

export interface MergeResult {
  data: VaultData
  versions: VersionsData
  summary: MergeSummary
}

const SOURCES = new Set<VersionSource>(['create', 'manual', 'api', 'import', 'sync', 'rollback'])
const CHANGED_KEYS = new Set(['title', 'account', 'url', 'password', 'secondaryPassword', 'note', 'avatar'])
const FIVE_MIN = 5 * 60_000

function cleanStr(v: unknown, fallback = '', maxLen = 5000): string {
  if (typeof v !== 'string') return fallback
  return v.slice(0, maxLen)
}

/** 远端时间戳必须是合理有限数（>0 且不超过本机时间 +5 分钟，防恶意未来时间戳永久锁死 LWW 合并） */
function cleanTs(v: unknown, fallback: number, minAllowed = 1): number {
  const now = Date.now()
  if (typeof v === 'number' && Number.isFinite(v) && v >= minAllowed && v <= now + FIVE_MIN) return Math.floor(v)
  return fallback
}

function cleanDeletedAt(v: unknown): number | null {
  const now = Date.now()
  if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= now + FIVE_MIN) return Math.floor(v)
  return null
}

function cleanSecondary(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t ? t.slice(0, 500) : null
}

function cleanSnapshot(raw: unknown): EntrySnapshot {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<EntrySnapshot>
  return {
    title: cleanStr(s.title, '未命名', 60).trim() || '未命名',
    account: cleanStr(s.account, '', 2000),
    url: safeUrl(s.url),
    password: cleanStr(s.password, '', 500),
    secondaryPassword: cleanSecondary(s.secondaryPassword),
    note: cleanStr(s.note, '', 5000),
    avatar: safeAvatar(s.avatar),
  }
}

function setChain(target: VersionsData, key: string, chain: EntryVersion[]): void {
  // isSafeId 已排除 __proto__ 等键；再用 defineProperty 杜绝原型 setter 副作用
  Object.defineProperty(target, key, { value: chain, enumerable: true, writable: true, configurable: true })
}

/** 校验对方发来的导出包结构；不合法时抛出中文错误 */
export function validatePackage(pkg: unknown): VaultExportPackage {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('导出包格式不正确')
  const p = pkg as Partial<VaultExportPackage>
  if (p.format !== 'squirrel-vault-export') throw new Error('导出包格式不正确')
  if (!p.vault || typeof p.vault !== 'object' || !isSafeId(p.vault.id)) throw new Error('导出包保险库 ID 不合法')
  if (!Array.isArray(p.categories) || !Array.isArray(p.entries)) throw new Error('导出包缺少分类或条目')
  if (p.categories.length > 5_000 || p.entries.length > 50_000) throw new Error('导出包数据量超出合理上限')
  if (!p.versions || typeof p.versions !== 'object' || Array.isArray(p.versions)) throw new Error('导出包缺少版本链')
  return p as VaultExportPackage
}

/** 合并某个条目的版本链：按 versionId 取并集，逐字段清洗类型，按时间重排并重连 prevId / nextId */
export function unionVersions(localChain: EntryVersion[], remoteChain: EntryVersion[], entryId: string): EntryVersion[] {
  const byId = new Map<string, EntryVersion>()
  for (const node of [...localChain, ...remoteChain]) {
    if (!node || typeof node !== 'object' || !isSafeId(node.id)) continue
    if (byId.has(node.id)) continue
    byId.set(node.id, {
      id: node.id,
      entryId,
      seq: typeof node.seq === 'number' && Number.isFinite(node.seq) ? node.seq : 0,
      prevId: null,
      nextId: null,
      createdAt: cleanTs(node.createdAt, Date.now()),
      source: SOURCES.has(node.source) ? node.source : 'sync',
      changedFields: Array.isArray(node.changedFields)
        ? node.changedFields.filter((f): f is string => typeof f === 'string' && CHANGED_KEYS.has(f))
        : [],
      snapshot: cleanSnapshot(node.snapshot),
    })
  }
  const list = [...byId.values()].sort(
    (a, b) => a.createdAt - b.createdAt || a.seq - b.seq || a.id.localeCompare(b.id),
  )
  list.forEach((node, index) => {
    node.seq = index + 1
    node.prevId = index > 0 ? list[index - 1].id : null
    node.nextId = index < list.length - 1 ? list[index + 1].id : null
  })
  return list
}

/**
 * 把对方的导出包合并进本地保险库（双向同步 / 合并导入都用它）：
 * - 远端每个字段都经过严格类型清洗（畸形 title/sortOrder/url 等绝不落库，避免污染 UI 或注入非法协议）
 * - 本地根本不存在的远端软删除墓碑不会作为新条目导入（防止彻底删除后被对端墓碑复活、防止把对方回收站倒进来）
 */
export function mergeVaultData(local: VaultData, localVersions: VersionsData, rawPkg: VaultExportPackage): MergeResult {
  const pkg = validatePackage(rawPkg)
  const categories: Category[] = local.categories.map((c) => ({ ...c }))
  const entries: Entry[] = local.entries.map((e) => ({ ...e }))
  const versions: VersionsData = {}
  for (const [entryId, chain] of Object.entries(localVersions)) {
    if (!isSafeId(entryId) || !Array.isArray(chain)) continue
    setChain(
      versions,
      entryId,
      chain.map((v) => ({ ...v, changedFields: [...(v.changedFields ?? [])], snapshot: cleanSnapshot(v.snapshot) })),
    )
  }

  const now = Date.now()
  let skipped = 0

  // 1. 分类（只清洗来自远端新增/更新的字段，本地原有分类原样保留）
  const categoryIdMap = new Map<string, string>()
  for (const raw of pkg.categories) {
    if (!raw || typeof raw !== 'object' || !isSafeId(raw.id) || typeof raw.name !== 'string') {
      skipped += 1
      continue
    }
    const name = raw.name.trim().slice(0, 30)
    if (!name) {
      skipped += 1
      continue
    }
    const remoteUpdatedAt = cleanTs(raw.updatedAt, now)
    const remoteDeletedAt = cleanDeletedAt(raw.deletedAt)
    const sortOrder = typeof raw.sortOrder === 'number' && Number.isFinite(raw.sortOrder) ? raw.sortOrder : categories.length + 1
    const existing = categories.find((c) => c.id === raw.id)
    if (existing) {
      if (remoteUpdatedAt > (existing.updatedAt ?? 0)) {
        // 重名冲突保护：不要通过改名把本地两个活跃分类改成同名
        const nameTaken = categories.some(
          (c) => c.id !== existing.id && !c.deletedAt && c.name.toLowerCase() === name.toLowerCase(),
        )
        existing.name = remoteDeletedAt || nameTaken ? existing.name : name
        existing.sortOrder = sortOrder
        existing.updatedAt = remoteUpdatedAt
        existing.deletedAt = remoteDeletedAt
      }
      categoryIdMap.set(raw.id, existing.id)
      continue
    }
    if (remoteDeletedAt) {
      // 本地没有的新分类墓碑不需要凭空建一个已删除分类
      continue
    }
    const sameName = categories.find((c) => !c.deletedAt && c.name.toLowerCase() === name.toLowerCase())
    if (sameName) {
      categoryIdMap.set(raw.id, sameName.id)
      continue
    }
    categories.push({
      id: raw.id,
      name,
      sortOrder,
      createdAt: cleanTs(raw.createdAt, remoteUpdatedAt),
      updatedAt: remoteUpdatedAt,
      deletedAt: null,
    })
    categoryIdMap.set(raw.id, raw.id)
  }

  const activeCats = () => categories.filter((c) => !c.deletedAt).sort((a, b) => a.sortOrder - b.sortOrder)

  // 2. 条目与版本链
  let added = 0
  let updated = 0
  for (const raw of pkg.entries) {
    // 严格类型门禁：id 必须安全，title 必须是字符串（拒绝对象/数字/null，防 SEC-06b 持久化白屏）
    if (!raw || typeof raw !== 'object' || !isSafeId(raw.id) || typeof raw.title !== 'string' || !raw.title.trim()) {
      skipped += 1
      continue
    }
    const remoteCategoryId = (typeof raw.categoryId === 'string' && categoryIdMap.get(raw.categoryId)) || null
    const validTargetCats = activeCats()
    const resolvedCategoryId =
      (remoteCategoryId && validTargetCats.some((c) => c.id === remoteCategoryId) ? remoteCategoryId : null) ??
      validTargetCats[0]?.id ??
      ''
    const remoteUpdatedAt = cleanTs(raw.updatedAt, now)
    const remoteDeletedAt = cleanDeletedAt(raw.deletedAt)
    const local = entries.find((e) => e.id === raw.id)

    // 本地完全没有这条记录时，不导入对方的回收站墓碑
    if (!local && remoteDeletedAt !== null) {
      skipped += 1
      continue
    }

    const cleanEntryFields = {
      categoryId: resolvedCategoryId || (isSafeId(raw.categoryId) ? raw.categoryId : (validTargetCats[0]?.id ?? '')),
      title: raw.title.trim().slice(0, 60) || '未命名',
      account: cleanStr(raw.account, '', 2000).trim(),
      url: safeUrl(raw.url),
      password: cleanStr(raw.password, '', 500),
      secondaryPassword: cleanSecondary(raw.secondaryPassword),
      note: cleanStr(raw.note, '', 5000),
      avatar: safeAvatar(raw.avatar),
      updatedAt: remoteUpdatedAt,
      deletedAt: remoteDeletedAt,
    }

    const remoteVersions = Array.isArray(pkg.versions[raw.id]) ? pkg.versions[raw.id] : []
    if (!local) {
      const mergedChain = unionVersions([], remoteVersions, raw.id)
      const curId =
        typeof raw.currentVersionId === 'string' && mergedChain.some((v) => v.id === raw.currentVersionId)
          ? raw.currentVersionId
          : (mergedChain[mergedChain.length - 1]?.id ?? '')
      entries.push({
        id: raw.id,
        ...cleanEntryFields,
        createdAt: cleanTs(raw.createdAt, remoteUpdatedAt),
        currentVersionId: curId,
      })
      if (mergedChain.length > 0 || isSafeId(raw.id)) setChain(versions, raw.id, mergedChain)
      added += 1
      continue
    }

    const mergedChain = unionVersions(versions[raw.id] ?? [], remoteVersions, raw.id)
    setChain(versions, raw.id, mergedChain)
    if (remoteUpdatedAt > (local.updatedAt ?? 0)) {
      local.categoryId = cleanEntryFields.categoryId
      local.title = cleanEntryFields.title
      local.account = cleanEntryFields.account
      local.url = cleanEntryFields.url
      local.password = cleanEntryFields.password
      local.secondaryPassword = cleanEntryFields.secondaryPassword
      local.note = cleanEntryFields.note
      local.avatar = cleanEntryFields.avatar || local.avatar || ''
      local.createdAt = cleanTs(raw.createdAt, local.createdAt)
      local.updatedAt = cleanEntryFields.updatedAt
      local.deletedAt = cleanEntryFields.deletedAt
      local.currentVersionId =
        typeof raw.currentVersionId === 'string' && mergedChain.some((v) => v.id === raw.currentVersionId)
          ? raw.currentVersionId
          : local.currentVersionId
      updated += 1
    } else if (!(local.avatar ?? '') && cleanEntryFields.avatar) {
      // 与安卓 SyncMerge 一致：本地头像为空而远端有头像时补齐，不覆盖本地非空头像
      local.avatar = cleanEntryFields.avatar
    }
  }

  const activeCategories = categories.filter((c) => !c.deletedAt).length
  return {
    data: { categories, entries },
    versions,
    summary: skipped > 0 ? { added, updated, categories: activeCategories, skipped } : { added, updated, categories: activeCategories },
  }
}
