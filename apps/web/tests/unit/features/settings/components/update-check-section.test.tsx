import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import { toast } from 'sonner'
import { handlers } from '@tests/support/handlers'
import { UpdateCheckSection } from '@/features/settings/components/update-check-section'
import { useConnectionStore } from '@/stores/connection'
import { queryKeys, usePanelHealth } from '@/api/queries'
import type { PanelUpdateAccepted, PanelUpdateStatus } from '@/api/types'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

const baseUrl = 'https://panel.example.test'
const repoUrl = 'https://gitee.com/example/panel/releases/tag/v9.9.1'
const operationId = '57e91bc7-5903-42e4-95b2-4ec49d795cca'
const otherOperationId = '328443e8-e7cc-4b33-94a5-d8e21f8ea3fa'
const targetTag = 'v9.9.1'
const updateStatusUrl = `${baseUrl}/api/v1/panel/update-status?operationId=${operationId}`
const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())
afterEach(() => server.resetHandlers())

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  useConnectionStore.setState({ baseUrl, apiKey: 'synthetic-key', status: 'ready' })
  mockReadiness('9.9.0')
})

function ok(data: unknown, status = 200) {
  return HttpResponse.json(
    { status: 'ok', code: 0, message: 'ok', timestamp: new Date().toISOString(), data },
    { status },
  )
}

function ObservePanelHealth() {
  usePanelHealth(true)
  return null
}

function mountSection({
  observeHealth = false,
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
} = {}) {
  const view = render(
    <QueryClientProvider client={qc}>
      <UpdateCheckSection />
      {observeHealth && <ObservePanelHealth />}
    </QueryClientProvider>,
  )
  return { qc, unmount: view.unmount }
}

function renderSection() {
  return mountSection().qc
}

function mockReadiness(current: string) {
  server.use(
    http.get('*/api/v1/panel/update-readiness', () => ok({ current, updateBlocked: null })),
  )
}

function release(overrides: Record<string, unknown> = {}) {
  return ok({ current: '9.9.0', latest: '9.9.1', hasUpdate: true, url: repoUrl, ...overrides })
}

function state(overrides: Partial<Extract<PanelUpdateStatus, { available: true }>> = {}) {
  return {
    available: true,
    operationId,
    targetTag,
    state: 'running',
    stage: 'install',
    message: '正在安装候选依赖',
    error: null,
    startedAt: 100,
    updatedAt: 101,
    finishedAt: null,
    healthVersion: null,
    rollbackHealthVersion: null,
    ...overrides,
  }
}

function updateFlow(
  reply: () => Response = () => ok(state()),
  receipt: Partial<PanelUpdateAccepted> = {},
) {
  const accepted = { operationId, targetTag, startConfirmed: true, ...receipt }
  const submit = vi.fn()
  const status = vi.fn()
  server.use(
    http.get('*/api/v1/check-update', () => release()),
    http.post('*/api/v1/panel/update', async ({ request }) => {
      submit(await request.json())
      return ok(accepted, accepted.startConfirmed ? 200 : 202)
    }),
    http.get('*/api/v1/panel/update-status', ({ request }) => {
      status(request.url)
      return reply()
    }),
  )
  return { submit, status }
}

async function clickUpdate() {
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: '立即更新' }))
  await user.click(screen.getByRole('button', { name: '更新并重启面板' }))
}

