import type { ReactNode } from 'react'
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { handlers } from '@tests/support/handlers'
import { McClockCard, worldClock } from '@/features/dashboard/components/mc-clock-card'
import { AnnouncementCard } from '@/features/dashboard/components/announcement-card'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { useTerminalStore } from '@/stores/terminal'
import { useUiStore } from '@/stores/ui'
import { useHealthAlertStore } from '@/stores/health-alerts'
import { mockInstanceStatus } from '@tests/support/handlers'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'

/**
 * 驾驶舱右栏面板三分区组件测试：MC 时钟（纯函数 + 联动发送）/ 事件与待办（抽屉深链）/ 公告发送
 */

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())
// 用例中途断言失败时体内的还原语句不会执行，间谍会残留给后续用例（如平台 spy 让
// 后面的 placeholder 断言读到 ⌘）——集中在此还原，失败不放大成无关用例连带红
afterEach(() => vi.restoreAllMocks())

function renderWithProviders(ui: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        {ui}
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  // 偏好已拉回：未拉回时写入会被拒绝（该边界由偏好 store 单测覆盖）
  usePanelPreferencesStore.setState({ remote: {}, saving: false })
  // 占位凭据动态生成（mimosa 硬编码凭据规则对 apiKey 字面量告警，测试值虽虚构仍按源消除）
  useConnectionStore.setState({
    baseUrl: '',
    apiKey: `test-key-${crypto.randomUUID()}`,
    status: 'ready',
  })
  useServerStore.setState({
    status: mockInstanceStatus,
    systemStats: null,
    instanceId: 'demo',
    socketConnected: true,
    lastStatusEvent: null,
  })
  useTerminalStore.setState({ buffer: [], instanceId: 'demo', suppressBackfill: false })
  useUiStore.setState({ notificationsOpen: false })
  useHealthAlertStore.setState({ activeAlerts: new Set() })
})

function openControls() {
  fireEvent.click(screen.getByRole('button', { name: '天气与时间' }))
}

describe('MC 时钟纯函数', () => {
  it.each([
    [0, '06:00'],
    [6000, '12:00'],
    [12999, '18:59'],
    [13000, '19:00'],
    [18000, '00:00'],
    [24000, '06:00'],
  ] as const)('世界时间 %i tick 对应 %s', (tick, time) => {
    expect(worldClock(tick)).toBe(time)
  })
})

describe('McClockCard 世界控制', () => {
  it('收起控制时仍可读世界时间与天气，展开可见选中态', () => {
    const { container } = renderWithProviders(<McClockCard />)
    expect(screen.getByText('第 42 天')).toBeInTheDocument()
    expect(screen.getByText(/6000 tick/)).toBeInTheDocument()
    expect(screen.getByText('12:00')).toBeVisible()
    expect(container.querySelector('[data-world]')).toHaveAttribute('data-world', 'overworld')
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
    openControls()
    expect(screen.getByRole('radio', { name: '晴天' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: '雨天' })).toHaveAttribute('aria-checked', 'false')
    const noon = screen.getAllByRole('radio', { name: '正午' }).pop()!
    expect(noon).toHaveAttribute('aria-checked', 'true')
  })

  it('昼夜交界以推送值为准，晴夜不用太阳图标，缺测后不保留日月位置', () => {
    useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 12999 } })
    const { container } = renderWithProviders(<McClockCard />)
    const scene = () => container.querySelector('[data-world]')
    expect(scene()).toHaveAttribute('data-world', 'overworld')
    act(() => useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 13000 } }))
    expect(scene()).toHaveAttribute('data-world', 'night')
    expect(container.querySelector('.lucide-moon')).toBeInTheDocument()
    act(() => useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: null } }))
    expect(scene()).toBeNull()
  })

  it('点击雨天发送 weather rain 并回显终端（成功不弹 toast，终端为反馈源）', async () => {
    renderWithProviders(<McClockCard />)
    openControls()
    fireEvent.click(screen.getByRole('radio', { name: '雨天' }))
    await waitFor(() =>
      expect(useTerminalStore.getState().buffer.some((e) => e.text === 'weather rain')).toBe(true),
    )
  })

  it('实例快照未到，不画推测的日月位置或天气', () => {
    useServerStore.setState({ status: null })
    const { container } = renderWithProviders(<McClockCard />)
    expect(screen.getByText('世界时间未知')).toBeInTheDocument()
    expect(screen.getByText('天气未知')).toBeInTheDocument()
    expect(container.querySelector('[data-world]')).toBeNull()
  })

  it('进程启动中不可调整天气或时间，就绪未确认时按可用通道操作', () => {
    useServerStore.setState({ status: { ...mockInstanceStatus, startupState: 'starting' } })
    const { unmount } = renderWithProviders(<McClockCard />)
    openControls()
    expect(screen.getByRole('radio', { name: '晴天' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: '白天' })).toBeDisabled()

    unmount()
    useServerStore.setState({ status: { ...mockInstanceStatus, startupState: 'unknown' } })
    renderWithProviders(<McClockCard />)
    openControls()
    expect(screen.getByRole('radio', { name: '晴天' })).toBeEnabled()
  })

  it('服务器停止时控件禁用', () => {
    useServerStore.setState({
      status: { ...mockInstanceStatus, isRunning: false, weather: null, worldTime: null },
    })
    renderWithProviders(<McClockCard />)
    openControls()
    expect(screen.getByRole('radio', { name: '晴天' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: '白天' })).toBeDisabled()
  })
})

