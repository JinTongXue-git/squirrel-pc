import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Store } from './store'
import { AppError, VaultService } from './service'

let dir: string
let service: VaultService

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nima-unit-'))
  const store = new Store(dir)
  store.init()
  service = new VaultService(store)
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('保险库', () => {
  it('新建、重命名、删除', () => {
    const v = service.createVault({ name: '个人主力' })
    expect(service.listVaults()).toHaveLength(1)
    expect(service.updateVault(v.id, { name: '工作' }).name).toBe('工作')
    service.deleteVault(v.id)
    expect(service.listVaults()).toHaveLength(0)
    expect(fs.existsSync(path.join(dir, 'vaults', v.id))).toBe(false)
  })

  it('名称不能为空', () => {
    expect(() => service.createVault({ name: '   ' })).toThrow(AppError)
  })
})

describe('分类与条目', () => {
  it('分类重名报 409', () => {
    const v = service.createVault({ name: '库' })
    service.createCategory(v.id, { name: '游戏' })
    expect(() => service.createCategory(v.id, { name: '游戏' })).toThrow(/已存在/)
  })

  it('删除非空分类未指定去向报 409', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    service.createEntry(v.id, { categoryId: c.id, title: 'Steam' })
    expect(() => service.deleteCategory(v.id, c.id)).toThrow(AppError)
    service.deleteCategory(v.id, c.id, { withEntries: true })
    expect(service.listEntries(v.id)).toHaveLength(0)
  })

  it('官网自动补 https://，非法协议报错', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    const e = service.createEntry(v.id, { categoryId: c.id, title: 'Steam', url: 'store.steampowered.com' })
    expect(e.url).toBe('https://store.steampowered.com')
    expect(() => service.createEntry(v.id, { categoryId: c.id, title: 'Bad', url: 'ftp://x.com' })).toThrow(/官网地址不合法/)
  })
})

describe('版本链', () => {
  it('创建、修改、回滚形成双向链表', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    const e = service.createEntry(v.id, { categoryId: c.id, title: 'Steam', password: 'p1' }, 'api')
    const u = service.updateEntry(v.id, e.id, { password: 'p2' }, 'api')
    const chain = service.listVersions(v.id, e.id)
    expect(chain).toHaveLength(2)
    expect(chain[0].nextId).toBe(chain[1].id)
    expect(chain[1].prevId).toBe(chain[0].id)
    expect(chain[1].changedFields).toContain('password')
    expect(u.password).toBe('p2')

    const restored = service.restoreVersion(v.id, e.id, chain[0].id)
    expect(restored.password).toBe('p1')
    // 回滚追加新节点，而不是覆盖历史
    expect(service.listVersions(v.id, e.id)).toHaveLength(3)
    expect(service.listVersions(v.id, e.id)[2].source).toBe('rollback')
  })

  it('无实际改动不追加版本节点', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    const e = service.createEntry(v.id, { categoryId: c.id, title: 'Steam', password: 'p1' })
    service.updateEntry(v.id, e.id, { title: 'Steam', password: 'p1' })
    expect(service.listVersions(v.id, e.id)).toHaveLength(1)
  })
})

describe('批量写入', () => {
  it('按 skip / overwrite / create 处理重复项', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '邮箱' })
    const item = { categoryId: c.id, title: 'Gmail', account: 'a@gmail.com', password: 'p1' }

    const r1 = service.batchCreateEntries(v.id, [item, item], 'skip')
    expect(r1.map((r) => r.status)).toEqual(['created', 'duplicate'])

    const r2 = service.batchCreateEntries(v.id, [{ ...item, password: 'p2' }], 'overwrite')
    expect(r2[0].status).toBe('updated')
    expect(service.getEntry(v.id, r2[0].id!).password).toBe('p2')

    const r3 = service.batchCreateEntries(v.id, [item], 'create')
    expect(r3[0].status).toBe('created')
    // 1 条原始 + 1 条 create = 2 条（overwrite 不新增）
    expect(service.listEntries(v.id)).toHaveLength(2)
  })

  it('单条失败不影响其他条目', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '邮箱' })
    const res = service.batchCreateEntries(v.id, [
      { categoryId: c.id, title: 'OK', password: 'p' },
      { categoryId: 'not-exist', title: 'Bad', password: 'p' },
    ], 'skip')
    expect(res.map((r) => r.status)).toEqual(['created', 'failed'])
  })
})

describe('导出', () => {
  it('导出包含分类、条目与版本链', () => {
    const v = service.createVault({ name: '库' })
    const c = service.createCategory(v.id, { name: '游戏' })
    service.createEntry(v.id, { categoryId: c.id, title: 'Steam', password: 'p' })
    const exp = service.exportVault(v.id)
    expect(exp.format).toBe('squirrel-vault-export')
    expect(exp.categories).toHaveLength(1)
    expect(exp.entries).toHaveLength(1)
    expect(Object.keys(exp.versions)).toHaveLength(1)
  })
})
