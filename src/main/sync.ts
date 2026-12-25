import dgram from 'node:dgram'
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { isSafeId } from '../shared/validation'
import type { VaultService } from './service'
import type { MergeSummary, VaultExportPackage } from './merge'
import type {
  SyncAction,
  SyncDeviceInfo as SyncDevice,
  SyncPeerView as SyncPeer,
  SyncPhase,
  SyncSessionView,
  SyncState,
} from '../shared/types'

export type { SyncAction, SyncDevice, SyncPeer, SyncPhase, SyncSessionView, SyncState }

export const DISCOVERY_PORT = 38471
export const TRANSFER_PORT = 38472
export const PROTO_VERSION = 1
/** 单帧与未换行残留缓冲的最大字节数上限（32MB 足够容纳带头像的完整保险库导出包，同时杜绝无限堆积撑爆内存） */
export const MAX_FRAME_BYTES = 32 * 1024 * 1024

/** 找本机 adb.exe：环境变量 → 常见 Android SDK 安装位置 */
function findAdb(): string | null {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const candidates: string[] = []
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    const root = process.env[key]
    if (root) candidates.push(path.join(root, 'platform-tools', exe))
  }
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', exe))
  if (process.env.USERPROFILE) candidates.push(path.join(process.env.USERPROFILE, 'AppData', 'Local', 'Android', 'Sdk', 'platform-tools', exe))
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c
    } catch {
      // 忽略无权限的目录
    }
  }
  return null
}

function runAdb(adb: string, args: string[], timeoutMs = 4000): Promise<string> {
  return new Promise((resolve) => {
    execFile(adb, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      resolve(err ? '' : String(stdout ?? ''))
    })
  })
}

interface SocketSession {
  role: 'initiator' | 'responder'
  phase: SyncPhase
  peer: SyncPeer
  pairCode: string
  socket: net.Socket
  /** 未处理行的分段缓冲（零拷贝 subarray 段列表，只有命中完整行时才合并一次，杜绝每片都全量 concat 造成 O(n^2) 内存分配） */
  lineParts: Buffer[]
  /** lineParts 当前总字节数（未换行残留字节数，超 32MB 立即断连） */
  lineBytes: number
  /** 已完成配对确认（发起方收到 accepted=true，或接收方用户点了接受） */
  paired?: boolean
  summary?: MergeSummary
  message?: string
  action?: SyncAction
  /** 本机侧使用的库 ID（receive 时为本机合并目标库） */
  vaultId?: string
  /** 对端 action 帧里明确请求的源库 ID */
  sourceVaultId?: string
  /** 这次操作是不是由本机点击「同步」按钮发起的（任意一方都能发起，不再看 initiator/responder） */
  chooser?: boolean
  timer?: NodeJS.Timeout | null
}

function safeText(v: unknown, fallback: string, maxLen = 80): string {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, maxLen) : fallback
}

function normModel(v: string): string {
  return v.trim().toLowerCase().replace(/\s+/g, '')
}

/** 把对方回报的 summary 字段规整成固定结构，缺字段按 0 处理 */
function normalizeSummary(raw: unknown): MergeSummary {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<MergeSummary>
  return {
    added: Number(s.added) || 0,
    updated: Number(s.updated) || 0,
    categories: Number(s.categories) || 0,
  }
}

/**
 * 列出每块网卡的 IPv4 地址、对应子网广播地址和用途（wifi / usb 网络共享）。
 * 广播必须从绑定到该网卡本机 IP 的套接字发出，原因见 broadcastNow() 里的注释。
 */
function ipv4BroadcastTargets(): { localIp: string; bcast: string; via: 'wifi' | 'usb' }[] {
  const out: { localIp: string; bcast: string; via: 'wifi' | 'usb' }[] = []
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue
      // 169.254.x.x 是没拿到地址的链路本地地址（未连接的网卡），跳过
      if (a.address.startsWith('169.254.')) continue
      const ip = a.address.split('.').map(Number)
      const mask = a.netmask.split('.').map(Number)
      if (ip.length !== 4 || mask.length !== 4 || ip.some(Number.isNaN) || mask.some(Number.isNaN)) continue
      const bcast = ip.map((v, i) => (v & mask[i]) | (~mask[i] & 255)).join('.')
      const via: 'wifi' | 'usb' = a.address.startsWith('192.168.42.') || /usb|rndis/i.test(name) ? 'usb' : 'wifi'
      out.push({ localIp: a.address, bcast, via })
    }
  }
  return out
}

