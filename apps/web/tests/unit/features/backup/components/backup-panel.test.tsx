/**
 * BackupPanel 测试：
 * - 无服务器空态 / 上次备份行（含无 completed 兜底）/ 列表行渲染（failed 徽章、tone 类抽查）
 * - 恢复确认与 toast / failed 行恢复禁用 / 任一行 restoring → 全列表恢复禁用
 * - 删除确认与 toast / 进行中（creating）行删除禁用
 * - 立即备份在途禁用 + 成功/失败 toast / 空态引导与「配置定时备份」跳转 /tasks
 * - 下载：completed 可下载（文件名含时间戳）→ a[download] 触发 + toast；
 *   failed 禁用 + title 提示；下载中行级转圈禁用；失败错误 toast
 * mock 数据为结构占位（mockBackups 虚构内容），严禁真实服务器信息
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, beforeAll, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { queryKeys } from '@/api/queries'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { handlers, restoreMock, mockBackups, mockInstanceStatus } from '@tests/support/handlers'
import { useConnectionStore } from '@/stores/connection'
import { applyBackupProgress, clearBackupProgress } from '@/stores/backup-progress'
import { formatBackupDate, formatBackupSize } from '@/lib/mc-backup'
import type { BackupItem } from '@/api/types'
import { BackupPanel, buildBackupDownloadName } from '@/features/backup/components/backup-panel'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

/** 测试注入用统一响应信封（结构占位） */
function okEnvelope<T>(data: T) {
  return HttpResponse.json({
    status: 'ok',
    code: 0,
    message: 'Success',
    data,
    timestamp: new Date().toISOString(),
  })
}

function renderPanel(instanceId = 'demo') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter(
    [
      {
        path: '/backups',
        element: (
          <QueryClientProvider client={qc}>
            <TooltipProvider>
              <BackupPanel instanceId={instanceId} />
              <Toaster />
            </TooltipProvider>
          </QueryClientProvider>
        ),
      },
      { path: '/tasks', element: <div>定时任务页</div> },
    ],
    { initialEntries: ['/backups'] },
  )
  render(<RouterProvider router={router} />)
  // 返回 queryClient 供用例等待「数据真正落地」（只断挂载首帧的话任何响应都能蒙对）
  return qc
}

beforeEach(() => {
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'test-key', status: 'ready' })
  server.use(
    http.get('*/api/v1/instances/demo', () =>
      okEnvelope({ ...mockInstanceStatus, isRunning: false, startupState: 'stopped' }),
    ),
  )
  restoreMock.instanceName = null
  restoreMock.calls = 0
  restoreMock.bodies = []
})

describe('BackupPanel 空态', () => {
  /* 无服务器空态不归本面板：页面在 instanceId 为空时直接渲染 InstanceRequiredState，
     面板的 instanceId 已是非空类型，故这里只剩「有服务器但列表为空」一态 */
  it('列表为空：引导文案 +「配置定时备份」跳转 /tasks', async () => {
    const user = userEvent.setup()
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope([])))
    renderPanel()
    expect(await screen.findByText('点击“立即备份”或配置定时备份任务')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '配置定时备份' }))
    expect(await screen.findByText('定时任务页')).toBeInTheDocument()
  })
})

