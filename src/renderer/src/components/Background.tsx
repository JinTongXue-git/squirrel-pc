import { useEffect, useRef } from 'react'
import type { BackgroundMode } from '../../../shared/types'

/**
 * 流光 / 星云两种动态底：同样是「晨雾」思路——极浅的底色 + 低饱和雾状光斑，
 * 只负责让画面透气，不跟正文抢注意力（深色文字保持高对比）。
 */
const PALETTES: Record<'flow' | 'nebula', { base: string; blobs: [number, number, number][] }> = {
  flow: {
    base: '#f6f9fd',
    blobs: [
      [214, 228, 247], // 雾蓝
      [231, 220, 243], // 淡藕
      [246, 227, 219], // 奶杏
      [214, 236, 228], // 薄荷
      [243, 236, 214], // 细沙
    ],
  },
  nebula: {
    base: '#f5f8fc',
    blobs: [
      [209, 228, 246],
      [225, 224, 245],
      [213, 237, 233],
      [238, 226, 243],
      [224, 234, 244],
    ],
  },
}

export function Background({ mode, videoPath }: { mode: BackgroundMode; videoPath: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    if (mode !== 'flow' && mode !== 'nebula') return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const palette = PALETTES[mode]
    let raf = 0

    const sizeCanvas = () => {
      canvas.width = Math.round(window.innerWidth * 0.62)
      canvas.height = Math.round(window.innerHeight * 0.62)
    }
    sizeCanvas()

    const draw = (ts: number) => {
      const W = canvas.width
      const H = canvas.height
      const t = ts / 1000
      ctx.globalCompositeOperation = 'source-over'
      ctx.fillStyle = palette.base
      ctx.fillRect(0, 0, W, H)
      for (let i = 0; i < palette.blobs.length; i++) {
        const c = palette.blobs[i]
        const cx = W * (0.5 + 0.4 * Math.sin(t * 0.07 + i * 1.7))
        const cy = H * (0.5 + 0.38 * Math.cos(t * 0.055 + i * 2.3))
        const rad = Math.max(W, H) * (0.34 + 0.08 * Math.sin(t * 0.11 + i))
        const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad)
        g.addColorStop(0, `rgba(${c[0]},${c[1]},${c[2]},0.62)`)
        g.addColorStop(0.55, `rgba(${c[0]},${c[1]},${c[2]},0.26)`)
        g.addColorStop(1, `rgba(${c[0]},${c[1]},${c[2]},0)`)
        ctx.fillStyle = g
        ctx.fillRect(0, 0, W, H)
      }
      raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)

    const onResize = () => sizeCanvas()
    window.addEventListener('resize', onResize)
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
    }
  }, [mode])

  const videoSrc =
    mode === 'video' && videoPath ? `nima-video://local/?path=${encodeURIComponent(videoPath)}` : ''

  return (
    <div className="bg" data-bg={mode}>
      <canvas ref={canvasRef} />
      {videoSrc ? <video key={videoSrc} src={videoSrc} autoPlay loop muted playsInline /> : null}
    </div>
  )
}