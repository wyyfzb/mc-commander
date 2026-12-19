/**
 * PlayerDetailPanel 回退详情端点的失败态（回归锁）。
 *
 * 缺口由来：面板头部只有「批量 / 有 effectivePlayer / 加载中…」三分支，
 * 而「回退详情请求失败」与「还在加载」共用同一条路径 ⇒ 端点持续故障时用户看到的是
 * 永久「加载中…」，且所有 Tab 因 effectivePlayer 为 null 而静默不渲染。
 * 断言重点是**三态可分**：失败给错误态 + 重试，加载给骨架文案，成功给玩家信息。
 *
 * 用 MSW 造真实错误响应（而非 mock 掉 usePlayerDetails）：被测的正是
 * 「查询失败如何映射到相位」这条链路，把查询本身替换掉就等于把被测对象换成桩。
 * 数据全部虚构。
 */
import type { ComponentProps } from 'react'
import { describe, expect, it, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { http, HttpResponse } from 'msw'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PlayerDetailPanel } from '@/features/players/components/player-detail-panel'
import { usePlayersUiStore } from '@/features/players/store'
import { useConnectionStore } from '@/stores/connection'
import type { Player } from '@/api/types'
import { queryKeys } from '@/api/queries'

const server = setupServer()

const DETAIL_URL = '*/api/v1/instances/*/players/:name/details'

/** 虚构玩家（无真实服务器信息） */
function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    name: 'Steve',
    uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    isOnline: false,
    ip: '',
    joinTime: null,
    onlineTime: 0,
    totalPlayTime: 0,
    isOp: false,
    isWhitelisted: false,
    isBanned: false,
    banExpiresAt: null,
    isIpBanned: false,
    ipBanExpiresAt: null,
    isFakePlayer: false,
    lastSeen: '2024-06-01T13:00:00.000Z',
    health: null,
    maxHealth: null,
    hunger: null,
    xpLevel: null,
    spawnPoint: null,
    respawnPoint: null,
    position: null,
    gameMode: null,
    dimension: null,
    armor: null,
    xpProgress: null,
    ping: null,
    isSleeping: false,
    isAfk: false,
    isFlying: false,
    isSneaking: false,
    isSprinting: false,
    isBurning: false,
    isFrozen: false,
    potionEffects: [],
    ipHistory: [],
    inventory: null,
    events: [],
    sessions: [],
    stats: {
      totalOnline: 0,
      loginCount: 0,
      offlineSince: 0,
      deathCount: 0,
      achievementCount: 0,
      sleepCount: 0,
    },
    ...overrides,
  }
}

function renderPanel(
  player: Player | null = null,
  overrides: Partial<ComponentProps<typeof PlayerDetailPanel>> = {},
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  })
  // 徽章等同步用例会立即卸载面板，封禁记录使用已就绪的空清单，避免无关请求跨用例取消。
  qc.setQueryDefaults([...queryKeys.players('e2e-demo'), 'bans'], {
    initialData: [],
    staleTime: Infinity,
  })
  const makePanel = (target: Player | null) => (
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <PlayerDetailPanel
          instanceId="e2e-demo"
          player={target}
          isBatchMode={false}
          batchTargets={[]}
          isRconConnected={false}
          listWriteDisabledReason="需要通道"
          commandWriteDisabledReason="需要 RCON 连接"
          mcVersion="1.21.4"
          onAction={async () => {}}
          onOpenBanDialog={() => {}}
          onClose={() => {}}
          {...overrides}
        />
      </TooltipProvider>
    </QueryClientProvider>
  )
  const view = render(makePanel(player))
  return { qc, rerender: (target: Player) => view.rerender(makePanel(target)) }
}