describe('BackupPanel 上次备份与列表渲染', () => {
  it('区块标题 + 快照机制说明（收进信息入口）+ 上次备份行（最近一条 completed：日期 · 大小）', async () => {
    const user = userEvent.setup()
    renderPanel()
    // 区块标题：页面级「备份」由 PageHeader 承担，面板内只标这一块
    expect(await screen.findByText('备份列表')).toBeInTheDocument()
    // 机制说明不常驻：正文只在点开信息入口后进入可访问性树
    expect(
      screen.queryByText(
        '每份快照都可独立恢复。支持增量复制时会复用未修改的文件，超出保留策略的快照会被自动清理。',
      ),
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '快照备份说明' }))
    expect(await screen.findByRole('dialog', { name: '快照备份说明' })).toHaveTextContent(
      '每份快照都可独立恢复。支持增量复制时会复用未修改的文件，超出保留策略的快照会被自动清理。',
    )
    // 等待列表数据加载完成（标题为静态文案，先于数据渲染）
    await screen.findByText('手动备份')
    const completed = mockBackups.find((b) => b.status === 'completed')!
    const expected = `上次备份：${formatBackupDate(completed.createdAt)} · ${formatBackupSize(completed.size)}`
    expect(screen.getByText(expected)).toBeInTheDocument()
  })

  it('有记录但没有就绪的快照时，不声称从未创建', async () => {
    const withoutCompleted = mockBackups.filter((b) => b.status !== 'completed')
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(withoutCompleted)))
    renderPanel()
    expect(await screen.findByText('暂无已就绪的备份')).toBeInTheDocument()
  })

  it('加载和失败不显示空摘要，重试成功后才允许创建备份', async () => {
    const user = userEvent.setup()
    server.use(
      http.get('*/api/v1/instances/:id/backups', () => new HttpResponse(null, { status: 503 })),
    )
    renderPanel()
    expect(screen.getByText('正在读取备份列表…')).toBeInTheDocument()
    expect(screen.queryByText('尚未创建备份')).not.toBeInTheDocument()
    expect(await screen.findByText('暂时无法确认上次备份，请重试')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '立即备份' })).toBeDisabled()
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope([])))
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('尚未创建备份')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '立即备份' })).toBeEnabled()
  })

  it('列表行渲染：名称 / 状态徽章 / 时间·大小', async () => {
    renderPanel()
    await screen.findByText('手动备份')
    expect(screen.getByText('失败的备份')).toBeInTheDocument()

    // 状态徽章：completed ×1（已就绪）+ failed ×1（失败）
    expect(screen.getAllByText('已就绪')).toHaveLength(1)
    expect(screen.getByText('失败')).toBeInTheDocument()

    // 时间 · 大小行（completed：日期 · 大小；failed size=0 → 仅日期）
    const completed = mockBackups[0]!
    expect(
      screen.getByText(
        `${formatBackupDate(completed.createdAt)} · ${formatBackupSize(completed.size)}`,
      ),
    ).toBeInTheDocument()
    const failed = mockBackups[1]!
    expect(screen.getByText(formatBackupDate(failed.createdAt))).toBeInTheDocument()

    // 状态徽章 tone token 类抽查（token 纪律：禁硬编码色值）
    const successBadge = screen.getByText('已就绪')
    expect(successBadge.className).toContain('bg-mcs-success-bg-subtle')
    expect(successBadge.className).toContain('text-mcs-success-fg')
    expect(successBadge.className).toContain('border-mcs-success-border')
    const errorBadge = screen.getByText('失败')
    expect(errorBadge.className).toContain('bg-mcs-error-bg-subtle')
    expect(errorBadge.className).toContain('text-mcs-error-fg')
  })
})

