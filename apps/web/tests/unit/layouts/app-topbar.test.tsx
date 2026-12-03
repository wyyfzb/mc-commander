/**
 * AppTopBar 服务器名三态（列表语义必须如实）：
 * - 列表确实为空 → 「暂无服务器」+ 下拉给出「暂无服务器，前往部署」
 * - 列表未到（加载中）→ 中性占位，不得谎报「一个服务器都没有」
 * - 列表请求失败 → 「服务器列表加载失败」，同样不谎报空
 * - 有服务器但未选中 → 「未选择服务器」（也不得假造并不存在的服务器名）
 * - 退出登录：会话 + 残留 API Key 一并清除并落到 /login（只清会话会被守卫弹回、toast 失真）
 * - 状态点只表达面板连接档位：刷新时机与服务器健康都属服务器事实，载体是服务器卡片
 *   （刷新时机见 instance-cards.test.tsx / app-sidebar.test.tsx，低 TPS 见 instance-cards.test.tsx）
 * MSW 拦截服务器列表（结构占位虚构数据，严禁真实服务器信息）
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, redirect, RouterProvider } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Toaster, toast } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { handlers, mockInstanceStatus } from '@tests/support/handlers'
import { AppTopBar } from '@/layouts/app-topbar'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { useAuthStore } from '@/stores/auth'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())

function renderTopbar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter(
    [
      { path: '/', element: <AppTopBar /> },
      { path: '/dashboard', element: <div>仪表盘占位</div> },
      {
        path: '/login',
        // 复刻 routes.tsx 的 requireUnconfigured 守卫：仍有凭据时弹回仪表盘。
        // 不写这条，测试里的「落到 /login」断言在回退态下同样通过（=空转，复现不了弹回）
        loader: () =>
          useAuthStore.getState().session?.token || useConnectionStore.getState().apiKey
            ? redirect('/dashboard')
            : null,
        element: <div>登录页占位</div>,
      },
    ],
    { initialEntries: ['/'] },
  )
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <RouterProvider router={router} />
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>,
  )
  return router
}

/** 打开服务器选择器下拉（按可访问名定位触发器） */
async function openInstanceMenu(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole('button', { name }))
}

function instancesOk(data: unknown) {
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data,
    timestamp: new Date().toISOString(),
  })
}

// server.use 的运行时处理器会累积到后续用例（否则上一例的失败/空列表会串场）
afterEach(() => {
  server.resetHandlers()
  // 间谍残留会让后续用例读到上一例的 toast（用例中途断言失败时尤甚）
  vi.restoreAllMocks()
})

beforeEach(() => {
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  useServerStore.setState({
    status: null,
    systemStats: null,
    instanceId: null,
    socketConnected: true,
    lastStatusEvent: null,
  })
})

