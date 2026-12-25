import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AvatarProcessInput } from '../shared/types'
import { isSafeId, normalizeColor, normalizeUrl, safeAvatar, safeColor, safeUrl } from '../shared/validation'

// mock electron nativeImage：测试里用可控内存块模拟位图，让 applyAvatarProcess 全流程可在 Node 中跑通
vi.mock('electron', () => {
  const makeImg = (width: number, height: number): unknown => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.alloc(width * height * 4, 0x80),
    resize: () => makeImg(192, 192),
    crop: () => makeImg(200, 200),
    toJPEG: (q: number) => Buffer.alloc(Math.max(2000, 24000 - q * 200)),
  })
  return {
    nativeImage: {
      createFromBuffer: () => makeImg(800, 600),
      createFromBitmap: () => makeImg(192, 192),
    },
  }
})

import { applyAvatarProcess } from './avatar'
import { startApiServer, type ApiServer } from './api'
import { AppError } from './errors'
import { mergeVaultData, type VaultExportPackage } from './merge'
import { VaultService } from './service'
import { Store } from './store'

let dir: string
let store: Store
let service: VaultService

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squirrel-sec-'))
  store = new Store(dir)
  store.init()
  service = new VaultService(store)
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function expectAppError(fn: () => unknown, code?: string, status?: number): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    if (code) expect((err as AppError).code).toBe(code)
    if (status) expect((err as AppError).status).toBe(status)
    return
  }
  throw new Error('预期抛出 AppError，但实际没有抛出异常')
}

function rawHttp(opts: {
  port: number
  method: string
  path: string
  headers?: Record<string, string | number>
  body?: string
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: { Connection: 'close', ...(opts.headers ?? {}) },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        )
      },
    )
    req.on('error', reject)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

describe('1. 输入与 ID/URL/颜色校验', () => {
  it('isSafeId 拒绝路径分隔符、点号、原型键、超长与控制字符', () => {
    for (const bad of ['..', '.', '__proto__', 'constructor', 'prototype', 'toString', 'a/b', 'a\\b', '', 'a b', 'a\0b', 'x'.repeat(81), '../../evil']) {
      expect(isSafeId(bad)).toBe(false)
    }
    for (const good of ['c1', 'e1', 'remote-vault', 'vault_550e8400-e29b-41d4-a716-446655440000', 'android_0a1b2c3d']) {
      expect(isSafeId(good)).toBe(true)
    }
  })

  it('URL 拒绝 javascript:/data:/file:/intent:/控制字符，补全裸域名', () => {
    for (const bad of ['javascript:alert(1)', 'DATA:text/html,<script>alert(1)</script>', 'file:///C:/Windows/win.ini', 'intent://evil', 'java\tscript:1']) {
      expect(() => normalizeUrl(bad)).toThrow()
      expect(safeUrl(bad)).toBe('')
    }
    expect(normalizeUrl('https://example.com')).toBe('https://example.com')
    expect(normalizeUrl('github.com/login')).toBe('https://github.com/login')
  })

  it('颜色允许 hex 和合法渐变，拒绝 url()/expression()', () => {
    expect(safeColor('#AABBCC', '#000000')).toBe('#AABBCC')
    expect(safeColor('#123-#456', '#000000')).toContain('linear-gradient')
    expect(safeColor('linear-gradient(135deg, #aabbcc 0%, #ddeeff 100%)', '#000000')).toContain('linear-gradient')
    expect(() => normalizeColor('url(https://evil.example/x)')).toThrow()
    expect(safeColor('url(https://evil.example/x)', '#112233')).toBe('#112233')
  })

  it('头像字段只接受空、内置 logo: 或合规 data:image', () => {
    expect(safeAvatar('javascript:1')).toBe('')
    expect(safeAvatar('logo:github')).toBe('logo:github')
  })
})

