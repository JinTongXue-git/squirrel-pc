import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { BUILTIN_LOGOS, findBuiltinLogo } from '../builtinLogos'
import { Icon } from '../icons'
import { avatarGradient } from '../utils'

export function Avatar({
  avatar,
  title,
  boxClass = 'it-av',
  colorBg,
  style,
  label,
}: {
  avatar?: string | null
  title: string
  boxClass?: string
  colorBg?: string
  style?: CSSProperties
  label?: string
}) {
  const logo = findBuiltinLogo(avatar)
  const customImage = avatar && avatar.startsWith('data:image/') ? avatar : ''
  const fallbackBg = colorBg || avatarGradient(title || '?')

  if (logo) {
    if (logo.bitmapDataUri) {
      return (
        <span className={`${boxClass} av-custom`} style={{ ...style, background: logo.bg, padding: 0 }} title={label || logo.label} data-avatar-key={logo.key}>
          <img src={logo.bitmapDataUri} alt={logo.label} style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'inherit', display: 'block' }} />
        </span>
      )
    }
    const bg = logo.bg2 ? `linear-gradient(140deg, ${logo.bg}, ${logo.bg2})` : logo.bg
    const paths = logo.paths ?? []
    return (
      <span className={`${boxClass} av-custom`} style={{ ...style, background: bg, overflow: 'hidden' }} title={label || logo.label} data-avatar-key={logo.key}>
        <svg
          viewBox="0 0 24 24"
          width="68%"
          height="68%"
          fill={logo.strokeOnly ? 'none' : logo.fg}
          stroke={logo.strokeOnly ? logo.fg : 'none'}
          strokeWidth={logo.strokeWidth ?? 2.2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {paths.map((d, idx) => (
            <path key={idx} d={d} />
          ))}
        </svg>
      </span>
    )
  }

  if (customImage) {
    return (
      <span className={`${boxClass} av-custom`} style={{ ...style, background: fallbackBg, padding: 0 }} title={label} data-avatar-key="custom-image">
        <img src={customImage} alt={title} style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'inherit', display: 'block' }} />
      </span>
    )
  }

  return (
    <span className={`${boxClass} av-custom`} style={{ ...style, background: fallbackBg }} title={label} data-avatar-key="fallback">
      {(title || '?').slice(0, 1).toUpperCase()}
    </span>
  )
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function AvatarPicker({
  value,
  onChange,
  title,
  fallbackBg,
  onToast,
}: {
  value: string
  onChange: (next: string) => void
  title: string
  fallbackBg?: string
  onToast: (msg: string) => void
}) {
  const fileRef = useRef<HTMLInputElement | null>(null)
  // 原始大图 base64 只短暂保存在组件内存里用于实时预览裁剪效果；确认/取消后立刻清空，绝不落盘或写入数据库
  const [rawBase64, setRawBase64] = useState('')
  const [rawFileSize, setRawFileSize] = useState(0)
  const [cropSize, setCropSize] = useState(1)
  const [cropX, setCropX] = useState(0.5)
  const [cropY, setCropY] = useState(0.5)
  const [previewUri, setPreviewUri] = useState('')
  const [previewBytes, setPreviewBytes] = useState(0)
  const [busy, setBusy] = useState(false)
  const reqSeq = useRef(0)

  useEffect(() => {
    if (!rawBase64) {
      setPreviewUri('')
      setPreviewBytes(0)
      return
    }
    const seq = ++reqSeq.current
    setBusy(true)
    const timer = window.setTimeout(() => {
      window.nima
        .processAvatar({ imageBase64: rawBase64, cropSize, cropX, cropY })
        .then((res) => {
          if (seq !== reqSeq.current) return
          if (res.dataUri) {
            setPreviewUri(res.dataUri)
            setPreviewBytes(res.compressedBytes ?? 0)
          } else {
            onToast(res.message || '图片处理失败')
          }
        })
        .catch((err) => {
          if (seq === reqSeq.current) onToast(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (seq === reqSeq.current) setBusy(false)
        })
    }, 160)
    return () => window.clearTimeout(timer)
  }, [rawBase64, cropSize, cropX, cropY]) // eslint-disable-line react-hooks/exhaustive-deps

  const handlePickFile = async (file: File | undefined) => {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      onToast('请选择图片文件')
      return
    }
    const buf = await file.arrayBuffer()
    const b64 = arrayBufferToBase64(buf)
    setRawFileSize(buf.byteLength)
    setCropSize(1)
    setCropX(0.5)
    setCropY(0.5)
    setRawBase64(b64)
  }

  const clearRaw = () => {
    setRawBase64('')
    setPreviewUri('')
    setPreviewBytes(0)
    if (fileRef.current) fileRef.current.value = ''
  }

  return (
    <div className="avatar-picker">
      <div className="avatar-picker-top">
        <Avatar avatar={value} title={title} boxClass="picker-preview" colorBg={fallbackBg} label="当前头像预览" />
        <div className="picker-actions">
          <b>头像 / Logo</b>
          <span>可选内置 Logo、松鼠 Logo，或上传图片裁剪压缩</span>
          <div className="picker-btns">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              style={{ display: 'none' }}
              data-testid="avatar-file-input"
              onChange={(e) => void handlePickFile(e.target.files?.[0])}
            />
            <button className="btn" type="button" data-testid="pick-avatar-file" onClick={() => fileRef.current?.click()}>
              <Icon name="plus" size={12} />
              上传图片
            </button>
            {value ? (
              <button className="btn" type="button" data-testid="clear-avatar" onClick={() => { clearRaw(); onChange('') }}>
                默认字母
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {rawBase64 ? (
        <div className="crop-panel" data-testid="avatar-crop-panel">
          <div className="crop-preview-row">
            {previewUri ? (
              <img className="crop-preview-img" src={previewUri} alt="压缩预览" data-testid="avatar-crop-preview" />
            ) : (
              <div className="crop-preview-img placeholder">处理中…</div>
            )}
            <div className="crop-info">
              <b>{busy ? '正在裁剪并压缩…' : '裁剪预览（最终保存的是压缩后的版本）'}</b>
              <span>
                原图 {(rawFileSize / 1024).toFixed(0)}KB → 压缩后 {(previewBytes / 1024).toFixed(1)}KB
                {previewBytes > 0 ? `（缩小 ${Math.max(0, 100 - (previewBytes / rawFileSize) * 100).toFixed(1)}%）` : ''}
              </span>
              <span className="crop-hint">确认后只保留压缩版，内存中的原图立刻释放、不写磁盘</span>
            </div>
          </div>
          <label className="crop-slider">
            <span>裁剪框大小（越小放大越多）</span>
            <input
              type="range"
              min={0.3}
              max={1}
              step={0.02}
              value={cropSize}
              onChange={(e) => {
                setCropSize(Number(e.target.value))
              }}
            />
          </label>
          <label className="crop-slider">
            <span>水平位置（左 → 右）</span>
            <input type="range" min={0} max={1} step={0.01} value={cropX} onChange={(e) => setCropX(Number(e.target.value))} />
          </label>
          <label className="crop-slider">
            <span>垂直位置（上 → 下）</span>
            <input type="range" min={0} max={1} step={0.01} value={cropY} onChange={(e) => setCropY(Number(e.target.value))} />
          </label>
          <div className="crop-actions">
            <button className="btn" type="button" onClick={clearRaw}>
              取消原图
            </button>
            <button
              className="btn primary"
              type="button"
              data-testid="confirm-avatar-crop"
              disabled={!previewUri}
              onClick={() => {
                const committed = previewUri
                clearRaw()
                onChange(committed)
                onToast(`已替换为压缩后的头像（${(previewBytes / 1024).toFixed(1)}KB），原图已丢弃，点保存生效`)
              }}
            >
              使用压缩后的头像
            </button>
          </div>
        </div>
      ) : null}

      <div className="logo-grid" data-testid="builtin-logo-grid">
        {BUILTIN_LOGOS.map((l) => {
          const keyStr = `logo:${l.key}`
          const selected = value === keyStr
          return (
            <button
              key={l.key}
              type="button"
              className={`logo-cell${selected ? ' on' : ''}`}
              title={l.label}
              data-testid={`logo-option-${l.key}`}
              onClick={() => {
                clearRaw()
                onChange(keyStr)
              }}
            >
              <Avatar avatar={keyStr} title={l.label} boxClass="logo-cell-av" label={l.label} />
              <span>{l.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
