import { create } from 'zustand'
import type { ConnectionConfig } from '@/api/client'
import { panelAddress, sessionAppliesToPanel } from '@/lib/mc-connection'
import { getStoredSession } from '@/stores/auth'

// 连接配置只持久化面板地址；直连 API Key 限当前页面，管理员会话由 auth store 管理。
const CONFIG_STORAGE_KEY = 'mcs-connection'

export type ConnectionStatus = 'unconfigured' | 'configuring' | 'ready'

function saveBaseUrl(baseUrl: string): boolean {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify({ baseUrl }))
    return true
  } catch {
    return false
  }
}

function readInitialBaseUrl(): string {
  let baseUrl = ''
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY)
    if (raw === null) return ''
    const stored = JSON.parse(raw) as { baseUrl?: unknown } | null
    if (typeof stored?.baseUrl === 'string') {
      baseUrl = stored.baseUrl
      // 不恢复额外字段；含明文的记录必须覆盖，覆盖失败则尽力删除。
      if (Object.keys(stored).length === 1 || saveBaseUrl(baseUrl)) return baseUrl
    }
  } catch {
    // 无法解析的记录也应清除。
  }
  try {
    localStorage.removeItem(CONFIG_STORAGE_KEY)
  } catch {
    // 浏览器禁用存储时仍允许使用内存中的地址。
  }
  return baseUrl
}

/**
 * 连接就绪判定：本面板可用的凭据存在——API Key，或**属于本面板**的登录会话
 * （auth store 读取，单向依赖无环）。会话属于别的面板时不算就绪：
 * 那时请求跑不通，界面该把用户引到登录/配置，而不是发一串注定 401 的查询。
 */
function hasCredentials(config: ConnectionConfig): boolean {
  return Boolean(config.apiKey) || sessionAppliesToPanel(getStoredSession(), config.baseUrl)
}

interface ConnectionState extends ConnectionConfig {
  status: ConnectionStatus
  /** 返回地址是否持久化。表单保存要求写入成功；登录、退出和服务端轮换必须即时更新内存。 */
  setConfig: (
    config: Partial<ConnectionConfig>,
    persistence?: 'required' | 'best-effort',
  ) => boolean
  setStatus: (status: ConnectionStatus) => void
  /** 按当前凭据（API Key + 会话令牌）重算 status（auth 状态变更后由其触发） */
  refreshStatus: () => void
}

export const useConnectionStore = create<ConnectionState>()((set, get) => {
  const initial = { baseUrl: readInitialBaseUrl(), apiKey: '' }
  return {
    ...initial,
    status: hasCredentials(initial) ? 'ready' : 'unconfigured',
    setConfig: (config, persistence = 'best-effort') => {
      const current = get()
      const baseUrl = config.baseUrl ?? current.baseUrl
      const next = {
        baseUrl,
        apiKey:
          config.apiKey ??
          (panelAddress(baseUrl) === panelAddress(current.baseUrl) ? current.apiKey : ''),
      }
      const persisted = saveBaseUrl(baseUrl)
      if (!persisted && persistence === 'required') return false
      set({ ...next, status: hasCredentials(next) ? 'ready' : 'unconfigured' })
      return persisted
    },
    setStatus: (status) => set({ status }),
    refreshStatus: () => {
      const { baseUrl, apiKey } = get()
      set({ status: hasCredentials({ baseUrl, apiKey }) ? 'ready' : 'unconfigured' })
    },
  }
})

/**
 * 本面板可用的凭据是否存在——路由守卫（loader 在 React 周期外）与 status 共用同一口径。
 * 不能只看「有没有会话令牌」：会话属于别的面板时它对本面板无效，
 * 只看令牌会让用户卡在「进得去但所有查询都被禁用」的死角（且 /login 被守卫弹回）。
 */
export function hasUsableCredentials(): boolean {
  const { baseUrl, apiKey } = useConnectionStore.getState()
  return hasCredentials({ baseUrl, apiKey })
}
