import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mergeVaultData, type VaultExportPackage } from './merge'
import { Store } from './store'
import { AppError, VaultService, normalizeAvatar, safeAvatar } from './service'

let dir: string
let service: VaultService

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squirrel-avatar-test-'))
  const store = new Store(dir)
  store.init()
  service = new VaultService(store)
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function tinyDataUri(bytes: number): string {
  return `data:image/jpeg;base64,${Buffer.alloc(bytes, 1).toString('base64')}`
}

describe('头像与官网 URL 安全', () => {
  it('头像字段只接受 logo: 或压缩后的 data:image，拒绝危险协议和超大原图', () => {
    expect(normalizeAvatar('logo:wechat')).toBe('logo:wechat')
    const okUri = tinyDataUri(4 * 1024)
    expect(normalizeAvatar(okUri)).toBe(okUri)
    expect(safeAvatar('file:///C:/Windows/System32/cmd.exe')).toBe('')
    expect(safeAvatar('javascript:alert(1)')).toBe('')
    expect(safeAvatar(tinyDataUri(40 * 1024))).toBe('')
    expect(() => normalizeAvatar(tinyDataUri(40 * 1024))).toThrow(AppError)
  })

  it('官网拒绝 javascript: / intent: / file: 等非 http(s) 协议，自动补全无协议域名', () => {
    const v = service.createVault({ name: '测试库' })
    const cat = service.createCategory(v.id, { name: '默认' })
    expect(() => service.createEntry(v.id, { categoryId: cat.id, title: 'XSS', url: 'javascript:alert(1)' })).toThrow()
    expect(() => service.createEntry(v.id, { categoryId: cat.id, title: 'Intent', url: 'intent://scan/#Intent;end' })).toThrow()
    expect(() => service.createEntry(v.id, { categoryId: cat.id, title: 'File', url: 'file:///C:/boot.ini' })).toThrow()
    const ok = service.createEntry(v.id, { categoryId: cat.id, title: 'Steam', url: 'store.steampowered.com' })
    expect(ok.url).toBe('https://store.steampowered.com')
  })

  it('条目头像创建/修改/版本回滚/导出导入全链路保留', () => {
    const v = service.createVault({ name: '主库', avatar: 'logo:squirrel' })
    const cat = service.createCategory(v.id, { name: '默认' })
    const e = service.createEntry(v.id, { categoryId: cat.id, title: '微信', password: 'p1', avatar: 'logo:wechat' })
    expect(e.avatar).toBe('logo:wechat')

    service.updateEntry(v.id, e.id, { avatar: tinyDataUri(3000) })
    expect(service.getEntry(v.id, e.id).avatar).toContain('data:image/jpeg')
    const chain = service.listVersions(v.id, e.id)
    expect(chain.length).toBe(2)
    expect(chain[1].changedFields).toContain('avatar')

    service.restoreVersion(v.id, e.id, chain[0].id)
    expect(service.getEntry(v.id, e.id).avatar).toBe('logo:wechat')

    const pkg = service.exportVault(v.id) as VaultExportPackage
    expect(pkg.vault.avatar).toBe('logo:squirrel')
    expect(pkg.entries[0].avatar).toBe('logo:wechat')

    // 模拟另一台电脑合并导入
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'squirrel-avatar-test2-'))
    try {
      const store2 = new Store(dir2)
      store2.init()
      const service2 = new VaultService(store2)
      const res = service2.importVaultPackage(pkg)
      expect(service2.getVaultMeta(res.vaultId).avatar).toBe('logo:squirrel')
      const entries2 = service2.listEntries(res.vaultId)
      expect(entries2[0].avatar).toBe('logo:wechat')

      // 旧版导出包（没有 avatar 字段）导入已有库时不清掉已有库头像
      const legacy = JSON.parse(JSON.stringify(pkg)) as VaultExportPackage & { vault: Record<string, unknown> }
      delete legacy.vault.avatar
      service2.importVaultPackage(legacy)
      expect(service2.getVaultMeta(res.vaultId).avatar).toBe('logo:squirrel')
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true })
    }
  })

  it('mergeVaultData 与安卓端一致：远端新则非空头像覆盖，空头像不清空本地，本地无头像可补齐', () => {
    const v = service.createVault({ name: '同步库' })
    const cat = service.createCategory(v.id, { name: '默认' })
    const base = service.createEntry(v.id, { categoryId: cat.id, title: 'Steam', password: 'p1', avatar: 'logo:steam' })

    // 构造本地快照
    const localSnap = service.getVault(v.id)
    const remoteNewer = JSON.parse(JSON.stringify(service.exportVault(v.id))) as VaultExportPackage
    remoteNewer.entries[0].updatedAt = base.updatedAt + 10_000

    // 1. 远端更新但 avatar 为空 → 保留本地非空 avatar
    remoteNewer.entries[0].avatar = ''
    const m1 = mergeVaultData(localSnap.data, localSnap.versions, remoteNewer)
    expect(m1.data.entries[0].avatar).toBe('logo:steam')

    // 2. 本地无头像、远端有头像（即使远端时间较旧）→ 补齐
    const localNoAv = JSON.parse(JSON.stringify(localSnap.data)) as typeof localSnap.data
    localNoAv.entries[0].avatar = ''
    const remoteWithAvatar = JSON.parse(JSON.stringify(service.exportVault(v.id))) as VaultExportPackage
    remoteWithAvatar.entries[0].updatedAt = base.updatedAt - 10_000
    remoteWithAvatar.entries[0].avatar = 'logo:steam'
    const m2 = mergeVaultData(localNoAv, localSnap.versions, remoteWithAvatar)
    expect(m2.data.entries[0].avatar).toBe('logo:steam')

    // 3. 远端携带恶意 avatar（如 file://）→ 拒绝写入
    const evil = JSON.parse(JSON.stringify(remoteWithAvatar)) as VaultExportPackage
    evil.entries[0].updatedAt = base.updatedAt + 20_000
    evil.entries[0].avatar = 'file:///etc/passwd'
    const localFresh = JSON.parse(JSON.stringify(localSnap.data))
    localFresh.entries[0].avatar = 'logo:steam'
    const m3 = mergeVaultData(localFresh, localSnap.versions, evil)
    expect(m3.data.entries[0].avatar).toBe('logo:steam')
  })
})
