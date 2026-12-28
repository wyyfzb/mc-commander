import { create } from 'zustand'
import { notificationPreferencesSchema, type NotificationPreferences } from '@mc-commander/schemas'

/**
 * 通知偏好的内存副本（真实来源是服务端偏好台账）。
 *
 * 服务端按范围、游戏订阅与后台提醒级别决定写入时的 remind，界面只渲染当前值。
 */
export type NotificationLevel = NotificationPreferences['level']

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  level: 'faults-and-alerts',
  scope: null,
  gameEvents: [],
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