/** 局域网发现（UDP 38471）+ 配对码连接 + 导出包传输（TCP 38472），只跑在主进程 */
export class SyncService {
  private readonly devices = new Map<string, SyncDevice>()
  /** 非规范标识 → 规范设备标识的别名映射（例如把手机的 WiFi deviceId 归并到 usb_<serial>） */
  private readonly deviceAliases = new Map<string, string>()
  private udp: dgram.Socket | null = null
  private server: net.Server | null = null
  private session: SocketSession | null = null
  private broadcastTimer: NodeJS.Timeout | null = null
  private pruneTimer: NodeJS.Timeout | null = null
  private usbTimer: NodeJS.Timeout | null = null
  private usbPolling = false
  private adbPath: string | null = null
  private readonly usbForwards = new Map<string, { port: number; deviceName: string }>()
  private readonly usbCleaned = new Set<string>()
  private readonly lastReplyAt = new Map<string, number>()
  private readonly deviceId = `pc_${randomUUID()}`
  private readonly deviceName: string
  private readonly model: string

  constructor(
    private readonly service: VaultService,
    private readonly deps: { onChange: () => void; onState: (state: SyncState) => void; version: string },
  ) {
    const host = os.hostname()
    this.deviceName = host || '我的电脑'
    this.model = `${os.type()} ${os.arch()}`
  }

  /** 把同一台手机的 USB 横条与 WiFi 卡片合并为一张卡（优先 USB 直连），绝不重复显示两台 */
  private viewDevices(): SyncDevice[] {
    const all = [...this.devices.values()]
    const usbList = all.filter((d) => d.via === 'usb')
    const otherList = all.filter((d) => d.via !== 'usb')

    const countModel = (list: SyncDevice[]) => {
      const m = new Map<string, number>()
      for (const d of list) {
        const k = normModel(d.model)
        if (k) m.set(k, (m.get(k) ?? 0) + 1)
      }
      return m
    }
    const usbModelCounts = countModel(usbList)
    const otherModelCounts = countModel(otherList)
    const mergedWifiIds = new Set<string>()
    void mergedWifiIds
    const result: SyncDevice[] = usbList.map((u) => ({ ...u }))

    for (const w of otherList) {
      let targetUsb: SyncDevice | undefined
      // 1. 握手精确绑定的别名优先
      for (const u of result) {
        if (this.deviceAliases.get(w.deviceId) === u.deviceId || (w.altDeviceIds ?? []).includes(u.deviceId)) {
          targetUsb = u
          break
        }
      }
      // 2. 无歧义的同型号 1:1 匹配（同名同型号，且该型号 USB 与网络各只有一台，避免两台同款手机误合并）
      if (!targetUsb) {
        const mk = normModel(w.model)
        if (mk && (usbModelCounts.get(mk) ?? 0) === 1 && (otherModelCounts.get(mk) ?? 0) === 1) {
          const candidate = result.find((u) => normModel(u.model) === mk)
          if (candidate && (candidate.deviceName === w.deviceName || candidate.platform === w.platform)) {
            targetUsb = candidate
          }
        }
      }
      if (targetUsb) {
        mergedWifiIds.add(w.deviceId)
        targetUsb.altDeviceIds = Array.from(new Set([...(targetUsb.altDeviceIds ?? []), w.deviceId]))
        targetUsb.alsoOnWifi = true
        targetUsb.lastSeen = Math.max(targetUsb.lastSeen, w.lastSeen)
        if (!this.deviceAliases.has(w.deviceId)) this.deviceAliases.set(w.deviceId, targetUsb.deviceId)
      } else {
        result.push({ ...w })
      }
    }
    void mergedWifiIds
    return result.sort((a, b) => a.deviceName.localeCompare(b.deviceName))
  }

  /** 把任意传入的 deviceId（含已收拢的别名）解析到当前实际可连接的 this.devices 键 */
  private resolveConnectableId(deviceId: string): string | null {
    if (!deviceId || typeof deviceId !== 'string') return null
    const candidates: string[] = [deviceId]
    let cur = deviceId
    for (let hop = 0; hop < 5 && this.deviceAliases.has(cur); hop++) {
      cur = this.deviceAliases.get(cur)!
      candidates.unshift(cur)
    }
    // 若传入的是 USB 规范 ID 但 USB 已断开，回退到它的任一在线别名（WiFi）
    for (const [alias, canonical] of this.deviceAliases) {
      if (canonical === cur) candidates.push(alias)
    }
    for (const c of candidates) {
      if (this.devices.has(c)) return c
    }
    return null
  }

