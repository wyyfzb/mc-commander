export const AUTO_RELOAD_DELAY_MS = 3_000
const MARKER_KEY = 'mcs-auto-reload-version'
let reloadingVersion: string | null = null

/** 缓存若仍提供同一个旧界面，只给手动兜底，不循环刷新。 */
export function hasAttemptedAutoReload(version: string): boolean {
  if (reloadingVersion === version) return true
  try {
    return sessionStorage.getItem(MARKER_KEY) === version
  } catch {
    return false
  }
}

export function scheduleAutoReload(
  version: string,
  { reload = () => window.location.reload() }: { reload?: () => void } = {},
): number | null {
  if (hasAttemptedAutoReload(version)) return null
  return window.setTimeout(() => {
    if (hasAttemptedAutoReload(version)) return
    reloadingVersion = version
    try {
      // 定时器可能被取消，只有真正发出刷新才写入标记。
      sessionStorage.setItem(MARKER_KEY, version)
    } catch {
      // 存储不可用时只在本页去重。
    }
    reload()
  }, AUTO_RELOAD_DELAY_MS)
}
