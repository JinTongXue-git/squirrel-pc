import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from './store'
import { VaultService } from './service'
import { mergeVaultData, type VaultExportPackage } from './merge'
import type { Category, Entry, EntryVersion, VaultData } from '../shared/types'

let dir: string
let service: VaultService

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nima-merge-'))
  const store = new Store(dir)
  store.init()
  service = new VaultService(store)
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function makeCategory(id: string, name: string, updatedAt = 1000): Category {
  return { id, name, sortOrder: 0, createdAt: updatedAt, updatedAt, deletedAt: null }
}

function makeEntry(id: string, categoryId: string, patch: Partial<Entry> = {}): Entry {
  return {
    id,
    categoryId,
    title: 'Steam',
    account: 'steam@example.com',
    url: '',
    password: 'p1',
    secondaryPassword: null,
    note: '',
    createdAt: 1000,
    updatedAt: 1000,
    deletedAt: null,
    currentVersionId: `v1-${id}`,
    ...patch,
  }
}

function makeVersion(id: string, entryId: string, seq: number, createdAt: number, password: string): EntryVersion {
  return {
    id,
    entryId,
    seq,
    prevId: seq > 1 ? `${entryId}-prev` : null,
    nextId: null,
    createdAt,
    source: 'manual',
    changedFields: ['password'],
    snapshot: { title: 'Steam', account: 'steam@example.com', url: '', password, secondaryPassword: null, note: '' },
  }
}

function makePackage(vaultId: string, data: VaultData, versions: VaultExportPackage['versions'] = {}): VaultExportPackage {
  return {
    format: 'squirrel-vault-export',
    version: 3,
    exportedAt: Date.now(),
    vault: { id: vaultId, name: '手机主力库', color: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)' },
    categories: data.categories,
    entries: data.entries,
    versions,
  }
}