  getState(): SyncState {
    const devices = this.viewDevices()
    const s = this.session
    const session: SyncSessionView | null = s
      ? {
          role: s.role,
          phase: s.phase,
          peer: s.peer,
          pairCode: s.pairCode,
          summary: s.summary,
          message: s.message,
        }
      : null
    return { devices, session }
  }

  private publish(): void {
    try {
      this.deps.onState(this.getState())
    } catch {
      // 渲染进程已关闭时忽略
    }
  }

  async start(): Promise<void> {
    try {
      this.startUdp()
    } catch (err) {
      console.error('同步发现 UDP 启动失败：', err)
    }
    try {
      await this.startTcp()
    } catch (err) {
      console.error('同步传输 TCP 启动失败：', err)
    }
    // USB 数据线直连（adb forward）：找不到 adb 时静默跳过，仅用局域网
    this.adbPath = findAdb()
    if (this.adbPath) this.startUsbWatcher()
  }

  stop(): void {
    if (this.broadcastTimer) clearInterval(this.broadcastTimer)
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    if (this.usbTimer) clearInterval(this.usbTimer)
    this.broadcastTimer = null
    this.pruneTimer = null
    this.usbTimer = null
    if (this.adbPath) {
      for (const [serial, fwd] of this.usbForwards) {
        void runAdb(this.adbPath, ['-s', serial, 'forward', '--remove', `tcp:${fwd.port}`])
      }
    }
    this.usbForwards.clear()
    this.clearSessionTimer()
    this.session?.socket.destroy()
    this.session = null
    try {
      this.udp?.close()
    } catch {
      // 忽略关闭失败
    }
    this.udp = null
    try {
      this.server?.close()
    } catch {
      // 忽略关闭失败
    }
    this.server = null
  }

  /* ================= 设备发现 ================= */

  private discoveryPayload(via: 'wifi' | 'usb'): string {
    return JSON.stringify({
      type: 'squirrel-discovery',
      protoVersion: PROTO_VERSION,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: 'pc',
      model: this.model,
      version: this.deps.version,
      port: TRANSFER_PORT,
      via,
    })
  }

  private startUdp(): void {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    socket.on('error', (err) => console.error('同步发现 UDP 出错：', err))
    socket.on('message', (msg, rinfo) => this.onUdpMessage(msg.toString('utf8'), rinfo.address))
    socket.bind(DISCOVERY_PORT, () => {
      try {
        socket.setBroadcast(true)
      } catch {
        // 某些网卡不支持广播时忽略
      }
      this.udp = socket
      this.broadcastNow()
      this.broadcastTimer = setInterval(() => this.broadcastNow(), 2000)
      this.pruneTimer = setInterval(() => this.pruneDevices(), 1000)
    })
  }

  broadcastNow(): void {
    if (!this.udp) return
    try {
      const targets = ipv4BroadcastTargets()
      for (const t of targets) {
        const buf = Buffer.from(this.discoveryPayload(t.via), 'utf8')
        // 关键：每块网卡单独开一个绑定到本机该网卡 IP 的套接字来发广播，发完即关。
        // 不能共用绑定 0.0.0.0 的套接字：Windows 上这种套接字发 192.168.x.255 会被路由表带到别的虚拟网卡
        // （实测走进了 WSL 的 vEthernet），广播根本出不了 WiFi 网卡，手机就永远发现不了电脑。
        const sock = dgram.createSocket('udp4')
        let closed = false
        const close = (): void => {
          if (closed) return
          closed = true
          try {
            sock.close()
          } catch {
            // 忽略
          }
        }
        sock.on('error', close)
        sock.bind(0, t.localIp, () => {
          try {
            sock.setBroadcast(true)
            sock.send(buf, 0, buf.length, DISCOVERY_PORT, t.bcast, close)
          } catch {
            close()
          }
        })
      }
      if (targets.length === 0) {
        // 没有可用网卡时兜底发一次全网广播
        const buf = Buffer.from(this.discoveryPayload('wifi'), 'utf8')
        this.udp.send(buf, 0, buf.length, DISCOVERY_PORT, '255.255.255.255', () => {
          // 忽略错误
        })
      }
    } catch (err) {
      console.error('发送设备广播失败：', err)
    }
  }

