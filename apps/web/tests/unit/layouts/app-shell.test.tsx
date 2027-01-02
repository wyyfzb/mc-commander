import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach } from 'vitest'
import { act, render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { mockInstanceStatus } from '@tests/support/handlers'
import { queryKeys } from '@/api/queries'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { TooltipProvider } from '@/components/ui/tooltip'
import { AppShell } from '@/layouts/app-shell'
import { useUiStore } from '@/stores/ui'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { PlayersPage } from '@/features/players/players-page'

/**
 * AppShell 组件测试：布局渲染 / 导航跳转 / 主题切换 / Cmd+K 面板 / 服务器自动选择
 */

const server = setupServer()
beforeAll(() => server.listen({ onUnhandledFrame: 'bypass' }))
afterAll(() => server.close())
afterEach(() => server.resetHandlers())

function instancesOk(data: unknown) {
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data,
    timestamp: new Date().toISOString(),
  })
}

function renderShell(initialPath = '/dashboard') {
  const router = createMemoryRouter(
    [
      {
        path: '/',
        Component: AppShell,
        children: [
          { path: 'dashboard', element: <div>仪表盘占位</div> },
          { path: 'players', Component: PlayersPage },
          { path: 'world', element: <div>世界占位</div> },
          { path: 'files', element: <div>文件占位</div> },
          { path: 'tasks', element: <div>任务占位</div> },
          { path: 'instances', element: <div>服务器占位</div> },
          { path: 'settings', element: <div>设置占位</div> },
        ],
      },
    ],
    { initialEntries: [initialPath] },
  )
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  )
  return qc
}

async function rememberInstance(instanceId: string) {
  localStorage.setItem('mcs-server', JSON.stringify({ state: { instanceId }, version: 0 }))
  await useServerStore.persist.rehydrate()
}

