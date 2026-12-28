/**
 * NotificationsPanel 测试（通知 → 站内提醒）：
 * 三档后果选项 / 显式保存载荷 / 高级区按服务器数量披露 / 失败不谎报成功
 * mock 数据为虚构占位（服务器名为 Steve 服，无真实服务器信息）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider, Link } from 'react-router'
import { NotificationsPanel } from '@/features/settings/components/notifications-panel'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  useNotificationPreferenceStore,
} from '@/stores/notification-preferences'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'

const useInstancesMock = vi.hoisted(() => vi.fn())

vi.mock('@/api/queries', () => ({
  useInstances: useInstancesMock,
}))

function renderPanel() {
  const router = createMemoryRouter([
    {
      path: '/',
      element: (
        <>
          <NotificationsPanel />
          <Link to="/external">外部推送</Link>
        </>
      ),
    },
    { path: '/external', element: <p>外部通道列表</p> },
  ])
  return render(<RouterProvider router={router} />)
}

beforeEach(() => {
  useNotificationPreferenceStore.setState({ prefs: DEFAULT_NOTIFICATION_PREFERENCES })
  usePanelPreferencesStore.setState({ remote: {}, saving: false })
  useInstancesMock.mockReturnValue({
    data: [{ id: 'inst-1', name: 'Steve 服' }],
  })
  vi.restoreAllMocks()
})

describe('NotificationsPanel', () => {
  it('展示后果说明与三档选项，默认「故障和告警」', () => {
    renderPanel()
    expect(screen.getByText(/收件箱保留最近 30 天的动态。/)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /故障和告警/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: /仅故障/ })).not.toBeChecked()
    expect(screen.getByRole('radio', { name: /仅记录/ })).not.toBeChecked()
    // 未改动前不能保存
    expect(screen.getByRole('button', { name: '保存提醒设置' })).toBeDisabled()
  })

  it('选择「仅记录」后保存：提交完整快照并给出已保存回执', async () => {
    const saveSpy = vi
      .spyOn(usePanelPreferencesStore.getState(), 'save')
      .mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderPanel()

    await user.click(screen.getByRole('radio', { name: /仅记录/ }))
    const save = screen.getByRole('button', { name: '保存提醒设置' })
    expect(save).toBeEnabled()
    await user.click(save)

    expect(saveSpy).toHaveBeenCalledWith({
      notificationPreferences: {
        level: 'record-only',
        scope: null,
        gameEvents: [],
      },
    })
    expect(await screen.findByRole('status')).toHaveTextContent('站内提醒设置已保存。')
  })

  it('保存失败不谎报成功，给出可核对的错误', async () => {
    vi.spyOn(usePanelPreferencesStore.getState(), 'save').mockRejectedValue(new Error('offline'))
    const user = userEvent.setup()
    renderPanel()

    await user.click(screen.getByRole('radio', { name: /仅故障/ }))
    await user.click(screen.getByRole('button', { name: '保存提醒设置' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '无法确认是否已保存，请检查面板连接后重试。',
    )
    expect(screen.queryByText('站内提醒设置已保存。')).not.toBeInTheDocument()
  })

  it('游戏订阅按所选类型保存，仅记录时暂停而不清除选择', async () => {
    const save = vi.spyOn(usePanelPreferencesStore.getState(), 'save').mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderPanel()
    const death = screen.getByRole('checkbox', { name: '玩家死亡' })
    await user.click(death)
    await user.click(screen.getByRole('radio', { name: /仅记录/ }))
    expect(death).toBeDisabled()
    expect(screen.getByText(/保存后将暂停所有站内提醒/)).toBeVisible()
    await user.click(screen.getByRole('radio', { name: /仅故障/ }))
    await user.click(screen.getByRole('button', { name: '保存提醒设置' }))
    expect(save).toHaveBeenCalledWith({
      notificationPreferences: { level: 'faults-only', scope: null, gameEvents: ['death'] },
    })
  })

  it('单服且未限定范围时不提供空设置入口', () => {
    renderPanel()
    expect(screen.queryByRole('button', { name: /高级提醒设置/ })).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: '玩家加入' })).not.toBeChecked()
    expect(screen.queryByText('提醒服务器')).not.toBeInTheDocument()
  })

  it('多服务器时高级区出现服务器范围，保存带上所选服务器', async () => {
    useInstancesMock.mockReturnValue({
      data: [
        { id: 'inst-1', name: 'Steve 服' },
        { id: 'inst-2', name: 'Alex 服' },
      ],
    })
    useNotificationPreferenceStore.getState().replaceAll({
      level: 'faults-and-alerts',
      scope: 'inst-2',
      gameEvents: [],
    })
    const saveSpy = vi
      .spyOn(usePanelPreferencesStore.getState(), 'save')
      .mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderPanel()

    await user.click(screen.getByRole('button', { name: /高级提醒设置/ }))
    expect(screen.getByText('提醒服务器')).toBeInTheDocument()
    expect(screen.getByText('Alex 服')).toBeInTheDocument()

    // 改提醒级别后保存：范围必须原样带上，不能被默认值覆盖
    await user.click(screen.getByRole('radio', { name: /仅故障/ }))
    await user.click(screen.getByRole('button', { name: '保存提醒设置' }))
    expect(saveSpy).toHaveBeenCalledWith({
      notificationPreferences: {
        level: 'faults-only',
        scope: 'inst-2',
        gameEvents: [],
      },
    })
  })

  it('服务端偏好未加载完成前不可编辑与保存（避免用默认值覆盖服务端快照）', () => {
    usePanelPreferencesStore.setState({ remote: null, saving: false, loading: true })
    renderPanel()

    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存提醒设置' })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('正在读取服务端偏好……')
  })

  it('读取偏好失败时可以原地重试，不显示正在读取或默认选项', async () => {
    const retry = vi
      .spyOn(usePanelPreferencesStore.getState(), 'hydrate')
      .mockResolvedValue(undefined)
    usePanelPreferencesStore.setState({ remote: null, loading: false })
    renderPanel()
    expect(screen.getByRole('alert')).toHaveTextContent('未能读取站内提醒设置')
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '重试读取' }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it.each(['列表失败', '只剩目标服'])('%s：修改级别不会悄悄放宽到全部服务器', async (state) => {
    const user = userEvent.setup()
    if (state === '列表失败')
      useInstancesMock.mockReturnValue({ data: undefined, isError: true, refetch: vi.fn() })
    useNotificationPreferenceStore
      .getState()
      .replaceAll({ ...DEFAULT_NOTIFICATION_PREFERENCES, scope: 'inst-1' })
    const save = vi.spyOn(usePanelPreferencesStore.getState(), 'save').mockResolvedValue(undefined)
    renderPanel()
    await user.click(screen.getByRole('radio', { name: /仅故障/ }))
    await user.click(screen.getByRole('button', { name: '保存提醒设置' }))
    expect(save).toHaveBeenCalledWith({
      notificationPreferences: expect.objectContaining({ scope: 'inst-1' }),
    })
  })

  it('切去外部推送前可取消离开，保留站内草稿', async () => {
    const user = userEvent.setup()
    renderPanel()
    await user.click(screen.getByRole('radio', { name: /仅故障/ }))
    await user.click(screen.getByRole('link', { name: '外部推送' }))
    await user.click(screen.getByRole('button', { name: '继续编辑' }))
    expect(screen.getByRole('radio', { name: /仅故障/ })).toBeChecked()
  })

  it('范围指向已删除的服务器：提示并将保存归一化为「所有服务器」', async () => {
    useInstancesMock.mockReturnValue({
      data: [
        { id: 'inst-1', name: 'Steve 服' },
        { id: 'inst-2', name: 'Alex 服' },
      ],
    })
    useNotificationPreferenceStore.getState().replaceAll({
      level: 'faults-and-alerts',
      scope: 'deleted-server',
      gameEvents: [],
    })
    const saveSpy = vi
      .spyOn(usePanelPreferencesStore.getState(), 'save')
      .mockResolvedValue(undefined)
    const user = userEvent.setup()
    renderPanel()

    await user.click(screen.getByRole('button', { name: /高级提醒设置/ }))
    expect(screen.getByText(/原先选定的服务器已不存在，当前提醒范围为「所有服务器」/)).toBeVisible()
    // 失效范围本身即视为待保存，否则用户没有入口把它改回来
    const save = screen.getByRole('button', { name: '保存提醒设置' })
    expect(save).toBeEnabled()
    await user.click(save)
    expect(saveSpy).toHaveBeenCalledWith({
      notificationPreferences: {
        level: 'faults-and-alerts',
        scope: null,
        gameEvents: [],
      },
    })
  })

  it('保存期间锁定控件，成功后才给出回执', async () => {
    let release: (() => void) | null = null
    vi.spyOn(usePanelPreferencesStore.getState(), 'save').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const user = userEvent.setup()
    renderPanel()

    await user.click(screen.getByRole('radio', { name: /仅记录/ }))
    await user.click(screen.getByRole('button', { name: '保存提醒设置' }))

    expect(screen.getByRole('radio', { name: /仅记录/ })).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('')
    release!()
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('站内提醒设置已保存。'),
    )
  })

  it('服务端偏好后到：未编辑时回显服务端值', async () => {
    renderPanel()
    expect(screen.getByRole('radio', { name: /故障和告警/ })).toBeChecked()

    useNotificationPreferenceStore.getState().replaceAll({
      level: 'record-only',
      scope: null,
      gameEvents: ['join', 'leave'],
    })

    await waitFor(() => expect(screen.getByRole('radio', { name: /仅记录/ })).toBeChecked())
  })
})
