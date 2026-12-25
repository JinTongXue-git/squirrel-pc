import { useEffect, useRef, useState } from 'react'
import { type ApiInfo, type Settings, type SyncAction, type SyncResult, type SyncState, VAULT_COLORS, type VaultMeta } from '../../../shared/types'
import { Avatar, AvatarPicker } from '../components/Avatar'
import { Modal, hasOpenModal } from '../components/Modal'
import { SettingsModal } from '../components/SettingsModal'
import { WindowControls } from '../components/WindowControls'
import { Icon } from '../icons'
import { errorMessage, timeAgo } from '../utils'

function formatPairCode(code: string): string {
  const digits = code.replace(/\D/g, '')
  return digits.length === 6 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits
}

/** 当前连接方式的横条：数据线直连 与 同一 WiFi 两种不同样式 */
function LinkBar({ via }: { via: string }) {
  if (via === 'usb') {
    return (
      <div className="link-bar usb">
        <span className="lb-tag">USB</span>
        <span>数据线直连 · 不走网络</span>
      </div>
    )
  }
  return (
    <div className="link-bar wifi">
      <i />
      <span>同一 WiFi · 局域网直连</span>
    </div>
  )
}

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
  const [refreshing, setRefreshing] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [sync, setSync] = useState<SyncState>({ devices: [], session: null })
  const [actionVaultId, setActionVaultId] = useState('')
  const [syncing, setSyncing] = useState(false)

  const [vaultModal, setVaultModal] = useState<{ mode: 'new' | 'rename'; id?: string; name: string; color: string; avatar: string } | null>(null)
  const [delTarget, setDelTarget] = useState<VaultMeta | null>(null)

  useEffect(() => {
    let alive = true
    void window.nima
      .getSyncState()
      .then((state) => {
        if (alive) setSync(state)
      })
      .catch(() => {})
    const off = window.nima.onSyncState((state) => setSync(state))
    return () => {
      alive = false
      off()
    }
  }, [])

  // 有设备请求配对时自动展开右侧抽屉
  const incomingPhase = sync.session?.phase === 'incoming'
  useEffect(() => {
    if (incomingPhase) {
      setDrawerOpen(true)
      setPeek(false)
    }
  }, [incomingPhase])

  // 附近一旦检测到设备（出现新设备）就自动弹出抽屉；用户手动关掉后不反复打扰，仍可随时点侧边按钮打开
  const seenDeviceIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    const ids = sync.devices.map((d) => d.deviceId)
    const hasNewDevice = ids.some((id) => !seenDeviceIds.current.has(id))
    seenDeviceIds.current = new Set(ids)
    if (hasNewDevice && !sync.session) {
      setDrawerOpen(true)
      setPeek(false)
    }
  }, [sync.devices, sync.session])

  // 默认选中第一个保险库
  useEffect(() => {
    if (vaults.length === 0) return
    if (!vaults.some((v) => v.id === actionVaultId)) setActionVaultId(vaults[0].id)
  }, [vaults, actionVaultId])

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
    setVaultModal({ mode: 'new', name: '', color: VAULT_COLORS[vaults.length % VAULT_COLORS.length], avatar: '' })
  }

  // 快捷键：Ctrl+N 新建保险库；Esc 收起附近设备抽屉（弹层打开时 Esc 由 Modal 自己处理并关闭最上层弹层）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (hasOpenModal()) return
        setDrawerOpen(false)
        setPeek(false)
        return
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'n') {
        if (hasOpenModal()) return
        e.preventDefault()
        openNewVault()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const openRenameVault = (v: VaultMeta) => {
    setVaultModal({ mode: 'rename', id: v.id, name: v.name, color: v.color, avatar: v.avatar ?? '' })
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
        await window.nima.updateVault(vaultModal.id, { name, color: vaultModal.color, avatar: vaultModal.avatar })
        toast('已保存保险库设置')
      } else {
        await window.nima.createVault({ name, color: vaultModal.color, avatar: vaultModal.avatar })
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
    void window.nima.syncRescan().catch(() => {})
    window.setTimeout(() => {
      setRefreshing(false)
      toast('已重新扫描附近设备')
    }, 800)
  }

  const runSync = async (fn: () => Promise<SyncResult>, fallbackMessage?: string) => {
    if (syncing) return
    setSyncing(true)
    try {
      const res = await fn()
      if (res && res.ok === false) toast(res.message || fallbackMessage || '操作失败')
    } catch (err) {
      toast(errorMessage(err))
    } finally {
      setSyncing(false)
    }
  }

  const chooseAction = (action: SyncAction) => {
    // send 传本机要导出的源库；receive 传本机下拉框选中的目标库（合并进它，避免静默串到另一个库）
    const vaultId = actionVaultId || undefined
    void runSync(() => window.nima.syncAction(action, vaultId), '无法开始传输')
  }

  const session = sync.session
  const peerName = session?.peer.deviceName || '对方设备'

  const renderDrawerBody = () => {
    if (!session) {
      if (sync.devices.length === 0) {
        return (
          <div className="dev-list">
            <div className="dev-empty">
              <b>正在搜索附近设备…</b>
              <span>手机和电脑连同一个 WiFi，约 2 秒内会互相出现。</span>
              <span>不在同一个 WiFi 时，用数据线连上手机并打开「USB 调试」，会自动出现在下面（USB 横条）。</span>
              <span>手机端需要安装松鼠，并停留在「保险库」列表页。</span>
            </div>
          </div>
        )
      }
      const usbDevices = sync.devices.filter((d) => d.via === 'usb')
      const netDevices = sync.devices.filter((d) => d.via !== 'usb')
      return (
        <div className="dev-list">
          {usbDevices.length > 0 ? (
            <div className="usb-group">
              {usbDevices.map((d) => (
                <div className="usb-bar" key={d.deviceId}>
                  <span className="usb-tag">USB</span>
                  <span className="usb-name">{d.deviceName}</span>
                  <span className="usb-sub">{d.alsoOnWifi ? '数据线直连 · WiFi 已合并' : '数据线直连'}</span>
                  <button
                    className="usb-connect"
                    type="button"
                    disabled={syncing}
                    onClick={() => void runSync(() => window.nima.syncConnect(d.deviceId), '无法连接')}
                  >
                    连接
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          {netDevices.map((d) => (
            <div className="dev-card" key={d.deviceId}>
              <div
                className="dev-ic"
                style={d.platform === 'pc' ? { background: 'linear-gradient(150deg, #60a5fa, #2563eb)' } : undefined}
              >
                <Icon name={d.platform === 'android' ? 'phone' : 'shield'} size={19} />
              </div>
              <div className="dev-meta">
                <b>{d.deviceName}</b>
                <span>
                  <i />
                  {d.platform === 'android' ? 'Android' : '电脑'} · 同一 WiFi
                </span>
              </div>
              <button
                className="connect"
                type="button"
                disabled={syncing}
                onClick={() => void runSync(() => window.nima.syncConnect(d.deviceId), '无法连接')}
              >
                连接
              </button>
            </div>
          ))}
        </div>
      )
    }

    const phase = session.phase

    if (phase === 'connecting' || phase === 'waiting-peer') {
      return (
        <div className="pair">
          <div className="who">
            正在连接 <b>{peerName}</b>
          </div>
          <div className="code">{formatPairCode(session.pairCode)}</div>
          <div className="wait">
            <i />
            {phase === 'connecting' ? '正在建立连接…' : `等待${peerName}确认配对码…`}
          </div>
          <div className="ops">
            <button className="btn" type="button" onClick={() => void runSync(() => window.nima.syncCancel())}>
              取消连接
            </button>
          </div>
        </div>
      )
    }

    if (phase === 'incoming') {
      return (
        <div className="pair">
          <div className="who">
            <b>{peerName}</b> 请求连接
          </div>
          <div className="code">{formatPairCode(session.pairCode)}</div>
          <div className="wait">请核对上方配对码与对方屏幕上的是否一致</div>
          <div className="ops">
            <button className="btn" type="button" disabled={syncing} onClick={() => void runSync(() => window.nima.syncReject())}>
              拒绝
            </button>
            <button className="btn primary" type="button" disabled={syncing} onClick={() => void runSync(() => window.nima.syncAccept())}>
              接受
            </button>
          </div>
        </div>
      )
    }

    if (phase === 'connected') {
      return (
        <div className="pair sync-ops">
          <div className="who">
            已连接 <b>{peerName}</b>
          </div>
          <label className="sync-pick">
            电脑上的保险库
            <select value={actionVaultId} onChange={(e) => setActionVaultId(e.target.value)} disabled={vaults.length === 0}>
              {vaults.length === 0 ? <option value="">（还没有保险库）</option> : null}
              {vaults.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>
          <div className="sync-actions">
            <button
              className="btn primary"
              type="button"
              disabled={!actionVaultId || syncing}
              onClick={() => chooseAction('send')}
            >
              从电脑同步到手机
            </button>
            <button className="btn" type="button" disabled={syncing} onClick={() => chooseAction('receive')}>
              从手机同步到电脑
            </button>
          </div>
          <div className="ops">
            <button className="btn" type="button" onClick={() => void runSync(() => window.nima.syncCancel())}>
              断开连接
            </button>
          </div>
        </div>
      )
    }

    if (phase === 'transferring') {
      return (
        <div className="pair">
          <div className="who">
            正在与 <b>{peerName}</b> 传输
          </div>
          <div className="wait">
            <i />
            正在传输并合并数据，请稍候…
          </div>
        </div>
      )
    }

    if (phase === 'done') {
      const summary = session.summary ?? { added: 0, updated: 0, categories: 0 }
      return (
        <div className="pair">
          <div className="who">
            与 <b>{peerName}</b> 同步完成
          </div>
          <div className="sync-summary">
            <div>
              <b>{summary.added}</b>
              <span>新增条目</span>
            </div>
            <div>
              <b>{summary.updated}</b>
              <span>更新条目</span>
            </div>
            <div>
              <b>{summary.categories}</b>
              <span>分类总数</span>
            </div>
          </div>
          <div className="ops">
            <button className="btn primary" type="button" onClick={() => void runSync(() => window.nima.syncCancel())}>
              完成
            </button>
          </div>
        </div>
      )
    }

    return (
      <div className="pair">
        <div className="who">连接未完成</div>
        <div className="sync-err">{session.message || '传输失败，请重试'}</div>
        <div className="ops">
          <button className="btn" type="button" onClick={() => void runSync(() => window.nima.syncCancel())}>
            关闭
          </button>
        </div>
      </div>
    )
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
              <Avatar avatar="logo:squirrel" title="松鼠密码" boxClass="brand-ic-inner" label="松鼠密码 Logo" />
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
                  data-vault-id={v.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenVault(v)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onOpenVault(v)
                    }
                  }}
                >
                  <Avatar avatar={v.avatar} title={v.name} boxClass="v-ic" colorBg={v.color} label={`${v.name} 头像`} />
                  <div className="v-tx">
                    <b>{v.name}</b>
                    <span>
                      {v.entryCount ?? 0} 个密码项 · {timeAgo(v.updatedAt)}更新
                    </span>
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

          {session ? <LinkBar via={session.peer.via} /> : null}
          {renderDrawerBody()}

          <div className="drawer-foot">只走局域网或 USB，不经过服务器。</div>
        </aside>
      </div>

      {/* 页脚栏 */}
      <div className="footerbar">
        <button className="gear" type="button" title="设置" onClick={() => setSettingsOpen(true)}>
          <Icon name="gear" size={18} />
        </button>
      </div>

      {/* 新建 / 设置（重命名 + 头像 + 颜色）保险库 */}
      <Modal open={Boolean(vaultModal)} onClose={() => setVaultModal(null)} width={460}>
        {vaultModal ? (
          <>
            <div className="sheet-head">
              <h3>{vaultModal.mode === 'rename' ? '设置保险库' : '新建保险库'}</h3>
              <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setVaultModal(null)}>
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="form form-scroll">
              <AvatarPicker
                value={vaultModal.avatar}
                onChange={(next) => setVaultModal({ ...vaultModal, avatar: next })}
                title={vaultModal.name || '库'}
                fallbackBg={vaultModal.color}
                onToast={toast}
              />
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
                图标颜色（未选头像时的字母底色）
                <div className="swatches">
                  {VAULT_COLORS.map((c, ci) => (
                    <button
                      key={c}
                      type="button"
                      className={`swatch${vaultModal.color === c ? ' on' : ''}`}
                      style={{ background: c }}
                      title={`配色 ${ci + 1}`}
                      aria-label={`配色 ${ci + 1}`}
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
              <button className="btn primary" type="button" data-testid="save-vault" onClick={() => void saveVault()}>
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
          <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setDelTarget(null)}>
            <Icon name="close" size={13} />
          </button>
        </div>
        <div className="del-text">
          确定删除保险库 <b>{delTarget?.name}</b> 吗？
          <br />
          里面的 {delTarget?.entryCount ?? 0} 个密码项会一起删除，且无法恢复。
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
          <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setHelpOpen(false)}>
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
            <p>连上之后只有两个按钮：「从电脑同步到手机」「从手机同步到电脑」，点哪边就从哪边同步。数据只在这条一对一连接里传输。</p>
          </div>
          <div className="help-item">
            <b>入口</b>
            <p>一旦检测到附近设备，右侧面板会自动弹出；收起来之后，鼠标靠近窗口右边缘会探出「扫描附近设备」标签，点击可再次打开。</p>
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
