export function WindowControls() {
  return (
    <div className="wctrl">
      <button className="wc" type="button" title="最小化" onClick={() => window.nima.winMinimize()}>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M5 12h14" />
        </svg>
      </button>
      <button className="wc" type="button" title="最大化" onClick={() => window.nima.winToggleMaximize()}>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
          <rect x="6" y="6" width="12" height="12" rx="1.2" />
        </svg>
      </button>
      <button className="wc close" type="button" title="关闭" onClick={() => window.nima.winClose()}>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  )
}