describe('BackupPanel 恢复', () => {
  it('运行时确认串正确仍须停服，停机回执和状态刷新后才放行', async () => {
    const user = userEvent.setup()
    let running = true
    server.use(
      http.get('*/api/v1/instances/demo', () =>
        okEnvelope({
          ...mockInstanceStatus,
          isRunning: running,
          startupState: running ? 'ready' : 'stopped',
        }),
      ),
      http.post('*/api/v1/instances/demo/stop', () => {
        running = false
        return okEnvelope({ stopped: true })
      }),
    )
    renderPanel()
    await user.click(await screen.findByRole('button', { name: '手动备份 恢复 #11' }))
    await user.type(await screen.findByLabelText(/输入服务器名/), '演示服务器')
    const confirm = screen.getByRole('button', { name: '恢复到「手动备份」' })
    expect(confirm).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '停止服务器' }))
    await waitFor(() => expect(confirm).toBeEnabled())
    expect(restoreMock.calls).toBe(0)
  })

  it('创建中即使在折叠行也阻止已打开的恢复确认', async () => {
    const user = userEvent.setup()
    const client = renderPanel()
    await user.click(await screen.findByRole('button', { name: '手动备份 恢复 #11' }))
    await user.type(await screen.findByLabelText(/输入服务器名/), '演示服务器')
    const confirm = screen.getByRole('button', { name: '恢复到「手动备份」' })
    expect(confirm).toBeEnabled()
    act(() => {
      client.setQueryData(queryKeys.backups('demo'), [
        mockBackups[0],
        ...Array.from({ length: 10 }, (_, i) => ({
          ...mockBackups[0],
          id: 30 + i,
          status: i === 9 ? 'creating' : 'completed',
        })),
      ])
    })
    await screen.findByTestId('backup-progress')
    expect(confirm).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent('备份中')
  })

  it('恢复危险确认（标题/影响说明/服务器名输入）：不匹配禁用 → 输入匹配 → 确认 → 成功 toast', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '手动备份 恢复 #11' }))
    // 红色警示标题 + 影响说明
    expect(screen.getByText('恢复备份（危险操作）')).toBeInTheDocument()
    expect(
      screen.getByText(
        /整份恢复会覆盖世界、插件、模组、配置和白名单等数据。快照后的更改将丢失，此操作不可撤销/,
      ),
    ).toBeInTheDocument()
    // 输入不匹配 → 确认禁用
    const confirmBtn = screen.getByRole('button', { name: '恢复到「手动备份」' })
    expect(confirmBtn).toBeDisabled()
    await user.type(screen.getByLabelText(/输入服务器名/), '错误服务器名')
    expect(confirmBtn).toBeDisabled()
    // 输入匹配服务器名（mock handlers 服务器名「演示服务器」）→ 启用
    await user.clear(screen.getByLabelText(/输入服务器名/))
    await user.type(screen.getByLabelText(/输入服务器名/), '演示服务器')
    expect(confirmBtn).toBeEnabled()
    await user.click(confirmBtn)
    expect(await screen.findByText('恢复已开始，完成后请启动服务器生效')).toBeInTheDocument()
    // 显式断言请求体带确认串（服务端强制校验；只靠 mock 守卫则前端漏带时断言不承重）
    expect(restoreMock.bodies[0]).toEqual({ confirmName: '演示服务器' })
  })

  it('备份名为空（服务端允许）：按钮退到备份 id，不出现「恢复到「」」', async () => {
    const unnamed: BackupItem[] = [{ ...mockBackups[0]!, id: 31, name: '' }]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(unnamed)))
    const user = userEvent.setup()
    renderPanel()
    // 空名称行退回显示名和编号，操作入口也点名编号。
    await screen.findByRole('group', { name: '未命名备份 #31' })
    await user.click(screen.getByRole('button', { name: '未命名备份 恢复 #31' }))
    expect(screen.getByRole('button', { name: '恢复到「#31」' })).toBeInTheDocument()
    // 反向断言：空名不得渲染成一对空引号
    expect(screen.queryByRole('button', { name: '恢复到「」' })).not.toBeInTheDocument()
  })

  // 浏览器自动翻译会改写 label 与 placeholder：译后的字面与服务端按服务器名 trim 全等
  // 比对的确认串不匹配，恢复按钮会一直禁用
  it('确认串所在子树整体不可翻译（translate="no" + notranslate 覆盖 label 与输入框）', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '手动备份 恢复 #11' }))

    const input = screen.getByLabelText(/输入服务器名/)
    const label = screen.getByText('输入服务器名「演示服务器」以确认')
    for (const node of [input, label]) {
      const guard = node.closest('[translate="no"]')
      expect(guard).not.toBeNull()
      expect(guard).toHaveClass('notranslate')
    }
    expect(input.closest('[translate="no"]')).toBe(label.closest('[translate="no"]'))
    // 不得用 lang="zxx" 冒充：那会把中文标成「无语言内容」，屏幕阅读器丢掉中文发音规则
    expect(input.closest('[lang]')).toBeNull()
    // 按钮点名备份对象：同服务器多条快照时，通用动词读不出回滚到哪一条
    expect(screen.getByRole('button', { name: '恢复到「手动备份」' })).toBeInTheDocument()
  })

  it('无名称服务器：确认目标退到备份名（服务器名确认会空转），标签与请求体同步', async () => {
    // 面板的服务器名来自服务器列表：空名服务器（升级前旧值）要连列表一起换
    server.use(
      http.get('*/api/v1/instances', () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: [{ id: 'demo', name: '', isRunning: true, playerCount: 0 }],
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    restoreMock.instanceName = ''
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '手动备份 恢复 #11' }))

    // 服务器没有名称 → 确认目标换成备份名，空输入不再构成确认
    expect(screen.getByText('输入备份名「手动备份」以确认')).toBeInTheDocument()
    const confirmBtn = screen.getByRole('button', { name: '恢复到「手动备份」' })
    expect(confirmBtn).toBeDisabled()

    await user.type(screen.getByLabelText(/输入备份名/), '手动备份')
    expect(confirmBtn).toBeEnabled()
    await user.click(confirmBtn)

    expect(await screen.findByText('恢复已开始，完成后请启动服务器生效')).toBeInTheDocument()
    expect(restoreMock.bodies[0]).toEqual({ confirmName: '手动备份' })
  })

  it('failed 备份：恢复按钮禁用，completed 可恢复', async () => {
    renderPanel()
    await screen.findByText('手动备份')
    expect(screen.getByRole('button', { name: '失败的备份 恢复 #9' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '手动备份 恢复 #11' })).toBeEnabled()
  })

  // 升级前库里可能存着带首尾空白的服务器名：两侧都归一化才可能确认得上。
  // 服务端按 trim 后全等比对（见 POST /backups/:id/restore），前端按原样比对会让
  // 按钮永久禁用（有备份却恢复不了）
  it('服务器名带尾空格（升级前旧值）：输入界面所见名字即可确认恢复', async () => {
    server.use(
      http.get('*/api/v1/instances', () =>
        okEnvelope([{ id: 'demo', name: '演示服务器 ', isRunning: true, playerCount: 0 }]),
      ),
    )
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '手动备份 恢复 #11' }))

    const confirmBtn = screen.getByRole('button', { name: '恢复到「手动备份」' })
    expect(confirmBtn).toBeDisabled()
    await user.type(screen.getByLabelText(/输入服务器名/), '演示服务器')

    expect(confirmBtn).toBeEnabled()
    await user.click(confirmBtn)
    expect(await screen.findByText('恢复已开始，完成后请启动服务器生效')).toBeInTheDocument()
  })

  it('任一行 restoring → 全列表恢复按钮禁用（含其余 completed 行）', async () => {
    const restoringList: BackupItem[] = [
      { ...mockBackups[0]!, id: 20, status: 'restoring', name: '恢复中的备份' },
      { ...mockBackups[0]!, id: 21, status: 'completed', name: '可恢复的备份' },
    ]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(restoringList)))
    renderPanel()
    await screen.findByText('恢复中的备份')
    // 状态徽章「恢复中」
    expect(screen.getByText('恢复中')).toBeInTheDocument()
    // 恢复中行本身 + 其余 completed 行恢复全部禁用
    expect(screen.getByRole('button', { name: '恢复中的备份 恢复 #20' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '可恢复的备份 恢复 #21' })).toBeDisabled()
    // 进行中行显示取消入口（替代禁用的删除）；completed 行删除可用
    expect(screen.getByRole('button', { name: '恢复中的备份 取消 #20' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '恢复中的备份 删除 #20' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '可恢复的备份 删除 #21' })).toBeEnabled()
  })
})

