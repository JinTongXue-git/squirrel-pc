import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { BUILTIN_LOGO_CATALOG } from '../shared/builtinLogosMeta'
import type { AvatarProcessInput } from '../shared/types'
import { applyAvatarProcess } from './avatar'
import { AppError } from './errors'
import type { VaultService } from './service'

const PREFERRED_PORT = 38470
const PORT_TRIES = 12

export interface ApiServer {
  port: number
  url: string
  close(): Promise<void>
}

const BASE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'",
}

/**
 * 用户拍板设计：本地 HTTP API 免 token 供本机 Python/PowerShell/curl 脚本调用。
 * 攻击面封堵（不影响任何不带浏览器头的本地脚本）：
 * 1. 绝不返回任何 Access-Control-Allow-* 头 → 浏览器跨源 JS 读不到响应；
 * 2. 任何带非空 Origin 或 Sec-Fetch-Site 非 none 的请求一律 403 → 跨站表单/fetch/simple-request CSRF 全灭；
 * 3. 严格校验 Host 必须是 127.0.0.1 / localhost / [::1] → 防 DNS Rebinding；
 * 4. OPTIONS 预检也不返回 CORS 头（对浏览器等同于拒绝跨源）。
 */
export function assertTrustedLocalClient(req: http.IncomingMessage): void {
  const origin = req.headers.origin
  if (origin !== undefined && origin !== '') {
    throw new AppError('forbidden_origin', '禁止网页跨站来源访问本机密码接口（本机命令行脚本免 Origin 调用不受影响）', 403)
  }
  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite !== '' && fetchSite !== 'none') {
    throw new AppError('forbidden_origin', '禁止浏览器跨站请求访问本机密码接口', 403)
  }
  const host = String(req.headers.host ?? '').toLowerCase()
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(host)) {
    throw new AppError('forbidden_host', 'Host 头不合法，已拦截非本机回环 Host（防 DNS Rebinding）', 403)
  }
}

/**
 * 安全回包：提前 403/400/413 拒绝时，先排空请求方未发完的 body（最多等 800ms 防慢速攻击挂住），
 * 并关闭该连接，避免未读字节残留导致 TCP RST（客户端报 ECONNRESET 而不是收到干净的 JSON 错误）。
 */
function respondSafely(req: http.IncomingMessage, res: http.ServerResponse, status: number, payload: unknown, forceClose = false): void {
  const shouldClose = forceClose || status >= 400
  const write = () => {
    if (res.writableEnded || res.destroyed) return
    const text = status === 204 ? '' : JSON.stringify(payload)
    const headers: Record<string, string | number> = {
      ...(status === 204 ? { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } : BASE_HEADERS),
      'Content-Length': Buffer.byteLength(text),
    }
    if (shouldClose) headers.Connection = 'close'
    res.writeHead(status, headers)
    res.end(text)
  }
  if (req.readableEnded || req.complete || methodHasNoBody(req)) {
    write()
    return
  }
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    write()
  }
  const timer = setTimeout(finish, 800)
  req.resume()
  req.once('end', finish)
  req.once('error', finish)
  req.once('close', finish)
}

function methodHasNoBody(req: http.IncomingMessage): boolean {
  const m = (req.method || 'GET').toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'DELETE' || m === 'OPTIONS') {
    // GET/DELETE 若显式带 Content-Length 大 body 仍需排空；仅当没有声明 body 时认为无 body
    const cl = Number(req.headers['content-length'] ?? 0)
    return !Number.isFinite(cl) || cl === 0
  }
  return false
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > 5 * 1024 * 1024) {
        settled = true
        chunks.length = 0
        req.removeAllListeners('data')
        reject(new AppError('payload_too_large', '请求体过大（上限 5MB）', 413))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new AppError('invalid_args', '请求体 JSON 必须是对象'))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch (err) {
        reject(err instanceof AppError ? err : new AppError('invalid_args', '请求体不是合法 JSON'))
      }
    })
    req.on('error', (err) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })
  })
}

