import type { Category, Entry, EntryVersion, VersionsData, VaultData } from '../shared/types'

const MAX_AVATAR_CHARS = 60_000

/** 头像只接受内置 logo:<key> 或压缩后的 data:image/(webp|jpeg|png);base64,...，并限制体积防止把未压缩原图塞进库 */
function normalizeAvatar(raw: string | undefined): string {
  const v = (raw ?? '').trim()
  if (!v) return ''
  if (v.length > MAX_AVATAR_CHARS) {
    throw new Error('头像数据过大：请先使用头像处理接口裁剪并极限压缩（目标 ≤12KB）')
  }
  if (/^logo:[a-z0-9_-]{1,32}$/i.test(v)) return v
  if (/^data:image\/(webp|jpeg|jpg|png);base64,[A-Za-z0-9+/=]+$/.test(v)) {
    const approxBytes = Math.floor(((v.length - v.indexOf(',') - 1) * 3) / 4)
    if (approxBytes > 24 * 1024) {
      throw new Error(`头像图片过大（约 ${Math.round(approxBytes / 1024)}KB）：请先用头像处理接口压缩到 12KB 以内`)
    }
    return v
  }
  throw new Error('头像格式不合法：仅支持内置 logo:<key> 或压缩后的 data:image/...')
}

/** 合并远端包时使用：非法头像静默忽略为 ''，不让恶意字段污染或中断同步 */
function safeAvatar(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    return normalizeAvatar(raw)
  } catch {
    return ''
  }
}

/** 导出包（与本地 API 导出、安卓端导出格式一致） */
export interface VaultExportPackage {
  format: 'squirrel-vault-export'
  version: number
  exportedAt: number
  vault: { id: string; name: string; color: string; avatar?: string }
  categories: Category[]
  entries: Entry[]
  versions: VersionsData
}

/** 一次合并的结果统计：新增条目、更新条目、合并后分类总数 */
export interface MergeSummary {
  added: number
  updated: number
  categories: number
}

export interface MergeResult {
  data: VaultData
  versions: VersionsData
  summary: MergeSummary
}

/** 校验对方发来的导出包结构；不合法时抛出中文错误 */
export function validatePackage(pkg: unknown): VaultExportPackage {
  if (!pkg || typeof pkg !== 'object') throw new Error('导出包格式不正确')
  const p = pkg as Partial<VaultExportPackage>
  if (p.format !== 'squirrel-vault-export') throw new Error('导出包格式不正确')
  if (!p.vault || typeof p.vault.id !== 'string' || !p.vault.id) throw new Error('导出包缺少保险库信息')
  if (!Array.isArray(p.categories) || !Array.isArray(p.entries)) throw new Error('导出包缺少分类或条目')
  if (!p.versions || typeof p.versions !== 'object') throw new Error('导出包缺少版本链')
  return p as VaultExportPackage
}

/** 合并某个条目的版本链：按 versionId 取并集，按时间重排并重连 prevId / nextId */
export function unionVersions(localChain: EntryVersion[], remoteChain: EntryVersion[], entryId: string): EntryVersion[] {
  const byId = new Map<string, EntryVersion>()
  for (const node of [...localChain, ...remoteChain]) {
    if (!node || typeof node.id !== 'string' || !node.id) continue
    if (byId.has(node.id)) continue
    byId.set(node.id, {
      ...node,
      entryId,
      changedFields: Array.isArray(node.changedFields) ? [...node.changedFields] : [],
      snapshot: { ...node.snapshot },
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
 * - 分类：按 id 匹配，同 id 更新时间新者为准；不同 id 但同名（未删除）视为同一分类
 * - 条目：只有一方有 → 新增；双方都有 → updatedAt 新者成为最新，旧值作为版本节点保留
 * - 版本链：按 versionId 取并集，按时间重排
 * - 软删除：deletedAt 随 updatedAt 一起比较
 */
export function mergeVaultData(local: VaultData, localVersions: VersionsData, rawPkg: VaultExportPackage): MergeResult {
  const pkg = validatePackage(rawPkg)
  const categories: Category[] = local.categories.map((c) => ({ ...c }))
  const entries: Entry[] = local.entries.map((e) => ({ ...e }))
  const versions: VersionsData = {}
  for (const [entryId, chain] of Object.entries(localVersions)) {
    versions[entryId] = chain.map((v) => ({ ...v, changedFields: [...v.changedFields], snapshot: { ...v.snapshot } }))
  }

  // 1. 分类
  const categoryIdMap = new Map<string, string>()
  for (const remote of pkg.categories) {
    if (!remote || typeof remote.id !== 'string') continue
    const existing = categories.find((c) => c.id === remote.id)
    if (existing) {
      if ((remote.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
        existing.name = remote.name
        existing.sortOrder = remote.sortOrder
        existing.updatedAt = remote.updatedAt
        existing.deletedAt = remote.deletedAt ?? null
      }
      categoryIdMap.set(remote.id, existing.id)
      continue
    }
    const sameName = !remote.deletedAt
      ? categories.find((c) => !c.deletedAt && c.name.toLowerCase() === String(remote.name ?? '').toLowerCase())
      : undefined
    if (sameName) {
      categoryIdMap.set(remote.id, sameName.id)
      continue
    }
    categories.push({ ...remote })
    categoryIdMap.set(remote.id, remote.id)
  }

  // 2. 条目与版本链
  let added = 0
  let updated = 0
  for (const remote of pkg.entries) {
    if (!remote || typeof remote.id !== 'string') continue
    const remoteCategoryId = categoryIdMap.get(remote.categoryId) ?? remote.categoryId
    const remoteVersions = Array.isArray(pkg.versions[remote.id]) ? pkg.versions[remote.id] : []
    const local = entries.find((e) => e.id === remote.id)
    const remoteAvatar = safeAvatar(remote.avatar)
    if (!local) {
      entries.push({
        ...remote,
        categoryId: remoteCategoryId,
        secondaryPassword: remote.secondaryPassword ?? null,
        deletedAt: remote.deletedAt ?? null,
        avatar: remoteAvatar,
      })
      versions[remote.id] = unionVersions(versions[remote.id] ?? [], remoteVersions, remote.id)
      added += 1
      continue
    }
    versions[remote.id] = unionVersions(versions[remote.id] ?? [], remoteVersions, remote.id)
    if ((remote.updatedAt ?? 0) > (local.updatedAt ?? 0)) {
      local.categoryId = remoteCategoryId
      local.title = remote.title
      local.account = remote.account
      local.url = remote.url
      local.password = remote.password
      local.secondaryPassword = remote.secondaryPassword ?? null
      local.note = remote.note
      local.avatar = remoteAvatar || local.avatar || ''
      local.createdAt = remote.createdAt ?? local.createdAt
      local.updatedAt = remote.updatedAt
      local.deletedAt = remote.deletedAt ?? null
      local.currentVersionId = remote.currentVersionId || local.currentVersionId
      updated += 1
    } else if (!(local.avatar ?? '') && remoteAvatar) {
      // 与安卓 SyncMerge 一致：本地头像为空而远端有头像时补齐，不覆盖本地非空头像
      local.avatar = remoteAvatar
    }
  }

  // 3. 只有本地方才有的条目：保留原版本链（上面已整份拷贝）
  const activeCategories = categories.filter((c) => !c.deletedAt).length
  return { data: { categories, entries }, versions, summary: { added, updated, categories: activeCategories } }
}