describe('AppTopBar 服务器名三态', () => {
  it('列表为空：显示「暂无服务器」+ 下拉给出部署入口', async () => {
    server.use(http.get('*/api/v1/instances', () => instancesOk([])))
    const user = userEvent.setup()
    renderTopbar()
    await openInstanceMenu(user, '暂无服务器')
    expect(screen.getByRole('menuitem', { name: '暂无服务器，前往部署' })).toBeInTheDocument()
  })

  it('列表加载中：显示中性占位，不谎报「暂无服务器」', async () => {
    server.use(http.get('*/api/v1/instances', () => new Promise<Response>(() => {})))
    renderTopbar()
    expect(await screen.findByText('加载中…')).toBeInTheDocument()
    expect(screen.queryByText('暂无服务器')).not.toBeInTheDocument()
  })

  it('列表请求失败：显示「服务器列表加载失败」，不谎报「暂无服务器」', async () => {
    server.use(http.get('*/api/v1/instances', () => HttpResponse.error()))
    renderTopbar()
    expect(await screen.findByText('服务器列表加载失败')).toBeInTheDocument()
    expect(screen.queryByText('暂无服务器')).not.toBeInTheDocument()
  })

  it('有服务器但未选中：显示「未选择服务器」，不假造服务器名', async () => {
    renderTopbar()
    expect(await screen.findByText('未选择服务器')).toBeInTheDocument()
    expect(screen.queryByText('暂无服务器')).not.toBeInTheDocument()
    // 未选中服务器 → 不渲染服务器固定色相点（否则会与占位文案一起假装有个服务器）
    const display = screen.getByText('未选择服务器')
    expect(display.parentElement?.querySelector('[data-instance-hue]')).toBeNull()
  })

  it('单服务器：选择器降级为纯展示（不给下拉触发器），服务器名与色相点照常可见', async () => {
    useServerStore.setState({ instanceId: 'demo' })
    renderTopbar()
    const name = await screen.findByText('演示服务器')
    // 只有一个选项的下拉除了展开什么也做不了，不该长期占着顶栏一级空间
    expect(screen.queryByRole('button', { name: /演示服务器/ })).not.toBeInTheDocument()
    expect(name.parentElement?.querySelector('[data-instance-hue]')).not.toBeNull()
  })

  it('单服务器但选中的 id 不在列表里（陈旧 id）：仍给下拉，可把唯一服务器选回来', async () => {
    useServerStore.setState({ instanceId: 'ghost' })
    const user = userEvent.setup()
    renderTopbar()
    // 此时顶栏没有可点的服务器名 → 降级为纯展示会把用户锁死在「未选择服务器」上
    await openInstanceMenu(user, '未选择服务器')
    expect(await screen.findByRole('menuitem', { name: /演示服务器/ })).toBeInTheDocument()
  })

  // 地址 chip：内网地址必须显式标注，否则用户照着「复制给玩家」却连不上且无线索。
  // 判据来自服务端契约 addressType，前端不自己按网段猜（双端各判一次必然漂移）。
  it('addressType=private：chip 标注「内网地址」并改用警示色', async () => {
    server.use(
      http.get('*/api/v1/instances/:id', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { ...mockInstanceStatus, address: '10.1.2.3:25565', addressType: 'private' },
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    useServerStore.setState({ instanceId: 'demo' })
    renderTopbar()
    // 地址照常可见（仍有用：同一网络内可直连），但必须带「内网地址」标注
    expect(await screen.findByText('10.1.2.3:25565')).toBeInTheDocument()
    expect(screen.getByText('内网地址')).toBeInTheDocument()
  })

  it('addressType=public：不出现「内网地址」标注', async () => {
    server.use(
      http.get('*/api/v1/instances/:id', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { ...mockInstanceStatus, address: '1.2.3.4:25565', addressType: 'public' },
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    useServerStore.setState({ instanceId: 'demo' })
    renderTopbar()
    expect(await screen.findByText('1.2.3.4:25565')).toBeInTheDocument()
    expect(screen.queryByText('内网地址')).not.toBeInTheDocument()
  })

  it('复制内网地址：提示「公网玩家连不上」，不只回「已复制」', async () => {
    const user = userEvent.setup()
    const warning = vi.spyOn(toast, 'warning')
    const success = vi.spyOn(toast, 'success')
    server.use(
      http.get('*/api/v1/instances/:id', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { ...mockInstanceStatus, address: '10.1.2.3:25565', addressType: 'private' },
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    useServerStore.setState({ instanceId: 'demo' })
    renderTopbar()
    await screen.findByText('10.1.2.3:25565')
    await user.click(screen.getByRole('button', { name: '复制服务器地址' }))
    // 用户复制它就是为了发给玩家，而这份地址玩家多半连不上——必须说清楚
    await waitFor(() => expect(warning).toHaveBeenCalled())
    expect(success).not.toHaveBeenCalled()
  })

  it('多服务器：仍给下拉，可切换服务器', async () => {
    server.use(
      http.get('*/api/v1/instances', () =>
        instancesOk([
          { ...mockInstanceStatus, isRunning: true },
          { ...mockInstanceStatus, id: 'demo-2', name: '第二服务器', isRunning: false },
        ]),
      ),
    )
    useServerStore.setState({ instanceId: 'demo' })
    const user = userEvent.setup()
    renderTopbar()

    await openInstanceMenu(user, '演示服务器')
    expect(await screen.findByRole('menuitem', { name: /第二服务器/ })).toBeInTheDocument()
  })

  it('已选中服务器：服务器名旁渲染该服务器的固定色相点（类名钉死，映射漂移即红）', async () => {
    useServerStore.setState({ instanceId: 'demo' })
    renderTopbar()
    const name = await screen.findByText('演示服务器')
    const dot = name.parentElement?.querySelector('[data-instance-hue]')
    expect(dot).not.toBeNull()
    // 字面量断言（不调 instanceHueFillClass 自证）：demo → slot 3；改哈希或改槽位映射都会让本用例变红
    expect(dot).toHaveClass('bg-mcs-identity-3')
    expect(dot).toHaveAttribute('aria-hidden')
  })

  it('搜索按钮的快捷键提示按平台取词（macOS 是 ⌘，其余是 Ctrl）', () => {
    renderTopbar()
    // jsdom 的平台是 Linux：提示必须与 handler 接受的按键一致，且不能给 mac 用户错误提示
    expect(screen.getByRole('button', { name: '搜索或执行命令' })).toHaveTextContent('Ctrl K')
  })

  it('macOS 平台下提示改为 ⌘ K', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    renderTopbar()
    const trigger = screen.getByRole('button', { name: '搜索或执行命令' })
    expect(trigger).toHaveTextContent('⌘ K')
    expect(trigger).not.toHaveTextContent('Ctrl K')
  })

  it('仅 API Key（无会话）：登出并如实报告 Key 已一并清除', async () => {
    const infoSpy = vi.spyOn(toast, 'info')
    useAuthStore.setState({ session: null })
    useConnectionStore.setState({ baseUrl: '', apiKey: 'stored-key-abc', status: 'ready' })
    const user = userEvent.setup()
    const router = renderTopbar()

    // 该通道无服务端会话：菜单里只有 Key 直连分支的「退出登录」
    await user.click(screen.getByRole('button', { name: 'API Key 直连状态' }))
    await user.click(await screen.findByRole('menuitem', { name: '退出登录' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(useConnectionStore.getState().apiKey).toBe('')
    // 文案求值必须在清凭据之前：清完再取会恒判「没清过」，本分支就永远只说「已退出登录」
    expect(infoSpy).toHaveBeenCalledWith('已退出登录，本机保存的 API Key 已一并清除')
  })

  it('退出登录：会话与残留 API Key 一并清除并落到 /login（只清会话会被守卫弹回）', async () => {
    useAuthStore.setState({
      session: {
        token: 'sess-token-abc',
        sessionId: 'sess-mock-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    })
    useConnectionStore.setState({ baseUrl: '', apiKey: 'stored-key-abc', status: 'ready' })
    const user = userEvent.setup()
    const router = renderTopbar()

    await user.click(screen.getByRole('button', { name: '管理员菜单' }))
    await user.click(await screen.findByRole('menuitem', { name: '退出登录' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(useAuthStore.getState().session).toBeNull()
    expect(useConnectionStore.getState().apiKey).toBe('')
    // 凭据全清 → 未配置态：requireUnconfigured 不再把 /login 弹回面板
    expect(useConnectionStore.getState().status).toBe('unconfigured')
  })

  it('会话属于别的面板：按 API Key 直连呈现，登出仍清掉本机那条会话', async () => {
    useAuthStore.setState({
      session: {
        token: 'sess-token-abc',
        sessionId: 'sess-mock-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        issuedFor: 'https://panel-a.example.com',
      },
    })
    useConnectionStore.setState({ baseUrl: '', apiKey: 'stored-key-abc', status: 'ready' })
    const user = userEvent.setup()
    const router = renderTopbar()

    // 本面板用不上那条会话（异地址不发 Bearer）→ 不得呈现为管理员会话
    expect(screen.queryByRole('button', { name: '管理员菜单' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'API Key 直连状态' }))
    expect(await screen.findByText('API Key 直连')).toBeInTheDocument()
    await user.click(await screen.findByRole('menuitem', { name: '退出登录' }))

    await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    expect(useAuthStore.getState().session).toBeNull()
  })
})

describe('AppTopBar 状态点只报面板连接档位', () => {
  /** 详情按给定 capabilities 返回（刷新时机那条事实的真值来源，现落在服务器卡片上） */
  function detailWith(capabilities: { rcon: boolean; msmp: boolean; msmpPush: boolean }) {
    server.use(
      http.get('*/api/v1/instances/:id', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { ...mockInstanceStatus, capabilities },
          timestamp: new Date().toISOString(),
        }),
      ),
    )
  }

  const dot = () => screen.getByRole('banner').querySelector('[data-status]')

  it('整个顶栏内不出现刷新语义：那两档由服务器卡片承担', async () => {
    // 详情给足真值：msmpPush=true 正是以前会在顶栏追加「实时」的那一支（药丸 + title + sr-only）
    detailWith({ rcon: true, msmp: true, msmpPush: true })
    useServerStore.setState({ socketConnected: true, status: null, instanceId: 'demo' })
    renderTopbar()

    // 先锚定顶栏已经渲染出状态点：只断言「没有那段后缀」的话，整体没渲染也会通过
    expect(await screen.findByText('已连接')).toBeInTheDocument()
    // 判定面取整个 banner，且同时查可见文本与属性：只查固定措辞或只看可见文字，
    // 把刷新语义挪进 title/aria 照样全绿——而「同一格换个视口就换属性」正是这次要断的病根
    const banner = screen.getByRole('banner')
    expect(banner.textContent).not.toMatch(/实时更新|轮询|每\s?\d+\s?秒|实时推送已连通/)
    for (const el of [banner, ...Array.from(banner.querySelectorAll('*'))]) {
      for (const attr of ['title', 'aria-label', 'aria-description']) {
        expect(el.getAttribute(attr) ?? '').not.toMatch(/轮询|每\s?\d+\s?秒|实时推送已连通/)
      }
    }
    // 刷新时机药丸的槽位已随语义归位一起撤掉；这个选择器留一条反向断言，
    // 防止后人「顺手补一颗」再次把服务器事实塞进外壳
    expect(banner.querySelector('[data-status-pill]')).toBeNull()
  })

  it('面板连接正常但服务器 TPS 偏低：状态点仍是「已连接」，服务器健康不染连接档位', async () => {
    detailWith({ rcon: true, msmp: true, msmpPush: false })
    // store 里的运行态给低 TPS：以前这一支会把顶栏状态点染成「异常」
    useServerStore.setState({
      socketConnected: true,
      instanceId: 'demo',
      status: {
        ...mockInstanceStatus,
        isRunning: true,
        tps: 8,
        capabilities: { rcon: true, msmp: true, msmpPush: false },
      },
    })
    renderTopbar()

    expect(await screen.findByText('已连接')).toBeInTheDocument()
    expect(dot()).toHaveAttribute('data-status', 'connected')
  })

  it('状态点在任何视口都在同一位置说话：不再按视口隐藏', async () => {
    useServerStore.setState({ socketConnected: true, instanceId: 'demo' })
    renderTopbar()

    // 以前它带 hidden md:inline-flex——因为 md 以下那个槽位被刷新时机药丸接管
    expect(await screen.findByText('已连接')).toBeInTheDocument()
    expect(dot()).not.toHaveClass('hidden')
    expect(dot()).not.toHaveClass('md:inline-flex')
  })

  it('实时通道断开：降级档只陈述通道这一事实', async () => {
    useServerStore.setState({
      socketConnected: false,
      hasConnectedOnce: true,
      instanceId: 'demo',
    })
    renderTopbar()

    expect(await screen.findByText('实时推送已断')).toBeInTheDocument()
    expect(dot()).toHaveAttribute('data-status', 'degraded')
  })
})
