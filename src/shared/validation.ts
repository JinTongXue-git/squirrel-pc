/**
 * 跨主进程各模块共用的输入安全校验（单一事实来源）。
 * 纯函数、不依赖 Electron / fs，便于单元测试与复用。
 */

import { AppError } from './errors'

export class ValidationError extends AppError {
  constructor(code: string, message: string, status = 400) {
    super(code, message, status)
    this.name = 'ValidationError'
  }
}

const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'])

/** 严格安全 ID：仅字母、数字、下划线、连字符，1~80 位，拒绝路径分隔符、点号、NUL、原型键 */
export function isSafeId(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length >= 1 &&
    v.length <= 80 &&
    /^[A-Za-z0-9_-]+$/.test(v) &&
    !RESERVED_KEYS.has(v)
  )
}

export function assertSafeId(v: unknown, label = 'ID'): string {
  if (!isSafeId(v)) throw new ValidationError('invalid_args', `${label}不合法（只允许 1~80 位字母、数字、下划线或连字符）`)
  return v
}

const MAX_AVATAR_CHARS = 60_000

/** 头像只接受内置 logo:<key> 或压缩后的 data:image/(webp|jpeg|jpg|png);base64,...（解码后 ≤24KB） */
export function normalizeAvatar(raw: string | undefined | null): string {
  const v = (raw ?? '').trim()
  if (!v) return ''
  if (v.length > MAX_AVATAR_CHARS) {
    throw new ValidationError('invalid_args', '头像数据过大：请先使用头像处理接口裁剪并极限压缩（目标 ≤12KB）')
  }
  if (/^logo:[a-z0-9_-]{1,32}$/i.test(v)) return v
  if (/^data:image\/(webp|jpeg|jpg|png);base64,[A-Za-z0-9+/=]+$/.test(v)) {
    const approxBytes = Math.floor(((v.length - v.indexOf(',') - 1) * 3) / 4)
    if (approxBytes > 24 * 1024) {
      throw new ValidationError(
        'invalid_args',
        `头像图片过大（约 ${Math.round(approxBytes / 1024)}KB）：请先用头像处理接口压缩到 12KB 以内`,
      )
    }
    return v
  }
  throw new ValidationError('invalid_args', '头像格式不合法：仅支持内置 logo:<key> 或压缩后的 data:image/...')
}

/** 合并远端包 / 读取本地版本快照时：非法头像静默清洗为空串 */
export function safeAvatar(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    return normalizeAvatar(raw)
  } catch {
    return ''
  }
}

/** 官网地址：补全 https://，只接受 http/https，拒绝 javascript:/file:/data:/intent: 等一切其他协议 */
export function normalizeUrl(raw: string | undefined | null): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  if (value.length > 2000) throw new ValidationError('invalid_args', '官网地址过长')
  if (/\s/.test(value)) throw new ValidationError('invalid_args', `官网地址包含空白字符：${raw}`)
  // 带非 http(s) 协议头时直接拒绝（包括 javascript:、file:、intent: 等）
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:\/\//i.test(value)) {
    throw new ValidationError('invalid_args', `官网地址不合法：${raw}`)
  }
  const withProto = /^https?:\/\//i.test(value) ? value : `https://${value}`
  try {
    const u = new URL(withProto)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol')
    if (!u.hostname) throw new Error('bad hostname')
    return withProto
  } catch {
    throw new ValidationError('invalid_args', `官网地址不合法：${raw}`)
  }
}

/** 合并远端数据时：非法或非字符串 URL 一律清洗为 ''，绝不让 javascript: 之类脏地址落盘 */
export function safeUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    return normalizeUrl(raw)
  } catch {
    return ''
  }
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/
const HEX_COLOR_SHORT = /^#[0-9a-fA-F]{3}$/

/**
 * 颜色校验：仅接受安全色值（#RRGGBB / #RGB / 安卓的 #start-#end 渐变对 / 仅含安全 token 的 linear-gradient），
 * 拒绝 url(...) 外链、表达式或分号注入。非法时抛 ValidationError。
 */
export function normalizeColor(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('invalid_args', '颜色格式不合法')
  const v = raw.trim()
  if (HEX_COLOR.test(v) || HEX_COLOR_SHORT.test(v)) return v
  const pair = v.match(/^(#[0-9a-fA-F]{3,6})\s*-\s*(#[0-9a-fA-F]{3,6})$/)
  if (pair) return `linear-gradient(135deg,${pair[1]},${pair[2]})`
  if (/^linear-gradient\(/i.test(v) && v.endsWith(')')) {
    const inner = v.slice(v.indexOf('(') + 1, -1)
    const parts = inner.split(',').map((p) => p.trim())
    if (parts.length >= 2 && parts.length <= 8) {
      const validParts = parts.every((p, idx) => {
        if (idx === 0 && /^(?:to\s+[a-z\s]+|\d{1,3}(?:\.\d+)?deg)$/i.test(p)) return true
        return /^(?:#[0-9a-fA-F]{3,6}|[a-z]{3,10})(?:\s+\d{1,3}(?:\.\d+)?%)?$/.test(p)
      })
      if (validParts && !/url|expression|javascript|var\(/i.test(v)) return v
    }
  }
  throw new ValidationError('invalid_args', '颜色格式不合法：仅支持 #RRGGBB 或安全的渐变颜色')
}

export function safeColor(raw: unknown, fallback: string): string {
  try {
    return normalizeColor(raw)
  } catch {
    return fallback
  }
}