describe('BackupPanel 取消与进度', () => {
  it('列表有进行中行：显示进度区（无 WS 推送时转圈不确定态）+ 取消按钮', async () => {
    const creatingList: BackupItem[] = [
      { ...mockBackups[0]!, id: 30, status: 'creating', name: '创建中的备份' },
    ]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(creatingList)))
    renderPanel()
    await screen.findByText('创建中的备份')
    const zone = screen.getByTestId('backup-progress')
    expect(zone).toBeInTheDocument()
    expect(screen.getByText('取消操作')).toBeEnabled()
    // 无 WS 推送：不确定态（文案「备份中…」），无 role=progressbar
    expect(screen.getByText('备份中…')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  })

  it('WS 进度推送后进度条呈现百分比（store → 面板联动）', async () => {
    const creatingList: BackupItem[] = [
      { ...mockBackups[0]!, id: 30, status: 'creating', name: '创建中的备份' },
    ]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(creatingList)))
    applyBackupProgress('demo', 'create', 30, 62.4)
    renderPanel()
    await screen.findByText('创建中的备份')
    const bar = screen.getByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '62')
    expect(screen.getByText('62%')).toBeInTheDocument()
    // store 是全局的：用例结束清理防串场
    clearBackupProgress('demo')
  })

  it('取消命中 40904（操作刚结束的良性竞态）→ 提示「已结束」而非报取消失败', async () => {
    const user = userEvent.setup()
    server.use(
      http.post('*/api/v1/instances/:id/backups/cancel', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40904,
            message: 'No active backup operation',
            data: null,
            timestamp: new Date().toISOString(),
          },
          { status: 409 },
        ),
      ),
    )
    const creatingList: BackupItem[] = [
      { ...mockBackups[0]!, id: 30, status: 'creating', name: '创建中的备份' },
    ]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(creatingList)))
    renderPanel()
    await screen.findByText('创建中的备份')
    await user.click(screen.getByText('取消操作'))
    expect(await screen.findByText('该操作已结束')).toBeInTheDocument()
    expect(screen.queryByText(/取消失败/)).not.toBeInTheDocument()
  })

  it('点击取消 → 调用 cancel 端点并失效列表', async () => {
    const user = userEvent.setup()
    let cancelCalls = 0
    server.use(
      http.post('*/api/v1/instances/:id/backups/cancel', () => {
        cancelCalls += 1
        return okEnvelope({ kind: 'create', backupId: 30 })
      }),
    )
    const creatingList: BackupItem[] = [
      { ...mockBackups[0]!, id: 30, status: 'creating', name: '创建中的备份' },
    ]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(creatingList)))
    renderPanel()
    await screen.findByText('创建中的备份')
    await user.click(screen.getByText('取消操作'))
    await waitFor(() => expect(cancelCalls).toBe(1))
  })
})