describe('面板更新检查', () => {
  it('与权威版本一致才显示已是最新', async () => {
    server.use(
      http.get('*/api/v1/check-update', () => release({ latest: '9.9.0', hasUpdate: false })),
    )
    renderSection()
    expect(await screen.findByText('已是最新版本')).toBeInTheDocument()
    expect(screen.getByText('当前 v9.9.0')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '立即更新' })).not.toBeInTheDocument()
  })

  it('有更新时给出发布页与更新入口', async () => {
    updateFlow()
    renderSection()
    expect(await screen.findByText('发现新版本 v9.9.1')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '查看发布页' })).toHaveAttribute('href', repoUrl)
    expect(screen.getByRole('button', { name: '立即更新' })).toBeEnabled()
  })

  it('更新前说明重启影响，取消不会提交请求且焦点回到入口', async () => {
    const { submit } = updateFlow()
    const user = userEvent.setup()
    renderSection()
    const entry = await screen.findByRole('button', { name: '立即更新' })
    await user.click(entry)
    const dialog = screen.getByRole('dialog', { name: '更新面板到 v9.9.1？' })
    expect(dialog).toHaveAccessibleDescription(/管理连接会短暂中断/)
    expect(dialog).toHaveAccessibleDescription(/备份 API Key/)
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(entry).toHaveFocus()
    expect(submit).not.toHaveBeenCalled()
  })

  it('打开确认后不跟随最新版本切换目标', async () => {
    const { submit } = updateFlow()
    const qc = renderSection()
    const user = userEvent.setup()
    const entry = await screen.findByRole('button', { name: '立即更新' })
    await user.click(entry)
    server.use(http.get('*/api/v1/check-update', () => release({ latest: '9.9.2' })))
    await act(async () => {
      await qc.invalidateQueries({ queryKey: queryKeys.checkUpdate(baseUrl, '9.9.0') })
    })
    expect(await screen.findByText('发现新版本 v9.9.2')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveAccessibleName('更新面板到 v9.9.1？')
    expect(screen.getByRole('button', { name: '更新并重启面板' })).toBeDisabled()
    expect(submit).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '取消' }))
    await user.click(entry)
    expect(screen.getByRole('dialog')).toHaveAccessibleName('更新面板到 v9.9.2？')
  })

  it('提交前检查发现目标已安装时不发送更新请求', async () => {
    const { submit } = updateFlow()
    const user = userEvent.setup()
    renderSection()
    await user.click(await screen.findByRole('button', { name: '立即更新' }))
    server.use(
      http.get('*/api/v1/check-update', () => {
        mockReadiness('9.9.1')
        return release({ current: '9.9.1', hasUpdate: false })
      }),
    )
    await user.click(screen.getByRole('button', { name: '更新并重启面板' }))
    expect(await screen.findByText('已是最新版本')).toBeInTheDocument()
    expect(submit).not.toHaveBeenCalled()
  })

  it('没有本次回执的页面也等待候选验收，再自动检查版本', async () => {
    vi.useFakeTimers()
    try {
      let passed = false
      const check = vi.fn(() => release({ current: '9.9.1', hasUpdate: false }))
      server.use(
        http.get('*/api/v1/panel/update-readiness', () =>
          ok({ current: '9.9.1', updateBlocked: passed ? null : 'in_progress' }),
        ),
        http.get('*/api/v1/check-update', check),
      )
      const qc = renderSection()
      await act(async () => {
        await vi.waitFor(() =>
          expect(qc.getQueryState(queryKeys.panelUpdateReadiness(baseUrl))?.status).toBe('success'),
        )
      })
      expect(screen.getByText('面板更新进行中')).toBeInTheDocument()
      expect(screen.queryByText('已是最新版本')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '立即更新' })).not.toBeInTheDocument()
      expect(qc.getQueryState(queryKeys.checkUpdate(baseUrl, '9.9.1'))?.fetchStatus).toBe('idle')
      expect(check).not.toHaveBeenCalled()

      passed = true
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100)
        await vi.waitFor(() =>
          expect(qc.getQueryState(queryKeys.checkUpdate(baseUrl, '9.9.1'))?.status).toBe('success'),
        )
      })
      expect(check).toHaveBeenCalledTimes(1)
      expect(screen.getByText('已是最新版本')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['返回关于页', '切回浏览器标签'])('%s时不使用待复核的缓存显示最新版', async (entry) => {
    const current = '9.9.0'
    const check = vi.fn(() => release({ latest: current, hasUpdate: false }))
    server.use(http.get('*/api/v1/check-update', check))
    const first = mountSection()
    const backToPage = entry === '返回关于页'
    let reply!: (response: Response) => void
    const response = new Promise<Response>((resolve) => {
      reply = resolve
    })
    try {
      expect(await screen.findByText('已是最新版本')).toBeInTheDocument()
      server.use(http.get('*/api/v1/panel/update-readiness', () => response))
      if (backToPage) {
        first.unmount()
        mountSection({ qc: first.qc })
      } else {
        act(() => {
          focusManager.setFocused(false)
          focusManager.setFocused(true)
        })
      }

      expect(await screen.findByText('正在检查更新…')).toBeInTheDocument()
      expect(screen.queryByText('已是最新版本')).not.toBeInTheDocument()
      expect(check).toHaveBeenCalledTimes(1)
      reply(ok({ current, updateBlocked: 'in_progress' }))
      expect(await screen.findByText('面板更新进行中')).toBeInTheDocument()
    } finally {
      reply(ok({ current, updateBlocked: 'in_progress' }))
      focusManager.setFocused(undefined)
    }
  })

  it('失去维护状态时不沿用在途结论，重试会读取实际状态', async () => {
    server.use(
      http.get('*/api/v1/panel/update-readiness', () =>
        ok({ current: '9.9.0', updateBlocked: 'in_progress' }),
      ),
      http.get('*/api/v1/check-update', () => release()),
    )
    const qc = renderSection()
    expect(await screen.findByText('面板更新进行中')).toBeInTheDocument()

    server.use(http.get('*/api/v1/panel/update-readiness', () => HttpResponse.error()))
    await act(async () => {
      await qc.invalidateQueries({ queryKey: queryKeys.panelUpdateReadiness(baseUrl) })
    })
    expect(await screen.findByText('尚未确认面板状态')).toBeInTheDocument()
    expect(screen.queryByText('面板更新进行中')).not.toBeInTheDocument()

    mockReadiness('9.9.0')
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByRole('button', { name: '立即更新' })).toBeEnabled()
  })

  it('未确认回退时不给成功结论，恢复后可手动检查版本', async () => {
    const user = userEvent.setup()
    server.use(
      http.get('*/api/v1/panel/update-readiness', () =>
        ok({ current: '9.9.0', updateBlocked: 'rollback_unverified' }),
      ),
    )
    renderSection()
    expect(await screen.findByText('回退结果未确认')).toBeInTheDocument()
    expect(screen.queryByText('已是最新版本')).not.toBeInTheDocument()
    mockReadiness('9.9.0')
    server.use(http.get('*/api/v1/check-update', () => release()))
    await user.click(screen.getByRole('button', { name: '重新检查版本' }))
    expect(await screen.findByRole('button', { name: '立即更新' })).toBeEnabled()
  })

  it('更新源不可达不等于已是最新；重试可恢复', async () => {
    const user = userEvent.setup()
    server.use(
      http.get('*/api/v1/check-update', () =>
        release({ latest: null, hasUpdate: false, offline: true }),
      ),
    )
    renderSection()
    expect(await screen.findByText('没查到最新版本')).toBeInTheDocument()
    expect(screen.queryByText('已是最新版本')).not.toBeInTheDocument()
    server.use(http.get('*/api/v1/check-update', () => release()))
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('发现新版本 v9.9.1')).toBeInTheDocument()
  })

  it('只能连到镜像时，展示镜像版本但不允许自动更新', async () => {
    server.use(
      http.get('*/api/v1/check-update', () => release({ hasUpdate: false, mirrorOnly: true })),
    )
    renderSection()
    expect(await screen.findByText(/镜像可见 v9\.9\.1/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '立即更新' })).not.toBeInTheDocument()
    expect(screen.queryByText('已是最新版本')).not.toBeInTheDocument()
  })

  it('自定义发布源只提供手动更新入口', async () => {
    server.use(http.get('*/api/v1/check-update', () => release({ manualOnly: true })))
    renderSection()
    expect(await screen.findByText(/自定义发布源仅支持手动更新/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '查看发布页' })).toHaveAttribute('href', repoUrl)
    expect(screen.queryByRole('button', { name: '立即更新' })).not.toBeInTheDocument()
  })
})