  private onUdpMessage(text: string, host: string): void {
    try {
      const msg = JSON.parse(text) as Record<string, unknown>
      if (!msg || msg.type !== 'squirrel-discovery') return
      if (typeof msg.deviceId !== 'string' || !isSafeId(msg.deviceId)) return
      if (msg.deviceId === this.deviceId) return
      if (Number(msg.protoVersion) !== PROTO_VERSION) return
      const deviceId = msg.deviceId
      const via: 'wifi' | 'usb' = msg.via === 'usb' ? 'usb' : 'wifi'
      const prev = this.devices.get(deviceId)
      const rawPort = typeof msg.port === 'number' ? msg.port : Number(msg.port)
      const port = Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535 ? rawPort : TRANSFER_PORT
      const device: SyncDevice = {
        deviceId,
        deviceName: safeText(msg.deviceName, '未知设备', 60),
        platform: msg.platform === 'android' ? 'android' : 'pc',
        model: safeText(msg.model, '', 60),
        version: safeText(msg.version, '', 32),
        port,
        via: prev && prev.via === 'usb' ? 'usb' : via,
        host,
        lastSeen: Date.now(),
      }
      this.devices.set(deviceId, device)
      // 收到对方广播后顺手单播回一个自己的广播（每台设备 3 秒最多回一次）：
      // 有些网络/省电策略会拦掉某一方向的广播，靠这个单播回复对方也能发现这台电脑
      if (device.via !== 'usb') {
        const lastReply = this.lastReplyAt.get(deviceId) ?? 0
        if (Date.now() - lastReply > 3000) {
          this.lastReplyAt.set(deviceId, Date.now())
          const payload = Buffer.from(this.discoveryPayload('wifi'), 'utf8')
          this.udp?.send(payload, 0, payload.length, DISCOVERY_PORT, host, () => {
            // 忽略错误
          })
        }
      }
      this.publish()
    } catch {
      // 忽略不是本协议的广播
    }
  }

  private pruneDevices(): void {
    const now = Date.now()
    let changed = false
    for (const [id, device] of this.devices) {
      // USB 设备由 adb 轮询保活，不走 UDP 心跳淘汰
      if (device.via === 'usb') continue
      if (now - device.lastSeen > 10_000) {
        this.devices.delete(id)
        changed = true
      }
    }
    if (changed) this.publish()
  }

  /* ================= USB 数据线直连（adb forward） ================= */

  private startUsbWatcher(): void {
    const tick = async () => {
      if (this.usbPolling) return
      this.usbPolling = true
      try {
        await this.pollUsbDevices()
      } catch {
        // 忽略本轮 adb 查询失败
      } finally {
        this.usbPolling = false
      }
    }
    void tick()
    this.usbTimer = setInterval(() => {
      void tick()
    }, 2500)
  }