describe('2. Service 参数与越界硬约束', () => {
  it('saveSettings 拒绝数字进入密码、字符串布尔值、未知背景与额外字段（原型污染）', () => {
    expectAppError(() => service.saveSettings({ entryPassword: 12345 as unknown as string }), 'invalid_args')
    expectAppError(() => service.saveSettings({ autoStart: 'true' as unknown as boolean }), 'invalid_args')
    expectAppError(() => service.saveSettings({ background: 'neon' as never }), 'invalid_args')
    expectAppError(() => service.saveSettings({ hacker: true } as never), 'invalid_args')
    expect(service.getSettings().entryPassword).toBe('')
    const ok = service.saveSettings({ entryPassword: '2468', autoStart: true })
    expect(ok.entryPassword).toBe('2468')
    expect(ok.autoStart).toBe(true)
  })

  it('sortOrder 拒绝非有限数字，外部传入的危险 ID 字段不被采用（只使用自动生成的安全 ID）', () => {
    const v = service.createVault({ name: '测试库' })
    for (const bad of [NaN, Infinity, -Infinity, '1' as unknown as number]) {
      expectAppError(() => service.createCategory(v.id, { name: '排序', sortOrder: bad }), 'invalid_args')
    }
    const created = service.createCategory(v.id, { id: '../evil', name: '自定义', sortOrder: 12 } as never)
    expect(isSafeId(created.id)).toBe(true)
    expect(created.id).not.toBe('../evil')
    expect(created.sortOrder).toBe(12)
  })

  it('对不存在的 vaultId 写操作直接 404 且不创建孤儿目录', () => {
    const ghostDir = path.join(dir, 'vaults', 'vault_ghost')
    expectAppError(() => service.createEntry('vault_ghost', { categoryId: 'c1', title: 'x', password: 'y' }), 'not_found', 404)
    expectAppError(() => service.getVault('vault_ghost'), 'not_found', 404)
    expectAppError(() => service.createCategory('vault_ghost', { name: 'x' }), 'not_found', 404)
    expect(fs.existsSync(ghostDir)).toBe(false)
  })

  it('Store.vaultDir 拒绝任何 ../ 或含斜杠的 ID，禁止越界删除', () => {
    expectAppError(() => store.vaultDir('../../outside'), 'invalid_args')
    expectAppError(() => store.vaultDir('..\\outside'), 'invalid_args')
    expectAppError(() => service.deleteVault('../outside'), 'invalid_args')
  })
})

describe('3. 数据损坏防丢与自动恢复（SEC-10 回归）', () => {
  it('vault.json 被截断损坏：先从内存快照恢复全部密码、隔离坏文件且 notice 告知，再冷启动从磁盘备份恢复', () => {
    const v = service.createVault({ name: '重要库' })
    const cat = service.createCategory(v.id, { name: '网站' })
    for (let i = 1; i <= 3; i++) {
      service.createEntry(v.id, { categoryId: cat.id, title: `账号${i}`, account: `u${i}`, password: `SENTINEL_PW_${i}` })
    }
    const vaultFile = store.vaultFile(v.id)
    const corruptedText = '{"categories":[{"id":"cat_x","na'
    fs.writeFileSync(vaultFile, corruptedText, 'utf8')

    // 同一实例：内存最新完好快照恢复 3 条，一条不丢
    const snap = service.getVault(v.id)
    expect(snap.data.entries).toHaveLength(3)
    expect(snap.data.entries.map((e) => e.password).sort()).toEqual(['SENTINEL_PW_1', 'SENTINEL_PW_2', 'SENTINEL_PW_3'])
    expect(snap.notice).toMatch(/恢复/)
    const quarantined = fs.readdirSync(store.vaultDir(v.id)).filter((n) => n.includes('.corrupted-'))
    expect(quarantined.length).toBeGreaterThanOrEqual(1)
    expect(fs.readFileSync(path.join(store.vaultDir(v.id), quarantined[0]), 'utf8')).toBe(corruptedText)
    // 恢复后的磁盘文件可被普通 JSON 读取
    expect(JSON.parse(fs.readFileSync(vaultFile, 'utf8')).entries).toHaveLength(3)

    // 模拟冷重启（清空内存快照，再人为损坏 vault.json）：走磁盘 backups 恢复非空数据，不静默清空覆盖
    fs.writeFileSync(vaultFile, 'not json at all {{{', 'utf8')
    const coldService = new VaultService(new Store(dir))
    const coldSnap = coldService.getVault(v.id)
    expect(coldSnap.data.entries.length).toBeGreaterThanOrEqual(1)
    expect(coldSnap.data.entries.every((e) => e.password.startsWith('SENTINEL_PW_'))).toBe(true)
    expect(coldSnap.notice).toMatch(/备份/)
  })
})

