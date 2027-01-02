/**
 * CommandPalette 服务器操作分组测试：
 * - 分组渲染（带服务器名）+ 三条目（重启/备份/停止）
 * - 停止/重启：关面板 → ConfirmDialog 二次确认 → 确认后发令
 * - 备份：非破坏性直接执行
 * - 服务器未运行：重启/停止 disabled，备份仍可用
 * - 无服务器名（status 未就绪）：分组不渲染
 * mock 数据为结构占位（演示服务器），严禁真实服务器信息
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, beforeAll } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { Toaster, toast } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { handlers, mockInstanceStatus, mockPlayers } from '@tests/support/handlers'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { useUiStore } from '@/stores/ui'
import { CommandPalette } from '@/layouts/command-palette'
import { queryKeys } from '@/api/queries'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => {
  server.resetHandlers()
  toast.dismiss()
})
afterAll(() => server.close())

function renderPalette(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const router = createMemoryRouter(
    [
      {
        path: '/',
        element: (
          <QueryClientProvider client={qc}>
            <TooltipProvider>
              <CommandPalette />
              <Toaster />
            </TooltipProvider>
          </QueryClientProvider>
        ),
      },
      { path: '/players', element: <div>玩家页</div> },
      { path: '/settings', element: <div>设置页</div> },
      { path: '/settings/notifications', element: <div>通知设置页</div> },
    ],
    { initialEntries: ['/'] },
  )
  render(<RouterProvider router={router} />)
  return router
}

/** 打开面板（Cmd+K）并展开服务器操作分组 */
async function openPaletteAndFindGroup() {
  const user = userEvent.setup()
  renderPalette()
  // 面板挂载时 open=false → 直接置 true 模拟 Cmd+K
  useUiStore.getState().setCommandPaletteOpen(true)
  expect(await screen.findByPlaceholderText('输入页面名称或命令…')).toBeInTheDocument()
  return user
}

