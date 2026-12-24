import { useEffect, useRef } from 'react'
import type { BackgroundMode } from '../../../shared/types'

const PALETTES: Record<'flow' | 'nebula', { base: string; blobs: [number, number, number][] }> = {
  flow: {
    base: '#0b1030',
    blobs: [
      [59, 130, 246],
      [155, 107, 255],
      [255, 107, 139],
      [255, 180, 84],
      [34, 211, 238],
    ],
  },
  nebula: {
    base: '#050816',
    blobs: [
      [16, 185, 129],
      [99, 102, 241],
      [236, 72, 153],
      [59, 130, 246],
      [45, 212, 191],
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
      ctx.globalCompositeOperation = 'lighter'
      for (let i = 0; i < palette.blobs.length; i++) {
        const c = palette.blobs[i]
        const cx = W * (0.5 + 0.4 * Math.sin(t * 0.07 + i * 1.7))
        const cy = H * (0.5 + 0.38 * Math.cos(t * 0.055 + i * 2.3))
        const rad = Math.max(W, H) * (0.34 + 0.08 * Math.sin(t * 0.11 + i))
        const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad)
        g.addColorStop(0, `rgba(${c[0]},${c[1]},${c[2]},0.8)`)
        g.addColorStop(0.55, `rgba(${c[0]},${c[1]},${c[2]},0.3)`)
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