describe('BackupPanel 删除', () => {
  it('失败备份：取消不发送，确认只删除所选失败记录', async () => {
    const user = userEvent.setup()
    const removed: string[] = []
    server.use(
      http.delete('*/api/v1/backups/:id', ({ params }) => {
        removed.push(String(params.id))
        return okEnvelope(null)
      }),
    )
    renderPanel()
    const trigger = await screen.findByRole('button', { name: '失败的备份 删除 #9' })
    await user.click(trigger)
    const dialog = within(screen.getByRole('dialog', { name: '删除备份 #9？' }))
    expect(dialog.getByText('失败')).toBeInTheDocument()
    await user.click(dialog.getByRole('button', { name: '取消' }))
    expect(removed).toEqual([])
    await user.click(trigger)
    const confirm = screen.getByRole('button', { name: '删除备份 #9' })
    expect(confirm).toBeEnabled()
    await user.click(confirm)
    await waitFor(() => expect(removed).toEqual(['9']))
    expect(await screen.findByText('已删除备份 #9')).toBeInTheDocument()
  })

  it('删除前复核服务器上的记录，轮询间隙即使只换了存档也不发送删除', async () => {
    const user = userEvent.setup()
    let target = mockBackups[0]!
    const removed: string[] = []
    server.use(
      http.get('*/api/v1/instances/:id/backups', () => okEnvelope([target])),
      http.delete('*/api/v1/backups/:id', ({ params }) => {
        removed.push(String(params.id))
        return okEnvelope(null)
      }),
    )
    renderPanel()
    await user.click(await screen.findByRole('button', { name: '手动备份 删除 #11' }))
    target = { ...target, worldName: 'other' }
    await user.click(screen.getByRole('button', { name: '删除备份 #11' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(removed).toEqual([])
    expect(await screen.findByText(/备份已变化，请重新核对/)).toBeInTheDocument()
  })

  it('同名、同一分钟的备份：核对服务器、编号、时间和大小，按所选编号删除', async () => {
    const user = userEvent.setup()
    const target = { ...mockBackups[0]!, id: 72, size: 1024 }
    const removed: string[] = []
    server.use(
      http.get('*/api/v1/instances/:id/backups', () => okEnvelope([mockBackups[0], target])),
      http.delete('*/api/v1/backups/:id', ({ params }) => {
        removed.push(String(params.id))
        return okEnvelope(null)
      }),
    )
    renderPanel()
    const row = await screen.findByRole('group', { name: '手动备份 #72' })
    expect(within(row).getByText('#72')).toBeInTheDocument()
    await user.click(within(row).getByRole('button', { name: '手动备份 删除 #72' }))
    const dialog = within(screen.getByRole('dialog', { name: '删除备份 #72？' }))
    expect(dialog.getByText('手动备份 #72')).toBeInTheDocument()
    expect(await dialog.findByText('服务器：演示服务器')).toBeInTheDocument()
    expect(dialog.getByText('实例 ID：demo')).toBeInTheDocument()
    expect(dialog.getByText(`${formatBackupDate(target.createdAt)} · 1.0 KB`)).toBeInTheDocument()
    expect(dialog.getByText('此操作不可撤销')).toBeInTheDocument()
    expect(removed).toEqual([])
    await user.click(dialog.getByRole('button', { name: '删除备份 #72' }))
    expect(await screen.findByText('已删除备份 #72')).toBeInTheDocument()
    expect(removed).toEqual(['72'])
  })

  it('确认期间刷新列表中的同 ID 记录变化时保留原确认信息并阻止恢复', async () => {
    const user = userEvent.setup()
    let currentList = [mockBackups[0]!]
    const restoreCalls: string[] = []
    server.use(
      http.get('*/api/v1/instances/:id/backups', () => okEnvelope(currentList)),
      http.post('*/api/v1/backups/:id/restore', ({ params }) => {
        restoreCalls.push(String(params.id))
        return okEnvelope({ restored: true })
      }),
    )
    const client = renderPanel()
    await screen.findByRole('button', { name: '手动备份 恢复 #11' })
    await user.click(screen.getByRole('button', { name: '手动备份 恢复 #11' }))
    const dialog = within(screen.getByRole('dialog', { name: '恢复备份（危险操作）' }))
    expect(dialog.getByText('实例 ID：demo')).toBeInTheDocument()
    const confirm = dialog.getByRole('button', { name: '恢复到「手动备份」' })
    await user.type(dialog.getByLabelText(/输入服务器名/), '演示服务器')
    expect(confirm).toBeEnabled()

    currentList = [{ ...mockBackups[0]!, name: '替换的备份', size: 1024 }]
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.backups('demo') })
    })

    expect(dialog.getByText('实例 ID：demo')).toBeInTheDocument()
    expect(confirm).toBeDisabled()
    await user.click(confirm)
    expect(restoreCalls).toEqual([])
  })

  it('确认期间刷新失败，缓存记录不可继续删除', async () => {
    const user = userEvent.setup()
    const client = renderPanel()
    await user.click(await screen.findByRole('button', { name: '手动备份 删除 #11' }))
    server.use(
      http.get('*/api/v1/instances/:id/backups', () => new HttpResponse(null, { status: 503 })),
    )
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.backups('demo') })
    })
    expect(await screen.findByText(/无法确认最新备份/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '删除备份 #11' })).toBeDisabled()
  })

  it('确认期间同 ID 记录的名称或大小变化时，冻结旧身份并禁止删除', async () => {
    const user = userEvent.setup()
    let currentList = [mockBackups[0]!]
    let deleteCalls = 0
    const client = renderPanel()
    server.use(
      http.get('*/api/v1/instances/:id/backups', () => okEnvelope(currentList)),
      http.delete('*/api/v1/backups/:id', () => {
        deleteCalls += 1
        return okEnvelope(null)
      }),
    )
    await user.click(await screen.findByRole('button', { name: '手动备份 删除 #11' }))
    const dialog = within(screen.getByRole('dialog', { name: '删除备份 #11？' }))
    expect(dialog.getByText('手动备份 #11')).toBeInTheDocument()

    currentList = [{ ...mockBackups[0]!, name: '替换的备份', size: 1024 }]
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.backups('demo') })
    })

    expect(dialog.getByText('手动备份 #11')).toBeInTheDocument()
    expect(
      dialog.getByText(`${formatBackupDate(mockBackups[0]!.createdAt)} · 500.0 MB`),
    ).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: '删除备份 #11' })).toBeDisabled()
    expect(deleteCalls).toBe(0)
  })

  it('进行中（creating）行：删除按钮禁用 + 状态徽章「备份中」', async () => {
    const creatingList: BackupItem[] = [
      { ...mockBackups[0]!, id: 30, status: 'creating', name: '创建中的备份' },
    ]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(creatingList)))
    renderPanel()
    await screen.findByText('创建中的备份')
    expect(screen.getByText('备份中')).toBeInTheDocument()
    // 进行中行：删除入口被取消替代；恢复仍禁用
    expect(screen.getByRole('button', { name: '创建中的备份 取消 #30' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '创建中的备份 删除 #30' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '创建中的备份 恢复 #30' })).toBeDisabled()
  })

  it('挂载来的归档条目：删除确认按「连带删除原归档快照」如实告知（不写通用不可逆提示）', async () => {
    const user = userEvent.setup()
    const mountedList: BackupItem[] = [
      {
        ...mockBackups[0]!,
        id: 31,
        name: '归档快照',
        sourceArchiveId: 'paper-1a2b3c4d',
      },
    ]
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(mountedList)))
    renderPanel()
    await screen.findByText('归档快照')
    await user.click(screen.getByRole('button', { name: '归档快照 删除 #31' }))

    // 挂载不复制磁盘内容 ⇒ 该快照只有这一份：删除的后果必须写清
    expect(
      screen.getByText(
        '此条目挂载自归档 paper-1a2b3c4d：删除会一并删除磁盘上的原归档快照（不复制，没有第二份副本）',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText('此操作不可撤销')).not.toBeInTheDocument()
  })
})