describe('AppShell', () => {
  beforeEach(() => {
    localStorage.clear()
    useUiStore.setState({
      theme: 'dark',
      sidebarCollapsed: false,
      // 抽屉态必须逐例重置：开着抽屉会多渲染一份同名导航链接，撞 strict 模式查询
      mobileNavOpen: false,
      commandPaletteOpen: false,
    })
    // 未配置连接：useInstances/useServerSocket 均不激活
    useConnectionStore.setState({ baseUrl: '', apiKey: '', status: 'unconfigured' })
    useServerStore.setState({
      status: null,
      systemStats: null,
      instanceId: null,
      pendingInstanceId: null,
      socketConnected: false,
      lastStatusEvent: null,
    })
  })

  it('渲染品牌、顶栏元素与侧栏导航', () => {
    renderShell()
    expect(screen.getByText('MC Commander')).toBeInTheDocument()
    // 侧栏导航项（testing-library 的名称按整串匹配，「服务器」与「服务器总览」互不干扰）
    for (const label of [
      '仪表盘',
      '玩家',
      '世界',
      '文件',
      '定时任务',
      '服务器',
      '服务器总览',
      '设置',
    ]) {
      expect(screen.getByRole('link', { name: label })).toBeInTheDocument()
    }
    // 顶栏：搜索按钮 + 未连接状态
    expect(screen.getByRole('button', { name: /搜索或执行命令/ })).toBeInTheDocument()
    expect(screen.getByText('未连接')).toBeInTheDocument()
  })

  it('服务器列表未就绪时顶栏不假造服务器名（空/失败/加载三态断言见 app-topbar.test.tsx）', () => {
    renderShell()
    // 本文件未挂 MSW 且连接未配置 → 列表永不就绪，名字位应是中性占位而非编造的服务器名
    expect(screen.getByText('加载中…')).toBeInTheDocument()
    expect(screen.queryByText('默认服务器')).not.toBeInTheDocument()
  })

  it('点击侧栏导航跳转对应页面（玩家页：搜索框/筛选/表格）', async () => {
    // 玩家页本体要求已选中服务器（无服务器时展示服务器门，见 InstanceRequiredState）
    useConnectionStore.setState({ apiKey: 'test-key', status: 'ready' })
    useServerStore.setState({ instanceId: 'demo' })
    renderShell()
    fireEvent.click(screen.getByRole('link', { name: /玩家/ }))
    // 玩家页：搜索框 + 状态筛选（列表即便取不到，筛选栏仍渲染）
    expect(await screen.findByPlaceholderText('搜索玩家名或 UUID…')).toBeInTheDocument()
  })

  it('顶栏主题按钮切换 store 状态（html class 联动由根级 ThemeClassSync 负责）', () => {
    renderShell()
    fireEvent.click(screen.getByRole('button', { name: /切换到亮色主题/ }))
    expect(screen.getByRole('button', { name: /切换到暗色主题/ })).toBeInTheDocument()
    expect(useUiStore.getState().theme).toBe('light')
  })

  it('Cmd+K 打开命令面板；选择页面命令跳转', async () => {
    renderShell()
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    const input = await screen.findByPlaceholderText('输入页面名称或命令…')
    expect(input).toBeInTheDocument()

    // 选择"世界"跳转（cmdk item role=option，与侧栏导航文本区分）
    fireEvent.click(await screen.findByRole('option', { name: /世界/ }))
    expect(await screen.findByText('世界占位')).toBeInTheDocument()

    // 回归：命令面板页面组必须包含「插件」「通知设置」；外部推送只从设置进入
    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(await screen.findByRole('option', { name: /插件/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /通知设置/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /^外部推送/ })).not.toBeInTheDocument()
  })

  it('侧栏 Logo 开合按钮切换宽度状态（开合交互归属侧栏本体）', () => {
    renderShell()
    const aside = screen.getByRole('complementary', { name: '主导航' })
    expect(aside).not.toHaveClass('w-14')
    fireEvent.click(screen.getByRole('button', { name: /收起侧栏/ }))
    expect(aside).toHaveClass('w-14')
    fireEvent.click(screen.getByRole('button', { name: /展开侧栏/ }))
    expect(aside).not.toHaveClass('w-14')
  })

  it('移动抽屉恒按展开态渲染：桌面「收起」态不渗入抽屉（窄屏拖动回归）', () => {
    useUiStore.setState({ sidebarCollapsed: true })
    renderShell()
    expect(screen.getByRole('complementary', { name: '主导航' })).toHaveClass('w-14')
    fireEvent.click(screen.getByRole('button', { name: '打开导航菜单' }))
    const drawer = screen.getByRole('dialog', { name: '主导航（移动端）' })
    const link = within(drawer).getByRole('link', { name: '仪表盘' })
    expect(link).toHaveClass('px-2.5')
    expect(link).not.toHaveClass('justify-center')
    expect(link).not.toHaveClass('px-0')
    const label = within(drawer).getByText('仪表盘')
    expect(label).toHaveClass('max-w-28', 'opacity-100')
    expect(label).not.toHaveClass('max-w-0', 'opacity-0')

    // drawer 形态不接入开合交互：整个抽屉里没有「收起/展开侧栏」按钮
    // （rail 的那个在桌面 aside 里，两侧各一个，不会串）
    expect(within(drawer).queryByRole('button', { name: /侧栏/ })).toBeNull()
  })

  describe('服务器自动选择', () => {
    function readyWith(instances: Array<{ id: string; name: string }>) {
      useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
      server.use(http.get('*/api/v1/instances', () => instancesOk(instances)))
    }

    it('直达玩家页：详情驱动全局告警与服务器操作，恢复连接后撤下告警', async () => {
      readyWith([mockInstanceStatus])
      const offline = {
        ...mockInstanceStatus,
        capabilities: { ...mockInstanceStatus.capabilities, rcon: false },
      }
      server.use(
        http.get('*/api/v1/instances/demo', () => instancesOk(offline)),
        http.get('*/api/v1/instances/demo/players', () => instancesOk([])),
      )
      const qc = renderShell('/players')
      expect(await screen.findByText('RCON 未连接')).toBeInTheDocument()
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      expect(await screen.findByRole('option', { name: /重启服务器 · 演示服务器/ })).toBeVisible()
      server.use(http.get('*/api/v1/instances/demo', () => instancesOk(mockInstanceStatus)))
      await act(() => qc.refetchQueries({ queryKey: queryKeys.instance('demo') }))
      await waitFor(() => expect(screen.queryByText('RCON 未连接')).not.toBeInTheDocument())
    })

    it('首份详情在途时保留已到的天气和性能，后续完整读取可以纠正同值缓存', async () => {
      readyWith([mockInstanceStatus])
      let resolve!: (response: Response) => void
      const promise = new Promise<Response>((done) => {
        resolve = done
      })
      server.use(http.get('*/api/v1/instances/demo', () => promise))
      const qc = renderShell()
      const queryKey = queryKeys.instance('demo')
      await waitFor(() => expect(qc.isFetching({ queryKey })).toBe(1))
      const state = useServerStore.getState()
      act(() => {
        state.applyWsWeather({ weather: 'thunder' })
        state.applyWsPerformance({
          cpu: 17,
          memory: 2,
          tps: 18,
          mspt: 10,
          worldTime: 12000,
          worldDay: 43,
          sleepingPlayers: 0,
          sleepingPlayerNames: [],
          awakePlayerNames: ['Steve'],
        })
        resolve(instancesOk(mockInstanceStatus))
      })
      await waitFor(() =>
        expect(useServerStore.getState().status).toMatchObject({
          weather: 'thunder',
          worldTime: 12000,
          worldDay: 43,
          cpuUsage: 17,
          awakePlayerNames: ['Steve'],
        }),
      )
      server.use(http.get('*/api/v1/instances/demo', () => instancesOk(mockInstanceStatus)))
      await act(() => qc.refetchQueries({ queryKey }))
      expect(useServerStore.getState().status).toMatchObject({ weather: 'clear', worldTime: 6000 })
    })

    it('已选服务器仍在列表里：保留该选择，不跳回第一个', async () => {
      // 列表顺序 = 创建时间倒序 ⇒ [0] 是「最新创建」的那个，正是以前会跳过去的位置
      readyWith([
        { id: 'newest', name: '最新服务器' },
        { id: 'chosen', name: '我选的那个' },
      ])
      useServerStore.setState({ instanceId: 'chosen' })
      renderShell()
      // 断言顶栏**渲染出**被选中的那个名字：只断言 store 值等于初值的话，
      // 即便自动选择被改成「无条件跳第一个」也照样通过（初值本来就是 chosen
      // → 空转假绿）。顶栏显示「我选的那个」才是保留生效的可观测证据。
      await waitFor(() => {
        expect(screen.getAllByText('我选的那个').length).toBeGreaterThan(0)
      })
      expect(screen.queryByText('最新服务器')).not.toBeInTheDocument()
      expect(useServerStore.getState().instanceId).toBe('chosen')
    })

    it('已选服务器不在列表里（被删/换了面板）：回落到第一个，不留陈旧 id', async () => {
      readyWith([{ id: 'newest', name: '最新服务器' }])
      useServerStore.setState({ instanceId: 'ghost' })
      renderShell()
      // 陈旧 id 保留会让所有 per-instance 查询 404，界面停在加载失败
      await waitFor(() => {
        expect(useServerStore.getState().instanceId).toBe('newest')
      })
    })

    it('未选择过：取第一个', async () => {
      readyWith([
        { id: 'newest', name: '最新服务器' },
        { id: 'older', name: '旧服务器' },
      ])
      useServerStore.setState({ instanceId: null })
      renderShell()
      await waitFor(() => {
        expect(useServerStore.getState().instanceId).toBe('newest')
      })
    })

    it('记住的服务器待列表确认，失败可重试且不会丢失选择', async () => {
      await rememberInstance('chosen')
      readyWith([
        { id: 'newest', name: '最新服务器' },
        { id: 'chosen', name: '我选的那个' },
      ])
      server.use(http.get('*/api/v1/instances', () => HttpResponse.error(), { once: true }))
      renderShell('/players')
      const page = within(screen.getByRole('main'))
      expect(await page.findByText('服务器列表加载失败')).toBeInTheDocument()
      act(() => useServerStore.getState().setSocketConnected(true))
      expect(JSON.parse(localStorage.getItem('mcs-server')!).state.instanceId).toBe('chosen')
      fireEvent.click(page.getByRole('button', { name: '重试' }))
      await waitFor(() => expect(useServerStore.getState().instanceId).toBe('chosen'))
    })

    it('持久化选择已失效且列表为空：不请求旧服务器，清空记忆并显示部署入口', async () => {
      await rememberInstance('ghost')
      readyWith([])
      const queries = renderShell('/players')
      const page = within(screen.getByRole('main'))
      expect(await page.findByRole('button', { name: '部署新服务器' })).toBeVisible()
      await waitFor(() =>
        expect(JSON.parse(localStorage.getItem('mcs-server')!).state.instanceId).toBeNull(),
      )
      expect(queries.getQueryState(queryKeys.instance('ghost'))).toBeUndefined()
      expect(queries.getQueryState(queryKeys.players('ghost'))).toBeUndefined()
    })

    it('空列表正在刷新：旧缓存不能清掉刚选中的服务器', async () => {
      readyWith([])
      const qc = renderShell('/players')
      await screen.findByRole('button', { name: '部署新服务器' })
      server.use(http.get('*/api/v1/instances', () => new Promise<Response>(() => {})))
      act(() => {
        void qc.refetchQueries({ queryKey: queryKeys.instances(), exact: true })
        useServerStore.getState().setInstanceId('fresh')
      })
      expect(useServerStore.getState().instanceId).toBe('fresh')
    })

    it('已选中的最后一台服务器消失：收回操作和详情', async () => {
      // 空态挂载也会查询清单，每次请求都应看到同一份服务器列表。
      const instances = [mockInstanceStatus]
      readyWith(instances)
      server.use(
        http.get('*/api/v1/instances/demo', () => instancesOk(mockInstanceStatus)),
        http.get('*/api/v1/instances/demo/players', () => instancesOk([])),
      )
      const qc = renderShell('/players')
      await waitFor(() => expect(useServerStore.getState().status?.id).toBe('demo'))
      instances.length = 0
      await act(() =>
        qc.refetchQueries({ queryKey: queryKeys.instances(), exact: true }, { throwOnError: true }),
      )
      const page = within(screen.getByRole('main'))
      expect(await page.findByRole('button', { name: '部署新服务器' })).toBeVisible()
      expect(useServerStore.getState().status).toBeNull()
      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      await screen.findByRole('option', { name: /仪表盘/ })
      expect(screen.queryByRole('option', { name: /重启服务器|gamemode/ })).not.toBeInTheDocument()
    })
  })
})
