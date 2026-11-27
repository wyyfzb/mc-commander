/**
 * 面板更新后的自动重新加载。
 *
 * 刷新是加载新界面必需的一步，不该让用户点按钮；延迟几秒只为让「已更新到 vX」
 * 的提示来得及被看见。sessionStorage 记录「为哪个版本自动刷新过」：
 * 如果刷新后仍拿到旧 bundle（例如 Service Worker 还在发旧资源），
 * 不再循环刷新，交给调用方显示一次手动兜底入口。
 *
 * `PAGE_LOADED_AT` 区分「之前某次加载尝试过」（< 本次加载）与「本次加载刚排进
 * 定时器」（≥ 本次加载）：同一页面的重渲染不会被误读成「已尝试过」。
 */
export const AUTO_RELOAD_DELAY_MS = 3_000

const MARKER_KEY = 'mcs-auto-reload-version'

/** 模块求值时刻＝本次页面加载时刻 */
const PAGE_LOADED_AT = Date.now()

interface AutoReloadMarker {
  version: string
  at: number
}

function readMarker(): AutoReloadMarker | null {
  try {
    const raw = sessionStorage.getItem(MARKER_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<AutoReloadMarker>
    if (typeof parsed.version !== 'string' || typeof parsed.at !== 'number') return null
    return { version: parsed.version, at: parsed.at }
  } catch {
    return null
  }
}

/** 本次页面加载之前，是否已经为该版本自动刷新过（刷新后仍是旧界面时用于兜底文案） */
export function hasAttemptedAutoReload(version: string): boolean {
  const marker = readMarker()
  return marker?.version === version && marker.at < PAGE_LOADED_AT
}

/**
 * 安排一次自动刷新，返回定时器 id（调用方在卸载时清理）。
 * 同一版本在之前的加载里已经试过：不再排定时器，返回 null，由调用方显示手动入口。
 *
 * `reload` 默认走 window.location.reload；测试注入替身（jsdom 的 reload 不可重定义）。
 */
export function scheduleAutoReload(
  version: string,
  {
    delayMs = AUTO_RELOAD_DELAY_MS,
    reload = () => window.location.reload(),
  }: { delayMs?: number; reload?: () => void } = {},
): number | null {
  if (hasAttemptedAutoReload(version)) return null
  try {
    sessionStorage.setItem(MARKER_KEY, JSON.stringify({ version, at: Date.now() }))
  } catch {
    // 隐私模式/禁用存储：去重做不到，仍然安排刷新
  }
  return window.setTimeout(reload, delayMs)
}