describe('BackupPanel 立即备份', () => {
  it('在途：按钮禁用 + 文案「备份中...」；完成后成功 toast', async () => {
    const user = userEvent.setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.post('*/api/v1/instances/:id/backups', async () => {
        await gate
        return okEnvelope({ ...mockBackups[0]!, id: 40, status: 'creating' })
      }),
    )
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '立即备份' }))
    // 在途：禁用 + 备份中...（gate 未放行，状态稳定可断言）
    await waitFor(() => {
      const inFlight = screen.getByRole('button', { name: '备份中...' })
      expect(inFlight).toBeDisabled()
    })
    release()
    expect(await screen.findByText('备份任务已启动')).toBeInTheDocument()
  })

  it('创建失败 → 错误 toast（错误码 40901 本地化映射）', async () => {
    const user = userEvent.setup()
    server.use(
      http.post('*/api/v1/instances/:id/backups', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40901,
            message: 'backup in progress',
            details: null,
            timestamp: new Date().toISOString(),
          },
          { status: 409 },
        ),
      ),
    )
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '立即备份' }))
    expect(await screen.findByText('操作失败：已有备份任务进行中')).toBeInTheDocument()
  })
})

describe('BackupPanel 列表截断与展开', () => {
  /** 生成 12 条虚构备份（超出 10 条截断阈值） */
  function makeManyBackups(count: number): BackupItem[] {
    return Array.from({ length: count }, (_, i) => ({
      ...mockBackups[0]!,
      id: 100 + i,
      name: `批量备份 ${String(i + 1).padStart(2, '0')}`,
      createdAt: new Date(Date.now() - i * 86_400_000).toISOString(),
    }))
  }

  it('不超过 10 条：显示总数但不显示展开按钮', async () => {
    const few = makeManyBackups(5)
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(few)))
    renderPanel()
    await screen.findByText('批量备份 01')
    expect(screen.queryByText(/显示全部/)).not.toBeInTheDocument()
    // 总数始终显示
    expect(screen.getByText('共 5 条备份')).toBeInTheDocument()
  })

  it('超过 10 条：显示「共 N 条备份，已显示 10 条」+「显示全部」按钮', async () => {
    const many = makeManyBackups(12)
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(many)))
    renderPanel()
    await screen.findByText('批量备份 01')
    // 截断提示
    expect(screen.getByText(/共 12 条备份，已显示 10 条/)).toBeInTheDocument()
    const expandBtn = screen.getByRole('button', { name: '显示全部' })
    expect(expandBtn).toBeInTheDocument()
    // 默认只渲染 10 条
    expect(screen.queryByText('批量备份 11')).not.toBeInTheDocument()
  })

  it('点击「显示全部」→ 展开全部 → 提示变为「共 N 条备份」+「收起」按钮', async () => {
    const user = userEvent.setup()
    const many = makeManyBackups(12)
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(many)))
    renderPanel()
    await screen.findByText('批量备份 01')
    // 展开
    await user.click(screen.getByRole('button', { name: '显示全部' }))
    // 全部 12 条可见
    expect(screen.getByText('批量备份 12')).toBeInTheDocument()
    // 提示文案变更
    expect(screen.getByText(/共 12 条备份/)).toBeInTheDocument()
    expect(screen.queryByText(/已显示 10 条/)).not.toBeInTheDocument()
    // 收起按钮
    expect(screen.getByRole('button', { name: '收起' })).toBeInTheDocument()
  })

  it('展开后点击「收起」→ 恢复截断显示', async () => {
    const user = userEvent.setup()
    const many = makeManyBackups(12)
    server.use(http.get('*/api/v1/instances/:id/backups', () => okEnvelope(many)))
    renderPanel()
    await screen.findByText('批量备份 01')
    // 展开
    await user.click(screen.getByRole('button', { name: '显示全部' }))
    expect(screen.getByText('批量备份 12')).toBeInTheDocument()
    // 收起
    await user.click(screen.getByRole('button', { name: '收起' }))
    expect(screen.queryByText('批量备份 11')).not.toBeInTheDocument()
    expect(screen.getByText(/共 12 条备份，已显示 10 条/)).toBeInTheDocument()
  })
})