describe('CommandPalette 服务器操作分组', () => {
  beforeEach(() => {
    localStorage.clear()
    useUiStore.setState({ commandPaletteOpen: false, lastOutputInstanceId: null })
    useConnectionStore.setState({
      status: 'ready',
      baseUrl: 'http://localhost:8080',
      apiKey: 'test-key',
    })
    useServerStore.setState({
      instanceId: 'demo',
      status: { ...mockInstanceStatus },
      socketConnected: true,
      lastStatusEvent: null,
      phase: {},
    })
  })

  it('渲染「服务器操作 · 演示服务器」分组：重启/备份/停止三条目带服务器名', async () => {
    await openPaletteAndFindGroup()
    expect(screen.getByText('服务器操作 · 演示服务器')).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /重启服务器 · 演示服务器/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /备份服务器 · 演示服务器/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /停止服务器 · 演示服务器/ })).toBeInTheDocument()
  })

  it('停止：确认后发 POST stop，收到回执前保留在途弹窗', async () => {
    let stopCalled = false
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    server.use(
      http.post('*/api/v1/instances/:id/stop', async () => {
        stopCalled = true
        await pending
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: null,
          timestamp: new Date().toISOString(),
        })
      }),
    )
    const user = await openPaletteAndFindGroup()
    await user.click(screen.getByRole('option', { name: /停止服务器/ }))

    // 面板已关，确认弹窗独立弹出
    expect(await screen.findByText('停止服务器')).toBeInTheDocument()
    expect(screen.getByText('确定要停止「演示服务器」吗？')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '停止' }))

    try {
      await waitFor(() => expect(stopCalled).toBe(true))
      expect(screen.getByRole('button', { name: '处理中…' })).toBeDisabled()
    } finally {
      finish()
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it.each(['停止', '重启'])(
    '%s 确认期间切换服务器：保留原目标，提示重选且不发送请求',
    async (action) => {
      const received: string[] = []
      server.use(
        http.post('*/api/v1/instances/:id/:action', ({ request }) => {
          received.push(request.url)
          return HttpResponse.json({
            status: 'ok',
            code: 0,
            message: 'Success',
            data: null,
            timestamp: '',
          })
        }),
      )
      const user = await openPaletteAndFindGroup()
      await user.click(screen.getByRole('option', { name: `${action}服务器 · 演示服务器` }))
      const dialog = await screen.findByRole('dialog', { name: `${action}服务器` })
      act(() => {
        useServerStore.getState().setInstanceId('demo-two')
        useServerStore
          .getState()
          .setStatus({ ...mockInstanceStatus, id: 'demo-two', name: '另一台服务器' })
      })

      expect(dialog).toHaveAccessibleDescription(new RegExp(`${action}「演示服务器」`))
      expect(
        within(dialog).getByText('当前服务器已切换，请取消后重新选择操作。'),
      ).toBeInTheDocument()
      const confirm = within(dialog).getByRole('button', { name: action })
      expect(confirm).toBeDisabled()
      await user.click(confirm)
      expect(received).toEqual([])
    },
  )

  it('重启：二次确认后发 POST restart', async () => {
    let restartCalled = false
    server.use(
      http.post('*/api/v1/instances/:id/restart', () => {
        restartCalled = true
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: null,
          timestamp: new Date().toISOString(),
        })
      }),
    )
    const user = await openPaletteAndFindGroup()
    await user.click(screen.getByRole('option', { name: /重启服务器/ }))
    expect(await screen.findByText('重启服务器')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重启' }))
    await waitFor(() => expect(restartCalled).toBe(true))
    await waitFor(() =>
      expect(screen.getByText('新进程已启动，游戏就绪状态待确认')).toBeInTheDocument(),
    )
  })

  it.each([
    ['停止', 'stop', '操作失败'],
    ['重启', 'restart', '重启失败'],
  ])('%s 失败：等待回执、提示原因并结束确认', async (action, endpoint, message) => {
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    server.use(
      http.post(`*/api/v1/instances/:id/${endpoint}`, async () => {
        await pending
        return HttpResponse.json(
          { status: 'error', code: 40923, message: '停止未确认', details: null, timestamp: '' },
          { status: 409 },
        )
      }),
    )
    const user = await openPaletteAndFindGroup()
    await user.click(screen.getByRole('option', { name: new RegExp(`${action}服务器`) }))
    const dialog = await screen.findByRole('dialog', { name: `${action}服务器` })
    try {
      await user.click(within(dialog).getByRole('button', { name: action }))
      await user.keyboard('{Control>}k{/Control}')
      expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
      await user.keyboard('{Escape}')
      expect(screen.getByRole('button', { name: '处理中…' })).toBeDisabled()
    } finally {
      finish()
    }
    expect(
      await screen.findByText(`${message}：未确认进程已退出，请检查服务器日志`),
    ).toBeInTheDocument()
    expect(dialog).not.toBeInTheDocument()
  })

  it('备份：无确认直接执行 POST backups', async () => {
    let backupCalled = false
    server.use(
      http.post('*/api/v1/instances/:id/backups', () => {
        backupCalled = true
        return HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: { id: 'b1' },
          timestamp: new Date().toISOString(),
        })
      }),
    )
    const user = await openPaletteAndFindGroup()
    await user.click(screen.getByRole('option', { name: /备份服务器/ }))
    await waitFor(() => expect(backupCalled).toBe(true))
    await waitFor(() => expect(screen.getByText('备份任务已启动')).toBeInTheDocument())
  })

  it('服务器未运行：重启/停止 disabled，备份可用', async () => {
    useServerStore.setState({
      status: { ...mockInstanceStatus, isRunning: false },
    })
    await openPaletteAndFindGroup()
    // radix CommandItem：data-disabled 恒存在，值 true/false
    expect(screen.getByRole('option', { name: /重启服务器/ })).toHaveAttribute(
      'data-disabled',
      'true',
    )
    expect(screen.getByRole('option', { name: /停止服务器/ })).toHaveAttribute(
      'data-disabled',
      'true',
    )
    expect(screen.getByRole('option', { name: /备份服务器/ })).toHaveAttribute(
      'data-disabled',
      'false',
    )
  })

  it('无服务器名（status 未就绪）时分组不渲染', async () => {
    useServerStore.setState({ status: null })
    await openPaletteAndFindGroup()
    expect(screen.queryByText(/服务器操作 ·/)).not.toBeInTheDocument()
  })
})