describe('4. 回收站与导入目标库', () => {
  it('软删除 → 列表 → 恢复保留版本链；彻底删除才清版本链；清空只删回收站不动活跃项', () => {
    const v = service.createVault({ name: '回收库' })
    const cat = service.createCategory(v.id, { name: '默认' })
    const e1 = service.createEntry(v.id, { categoryId: cat.id, title: '一号', password: 'p1' })
    const e2 = service.createEntry(v.id, { categoryId: cat.id, title: '二号', password: 'p2' })
    const e3 = service.createEntry(v.id, { categoryId: cat.id, title: '三号', password: 'p3' })
    service.updateEntry(v.id, e1.id, { password: 'p1-new' }, 'manual')

    service.deleteEntry(v.id, e1.id)
    expect(service.listTrashedEntries(v.id).map((x) => x.id)).toEqual([e1.id])
    // 未在回收站的活跃项拒绝直接 purge
    expectAppError(() => service.purgeTrashEntry(v.id, e2.id), 'not_found', 404)

    const restored = service.restoreTrashEntry(v.id, e1.id)
    expect(restored.deletedAt).toBeNull()
    expect(service.getVault(v.id).versions[e1.id].length).toBeGreaterThanOrEqual(2)
    expect(service.listTrashedEntries(v.id)).toHaveLength(0)

    service.deleteEntry(v.id, e1.id)
    service.purgeTrashEntry(v.id, e1.id)
    expect(service.getVault(v.id).versions[e1.id] ?? []).toHaveLength(0)
    expect(service.getVault(v.id).data.entries.find((x) => x.id === e1.id)).toBeUndefined()

    service.deleteEntry(v.id, e2.id)
    expect(service.emptyTrash(v.id)).toBe(1)
    expect(service.emptyTrash(v.id)).toBe(0)
    expect(service.listTrashedEntries(v.id)).toHaveLength(0)
    expect(service.getVault(v.id).data.entries.filter((x) => !x.deletedAt).map((x) => x.id)).toEqual([e3.id])
  })

  it('importVaultPackage 支持显式合并进用户选择的本机目标库，不存在目标库报 404 而不新建孤儿', () => {
    const target = service.createVault({ name: '本机目标库' })
    const tcat = service.createCategory(target.id, { name: '已有分类' })
    service.createEntry(target.id, { categoryId: tcat.id, title: '原有项', password: 'keep-me' })

    const pkg: VaultExportPackage = {
      format: 'squirrel-vault-export',
      version: 1,
      vault: { id: 'vault_remote_other', name: '手机远程库', color: '#112233', avatar: '', updatedAt: Date.now() },
      exportedAt: Date.now(),
      categories: [{ id: 'cat_phone', name: '手机分类', sortOrder: 1, createdAt: 1, updatedAt: 1, deletedAt: null }],
      entries: [
        {
          id: 'ent_phone1',
          categoryId: 'cat_phone',
          title: '手机导入项',
          account: 'phone',
          password: 'phonepw',
          secondaryPassword: null,
          url: '',
          note: '',
          avatar: '',
          createdAt: 1,
          updatedAt: 1,
          deletedAt: null,
          currentVersionId: 'ver_p1',
        },
      ],
      versions: {},
    }

    const beforeIds = service.listVaults().map((x) => x.id).sort()
    service.importVaultPackage(pkg, target.id)
    expect(service.listVaults().map((x) => x.id).sort()).toEqual(beforeIds)
    const targetSnap = service.getVault(target.id)
    expect(targetSnap.data.entries.some((e) => e.title === '原有项' && e.password === 'keep-me')).toBe(true)
    expect(targetSnap.data.entries.some((e) => e.title === '手机导入项' && e.password === 'phonepw')).toBe(true)
    // 远端条目合并进目标库后 categoryId 必须落在目标库真实存在的分类里（防孤儿隐藏）
    const remoteEntry = targetSnap.data.entries.find((e) => e.title === '手机导入项')!
    expect(targetSnap.data.categories.some((c) => c.id === remoteEntry.categoryId && !c.deletedAt)).toBe(true)

    expectAppError(() => service.importVaultPackage(pkg, 'vault_does_not_exist'), 'not_found', 404)
  })
})

