import { useRef, useState } from 'react'
import { type ApiInfo, type Settings, VAULT_COLORS, type VaultMeta } from '../../../shared/types'
import { Modal } from '../components/Modal'
import { SettingsModal } from '../components/SettingsModal'
import { WindowControls } from '../components/WindowControls'
import { Icon } from '../icons'
import { errorMessage, timeAgo } from '../utils'

export function VaultsPage({
  vaults,
  apiInfo,
  settings,
  toast,
  onOpenVault,
  onReload,
  onSaveSettings,
}: {
  vaults: VaultMeta[]
  apiInfo: ApiInfo
  settings: Settings
  toast: (msg: string) => void
  onOpenVault: (vault: VaultMeta) => void
  onReload: () => void
  onSaveSettings: (patch: Partial<Settings>) => Promise<void>
}) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [peek, setPeek] = useState(false)
  const [pairOpen, setPairOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const [vaultModal, setVaultModal] = useState<{ mode: 'new' | 'rename'; id?: string; name: string; color: string } | null>(null)
  const [delTarget, setDelTarget] = useState<VaultMeta | null>(null)

  const leaveTimer = useRef<number | null>(null)
  const peekOn = () => {
    if (leaveTimer.current) window.clearTimeout(leaveTimer.current)
    setPeek(true)
  }
  const peekOff = () => {
    if (leaveTimer.current) window.clearTimeout(leaveTimer.current)
    leaveTimer.current = window.setTimeout(() => setPeek(false), 260)
  }

  const openNewVault = () => {
    setVaultModal({ mode: 'new', name: '', color: VAULT_COLORS[vaults.length % VAULT_COLORS.length] })
  }
  const openRenameVault = (v: VaultMeta) => {
    setVaultModal({ mode: 'rename', id: v.id, name: v.name, color: v.color })
  }

  const saveVault = async () => {
    if (!vaultModal) return
    const name = vaultModal.name.trim()
    if (!name) {
      toast('请输入保险库名称')
      return
    }
    try {
      if (vaultModal.mode === 'rename' && vaultModal.id) {
        await window.nima.updateVault(vaultModal.id, { name, color: vaultModal.color })
        toast('已重命名')
      } else {
        await window.nima.createVault({ name, color: vaultModal.color })
        toast(`已创建保险库「${name}」`)
      }
      setVaultModal(null)
      onReload()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const confirmDelete = async () => {
    if (!delTarget) return
    try {
      await window.nima.deleteVault(delTarget.id)
      toast(`已删除保险库「${delTarget.name}」`)
      setDelTarget(null)
      onReload()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const refreshDevices = () => {
    if (refreshing) return
    setRefreshing(true)
    window.setTimeout(() => {
      setRefreshing(false)
      toast('已重新扫描附近设备')
    }, 800)
  }

  return (
    <>
      <div className="titlebar">
        <div className="tb-drag" />
        <WindowControls />
      </div>

      <div className={`body${drawerOpen ? ' drawer-open' : ''}${peek ? ' edge-peek' : ''}`}>
        {/* 左：保险库列表 */}
        <div className="main">
          <div className="main-head">
            <div className="brand-ic">
              <Icon name="lockFill" size={21} />
            </div>
            <div className="head-tx">
              <b>保险库</b>
              <span>{vaults.length} 个保险库</span>
            </div>
          </div>

          <div className="vault-list">
            {vaults.length === 0 ? (
              <div className="vault-empty">还没有保险库，点下面「新建保险库」开始</div>
            ) : (
              vaults.map((v) => (
                <div
                  key={v.id}
                  className="vault-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenVault(v)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') onOpenVault(v)
                  }}
                >
                  <div className="v-ic" style={{ background: v.color }}>
                    {v.name.slice(0, 1)}
                  </div>
                  <div className="v-tx">
                    <b>{v.name}</b>
                    <span>{timeAgo(v.updatedAt)}更新</span>
                  </div>
                  <div className="v-ops">
                    <button
                      className="v-op"
                      type="button"
                      title="重命名"
                      onClick={(e) => {
                        e.stopPropagation()
                        openRenameVault(v)
                      }}
                    >
                      <Icon name="pencil" size={15} />
                    </button>
                    <button
                      className="v-op danger"
                      type="button"
                      title="删除"
                      onClick={(e) => {
                        e.stopPropagation()
                        setDelTarget(v)
                      }}
                    >
                      <Icon name="trash" size={15} />
                    </button>
                  </div>
                  <Icon name="chevronRight" size={16} className="v-arrow" />
                </div>
              ))
            )}
          </div>

          <button className="vault-new" type="button" onClick={openNewVault}>
            <Icon name="plus" size={14} />
            新建保险库
          </button>
        </div>

        {/* 右：扫描附近设备（默认收起，边缘探出） */}
        <div className="edge-zone" onMouseEnter={peekOn} onMouseLeave={peekOff} />
        <button
          className="edge-tab"
          type="button"
          title="扫描附近设备"
          onMouseEnter={peekOn}
          onMouseLeave={peekOff}
          onClick={() => {
            setDrawerOpen(true)
            setPeek(false)
          }}
        >
          <Icon name="wifi" size={15} />
          <span>扫描附近设备</span>
        </button>

        <aside className="scan-drawer">
          <div className="dev-head">
            <h2>
              <Icon name="wifi" size={15} />
              附近的设备
            </h2>
            <button className="q-btn" type="button" title="这是什么？" onClick={() => setHelpOpen(true)}>
              ?
            </button>
            <span className="sp" />
            <button className="icon-btn" type="button" title="重新扫描" onClick={refreshDevices}>
              <Icon name="refresh" size={14} style={refreshing ? { animation: 'spin 0.8s linear infinite' } : undefined} />
            </button>
            <button className="icon-btn" type="button" title="收起" onClick={() => setDrawerOpen(false)}>
              <Icon name="chevronRight" size={14} />
            </button>
          </div>

          {pairOpen ? (
            <div className="pair">
              <div className="who">
                正在连接 <b>小米 25060RK16C</b>
              </div>
              <div className="code">482 913</div>
              <div className="wait">
                <i />
                等待手机端确认配对码…
              </div>
              <div className="ops">
                <button className="btn" type="button" onClick={() => setPairOpen(false)}>
                  取消连接
                </button>
              </div>
            </div>
          ) : (
            <div className="dev-list">
              <div className="dev-card">
                <div className="dev-ic">
                  <Icon name="phone" size={19} />
                </div>
                <div className="dev-meta">
                  <b>小米 25060RK16C</b>
                  <span>
                    <i />
                    Android
                  </span>
                </div>
                <button className="connect" type="button" onClick={() => setPairOpen(true)}>
                  连接
                </button>
              </div>
            </div>
          )}

          <div className="drawer-foot">只走局域网或 USB，不经过服务器。</div>
        </aside>
      </div>

      {/* 页脚栏 */}
      <div className="footerbar">
        <button className="gear" type="button" title="设置" onClick={() => setSettingsOpen(true)}>
          <Icon name="gear" size={18} />
        </button>
      </div>

      {/* 新建 / 重命名保险库 */}
      <Modal open={Boolean(vaultModal)} onClose={() => setVaultModal(null)} width={380}>
        {vaultModal ? (
          <>
            <div className="sheet-head">
              <h3>{vaultModal.mode === 'rename' ? '重命名保险库' : '新建保险库'}</h3>
              <button className="icon-btn plain" type="button" onClick={() => setVaultModal(null)}>
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="form">
              <label>
                保险库名称
                <input
                  value={vaultModal.name}
                  maxLength={20}
                  autoFocus
                  placeholder="例如：个人主力"
                  onChange={(e) => setVaultModal({ ...vaultModal, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveVault()
                  }}
                />
              </label>
              <label>
                图标颜色
                <div className="swatches">
                  {VAULT_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`swatch${vaultModal.color === c ? ' on' : ''}`}
                      style={{ background: c }}
                      onClick={() => setVaultModal({ ...vaultModal, color: c })}
                    />
                  ))}
                </div>
              </label>
            </div>
            <div className="sheet-foot">
              <button className="btn" type="button" onClick={() => setVaultModal(null)}>
                取消
              </button>
              <button className="btn primary" type="button" onClick={() => void saveVault()}>
                保存
              </button>
            </div>
          </>
        ) : null}
      </Modal>

      {/* 删除确认 */}
      <Modal open={Boolean(delTarget)} onClose={() => setDelTarget(null)} width={360}>
        <div className="sheet-head">
          <h3>删除保险库</h3>
          <button className="icon-btn plain" type="button" onClick={() => setDelTarget(null)}>
            <Icon name="close" size={13} />
          </button>
        </div>
        <div className="del-text">
          确定删除保险库 <b>{delTarget?.name}</b> 吗？
          <br />
          里面的所有密码项会一起删除，且无法恢复。
        </div>
        <div className="sheet-foot">
          <button className="btn" type="button" onClick={() => setDelTarget(null)}>
            取消
          </button>
          <button className="btn danger-solid" type="button" onClick={() => void confirmDelete()}>
            删除
          </button>
        </div>
      </Modal>

      {/* 帮助 */}
      <Modal open={helpOpen} onClose={() => setHelpOpen(false)}>
        <div className="sheet-head">
          <h3>附近的设备</h3>
          <button className="icon-btn plain" type="button" onClick={() => setHelpOpen(false)}>
            <Icon name="close" size={13} />
          </button>
        </div>
        <div className="help-list">
          <div className="help-item">
            <b>同一 WiFi</b>
            <p>两台设备都打开松鼠，约 2 秒内会互相出现，不需要输入 IP 或扫码。</p>
          </div>
          <div className="help-item">
            <b>USB 数据线</b>
            <p>不在同一个 WiFi 时，用数据线把手机和电脑连起来，同样能发现对方。</p>
          </div>
          <div className="help-item">
            <b>连接与配对</b>
            <p>点「连接」后，对方会显示 6 位配对码，核对一致并确认，即建立一对一连接；同一时间只允许一台设备接入。</p>
          </div>
          <div className="help-item">
            <b>传输</b>
            <p>连接后可以导入、导出或双向同步，数据是明文 JSON，只在这条一对一连接里传输。</p>
          </div>
          <div className="help-item">
            <b>入口</b>
            <p>右侧面板默认收起：鼠标靠近窗口右边缘会探出「扫描附近设备」标签，点击即可展开。</p>
          </div>
          <div className="help-item">
            <b>本地 API</b>
            <p>
              应用启动后会在本机开启 HTTP API{apiInfo.running ? `（${apiInfo.url}）` : ''}
              ，Python / PowerShell 7 脚本可以直接调用它来读写密码库。
            </p>
          </div>
        </div>
        <div className="sheet-foot">
          <button className="btn primary" type="button" onClick={() => setHelpOpen(false)}>
            知道了
          </button>
        </div>
      </Modal>

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSave={onSaveSettings}
        toast={toast}
      />
    </>
  )
}
