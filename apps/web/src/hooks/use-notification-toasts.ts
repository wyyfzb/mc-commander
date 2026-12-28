import { useEffect } from 'react'
import { useNavigate, type NavigateFunction } from 'react-router'
import { apiGet } from '@/api/client'
import type { Player } from '@/api/types'
import { useConnectionStore } from '@/stores/connection'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import { useServerStore } from '@/stores/server'
import { GAME_EVENTS } from '@mc-commander/schemas'
import { toast } from 'sonner'
import type { NotificationItem } from '@mc-commander/schemas'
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

export function gameAction(item: NotificationItem) {
  const game = item.game
  if (!game || !item.instanceId) return null
  if ('name' in game && game.uuid) return '查看玩家'
  if (game.type === 'gamerule') return '查看游戏规则'
  if (game.type === 'weatherChange') return '查看世界'
  return '查看玩家名单'
}

/** 通知里的名字只用于显示；确认同服 UUID 后才能打开有操作权限的玩家详情。 */
export async function openGameEvent(
  item: NotificationItem,
  navigate: NavigateFunction,
  generation: number,
  onLeave?: () => void,
  signal?: AbortSignal,
) {
  const { instanceId: id, game } = item
  if (!game || !id) return
  const config = useConnectionStore.getState()
  const current = () =>
    !signal?.aborted &&
    generation === usePanelPreferencesStore.getState().generation &&
    config === useConnectionStore.getState()
  if (!current()) return
  let to = '/players'
  try {
    if ('name' in game && game.uuid) {
      const player = await apiGet<Player>(
        `/api/v1/instances/${encodeURIComponent(id)}/players/${encodeURIComponent(game.name)}/details`,
        config,
        signal,
      )
      if (!current()) return
      if (player.uuid !== game.uuid || player.name !== game.name) {
        toast.error('玩家身份已变化，未打开同名玩家。')
        return
      }
      to = `/players?player=${encodeURIComponent(player.name)}`
    } else {
      await apiGet(`/api/v1/instances/${encodeURIComponent(id)}`, config, signal)
      if (game.type === 'gamerule') to = '/world?tab=gamerule'
      if (game.type === 'weatherChange') to = '/world'
    }
  } catch {
    if (current()) toast.error('无法确认服务器或玩家是否还在，请刷新后再试。')
    return
  }
  if (!current()) return
  onLeave?.()
  useServerStore.getState().setInstanceId(id)
  void navigate(to, { state: { playersInstanceId: id } })
}

export function useNotificationToasts() {
  const navigate = useNavigate()

  useEffect(() => {
    const typeStamps = new Map<string, number>()
    let windowStamps: number[] = []
    let gameStamps: number[] = []

    const listener: ReminderListener = (items) => {
      for (const item of items) {
        if (!item.remind) continue
        const meta = NOTIFICATION_TYPE_META[item.type]
        const key = JSON.stringify([item.instanceId, item.type])
        const now = Date.now()
        if (now - (typeStamps.get(key) ?? 0) < THROTTLE_PER_TYPE_MS) continue
        // 游戏动态不占用故障与告警的弹窗名额。
        const recent = (item.game ? gameStamps : windowStamps).filter(
          (t) => now - t < GLOBAL_WINDOW_MS,
        )
        if (recent.length >= GLOBAL_MAX_PER_WINDOW) continue
        if (item.game) gameStamps = [...recent, now]
        else windowStamps = [...recent, now]
        typeStamps.set(key, now)
        const generation = usePanelPreferencesStore.getState().generation
        const action = gameAction(item)
        const server = useServerStore.getState().status
        const title = item.game ? GAME_EVENTS[item.game.type].label : meta.label

        const options = {
          description:
            item.game && item.instanceId
              ? `${server?.id === item.instanceId ? server.name : item.instanceId} · ${title}`
              : title,
          ...(action
            ? {
                action: {
                  label: action,
                  onClick: () => void openGameEvent(item, navigate, generation),
                },
              }
            : item.instanceId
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
