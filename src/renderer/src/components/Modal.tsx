import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'

interface ModalStackEntry {
  id: symbol
  el: HTMLElement | null
  onClose: () => void
}

const modalStack: ModalStackEntry[] = []
let globalListenersAttached = false
let stackVersion = 0
const stackSubscribers = new Set<() => void>()

function bumpStackVersion(): void {
  stackVersion += 1
  for (const fn of [...stackSubscribers]) fn()
}

function subscribeStack(fn: () => void): () => void {
  stackSubscribers.add(fn)
  return () => {
    stackSubscribers.delete(fn)
  }
}

function getStackVersion(): number {
  return stackVersion
}

export function hasOpenModal(): boolean {
  return modalStack.length > 0
}

export function getOpenModalCount(): number {
  return modalStack.length
}

/** 关闭最上层弹层（调用它自己的 React onClose 回调，和点击 X 完全同一套逻辑）；返回是否有关闭动作 */
export function closeTopModal(): boolean {
  const top = modalStack[modalStack.length - 1]
  if (!top) return false
  top.onClose()
  return true
}

function focusableIn(root: HTMLElement): HTMLElement[] {
  const selector =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.getClientRects().length > 0 && el.getAttribute('aria-hidden') !== 'true',
  )
}

function ensureFocusInsideTop(): void {
  const top = modalStack[modalStack.length - 1]
  if (!top || !top.el) return
  const active = document.activeElement as HTMLElement | null
  if (active && top.el.contains(active)) return
  const items = focusableIn(top.el)
  if (items.length > 0) items[0].focus({ preventScroll: true })
  else top.el.focus({ preventScroll: true })
}

function onGlobalKeyDown(e: KeyboardEvent): void {
  if (modalStack.length === 0) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    closeTopModal()
    return
  }
  if (e.key === 'Tab') {
    const top = modalStack[modalStack.length - 1]
    if (!top?.el) return
    const items = focusableIn(top.el)
    e.preventDefault()
    if (items.length === 0) {
      top.el.focus({ preventScroll: true })
      return
    }
    const active = document.activeElement as HTMLElement | null
    const idx = active ? items.indexOf(active) : -1
    let nextIdx: number
    if (idx < 0) nextIdx = e.shiftKey ? items.length - 1 : 0
    else if (e.shiftKey) nextIdx = idx <= 0 ? items.length - 1 : idx - 1
    else nextIdx = idx >= items.length - 1 ? 0 : idx + 1
    items[nextIdx].focus({ preventScroll: true })
  }
}

function onGlobalFocusIn(e: FocusEvent): void {
  if (modalStack.length === 0) return
  const top = modalStack[modalStack.length - 1]
  const target = e.target as Node | null
  if (top?.el && target && !top.el.contains(target)) {
    ensureFocusInsideTop()
  }
}

function attachGlobalListeners(): void {
  if (globalListenersAttached) return
  globalListenersAttached = true
  window.addEventListener('keydown', onGlobalKeyDown, true)
  window.addEventListener('focusin', onGlobalFocusIn, true)
}

function detachGlobalListenersIfIdle(): void {
  if (modalStack.length > 0 || !globalListenersAttached) return
  globalListenersAttached = false
  window.removeEventListener('keydown', onGlobalKeyDown, true)
  window.removeEventListener('focusin', onGlobalFocusIn, true)
}

export function Modal({
  open,
  onClose,
  width,
  children,
}: {
  open: boolean
  onClose: () => void
  width?: number
  children: ReactNode
}) {
  const idRef = useRef<symbol | null>(null)
  if (!idRef.current) idRef.current = Symbol('modal')
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const prevFocusRef = useRef<HTMLElement | null>(null)

  const version = useSyncExternalStore(subscribeStack, getStackVersion, getStackVersion)
  void version

  useLayoutEffect(() => {
    if (!open) return
    const id = idRef.current!
    prevFocusRef.current = (document.activeElement as HTMLElement | null) ?? null
    const entry: ModalStackEntry = { id, el: sheetRef.current, onClose: () => onCloseRef.current() }
    modalStack.push(entry)
    attachGlobalListeners()
    bumpStackVersion()

    const focusTimer = window.setTimeout(() => {
      if (modalStack[modalStack.length - 1]?.id === id) ensureFocusInsideTop()
    }, 0)

    return () => {
      window.clearTimeout(focusTimer)
      const idx = modalStack.findIndex((m) => m.id === id)
      if (idx >= 0) modalStack.splice(idx, 1)
      detachGlobalListenersIfIdle()
      bumpStackVersion()
      const prev = prevFocusRef.current
      if (prev && prev.isConnected && modalStack.length === 0) {
        window.setTimeout(() => {
          try {
            if (prev.isConnected) prev.focus({ preventScroll: true })
          } catch {
            // 忽略还原焦点异常
          }
        }, 0)
      }
    }
  }, [open])

  if (!open) return null
  const stackIndex = Math.max(0, modalStack.findIndex((m) => m.id === idRef.current))
  return (
    <div
      className="modal show"
      data-modal-top={stackIndex === modalStack.length - 1 ? '1' : '0'}
      style={{ zIndex: 80 + stackIndex * 2 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={sheetRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        style={width ? { width: `min(${width}px, calc(100vw - 40px))` } : undefined}
      >
        {children}
      </div>
    </div>
  )
}
