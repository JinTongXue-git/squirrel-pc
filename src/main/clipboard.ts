import { clipboard } from 'electron'

/**
 * 统一的剪贴板写入入口（IPC 按钮、本地接口、内嵌调试接口共用同一处理函数）：
 * - autoClearMs > 0 时到期自动清除，但只有剪贴板内容仍是本次写入值才清，绝不误删用户中途复制的新内容。
 */
export async function writeClipboard(text: string, autoClearMs?: number): Promise<boolean> {
  const written = String(text ?? '')
  await clipboard.writeText(written)
  if (autoClearMs && Number.isFinite(autoClearMs) && autoClearMs > 0) {
    setTimeout(() => {
      void (async () => {
        try {
          if ((await clipboard.readText()) === written) await clipboard.clear()
        } catch {
          // 忽略剪贴板占用异常
        }
      })()
    }, autoClearMs)
  }
  return true
}

export async function readClipboard(): Promise<string> {
  return clipboard.readText()
}
