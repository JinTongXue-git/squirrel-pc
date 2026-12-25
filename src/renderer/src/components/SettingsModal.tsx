import { useState } from 'react'
import type { BackgroundMode, Settings } from '../../../shared/types'
import { Icon } from '../icons'
import { Modal } from './Modal'

const BG_OPTIONS: { key: BackgroundMode; label: string; thumb: string }[] = [
  { key: 'aurora', label: '默认渐变', thumb: 'th-aurora' },
  { key: 'flow', label: '流光', thumb: 'th-flow' },
  { key: 'nebula', label: '星云', thumb: 'th-nebula' },
  { key: 'video', label: '本地视频', thumb: 'th-video' },
]

export function SettingsModal({
  open,
  settings,
  onClose,
  onSave,
  toast,
}: {
  open: boolean
  settings: Settings
  onClose: () => void
  onSave: (patch: Partial<Settings>) => Promise<void> | void
  toast: (msg: string) => void
}) {
  const [pwEditing, setPwEditing] = useState(false)
  const [pwDraft, setPwDraft] = useState('')
  const [pwShow, setPwShow] = useState(false)

  const pickBackground = async (key: BackgroundMode) => {
    if (key === 'video') {
      const path = await window.nima.pickVideo()
      if (!path) return
      await onSave({ background: 'video', videoPath: path })
      toast('已切换为视频背景')
      return
    }
    await onSave({ background: key })
  }

  const toggleEntryPassword = async () => {
    if (settings.entryPassword) {
      await onSave({ entryPassword: '' })
      setPwEditing(false)
      toast('已关闭进入密码')
      return
    }
    setPwDraft('')
    setPwEditing(true)
  }

  const confirmEntryPassword = async () => {
    const value = pwDraft.trim()
    if (!value) {
      toast('请输入进入密码')
      return
    }
    await onSave({ entryPassword: value })
    setPwEditing(false)
    setPwDraft('')
    toast('已开启进入密码（仅门禁，不加密数据）')
  }

  const videoName = settings.videoPath ? settings.videoPath.split(/[\\/]/).pop() : ''

  return (
    <Modal open={open} onClose={onClose} width={460}>
      <div className="sheet-head">
        <h3>设置</h3>
        <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={onClose}>
          <Icon name="close" size={13} />
        </button>
      </div>

      <div className="set-sec">登录页背景</div>
      <div className="bg-grid">
        {BG_OPTIONS.map((b) => (
          <button
            key={b.key}
            className={`bg-card${settings.background === b.key ? ' on' : ''}`}
            type="button"
            onClick={() => void pickBackground(b.key)}
          >
            <span className={`thumb ${b.thumb}`}>{b.key === 'video' ? '▶' : ''}</span>
            <b>{b.label}</b>
          </button>
        ))}
      </div>
      <p className="set-hint">
        {settings.background === 'video' && videoName
          ? `当前视频：${videoName}（本地循环播放，不上传）`
          : '选一段本地视频做背景：静音、循环播放，只在本机读取，不会上传。'}
      </p>

      <div className="set-sec">其他</div>
      <div className="set-row">
        <span>进入密码（仅门禁，不加密数据）</span>
        <button
          className={`switch${settings.entryPassword ? ' on' : ''}`}
          type="button"
          aria-pressed={Boolean(settings.entryPassword)}
          onClick={() => void toggleEntryPassword()}
        />
      </div>
      {pwEditing ? (
        <div className="form" style={{ marginTop: 8 }}>
          <label>
            设置进入密码
            <div className="pw-input-wrap">
              <input
                type={pwShow ? 'text' : 'password'}
                value={pwDraft}
                autoFocus
                placeholder="输入一个简单密码，例如 1234"
                onChange={(e) => setPwDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void confirmEntryPassword()
                }}
              />
              <button
                className="rbtn"
                type="button"
                title={pwShow ? '隐藏密码' : '显示密码'}
                onClick={() => setPwShow((v) => !v)}
              >
                <Icon name={pwShow ? 'eyeOff' : 'eye'} size={14} />
              </button>
            </div>
          </label>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn" type="button" onClick={() => setPwEditing(false)}>
              取消
            </button>
            <button className="btn primary" type="button" onClick={() => void confirmEntryPassword()}>
              确定
            </button>
          </div>
        </div>
      ) : null}
      <div className="set-row">
        <span>开机自动启动</span>
        <button
          className={`switch${settings.autoStart ? ' on' : ''}`}
          type="button"
          aria-pressed={settings.autoStart}
          onClick={() => void onSave({ autoStart: !settings.autoStart })}
        />
      </div>

      <div className="sheet-foot">
        <button className="btn primary" type="button" onClick={onClose}>
          完成
        </button>
      </div>
    </Modal>
  )
}
