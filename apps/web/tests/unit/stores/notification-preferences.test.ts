/**
 * notification-preferences store 单测：默认后果档 / 服务端快照替换 / 不落本机存储
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  readNotificationPreferences,
  useNotificationPreferenceStore,
} from '@/stores/notification-preferences'

beforeEach(() => {
  useNotificationPreferenceStore.setState({ prefs: DEFAULT_NOTIFICATION_PREFERENCES })
  localStorage.clear()
})

describe('notification-preferences', () => {
  it('默认是「故障和告警」，只记录玩家上下线', () => {
    const prefs = readNotificationPreferences()
    expect(prefs).toEqual({
      level: 'faults-and-alerts',
      scope: null,
      playerPresence: 'record',
    })
  })

  it('服务端快照整体替换（含服务器范围与上下线例外）', () => {
    useNotificationPreferenceStore.getState().replaceAll({
      level: 'faults-only',
      scope: 'inst-1',
      playerPresence: 'toast',
    })

    expect(readNotificationPreferences()).toEqual({
      level: 'faults-only',
      scope: 'inst-1',
      playerPresence: 'toast',
    })
  })

  it('快照缺失时回到默认值，不保留上一位使用者的偏好', () => {
    useNotificationPreferenceStore.getState().replaceAll({
      level: 'record-only',
      scope: 'inst-1',
      playerPresence: 'toast',
    })

    useNotificationPreferenceStore.getState().replaceAll(undefined)

    expect(readNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES)
  })

  it('形状不合契约的快照回落默认值（旧存储不映射，也不留空选）', () => {
    useNotificationPreferenceStore.getState().replaceAll({ join: { toast: true } } as never)

    expect(readNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES)
  })

  it('不写本机 localStorage（落点是服务端偏好）', () => {
    useNotificationPreferenceStore.getState().replaceAll({
      level: 'record-only',
      scope: null,
      playerPresence: 'record',
    })

    expect(Object.keys(localStorage)).toHaveLength(0)
  })
})