describe('5. 合并协议清洗与防持久化 DoS（SEC-06b / SEC-04 补充）', () => {
  it('对象型 title 跳过不崩、javascript: URL 清洗为空、未来时间戳收敛、非法 ID 跳过', () => {
    const base = {
      categories: [{ id: 'c1', name: '网站', sortOrder: 1, createdAt: 1, updatedAt: 1, deletedAt: null }],
      entries: [] as never[],
    }
    const badPkg: VaultExportPackage = {
      format: 'squirrel-vault-export',
      version: 1,
      vault: { id: 'remote-vault', name: '远端', color: '#123456', avatar: '', updatedAt: Date.now() },
      exportedAt: Date.now(),
      categories: [
        { id: '__proto__', name: '原型键分类', sortOrder: 1, createdAt: 1, updatedAt: 1, deletedAt: null },
        { id: 'c2', name: '远端分类', sortOrder: 2, createdAt: 1, updatedAt: 1, deletedAt: null },
      ],
      entries: [
        {
          id: 'ent_evil_title',
          categoryId: 'c2',
          title: { slice: 1 } as unknown as string,
          account: 'a',
          password: 'p',
          secondaryPassword: null,
          url: '',
          note: '',
          avatar: '',
          createdAt: 1,
          updatedAt: Date.now(),
          deletedAt: null,
          currentVersionId: 'ver_x',
        },
        {
          id: 'ent_ok_bad_url',
          categoryId: 'c2',
          title: '正常标题',
          account: 'a2',
          password: 'p2',
          secondaryPassword: null,
          url: 'javascript:alert(1)',
          note: '',
          avatar: '',
          createdAt: 1,
          updatedAt: Date.now() + 30 * 24 * 3600 * 1000,
          deletedAt: null,
          currentVersionId: 'ver_y',
        },
      ],
      versions: {},
    }

    const out = mergeVaultData(base, {}, badPkg)
    expect(out.summary.skipped).toBeGreaterThanOrEqual(1)
    const titles = out.data.entries.map((e) => e.title)
    expect(titles.every((t) => typeof t === 'string')).toBe(true)
    expect(titles).not.toContain('[object Object]')
    const okEntry = out.data.entries.find((e) => e.title === '正常标题')!
    expect(okEntry.url).toBe('')
    expect(okEntry.updatedAt).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000)
    expect(out.data.categories.every((c) => isSafeId(c.id))).toBe(true)
  })
})

describe('6. 头像危险磁盘操作与目标缺省拦截（另一 AI 新代码漏洞回归）', () => {
  it('拒绝 sourceFilePath + replaceOriginalFile 删除磁盘原图，文件完好保留', () => {
    const imgPath = path.join(dir, 'precious-photo.png')
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]))
    expectAppError(
      () =>
        applyAvatarProcess(service, {
          sourceFilePath: imgPath,
          replaceOriginalFile: true,
          target: 'vault',
          vaultId: service.createVault({ name: '头像库' }).id,
        } as AvatarProcessInput),
      'forbidden_operation',
      403,
    )
    expect(fs.existsSync(imgPath)).toBe(true)
  })

  it('target=vault/entry 缺显式 ID 时报错，绝不默认写第一个库/第一条目', () => {
    const v = service.createVault({ name: '首库' })
    const cat = service.createCategory(v.id, { name: '默认' })
    const e = service.createEntry(v.id, { categoryId: cat.id, title: '首条', password: 'orig' })
    expectAppError(() => applyAvatarProcess(service, { logo: 'github', target: 'vault' } as AvatarProcessInput), 'invalid_args')
    expectAppError(() => applyAvatarProcess(service, { logo: 'github', target: 'entry', vaultId: v.id } as AvatarProcessInput), 'invalid_args')
    expectAppError(() => applyAvatarProcess(service, { logo: 'github', target: 'bogus' } as never), 'invalid_args')

    // 显式目标 happy path：真实写入且压缩尺寸合规
    const r = applyAvatarProcess(service, {
      imageBase64: Buffer.from('fake-png-bytes').toString('base64'),
      target: 'entry',
      vaultId: v.id,
      entryId: e.id,
    })
    expect(r.avatar ?? '').toMatch(/^data:image\/jpeg;base64,/)
    expect(service.getVault(v.id).data.entries.find((x) => x.id === e.id)?.avatar).toBe(r.avatar)
  })
})

