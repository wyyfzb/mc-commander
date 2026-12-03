import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import type { NotificationItem, NotificationTypeId } from '@mc-commander/schemas'
import { NOTIFICATION_TYPE_META } from '@/lib/notifications'

/**
 * 服务端事实 → toast（只播报 remind=true 的条目）。
 *
 * 提醒策略由服务端在写入时按用户偏好落定，前端不再维护第二套「哪些类型该弹」的开关。
 * 这里只消费收件箱新增的那几条事实，按类型/全局窗口抑制刷屏。
 */

/** 同类型节流窗口：同一类型在该窗口内最多播报一次 */
export const THROTTLE_PER_TYPE_MS = 2000
/** 全局窗口：窗口内播报达上限后静默丢弃 */
export const GLOBAL_WINDOW_MS = 5000
export const GLOBAL_MAX_PER_WINDOW = 4

type ReminderListener = (items: NotificationItem[]) => void

const reminderListeners = new Set<ReminderListener>()

/** WS 失效帧拉起的新事实交给实时层（只包含当次新增的 remind 条目） */
export function emitRemindedNotifications(items: NotificationItem[]): void {
  if (items.length === 0) return
  for (const listener of reminderListeners) listener(items)
}

export function useNotificationToasts() {
  const navigate = useNavigate()

  useEffect(() => {
    const typeStamps = new Map<NotificationTypeId, number>()
    let windowStamps: number[] = []

    const listener: ReminderListener = (items) => {
      for (const item of items) {
        if (!item.remind) continue
        const meta = NOTIFICATION_TYPE_META[item.type]
        const now = Date.now()
        if (now - (typeStamps.get(item.type) ?? 0) < THROTTLE_PER_TYPE_MS) continue
        const recent = windowStamps.filter((t) => now - t < GLOBAL_WINDOW_MS)
        if (recent.length >= GLOBAL_MAX_PER_WINDOW) {
          windowStamps = recent
          continue
        }
        windowStamps = [...recent, now]
        typeStamps.set(item.type, now)

        const options = {
          description: meta.label,
          ...(item.instanceId
            ? {
                action: {
                  label: '查看服务器',
                  onClick: () =>
                    navigate(`/instances?focus=${encodeURIComponent(item.instanceId!)}`),
                },
              }
            : {}),
        }
        if (item.severity === 'critical') toast.error(item.title, options)
        else if (item.severity === 'warning') toast.warning(item.title, options)
        else toast(item.title, options)
      }
    }

    reminderListeners.add(listener)
    return () => {
      reminderListeners.delete(listener)
    }
  }, [navigate])
}
