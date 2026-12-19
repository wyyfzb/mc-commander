/**
 * 玩家页集成测试：表格渲染/筛选/行点击详情/批量选择/深链接
 * MSW 拦截（mockPlayers 结构占位数据，无真实服务器信息）
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll } from 'vitest'
import { act, render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { handlers, mockInstanceStatus, mockPlayers } from '@tests/support/handlers'
import { PlayersPage } from '@/features/players/players-page'
import { usePlayersUiStore } from '@/features/players/store'
import { useGiveDraftStore } from '@/features/players/give-draft'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

function renderPage(initialPath = '/players') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const router = createMemoryRouter(
    [
      {
        path: '/players',
        element: (
          <QueryClientProvider client={qc}>
            <TooltipProvider>
              <PlayersPage />
              <Toaster />
            </TooltipProvider>
          </QueryClientProvider>
        ),
      },
      { path: '/other', element: <div>其他页面</div> },
    ],
    { initialEntries: [initialPath] },
  )
  const view = render(<RouterProvider router={router} />)
  return { ...view, router }
}

beforeEach(() => {
  localStorage.clear()
  usePlayersUiStore.setState({
    selectedUuids: [],
    filter: { q: '', mode: 'all', gameMode: '', dimension: '' },
    detail: null,
  })
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  useServerStore.setState({
    status: null,
    systemStats: null,
    instanceId: 'demo',
    socketConnected: true,
    lastStatusEvent: null,
  })
})

describe('PlayersPage', () => {
  it('首轮查询未落定不报空或零条，成功返回空集合才显示暂无玩家数据', async () => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    server.use(
      http.get('*/api/v1/instances/:id/players', async () => {
        await pending
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: [],
          timestamp: '',
        })
      }),
    )
    renderPage()
    expect(screen.queryAllByText(/暂无玩家数据|共 0 条|0 \/ 0 名玩家/)).toHaveLength(0)
    finish()
    expect(await screen.findByText('暂无玩家数据')).toBeInTheDocument()
  })

  it('列表加载失败：错误态替换整张表，不误报为空，可重试', async () => {
    let calls = 0
    server.use(
      http.get('*/api/v1/instances/:id/players', () => {
        calls += 1
        return calls === 1
          ? HttpResponse.json(
              { status: 'error', code: 50000, message: '内部错误', details: null, timestamp: '' },
              { status: 500 },
            )
          : HttpResponse.json({
              status: 'ok',
              code: 0,
              message: 'Success',
              data: mockPlayers,
              timestamp: '',
            })
      }),
    )
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText('加载失败')).toBeInTheDocument()
    expect(screen.getByText(/无法获取玩家列表/)).toBeInTheDocument()
    expect(screen.queryAllByText(/暂无玩家数据|共 0 条|0 \/ 0 名玩家/)).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('Steve')).toBeInTheDocument()
  })

  it('无服务器：服务器门替换整页，不谎报「暂无玩家数据」', async () => {
    server.use(
      http.get('*/api/v1/instances', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: [],
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    useServerStore.setState({ instanceId: null })
    renderPage()

    expect(await screen.findByText('暂无服务器')).toBeInTheDocument()
    expect(screen.queryByText('暂无玩家数据')).not.toBeInTheDocument()
  })

  it('渲染玩家表格（在线/离线/封禁/假人）', async () => {
    renderPage()
    expect(await screen.findByText('Steve')).toBeInTheDocument()
    // 默认排序：在线优先（Steve/Alex/Bot_farm1 在线 → Bob/Charlie 离线）
    expect(screen.getByText('Charlie')).toBeInTheDocument()
    expect(screen.getByText('Bot_farm1')).toBeInTheDocument()
    // 封禁徽章
    expect(screen.getByText(/封禁·剩/)).toBeInTheDocument()
    // 离线玩家显示「离线」
    expect(screen.getAllByText('离线').length).toBeGreaterThan(0)
  })

  it('搜索筛选：输入名字过滤', async () => {
    renderPage()
    await screen.findByText('Steve')
    const search = screen.getByPlaceholderText('搜索玩家名或 UUID…')
    fireEvent.change(search, { target: { value: 'charlie' } })
    expect(screen.getByText('Charlie')).toBeInTheDocument()
    expect(screen.queryByText('Steve')).not.toBeInTheDocument()
    // 计数更新
    expect(screen.getByText('1 / 5 名玩家')).toBeInTheDocument()
    // 清空搜索按钮恢复全量
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }))
    expect(screen.getByText('Steve')).toBeInTheDocument()
  })

  it('无匹配时显示「没有匹配的玩家」', async () => {
    renderPage()
    await screen.findByText('Steve')
    fireEvent.change(screen.getByPlaceholderText('搜索玩家名或 UUID…'), {
      target: { value: 'zzz-not-exist' },
    })
    expect(await screen.findByText('没有匹配的玩家')).toBeInTheDocument()
    expect(screen.getByText('0 / 5 名玩家')).toBeInTheDocument()
  })

  it('无匹配空态提供「清空筛选」CTA：点击恢复全量列表', async () => {
    renderPage()
    await screen.findByText('Steve')
    fireEvent.change(screen.getByPlaceholderText('搜索玩家名或 UUID…'), {
      target: { value: 'zzz-not-exist' },
    })
    expect(await screen.findByText('没有匹配的玩家')).toBeInTheDocument()
    // 深链 CTA 出现并可一键复位
    fireEvent.click(screen.getByTestId('players-clear-filter'))
    expect(await screen.findByText('Steve')).toBeInTheDocument()
    expect(screen.queryByText('没有匹配的玩家')).not.toBeInTheDocument()
    expect(screen.queryByTestId('players-clear-filter')).not.toBeInTheDocument()
  })

  it('点击行打开详情面板（概览 Tab：操作按钮组与玩家档案）', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Steve')
    await user.click(screen.getByText('Steve').closest('tr')!)
    // 详情面板出现（概览操作组；Steve 为 OP → 显示「取消 OP」）
    expect(await screen.findByRole('button', { name: '权限与处置' })).toBeInTheDocument()
    expect(screen.getByText('玩家档案')).toBeInTheDocument()
    // 关闭按钮
    fireEvent.click(screen.getByRole('button', { name: '关闭详情面板' }))
    expect(screen.queryByText('玩家档案')).not.toBeInTheDocument()
  })

  it('键盘 Enter 打开行详情（入口是玩家名按钮，行本身不再响应按键）', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Steve')
    const row = screen.getByText('Steve').closest('tr')!
    row.focus()
    // 行是 row 角色、不可聚焦于交互语义：回车落在行上不打开详情
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(screen.queryByText('玩家档案')).not.toBeInTheDocument()
    // 行内真控件才是键盘入口（原生 button：回车与空格都可激活）
    screen.getByRole('button', { name: '查看 Steve 详情' }).focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: '权限与处置' })).toBeInTheDocument()
  })

  it('行内溢出菜单：封禁入口打开封禁对话框', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Steve')
    const row = screen.getByText('Steve').closest('tr')!
    await user.click(within(row).getByRole('button', { name: /Steve 操作菜单/ }))
    await user.click(await screen.findByText('封禁…'))
    expect(await screen.findByText('封禁 Steve')).toBeInTheDocument()
    // 时长档 6 项与理由 9 项渲染
    expect(screen.getByRole('radio', { name: '1小时' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '永久' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: '作弊' })).toBeInTheDocument()
  })

  it('批量选择出现批量操作条（9 动作）', async () => {
    renderPage()
    await screen.findByText('Steve')
    // 勾选两行（Steve + Alex）
    const steveRow = screen.getByText('Steve').closest('tr')!
    const alexRow = screen.getByText('Alex').closest('tr')!
    fireEvent.click(within(steveRow).getByRole('checkbox'))
    fireEvent.click(within(alexRow).getByRole('checkbox'))
    // 批量操作条：已选择 2 名玩家 + 9 动作
    expect(await screen.findByText('已选择 2 名玩家')).toBeInTheDocument()
    for (const label of [
      '传送',
      '给予物品',
      '加入白名单',
      '移除白名单',
      '设为 OP',
      '取消 OP',
      '清空背包',
      '踢出',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }
  })

  it('深链接 ?player=Steve 打开详情弹窗', async () => {
    renderPage('/players?player=Steve')
    const dialog = await screen.findByRole('dialog', { name: /Steve 详情/ })
    expect(within(dialog).getByText('玩家档案')).toBeInTheDocument()
  })

  it('离开深链页面切换实例后返回，不把旧详情 URL 应用到新实例', async () => {
    const { router } = renderPage('/players?player=Steve')
    await screen.findByRole('dialog', { name: /Steve 详情/ })
    await act(async () => router.navigate('/other'))
    await act(async () => {
      useServerStore.getState().setInstanceId('other')
      await router.navigate(-1)
    })
    await screen.findByText('Steve')
    expect(screen.queryByRole('dialog', { name: /Steve 详情/ })).not.toBeInTheDocument()
    expect(router.state.location.search).toBe('')
  })

  it('详情弹窗内 ‹ › 按表格顺序换人，保留当前 Tab', async () => {
    const user = userEvent.setup()
    renderPage('/players?player=Steve')
    const dialog = await screen.findByRole('dialog', { name: /Steve 详情/ })
    // 先切到「给予物品」：换人后 Tab 必须仍是它（换人不是重新打开）
    await user.click(within(dialog).getByRole('tab', { name: '给予物品' }))
    expect(within(dialog).getByText('发放清单')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: '下一个玩家' }))
    // 列表排序：在线优先（Steve/Alex/Bot_farm1 ⇒ Alex 是第二位）
    const next = await screen.findByRole('dialog', { name: /Alex 详情/ })
    expect(within(next).getByText('发放清单')).toBeInTheDocument()
    expect(within(next).getByRole('tab', { name: '给予物品' })).toHaveAttribute(
      'data-state',
      'active',
    )
  })

  it('点表头排序后 ‹ › 跟随表格行序（不是默认收敛序）', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Steve')

    // 先点「玩家」列降序（此时表格未处于弹窗 inert 下）：行序反转
    const sortButton = screen.getByRole('button', { name: '玩家' })
    await user.click(sortButton)
    await user.click(sortButton)

    await user.click(screen.getByRole('button', { name: '查看 Steve 详情' }))
    await screen.findByRole('dialog', { name: /Steve 详情/ })
    // 降序后 Steve 在首位，下一名是 Charlie；默认收敛序里 Steve 的下一名是 Alex
    await user.click(screen.getByRole('button', { name: '下一个玩家' }))
    const next = await screen.findByRole('dialog', { name: /Charlie 详情/ })
    expect(next).toBeInTheDocument()
  })

  it('详情弹窗关闭后清除给予草稿（草稿归属「本次打开详情」）', async () => {
    const user = userEvent.setup()
    renderPage('/players?player=Steve')
    const dialog = await screen.findByRole('dialog', { name: /Steve 详情/ })
    await user.click(within(dialog).getByRole('tab', { name: '给予物品' }))
    await user.click(within(dialog).getByTestId('item-cell-diamond'))
    expect(within(dialog).getByTestId('give-line-diamond')).toBeInTheDocument()
    // 检索词也属于本次打开：下次进来应回到完整目录
    await user.type(within(dialog).getByLabelText('搜索物品'), '钻')

    await user.click(within(dialog).getByRole('button', { name: '关闭详情面板' }))
    // 草稿复位由页面侧的关闭入口统一承担（store 保持零业务依赖）
    await waitFor(() => expect(useGiveDraftStore.getState().entries).toHaveLength(0))
    expect(useGiveDraftStore.getState().search).toBe('')
  })

  it('Esc 关闭弹窗同样清草稿（关闭路径不止按钮一条）', async () => {
    const user = userEvent.setup()
    renderPage('/players?player=Steve')
    const dialog = await screen.findByRole('dialog', { name: /Steve 详情/ })
    await user.click(within(dialog).getByRole('tab', { name: '给予物品' }))
    await user.click(within(dialog).getByTestId('item-cell-diamond'))
    expect(within(dialog).getByTestId('give-line-diamond')).toBeInTheDocument()

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(useGiveDraftStore.getState().entries).toHaveLength(0)
  })

  it.each([
    ['已停服', false, 'stopped', false, false, '请先启动服务器'],
    ['已停止但仍有就绪快照', false, 'ready', true, false, '请先启动服务器'],
    ['仍在启动', true, 'starting', true, false, '请等待服务器就绪'],
    ['未确认就绪', true, 'unknown', true, false, '请等待服务器就绪'],
    ['无回执通道', true, 'ready', false, false, '需要 RCON 或 MSMP 请求通道'],
    ['仅有推送', true, 'ready', false, true, '需要 RCON 或 MSMP 请求通道'],
  ] as const)(
    '%s：能查封禁历史，不允许解封或添加白名单',
    async (_, isRunning, startupState, rcon, msmpPush, reason) => {
      server.use(
        http.get('*/api/v1/instances/:id', () =>
          HttpResponse.json({
            status: 'ok',
            code: 0,
            message: 'Success',
            data: {
              ...mockInstanceStatus,
              isRunning,
              startupState,
              capabilities: { rcon, msmp: false, msmpPush },
            },
            timestamp: new Date().toISOString(),
          }),
        ),
      )
      renderPage()
      await screen.findByText(`解封和添加白名单：${reason}`)
      const add = screen.getByRole('button', { name: '添加白名单' })
      expect(add).toBeDisabled()
      expect(add).toHaveAttribute('aria-description', reason)
      const records = screen.getByRole('button', { name: '封禁记录' })
      expect(records).not.toHaveAttribute('title')
      fireEvent.click(records)
      const dialog = within(await screen.findByRole('dialog', { name: '封禁记录' }))
      expect(await dialog.findByText('Ghost')).toBeInTheDocument()
      expect(dialog.getByRole('button', { name: '解封' })).toBeDisabled()
      expect(dialog.getByText(`暂不能解封：${reason}。`, { exact: false })).toBeInTheDocument()
    },
  )

  it('状态未返回或读取失败时可查记录，不推断服务器已停服或允许写入', async () => {
    let fail!: () => void
    const pending = new Promise<void>((resolve) => {
      fail = resolve
    })
    server.use(
      http.get('*/api/v1/instances/:id', async () => {
        await pending
        return HttpResponse.error()
      }),
    )
    renderPage()
    await screen.findByText('Steve')
    expect(screen.getByRole('button', { name: '添加白名单' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '封禁记录' }))
    const pardon = await screen.findByRole('button', { name: '解封' })
    expect(pardon).toBeDisabled()
    expect(pardon).toHaveAttribute('aria-description', '正在确认服务器状态')
    fail()
    await screen.findByText(/暂不能解封：无法确认服务器状态/)
    expect(pardon).toBeDisabled()
  })

  it.each(['rcon', 'msmp'] as const)('已就绪且只有 %s：可加白和解封', async (channel) => {
    server.use(
      http.get('*/api/v1/instances/:id', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: {
            ...mockInstanceStatus,
            capabilities: { rcon: channel === 'rcon', msmp: channel === 'msmp', msmpPush: false },
          },
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    renderPage()
    await waitFor(() => expect(screen.getByRole('button', { name: '添加白名单' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '封禁记录' }))
    expect(await screen.findByRole('button', { name: '解封' })).toBeEnabled()
  })

  it('封禁记录弹窗：全量列表 + 解封确认', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('Steve')
    await user.click(screen.getByRole('button', { name: '封禁记录' }))
    const dialog = await screen.findByRole('dialog')
    // 列表：Charlie（生效中剩 12 小时）+ Ghost（已解除）
    expect(await within(dialog).findByText('Charlie')).toBeInTheDocument()
    expect(within(dialog).getByText('Ghost')).toBeInTheDocument()
    expect(within(dialog).getByText('已解封')).toBeInTheDocument()
    expect(within(dialog).getByText(/剩\d+小时/)).toBeInTheDocument()
    // 仅生效中记录显示解封按钮
    expect(within(dialog).getAllByRole('button', { name: '解封' })).toHaveLength(1)
    // 解封确认 → 执行 → 成功 toast
    await user.click(within(dialog).getByRole('button', { name: '解封' }))
    expect(
      await screen.findByText('确定要解封 Charlie 吗？解封后对方可重新连接。'),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '确认解封' }))
    expect(await screen.findByText('已解封 Charlie')).toBeInTheDocument()
    // 关闭弹窗（footer 按钮，X 按钮 sr-only 同名需排除）
    const closeButtons = within(dialog).getAllByRole('button', { name: '关闭' })
    await user.click(closeButtons[closeButtons.length - 1]!)
    expect(screen.queryByRole('heading', { name: '封禁记录' })).not.toBeInTheDocument()
  })
})