describe('BackupPanel 下载', () => {
  /** jsdom 无真实下载：捕获 a[download] click 时的文件名 */
  let downloads: string[]

  beforeEach(() => {
    downloads = []
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-download')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('completed 行可下载：点击 → a[download] 触发（文件名含时间戳）+ ObjectURL 用后即 revoke + 成功 toast', async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '手动备份 下载 #11' }))
    expect(await screen.findByText('备份已开始下载')).toBeInTheDocument()
    expect(downloads).toHaveLength(1)
    expect(downloads[0]).toBe(buildBackupDownloadName(mockBackups[0]!))
    // 文件名含备份创建时间戳（紧凑 yyyyMMdd-HHmm）+ tar.gz 扩展名
    expect(downloads[0]).toMatch(/_\d{8}-\d{4}\.tar\.gz$/)
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1)
  })

  it('failed 行下载禁用 + title 提示；completed 可用', async () => {
    renderPanel()
    await screen.findByText('手动备份')
    const failedBtn = screen.getByRole('button', { name: '失败的备份 下载 #9' })
    expect(failedBtn).toBeDisabled()
    expect(failedBtn).toHaveAttribute('title', '仅已就绪的备份可下载')
    expect(screen.getByRole('button', { name: '手动备份 下载 #11' })).toBeEnabled()
  })

  it('下载中：按钮转圈禁用（title=正在下载...）→ 完成后恢复 + 成功 toast', async () => {
    const user = userEvent.setup()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.use(
      http.get('*/api/v1/backups/:id/download', async () => {
        await gate
        return new HttpResponse(new Uint8Array([0x1f, 0x8b]), {
          status: 200,
          headers: { 'Content-Type': 'application/gzip' },
        })
      }),
    )
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '手动备份 下载 #11' }))
    // 在途：禁用 + 转圈图标（gate 未放行，状态稳定可断言）
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: '手动备份 下载 #11' })
      expect(btn).toBeDisabled()
      expect(btn.querySelector('.animate-spin')).not.toBeNull()
    })
    release()
    expect(await screen.findByText('备份已开始下载')).toBeInTheDocument()
    // 完成后按钮恢复可用
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '手动备份 下载 #11' })).toBeEnabled()
    })
  })

  it('下载失败 → 错误 toast（40000 前端本地化文案）', async () => {
    const user = userEvent.setup()
    server.use(
      http.get('*/api/v1/backups/:id/download', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40000,
            message: 'Validation failed',
            details: null,
            timestamp: new Date().toISOString(),
          },
          { status: 400 },
        ),
      ),
    )
    renderPanel()
    await screen.findByText('手动备份')
    await user.click(screen.getByRole('button', { name: '手动备份 下载 #11' }))
    expect(await screen.findByText('下载失败：请求参数校验失败')).toBeInTheDocument()
    // 失败不触发浏览器下载
    expect(downloads).toHaveLength(0)
  })

  it('buildBackupDownloadName：非法 createdAt 不抛错（无时间戳后缀）', () => {
    expect(buildBackupDownloadName({ name: '坏时间备份', createdAt: 'not-a-date' })).toBe(
      '坏时间备份.tar.gz',
    )
  })
})

/**
 * 归档快照挂载：
 * 卸载服务器会保留快照目录但删掉备份表记录——这些「磁盘上有、索引里没有」的快照
 * 若不在 UI 暴露就完全不可见。本组锁定：有可挂载项才出区块、挂载走二次确认、成功后据实提示、
 * 空清单不出区块（不显示一个永远空的入口）。
 */
