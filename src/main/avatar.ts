import fs from 'node:fs'
import path from 'node:path'
import { nativeImage } from 'electron'
import { BUILTIN_LOGO_CATALOG } from '../shared/builtinLogosMeta'
import type { AvatarProcessInput, AvatarProcessResult } from '../shared/types'
import { AppError, type VaultService, normalizeAvatar, safeAvatar } from './service'
import { computeCropRect } from '../shared/cropRect'

export { computeCropRect }

/** 头像极大约束：≤ 12KB，与手机端一致 */
export const AVATAR_MAX_BYTES = 12 * 1024

/**
 * ① 裁剪 → ② 极限压缩（纯内存，绝不把原始大图写进磁盘）。
 * 尺寸阶梯 192→160→128，JPEG 质量阶梯 82→32，直到 ≤ 12KB。
 */
export function compressAvatarImage(
  input: Buffer,
  opts: { cropX?: number; cropY?: number; cropSize?: number; maxBytes?: number } = {},
) {
  const maxBytes = opts.maxBytes ?? AVATAR_MAX_BYTES
  const raw = nativeImage.createFromBuffer(input)
  if (raw.isEmpty()) throw new AppError('invalid_args', '图片无法解码（请提供 PNG / JPEG / WebP 图片）')

  // 统一转成 scaleFactor=1 的真实像素位图，防止高分屏下 DIP 坐标偏移
  const rawSize = raw.getSize()
  const longest = Math.max(rawSize.width, rawSize.height)
  const preScale = longest > 1600 ? 1600 / longest : 1
  const w0 = Math.max(1, Math.round(rawSize.width * preScale))
  const h0 = Math.max(1, Math.round(rawSize.height * preScale))
  const scaledToWork = raw.resize({ width: w0, height: h0, quality: 'best' })
  const bmp = scaledToWork.toBitmap()
  const src = nativeImage.createFromBitmap(bmp, { width: w0, height: h0, scaleFactor: 1.0 })

  const rect = computeCropRect(w0, h0, opts.cropX, opts.cropY, opts.cropSize)
  const cropped = src.crop(rect)

  const sizeLadder = Array.from(new Set([192, 160, 128]))
  const qualityLadder = [82, 74, 64, 56, 48, 40, 32]
  let best: Buffer | null = null
  let chosenDim = 192
  outer: for (const dim of sizeLadder) {
    const scaled = cropped.resize({ width: dim, height: dim, quality: 'best' })
    for (const q of qualityLadder) {
      const out = scaled.toJPEG(q)
      best = out
      chosenDim = dim
      if (out.length <= maxBytes) break outer
    }
  }
  const resultBytes = best ?? Buffer.alloc(0)
  const b64 = resultBytes.toString('base64')
  return {
    bytes: resultBytes,
    dataUri: `data:image/jpeg;base64,${b64}`,
    mimeType: 'image/jpeg',
    width: chosenDim,
    height: chosenDim,
    cropLeftPx: rect.x,
    cropTopPx: rect.y,
    cropSizePx: rect.width,
  }
}

function findVaultIdForEntry(service: VaultService, entryId: string): string | null {
  for (const v of service.listVaults()) {
    const snap = service.getVault(v.id)
    if (snap.data.entries.some((e) => e.id === entryId)) return v.id
  }
  return null
}

function validateCropParams(input: AvatarProcessInput): void {
  for (const key of ['cropX', 'cropY', 'cropSize'] as const) {
    const val = input[key]
    if (val !== undefined && (typeof val !== 'number' || !Number.isFinite(val))) {
      throw new AppError('invalid_args', `${key} 必须是有限数字`)
    }
  }
  if (input.cropSize !== undefined && (input.cropSize <= 0 || input.cropSize > 1)) {
    throw new AppError('invalid_args', 'cropSize 必须在 0（不含）到 1（含）之间')
  }
}

/**
 * 头像统一入口（同时供渲染层 IPC 与本地 HTTP API 调用，保证 UI 与命令行行为一致）。
 * 流程：① 裁剪 → ② 极限压缩 → ③ 只使用压缩后的版本替换头像引用（内存中的原图引用处理完即释放，不落盘原图）。
 * 安全红线：sourceFilePath + replaceOriginalFile（删除用户磁盘原图文件）属于高危操作，
 * 默认一律拒绝；HTTP API 与常规 IPC 都不传 allowSourceFileReplace，因此任何接口都无法借此删除用户磁盘文件。
 */
