import { describe, expect, it } from 'vitest'
import { computeCropRect } from './cropRect'

describe('computeCropRect 统一裁剪契约', () => {
  it('不传位置时任何长宽比都默认居中（横图/竖图/方图）', () => {
    // 3:2 横图，短边 1067，cropSize=0.5 -> 边长 534，left/top 位于正中
    const land = computeCropRect(1600, 1067, undefined, undefined, 0.5)
    expect(land.width).toBe(534)
    expect(Math.abs((land.x + land.width / 2) - 800)).toBeLessThanOrEqual(1)
    expect(Math.abs((land.y + land.height / 2) - 533.5)).toBeLessThanOrEqual(1)
    // 9:16 竖图
    const port = computeCropRect(1080, 1920)
    expect(port.width).toBe(1080)
    expect(port.x).toBe(0)
    expect(Math.abs((port.y + port.height / 2) - 960)).toBeLessThanOrEqual(1)
  })

  it('横图 cropX=1 能贴到最右边缘，cropX=0 贴最左（修复滑块滑不到最右的缺陷）', () => {
    const left0 = computeCropRect(3000, 2000, 0, 0, 0.5)
    expect(left0).toEqual({ x: 0, y: 0, width: 1000, height: 1000 })
    const right1 = computeCropRect(3000, 2000, 1, 1, 0.5)
    expect(right1).toEqual({ x: 2000, y: 1000, width: 1000, height: 1000 })
    // cropX=0.5 正好水平居中（x=1000, 右边 2000）
    const mid = computeCropRect(3000, 2000, 0.5, 0.5, 0.5)
    expect(mid.x).toBe(1000)
    expect(mid.y).toBe(500)
  })

  it('竖图 cropY=1 能滑到最下边缘，cropSize=0.4 在象限内部有充足安全边距', () => {
    const bottomRight = computeCropRect(1600, 1067, 1, 1, 0.4)
    expect(bottomRight.x + bottomRight.width).toBe(1600)
    expect(bottomRight.y + bottomRight.height).toBe(1067)
    expect(bottomRight.x).toBeGreaterThan(800) // 完全位于右半
    expect(bottomRight.y).toBeGreaterThan(533) // 完全位于下半
  })

  it('越界参数被安全钳制到 0..1 与 0.05..1', () => {
    const r = computeCropRect(1000, 500, -5, 9, 5)
    expect(r).toEqual({ x: 0, y: 0, width: 500, height: 500 })
    const minSize = computeCropRect(1000, 500, 0.5, 0.5, 0.001)
    expect(minSize.width).toBe(25) // shortSide * 0.05
  })
})
