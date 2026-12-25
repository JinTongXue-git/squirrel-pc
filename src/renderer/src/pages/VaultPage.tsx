import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ApiInfo,
  CATEGORY_COLORS,
  CATEGORY_ICONS,
  type Category,
  type Entry,
  type EntryVersion,
  type VaultSnapshot,
  type VersionSource,
} from '../../../shared/types'
import { Modal, hasOpenModal } from '../components/Modal'
import { Avatar, AvatarPicker } from '../components/Avatar'
import { WindowControls } from '../components/WindowControls'
import { Icon } from '../icons'
import { copyText, errorMessage, fmtDate, hostOf, maskDots, timeAgo } from '../utils'
import { generateStrongPassword } from '../../../shared/password'

const SOURCE_LABEL: Record<VersionSource, string> = {
  create: '创建',
  manual: '修改',
  api: 'API',
  import: '导入',
  sync: '同步',
  rollback: '回滚',
}

interface EntryForm {
  id?: string
  categoryId: string
  title: string
  account: string
  password: string
  secondaryPassword: string
  url: string
  note: string
  avatar: string
}

const FIELD_LABELS: Record<string, string> = {
  title: '标题',
  account: '账号',
  password: '密码',
  secondaryPassword: '二级密码',
  url: '官网',
  note: '备注',
  avatar: '头像',
}

function PasswordFormInput({
  value,
  onChange,
  placeholder,
  allowGenerate = false,
  onGenerated,
}: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  allowGenerate?: boolean
  onGenerated?: () => void
}) {
  const [show, setShow] = useState(false)
  return (
    <div className="pw-input-wrap">
      <input type={show ? 'text' : 'password'} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      {allowGenerate ? (
        <button
          className="rbtn gen-btn"
          type="button"
          title="生成随机密码（20 位强密码）"
          data-testid="gen-password"
          onClick={() => {
            onChange(generateStrongPassword(20))
            onGenerated?.()
          }}
        >
          生成
        </button>
      ) : null}
      <button className="rbtn" type="button" title={show ? '隐藏密码' : '显示密码'} onClick={() => setShow((v) => !v)}>
        <Icon name={show ? 'eyeOff' : 'eye'} size={14} />
      </button>
    </div>
  )
}