function readRawBuffer(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        settled = true
        chunks.length = 0
        req.removeAllListeners('data')
        reject(new AppError('payload_too_large', '请求体过大', 413))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (!settled) {
        settled = true
        reject(err)
      }
    })
  })
}

async function handleAvatarApi(
  service: VaultService,
  query: URLSearchParams,
  req: http.IncomingMessage,
): Promise<AvatarProcessInput> {
  void service
  const numParam = (k: string): number | undefined => {
    const raw = query.get(k)
    if (raw === null || raw === '') return undefined
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new AppError('invalid_args', `${k} 必须是有限数字`)
    return n
  }
  if ((query.get('sourceFilePath') ?? '').trim() || query.get('replaceOriginalFile') === 'true') {
    throw new AppError('forbidden_operation', 'HTTP 接口不支持 sourceFilePath/replaceOriginalFile 删除磁盘文件，请传 imageBase64 内存压缩', 403)
  }
  const targetRaw = query.get('target')
  const input: AvatarProcessInput = {
    imageBase64: query.get('imageBase64') ?? undefined,
    logo: query.get('logo') ?? undefined,
    target: targetRaw ? (targetRaw as 'entry' | 'vault') : undefined,
    vaultId: query.get('vaultId') ?? undefined,
    entryId: query.get('entryId') ?? undefined,
    idHint: query.get('id') ?? undefined,
    cropX: numParam('cropX'),
    cropY: numParam('cropY'),
    cropSize: numParam('cropSize'),
  }
  const rawBuf = await readRawBuffer(req, 30 * 1024 * 1024)
  if (rawBuf.length > 0) {
    const ct = (req.headers['content-type'] || '').toLowerCase()
    if (ct.includes('json') || rawBuf[0] === 0x7b) {
      let parsed: Record<string, unknown>
      try {
        const val: unknown = JSON.parse(rawBuf.toString('utf8'))
        if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error('not object')
        parsed = val as Record<string, unknown>
      } catch {
        throw new AppError('invalid_args', '请求体不是合法 JSON 对象')
      }
      // 白名单字段显式赋值，绝不 Object.assign 整体合并不可信 body
      if ('sourceFilePath' in parsed || parsed.replaceOriginalFile === true || parsed.replaceOriginalFile === 'true') {
        throw new AppError('forbidden_operation', 'HTTP 接口禁止删除或覆盖磁盘原始图片文件', 403)
      }
      const strField = (k: string, current?: string): string | undefined => {
        if (!(k in parsed) || parsed[k] === undefined || parsed[k] === null) return current
        if (typeof parsed[k] !== 'string') throw new AppError('invalid_args', `${k} 必须是字符串`)
        return parsed[k] as string
      }
      const numField = (k: string, current?: number): number | undefined => {
        if (!(k in parsed) || parsed[k] === undefined || parsed[k] === null) return current
        if (typeof parsed[k] !== 'number' || !Number.isFinite(parsed[k] as number)) {
          throw new AppError('invalid_args', `${k} 必须是有限数字`)
        }
        return parsed[k] as number
      }
      input.imageBase64 = strField('imageBase64', input.imageBase64)
      input.logo = strField('logo', input.logo)
      input.vaultId = strField('vaultId', input.vaultId)
      input.entryId = strField('entryId', input.entryId)
      input.idHint = strField('id', input.idHint)
      if ('target' in parsed && parsed.target !== undefined && parsed.target !== null) {
        if (parsed.target !== 'vault' && parsed.target !== 'entry') throw new AppError('invalid_args', "target 只能是 'vault' 或 'entry'")
        input.target = parsed.target
      }
      input.cropX = numField('cropX', input.cropX)
      input.cropY = numField('cropY', input.cropY)
      input.cropSize = numField('cropSize', input.cropSize)
    } else {
      input.imageBase64 = rawBuf.toString('base64')
    }
  }
  return input
}