beforeAll(() => server.listen({ onUnhandledFrame: 'bypass' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

beforeEach(() => {
  // 详情面板打开态（detail.playerName 非空才触发回退查询）
  usePlayersUiStore.setState({
    detail: { playerName: 'Steve', tab: 'overview', batchMode: false },
  })
  // 回退查询的 enabled 还要求连接就绪（queries.ts 的 config.status === 'ready'），
  // 否则请求根本不发出，三态都停在「加载中」而测不出任何东西
  useConnectionStore.setState({ status: 'ready', baseUrl: '', apiKey: 'test-key-not-real' })
})

describe('PlayerDetailPanel 身份与操作路径', () => {
  it('身份、服名、模式常显，完整 UUID 按需核对', async () => {
    const user = userEvent.setup()
    const player = makePlayer({ isOnline: true, gameMode: 'survival' })
    renderPanel(player, { instanceName: '示例生存服' })
    expect(screen.getByText('示例生存服')).toBeVisible()
    expect(screen.getByText('生存模式')).toBeVisible()
    expect(screen.queryByText(player.uuid)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '查看 UUID' }))
    const identity = await screen.findByRole('dialog', { name: '玩家标识' })
    expect(identity).toHaveTextContent(player.uuid)
    expect(identity).toHaveTextContent('e2e-demo')
  })

  it('权限入口切到操作，保留游戏表单与键盘焦点，确认不能跨玩家存活', async () => {
    const user = userEvent.setup()
    const onAction = vi.fn().mockResolvedValue(undefined)
    const { rerender } = renderPanel(makePlayer(), { listWriteDisabledReason: undefined, onAction })
    expect(screen.getAllByRole('tab')).toHaveLength(6)
    const trigger = screen.getByRole('button', { name: '权限与处置' })
    trigger.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('tab', { name: '操作' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '操作' })).toHaveFocus()
    for (const name of ['经验', '效果', '召唤'])
      expect(screen.getByRole('tab', { name })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '设为 OP' }))
    expect(await screen.findByRole('dialog', { name: '确认设为 OP' })).toHaveTextContent('Steve')
    rerender(makePlayer({ name: 'Alex', uuid: '' }))
    expect(screen.queryByRole('dialog', { name: '确认设为 OP' })).not.toBeInTheDocument()
    expect(screen.getByText('Alex')).toBeVisible()
    expect(onAction).not.toHaveBeenCalled()
  })

  it('名单过期保留资料、阻断游戏与名单操作，重试回到原查询', async () => {
    const user = userEvent.setup()
    const onRetryPlayers = vi.fn()
    renderPanel(makePlayer({ isOnline: true }), {
      playersPhase: 'stale',
      playersError: new Error('读取失败'),
      onRetryPlayers,
      isRconConnected: true,
      commandWriteDisabledReason: undefined,
      listWriteDisabledReason: undefined,
    })
    expect(screen.getByText('Steve')).toBeVisible()
    expect(screen.getByRole('button', { name: '治疗' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '重试玩家名单' }))
    expect(onRetryPlayers).toHaveBeenCalledOnce()
    await user.click(screen.getByRole('button', { name: '权限与处置' }))
    expect(screen.getByRole('button', { name: '设为 OP' })).toBeDisabled()
  })

  it('批量只有传送、给予物品、操作，不能向单个玩家发起处置', async () => {
    const user = userEvent.setup()
    usePlayersUiStore.getState().openBatchDetail('actions')
    renderPanel(null, {
      isBatchMode: true,
      batchTargets: [makePlayer(), makePlayer({ name: 'Alex', uuid: '' })],
    })
    const tabs = within(screen.getByRole('tablist', { name: '玩家详情' })).getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual(['传送', '给予物品', '操作'])
    await user.click(tabs[2]!)
    expect(screen.queryByRole('button', { name: '清空背包' })).not.toBeInTheDocument()
  })
})

