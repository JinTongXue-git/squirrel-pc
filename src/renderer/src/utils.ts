export function timeAgo(ts: number): string {
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  const d = new Date(ts)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function fmtDate(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const AVATAR_GRADIENTS = [
  'linear-gradient(140deg,#5aa0ff,#2f6bff)',
  'linear-gradient(140deg,#818cf8,#6366f1)',
  'linear-gradient(140deg,#34d399,#0d9488)',
  'linear-gradient(140deg,#fb923c,#ea580c)',
  'linear-gradient(140deg,#fb7185,#e11d48)',
  'linear-gradient(140deg,#a78bfa,#7c3aed)',
  'linear-gradient(140deg,#38bdf8,#0284c7)',
  'linear-gradient(140deg,#f472b6,#db2777)',
]

export function avatarGradient(title: string): string {
  let hash = 0
  for (let i = 0; i < title.length; i++) hash = (hash * 31 + title.charCodeAt(i)) >>> 0
  return AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length]
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 走下面的兜底
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

export function hostOf(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/$/, '')
}

export function maskDots(value: string): string {
  return '•'.repeat(Math.max(8, Math.min(14, value.length || 8)))
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    // Electron IPC 报错形如 "Error invoking remote method 'entry:create': AppError: 标题不能为空"
    const msg = err.message
    const idx = msg.lastIndexOf('Error: ')
    return idx >= 0 ? msg.slice(idx + 7) : msg
  }
  return String(err)
}
