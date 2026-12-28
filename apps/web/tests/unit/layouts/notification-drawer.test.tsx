/**
 * NotificationDrawer（服务端收件箱薄展示层）测试
 * - REST 列表渲染 / 已读标记 / 服务器跳转 / 水位标读 / 翻页 / 空态 / 错误态 / 只读
 * - 世界格式升级进度挂在对应事实行上
 * - 类型 → 语义档映射保持完整
 * 数据均为虚构（inst-1/Steve），无真实凭据
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import type { NotificationItem } from '@mc-commander/schemas'
import { handlers } from '@tests/support/handlers'
import { useConnectionStore } from '@/stores/connection'
import { useAuthStore } from '@/stores/auth'
import { useWorldUpgradeProgressStore } from '@/stores/world-upgrade-progress'
import { useServerStore } from '@/stores/server'
import { NotificationDrawer, NOTIFICATION_TONE } from '@/layouts/notification-drawer'

const navigateMock = vi.fn()
vi.mock('react-router', () => ({
  useNavigate: () => navigateMock,
}))

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterEach(() => {
  server.resetHandlers()
  vi.restoreAllMocks()
})
afterAll(() => server.close())

function ok<T>(data: T, status = 200) {
  return HttpResponse.json(
    { status: 'ok', code: 0, message: 'Success', data, timestamp: new Date().toISOString() },
    { status },
  )
}

let seq = 0
function makeItem(partial: Partial<NotificationItem> = {}): NotificationItem {
  seq += 1
  return {
    id: seq,
    instanceId: null,
    category: 'ops',
    type: 'serverCrash',
    severity: 'critical',
    title: `通知内容 ${seq}`,
    body: null,
    groupKey: `g-${seq}`,
    remind: true,
    anomaly: true,
    correlationId: null,
    actor: 'system',
    occurredAt: new Date(1_756_900_000_000 + seq).toISOString(),
    createdAt: new Date(1_756_900_000_000 + seq).toISOString(),
    readAt: null,
    ...partial,
  }
}

function mockPage(pages: Array<Record<string, unknown>>) {
  let call = 0
  const normalized = pages.map((page) => ({
    ...page,
    // 契约字段；用例只关心 items 时按未读事实补齐，标读可用性才有正确输入
    unreadRecords:
      page.unreadRecords ??
      (page.items as Array<{ readAt: string | null }>).filter((item) => item.readAt === null)
        .length,
  }))
  server.use(
    http.get('*/api/v1/notifications', () => {
      const page = normalized[Math.min(call, normalized.length - 1)]!
      call += 1
      return ok(page)
    }),
  )
}

function mockRead(responseBody: { updated: number } = { updated: 1 }) {
  const bodies: unknown[] = []
  server.use(
    http.post('*/api/v1/notifications/read', async ({ request }) => {
      bodies.push(await request.json())
      return ok(responseBody)
    }),
  )
  return bodies
}

function mockReadAll(
  responseBody: { updated: number; batch: string } = {
    updated: 2,
    batch: 'batch-1',
  },
) {
  const bodies: unknown[] = []
  server.use(
    http.post('*/api/v1/notifications/read-all', async ({ request }) => {
      bodies.push(await request.json())
      return ok(responseBody)
    }),
  )
  return bodies
}

function renderDrawer() {
  const onOpenChange = vi.fn()
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <NotificationDrawer open onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  )
  return { onOpenChange, qc }
}

beforeEach(() => {
  navigateMock.mockClear()
  seq = 0
  localStorage.clear()
  useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
  useAuthStore.setState({ session: null })
  useWorldUpgradeProgressStore.setState({ progress: {} })
  useServerStore.setState({ socketConnected: true })
})

