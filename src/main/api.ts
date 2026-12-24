import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { AppError, type VaultService } from './service'

const PREFERRED_PORT = 38470
const PORT_TRIES = 12

export interface ApiServer {
  port: number
  url: string
  close(): Promise<void>
}

const CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

function send(res: http.ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...CORS,
  })
  res.end(text)
}

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 5 * 1024 * 1024) {
        reject(new AppError('invalid_args', '请求体过大', 413))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {})
      } catch {
        reject(new AppError('invalid_args', '请求体不是合法 JSON'))
      }
    })
    req.on('error', (err) => reject(err))
  })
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

  if (rest[0] === 'vaults') {
    if (rest.length === 1) {
      if (method === 'GET') return service.listVaults()
      if (method === 'POST') return service.createVault({ name: String(body.name ?? ''), color: body.color as string | undefined })
    }
    const vaultId = rest[1]
    if (rest.length === 2) {
      if (method === 'GET') {
        const snap = service.getVault(vaultId)
        return {
          meta: snap.meta,
          categories: snap.data.categories.filter((c) => !c.deletedAt),
          entryCount: snap.data.entries.filter((e) => !e.deletedAt).length,
        }
      }
      if (method === 'PATCH') return service.updateVault(vaultId, body as { name?: string; color?: string })
      if (method === 'DELETE') {
        service.deleteVault(vaultId)
        return { deleted: true }
      }
    }

    // /api/vaults/:vid/export
    if (rest.length === 3 && rest[2] === 'export' && method === 'GET') {
      return service.exportVault(vaultId)
    }

    // /api/vaults/:vid/categories[/:cid]
    if (rest[2] === 'categories') {
      if (rest.length === 3) {
        if (method === 'GET') return service.listCategories(vaultId)
        if (method === 'POST') return service.createCategory(vaultId, { name: String(body.name ?? ''), sortOrder: body.sortOrder as number | undefined })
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

export function startApiServer(service: VaultService, onChanged: () => void): Promise<ApiServer> {
  const server = http.createServer((req, res) => {
    const method = (req.method || 'GET').toUpperCase()
    if (method === 'OPTIONS') {
      res.writeHead(204, CORS)
      res.end()
      return
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const seg = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s))
    const started = Date.now()
    const handle = async () => {
      let ok = true
      let errorCode: string | undefined
      try {
        const body = method === 'POST' || method === 'PATCH' || method === 'PUT' ? await readBody(req) : {}
        const data = route(service, method, seg, url.searchParams, body)
        if (method !== 'GET') {
          service.audit({ ts: Date.now(), method, path: url.pathname, ok: true })
          onChanged()
        }
        send(res, 200, { ok: true, data })
      } catch (err) {
        ok = false
        const e =
          err instanceof AppError
            ? err
            : new AppError('internal_error', err instanceof Error ? err.message : String(err), 500)
        errorCode = e.code
        if (method !== 'GET') service.audit({ ts: Date.now(), method, path: url.pathname, ok: false, code: e.code })
        send(res, e.status, { ok: false, error: { code: e.code, message: e.message } })
      } finally {
        void ok
        void errorCode
        void started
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
            }),
        })
      })
    }
    listen(PREFERRED_PORT)
  })
}