describe('合并导出包（mergeVaultData）', () => {
  it('本机没有该保险库时自动新建并导入', () => {
    const cat = makeCategory('c1', '游戏')
    const entry = makeEntry('e1', 'c1')
    const pkg = makePackage('remote-vault', { categories: [cat], entries: [entry] }, { e1: [makeVersion('v1-e1', 'e1', 1, 1000, 'p1')] })

    const res = service.importVaultPackage(pkg)
    expect(res.vaultId).toBe('remote-vault')
    expect(res.summary).toEqual({ added: 1, updated: 0, categories: 1 })
    expect(service.listVaults().some((v) => v.id === 'remote-vault' && v.name === '手机主力库')).toBe(true)
    expect(service.listEntries('remote-vault')).toHaveLength(1)
    expect(service.listVersions('remote-vault', 'e1')).toHaveLength(1)
  })

  it('远端较新时覆盖本地值，旧值保留在版本链里', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    const local = service.createEntry(v.id, { categoryId: c.id, title: 'Steam', password: 'p1' })
    const localChain = service.listVersions(v.id, local.id)
    const localPkg = service.exportVault(v.id)

    // 模拟手机端基于同一份数据改成新密码
    const remoteEntry: Entry = {
      ...local,
      password: 'p2',
      updatedAt: Date.now() + 60_000,
      currentVersionId: 'v-remote',
    }
    const remoteVersion: EntryVersion = {
      id: 'v-remote',
      entryId: local.id,
      seq: localChain.length + 1,
      prevId: localChain[localChain.length - 1].id,
      nextId: null,
      createdAt: Date.now() + 60_000,
      source: 'manual',
      changedFields: ['password'],
      snapshot: { title: 'Steam', account: '', url: '', password: 'p2', secondaryPassword: null, note: '' },
    }
    const pkg = makePackage(v.id, { categories: localPkg.categories, entries: [remoteEntry] }, { [local.id]: [...localChain, remoteVersion] })

    const res = service.importVaultPackage(pkg)
    expect(res.summary.updated).toBe(1)
    expect(res.summary.added).toBe(0)
    expect(service.getEntry(v.id, local.id).password).toBe('p2')
    const chain = service.listVersions(v.id, local.id)
    expect(chain).toHaveLength(localChain.length + 1)
    // 版本链重新连好：按时间排序，首尾相接
    expect(chain[chain.length - 1].id).toBe('v-remote')
    expect(chain[chain.length - 1].prevId).toBe(chain[chain.length - 2].id)
    expect(chain[0].snapshot.password).toBe('p1')
  })

  it('本地较新时不会被旧包回退，但版本链仍取并集', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    const local = service.createEntry(v.id, { categoryId: c.id, title: 'Steam', password: 'p-new' })
    const localPkg = service.exportVault(v.id)
    const localChain = service.listVersions(v.id, local.id)

    const olderEntry: Entry = {
      ...local,
      password: 'p-old',
      updatedAt: local.updatedAt - 60_000,
      currentVersionId: 'v-old',
    }
    const olderVersion: EntryVersion = {
      id: 'v-old',
      entryId: local.id,
      seq: 1,
      prevId: null,
      nextId: localChain[0].id,
      createdAt: local.createdAt - 60_000,
      source: 'create',
      changedFields: [],
      snapshot: { title: 'Steam', account: '', url: '', password: 'p-old', secondaryPassword: null, note: '' },
    }
    const pkg = makePackage(v.id, { categories: localPkg.categories, entries: [olderEntry] }, { [local.id]: [olderVersion] })

    const res = service.importVaultPackage(pkg)
    expect(res.summary.updated).toBe(0)
    expect(service.getEntry(v.id, local.id).password).toBe('p-new')
    const chain = service.listVersions(v.id, local.id)
    expect(chain.map((n) => n.id)).toContain('v-old')
    expect(chain[0].id).toBe('v-old')
    expect(chain[0].seq).toBe(1)
    expect(chain[chain.length - 1].nextId).toBeNull()
  })

  it('不同 id 的同名分类会映射到本地分类，不重复建分类', () => {
    const v = service.createVault({ name: '库' })
    const localCat = service.createCategory(v.id, { name: '邮箱' })
    const remoteCat = makeCategory('remote-cat', '邮箱')
    const remoteEntry = makeEntry('remote-entry', 'remote-cat', { title: 'Gmail', categoryId: 'remote-cat' })
    const pkg = makePackage(v.id, { categories: [remoteCat], entries: [remoteEntry] })

    const res = service.importVaultPackage(pkg)
    expect(res.summary.added).toBe(1)
    expect(res.summary.categories).toBe(1)
    const imported = service.getEntry(v.id, 'remote-entry')
    expect(imported.categoryId).toBe(localCat.id)
  })

  it('软删除随 updatedAt 比较：远端删除较新时生效', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    const local = service.createEntry(v.id, { categoryId: c.id, title: 'Steam' })
    const localPkg = service.exportVault(v.id)

    const deleted: Entry = { ...local, deletedAt: Date.now() + 60_000, updatedAt: Date.now() + 60_000 }
    const pkg = makePackage(v.id, { categories: localPkg.categories, entries: [deleted] })
    service.importVaultPackage(pkg)
    expect(service.getEntry(v.id, local.id).deletedAt).not.toBeNull()
  })

  it('非法导出包抛出中文错误', () => {
    expect(() => service.importVaultPackage(null)).toThrow(/导出包格式不正确/)
    expect(() => service.importVaultPackage({ format: 'other', vault: { id: 'x' } })).toThrow(/导出包格式不正确/)
    expect(() => service.importVaultPackage({ format: 'squirrel-vault-export', vault: { id: 'x' } })).toThrow(/缺少分类或条目/)
  })

  it('mergeVaultData 不改动传入的本地对象（纯函数）', () => {
    const localData: VaultData = { categories: [makeCategory('c1', '游戏')], entries: [makeEntry('e1', 'c1')] }
    const pkg = makePackage('v', { categories: [makeCategory('c2', '邮箱')], entries: [makeEntry('e2', 'c2', { title: 'Gmail' })] })
    const res = mergeVaultData(localData, {}, pkg)
    expect(res.summary.added).toBe(1)
    expect(localData.entries).toHaveLength(1)
    expect(localData.categories).toHaveLength(1)
  })
})