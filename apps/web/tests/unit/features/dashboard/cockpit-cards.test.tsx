import type { ReactNode } from 'react'
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { InstanceStatusSync } from '@/layouts/app-shell'
import type { InstanceStatus } from '@/api/types'
import { queryKeys } from '@/api/queries'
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
afterEach(() => {
  server.resetHandlers()
  vi.restoreAllMocks()
})

function renderWithProviders(ui: ReactNode, client = new QueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TooltipProvider>
          {ui}
          <Toaster />
        </TooltipProvider>
      </MemoryRouter>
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

// 只通过实例详情回传结果，模拟推送未到；命令接口的字符串本身不代表世界读数。
function renderClockWithReadback(...samples: Partial<InstanceStatus>[]) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  client.setQueryData(queryKeys.instance('demo'), mockInstanceStatus)
  let status = mockInstanceStatus
  server.use(
    http.get('*/api/v1/instances/demo', () => {
      status = { ...status, ...samples.shift() }
      return HttpResponse.json({
        status: 'ok',
        code: 0,
        message: 'Success',
        data: status,
        timestamp: new Date().toISOString(),
      })
    }),
  )
  return renderWithProviders(
    <>
      <InstanceStatusSync />
      <McClockCard />
    </>,
    client,
  )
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
  it('世界读数与互斥选项组同时可见，选中项跟随服务器状态', () => {
    const { container } = renderWithProviders(<McClockCard />)
    expect(screen.getByText('第 42 天')).toBeInTheDocument()
    expect(screen.getByText('6000 tick')).toBeInTheDocument()
    expect(screen.getByText('距日落 6000 tick')).toBeInTheDocument()
    expect(screen.getByText('12:00')).toBeVisible()
    const scene = container.querySelector('[data-world]')
    expect(scene).toHaveAttribute('data-world', 'overworld')
    expect(scene).toHaveAttribute('data-sky', 'noon')
    expect(scene).toHaveAttribute('data-weather', 'clear')
    const hero = scene?.parentElement
    expect(hero?.querySelector('.lucide-cloud-sun')).toBeInTheDocument()
    expect(hero?.querySelector('.lucide-sun')).toBeInTheDocument()
    expect(hero?.querySelector('.sr-only')).toHaveTextContent('晴天')
    expect(screen.getByRole('radiogroup', { name: '天气' })).toBeInTheDocument()
    expect(screen.getByRole('radiogroup', { name: '时间' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '晴天' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: '雨天' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('radio', { name: '正午' })).toHaveAttribute('aria-checked', 'true')
  })

  it('时段内显示流逝进度与距下一节点倒计时，滑块落到当前时段', () => {
    useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 3000 } })
    const { container } = renderWithProviders(<McClockCard />)
    expect(screen.getByRole('radio', { name: '日出' })).toHaveAttribute('aria-checked', 'true')
    expect(container.querySelector('[data-world]')).toHaveAttribute('data-sky', 'day')
    expect(screen.getByText('09:00')).toBeVisible()
    expect(screen.getByText('3000 tick')).toBeInTheDocument()
    expect(screen.getByText('距正午 3000 tick')).toBeInTheDocument()
    const thumb = container.querySelector<HTMLElement>('.mcs-segmented-thumb-progress')
    expect(thumb).not.toBeNull()
    expect(thumb!.style.getPropertyValue('--seg-progress')).toBe('50%')
    expect(
      container.querySelector('[data-world]')?.parentElement?.querySelector('.lucide-sunrise'),
    ).toBeInTheDocument()
  })

  it('天空只在 6000 tick 节点切换，不提前跳段', () => {
    useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 5999 } })
    const { container } = renderWithProviders(<McClockCard />)
    const scene = () => container.querySelector('[data-world]')
    const hero = () => scene()?.parentElement
    expect(scene()).toHaveAttribute('data-sky', 'day')
    expect(screen.getByRole('radio', { name: '日出' })).toHaveAttribute('aria-checked', 'true')

    act(() => useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 6000 } }))
    expect(scene()).toHaveAttribute('data-sky', 'noon')
    expect(screen.getByRole('radio', { name: '正午' })).toHaveAttribute('aria-checked', 'true')

    act(() => useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 11999 } }))
    expect(scene()).toHaveAttribute('data-sky', 'noon')

    act(() => useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 12000 } }))
    expect(scene()).toHaveAttribute('data-sky', 'evening')
    expect(hero()?.querySelector('.lucide-sunset')).toBeInTheDocument()

    act(() => useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 18000 } }))
    expect(scene()).toHaveAttribute('data-sky', 'midnight')
    expect(hero()?.querySelector('.lucide-moon-star')).toBeInTheDocument()

    act(() => useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: null } }))
    expect(scene()).toBeNull()
  })

  it('只在观察到昼夜推进后补间，时段、读数、进度和倒计时同拍跨界，过期回到实测', () => {
    vi.useFakeTimers()
    try {
      useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 5780 } })
      const { container } = renderWithProviders(<McClockCard />)
      const advance = (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms)
        })
      advance(10000)
      expect(screen.getByText('5780 tick')).toBeVisible()
      const sample = { ...mockInstanceStatus, worldTime: 5980 }
      act(() => useServerStore.getState().setStatus(sample))
      advance(1000)
      expect(screen.getByText('6000 tick')).toBeVisible()
      expect(screen.getByText('12:00')).toBeVisible()
      expect(screen.getByRole('radio', { name: '正午' })).toBeChecked()
      expect(container.querySelector('[data-world]')).toHaveAttribute('data-sky', 'noon')
      expect(screen.getByText('距日落 约 5:00')).toBeVisible()
      act(() => useServerStore.getState().setStatus({ ...sample, cpuUsage: 12 }))
      advance(3000)
      expect(screen.getByText('距日落 约 4:57')).toBeVisible()
      expect(
        container
          .querySelector<HTMLElement>('.mcs-segmented-thumb-progress')
          ?.style.getPropertyValue('--seg-progress'),
      ).toBe('1%')
      advance(12000)
      expect(screen.getByText('5980 tick')).toBeVisible()
      expect(screen.getByRole('radio', { name: '日出' })).toBeChecked()
    } finally {
      vi.useRealTimers()
    }
  })

  it('离线、指令跳时不推算，不在时段结束之前显示零秒', () => {
    vi.useFakeTimers()
    try {
      const update = (worldTime: number, socketConnected = true) =>
        act(() =>
          useServerStore.setState({
            status: { ...mockInstanceStatus, worldTime },
            socketConnected,
          }),
        )
      update(5799)
      renderWithProviders(<McClockCard />)
      act(() => {
        vi.advanceTimersByTime(10000)
      })
      update(5999)
      expect(screen.getByText('距正午 约 0:01')).toBeVisible()
      act(() => {
        vi.advanceTimersByTime(10000)
      })
      update(18000)
      act(() => {
        vi.advanceTimersByTime(10000)
      })
      expect(screen.getByText('18000 tick')).toBeVisible()
      update(18200)
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByText('18220 tick')).toBeVisible()
      act(() => useServerStore.getState().setSocketConnected(false))
      expect(screen.getByText('18200 tick')).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })

  it('没有连续采样或时间停滞时只报剩余 tick，选择当前时段不会把时钟拨回起点', () => {
    useServerStore.setState({ status: { ...mockInstanceStatus, worldTime: 5999 } })
    renderWithProviders(<McClockCard />)
    const sunrise = screen.getByRole('radio', { name: '日出' })
    expect(sunrise).toBeChecked()
    fireEvent.click(sunrise)
    expect(screen.getByRole('region', { name: 'MC 时钟' })).toHaveAttribute('aria-busy', 'false')
    expect(screen.getByText('距正午 1 tick')).toBeVisible()
    expect(screen.getByRole('radio', { name: '正午' })).toHaveAccessibleDescription(
      '立即调至 12:00',
    )
  })

  it('昼夜缺测不阻塞独立的天气命令，不能确认时给出检查入口', async () => {
    const status = { ...mockInstanceStatus, worldTime: null }
    useServerStore.setState({ status })
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    client.setQueryData(queryKeys.instance('demo'), status)
    server.use(
      http.get('*/api/v1/instances/demo', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { ...status, weather: 'rain' },
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    renderWithProviders(
      <>
        <InstanceStatusSync />
        <McClockCard />
      </>,
      client,
    )
    expect(screen.getByRole('radio', { name: '日出' })).toBeDisabled()
    const rain = screen.getByRole('radio', { name: '雨天' })
    expect(rain).toBeEnabled()
    fireEvent.click(rain)
    await waitFor(() => expect(rain).toBeChecked())
    expect(screen.getByRole('link', { name: '检查 RCON' })).toHaveAttribute(
      'href',
      '/help?instance=demo',
    )
  })

  it('时间已知、天气缺测时不画晴天，不暗示天气已选中', () => {
    useServerStore.setState({ status: { ...mockInstanceStatus, weather: null } })
    const { container } = renderWithProviders(<McClockCard />)
    expect(container.querySelector('[data-world]')).not.toHaveAttribute('data-weather', 'clear')
    expect(screen.getByText('天气未知')).toBeVisible()
    expect(screen.getByRole('radio', { name: '晴天' })).not.toBeChecked()
  })

  it('天气命令已响应但读数不符时，场景和选项取读回值', async () => {
    const { container } = renderClockWithReadback({ weather: 'thunder' })
    fireEvent.click(screen.getByRole('radio', { name: '雨天' }))
    await waitFor(() => expect(screen.getByRole('radio', { name: '雷暴' })).toBeChecked())
    expect(container.querySelector('[data-world]')).toHaveAttribute('data-weather', 'thunder')
    expect(await screen.findByText('未确认切换至雨天，请核对当前天气')).toBeVisible()
    act(() => useServerStore.getState().applyWsWeather({ weather: 'rain' }))
    expect(screen.queryByText(/未确认切换至雨天/)).toBeNull()
  })

  it('点击雨天发送 weather rain，读回天气并回显终端', async () => {
    const { container } = renderClockWithReadback({ weather: 'rain' })
    fireEvent.click(screen.getByRole('radio', { name: '雨天' }))
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: '雨天' })).toHaveAttribute('aria-checked', 'true'),
    )
    const hero = container.querySelector('[data-world]')?.parentElement
    expect(container.querySelector('[data-world]')).toHaveAttribute('data-weather', 'rain')
    expect(hero?.querySelector('.lucide-cloud-rain')).toBeInTheDocument()
    expect(hero?.querySelector('.sr-only')).toHaveTextContent('雨天')
    expect(useTerminalStore.getState().buffer.some((e) => e.text === 'weather rain')).toBe(true)
  })

  it('点击日落发送 time set 12000，并同步场景时段与读数', async () => {
    const { container } = renderClockWithReadback({ worldTime: 12000 })
    fireEvent.click(screen.getByRole('radio', { name: '日落' }))
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: '日落' })).toHaveAttribute('aria-checked', 'true'),
    )
    const scene = container.querySelector('[data-world]')
    expect(scene).toHaveAttribute('data-sky', 'evening')
    expect(screen.getByText('18:00')).toBeVisible()
    expect(screen.getByText('12000 tick')).toBeInTheDocument()
    expect(screen.getByText('距午夜 6000 tick')).toBeInTheDocument()
    expect(scene?.parentElement?.querySelector('.lucide-sunset')).toBeInTheDocument()
    expect(useTerminalStore.getState().buffer.some((e) => e.text === 'time set 12000')).toBe(true)
  })

  it('新推送立即取代命令回显，天气和时钟互不覆盖', async () => {
    const { container } = renderClockWithReadback({ weather: 'thunder' }, { worldTime: 18000 })
    fireEvent.click(screen.getByRole('radio', { name: '雷暴' }))
    await waitFor(() => expect(screen.getByRole('radio', { name: '雷暴' })).toBeChecked())
    fireEvent.click(screen.getByRole('radio', { name: '午夜' }))
    await screen.findByText('18000 tick')
    act(() => useServerStore.getState().applyWsWeather({ weather: 'rain' }))
    expect(screen.getByRole('radio', { name: '雨天' })).toBeChecked()
    expect(screen.getByText('18000 tick')).toBeVisible()
    act(() =>
      useServerStore
        .getState()
        .setStatus({ ...mockInstanceStatus, weather: 'rain', worldTime: 12001 }),
    )
    expect(screen.getByText('12001 tick')).toBeVisible()
    expect(container.querySelector('[data-world]')).toHaveAttribute('data-sky', 'evening')
  })

  it('点击日出发送 time set 0，读数回到 0 tick', async () => {
    const { container } = renderClockWithReadback({ worldTime: 0 })
    fireEvent.click(screen.getByRole('radio', { name: '日出' }))
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: '日出' })).toHaveAttribute('aria-checked', 'true'),
    )
    expect(container.querySelector('[data-world]')).toHaveAttribute('data-sky', 'day')
    expect(screen.getByText('06:00')).toBeVisible()
    expect(screen.getByText('0 tick')).toBeInTheDocument()
    expect(screen.getByText('距正午 6000 tick')).toBeInTheDocument()
    expect(useTerminalStore.getState().buffer.some((e) => e.text === 'time set 0')).toBe(true)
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
    expect(screen.getByRole('radio', { name: '晴天' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: '日出' })).toBeDisabled()

    unmount()
    useServerStore.setState({ status: { ...mockInstanceStatus, startupState: 'unknown' } })
    renderWithProviders(<McClockCard />)
    expect(screen.getByRole('radio', { name: '晴天' })).toBeEnabled()
  })

  it('服务器停止时控件禁用', () => {
    useServerStore.setState({
      status: { ...mockInstanceStatus, isRunning: false, weather: null, worldTime: null },
    })
    renderWithProviders(<McClockCard />)
    expect(screen.getByRole('radio', { name: '晴天' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: '日出' })).toBeDisabled()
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

  it('天气/时间方向键只移动焦点，点击后才发送命令', async () => {
    renderClockWithReadback({ weather: 'rain' }, { worldTime: 0 })
    const weatherGroup = screen.getByRole('radiogroup', { name: '天气' })
    const weathers = within(weatherGroup).getAllByRole('radio')
    expect(weathers[0]).toHaveAttribute('aria-checked', 'true') // mock 天气为 clear
    weathers[0]!.focus()
    fireEvent.keyDown(weathers[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(weathers[1])
    expect(weathers[0]).toHaveAttribute('aria-checked', 'true')
    expect(weathers[1]).toHaveAttribute('aria-checked', 'false')
    expect(useTerminalStore.getState().buffer.length).toBe(0)
    fireEvent.click(weathers[1]!)
    await waitFor(() => expect(weathers[1]).toHaveAttribute('aria-checked', 'true'))
    expect(useTerminalStore.getState().buffer.some((e) => e.text === 'weather rain')).toBe(true)

    const timeGroup = screen.getByRole('radiogroup', { name: '时间' })
    const times = within(timeGroup).getAllByRole('radio')
    // 选中项由 mock 的世界时间决定（可能是任一档），故按当前选中项推算目标
    const checked = times.findIndex((el) => el.getAttribute('aria-checked') === 'true')
    const from = checked >= 0 ? checked : 0
    const target = (from - 1 + times.length) % times.length
    times[from]!.focus()
    const before = useTerminalStore.getState().buffer.length
    fireEvent.keyDown(times[from]!, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(times[target])
    expect(times[from]).toHaveAttribute('aria-checked', 'true')
    expect(useTerminalStore.getState().buffer.length).toBe(before)
    fireEvent.click(times[target]!)
    await waitFor(() => expect(times[target]).toHaveAttribute('aria-checked', 'true'))
    expect(useTerminalStore.getState().buffer.length).toBeGreaterThan(before)
  })
})