describe('CommandPalette 操作辅助', () => {
  beforeEach(() => {
    localStorage.clear()
    useUiStore.setState({ commandPaletteOpen: false, lastOutputInstanceId: null })
    useConnectionStore.setState({
      status: 'ready',
      baseUrl: 'http://localhost:8080',
      apiKey: 'test-key',
    })
    useServerStore.setState({
      instanceId: 'demo',
      status: { ...mockInstanceStatus },
      socketConnected: true,
      lastStatusEvent: null,
      phase: {},
    })
  })

  it('关闭时不订阅当前服名单，打开才查询，关闭后不因聊天而重取', async () => {
    const qc = new QueryClient()
    const user = userEvent.setup()
    renderPalette(qc)
    const roster = { queryKey: queryKeys.players('demo'), exact: true }
    expect(qc.isFetching(roster)).toBe(0)
    await user.keyboard('{Control>}k{/Control}')
    expect(await screen.findByRole('option', { name: 'Alex' })).toBeVisible()
    await user.keyboard('{Escape}')
    await act(() => qc.invalidateQueries(roster))
    expect(qc.getQueryState(roster.queryKey)?.isInvalidated).toBe(true)
  })

  it('Ctrl+K 只展示 50 名玩家，搜索覆盖全名单，回车打开同前缀中的精确匹配', async () => {
    const players = Array.from({ length: 51 }, (_, index) => ({
      ...mockPlayers[1]!,
      name: `Alex_${index}`,
      uuid: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    }))
    players.push({ ...mockPlayers[2]!, name: 'Alex' })
    server.use(
      http.get('*/api/v1/instances/:id/players', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: players,
          timestamp: '',
        }),
      ),
    )
    const router = renderPalette()
    const user = userEvent.setup()
    await user.keyboard('{Control>}k{/Control}')
    const input = await screen.findByRole('combobox')
    const group = await screen.findByRole('group', { name: '玩家（点选打开详情）' })
    expect(within(group).getAllByRole('option')).toHaveLength(50)

    await user.click(input)
    await user.paste('alex_50')
    expect(await screen.findByRole('option', { name: 'Alex_50' })).toBeInTheDocument()
    await user.clear(input)
    await user.type(input, 'alex')
    expect(within(group).getAllByRole('option')).toHaveLength(50)
    await user.keyboard('{Enter}')
    expect(router.state.location).toMatchObject({ pathname: '/players', search: '?player=Alex' })
  })

  it('玩家状态也可检索，关闭后重新打开恢复完整候选', async () => {
    const user = await openPaletteAndFindGroup()
    const input = screen.getByRole('combobox')
    await user.type(input, '已封禁')
    expect(await screen.findByRole('option', { name: /Charlie.*已封禁/ })).toBeInTheDocument()
    await user.keyboard('{Escape}{Control>}k{/Control}')
    expect(await screen.findByRole('option', { name: 'Alex' })).toBeInTheDocument()
  })

  it('键盘指引 footer 常驻：↑↓ 选择 / ↵ 确认 / Esc 关闭', async () => {
    await openPaletteAndFindGroup()
    expect(screen.getByText('选择')).toBeInTheDocument()
    expect(screen.getByText('确认')).toBeInTheDocument()
    expect(screen.getByText('关闭')).toBeInTheDocument()
    // 键位徽标（kbd 元素）与文字标签并存
    expect(screen.getByText('↑')).toBeInTheDocument()
    expect(screen.getByText('Esc')).toBeInTheDocument()
  })

  it('页面导航项带路径提示（落点面包屑）', async () => {
    await openPaletteAndFindGroup()
    // 可访问名随路径提示扩展（icon aria-hidden，仅文本参与命名；JSX 相邻表达式无空白分隔）
    expect(screen.getByRole('option', { name: /仪表盘\s*\/dashboard/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /^设置\s*\/settings$/ })).toBeInTheDocument()
  })

  /* 「通知设置」与「设置」是两条独立落点：只断言存在时，落点写错也不会红 */
  it('通知设置独立成项，落点是 /settings/notifications', async () => {
    const router = renderPalette()
    const user = userEvent.setup()
    useUiStore.getState().setCommandPaletteOpen(true)

    const option = await screen.findByRole('option', {
      name: /^通知设置\s*\/settings\/notifications$/,
    })
    await user.click(option)

    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/notifications'))
  })

  /* 侧栏里有的页面，命令面板必须也搜得到：只断言两项旧条目时，
     新增的 /backups、/fleet 删掉了照样绿，而用户按名字搜不到就会以为它没有 */
  it('侧栏的备份页与服务器总览在面板里可达', async () => {
    await openPaletteAndFindGroup()
    expect(screen.getByRole('option', { name: /备份\s*\/backups/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /服务器总览\s*\/fleet/ })).toBeInTheDocument()
  })

  /* 「备份」这个词只归备份页：任务页若也带它，用户搜「备份」会落到 cron 列表，
     而他要的是能恢复的时间点列表 */
  it('搜「备份」只落到备份页，不落到任务页', async () => {
    const user = await openPaletteAndFindGroup()
    await user.type(screen.getByPlaceholderText('输入页面名称或命令…'), '备份')

    expect(await screen.findByRole('option', { name: /备份\s*\/backups/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /定时任务\s*\/tasks/ })).not.toBeInTheDocument()
  })
})