  private allocFreePort(): Promise<number> {
    return new Promise((resolve) => {
      const srv = net.createServer()
      srv.once('error', () => resolve(TRANSFER_PORT + 1))
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address()
        const port = addr && typeof addr === 'object' ? addr.port : TRANSFER_PORT + 1
        srv.close(() => resolve(port))
      })
    })
  }

  /** 轮询 adb devices：每台已授权的安卓机建一条 adb forward 隧道，映射成 via:'usb' 的附近设备 */
  private async pollUsbDevices(): Promise<void> {
    const adb = this.adbPath
    if (!adb) return
    const out = await runAdb(adb, ['devices', '-l'])
    const seen = new Set<string>()
    const lines = out.split(/\r?\n/).slice(1)
    for (const line of lines) {
      const m = line.trim().match(/^(\S+)\s+device\b(.*)$/)
      if (!m) continue
      const serial = m[1]
      const rest = m[2] ?? ''
      const modelMatch = rest.match(/model:(\S+)/)
      const model = modelMatch ? modelMatch[1].replace(/_/g, ' ') : 'Android'
      const deviceName = `手机 ${model}`

      let entry = this.usbForwards.get(serial)
      if (!entry) {
        // 首次见到这台手机时，先清掉上次异常退出遗留的 tcp:* -> tcp:38472 转发
        if (!this.usbCleaned.has(serial)) {
          this.usbCleaned.add(serial)
          const list = await runAdb(adb, ['-s', serial, 'forward', '--list'])
          for (const row of list.split(/\r?\n/)) {
            const fm = row.trim().match(/^\S+\s+tcp:(\d+)\s+tcp:38472$/)
            if (fm) await runAdb(adb, ['-s', serial, 'forward', '--remove', `tcp:${fm[1]}`])
          }
        }
        const port = await this.allocFreePort()
        const res = await runAdb(adb, ['-s', serial, 'forward', `tcp:${port}`, `tcp:${TRANSFER_PORT}`])
        if (!res.trim()) {
          // 转发失败：可能是未授权或设备刚断开，下一轮再试
          await runAdb(adb, ['-s', serial, 'forward', '--remove', `tcp:${port}`])
          continue
        }
        entry = { port, deviceName }
        this.usbForwards.set(serial, entry)
      }
      seen.add(serial)
      const deviceId = `usb_${serial}`
      const prev = this.devices.get(deviceId)
      this.devices.set(deviceId, {
        deviceId,
        deviceName: entry.deviceName,
        platform: 'android',
        model,
        version: '',
        port: entry.port,
        via: 'usb',
        host: '127.0.0.1',
        lastSeen: Date.now(),
      })
      if (!prev || prev.port !== entry.port || prev.deviceName !== entry.deviceName) this.publish()
    }
    for (const [serial, entry] of [...this.usbForwards]) {
      if (seen.has(serial)) continue
      this.usbForwards.delete(serial)
      this.usbCleaned.delete(serial)
      const deviceId = `usb_${serial}`
      this.devices.delete(deviceId)
      void runAdb(adb, ['-s', serial, 'forward', '--remove', `tcp:${entry.port}`])
      this.publish()
    }
  }

  /* ================= TCP 传输与配对 ================= */

  private startTcp(): Promise<void> {
    return new Promise((resolve) => {
      this.server = net.createServer((socket) => this.onIncomingSocket(socket))
      this.server.on('error', (err) => {
        console.error('同步传输 TCP 监听失败：', err)
        resolve()
      })
      this.server.listen(TRANSFER_PORT, '0.0.0.0', () => resolve())
    })
  }

  private writeJson(socket: net.Socket, payload: unknown): void {
    try {
      socket.write(`${JSON.stringify(payload)}\n`)
    } catch {
      // 连接已断开
    }
  }

  private onIncomingSocket(socket: net.Socket): void {
    socket.setNoDelay(true)
    const active = this.session && this.session.phase !== 'done' && this.session.phase !== 'error'
    if (active) {
      this.writeJson(socket, { type: 'busy', deviceName: this.deviceName })
      socket.end()
      return
    }
    if (this.session) {
      // 上一轮已结束（done/error）但界面还没关：直接让位给新连接
      this.clearSessionTimer()
      this.session.socket.destroy()
      this.session = null
    }
    const sess: SocketSession = {
      role: 'responder',
      phase: 'connecting',
      peer: { deviceId: '', deviceName: '未知设备', platform: '', model: '', via: '' },
      pairCode: '',
      socket,
      lineParts: [],
      lineBytes: 0,
    }
    this.session = sess
    this.attachSocket(sess)
    this.setSessionTimer(sess, 5000, '对方没有完成握手')
    this.publish()
  }

  connect(deviceId: string): { ok: boolean; message?: string } {
    const resolvedId = this.resolveConnectableId(deviceId)
    const device = resolvedId ? this.devices.get(resolvedId) : undefined
    if (!device) return { ok: false, message: '设备已离线，请重新扫描' }
    const active = this.session && this.session.phase !== 'done' && this.session.phase !== 'error'
    if (active) return { ok: false, message: '当前正在连接或传输中' }
    if (this.session) {
      this.clearSessionTimer()
      this.session.socket.destroy()
      this.session = null
    }
    const socket = net.connect({ host: device.host, port: device.port })
    const sess: SocketSession = {
      role: 'initiator',
      phase: 'connecting',
      peer: {
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        platform: device.platform,
        model: device.model,
        via: device.via,
      },
      pairCode: String(randomInt(0, 1000000)).padStart(6, '0'),
      socket,
      lineParts: [],
      lineBytes: 0,
    }
    this.session = sess
    this.attachSocket(sess)
    this.setSessionTimer(sess, 10_000, '连接对方失败，请确认在同一 WiFi 或已开启 USB 网络共享')
    this.publish()
    return { ok: true }
  }

  private attachSocket(sess: SocketSession): void {
    const socket = sess.socket
    const LF = 0x0a
    socket.on('connect', () => {
      if (this.session !== sess) return
      if (sess.role !== 'initiator') return
      sess.phase = 'waiting-peer'
      this.writeJson(socket, {
        type: 'hello',
        protoVersion: PROTO_VERSION,
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        platform: 'pc',
        model: this.model,
        version: this.deps.version,
        pairCode: sess.pairCode,
        via: sess.peer.via || 'wifi',
      })
      this.setSessionTimer(sess, 120_000, '等待对方确认配对码超时')
      this.publish()
    })
    socket.on('data', (chunk: Buffer) => {
      if (this.session !== sess) return
      // 上限门禁前置到入队之前：lineBytes + chunk 超限直接断连，不为攻击流量分配额外缓冲
      if (sess.lineBytes + chunk.length > MAX_FRAME_BYTES) {
        try {
          this.writeJson(socket, { type: 'error', message: '数据帧超出大小限制' })
        } catch {
          // 忽略
        }
        this.fail('对方发送的数据超出单帧大小上限，已断开连接')
        sess.lineParts = []
        sess.lineBytes = 0
        return
      }
      // O(n) 时间 + O(n) 内存 + 追加零拷贝：只在当前新 chunk 内找 \n（0x0A 不会出现在 UTF-8 多字节序列内部），段用 subarray 引用
      let segStart = 0
      let idx = chunk.indexOf(LF, segStart)
      while (idx >= 0) {
        const seg = chunk.subarray(segStart, idx)
        sess.lineParts.push(seg)
        sess.lineBytes += seg.length
        const lineBuf = sess.lineParts.length === 1 ? sess.lineParts[0] : Buffer.concat(sess.lineParts, sess.lineBytes)
        sess.lineParts = []
        sess.lineBytes = 0
        const line = lineBuf.toString('utf8').trim()
        if (line) this.onSocketMessage(sess, line)
        if (this.session !== sess) return
        segStart = idx + 1
        idx = chunk.indexOf(LF, segStart)
      }
      if (segStart < chunk.length) {
        sess.lineParts.push(chunk.subarray(segStart))
        sess.lineBytes += chunk.length - segStart
      }
    })
    socket.on('error', () => {
      // close 事件里统一处理
    })
    socket.on('close', () => this.onSocketClosed(sess))
  }

  private onSocketClosed(sess: SocketSession): void {
    if (this.session !== sess) return
    if (sess.phase === 'done' || sess.phase === 'error') return
    this.fail('连接已断开')
  }

  private setSessionTimer(sess: SocketSession, ms: number, message: string): void {
    if (sess.timer) clearTimeout(sess.timer)
    sess.timer = setTimeout(() => {
      if (this.session !== sess) return
      this.fail(message)
    }, ms)
  }

  private clearSessionTimer(): void {
    if (this.session?.timer) {
      clearTimeout(this.session.timer)
      this.session.timer = null
    }
  }

  private fail(message: string): void {
    const sess = this.session
    if (!sess) return
    if (sess.timer) {
      clearTimeout(sess.timer)
      sess.timer = null
    }
    sess.phase = 'error'
    sess.message = message
    try {
      sess.socket.destroy()
    } catch {
      // 忽略
    }
    this.publish()
  }

  private onSocketMessage(sess: SocketSession, line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (!msg || typeof msg.type !== 'string') return
    switch (msg.type) {
      case 'hello': {
        if (sess.role !== 'responder' || sess.phase !== 'connecting') return
        if (Number(msg.protoVersion) !== PROTO_VERSION) {
          this.writeJson(sess.socket, { type: 'error', message: '版本不兼容，请升级松鼠' })
          this.fail('对方版本不兼容，请升级')
          return
        }
        if (typeof msg.deviceId !== 'string' || !isSafeId(msg.deviceId) || msg.deviceId === this.deviceId) {
          this.writeJson(sess.socket, { type: 'error', message: '非法的设备标识' })
          this.fail('对方设备标识不合法')
          return
        }
        sess.peer = {
          deviceId: msg.deviceId,
          deviceName: safeText(msg.deviceName, '未知设备', 80),
          platform: safeText(msg.platform, '', 20),
          model: safeText(msg.model, '', 60),
          via: msg.via === 'usb' ? 'usb' : 'wifi',
        }
        // 如果广播或 adb 已经标记了连接方式，就沿用（例如手机经 adb 反向连接时）
        const known = this.devices.get(sess.peer.deviceId)
        if (known) sess.peer.via = known.via
        sess.pairCode = safeText(msg.pairCode, '', 12).replace(/\D/g, '').slice(0, 6)
        sess.phase = 'incoming'
        this.setSessionTimer(sess, 120_000, '配对码确认超时')
        this.publish()
        return
      }
      case 'pair': {
        if (sess.role !== 'initiator' || sess.phase !== 'waiting-peer') return
        if (sess.timer) {
          clearTimeout(sess.timer)
          sess.timer = null
        }
        if (msg.accepted === true) {
          sess.paired = true
          sess.phase = 'connected'
          this.setSessionTimer(sess, 60_000, '等待选择操作超时')
          // USB 连接对端在 pair 里带回真实 deviceId，建立 WiFi ↔ USB 精确别名绑定
          if (typeof msg.deviceId === 'string' && isSafeId(msg.deviceId) && msg.deviceId !== this.deviceId) {
            if (sess.peer.deviceId.startsWith('usb_') || sess.peer.via === 'usb') {
              this.deviceAliases.set(msg.deviceId, sess.peer.deviceId)
            }
          }
          this.publish()
        } else {
          this.fail('对方拒绝了连接')
        }
        return
      }
      case 'busy':
        this.fail('对方正忙，稍后再试')
        return
      case 'action':
        // 已连接后任意一方都可以选操作：发起 connection 的一方不再垄断「点按钮」的权利
        if (sess.phase !== 'connected') return
        {
          const action = msg.action === 'send' || msg.action === 'receive' || msg.action === 'sync' ? msg.action : null
          if (!action) return
          sess.chooser = false
          sess.action = action
          sess.sourceVaultId = typeof msg.vaultId === 'string' && isSafeId(msg.vaultId) ? msg.vaultId : undefined
          sess.phase = 'transferring'
          this.setSessionTimer(sess, 60_000, '传输超时')
          this.publish()
          if (action === 'receive') {
            const vaults = [...this.service.listVaults()].sort((a, b) => b.updatedAt - a.updatedAt)
            const requested = sess.sourceVaultId ? vaults.find((v) => v.id === sess.sourceVaultId) : undefined
            const first = requested ?? vaults[0]
            if (!first) {
              this.writeJson(sess.socket, { type: 'result', ok: false, error: '电脑上还没有保险库' })
              this.fail('电脑上还没有保险库')
              return
            }
            const pkg = this.service.exportVault(first.id)
            this.writeJson(sess.socket, { type: 'vault', vault: pkg })
          }
        }
        return
      case 'vault': {
        // 安全门禁：只有完成配对、已协商同步动作并进入 transferring，且传输方向合法时才允许导入 vault 帧。
        // incoming（用户还没点接受配对）、waiting-peer、未协商 action 的 connected 阶段一律拒绝写入！
        const allowedDirection =
          sess.action !== undefined &&
          ((sess.chooser === false && (sess.action === 'send' || sess.action === 'sync')) ||
            (sess.chooser === true && sess.action === 'receive'))
        if (sess.phase !== 'transferring' || !sess.action || !sess.peer.deviceId || !allowedDirection) {
          this.writeJson(sess.socket, {
            type: 'error',
            code: 'invalid_session_state',
            message: '当前会话未处于已配对的同步传输阶段，拒绝接收保险库数据',
          })
          this.fail('已拦截越权的数据写入（需先完成配对确认并协商同步操作）')
          return
        }
        // 接收对方发来的导出包：对方选 send/sync 时推过来，或对方选 receive 时按它的请求发过来
        try {
          const localTarget =
            sess.chooser === true &&
            sess.action === 'receive' &&
            sess.vaultId &&
            this.service.listVaults().some((v) => v.id === sess.vaultId)
              ? sess.vaultId
              : undefined
          const res = this.service.importVaultPackage(msg.vault, localTarget)
          sess.summary = res.summary
          this.deps.onChange()
          if (sess.action === 'sync' && sess.chooser === false) {
            const merged = this.service.exportVault(res.vaultId)
            this.writeJson(sess.socket, { type: 'result', ok: true, summary: res.summary, vault: merged })
          } else {
            this.writeJson(sess.socket, { type: 'result', ok: true, summary: res.summary })
          }
          if (sess.timer) {
            clearTimeout(sess.timer)
            sess.timer = null
          }
          sess.phase = 'done'
          this.publish()
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          this.writeJson(sess.socket, { type: 'result', ok: false, error: message })
          this.fail(`导入失败：${message}`)
        }
        return
      }
      case 'result': {
        if (sess.phase !== 'transferring') return
        if (msg.ok === false) {
          this.fail(String(msg.error ?? '传输失败'))
          return
        }
        if (sess.chooser === true && sess.action === 'sync' && msg.vault) {
          try {
            const res = this.service.importVaultPackage(msg.vault)
            // 双向同步的发起方：本机导入统计 + 对方回报的导入统计，合起来才是「这次同步总共新增/更新了多少条」
            const peer = normalizeSummary(msg.summary)
            sess.summary = {
              added: res.summary.added + peer.added,
              updated: res.summary.updated + peer.updated,
              categories: res.summary.categories || peer.categories,
            }
            this.deps.onChange()
          } catch (err) {
            this.fail(`导入失败：${err instanceof Error ? err.message : String(err)}`)
            return
          }
        } else if (msg.summary && typeof msg.summary === 'object') {
          sess.summary = normalizeSummary(msg.summary)
        }
        if (sess.timer) {
          clearTimeout(sess.timer)
          sess.timer = null
        }
        sess.phase = 'done'
        this.publish()
        return
      }
      case 'error':
        this.fail(String(msg.message ?? '对方出错'))
        return
      case 'bye':
        if (sess.phase !== 'done') this.fail('对方已断开连接')
        return
      default:
        return
    }
  }

  acceptPair(): { ok: boolean; message?: string } {
    const sess = this.session
    if (!sess || sess.role !== 'responder' || sess.phase !== 'incoming') {
      return { ok: false, message: '当前没有待确认的连接请求' }
    }
    if (sess.timer) {
      clearTimeout(sess.timer)
      sess.timer = null
    }
    this.writeJson(sess.socket, {
      type: 'pair',
      accepted: true,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      platform: 'pc',
      model: this.model,
      version: this.deps.version,
      via: sess.peer.via || 'wifi',
    })
    sess.phase = 'connected'
    sess.paired = true
    this.setSessionTimer(sess, 60_000, '等待对方选择操作超时')
    this.publish()
    return { ok: true }
  }

  rejectPair(): { ok: boolean } {
    const sess = this.session
    if (!sess) return { ok: false }
    if (sess.phase === 'incoming') this.writeJson(sess.socket, { type: 'pair', accepted: false })
    return this.cancel()
  }

  chooseAction(action: SyncAction, vaultId?: string): { ok: boolean; message?: string } {
    const sess = this.session
    // 不管本机是发起方还是接受方，只要已连接就能点两个「从电脑同步到手机 / 从手机同步到电脑」按钮
    if (!sess || sess.phase !== 'connected') {
      return { ok: false, message: '当前没有已建立的连接' }
    }
    if (action !== 'send' && action !== 'receive' && action !== 'sync') {
      return { ok: false, message: '不支持的同步操作' }
    }
    let pkg: VaultExportPackage | null = null
    if (action === 'send' || action === 'sync') {
      if (!vaultId || !this.service.listVaults().some((v) => v.id === vaultId)) {
        return { ok: false, message: '请选择要使用的保险库' }
      }
      pkg = this.service.exportVault(vaultId) as VaultExportPackage
      sess.vaultId = vaultId
    } else {
      // receive：记住本机用户选中的目标库，收到对端包后合并进它（不改动线上 action 帧字段，保持与手机端协议兼容）
      sess.vaultId = vaultId && this.service.listVaults().some((v) => v.id === vaultId) ? vaultId : undefined
    }
    if (sess.timer) {
      clearTimeout(sess.timer)
      sess.timer = null
    }
    sess.chooser = true
    sess.action = action
    sess.phase = 'transferring'
    this.setSessionTimer(sess, 60_000, '传输超时')
    this.publish()
    this.writeJson(sess.socket, { type: 'action', action, vaultId: action === 'receive' ? undefined : vaultId })
    if (pkg) this.writeJson(sess.socket, { type: 'vault', vault: pkg })
    return { ok: true }
  }

  rescan(): void {
    this.broadcastNow()
  }

  cancel(): { ok: boolean } {
    const sess = this.session
    if (!sess) return { ok: false }
    if (sess.timer) {
      clearTimeout(sess.timer)
      sess.timer = null
    }
    try {
      this.writeJson(sess.socket, { type: 'bye' })
      sess.socket.destroy()
    } catch {
      // 忽略
    }
    this.session = null
    this.publish()
    return { ok: true }
  }
}