function route(
  service: VaultService,
  method: string,
  seg: string[],
  query: URLSearchParams,
  body: Record<string, unknown>,
): unknown {
  // /api/...
  if (seg[0] !== 'api') throw new AppError('not_found', '未知接口', 404)
  const rest = seg.slice(1)

  if (rest.length === 1 && rest[0] === 'status' && method === 'GET') {
    const vaults = service.listVaults()
    return { ok: true, name: 'squirrel-vault', version: '0.2.0', vaultCount: vaults.length }
  }

  if (rest[0] === 'avatar') {
    if (rest.length === 2 && rest[1] === 'logos' && method === 'GET') {
      return { count: BUILTIN_LOGO_CATALOG.length, logos: BUILTIN_LOGO_CATALOG }
    }
  }

  if (rest[0] === 'vaults') {
    if (rest.length === 1) {
      if (method === 'GET') return service.listVaultSummaries()
      if (method === 'POST') {
        return service.createVault({
          name: body.name as string,
          color: body.color as string | undefined,
          avatar: body.avatar as string | undefined,
        })
      }
    }
    const vaultId = rest[1]
    if (rest.length === 2) {
      if (method === 'GET') {
        const snap = service.getVault(vaultId)
        return {
          meta: snap.meta,
          categories: snap.data.categories.filter((c) => !c.deletedAt),
          entryCount: snap.data.entries.filter((e) => !e.deletedAt).length,
          ...(snap.notice ? { notice: snap.notice } : {}),
        }
      }
      if (method === 'PATCH') return service.updateVault(vaultId, body as { name?: string; color?: string; avatar?: string })
      if (method === 'DELETE') {
        service.deleteVault(vaultId)
        return { deleted: true }
      }
    }

    // /api/vaults/:vid/export
    if (rest.length === 3 && rest[2] === 'export' && method === 'GET') {
      return service.exportVault(vaultId)
    }

    // /api/vaults/:vid/trash（新增回收站脚本入口，向后兼容不改动 06 原有路由）
    if (rest[2] === 'trash') {
      if (rest.length === 3 && method === 'GET') return service.listTrashedEntries(vaultId)
      if (rest.length === 4 && rest[3] === 'empty' && method === 'POST') return { removed: service.emptyTrash(vaultId) }
    }

    // /api/vaults/:vid/categories[/:cid]
    if (rest[2] === 'categories') {
      if (rest.length === 3) {
        if (method === 'GET') return service.listCategories(vaultId)
        if (method === 'POST') return service.createCategory(vaultId, { name: body.name as string, sortOrder: body.sortOrder as number | undefined })
      }
      if (rest.length === 4) {
        const cid = rest[3]
        if (method === 'PATCH') return service.updateCategory(vaultId, cid, body as { name?: string; sortOrder?: number })
        if (method === 'DELETE') {
          service.deleteCategory(vaultId, cid, {
            moveEntriesTo: (body.moveEntriesTo as string | undefined) ?? query.get('moveEntriesTo') ?? undefined,
            withEntries: body.withEntries === true || query.get('withEntries') === 'true',
          })
          return { deleted: true }
        }
      }
    }

    // /api/vaults/:vid/entries...
    if (rest[2] === 'entries') {
      if (rest.length === 3) {
        if (method === 'GET') {
          return service.listEntries(vaultId, {
            categoryId: query.get('categoryId') ?? undefined,
            query: query.get('query') ?? undefined,
          })
        }
        if (method === 'POST') return service.createEntry(vaultId, body as never, 'api')
      }
      if (rest.length === 4 && rest[3] === 'batch' && method === 'POST') {
        const items = Array.isArray(body.items) ? body.items : []
        const onDuplicate = (body.onDuplicate as 'skip' | 'overwrite' | 'create') || 'skip'
        return service.batchCreateEntries(vaultId, items as never, onDuplicate)
      }
      const entryId = rest[3]
      if (rest.length === 4) {
        if (method === 'GET') return service.getEntry(vaultId, entryId)
        if (method === 'PATCH') return service.updateEntry(vaultId, entryId, body as never, 'api')
        if (method === 'DELETE') {
          service.deleteEntry(vaultId, entryId)
          return { deleted: true }
        }
      }
      if (rest.length === 5 && rest[4] === 'restore' && method === 'POST') {
        return service.restoreTrashEntry(vaultId, entryId)
      }
      if (rest.length === 5 && rest[4] === 'permanent' && method === 'DELETE') {
        service.purgeTrashEntry(vaultId, entryId)
        return { purged: true }
      }
      if (rest[4] === 'versions') {
        if (rest.length === 5 && method === 'GET') return service.listVersions(vaultId, entryId)
        if (rest.length === 7 && rest[6] === 'restore' && method === 'POST') {
          return service.restoreVersion(vaultId, entryId, rest[5])
        }
      }
    }
  }

  throw new AppError('not_found', `未知接口：${method} /${seg.join('/')}`, 404)
}

