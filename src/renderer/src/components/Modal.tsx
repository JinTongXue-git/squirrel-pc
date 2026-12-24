import type { ReactNode } from 'react'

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
  if (!open) return null
  return (
    <div
      className="modal show"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="sheet" style={width ? { width: `min(${width}px, calc(100vw - 40px))` } : undefined}>
        {children}
      </div>
    </div>
  )
}
