import { create } from 'zustand'
import {
  PANEL_PREFERENCE_KEYS,
  panelPreferencesPatchSchema,
  panelPreferencesSchema,
  type PanelPreferences,
  type PanelPreferencesPatch,
} from '@mc-commander/schemas'
import { ApiError, NetworkError } from '@/api/client'
import { getFriendlyErrorText } from '@/api/errors'
import { apiGetPreferences, apiPutPreferences } from '@/api/preferences'
import { useConnectionStore } from '@/stores/connection'

interface PanelPreferencesState {
  /** 只发布服务端已确认的快照。null 表示尚未读到，{} 才表示从未配置。 */
  remote: PanelPreferences | null
  loading: boolean
  saving: boolean
  /** 切换面板时使编辑中的目标失效，包含切走又切回同一地址。 */
  generation: number
  hydrate: () => Promise<void>
  reset: () => void
  save: (patch: PanelPreferencesPatch) => Promise<void>
}

class PreferenceError extends Error {}

export function preferenceSaveError(error: unknown): string {
  if (error instanceof PreferenceError) return error.message
  if (error instanceof ApiError) return getFriendlyErrorText(error)
  if (error instanceof NetworkError) return `${error.message}，请核对后重试。`
  return '无法确认是否已保存，请检查面板连接后重试。'
}

type Connection = ReturnType<typeof useConnectionStore.getState>

function isCurrentPanel(config: Connection) {
  const { baseUrl, apiKey, status } = useConnectionStore.getState()
  return config.baseUrl === baseUrl && config.apiKey === apiKey && config.status === status
}

function snapshot(data: unknown) {
  const parsed = panelPreferencesSchema.safeParse(data)
  if (!parsed.success) throw new PreferenceError('无法读取面板返回的偏好，请重新加载后核对。')
  return parsed.data
}

function checkedPatch(patch: PanelPreferencesPatch) {
  const parsed = panelPreferencesPatchSchema.safeParse(patch)
  if (parsed.success && PANEL_PREFERENCE_KEYS.some((key) => parsed.data[key] !== undefined)) {
    return parsed.data
  }
  const issue = parsed.error?.issues[0]
  if (issue?.code === 'too_big') {
    if (issue.origin === 'array') {
      throw new PreferenceError(`最多保存 ${issue.maximum} 项，请先移除不需要的内容。`)
    }
    const field = issue.path.at(-1)
    const label = field === 'name' ? '名称' : field === 'content' ? '公告文案' : '内容'
    throw new PreferenceError(`${label}不能超过 ${issue.maximum} 个字符，请缩短后重试。`)
  }
  throw new PreferenceError('请检查要保存的内容后重试。')
}

export const usePanelPreferencesStore = create<PanelPreferencesState>()((set, get) => {
  // GET 和 PUT 都返回完整快照，共用序号；重置或开始写入即使旧的读取失效。
  let revision = 0
  let loadedFor: Connection | null = null

  return {
    remote: null,
    loading: false,
    saving: false,
    generation: 0,

    hydrate: async () => {
      const config = useConnectionStore.getState()
      if (config.status !== 'ready' || get().saving) return
      const request = ++revision
      set({ loading: true })
      try {
        const data = await apiGetPreferences(config)
        if (request !== revision || !isCurrentPanel(config)) return
        const remote = snapshot(data)
        loadedFor = config
        set({ remote })
      } catch {
        // 读取失败保留已确认的快照；首次加载失败时由编辑入口提供重试。
      } finally {
        if (request === revision) set({ loading: false })
      }
    },

    reset: () => {
      revision++
      loadedFor = null
      set({ remote: null, loading: false, saving: false, generation: get().generation + 1 })
    },

    save: async (input) => {
      const { remote, saving } = get()
      if (!remote) throw new PreferenceError('面板偏好尚未加载，请重新加载后重试。')
      if (saving) throw new PreferenceError('其他面板偏好正在保存，请稍后重试。')
      const changed = '面板连接已切换，请在当前面板重新核对。'
      if (loadedFor && !isCurrentPanel(loadedFor)) throw new PreferenceError(changed)
      const patch = checkedPatch(input)
      const keys = PANEL_PREFERENCE_KEYS.filter((key) => patch[key] !== undefined)
      const config = useConnectionStore.getState()
      const request = ++revision
      const checkCurrent = () => {
        if (request !== revision || !isCurrentPanel(config)) throw new PreferenceError(changed)
      }
      set({ saving: true, loading: false })
      try {
        // 接口按键整项替换，不支持条件写。只核对待写键，其他设备改动无关项不阻塞。
        const latest = snapshot(await apiGetPreferences(config))
        checkCurrent()
        if (keys.some((key) => JSON.stringify(latest[key]) !== JSON.stringify(remote[key]))) {
          set({ remote: latest })
          throw new PreferenceError('这项偏好已在别处更改，已加载最新内容。请核对后重试。')
        }
        const result = snapshot(await apiPutPreferences(config, patch))
        checkCurrent()
        // 契约校验统一了字段顺序；成功信封本身不保证写入项与提交内容一致。
        if (keys.some((key) => JSON.stringify(result[key]) !== JSON.stringify(patch[key]))) {
          throw new PreferenceError('面板返回的内容与提交不符，无法确认是否已保存。请核对后重试。')
        }
        set({ remote: result })
      } finally {
        if (request === revision) set({ saving: false })
      }
    },
  }
})

export function isPreferenceLoaded(): boolean {
  return usePanelPreferencesStore.getState().remote !== null
}

export function readPreference<K extends keyof PanelPreferences>(
  key: K,
  fallback: NonNullable<PanelPreferences[K]>,
): NonNullable<PanelPreferences[K]> {
  const value = usePanelPreferencesStore.getState().remote?.[key]
  return (value ?? fallback) as NonNullable<PanelPreferences[K]>
}

export function writePreference<K extends keyof PanelPreferences>(
  key: K,
  value: NonNullable<PanelPreferences[K]>,
): Promise<void> {
  return usePanelPreferencesStore.getState().save({ [key]: value })
}
