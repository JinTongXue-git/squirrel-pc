import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Settings } from '../shared/types'
import { assertSafeId } from '../shared/validation'
import { AppError } from './errors'

export const DEFAULT_SETTINGS: Settings = {
  background: 'aurora',
  videoPath: '',
  entryPassword: '',
  autoStart: false,
}

/**
 * 本地明文 JSON 存储（用户拍板设计：明文 JSON 不加密）：
 *   <dir>/settings.json
 *   <dir>/vaults.json                      保险库索引
 *   <dir>/vaults/<id>/vault.json           分类 + 条目
 *   <dir>/vaults/<id>/versions.json        版本链
 *   <dir>/vaults/<id>/backups/*.json       自动备份（每类保留最近 20 份）
 *   <dir>/audit/api.jsonl                  本地 API 写入审计
 */
export class Store {
  readonly dir: string

  constructor(dir: string) {
    this.dir = path.resolve(dir)
  }

  get vaultsFile(): string {
    return path.join(this.dir, 'vaults.json')
  }

  get settingsFile(): string {
    return path.join(this.dir, 'settings.json')
  }

  get auditFile(): string {
    return path.join(this.dir, 'audit', 'api.jsonl')
  }

  /** 校验保险库目录必须严格落在 <dir>/vaults/<单段安全ID> 内，任何 ../../ 或斜杠越界直接拒绝 */
  vaultDir(id: string): string {
    const safe = assertSafeId(id, '保险库 ID')
    const base = path.resolve(this.dir, 'vaults')
    const target = path.resolve(base, safe)
    if (path.relative(base, target) !== safe) {
      throw new AppError('invalid_args', '非法保险库路径（禁止越界）')
    }
    return target
  }

  vaultFile(id: string): string {
    return path.join(this.vaultDir(id), 'vault.json')
  }

  versionsFile(id: string): string {
    return path.join(this.vaultDir(id), 'versions.json')
  }

  backupsDir(id: string): string {
    return path.join(this.vaultDir(id), 'backups')
  }

  init(): void {
    fs.mkdirSync(path.join(this.dir, 'vaults'), { recursive: true })
    fs.mkdirSync(path.join(this.dir, 'audit'), { recursive: true })
    if (!fs.existsSync(this.vaultsFile)) this.writeJson(this.vaultsFile, [])
    if (!fs.existsSync(this.settingsFile)) this.writeJson(this.settingsFile, DEFAULT_SETTINGS)
  }

  readJson<T>(file: string, fallback: T): T {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as T
    } catch {
      return fallback
    }
  }

  /** 严格读取 JSON：区分「文件不存在」和「文件存在但损坏」 */
  readJsonStrict(file: string): { exists: boolean; ok: boolean; value?: unknown } {
    if (!fs.existsSync(file)) return { exists: false, ok: false }
    try {
      return { exists: true, ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }
    } catch {
      return { exists: true, ok: false }
    }
  }

  /**
   * 隔离损坏文件：把坏文件改名为 <file>.corrupted-<timestamp> 留在原位目录，绝不删除或静默覆盖原字节。
   */
  quarantineFile(file: string): string {
    const stamp = Date.now()
    let dest = `${file}.corrupted-${stamp}`
    let n = 1
    while (fs.existsSync(dest)) {
      dest = `${file}.corrupted-${stamp}-${n++}`
    }
    try {
      fs.renameSync(file, dest)
    } catch {
      // 改名失败时退化为复制保留证据，不删除原文件
      fs.copyFileSync(file, dest)
    }
    return dest
  }

  /** 原子写：先写临时文件再 rename（临时文件名带随机后缀，防并发互相覆盖 .tmp） */
  writeJson(file: string, data: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  }

  /** 写前把旧文件复制进 backups/，同名文件只保留最近 20 份（文件名加随机尾缀避免同毫秒覆盖） */
  backup(vaultId: string, file: string): void {
    if (!fs.existsSync(file)) return
    const dir = this.backupsDir(vaultId)
    fs.mkdirSync(dir, { recursive: true })
    const base = path.basename(file).replace(/\.json$/, '')
    const stamp = `${base}-${Date.now()}-${randomBytes(3).toString('hex')}.json`
    fs.copyFileSync(file, path.join(dir, stamp))
    const kind: 'vault' | 'versions' = base === 'versions' ? 'versions' : 'vault'
    const all = this.listBackups(vaultId, kind).map((p) => path.basename(p))
    while (all.length > 20) {
      const oldest = all.pop()
      if (oldest) fs.rmSync(path.join(dir, oldest), { force: true })
    }
  }

  /** 按修改时间从新到旧返回某类备份（vault 或 versions）的绝对路径列表 */
  listBackups(vaultId: string, base: 'vault' | 'versions'): string[] {
    const dir = this.backupsDir(vaultId)
    if (!fs.existsSync(dir)) return []
    return fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(`${base}-`) && f.endsWith('.json'))
      .map((f) => {
        const p = path.join(dir, f)
        try {
          return { p, mtime: fs.statSync(p).mtimeMs }
        } catch {
          return { p, mtime: 0 }
        }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .map((x) => x.p)
  }

  appendAudit(line: Record<string, unknown>): void {
    try {
      fs.mkdirSync(path.dirname(this.auditFile), { recursive: true })
      fs.appendFileSync(this.auditFile, `${JSON.stringify(line)}\n`, 'utf8')
    } catch {
      // 审计失败不影响主流程
    }
  }

  removeVaultDir(id: string): void {
    const dir = this.vaultDir(id)
    const base = path.resolve(this.dir, 'vaults')
    if (path.relative(base, dir) !== path.basename(dir) || path.basename(dir).length === 0) {
      throw new AppError('invalid_args', '拒绝删除非保险库目录')
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
