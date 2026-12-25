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

/**
 * 头像统一入口（同时供渲染层 IPC 与本地 HTTP API 调用，保证 UI 与命令行行为一致）。
 * 流程：① 裁剪 → ② 极限压缩 → ③ 只使用压缩后的版本替换原图（内存中的原图引用处理完即释放，不落盘）。
 */
export function applyAvatarProcess(service: VaultService, input: AvatarProcessInput): AvatarProcessResult {
  const logo = input.logo?.trim()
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
    rawBuf = fs.readFileSync(srcPath)
    fileModeInfo.originalFileSize = rawBuf.length
  } else {
    if (!b64) throw new AppError('invalid_args', '需要 imageBase64、sourceFilePath(+replaceOriginalFile=true) 或 logo 参数')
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
  const target = input.target
  if (target === 'vault') {
    let vid = input.vaultId?.trim()
    if (!vid && input.idHint?.trim()) vid = input.idHint.trim()
    if (!vid) vid = service.listVaults()[0]?.id
    if (!vid) throw new AppError('invalid_args', '没有可写入的保险库，请传 vaultId')
    service.updateVault(vid, { avatar })
    return { target: 'vault', id: vid }
  }
  if (target === 'entry') {
    const eid = input.entryId?.trim() || input.idHint?.trim()
    if (!eid) {
      // 未指定 id 时自动选目标库（或第一个库）第一个未删除密码项
      const vid = input.vaultId?.trim() || service.listVaults()[0]?.id
      if (!vid) throw new AppError('invalid_args', '还没有密码项可写入头像')
      const first = service.listEntries(vid)[0]
      if (!first) throw new AppError('invalid_args', `保险库 ${vid} 内没有密码项`)
      service.updateEntry(vid, first.id, { avatar }, 'api')
      return { target: 'entry', id: first.id }
    }
    const vid = input.vaultId?.trim() || findVaultIdForEntry(service, eid)
    if (!vid) throw new AppError('not_found', `找不到密码项：${eid}`, 404)
    service.updateEntry(vid, eid, { avatar }, 'api')
    return { target: 'entry', id: eid }
  }
  return { target: undefined, id: undefined }
}

/** 给远端合并时用的安全头像清洗 */
export { safeAvatar }