describe('追踪本次面板更新', () => {
  it('向目标面板查询回执中的操作并显示真实阶段', async () => {
    const { submit, status } = updateFlow()
    renderSection()
    await clickUpdate()
    expect(await screen.findByText('正在安装候选依赖')).toBeInTheDocument()
    expect(submit).toHaveBeenCalledWith({ tag: targetTag })
    expect(status).toHaveBeenCalledWith(updateStatusUrl)
    const elapsed = screen.getByText(/已等待 \d+ 秒/)
    expect(screen.getByText('正在安装候选依赖').closest('[role="status"]')).not.toContainElement(
      elapsed,
    )
    expect(screen.queryByRole('button', { name: '立即更新' })).not.toBeInTheDocument()
  })

  it('回执随面板保留；返回后能确认成功并检查下一版', async () => {
    let reply = () => ok(state({ stage: 'start', message: '正在验收候选面板' }))
    const { submit, status } = updateFlow(() => reply())
    const initial = mountSection()
    await clickUpdate()
    expect(await screen.findByText('正在验收候选面板')).toBeInTheDocument()
    initial.unmount()

    reply = () =>
      ok(state({ state: 'succeeded', stage: 'done', finishedAt: 102, healthVersion: '9.9.1' }))
    status.mockClear()
    renderSection()
    expect(await screen.findByText('已更新到 v9.9.1')).toBeInTheDocument()
    expect(status).toHaveBeenCalledExactlyOnceWith(updateStatusUrl)
    expect(submit).toHaveBeenCalledTimes(1)

    const other = 'https://other-panel.example.test'
    const latest = vi.fn(() => release({ current: '9.9.1', latest: '9.9.2' }))
    server.use(http.get(`${baseUrl}/api/v1/check-update`, latest))
    act(() => useConnectionStore.setState({ baseUrl: other }))
    expect(await screen.findByText('发现新版本 v9.9.1')).toBeInTheDocument()
    expect(screen.queryByText('已更新到 v9.9.1')).not.toBeInTheDocument()
    expect(status).toHaveBeenCalledTimes(1)

    act(() => useConnectionStore.setState({ baseUrl }))
    expect(await screen.findByText('已更新到 v9.9.1')).toBeInTheDocument()
    mockReadiness('9.9.1')
    await userEvent.setup().click(screen.getByRole('button', { name: '重新检查版本' }))
    expect(await screen.findByText('发现新版本 v9.9.2')).toBeInTheDocument()
    expect(latest).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem(`mcs-panel-update:${baseUrl}`)).toBeNull()
  })

  it.each([
    ['in_progress', '面板更新进行中'],
    ['rollback_unverified', '回退结果未确认'],
    [null, '尚未确认面板状态'],
  ])('当前状态为 %s 时不以历史成功回执替代现场', async (updateBlocked, label) => {
    const current = '9.9.1'
    mockReadiness(current)
    updateFlow(() =>
      ok(state({ state: 'succeeded', stage: 'done', finishedAt: 102, healthVersion: current })),
    )
    const receiptKey = `mcs-panel-update:${baseUrl}`
    sessionStorage.setItem(
      receiptKey,
      JSON.stringify({ operationId, targetTag, startConfirmed: true, startedAt: Date.now() }),
    )
    const qc = renderSection()
    expect(await screen.findByText(`已更新到 v${current}`)).toBeInTheDocument()

    server.use(
      http.get('*/api/v1/panel/update-readiness', () =>
        updateBlocked === null ? HttpResponse.error() : ok({ current, updateBlocked }),
      ),
    )
    await act(async () => {
      await qc.invalidateQueries({ queryKey: queryKeys.panelUpdateReadiness(baseUrl) })
    })
    expect(await screen.findByText(label)).toBeInTheDocument()
    expect(screen.queryByText(`已更新到 v${current}`)).not.toBeInTheDocument()
    expect(sessionStorage.getItem(receiptKey)).not.toBeNull()

    mockReadiness(current)
    await act(async () => {
      await qc.invalidateQueries({ queryKey: queryKeys.panelUpdateReadiness(baseUrl) })
    })
    expect(await screen.findByText(`已更新到 v${current}`)).toBeInTheDocument()
  })

  it('202 未确认回执在重新挂载后仍能查询，不称为已经开始更新', async () => {
    const { status } = updateFlow(() => ok({ available: false, operationId }), {
      startConfirmed: false,
    })
    const initial = mountSection()
    await clickUpdate()
    const unconfirmed = '请求已记录，尚未确认更新服务接收。'
    expect(await screen.findByText(unconfirmed)).toBeInTheDocument()
    await waitFor(() => expect(status).toHaveBeenCalledExactlyOnceWith(updateStatusUrl))
    initial.unmount()

    status.mockClear()
    renderSection()
    expect(await screen.findByText(unconfirmed)).toBeInTheDocument()
    expect(screen.queryByText(/正在更新到/)).not.toBeInTheDocument()
    await waitFor(() => expect(status).toHaveBeenCalledExactlyOnceWith(updateStatusUrl))
  })

  it.each([
    ['目标 tag 不匹配', { targetTag: 'v9.9.2' }],
    ['操作标识非法', { operationId: 'not-a-uuid' }],
  ])('拒绝%s的更新回执，不保存也不查询状态', async (_label, receipt) => {
    const { status } = updateFlow(undefined, receipt)
    renderSection()
    await clickUpdate()
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        '未确认更新请求已受理',
        expect.objectContaining({ description: '未收到与目标版本匹配的更新回执' }),
      ),
    )
    expect(sessionStorage.getItem(`mcs-panel-update:${baseUrl}`)).toBeNull()
    expect(status).not.toHaveBeenCalled()
  })

  it.each([
    { panel: '同源', target: '', refresh: true },
    { panel: '异源', target: baseUrl, refresh: false },
  ])('$panel 面板进入更新终态时，仅同源刷新 /health', async ({ target, refresh }) => {
    useConnectionStore.setState({ baseUrl: target })
    let version = '9.9.0'
    server.use(http.get(`${window.location.origin}/health`, () => ok({ status: 'ok', version })))
    updateFlow(() =>
      ok(state({ state: 'succeeded', stage: 'done', finishedAt: 102, healthVersion: '9.9.1' })),
    )
    const { qc } = mountSection({ observeHealth: true })
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    const healthKey = queryKeys.panelHealth()
    await waitFor(() => expect(qc.getQueryData(healthKey)).toBe('9.9.0'))

    version = '9.9.1'
    await clickUpdate()
    expect(await screen.findByText('已更新到 v9.9.1')).toBeInTheDocument()
    const healthFilter = expect.objectContaining({ queryKey: healthKey })
    if (refresh) {
      expect(invalidate).toHaveBeenCalledWith(healthFilter)
      await waitFor(() => expect(qc.getQueryData(healthKey)).toBe('9.9.1'))
    } else {
      expect(invalidate).not.toHaveBeenCalledWith(healthFilter)
      expect(qc.getQueryState(healthKey)).toMatchObject({ data: '9.9.0', fetchStatus: 'idle' })
    }
  })

  it('超过十五分钟仍有有效阶段时继续展示进度，不露出停止追踪', async () => {
    const { status } = updateFlow()
    sessionStorage.setItem(
      `mcs-panel-update:${baseUrl}`,
      JSON.stringify({
        operationId,
        targetTag,
        startConfirmed: true,
        startedAt: Date.now() - 16 * 60_000,
      }),
    )
    const qc = renderSection()
    const key = queryKeys.panelUpdateStatus(baseUrl, operationId)
    await waitFor(() => expect(qc.getQueryState(key)?.status).toBe('success'))
    expect(status).toHaveBeenCalledWith(updateStatusUrl)
    expect(screen.getByText('正在安装候选依赖')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '停止追踪' })).not.toBeInTheDocument()
  })

  it('长时间没收到结果仍可查询，停止追踪才丢弃回执', async () => {
    let reply = () => ok({ available: false, operationId })
    updateFlow(() => reply())
    const receiptKey = `mcs-panel-update:${baseUrl}`
    sessionStorage.setItem(
      receiptKey,
      JSON.stringify({
        operationId,
        targetTag,
        startConfirmed: true,
        startedAt: Date.now() - 16 * 60_000,
      }),
    )
    const user = userEvent.setup()
    const view = mountSection()
    expect(await screen.findByText('尚未确认更新结果')).toBeInTheDocument()
    expect(sessionStorage.getItem(receiptKey)).not.toBeNull()
    expect(screen.queryByRole('button', { name: '重新检查版本' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '停止追踪' }))
    expect(await screen.findByRole('button', { name: '立即更新' })).toBeEnabled()
    expect(sessionStorage.getItem(receiptKey)).toBeNull()
    view.unmount()

    sessionStorage.setItem(
      receiptKey,
      JSON.stringify({
        operationId,
        targetTag,
        startConfirmed: true,
        startedAt: Date.now() - 16 * 60_000,
      }),
    )
    renderSection()
    reply = () =>
      ok(state({ state: 'succeeded', stage: 'done', finishedAt: 102, healthVersion: '9.9.1' }))
    await user.click(screen.getByRole('button', { name: '重新查询' }))
    expect(await screen.findByText('已更新到 v9.9.1')).toBeInTheDocument()
  })

  it.each([
    ['其它操作', { operationId: otherOperationId, healthVersion: '9.9.1' }],
    ['其它版本', { healthVersion: '9.9.2' }],
    ['响应来自不同目标', { targetTag: 'v9.9.2', healthVersion: '9.9.2' }],
  ])('不把%s的验收当成本次成功', async (_label, overrides) => {
    updateFlow(() =>
      ok(state({ state: 'succeeded', stage: 'done', finishedAt: 102, ...overrides })),
    )
    const qc = renderSection()
    await clickUpdate()
    const key = queryKeys.panelUpdateStatus(baseUrl, operationId)
    await waitFor(() => expect(qc.getQueryState(key)?.status).toBe('error'))
    expect(screen.getByText('已提交更新请求：v9.9.1')).toBeInTheDocument()
    expect(screen.queryByText(/已更新到/)).not.toBeInTheDocument()
  })

  it('面板恢复后依靠自动轮询读到回退验收', async () => {
    vi.useFakeTimers()
    try {
      let online = false
      const { status } = updateFlow(() =>
        online
          ? ok(
              state({
                state: 'rolled_back',
                stage: 'rollback',
                finishedAt: 102,
                rollbackHealthVersion: '9.8.7',
              }),
            )
          : HttpResponse.error(),
      )
      sessionStorage.setItem(
        `mcs-panel-update:${baseUrl}`,
        JSON.stringify({ operationId, targetTag, startConfirmed: true, startedAt: Date.now() }),
      )
      const qc = renderSection()
      const key = queryKeys.panelUpdateStatus(baseUrl, operationId)
      await act(async () => {
        await vi.waitFor(() => expect(qc.getQueryState(key)?.status).toBe('error'))
      })
      expect(status).toHaveBeenCalledExactlyOnceWith(updateStatusUrl)
      expect(screen.queryByText('更新失败')).not.toBeInTheDocument()

      online = true
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_100)
      })
      expect(status).toHaveBeenNthCalledWith(2, updateStatusUrl)
      expect(screen.getByText('已回退到 v9.8.7')).toBeInTheDocument()
      expect(screen.getByText('旧版本已通过健康检查，可以继续使用。')).toBeInTheDocument()
      expect(screen.queryByText(/已更新到/)).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('明确失败展示原因并允许重新检查', async () => {
    updateFlow(() =>
      ok(state({ state: 'failed', stage: 'verify', finishedAt: 102, error: '代码包摘要不匹配' })),
    )
    renderSection()
    await clickUpdate()
    expect(await screen.findByRole('alert')).toHaveTextContent('更新失败')
    expect(screen.getByText('代码包摘要不匹配')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新检查版本' })).toBeEnabled()
  })

  it('提交被拒绝时显示服务端原因，按钮不会一直禁用', async () => {
    updateFlow()
    server.use(
      http.post('*/api/v1/panel/update', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 50000,
            message: '面板没有自更新的权限',
            timestamp: new Date().toISOString(),
          },
          { status: 500 },
        ),
      ),
    )
    renderSection()
    await clickUpdate()
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        '未确认更新请求已受理',
        expect.objectContaining({ description: '面板没有自更新的权限' }),
      ),
    )
    expect(screen.getByRole('button', { name: '立即更新' })).toBeEnabled()
  })
})
