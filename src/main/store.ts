import fs from 'node:fs'
import path from 'node:path'
import type { Settings } from '../shared/types'

export const DEFAULT_SETTINGS: Settings = {
  background: 'aurora',
  videoPath: '',
  entryPassword: '',
  autoStart: false,
}

/**
 * 本地明文 JSON 存储：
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
    this.dir = dir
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

  vaultDir(id: string): string {
    return path.join(this.dir, 'vaults', id)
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

  /** 原子写：先写临时文件再 rename */
  writeJson(file: string, data: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  }

  /** 写前把旧文件复制进 backups/，同名文件只保留最近 20 份 */
  backup(vaultId: string, file: string): void {
    if (!fs.existsSync(file)) return
    const dir = this.backupsDir(vaultId)
    fs.mkdirSync(dir, { recursive: true })
    const base = path.basename(file).replace(/\.json$/, '')
    const stamp = `${base}-${Date.now()}.json`
    fs.copyFileSync(file, path.join(dir, stamp))
    const all = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(`${base}-`) && f.endsWith('.json'))
      .sort()
    while (all.length > 20) {
      const old = all.shift()
      if (old) fs.rmSync(path.join(dir, old), { force: true })
    }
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
    fs.rmSync(this.vaultDir(id), { recursive: true, force: true })
  }
}
