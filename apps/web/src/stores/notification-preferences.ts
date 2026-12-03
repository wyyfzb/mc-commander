import { create } from 'zustand'
import { notificationPreferencesSchema, type NotificationPreferences } from '@mc-commander/schemas'

/**
 * 通知偏好的内存副本（真实来源是服务端偏好台账）。
 *
 * 按「后果」存三档 + 两个附加项，而不是 38 个逐类型开关：写入侧（服务端总线）
 * 用它决定事实的 remind，界面侧只渲染当前值。没有本地持久化，也没有默认值映射表。
 */
export type NotificationLevel = NotificationPreferences['level']

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  level: 'faults-and-alerts',
  scope: null,
  playerPresence: 'record',
}

interface NotificationPreferenceState {
  prefs: NotificationPreferences
  /** 服务端偏好拉回后整体替换（含显式保存成功后的确认值） */
  replaceAll: (prefs: NotificationPreferences | undefined) => void
}

export const useNotificationPreferenceStore = create<NotificationPreferenceState>()((set) => ({
  prefs: DEFAULT_NOTIFICATION_PREFERENCES,
  // 台账存的是任意 JSON：形状不合契约时按「从未配置」渲染，否则设置页会一个选项都不选中
  replaceAll: (prefs) => {
    const parsed = notificationPreferencesSchema.safeParse(prefs)
    set({ prefs: parsed.success ? parsed.data : DEFAULT_NOTIFICATION_PREFERENCES })
  },
}))

/** 同步读取当前偏好（非 React 场景，如事件处理） */
export function readNotificationPreferences(): NotificationPreferences {
  return useNotificationPreferenceStore.getState().prefs
}