/** 路由段解码并严格拒绝解码后含斜杠/反斜杠/点段/超长段（防 %2F、%5C 二次解码路径穿越） */
function decodeSegments(pathname: string): string[] {
  const rawSegs = pathname.split('/').filter(Boolean)
  return rawSegs.map((raw) => {
    let decoded: string
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      throw new AppError('invalid_args', 'URL 路径包含非法百分号编码', 400)
    }
    if (
      decoded.length > 120 ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes(String.fromCharCode(0))
    ) {
      throw new AppError('invalid_args', 'URL 路径段包含非法字符', 400)
    }
    return decoded
  })
}

export function startApiServer(service: VaultService, onChanged: () => void): Promise<ApiServer> {
  const server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = ''
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    } catch {
      pathname = '/'
    }
    const handle = async () => {
      try {
        assertTrustedLocalClient(req)
        if (method === 'OPTIONS') {
          respondSafely(req, res, 204, {})
          return
        }
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const seg = decodeSegments(url.pathname)
        // 头像处理接口支持原始图片二进制 body，走专门的读取分支
        if (url.pathname === '/api/avatar/process' && (method === 'POST' || method === 'PUT')) {
          const avatarInput = await handleAvatarApi(service, url.searchParams, req)
          const avatarData = applyAvatarProcess(service, avatarInput)
          service.audit({ ts: Date.now(), method, path: url.pathname, ok: true })
          if (avatarData.target) onChanged()
          respondSafely(req, res, 200, { ok: true, data: avatarData })
          return
        }
        const body = method === 'POST' || method === 'PATCH' || method === 'PUT' ? await readBody(req) : {}
        const data = route(service, method, seg, url.searchParams, body)
        if (method !== 'GET') {
          service.audit({ ts: Date.now(), method, path: url.pathname, ok: true })
          onChanged()
        }
        respondSafely(req, res, 200, { ok: true, data })
      } catch (err) {
        const e =
          err instanceof AppError
            ? err
            : new AppError('internal_error', err instanceof Error ? err.message : String(err), 500)
        if (method !== 'GET' && e.status < 500) {
          service.audit({ ts: Date.now(), method, path: pathname, ok: false, code: e.code })
        }
        if (!res.writableEnded && !res.destroyed) {
          respondSafely(req, res, e.status, { ok: false, error: { code: e.code, message: e.message } }, e.status === 413)
        }
      }
    }
    void handle()
  })

  return new Promise((resolve, reject) => {
    let attempt = 0
    const listen = (port: number) => {
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && attempt < PORT_TRIES) {
          attempt += 1
          listen(port + 1)
        } else {
          reject(err)
        }
      })
      server.listen(port, '127.0.0.1', () => {
        const address = server.address() as AddressInfo
        resolve({
          port: address.port,
          url: `http://127.0.0.1:${address.port}`,
          close: () =>
            new Promise<void>((done) => {
              server.close(() => done())
              server.closeIdleConnections?.()
            }),
        })
      })
    }
    listen(PREFERRED_PORT)
  })
}
