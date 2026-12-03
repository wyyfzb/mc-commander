/**
 * usePanelPreferencesHydrate：面板身份切换时的偏好隔离。
 * 同一浏览器连过两台面板时，A 的通知偏好不得被当成 B 的显示；
 * 新面板返回空偏好时恢复默认值，而不是保留旧副本。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { usePanelPreferencesHydrate } from '@/hooks/use-panel-preferences-hydrate'
import { useConnectionStore } from '@/stores/connection'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  useNotificationPreferenceStore,
} from '@/stores/notification-preferences'

const apiGetPreferencesMock = vi.hoisted(() => vi.fn())

vi.mock('@/api/preferences', () => ({
  apiGetPreferences: apiGetPreferencesMock,
  apiPutPreferences: vi.fn(),
}))

beforeEach(() => {
  apiGetPreferencesMock.mockReset()
  apiGetPreferencesMock.mockResolvedValue({})
  useConnectionStore.setState({ status: 'ready', baseUrl: '', apiKey: 'k1' })
  usePanelPreferencesStore.setState({ remote: null, saving: false })
  useNotificationPreferenceStore.setState({ prefs: DEFAULT_NOTIFICATION_PREFERENCES })
})

describe('usePanelPreferencesHydrate', () => {
  it('换面板时先丢弃上一台面板的快照与通知偏好', async () => {
    // 面板 A：仅记录偏好已加载
    usePanelPreferencesStore.setState({
      remote: {
        notificationPreferences: { level: 'record-only', scope: null, playerPresence: 'record' },
      },
    })
    useNotificationPreferenceStore.getState().replaceAll({
      level: 'record-only',
      scope: null,
      playerPresence: 'record',
    })

    const { rerender } = renderHook(() => usePanelPreferencesHydrate())
    await waitFor(() => expect(usePanelPreferencesStore.getState().remote).toEqual({}))

    // 切到面板 B：B 返回空偏好 → 通知偏好必须回到默认值，而不是保留 A 的「仅记录」
    useConnectionStore.setState({ baseUrl: 'https://panel-b.example', apiKey: 'k2' })
    rerender()

    await waitFor(() =>
      expect(useNotificationPreferenceStore.getState().prefs).toEqual(
        DEFAULT_NOTIFICATION_PREFERENCES,
      ),
    )
    expect(apiGetPreferencesMock).toHaveBeenCalledTimes(2)
  })

  it('旧面板请求晚到时不会写进新面板的快照', async () => {
    const pending: Array<(value: unknown) => void> = []
    apiGetPreferencesMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(resolve)
        }),
    )

    renderHook(() => usePanelPreferencesHydrate())
    await waitFor(() => expect(pending).toHaveLength(1))

    // 切到面板 B（触发新一轮 reset + hydrate），随后 A 的旧请求才返回
    useConnectionStore.setState({ baseUrl: 'https://panel-b.example', apiKey: 'k2' })
    await waitFor(() => expect(pending).toHaveLength(2))

    pending[0]?.({
      notificationPreferences: { level: 'record-only', scope: null, playerPresence: 'record' },
    })
    pending[1]?.({})
    await waitFor(() => expect(usePanelPreferencesStore.getState().remote).toEqual({}))
    expect(useNotificationPreferenceStore.getState().prefs).toEqual(
      DEFAULT_NOTIFICATION_PREFERENCES,
    )
  })
})