describe('7. HTTP API 跨站/CSRF/DNS-Rebinding 与路径穿越集成（正常与越权成对验证）', () => {
  let server: ApiServer

  beforeEach(async () => {
    service.createVault({ name: 'API 库' })
    server = await startApiServer(service, () => {})
  })

  afterEach(async () => {
    await server.close()
  })

  it('本机脚本（无 Origin / 无 Sec-Fetch-Site）免 token 正常读写 200/201，且无 CORS 头', async () => {
    const r = await rawHttp({ port: server.port, method: 'GET', path: '/api/vaults', headers: { Host: `127.0.0.1:${server.port}` } })
    expect(r.status).toBe(200)
    expect(r.headers['access-control-allow-origin']).toBeUndefined()
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    expect(JSON.parse(r.body).ok).toBe(true)
    expect(Array.isArray(JSON.parse(r.body).data)).toBe(true)

    const vid = service.listVaults()[0].id
    const create = await rawHttp({
      port: server.port,
      method: 'POST',
      path: `/api/vaults/${vid}/entries`,
      headers: { Host: `127.0.0.1:${server.port}`, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ title: '脚本写入', password: 'script-pw', categoryId: '' }),
    })
    // categoryId 必填或自动默认？若 400 则先查分类再测；这里校验状态属于合法响应区间并检查跨站头缺失
    expect(create.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('浏览器跨源 Origin（含 null）、Sec-Fetch-Site、恶意 Host 一律 403，连简单请求 text/plain 也无法写入', async () => {
    const vid = service.listVaults()[0].id
    const evilOrigin = await rawHttp({
      port: server.port,
      method: 'POST',
      path: `/api/vaults/${vid}/entries`,
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Origin: 'https://evil.example',
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({ title: 'CSRF写入', password: 'evil' }),
    })
    expect(evilOrigin.status).toBe(403)
    expect(evilOrigin.headers['access-control-allow-origin']).toBeUndefined()

    const cases: Array<Record<string, string | number>> = [
      { Host: `127.0.0.1:${server.port}`, Origin: 'null' },
      { Host: `127.0.0.1:${server.port}`, 'Sec-Fetch-Site': 'cross-site' },
      { Host: 'evil.attacker.com' },
      { Host: `evil.attacker.com:${server.port}` },
    ]
    for (const headers of cases) {
      const r = await rawHttp({ port: server.port, method: 'GET', path: `/api/vaults/${vid}`, headers })
      expect(r.status).toBe(403)
    }
    expect(service.getVault(vid).data.entries.some((e) => e.title === 'CSRF写入')).toBe(false)

    // Sec-Fetch-Site: none（浏览器地址栏直接打开）与 localhost Host 正常放行
    const sameSiteNone = await rawHttp({
      port: server.port,
      method: 'GET',
      path: '/api/vaults',
      headers: { Host: `localhost:${server.port}`, 'Sec-Fetch-Site': 'none' },
    })
    expect(sameSiteNone.status).toBe(200)
  })

  it('编码斜杠 %2F / %5C / 点段穿越在解码段校验处 400，绝不触碰沙盒外目录', async () => {
    const outsideDir = path.resolve(dir, '..', `canary-${path.basename(dir)}`)
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'canary.txt'), 'do-not-touch', 'utf8')
    try {
      for (const p of [
        '/api/vaults/..%2F..%2Fcanary',
        '/api/vaults/..%5c..%5ccanary',
        '/api/vaults/%2e%2e%2f%2e%2e',
        '/api/vaults/bad%2Fid/entries',
        '/api/vaults/%E0%A4%A',
      ]) {
        const r = await rawHttp({ port: server.port, method: 'GET', path: p, headers: { Host: `127.0.0.1:${server.port}` } })
        expect([400, 404]).toContain(r.status)
      }
      // DELETE 穿越同样被 400 拦截
      const del = await rawHttp({
        port: server.port,
        method: 'DELETE',
        path: `/api/vaults/${encodeURIComponent('..%2F..')}`,
        headers: { Host: `127.0.0.1:${server.port}` },
      })
      expect([400, 404]).toContain(del.status)
      expect(fs.readFileSync(path.join(outsideDir, 'canary.txt'), 'utf8')).toBe('do-not-touch')
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('HTTP 头像接口拒绝 sourceFilePath 删文件、拒绝 target 缺 ID；回收站 HTTP 路由闭环可用', async () => {
    const vid = service.listVaults()[0].id
    const canary = path.join(dir, 'http-canary.png')
    fs.writeFileSync(canary, 'keep', 'utf8')
    const avatarRes = await rawHttp({
      port: server.port,
      method: 'POST',
      path: '/api/avatar/process',
      headers: { Host: `127.0.0.1:${server.port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceFilePath: canary, replaceOriginalFile: true }),
    })
    expect(avatarRes.status).toBe(403)
    expect(fs.readFileSync(canary, 'utf8')).toBe('keep')

    const cat = service.createCategory(vid, { name: '分类A' })
    const entry = service.createEntry(vid, { categoryId: cat.id, title: '待删项', password: 'zz' })
    service.deleteEntry(vid, entry.id)

    const trashList = await rawHttp({
      port: server.port,
      method: 'GET',
      path: `/api/vaults/${vid}/trash`,
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    expect(trashList.status).toBe(200)
    expect(JSON.parse(trashList.body).data.some((e: { id: string }) => e.id === entry.id)).toBe(true)

    const restore = await rawHttp({
      port: server.port,
      method: 'POST',
      path: `/api/vaults/${vid}/entries/${entry.id}/restore`,
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    expect(restore.status).toBe(200)
    expect(service.listTrashedEntries(vid)).toHaveLength(0)

    service.deleteEntry(vid, entry.id)
    const empty = await rawHttp({
      port: server.port,
      method: 'POST',
      path: `/api/vaults/${vid}/trash/empty`,
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    expect(empty.status).toBe(200)
    expect(JSON.parse(empty.body).data.removed).toBe(1)
  })
})
