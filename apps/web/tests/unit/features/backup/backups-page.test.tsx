/**
 * BackupsPage 页级归属：无服务器时的门归页面，不归面板。
 *
 * 两道判据：
 * - 无服务器 ⇒ 出统一空态（InstanceRequiredState，四态各自诚实），不出备份列表
 * - 无服务器 ⇒ 归档快照仍在（面板级资产，不跟服务器空态一起消失）
 * 面板内那道门已删（ps：面板的 instanceId 已收紧为非空类型），故本组是它的替代守卫。
 * MSW 数据为结构占位虚构内容，严禁真实服务器信息。
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { handlers } from '@tests/support/handlers'
import { BackupsPage } from '@/features/backup/backups-page'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())
afterEach(() => server.resetHandlers())

function ok(data: unknown) {
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data,
    timestamp: new Date().toISOString(),
  })
}

function renderPage(instanceId: string | null = 'demo', path = '/backups') {
  useServerStore.setState({ instanceId })
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter(
    [
      {
        path: '/backups',
        element: (
          <QueryClientProvider client={qc}>
            <TooltipProvider>
              <BackupsPage />
              <Toaster />
            </TooltipProvider>
          </QueryClientProvider>
        ),
      },
    ],
    { initialEntries: [path] },
  )
  const result = render(<RouterProvider router={router} />)
  return { ...result, router }
}

beforeEach(() => {
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
})

describe('BackupsPage 无服务器', () => {
  it('零服务器：出统一空态，不渲染备份列表与自动备份摘要', async () => {
    server.use(http.get('*/api/v1/instances', () => ok([])))
    renderPage(null)

    expect(await screen.findByText('暂无服务器')).toBeInTheDocument()
    expect(screen.queryByText('备份列表')).not.toBeInTheDocument()
    expect(screen.queryByText(/自动备份/)).not.toBeInTheDocument()
  })

  /* 归档快照是面板级资产：卸载最后一台时确认框刚说过「已保留 N 份备份」，
     这一页若跟着服务器空态一起消失，用户就再也找不到它们 */
  it('零服务器：归档快照仍可见，且不给挂载按钮（没有可登记的目标服务器）', async () => {
    server.use(
      http.get('*/api/v1/instances', () => ok([])),
      http.get('*/api/v1/backups/archived', () =>
        ok([
          {
            archiveId: 'paper-1a2b3c4d',
            instanceExists: false,
            snapshotCount: 3,
            usableCount: 2,
            latestMtime: '2026-09-01T00:00:00.000Z',
          },
        ]),
      ),
    )
    renderPage(null)

    expect(await screen.findByText('归档快照（未建立索引）')).toBeInTheDocument()
    expect(screen.getByText('paper-1a2b3c4d')).toBeInTheDocument()
    expect(screen.getByText(/挂载需要先有一台服务器/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /挂载到本服务器/ })).not.toBeInTheDocument()
  })

  it('有服务器：渲染自动备份摘要与备份列表（空态不误报「没有服务器」）', async () => {
    // 摘要条读任务列表：共享 handlers 里没有该端点，此处补一条空的（未配置自动备份态）
    server.use(http.get('*/api/v1/instances/:id/tasks', () => ok([])))
    renderPage('demo')

    expect(await screen.findByText('备份列表')).toBeInTheDocument()
    expect(await screen.findByText(/自动备份/)).toBeInTheDocument()
    expect(screen.queryByText('暂无服务器')).not.toBeInTheDocument()
  })

  it('服务器列表未回（首帧）：给过渡占位，不谎报零服务器', async () => {
    renderPage(null)
    await waitFor(() => expect(screen.getByText('正在载入服务器…')).toBeInTheDocument())
    expect(screen.queryByText('暂无服务器')).not.toBeInTheDocument()
    expect(screen.queryByText('备份列表')).not.toBeInTheDocument()
  })
})

describe('BackupsPage 异常入口定位', () => {
  it('URL 指定了另一台服务器：先按它出内容，再把全局选择切过去', async () => {
    server.use(http.get('*/api/v1/instances/:id/tasks', () => ok([])))
    renderPage('other', '/backups?rollback=1&instance=demo')

    // 内容立即按 URL 那台出：等全局状态生效再渲染会让用户先看到另一份存档的回退卡
    expect(await screen.findByRole('heading', { name: '上一代存档回退' })).toBeInTheDocument()
    await waitFor(() => expect(useServerStore.getState().instanceId).toBe('demo'))
  })

  it('切服撤销上一台的回退确认，即使两台的文件时间和大小相同', async () => {
    const user = userEvent.setup()
    const file = { exists: true, sizeBytes: 1024, modifiedAt: '2026-10-11T12:00:00Z' }
    server.use(
      http.get('*/api/v1/instances', () =>
        ok([
          { id: 'demo', name: '演示服务器' },
          { id: 'other', name: '另一台' },
        ]),
      ),
      http.get('*/api/v1/instances/:id/tasks', () => ok([])),
      http.get('*/api/v1/instances/:id/world-rollback', () =>
        ok({ levelDat: file, levelDatOld: file, restorable: true, reason: null }),
      ),
    )
    renderPage()
    await user.click(await screen.findByRole('button', { name: '用上一代存档恢复' }))
    const dialog = screen.getByRole('dialog')
    act(() => useServerStore.getState().setInstanceId('other'))
    expect(dialog).not.toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: '用上一代存档恢复' }))
    const next = within(screen.getByRole('dialog'))
    expect(next.getByText(/另一台.*other/)).toBeVisible()
    expect(next.getByText(/2026/)).toBeVisible()
  })

  it('URL 指向的服务器已不在列表：不把全局选择切过去，也不进入其他服回退', async () => {
    server.use(http.get('*/api/v1/instances/:id/tasks', () => ok([])))
    const { router } = renderPage('demo', '/backups?rollback=1&instance=gone')

    expect(await screen.findByText(/找不到目标服务器.*gone/)).toBeVisible()
    expect(screen.queryByText('备份列表')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '查看当前服务器' }))
    await screen.findByText('备份列表')
    await waitFor(() => expect(router.state.location.search).toBe(''))
    expect(useServerStore.getState().instanceId).toBe('demo')
  })
})