describe('NotificationDrawer 服务端收件箱', () => {
  it('游戏提醒可从异常视图找到，玩家同名但 UUID 不同不进入详情', async () => {
    const item = makeItem({
      instanceId: 'demo',
      type: 'death',
      category: 'player',
      title: 'Steve 从高处摔落',
      anomaly: false,
      game: { type: 'death', name: 'Steve', uuid: 'first', source: 'log' },
    })
    const queries: Array<string | null> = []
    server.use(
      http.get('*/api/v1/notifications', ({ request }) => {
        const view = new URL(request.url).searchParams.get('view')
        queries.push(view)
        return ok({
          items: view === 'anomaly' ? [] : [item],
          unreadGame: 1,
          unreadAnomaly: 0,
          unreadCount: 1,
          unreadRecords: 1,
          hasMore: false,
        })
      }),
    )
    const requested = vi.fn()
    server.use(
      http.get('*/api/v1/instances/demo/players/Steve/details', () => {
        requested()
        return ok({ name: 'Steve', uuid: 'second' })
      }),
    )
    const { onOpenChange } = renderDrawer()
    await userEvent.click(await screen.findByRole('button', { name: '查看 1 条未读游戏提醒' }))
    const row = await screen.findByText('Steve 从高处摔落')
    expect(queries.at(-1)).toBe('game-unread')
    await userEvent.click(row)
    await waitFor(() => expect(requested).toHaveBeenCalledOnce())
    expect([navigateMock.mock.calls, onOpenChange.mock.calls]).toEqual([[], []])
  })

  it('按 REST 列表渲染标题/正文，服务端未读数进入标题徽标', async () => {
    mockPage([
      {
        items: [
          makeItem({ title: '服务器意外退出', body: '退出码 1' }),
          makeItem({
            type: 'join',
            category: 'player',
            severity: 'info',
            title: 'Steve 加入了游戏',
          }),
        ],
        unreadCount: 2,
        hasMore: false,
      },
    ])
    renderDrawer()

    expect(await screen.findByText('服务器意外退出')).toBeInTheDocument()
    expect(screen.getByText('退出码 1')).toBeInTheDocument()
    expect(screen.getByText('Steve 加入了游戏')).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
  })

  it('带服务器的条目：点击 → 提交标读 + 关抽屉 + focus 深链接', async () => {
    const bodies = mockRead()
    mockPage([
      {
        items: [makeItem({ id: 41, instanceId: 'inst-1', title: '服务器意外退出' })],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    const { onOpenChange } = renderDrawer()

    fireEvent.click(await screen.findByText('服务器意外退出'))

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(navigateMock).toHaveBeenCalledWith('/instances?focus=inst-1')
    await waitFor(() => expect(bodies).toEqual([{ ids: [41] }]))
  })

  it('无跳转目的地的条目：点击只标读，不关抽屉也不跳转', async () => {
    const bodies = mockRead()
    mockPage([
      {
        items: [
          makeItem({
            id: 42,
            type: 'join',
            category: 'player',
            severity: 'info',
            title: 'Steve 加入了游戏',
            anomaly: false,
          }),
        ],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    const { onOpenChange } = renderDrawer()

    fireEvent.click(await screen.findByText('Steve 加入了游戏'))

    await waitFor(() => expect(bodies).toEqual([{ ids: [42] }]))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(navigateMock).not.toHaveBeenCalled()
  })

  it('已读条目点击不再提交标读', async () => {
    const bodies = mockRead()
    mockPage([
      {
        items: [makeItem({ id: 43, title: '旧记录', readAt: new Date().toISOString() })],
        unreadCount: 0,
        hasMore: false,
      },
    ])
    renderDrawer()

    fireEvent.click(await screen.findByText('旧记录'))

    // 给 mutation 一个回合；未发请求才是预期
    await Promise.resolve()
    expect(bodies).toEqual([])
  })

  it('「标记筛选为已读」按提交时快照水位与当前视图提交', async () => {
    const bodies = mockReadAll()
    mockPage([
      {
        items: [makeItem({ id: 50 }), makeItem({ id: 49 })],
        unreadCount: 2,
        hasMore: false,
      },
    ])
    renderDrawer()

    await screen.findByText('通知内容 1')
    await userEvent.click(screen.getByRole('button', { name: /标记筛选为已读/ }))

    await waitFor(() => expect(bodies).toEqual([{ beforeId: 50, view: 'anomaly' }]))
    expect(await screen.findByText(/已将当前筛选中的 2 条记录标为已读/)).toBeInTheDocument()
  })

  it('批量标读可用性跟随当前筛选的未读事实数，而不是全局提醒数', async () => {
    // 当前筛选有未读事故（remind=false）：铃铛为 0 也应当可标读
    mockPage([
      {
        items: [
          makeItem({
            id: 71,
            remind: false,
            anomaly: true,
            title: '普通未读事故',
            readAt: null,
          }),
        ],
        unreadCount: 0,
        unreadRecords: 1,
        hasMore: false,
      },
    ])
    renderDrawer()
    await screen.findByText('普通未读事故')
    expect(screen.getByRole('button', { name: /标记筛选为已读/ })).toBeEnabled()
  })

  it('当前筛选已全读时，即使其他范围还有提醒也不可标读', async () => {
    mockPage([
      {
        items: [makeItem({ id: 72, readAt: new Date().toISOString() })],
        unreadCount: 3,
        unreadRecords: 0,
        hasMore: false,
      },
    ])
    renderDrawer()
    await screen.findByText(/通知内容/)
    expect(screen.getByRole('button', { name: /标记筛选为已读/ })).toBeDisabled()
  })

  it('实时推送断开不影响收件箱：保留已读到的空态并可手动刷新', async () => {
    useServerStore.setState({ socketConnected: false })
    mockPage([
      { items: [], unreadCount: 0, hasMore: false },
      { items: [makeItem({ title: '新的异常' })], unreadCount: 1, hasMore: false },
    ])
    renderDrawer()
    expect(await screen.findByText('当前范围内没有异常记录。')).toBeVisible()
    expect(screen.getByText(/实时推送已断开/)).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '刷新记录' }))
    expect(await screen.findByText('新的异常')).toBeVisible()
  })

  it('外推失败记录直达通道配置，保留发出事件的服务器名称', async () => {
    mockPage([
      {
        items: [
          makeItem({
            type: 'webhookFailed',
            instanceId: 'demo',
            title: '外推失败',
            readAt: new Date().toISOString(),
          }),
        ],
        unreadCount: 0,
        hasMore: false,
      },
    ])
    renderDrawer()
    const row = await screen.findByRole('button', { name: /外推失败.*演示服务器/ })
    expect(row).toHaveTextContent('演示服务器')
    await userEvent.click(row)
    expect(navigateMock).toHaveBeenCalledWith('/settings/notifications/external')
  })

  it('条目可访问名带上归属服务器、时间与正文', async () => {
    mockPage([
      {
        items: [
          makeItem({
            id: 73,
            instanceId: 'demo',
            type: 'backupFailed',
            category: 'ops',
            title: '备份失败',
            body: '磁盘空间不足',
          }),
        ],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    renderDrawer()

    const row = await screen.findByRole('button', { name: /备份失败/ })
    const label = row.getAttribute('aria-label') ?? ''
    expect(label).toContain('演示服务器')
    expect(label).toContain('磁盘空间不足')
    expect(label).toMatch(/\d{2}:\d{2}/)
  })

  it('备份记录入口先切到事实归属的服务器再跳转', async () => {
    const setInstanceId = vi.spyOn(useServerStore.getState(), 'setInstanceId')
    mockPage([
      {
        items: [
          makeItem({
            id: 74,
            instanceId: 'inst-2',
            type: 'backupFailed',
            category: 'ops',
            title: '备份失败',
          }),
        ],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    renderDrawer()

    fireEvent.click(await screen.findByText('备份失败'))
    expect(setInstanceId).toHaveBeenCalledWith('inst-2')
    expect(navigateMock).toHaveBeenCalledWith('/backups')
  })

  it('全部记录按 groupKey + 小时折叠，展开后明细逐条可点', async () => {
    // 以整点为界，前一小时的同类事件必须单列。
    const hour = Date.parse('2026-01-01T05:00:00Z')
    mockPage([
      {
        items: [
          makeItem({
            id: 61,
            type: 'join',
            category: 'player',
            severity: 'info',
            title: 'Steve 加入了游戏',
            groupKey: 'inst-1:player',
            anomaly: false,
            instanceId: 'inst-1',
            occurredAt: new Date(hour + 60_000).toISOString(),
          }),
          makeItem({
            id: 60,
            type: 'join',
            category: 'player',
            severity: 'info',
            title: 'Alex 加入了游戏',
            groupKey: 'inst-1:player',
            anomaly: false,
            instanceId: 'inst-1',
            occurredAt: new Date(hour).toISOString(),
          }),
          makeItem({
            id: 59,
            type: 'join',
            category: 'player',
            severity: 'info',
            title: 'Bob 加入了游戏',
            groupKey: 'inst-1:player',
            anomaly: false,
            instanceId: 'inst-1',
            occurredAt: new Date(hour - 1).toISOString(),
          }),
        ],
        unreadCount: 3,
        hasMore: false,
      },
    ])
    renderDrawer()

    await userEvent.click(screen.getByRole('button', { name: '全部记录' }))
    const group = await screen.findByRole('button', { name: /2 次加入/ })
    expect(screen.getByText('Bob 加入了游戏')).toBeInTheDocument()
    expect(screen.queryByText('Steve 加入了游戏')).not.toBeInTheDocument()

    await userEvent.click(group)
    expect(screen.getByText('Steve 加入了游戏')).toBeInTheDocument()
    expect(screen.getByText('Alex 加入了游戏')).toBeInTheDocument()
  })

  it('撤销批量标读：按服务端返回的批次令牌精确回滚', async () => {
    const bodies: unknown[] = []
    mockPage([
      {
        items: [makeItem({ id: 62 })],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    server.use(
      http.post('*/api/v1/notifications/read-all', () => ok({ updated: 1, batch: 'batch-62' })),
      http.post('*/api/v1/notifications/read-all/undo', async ({ request }) => {
        bodies.push(await request.json())
        return ok({ updated: 1 })
      }),
    )
    renderDrawer()

    await userEvent.click(await screen.findByRole('button', { name: /标记筛选为已读/ }))
    await userEvent.click(await screen.findByRole('button', { name: /撤销/ }))

    await waitFor(() => expect(bodies).toEqual([{ batch: 'batch-62' }]))
    expect(screen.queryByText(/已将当前筛选中的/)).not.toBeInTheDocument()
  })

  it('翻页用 beforeId 游标加载下一页', async () => {
    const urls: string[] = []
    server.use(
      http.get('*/api/v1/notifications', ({ request }) => {
        const url = new URL(request.url)
        urls.push(url.search)
        if (url.searchParams.get('beforeId') === '60') {
          return ok({
            items: [makeItem({ id: 59, title: '第二页记录' })],
            unreadCount: 2,
            hasMore: false,
          })
        }
        return ok({
          items: [makeItem({ id: 60, title: '第一页记录' })],
          unreadCount: 2,
          hasMore: true,
        })
      }),
    )
    renderDrawer()

    await screen.findByText('第一页记录')
    await userEvent.click(screen.getByRole('button', { name: '加载更多' }))

    expect(await screen.findByText('第二页记录')).toBeInTheDocument()
    expect(urls.some((u) => u.includes('beforeId=60'))).toBe(true)
  })

  it('空态按视图区分文案，并提供查看全部记录的出口', async () => {
    renderDrawer()
    expect(await screen.findByText('当前范围内没有异常记录。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看全部记录' })).toBeInTheDocument()
  })

  it('读取失败显示错误与重试入口', async () => {
    let calls = 0
    server.use(
      http.get('*/api/v1/notifications', () => {
        calls += 1
        return calls === 1
          ? HttpResponse.error()
          : ok({ items: [makeItem({ title: '恢复后记录' })], unreadCount: 1, hasMore: false })
      }),
    )
    renderDrawer()

    expect(await screen.findByText(/无法加载通知/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /重试/ }))
    expect(await screen.findByText('恢复后记录')).toBeInTheDocument()
  })

  it('只读凭据（403）显示无权查看，不显示成普通读取失败', async () => {
    server.use(
      http.get('*/api/v1/notifications', () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 40305,
            message: 'Insufficient role',
            timestamp: new Date().toISOString(),
          },
          { status: 403 },
        ),
      ),
    )
    renderDrawer()

    expect(await screen.findByText('当前凭据为只读，无法查看通知记录')).toBeInTheDocument()
    expect(screen.queryByText(/无法加载通知/)).not.toBeInTheDocument()
  })

  it('行的未读态跟 read_at 走（徽标只计提醒，是另一口径）', async () => {
    mockPage([
      {
        items: [
          makeItem({ id: 70, title: '玩家动态', category: 'player', remind: false }),
          makeItem({ id: 71, title: '故障提醒', remind: true }),
        ],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    renderDrawer()

    expect(await screen.findByRole('button', { name: /^未读：玩家动态/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^未读：故障提醒/ })).toBeInTheDocument()
  })
})

describe('NotificationDrawer 世界格式升级进度', () => {
  function mockUpgrade(percent?: number) {
    mockPage([
      {
        items: [
          makeItem({
            id: 80,
            type: 'worldUpgradeStart',
            severity: 'warning',
            title: '服务器正在升级世界存档格式，期间可能无法连接',
            instanceId: 'inst-1',
          }),
        ],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    useWorldUpgradeProgressStore.setState({
      progress: percent === undefined ? {} : { 'inst-1': percent },
    })
  }

  it('有进度时在「升级开始」那条上就地渲染进度条与百分比', async () => {
    mockUpgrade(42)
    renderDrawer()

    const bar = await screen.findByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '42')
    expect(screen.getByText('42%')).toBeInTheDocument()
    const entry = screen.getByText('服务器正在升级世界存档格式，期间可能无法连接').closest('button')
    expect(entry).not.toBeNull()
    expect(entry).toContainElement(bar)
  })

  it('没有进度时不渲染一个恒空的条', async () => {
    mockUpgrade(undefined)
    renderDrawer()

    await screen.findByText('服务器正在升级世界存档格式，期间可能无法连接')
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('百分比取整显示，且数值进可访问名（子节点对读屏是 presentational）', async () => {
    mockUpgrade(42.5)
    renderDrawer()

    const entry = await screen.findByRole('button', { name: /升级进度 43%/ })
    expect(entry).toHaveTextContent('服务器正在升级世界存档格式')
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '43')
  })
})

describe('NotificationDrawer 语义色来源', () => {
  it('玩家事件用类型色相：底 / 描边 / 图标三处同档；中性事件不占语义六色', async () => {
    mockPage([
      {
        items: [
          makeItem({
            title: '甲玩家加入了游戏',
            type: 'join',
            category: 'player',
            severity: 'info',
          }),
          makeItem({
            title: '乙玩家离开了游戏',
            type: 'leave',
            category: 'player',
            severity: 'info',
          }),
        ],
        unreadCount: 2,
        hasMore: false,
      },
    ])
    renderDrawer()

    const joinBtn = (await screen.findByText('甲玩家加入了游戏')).closest('button')
    expect(joinBtn).not.toBeNull()
    expect(joinBtn!.className).toContain('bg-mcs-success-bg-subtle')
    expect(joinBtn!.className).toContain('border-mcs-success-border')
    expect(joinBtn!.querySelector('svg')?.getAttribute('class')).toContain('text-mcs-success-fg')

    const leaveBtn = screen.getByText('乙玩家离开了游戏').closest('button')
    expect(leaveBtn).not.toBeNull()
    expect(leaveBtn!.className).toContain('bg-mcs-bg-secondary')
    expect(leaveBtn!.className).toContain('border-mcs-border-default')
    expect(leaveBtn!.querySelector('svg')?.getAttribute('class')).toContain('text-mcs-text-muted')
  })

  it('服务器色相点在独立左列（装饰不进无障碍树），且不落在「查看服务器」行内', async () => {
    mockPage([
      {
        items: [makeItem({ instanceId: 'inst-1', title: '服务器意外退出' })],
        unreadCount: 1,
        hasMore: false,
      },
    ])
    renderDrawer()

    const hint = await screen.findByText('查看服务器')
    const entry = hint.closest('button')
    const dot = entry?.querySelector('[data-instance-hue]')
    expect(dot).not.toBeNull()
    expect(dot).toHaveClass('bg-mcs-identity-5')
    expect(dot?.parentElement).toHaveAttribute('aria-hidden')
    expect(hint.parentElement?.querySelector('[data-instance-hue]')).toBeNull()
  })
})

describe('NOTIFICATION_TONE 类型 → 语义档', () => {
  it('41 个通知类型全部归入预期档位，中性档不占语义六色', () => {
    const expected: Record<string, string[]> = {
      success: [
        'join',
        'revive',
        'serverStart',
        'backupComplete',
        'restoreComplete',
        'deployComplete',
        'upgradeComplete',
        'worldUpgradeComplete',
      ],
      error: [
        'death',
        'serverCrash',
        'circuitBreaker',
        'backupFailed',
        'restoreFailed',
        'taskFailed',
        'webhookFailed',
        'deployFailed',
        'upgradeFailed',
        'criticalDisk',
        'worldUpgradeFailed',
      ],
      warning: [
        'lowTps',
        'highCpu',
        'highMemory',
        'highDisk',
        'backupSkipped',
        'worldUpgradeStart',
      ],
      info: [
        'gamerule',
        'nameList',
        'dimension',
        'chat',
        'sleep',
        'save',
        'weatherChange',
        'backupStart',
        'restoreStart',
      ],
      purple: ['achievement'],
      neutral: [
        'leave',
        'serverStop',
        'backupCancelled',
        'restoreCancelled',
        'deployCancelled',
        'upgradeCancelled',
      ],
    }
    for (const [tone, types] of Object.entries(expected)) {
      const actual = Object.entries(NOTIFICATION_TONE)
        .filter(([, t]) => t === tone)
        .map(([type]) => type)
        .sort()
      expect(actual, `档位 ${tone}`).toEqual([...types].sort())
    }
    expect(Object.keys(NOTIFICATION_TONE)).toHaveLength(41)
  })
})
