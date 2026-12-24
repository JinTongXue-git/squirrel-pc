import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiInfo, Settings, VaultMeta } from '../../shared/types'
import { Background } from './components/Background'
import { Modal } from './components/Modal'
import { VaultPage } from './pages/VaultPage'
import { VaultsPage } from './pages/VaultsPage'

type View = { type: 'vaults' } | { type: 'vault'; vaultId: string }

export default function App() {
  const [settings, setSettings] = useState<Settings | null>(null)
  const [vaults, setVaults] = useState<VaultMeta[]>([])
  const [apiInfo, setApiInfo] = useState<ApiInfo>({ port: 0, url: '', running: false })
  const [view, setView] = useState<View>({ type: 'vaults' })
  const [tick, setTick] = useState(0)
  const [toastMsg, setToastMsg] = useState('')
  const toastTimer = useRef<number | null>(null)
  const [pwPrompt, setPwPrompt] = useState<{ vault: VaultMeta; input: string } | null>(null)

  const toast = useCallback((msg: string) => {
    setToastMsg(msg)
    if (toastTimer.current) window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToastMsg(''), 2200)
  }, [])

  const reload = useCallback(async () => {
    try {
      const [list, info] = await Promise.all([window.nima.listVaults(), window.nima.getApiInfo()])
      setVaults(list)
      setApiInfo(info)
    } catch {
      // 忽略刷新失败
    }
  }, [])

  useEffect(() => {
    void (async () => {
      try {
        const [s, list, info] = await Promise.all([
          window.nima.getSettings(),
          window.nima.listVaults(),
          window.nima.getApiInfo(),
        ])
        setSettings(s)
        setVaults(list)
        setApiInfo(info)
      } catch (err) {
        toast(`初始化失败：${String(err)}`)
      }
    })()
    const off = window.nima.onChanged(() => setTick((t) => t + 1))
    return off
  }, [toast])

  useEffect(() => {
    if (tick > 0) void reload()
  }, [tick, reload])

  const saveSettings = useCallback(
    async (patch: Partial<Settings>) => {
      try {
        const next = await window.nima.saveSettings(patch)
        setSettings(next)
      } catch (err) {
        toast(`保存设置失败：${String(err)}`)
      }
    },
    [toast],
  )

  const backToVaults = useCallback(() => setView({ type: 'vaults' }), [])

  if (!settings) {
    return (
      <div className="app-root">
        <div className="glass">
          <div className="loading-screen">正在启动…</div>
        </div>
      </div>
    )
  }

  const handleOpenVault = (v: VaultMeta) => {
    if (settings.entryPassword) {
      setPwPrompt({ vault: v, input: '' })
      return
    }
    setView({ type: 'vault', vaultId: v.id })
  }

  const submitPw = () => {
    if (!pwPrompt) return
    if (pwPrompt.input === settings.entryPassword) {
      setView({ type: 'vault', vaultId: pwPrompt.vault.id })
      setPwPrompt(null)
    } else {
      toast('进入密码错误')
    }
  }

  return (
    <div className="app-root">
      <Background mode={settings.background} videoPath={settings.videoPath} />
      <div className="glass">
        {view.type === 'vaults' ? (
          <VaultsPage
            vaults={vaults}
            apiInfo={apiInfo}
            settings={settings}
            toast={toast}
            onOpenVault={handleOpenVault}
            onReload={() => setTick((t) => t + 1)}
            onSaveSettings={saveSettings}
          />
        ) : (
          <VaultPage vaultId={view.vaultId} apiInfo={apiInfo} toast={toast} tick={tick} onBack={backToVaults} />
        )}
      </div>

      <div className={`toast${toastMsg ? ' show' : ''}`}>{toastMsg}</div>

      <Modal open={Boolean(pwPrompt)} onClose={() => setPwPrompt(null)} width={340}>
        <div className="sheet-head">
          <h3>输入进入密码</h3>
        </div>
        <div className="form">
          <label>
            进入密码（仅门禁，不加密数据）
            <input
              type="password"
              autoFocus
              value={pwPrompt?.input ?? ''}
              onChange={(e) => setPwPrompt((p) => (p ? { ...p, input: e.target.value } : p))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') submitPw()
              }}
            />
          </label>
        </div>
        <div className="sheet-foot">
          <button className="btn" type="button" onClick={() => setPwPrompt(null)}>
            取消
          </button>
          <button className="btn primary" type="button" onClick={submitPw}>
            进入
          </button>
        </div>
      </Modal>
    </div>
  )
}