export function applyAvatarProcess(
  service: VaultService,
  input: AvatarProcessInput,
  options: { allowSourceFileReplace?: boolean } = {},
): AvatarProcessResult {
  if (!input || typeof input !== 'object') throw new AppError('invalid_args', '头像参数必须是对象')
  validateCropParams(input)
  if (input.sourceFilePath || input.replaceOriginalFile) {
    if (!options.allowSourceFileReplace) {
      throw new AppError(
        'forbidden_operation',
        '安全策略禁止通过接口读取并删除磁盘原始图片文件；请改用 imageBase64 内存压缩（原图保持不动）',
        403,
      )
    }
    if (typeof input.sourceFilePath !== 'string' || !/\.(png|jpe?g|webp|bmp|gif)$/i.test(input.sourceFilePath.trim())) {
      throw new AppError('invalid_args', '原始文件必须是图片格式（png/jpg/jpeg/webp/bmp/gif）')
    }
  }
  const logo = typeof input.logo === 'string' ? input.logo.trim() : ''
  if (logo) {
    if (!BUILTIN_LOGO_CATALOG.some((l) => l.key === logo)) {
      throw new AppError('invalid_args', `未知内置 Logo：${logo}`)
    }
    const avatar = `logo:${logo}`
    const { target, id } = applyTargetIfRequested(service, avatar, input)
    return {
      ok: true,
      mode: target ? 'builtin_logo' : 'builtin_logo',
      target,
      id,
      avatar,
      originalWrittenToDisk: false,
    }
  }

  const b64 = (input.imageBase64 ?? '').replace(/^data:image\/[a-zA-Z+.-]+;base64,/, '').trim()
  let rawBuf: Buffer
  let fileModeInfo: Pick<AvatarProcessResult, 'originalFileSize' | 'originalFileDeleted' | 'originalFileStillExists' | 'compressedFilePath'> = {}
  if (input.sourceFilePath && input.replaceOriginalFile) {
    const srcPath = input.sourceFilePath.trim()
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      throw new AppError('invalid_args', `原始图片文件不存在：${srcPath}`)
    }
    if (fs.statSync(srcPath).size > 50 * 1024 * 1024) {
      throw new AppError('invalid_args', '原始图片文件过大（超过 50MB）')
    }
    rawBuf = fs.readFileSync(srcPath)
    fileModeInfo.originalFileSize = rawBuf.length
  } else {
    if (!b64 || typeof b64 !== 'string') throw new AppError('invalid_args', '需要 imageBase64 或 logo 参数')
    if (b64.length > 42 * 1024 * 1024) throw new AppError('invalid_args', '图片过大（base64 超过 42MB）', 413)
    rawBuf = Buffer.from(b64, 'base64')
  }
  if (!rawBuf.length) throw new AppError('invalid_args', '图片字节为空')

  const out = compressAvatarImage(rawBuf, {
    cropX: input.cropX,
    cropY: input.cropY,
    cropSize: input.cropSize,
  })
  // 校验压缩结果一定是合法的压缩头像字符串，拒绝超大原图直接入库
  const checkedAvatar = normalizeAvatar(out.dataUri)
  const { target, id } = applyTargetIfRequested(service, checkedAvatar, input)
  if (input.sourceFilePath && input.replaceOriginalFile) {
    // ③ 替换原图：先把压缩后的版本写入新文件并确认非空，然后才删除原始大图
    const srcPath = input.sourceFilePath.trim()
    const parsedPath = path.parse(srcPath)
    const outPath = path.join(parsedPath.dir, `${parsedPath.name}.compressed.jpg`)
    fs.writeFileSync(outPath, out.bytes)
    const outSize = fs.statSync(outPath).size
    if (outSize !== out.bytes.length || outSize === 0) {
      throw new AppError('internal_error', '压缩文件写入校验失败，已中止删除原图', 500)
    }
    fs.unlinkSync(srcPath)
    fileModeInfo = {
      originalFileSize: fileModeInfo.originalFileSize,
      originalFileDeleted: !fs.existsSync(srcPath),
      originalFileStillExists: fs.existsSync(srcPath),
      compressedFilePath: outPath,
    }
  }
  const savedPercent = rawBuf.length > 0 ? Math.max(0, Math.round((1 - out.bytes.length / rawBuf.length) * 1000) / 10) : 0
  return {
    ok: true,
    mode: target ? 'image_compress_replace' : 'image_compress_only',
    target,
    id,
    avatar: checkedAvatar,
    dataUri: checkedAvatar,
    mimeType: out.mimeType,
    width: out.width,
    height: out.height,
    sourceBytes: rawBuf.length,
    compressedBytes: out.bytes.length,
    savedPercent,
    cropLeftPx: out.cropLeftPx,
    cropTopPx: out.cropTopPx,
    cropSizePx: out.cropSizePx,
    originalWrittenToDisk: !(input.sourceFilePath && input.replaceOriginalFile),
    ...fileModeInfo,
  }
}

function applyTargetIfRequested(service: VaultService, avatar: string, input: AvatarProcessInput) {
  const target: string | undefined = input.target as string | undefined
  if (target !== undefined && target !== '' && target !== 'vault' && target !== 'entry') {
    throw new AppError('invalid_args', "target 只能是 'entry' 或 'vault'")
  }
  if (target === 'vault') {
    // 安全：绝不静默回退写入「第一个保险库」，必须显式给出目标 ID
    const vid = (typeof input.vaultId === 'string' ? input.vaultId.trim() : '') || (typeof input.idHint === 'string' ? input.idHint.trim() : '')
    if (!vid) throw new AppError('invalid_args', 'target=vault 时必须显式提供 vaultId（不会默认写入第一个保险库）')
    service.getVaultMeta(vid)
    service.updateVault(vid, { avatar })
    return { target: 'vault', id: vid }
  }
  if (target === 'entry') {
    const eid = (typeof input.entryId === 'string' ? input.entryId.trim() : '') || (typeof input.idHint === 'string' ? input.idHint.trim() : '')
    // 安全：绝不静默回退写入「第一条密码项」，必须显式给出 entryId
    if (!eid) throw new AppError('invalid_args', 'target=entry 时必须显式提供 entryId（不会默认写入第一条密码项）')
    const vid = (typeof input.vaultId === 'string' ? input.vaultId.trim() : '') || findVaultIdForEntry(service, eid)
    if (!vid) throw new AppError('not_found', `找不到密码项：${eid}`, 404)
    service.getVaultMeta(vid)
    service.updateEntry(vid, eid, { avatar }, 'api')
    return { target: 'entry', id: eid }
  }
  return { target: undefined, id: undefined }
}

/** 给远端合并时用的安全头像清洗 */
export { safeAvatar }