export function VaultPage({
  vaultId,
  apiInfo,
  toast,
  tick,
  onBack,
}: {
  vaultId: string
  apiInfo: ApiInfo
  toast: (msg: string) => void
  tick: number
  onBack: () => void
}) {
  const [snap, setSnap] = useState<VaultSnapshot | null>(null)
  const [catId, setCatId] = useState('')
  const [entryId, setEntryId] = useState('')
  const [query, setQuery] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [showPw2, setShowPw2] = useState(false)

  const [entryForm, setEntryForm] = useState<EntryForm | null>(null)
  const [catForm, setCatForm] = useState<{ mode: 'new' | 'rename'; id?: string; name: string } | null>(null)
  const [delEntry, setDelEntry] = useState<Entry | null>(null)
  const [delCat, setDelCat] = useState<{ cat: Category; count: number; choice: 'move' | 'withEntries'; moveTo: string } | null>(null)
  const [versionView, setVersionView] = useState<EntryVersion | null>(null)
  const [detailClosed, setDetailClosed] = useState(false)
  const [sortMode, setSortMode] = useState<'updated' | 'title'>('updated')
  const [trashOpen, setTrashOpen] = useState(false)
  const [trashItems, setTrashItems] = useState<Entry[]>([])
  const [purgeConfirm, setPurgeConfirm] = useState<{ type: 'one' | 'all'; entry?: Entry } | null>(null)
  const [showVerPw, setShowVerPw] = useState(false)
  const [showVerPw2, setShowVerPw2] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const categorySelectRef = useRef<HTMLSelectElement | null>(null)

  const load = useCallback(async () => {
    try {
      const s = await window.nima.getVault(vaultId)
      setSnap(s)
      if (s.notice) toast(s.notice)
      const cats = s.data.categories.filter((c) => !c.deletedAt).sort((a, b) => a.sortOrder - b.sortOrder)
      setCatId((prev) => (cats.some((c) => c.id === prev) ? prev : (cats[0]?.id ?? '')))
    } catch (err) {
      toast(errorMessage(err))
      onBack()
    }
  }, [vaultId, toast, onBack])

  useEffect(() => {
    void load()
  }, [load, tick])

  const categories = useMemo(
    () => (snap ? snap.data.categories.filter((c) => !c.deletedAt).sort((a, b) => a.sortOrder - b.sortOrder) : []),
    [snap],
  )
  const counts = useMemo(() => {
    const map: Record<string, number> = {}
    for (const e of snap?.data.entries ?? []) {
      if (!e.deletedAt) map[e.categoryId] = (map[e.categoryId] ?? 0) + 1
    }
    return map
  }, [snap])
  const currentCat = categories.find((c) => c.id === catId) ?? null
  const q = query.trim().toLowerCase()
  const entries = useMemo(() => {
    const all = (snap?.data.entries ?? []).filter((e) => !e.deletedAt)
    // 契约 03 §7 要求跨分类搜索，03 line 41 要求浏览当前分类：有关键词时跨全库搜索，无关键词时浏览当前分类
    const filtered = q
      ? all.filter((e) => `${e.title} ${e.account} ${e.url}`.toLowerCase().includes(q))
      : all.filter((e) => e.categoryId === catId)
    return [...filtered].sort((a, b) =>
      sortMode === 'title' ? a.title.localeCompare(b.title, 'zh-CN') : b.updatedAt - a.updatedAt,
    )
  }, [snap, catId, q, sortMode])
  const current = detailClosed ? null : (entries.find((e) => e.id === entryId) ?? entries[0] ?? null)
  const versions = useMemo(
    () => (current && snap ? (snap.versions[current.id] ?? []) : []),
    [current, snap],
  )
  const totalEntries = useMemo(
    () => (snap ? snap.data.entries.filter((e) => !e.deletedAt).length : 0),
    [snap],
  )

  // 切换条目时把密码恢复为隐藏
  const currentId = current?.id ?? ''
  useEffect(() => {
    setShowPw(false)
    setShowPw2(false)
  }, [currentId])

  // 切换预览的历史版本时恢复默认掩码
  const versionViewId = versionView?.id ?? ''
  useEffect(() => {
    setShowVerPw(false)
    setShowVerPw2(false)
  }, [versionViewId])

  /* ================= 操作 ================= */

  const copy = async (text: string, label: string, isPassword = false) => {
    if (!text) {
      toast(`${label}为空`)
      return
    }
    let ok = false
    try {
      ok = await window.nima.clipboardWrite(text, isPassword ? 30_000 : undefined)
    } catch {
      ok = await copyText(text)
    }
    if (!ok) {
      toast('复制失败')
      return
    }
    toast(isPassword ? `已复制${label}（30 秒后若未被其它内容覆盖会自动清除）` : `已复制${label}`)
  }

  const jumpUrl = async (rawUrl: string) => {
    if (!rawUrl.trim()) return
    try {
      const r = await window.nima.openExternal(rawUrl)
      if (!r.ok) toast(r.message || '无法打开该官网链接')
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const openNewEntry = () => {
    if (!catId) {
      toast('请先新建一个分类')
      return
    }
    setDetailClosed(false)
    setEntryForm({ categoryId: catId, title: '', account: '', password: '', secondaryPassword: '', url: '', note: '', avatar: '' })
  }

  const openNewCategory = () => {
    if (hasOpenModal()) return
    setCatForm({ mode: 'new', name: '' })
  }

  const loadTrash = useCallback(async () => {
    try {
      const items = await window.nima.listTrash(vaultId)
      setTrashItems(items)
      return items.length
    } catch (err) {
      toast(errorMessage(err))
      return 0
    }
  }, [vaultId, toast])

  const openTrash = () => {
    setTrashOpen(true)
    void loadTrash()
  }

  const restoreTrashItem = async (item: Entry) => {
    try {
      await window.nima.restoreTrashEntry(vaultId, item.id)
      toast(`已从回收站恢复「${item.title}」`)
      await loadTrash()
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const confirmPurgeTrash = async () => {
    if (!purgeConfirm) return
    try {
      if (purgeConfirm.type === 'one' && purgeConfirm.entry) {
        await window.nima.purgeTrashEntry(vaultId, purgeConfirm.entry.id)
        toast('已彻底删除该密码项并清除其历史版本链')
      } else {
        const n = await window.nima.emptyTrash(vaultId)
        toast(`已清空回收站（彻底删除 ${n} 项）`)
      }
      setPurgeConfirm(null)
      await loadTrash()
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const moveCategoryOrder = async (dir: -1 | 1) => {
    if (!catForm || catForm.mode !== 'rename' || !catForm.id) return
    const idx = categories.findIndex((c) => c.id === catForm.id)
    const nextIdx = idx + dir
    if (idx < 0 || nextIdx < 0 || nextIdx >= categories.length) {
      toast(dir < 0 ? '已经在最上面了' : '已经在最下面了')
      return
    }
    const reordered = [...categories]
    const [moved] = reordered.splice(idx, 1)
    reordered.splice(nextIdx, 0, moved)
    try {
      for (let i = 0; i < reordered.length; i++) {
        const targetOrder = (i + 1) * 10
        if (reordered[i].sortOrder !== targetOrder) {
          await window.nima.updateCategory(vaultId, reordered[i].id, { sortOrder: targetOrder })
        }
      }
      toast('已调整分类顺序')
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  // 全局快捷键：Ctrl+K 聚焦搜索、Ctrl+N 新建密码项、Esc 关闭详情面板（有弹层时 Esc 交给 Modal 栈）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (hasOpenModal()) return
        setDetailClosed(true)
        return
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const k = e.key.toLowerCase()
        if (k === 'k') {
          e.preventDefault()
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        } else if (k === 'n') {
          if (hasOpenModal()) return
          e.preventDefault()
          openNewEntry()
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const openEditEntry = (e: Entry) => {
    setEntryForm({
      id: e.id,
      categoryId: e.categoryId,
      title: e.title,
      account: e.account,
      password: e.password,
      secondaryPassword: e.secondaryPassword ?? '',
      url: e.url,
      note: e.note,
      avatar: e.avatar ?? '',
    })
  }

  const openMoveCategoryMenu = () => {
    if (!current) return
    openEditEntry(current)
    window.setTimeout(() => categorySelectRef.current?.focus(), 80)
    toast('已打开编辑，可在「所属分类」中更换分类')
  }

  const saveEntry = async () => {
    if (!entryForm) return
    if (!entryForm.title.trim()) {
      toast('请填写标题')
      return
    }
    try {
      const payload = {
        categoryId: entryForm.categoryId,
        title: entryForm.title.trim(),
        account: entryForm.account,
        password: entryForm.password,
        secondaryPassword: entryForm.secondaryPassword.trim() || null,
        url: entryForm.url,
        note: entryForm.note,
        avatar: entryForm.avatar,
      }
      if (entryForm.id) {
        const updated = await window.nima.updateEntry(vaultId, entryForm.id, payload)
        setEntryId(updated.id)
        toast('已保存，并追加了一个新版本节点')
      } else {
        const created = await window.nima.createEntry(vaultId, payload)
        setCatId(created.categoryId)
        setEntryId(created.id)
        setQuery('')
        toast('已新建密码项')
      }
      setEntryForm(null)
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const confirmDeleteEntry = async () => {
    if (!delEntry) return
    try {
      await window.nima.deleteEntry(vaultId, delEntry.id)
      setDelEntry(null)
      setEntryId('')
      toast('已移入回收站')
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const saveCategory = async () => {
    if (!catForm) return
    const name = catForm.name.trim()
    if (!name) {
      toast('请输入分类名称')
      return
    }
    try {
      if (catForm.mode === 'rename' && catForm.id) {
        await window.nima.updateCategory(vaultId, catForm.id, { name })
        toast('已重命名分类')
      } else {
        const created = await window.nima.createCategory(vaultId, { name })
        setCatId(created.id)
        setQuery('')
        toast(`已创建分类「${name}」`)
      }
      setCatForm(null)
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const askDeleteCategory = (cat: Category) => {
    const others = categories.filter((c) => c.id !== cat.id)
    setCatForm(null)
    setDelCat({ cat, count: counts[cat.id] ?? 0, choice: others.length ? 'move' : 'withEntries', moveTo: others[0]?.id ?? '' })
  }

  const confirmDeleteCategory = async () => {
    if (!delCat) return
    try {
      if (delCat.count > 0 && delCat.choice === 'move') {
        if (!delCat.moveTo) {
          toast('请选择要移动到的分类')
          return
        }
        await window.nima.deleteCategory(vaultId, delCat.cat.id, { moveEntriesTo: delCat.moveTo })
        setCatId(delCat.moveTo)
        toast('已删除分类，条目已移到其他分类')
      } else {
        await window.nima.deleteCategory(vaultId, delCat.cat.id, { withEntries: true })
        toast('已删除分类及其中的密码项')
      }
      setDelCat(null)
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  const restoreVersion = async () => {
    if (!versionView || !current) return
    try {
      await window.nima.restoreVersion(vaultId, current.id, versionView.id)
      setVersionView(null)
      toast('已恢复到该版本（追加了一个新节点）')
      await load()
    } catch (err) {
      toast(errorMessage(err))
    }
  }

  if (!snap) {
    return (
      <>
        <div className="titlebar">
          <div className="tb-drag" />
          <WindowControls />
        </div>
        <div className="loading-screen">正在加载保险库…</div>
      </>
    )
  }

  const meta = snap.meta

  return (
    <>
      <div className="titlebar">
        <div className="tb-drag" />
        <WindowControls />
      </div>

      <div className="vault-body" data-vault-id={vaultId}>
        {/* 左：分类 */}
        <aside className="side">
          <div className="vault-head">
            <Avatar avatar={meta.avatar} title={meta.name} boxClass="vault-ic" colorBg={meta.color} label="保险库头像" />
            <div className="vault-meta">
              <b>{meta.name}</b>
              <span>
                {categories.length} 个分类 · {totalEntries} 个密码项
              </span>
            </div>
          </div>

          <div className="side-label">
            分类
            <button type="button" title="新建分类" onClick={() => setCatForm({ mode: 'new', name: '' })}>
              <Icon name="plus" size={12} />
            </button>
          </div>
          <div className="cats">
            {categories.length === 0 ? (
              <div className="empty-tip" style={{ padding: '10px 6px' }}>
                还没有分类
                <div style={{ marginTop: 8 }}>
                  <button
                    className="btn small"
                    type="button"
                    onClick={() => setCatForm({ mode: 'new', name: '' })}
                  >
                    新建分类
                  </button>
                </div>
              </div>
            ) : (
              categories.map((c, i) => (
                <div
                  key={c.id}
                  className={`cat${c.id === catId ? ' active' : ''}`}
                  role="button"
                  tabIndex={0}
                  data-cat-id={c.id}
                  onClick={() => {
                    setCatId(c.id)
                    setEntryId('')
                    setQuery('')
                    setDetailClosed(false)
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setCatId(c.id)
                      setEntryId('')
                      setQuery('')
                      setDetailClosed(false)
                    }
                  }}
                >
                  <span className="c-ic" style={{ background: CATEGORY_COLORS[i % CATEGORY_COLORS.length] }}>
                    <Icon name={CATEGORY_ICONS[i % CATEGORY_ICONS.length]} size={14} />
                  </span>
                  <span className="c-name">{c.name}</span>
                  <span className="c-n">{counts[c.id] ?? 0}</span>
                  <button
                    type="button"
                    className="cat-edit"
                    title={`编辑分类 ${c.name}`}
                    aria-label={`编辑分类 ${c.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      setCatForm({ mode: 'rename', id: c.id, name: c.name })
                    }}
                  >
                    <Icon name="pencil" size={12} />
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="side-label">其他</div>
          <button className="side-btn" type="button" title="回收站" data-testid="open-trash" onClick={openTrash}>
            <Icon name="trash" size={15} />
            回收站
          </button>

          <div className="side-bottom">
            <button
              className="api-card"
              type="button"
              title="本地 API 状态"
              onClick={() =>
                toast(
                  apiInfo.running
                    ? `本地 API 运行中：${apiInfo.url}（脚本可调用 /api/...）`
                    : '本地 API 未启动',
                )
              }
            >
              <span className="api-ic">
                <Icon name="code" size={15} />
              </span>
              <span className="api-tx">
                <b>本地 API</b>
                <span>
                  <i />
                  {apiInfo.running ? `运行中 · 127.0.0.1:${apiInfo.port}` : '未启动'}
                </span>
              </span>
            </button>
            <button className="side-btn" type="button" onClick={onBack}>
              <Icon name="lock" size={15} />
              锁定
            </button>
          </div>
        </aside>

        {/* 中：当前分类下的密码项 */}
        <section className="mid">
          <div className="mid-head">
            <div className="t">
              <h2>{currentCat?.name ?? '未选择分类'}</h2>
              <span className="cnt">{entries.length} 项</span>
            </div>
            <div className="mid-ops">
              <button
                className="icon-btn"
                type="button"
                title={sortMode === 'updated' ? '按更新时间排序' : '按标题排序'}
                data-testid="sort-toggle"
                onClick={() => {
                  const next = sortMode === 'updated' ? 'title' : 'updated'
                  setSortMode(next)
                  toast(next === 'title' ? '已切换为按标题排序' : '已切换为按更新时间排序')
                }}
              >
                <Icon name="sort" size={15} />
              </button>
              <button className="add-btn" type="button" title="新建密码项" onClick={openNewEntry}>
                <Icon name="plus" size={16} />
              </button>
            </div>
          </div>
          <div className="search">
            <Icon name="search" size={14} />
            <input
              ref={searchInputRef}
              value={query}
              placeholder="搜索此分类…"
              title="输入关键词时跨全部分类搜索；按 Ctrl+K 快速聚焦"
              onChange={(e) => {
                setQuery(e.target.value)
                setEntryId('')
                setDetailClosed(false)
              }}
            />
            <kbd>Ctrl K</kbd>
          </div>
          <div className="items">
            {entries.length === 0 ? (
              <div className="empty-tip">
                {q ? `没有找到包含「${query.trim()}」的密码项` : currentCat ? '这个分类还没有密码项' : '先新建一个分类，再添加密码项'}
                <div style={{ marginTop: 10, display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                  {currentCat ? (
                    <button className="btn small primary" type="button" onClick={openNewEntry}>
                      新建密码项
                    </button>
                  ) : (
                    <button className="btn small primary" type="button" onClick={openNewCategory}>
                      新建分类
                    </button>
                  )}
                  {q ? (
                    <button className="btn small" type="button" onClick={() => setQuery('')}>
                      清空搜索
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              entries.map((e) => {
                const hitOtherCat = Boolean(q) && e.categoryId !== catId
                const hitCatName = hitOtherCat ? categories.find((c) => c.id === e.categoryId)?.name : undefined
                return (
                  <button
                    key={e.id}
                    className={`item${current?.id === e.id ? ' active' : ''}`}
                    type="button"
                    data-entry-id={e.id}
                    onClick={() => {
                      setDetailClosed(false)
                      if (q && e.categoryId !== catId) setCatId(e.categoryId)
                      setEntryId(e.id)
                    }}
                  >
                    <Avatar avatar={e.avatar} title={e.title} boxClass="it-av" label={`${e.title} 头像`} />
                    <span className="it-tx">
                      <b>{e.title}</b>
                      <span>{hitCatName ? `${hitCatName} · ${e.account || e.url || '跨分类匹配'}` : e.account || e.url || '（无账号）'}</span>
                    </span>
                    <span className="it-time">{timeAgo(e.updatedAt)}</span>
                  </button>
                )
              })
            )}
          </div>
        </section>

        {/* 右：详情 */}
        <section className="detail">
          {current ? (
            <>
              <div className="d-head">
                <Avatar avatar={current.avatar} title={current.title} boxClass="d-av" label={`${current.title} 详情头像`} />
                <div className="d-title">
                  <h2>{current.title}</h2>
                  <p>
                    {current.url ? hostOf(current.url) : '无官网'} · {timeAgo(current.updatedAt)}更新
                  </p>
                </div>
                <div className="d-acts">
                  <button className="btn" type="button" onClick={() => openEditEntry(current)}>
                    <Icon name="pencil" size={13} />
                    编辑
                  </button>
                  <button className="icon-btn" type="button" title="更多" onClick={openMoveCategoryMenu}>
                    <Icon name="more" size={15} />
                  </button>
                </div>
              </div>

              <div className="card fields">
                <div className="row">
                  <span className="lab">账号</span>
                  <span className="val mono">{current.account || '—'}</span>
                  <button
                    className="rbtn rbtn-pill"
                    type="button"
                    title="复制账号"
                    data-testid="copy-account"
                    onClick={() => void copy(current.account, '账号')}
                  >
                    <Icon name="copy" size={12} />
                    复制
                  </button>
                </div>
                <div className="row">
                  <span className="lab">密码</span>
                  <span className={`val mono${showPw ? '' : ' dots'}`}>
                    {showPw ? current.password || '—' : maskDots(current.password)}
                  </span>
                  <button className="rbtn" type="button" title="显示 / 隐藏密码" data-testid="toggle-password" onClick={() => setShowPw((v) => !v)}>
                    <Icon name={showPw ? 'eyeOff' : 'eye'} size={15} />
                  </button>
                  <button
                    className="rbtn rbtn-pill"
                    type="button"
                    title="复制密码"
                    data-testid="copy-password"
                    onClick={() => void copy(current.password, '密码', true)}
                  >
                    <Icon name="copy" size={12} />
                    复制
                  </button>
                </div>
                <div className="row">
                  <span className="lab">二级密码</span>
                  <span className={`val mono${showPw2 ? '' : ' dots'}`}>
                    {current.secondaryPassword ? (showPw2 ? current.secondaryPassword : '•'.repeat(Math.max(6, current.secondaryPassword.length))) : '—'}
                  </span>
                  {current.secondaryPassword ? (
                    <button className="rbtn" type="button" title="显示 / 隐藏二级密码" data-testid="toggle-password2" onClick={() => setShowPw2((v) => !v)}>
                      <Icon name={showPw2 ? 'eyeOff' : 'eye'} size={15} />
                    </button>
                  ) : null}
                  <button
                    className="rbtn rbtn-pill"
                    type="button"
                    title="复制二级密码"
                    data-testid="copy-secondary"
                    onClick={() => void copy(current.secondaryPassword ?? '', '二级密码', true)}
                  >
                    <Icon name="copy" size={12} />
                    复制
                  </button>
                </div>
                <div className="row">
                  <span className="lab">官网</span>
                  <span className="val" title={current.url || undefined}>
                    {current.url ? hostOf(current.url) : '—'}
                  </span>
                  <button
                    className="rbtn rbtn-pill"
                    type="button"
                    title="复制官网链接"
                    data-testid="copy-url"
                    onClick={() => void copy(current.url, '官网链接')}
                  >
                    <Icon name="copy" size={12} />
                    复制
                  </button>
                  <button
                    className="rbtn rbtn-pill primary-pill"
                    type="button"
                    title="在浏览器中打开官网"
                    data-testid="jump-url"
                    onClick={() => void jumpUrl(current.url)}
                  >
                    <Icon name="external" size={12} />
                    跳转
                  </button>
                </div>
              </div>

              <div className="card note">
                <div className="note-head">
                  <div className="lab">备注</div>
                  <button
                    className="rbtn rbtn-pill"
                    type="button"
                    title="复制备注"
                    data-testid="copy-note"
                    onClick={() => void copy(current.note, '备注')}
                  >
                    <Icon name="copy" size={12} />
                    复制
                  </button>
                </div>
                <p>{current.note || '（无备注）'}</p>
              </div>

              <div className="card hist">
                <div className="hist-head">
                  <b>历史版本</b>
                  <span className="pill">{versions.length} 个节点</span>
                </div>
                <div className="chain">
                  {versions.map((v, i) => (
                    <Fragment key={v.id}>
                      {i > 0 ? <span className="link" /> : null}
                      <button
                        className={`node${i === versions.length - 1 ? ' cur' : ''}`}
                        type="button"
                        title={`${SOURCE_LABEL[v.source]} · ${new Date(v.createdAt).toLocaleString('zh-CN')}`}
                        onClick={() => setVersionView(v)}
                      >
                        <span className="dot">{v.seq}</span>
                        <span className="nl">{i === versions.length - 1 ? '当前' : SOURCE_LABEL[v.source]}</span>
                        <span className="nd">{fmtDate(v.createdAt)}</span>
                      </button>
                    </Fragment>
                  ))}
                </div>
              </div>

              <div className="d-foot">
                <button className="btn primary" type="button" onClick={() => openEditEntry(current)}>
                  <Icon name="pencil" size={13} />
                  编辑
                </button>
                <button className="btn danger" type="button" onClick={() => setDelEntry(current)}>
                  <Icon name="trash" size={13} />
                  删除
                </button>
              </div>
            </>
          ) : (
            <div className="detail-empty">
              <Icon name="inbox" size={30} />
              <span>选择左侧的密码项查看详情</span>
            </div>
          )}
        </section>
      </div>

      <div className="statusbar">
        <span className="st">
          <i />
          已解锁 · 本地 API {apiInfo.running ? `127.0.0.1:${apiInfo.port}` : '未启动'} · 脚本可读写
        </span>
        <span className="mono">明文 JSON · 自动备份</span>
      </div>

      {/* 新建 / 编辑密码项 */}
      <Modal open={Boolean(entryForm)} onClose={() => setEntryForm(null)} width={500}>
        {entryForm ? (
          <>
            <div className="sheet-head">
              <h3>{entryForm.id ? '编辑密码项' : '新建密码项'}</h3>
              <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setEntryForm(null)}>
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="form form-scroll">
              <AvatarPicker
                value={entryForm.avatar}
                onChange={(next) => setEntryForm({ ...entryForm, avatar: next })}
                title={entryForm.title || '?'}
                onToast={toast}
              />
              <div className="two">
                <label>
                  标题
                  <input
                    autoFocus
                    value={entryForm.title}
                    maxLength={60}
                    placeholder="例如：Steam"
                    onChange={(e) => setEntryForm({ ...entryForm, title: e.target.value })}
                  />
                </label>
                <label>
                  所属分类
                  <select ref={categorySelectRef} value={entryForm.categoryId} onChange={(e) => setEntryForm({ ...entryForm, categoryId: e.target.value })}>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                账号
                <input
                  value={entryForm.account}
                  placeholder="账号 / 邮箱 / 手机号"
                  onChange={(e) => setEntryForm({ ...entryForm, account: e.target.value })}
                />
              </label>
              <div className="two">
                <label>
                  密码
                  <PasswordFormInput
                    value={entryForm.password}
                    onChange={(v) => setEntryForm({ ...entryForm, password: v })}
                    allowGenerate
                    onGenerated={() => toast('已生成 20 位随机强密码，点击保存后生效')}
                  />
                </label>
                <label>
                  二级密码（可选）
                  <PasswordFormInput
                    value={entryForm.secondaryPassword}
                    placeholder="支付密码 / 二次验证码"
                    onChange={(v) => setEntryForm({ ...entryForm, secondaryPassword: v })}
                  />
                </label>
              </div>
              <label>
                官网
                <input
                  value={entryForm.url}
                  placeholder="https://"
                  onChange={(e) => setEntryForm({ ...entryForm, url: e.target.value })}
                />
              </label>
              <label>
                备注（可选）
                <textarea rows={2} value={entryForm.note} onChange={(e) => setEntryForm({ ...entryForm, note: e.target.value })} />
              </label>
            </div>
            <div className="sheet-foot">
              <button className="btn" type="button" onClick={() => setEntryForm(null)}>
                取消
              </button>
              <button className="btn primary" type="button" data-testid="save-entry" onClick={() => void saveEntry()}>
                保存
              </button>
            </div>
          </>
        ) : null}
      </Modal>

      {/* 新建 / 重命名分类 */}
      <Modal open={Boolean(catForm)} onClose={() => setCatForm(null)} width={360}>
        {catForm ? (
          <>
            <div className="sheet-head">
              <h3>{catForm.mode === 'rename' ? '重命名分类' : '新建分类'}</h3>
              <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setCatForm(null)}>
                <Icon name="close" size={13} />
              </button>
            </div>
            <div className="form">
              <label>
                分类名称
                <input
                  autoFocus
                  value={catForm.name}
                  maxLength={30}
                  placeholder="例如：游戏账号"
                  onChange={(e) => setCatForm({ ...catForm, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveCategory()
                  }}
                />
              </label>
              {catForm.mode === 'rename' ? (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: 'var(--ink-3)' }}>
                  <span>分类排列顺序</span>
                  <span style={{ display: 'flex', gap: 8 }}>
                    <button className="btn small" type="button" data-testid="cat-move-up" onClick={() => void moveCategoryOrder(-1)}>
                      上移
                    </button>
                    <button className="btn small" type="button" data-testid="cat-move-down" onClick={() => void moveCategoryOrder(1)}>
                      下移
                    </button>
                  </span>
                </div>
              ) : null}
            </div>
            <div className="sheet-foot" style={{ justifyContent: 'space-between' }}>
              {catForm.mode === 'rename' && catForm.id ? (
                <button
                  className="btn danger"
                  type="button"
                  onClick={() => {
                    const cat = categories.find((c) => c.id === catForm.id)
                    if (cat) askDeleteCategory(cat)
                  }}
                >
                  删除分类
                </button>
              ) : (
                <span />
              )}
              <span style={{ display: 'flex', gap: 8 }}>
                <button className="btn" type="button" onClick={() => setCatForm(null)}>
                  取消
                </button>
                <button className="btn primary" type="button" onClick={() => void saveCategory()}>
                  保存
                </button>
              </span>
            </div>
          </>
        ) : null}
      </Modal>

      {/* 删除分类：选择条目去向 */}
      <Modal open={Boolean(delCat)} onClose={() => setDelCat(null)} width={380}>
        {delCat ? (
          <>
            <div className="sheet-head">
              <h3>删除分类「{delCat.cat.name}」</h3>
              <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setDelCat(null)}>
                <Icon name="close" size={13} />
              </button>
            </div>
            {delCat.count === 0 ? (
              <div className="del-text">这个分类下没有密码项，确定删除吗？</div>
            ) : (
              <>
                <div className="del-text">
                  这个分类下还有 <b>{delCat.count} 个密码项</b>，请选择怎么处理：
                </div>
                <div className="radio-row">
                  <button
                    className={`radio-opt${delCat.choice === 'move' ? ' on' : ''}`}
                    type="button"
                    disabled={categories.length <= 1}
                    onClick={() => setDelCat({ ...delCat, choice: 'move' })}
                  >
                    移到其他分类
                  </button>
                  <button
                    className={`radio-opt${delCat.choice === 'withEntries' ? ' on' : ''}`}
                    type="button"
                    onClick={() => setDelCat({ ...delCat, choice: 'withEntries' })}
                  >
                    连同条目一起删除
                  </button>
                </div>
                {delCat.choice === 'move' ? (
                  <div className="form" style={{ marginTop: 10 }}>
                    <label>
                      移动到
                      <select value={delCat.moveTo} onChange={(e) => setDelCat({ ...delCat, moveTo: e.target.value })}>
                        {categories
                          .filter((c) => c.id !== delCat.cat.id)
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                    </label>
                  </div>
                ) : null}
              </>
            )}
            <div className="sheet-foot">
              <button className="btn" type="button" onClick={() => setDelCat(null)}>
                取消
              </button>
              <button className="btn danger-solid" type="button" onClick={() => void confirmDeleteCategory()}>
                删除
              </button>
            </div>
          </>
        ) : null}
      </Modal>

      {/* 删除密码项 */}
      <Modal open={Boolean(delEntry)} onClose={() => setDelEntry(null)} width={360}>
        <div className="sheet-head">
          <h3>删除密码项</h3>
          <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setDelEntry(null)}>
            <Icon name="close" size={13} />
          </button>
        </div>
        <div className="del-text">
          确定删除 <b>{delEntry?.title}</b> 吗？
          <br />
          会移入回收站，历史版本仍会保留。
        </div>
        <div className="sheet-foot">
          <button className="btn" type="button" onClick={() => setDelEntry(null)}>
            取消
          </button>
          <button className="btn danger-solid" type="button" onClick={() => void confirmDeleteEntry()}>
            删除
          </button>
        </div>
      </Modal>

      {/* 查看 / 恢复历史版本 */}
      <Modal open={Boolean(versionView)} onClose={() => setVersionView(null)} width={420}>
        {versionView ? (
          (() => {
            const prevNode = versions.find((n) => n.id === versionView.prevId)
            const snap = versionView.snapshot
            const changedSet = new Set<string>(versionView.changedFields)
            if (prevNode) {
              for (const key of Object.keys(FIELD_LABELS)) {
                if ((snap as unknown as Record<string, unknown>)[key] !== (prevNode.snapshot as unknown as Record<string, unknown>)[key]) {
                  changedSet.add(key)
                }
              }
            }
            const rowCls = (k: string) => `row${changedSet.has(k) ? ' row-changed' : ''}`
            const fieldLabels = Object.keys(FIELD_LABELS)
              .filter((k) => changedSet.has(k))
              .map((k) => FIELD_LABELS[k])
            return (
              <>
                <div className="sheet-head">
                  <h3>
                    版本 #{versionView.seq} · {SOURCE_LABEL[versionView.source]}
                  </h3>
                  <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setVersionView(null)}>
                    <Icon name="close" size={13} />
                  </button>
                </div>
                <p style={{ fontSize: 11.5, color: 'var(--ink-3)', margin: '-4px 0 10px' }}>
                  {new Date(versionView.createdAt).toLocaleString('zh-CN')}
                  {fieldLabels.length > 0 ? ` · 改动：${fieldLabels.join('、')}` : ''}
                </p>
                <div className="card fields">
                  <div className={rowCls('title')} data-field="title">
                    <span className="lab">标题</span>
                    <span className="val">{snap.title}</span>
                    <button
                      className="rbtn rbtn-pill"
                      type="button"
                      title="复制历史标题"
                      onClick={() => void copy(snap.title, '历史标题')}
                    >
                      <Icon name="copy" size={12} />
                      复制
                    </button>
                  </div>
                  <div className={rowCls('account')} data-field="account">
                    <span className="lab">账号</span>
                    <span className="val mono">{snap.account || '—'}</span>
                    <button
                      className="rbtn rbtn-pill"
                      type="button"
                      title="复制历史账号"
                      onClick={() => void copy(snap.account, '历史账号')}
                    >
                      <Icon name="copy" size={12} />
                      复制
                    </button>
                  </div>
                  <div className={rowCls('password')} data-field="password">
                    <span className="lab">密码</span>
                    <span className={`val mono${showVerPw ? '' : ' dots'}`}>
                      {showVerPw ? snap.password || '—' : maskDots(snap.password)}
                    </span>
                    <button
                      className="rbtn"
                      type="button"
                      title="显示 / 隐藏历史密码"
                      data-testid="ver-toggle-pw"
                      onClick={() => setShowVerPw((v) => !v)}
                    >
                      <Icon name={showVerPw ? 'eyeOff' : 'eye'} size={15} />
                    </button>
                    <button
                      className="rbtn rbtn-pill"
                      type="button"
                      title="复制历史密码"
                      data-testid="ver-copy-pw"
                      onClick={() => void copy(snap.password, '历史密码', true)}
                    >
                      <Icon name="copy" size={12} />
                      复制
                    </button>
                  </div>
                  {snap.secondaryPassword ? (
                    <div className={rowCls('secondaryPassword')} data-field="secondaryPassword">
                      <span className="lab">二级密码</span>
                      <span className={`val mono${showVerPw2 ? '' : ' dots'}`}>
                        {showVerPw2 ? snap.secondaryPassword : maskDots(snap.secondaryPassword)}
                      </span>
                      <button
                        className="rbtn"
                        type="button"
                        title="显示 / 隐藏历史二级密码"
                        data-testid="ver-toggle-pw2"
                        onClick={() => setShowVerPw2((v) => !v)}
                      >
                        <Icon name={showVerPw2 ? 'eyeOff' : 'eye'} size={15} />
                      </button>
                      <button
                        className="rbtn rbtn-pill"
                        type="button"
                        title="复制历史二级密码"
                        onClick={() => void copy(snap.secondaryPassword ?? '', '历史二级密码', true)}
                      >
                        <Icon name="copy" size={12} />
                        复制
                      </button>
                    </div>
                  ) : null}
                  <div className={rowCls('url')} data-field="url">
                    <span className="lab">官网</span>
                    <span className="val">{snap.url ? hostOf(snap.url) : '—'}</span>
                    <button
                      className="rbtn rbtn-pill"
                      type="button"
                      title="复制历史官网链接"
                      onClick={() => void copy(snap.url, '历史官网链接')}
                    >
                      <Icon name="copy" size={12} />
                      复制
                    </button>
                  </div>
                  <div className={rowCls('note')} data-field="note">
                    <span className="lab">备注</span>
                    <span className="val" style={{ whiteSpace: 'normal', padding: '8px 0', lineHeight: 1.55 }}>
                      {snap.note || '—'}
                    </span>
                    <button
                      className="rbtn rbtn-pill"
                      type="button"
                      title="复制历史备注"
                      onClick={() => void copy(snap.note, '历史备注')}
                    >
                      <Icon name="copy" size={12} />
                      复制
                    </button>
                  </div>
                </div>
                <div className="sheet-foot">
                  <button className="btn" type="button" onClick={() => setVersionView(null)}>
                    关闭
                  </button>
                  {current && versionView.id !== current.currentVersionId ? (
                    <button className="btn primary" type="button" onClick={() => void restoreVersion()}>
                      恢复到此版本
                    </button>
                  ) : null}
                </div>
              </>
            )
          })()
        ) : null}
      </Modal>

      {/* 回收站：恢复、彻底删除、清空 */}
      <Modal open={trashOpen} onClose={() => setTrashOpen(false)} width={480}>
        <div className="sheet-head">
          <h3>回收站</h3>
          <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setTrashOpen(false)}>
            <Icon name="close" size={13} />
          </button>
        </div>
        {trashItems.length === 0 ? (
          <div className="empty-tip">回收站是空的</div>
        ) : (
          <div className="trash-list">
            {trashItems.map((item) => (
              <div className="trash-item" key={item.id} data-trash-entry-id={item.id}>
                <div className="trash-tx">
                  <b>{item.title}</b>
                  <span>
                    {item.account || item.url || '无账号'} · 删除于 {new Date(item.deletedAt ?? item.updatedAt).toLocaleString('zh-CN')}
                  </span>
                </div>
                <button
                  className="btn small primary"
                  type="button"
                  title="恢复该密码项"
                  data-testid={`trash-restore-${item.id}`}
                  data-action="trash-restore"
                  onClick={() => void restoreTrashItem(item)}
                >
                  恢复
                </button>
                <button
                  className="btn small danger"
                  type="button"
                  title="彻底删除（不可恢复）"
                  data-testid={`trash-purge-${item.id}`}
                  data-action="trash-purge"
                  onClick={() => setPurgeConfirm({ type: 'one', entry: item })}
                >
                  彻底删除
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="sheet-foot">
          <button className="btn" type="button" onClick={() => setTrashOpen(false)}>
            关闭
          </button>
          {trashItems.length > 0 ? (
            <button className="btn danger-solid" type="button" data-testid="trash-empty" onClick={() => setPurgeConfirm({ type: 'all' })}>
              清空回收站
            </button>
          ) : null}
        </div>
      </Modal>

      {/* 彻底删除 / 清空回收站二次确认 */}
      <Modal open={Boolean(purgeConfirm)} onClose={() => setPurgeConfirm(null)} width={380}>
        <div className="sheet-head">
          <h3>{purgeConfirm?.type === 'all' ? '清空回收站' : '彻底删除密码项'}</h3>
          <button className="icon-btn plain" type="button" title="关闭" aria-label="关闭" onClick={() => setPurgeConfirm(null)}>
            <Icon name="close" size={13} />
          </button>
        </div>
        <div className="del-text">
          {purgeConfirm?.type === 'all' ? (
            <>
              确定清空回收站吗？共 <b>{trashItems.length}</b> 项将被彻底删除。
            </>
          ) : (
            <>
              确定彻底删除 <b>{purgeConfirm?.entry?.title}</b> 吗？
            </>
          )}
          <br />
          彻底删除后无法恢复，其所有历史版本也会一并清除。
        </div>
        <div className="sheet-foot">
          <button className="btn" type="button" onClick={() => setPurgeConfirm(null)}>
            取消
          </button>
          <button className="btn danger-solid" type="button" data-testid="confirm-purge" onClick={() => void confirmPurgeTrash()}>
            确认彻底删除
          </button>
        </div>
      </Modal>
    </>
  )
}
