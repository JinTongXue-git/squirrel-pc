/**
 * 正方形裁剪框统一纯函数（PC 与 Android 契约一致，无任何 Electron/Android 原生依赖）：
 * - cropSize：裁剪边长占图片短边比例（限制在 0.05~1，默认 1）；
 * - cropX/cropY：可移动范围的归一化位置比例（0~1）：
 *   0 = 贴最左/最上边缘，0.5 = 画面正中，1 = 贴最右/最下边缘，默认 0.5（居中）。
 * 适用于任意长宽比（横图/竖图/方图），保证滑块 0..1 走满全图且默认居中。
 */
export function computeCropRect(
  width: number,
  height: number,
  cropX?: number,
  cropY?: number,
  cropSize?: number,
): { x: number; y: number; width: number; height: number } {
  const shortSide = Math.min(width, height)
  const ratio = Number.isFinite(cropSize) ? (cropSize as number) : 1
  const sizePx = Math.max(shortSide * 0.05, Math.min(shortSide, shortSide * ratio))
  const maxLeft = Math.max(0, width - sizePx)
  const maxTop = Math.max(0, height - sizePx)
  const fx = Number.isFinite(cropX) ? Math.max(0, Math.min(1, cropX as number)) : 0.5
  const fy = Number.isFinite(cropY) ? Math.max(0, Math.min(1, cropY as number)) : 0.5
  return {
    x: Math.round(fx * maxLeft),
    y: Math.round(fy * maxTop),
    width: Math.max(1, Math.round(sizePx)),
    height: Math.max(1, Math.round(sizePx)),
  }
}