describe('AnnouncementCard 公告发送', () => {
  it('预设胶囊填充 → Ctrl+Enter → 确认弹窗确认 → 发送 say 公告 → 清空输入并回显终端', async () => {
    renderWithProviders(<AnnouncementCard />)
    fireEvent.click(screen.getByRole('button', { name: '重启预告' }))
    const input = screen.getByLabelText('公告内容')
    expect(input).toHaveValue('服务器将在 5 分钟后重启，请及时停靠')
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    // 二次确认：确认前不发送
    expect(useTerminalStore.getState().buffer.some((e) => e.text.includes('say 服务器将在'))).toBe(
      false,
    )
    fireEvent.click(screen.getByRole('button', { name: /^发送$/ }))
    await waitFor(() =>
      expect(
        useTerminalStore.getState().buffer.some((e) => e.text.includes('say 服务器将在')),
      ).toBe(true),
    )
    expect(input).toHaveValue('')
    expect(useTerminalStore.getState().buffer.some((e) => e.text.includes('say 服务器将在'))).toBe(
      true,
    )
  })

  it('预设管理：添加 → 胶囊与写入面板偏好；删除 → 胶囊消失', async () => {
    renderWithProviders(<AnnouncementCard />)
    // 添加预设（名称+文案）
    fireEvent.click(screen.getByRole('button', { name: '添加预设' }))
    fireEvent.change(screen.getByLabelText('预设名'), { target: { value: '活动预告' } })
    fireEvent.change(screen.getByLabelText('公告文案'), { target: { value: '周末活动即将开始' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('button', { name: '活动预告' })).toBeInTheDocument()
    // 落点是服务端偏好（换设备一致），不是本机 localStorage
    await waitFor(() => {
      const saved = usePanelPreferencesStore.getState().remote?.announcementPresets ?? []
      expect(saved.some((p) => p.name === '活动预告')).toBe(true)
    })
    // 删除预设：经二次确认
    fireEvent.click(screen.getByRole('button', { name: '删除预设 活动预告' }))
    fireEvent.click(screen.getByRole('button', { name: /^删除$/ }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '活动预告' })).not.toBeInTheDocument(),
    )
  })

  it('确认弹窗取消：不发送命令', () => {
    renderWithProviders(<AnnouncementCard />)
    fireEvent.click(screen.getByRole('button', { name: '重启预告' }))
    const input = screen.getByLabelText('公告内容')
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: /^取消$/ }))
    expect(useTerminalStore.getState().buffer.length).toBe(0)
    expect(input).toHaveValue('服务器将在 5 分钟后重启，请及时停靠')
  })

  it('公告框 placeholder 的发送快捷键按平台取词（macOS 是 ⌘，其余是 Ctrl）', () => {
    const { unmount } = renderWithProviders(<AnnouncementCard />)
    // jsdom 平台为 Linux：提示须与 handler 接受的修饰键（ctrl||meta）一致
    expect(screen.getByLabelText('公告内容')).toHaveAttribute(
      'placeholder',
      '输入公告，Ctrl+Enter 发送',
    )

    unmount()
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    renderWithProviders(<AnnouncementCard />)
    expect(screen.getByLabelText('公告内容')).toHaveAttribute(
      'placeholder',
      '输入公告，⌘+Enter 发送',
    )
  })

  it('确认期间进入启动中时禁止发送公告并保留草稿', () => {
    renderWithProviders(<AnnouncementCard />)
    fireEvent.click(screen.getByRole('button', { name: '重启预告' }))
    fireEvent.click(screen.getByRole('button', { name: '发送公告' }))
    act(() =>
      useServerStore.setState({ status: { ...mockInstanceStatus, startupState: 'starting' } }),
    )
    expect(screen.getByRole('button', { name: /^发送$/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByLabelText('公告内容')).toHaveValue('服务器将在 5 分钟后重启，请及时停靠')
    expect(screen.getByRole('button', { name: '发送公告' })).toBeDisabled()
  })

  it('空输入不发命令', () => {
    renderWithProviders(<AnnouncementCard />)
    const input = screen.getByLabelText('公告内容')
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
    expect(screen.queryByText(/命令已发送/)).not.toBeInTheDocument()
    expect(useTerminalStore.getState().buffer.length).toBe(0)
  })

  it('天气/时间方向键移动焦点，游戏响应后选中目标值', async () => {
    renderWithProviders(<McClockCard />)
    openControls()
    const weatherGroup = screen.getByRole('radiogroup', { name: '天气' })
    const weathers = within(weatherGroup).getAllByRole('radio')
    expect(weathers[0]).toHaveAttribute('aria-checked', 'true') // mock 天气为 clear

    fireEvent.keyDown(weatherGroup, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(weathers[1])
    await waitFor(() => expect(weathers[1]).toHaveAttribute('aria-checked', 'true'))

    const timeGroup = screen.getByRole('radiogroup', { name: '时间' })
    const times = within(timeGroup).getAllByRole('radio')
    // 选中项由 mock 的世界时间决定（可能是任一档），故按当前选中项推算目标
    const checked = times.findIndex((el) => el.getAttribute('aria-checked') === 'true')
    const from = checked >= 0 ? checked : 0
    fireEvent.keyDown(timeGroup, { key: 'ArrowLeft' })
    await waitFor(() =>
      expect(times[(from - 1 + times.length) % times.length]).toHaveAttribute(
        'aria-checked',
        'true',
      ),
    )
  })
})