describe('PlayerDetailPanel 回退详情端点失败', () => {
  it('请求失败：头部与内容区都给错误态 + 重试，不停留在「加载中…」', async () => {
    server.use(
      http.get(DETAIL_URL, () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 50000,
            message: '内部错误',
            timestamp: new Date().toISOString(),
          },
          { status: 500 },
        ),
      ),
    )
    renderPanel()

    // 内容区错误态（ErrorStateVisual 的固定文案）
    expect(await screen.findByText(/加载失败：/)).toBeInTheDocument()
    // 头部不再呈现加载中
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument()
    expect(screen.getByText('详情加载失败')).toBeInTheDocument()
    // 重试入口可达（头部一个 + 内容区一个，至少存在且可点）
    expect(screen.getAllByRole('button', { name: /重试/ }).length).toBeGreaterThanOrEqual(1)
  })

  it('回退详情刷新失败保留上次资料、说明过期并阻止发命令', async () => {
    server.use(
      http.get(DETAIL_URL, () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: makePlayer({ isOnline: true }),
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    const { qc } = renderPanel(null, {
      isRconConnected: true,
      commandWriteDisabledReason: undefined,
    })
    expect(await screen.findByRole('button', { name: '治疗' })).toBeEnabled()
    server.use(
      http.get(DETAIL_URL, () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 50000,
            message: '内部错误',
            timestamp: new Date().toISOString(),
          },
          { status: 500 },
        ),
      ),
    )
    await act(() =>
      qc.invalidateQueries({
        queryKey: [...queryKeys.players('e2e-demo'), 'details', 'Steve'],
        exact: true,
      }),
    )
    expect(await screen.findByRole('button', { name: '重试玩家详情' })).toBeEnabled()
    expect(screen.getByText('Steve')).toBeVisible()
    expect(screen.getByRole('button', { name: '治疗' })).toBeDisabled()
  })

  it('请求成功：渲染玩家信息，不出现错误态', async () => {
    server.use(
      http.get(DETAIL_URL, () =>
        HttpResponse.json({
          status: 'ok',
          code: 0,
          message: 'Success',
          data: makePlayer(),
          timestamp: new Date().toISOString(),
        }),
      ),
    )
    renderPanel()

    expect(await screen.findByText('Steve')).toBeInTheDocument()
    expect(screen.queryByText(/加载失败：/)).not.toBeInTheDocument()
    expect(screen.queryByText('详情加载失败')).not.toBeInTheDocument()
  })

  it('请求挂起（未响应）：呈现「加载中…」而**不是**错误态——两态必须可分', async () => {
    // 永不 resolve：停留在 pending
    server.use(http.get(DETAIL_URL, () => new Promise<never>(() => {})))
    renderPanel()

    expect(await screen.findByText('加载中…')).toBeInTheDocument()
    expect(screen.queryByText(/加载失败：/)).not.toBeInTheDocument()
  })

  it('列表已给出玩家时，详情端点故障不得遮住内容（回退查询此时根本不启用）', async () => {
    // 列表命中时 player prop 非 null ⇒ 回退查询 enabled=false（playerName 为 null）。
    // 未取过的 disabled query 相位是 loading 而非 failed，所以错误态不该出现——
    // 若把它判成 failed，列表已提供玩家的正常场景会被整块错误态盖住
    server.use(
      http.get(DETAIL_URL, () =>
        HttpResponse.json(
          {
            status: 'error',
            code: 50000,
            message: '内部错误',
            timestamp: new Date().toISOString(),
          },
          { status: 500 },
        ),
      ),
    )
    renderPanel(makePlayer({ name: 'Steve' }))

    expect(await screen.findByText('Steve')).toBeInTheDocument()
    expect(screen.queryByText(/加载失败：/)).not.toBeInTheDocument()
    expect(screen.queryByText('详情加载失败')).not.toBeInTheDocument()
  })
})

/**
 * 满员免排队（ops.json 的 bypassesPlayerLimit）是只读状态：面板不提供开关，
 * 只在 OP 徽章上写明，避免用户以为这里能改。
 * 徽章的完整解释（含 ops.json 依据）挂在可聚焦的入口上：裸 title 对触屏与键盘都取不到。
 */
describe('PlayerDetailPanel OP 徽章：满员免排队', () => {
  it('ops.json 显式打开时，OP 徽章写明「满员免排队」', () => {
    renderPanel(makePlayer({ isOp: true, bypassesPlayerLimit: true }))

    expect(screen.getByText('OP · 满员免排队')).toBeInTheDocument()
  })

  it('普通 OP 仍只显示 OP（不无中生有）', () => {
    renderPanel(makePlayer({ isOp: true, bypassesPlayerLimit: false }))

    expect(screen.getByText('OP')).toBeInTheDocument()
    expect(screen.queryByText(/满员免排队/)).not.toBeInTheDocument()
  })

  it('徽章解释全程键盘可达：Tab 之外的焦点落点 → Enter 打开浮层，读到 ops.json 依据', async () => {
    const user = userEvent.setup()
    renderPanel(makePlayer({ isOp: true, bypassesPlayerLimit: true }))

    const trigger = screen.getByRole('button', { name: 'OP · 满员免排队 说明' })
    expect(trigger).toHaveTextContent('OP · 满员免排队')
    // 可聚焦是前提：挂在不可聚焦的 <span> + title 上时键盘永远拿不到解释
    trigger.focus()
    expect(trigger).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('dialog', { name: 'OP · 满员免排队 说明' })).toHaveTextContent(
      '该管理员在服务器满员时仍可进入（ops.json 的 bypassesPlayerLimit）',
    )
  })

  it('普通 OP 亦有解释入口（不只是免排队那一档）', async () => {
    const user = userEvent.setup()
    renderPanel(makePlayer({ isOp: true, bypassesPlayerLimit: false }))

    await user.click(screen.getByRole('button', { name: 'OP 说明' }))
    expect(await screen.findByRole('dialog', { name: 'OP 说明' })).toHaveTextContent(
      '管理员：可在游戏内执行 OP 级命令',
    )
  })

  it('非 OP 玩家即使字段为真也不显示 OP 徽章', () => {
    renderPanel(makePlayer({ isOp: false, bypassesPlayerLimit: true }))

    expect(screen.queryByText(/满员免排队/)).not.toBeInTheDocument()
    expect(screen.queryByText('OP')).not.toBeInTheDocument()
  })
})
