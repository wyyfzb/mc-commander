import { useEffect } from 'react'
import { useConnectionStore } from '@/stores/connection'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import { useNotificationPreferenceStore } from '@/stores/notification-preferences'

/**
 * 面板打开时把服务端偏好拉进内存。
 *
 * 挂在 AppShell 而不是各消费点：偏好有五个互不相关的消费方（仪表盘输入框、
 * 公告卡、礼包弹窗、传送标签页、设置页），各自拉会在同一次打开里发五份请求，
 * 且每一处都要自己处理「还没拉到」的中间态。
 *
 * 拉回后同步灌进通知偏好 store：它的开关在 WS 事件热路径上以 getState()
 * 同步读取，不能改成异步等待。
 */
export function usePanelPreferencesHydrate() {
  const hydrate = usePanelPreferencesStore((s) => s.hydrate)
  const status = useConnectionStore((s) => s.status)
  const baseUrl = useConnectionStore((s) => s.baseUrl)
  const apiKey = useConnectionStore((s) => s.apiKey)

  useEffect(() => {
    if (status !== 'ready') return
    let lastRemote = usePanelPreferencesStore.getState().remote
    const apply = (remote: typeof lastRemote) => {
      if (remote === lastRemote) return
      lastRemote = remote
      // 快照为空（换面板后尚未拉到 / 新面板未配置）即恢复默认值，而不是保留旧副本
      useNotificationPreferenceStore.getState().replaceAll(remote?.notificationPreferences)
    }
    const unsubscribe = usePanelPreferencesStore.subscribe((state) => apply(state.remote))
    // 面板身份变了：先丢掉上一台的快照，拉到之前也不会把 A 的偏好当 B 的显示
    usePanelPreferencesStore.getState().reset()
    void hydrate()
    return unsubscribe
  }, [hydrate, status, baseUrl, apiKey])
}
