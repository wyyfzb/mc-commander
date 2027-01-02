/** 卡片按视口切换；表格列数用 ResizeObserver 注入的实宽判定。 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toaster, toast as sonnerToast } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { mockContainerWidth } from '@tests/support/mock-container-width'
import { PlayerTable } from '@/features/players/components/player-table'
import { usePlayersUiStore } from '@/features/players/store'
import type { Player } from '@/api/types'
import type { PlayerActionRequest } from '@/features/players/mutations'

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    name: 'Steve',
    uuid: '00000000-0000-4000-8000-000000000002',
    isOnline: true,
    ip: '1.2.3.4',
    joinTime: null,
    onlineTime: 3600,
    totalPlayTime: 7200,
    isOp: true,
    isWhitelisted: true,
    isBanned: false,
    banExpiresAt: null,
    isIpBanned: false,
    ipBanExpiresAt: null,
    isFakePlayer: false,
    lastSeen: '',
    health: 20,
    maxHealth: 20,
    hunger: null,
    xpLevel: null,
    spawnPoint: null,
    respawnPoint: null,
    respawnKnown: false,
    sessionId: overrides.isOnline === false ? null : `session-${overrides.name ?? 'Steve'}`,
    statsVersion: 0,
    position: null,
    gameMode: 'survival',
    dimension: 'overworld',
    armor: null,
    xpProgress: null,
    ping: 35,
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

/** 只让指定视口断点命中（供卡片态判定用；其余查询保持 false，与宽屏态用例互不干扰） */
function mockBreakpoints(matching: string[]) {
  const orig = window.matchMedia
  window.matchMedia = ((query: string) => ({
    matches: matching.includes(query),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  return () => {
    window.matchMedia = orig
  }
}

/**
 * 让 useContainerWidth 测到指定表格区宽度（jsdom 无布局引擎，clientWidth 恒 0，
 * setup.ts 的 ResizeObserver 又是空实现——共用 mock 见 src/test/mock-container-width.ts）
 */
function mockTableWidth(px: number) {
  return mockContainerWidth(px)
}

import { BREAKPOINT_BELOW_SM } from '@/hooks/use-media-query'

/**
 * 卡片态阈值写死在测试里，不从被测模块 import：
 * 把实现的常量喂给 mock 等于「用实现算出的值断言实现」——常量改成 1200px 时
 * mock 跟着一起变，640–1200 全部误转卡片态也不会有用例变红（实测打穿）。
 */
const CARD_LAYOUT_QUERY = '(max-width: 639px)'

describe('PlayerTable · 卡片态阈值', () => {
  it('实现用的查询串就是 639px（jsdom 量不到几何，值本身必须在这里被钉住）', () => {
    // 卡片态阈值是「有理由的例外」：刻意取视口而非表格区实宽，改它要连带改理由
    expect(BREAKPOINT_BELOW_SM).toBe(CARD_LAYOUT_QUERY)
  })
})

let restoreMedia: (() => void) | null = null
let restoreObserver: (() => void) | null = null

afterEach(() => {
  restoreMedia?.()
  restoreMedia = null
  restoreObserver?.()
  restoreObserver = null
  sonnerToast.dismiss()
})

function setup(players: Player[]) {
  const onOpenDetail = vi.fn()
  const onOpenBan = vi.fn()
  const onAction = vi.fn<(req: PlayerActionRequest) => Promise<void>>().mockResolvedValue(undefined)
  render(
    <TooltipProvider>
      <Toaster />
      <PlayerTable
        players={players}
        isLoading={false}
        totalCount={players.length}
        onClearFilter={vi.fn()}
        hasLatencyData={players.some((p) => p.ping != null)}
        onOpenDetail={onOpenDetail}
        onOpenBan={onOpenBan}
        onAction={onAction}
        listWriteDisabledReason={undefined}
        commandWriteDisabledReason={undefined}
      />
    </TooltipProvider>,
  )
  return { onOpenDetail, onOpenBan, onAction }
}

describe('PlayerTable · 响应式形态', () => {
  it.each([375, 1191])('%ipx：自定义维度保留资源名，无读数不归为主世界', (width) => {
    if (width < 640) restoreMedia = mockBreakpoints([CARD_LAYOUT_QUERY])
    restoreObserver = mockTableWidth(width)
    setup([
      makePlayer({ dimension: 'example:moon' }),
      makePlayer({ name: 'Alex', uuid: '', dimension: null }),
    ])
    expect(screen.getByText('example:moon')).toBeVisible()
    expect(screen.getByText('未知维度')).toBeVisible()
  })

  it('<640px：渲染行式卡片而非表格，勾选/全选/操作菜单均在位', () => {
    restoreMedia = mockBreakpoints([CARD_LAYOUT_QUERY])
    restoreObserver = mockTableWidth(375)
    usePlayersUiStore.setState({ selectedUuids: [] })
    const { onOpenDetail } = setup([makePlayer()])

    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByRole('columnheader')).toBeNull()
    const card = screen.getByRole('listitem')
    // 姓名与徽标都在卡片内（不是被截断的表格单元格）；字号档由 e2e 锁（jsdom 不算样式）
    expect(card).toHaveTextContent('Steve')
    expect(within(card).getByText('OP')).toBeInTheDocument()
    expect(card).toHaveTextContent('白名单')
    expect(screen.getByRole('checkbox', { name: '选择 Steve' })).toBeInTheDocument()
    // 表头消失后「全选当前页」入口仍在（与表格表头同标签同口径）
    expect(screen.getByRole('checkbox', { name: '全选当前页' })).toBeInTheDocument()
    // 打开详情：与表格同一条键盘/指针入口
    expect(screen.getByRole('button', { name: '查看 Steve 详情' })).toBeInTheDocument()
    expect(onOpenDetail).not.toHaveBeenCalled()
  })

  it.each([375, 1191])('%ipx：空 UUID 也能逐人勾选、全选、反选和清空', async (width) => {
    if (width < 640) restoreMedia = mockBreakpoints([CARD_LAYOUT_QUERY])
    restoreObserver = mockTableWidth(width)
    usePlayersUiStore.setState({ selectedUuids: [] })
    const user = userEvent.setup()
    setup([makePlayer({ uuid: '' }), makePlayer({ name: 'Alex', uuid: '' })])
    const select = (name: string) => screen.getByRole('checkbox', { name })
    await user.click(select('选择 Steve'))
    expect(select('选择 Steve')).toBeChecked()
    expect(select('选择 Alex')).not.toBeChecked()
    expect(select('全选当前页')).toBePartiallyChecked()
    expect(usePlayersUiStore.getState().selectedUuids).toEqual(['name:Steve'])
    await user.click(select('全选当前页'))
    expect(select('选择 Alex')).toBeChecked()
    expect(select('全选当前页')).toBeChecked()
    await user.click(select('选择 Steve'))
    expect(usePlayersUiStore.getState().selectedUuids).toEqual(['name:Alex'])
    await user.click(select('全选当前页'))
    await user.click(select('全选当前页'))
    expect(usePlayersUiStore.getState().selectedUuids).toEqual([])
  })

  it('<640px：卡片菜单设为 OP 先核对玩家，确认后仅提交一次', async () => {
    restoreMedia = mockBreakpoints([CARD_LAYOUT_QUERY])
    restoreObserver = mockTableWidth(375)
    usePlayersUiStore.setState({ selectedUuids: [] })
    const user = userEvent.setup()
    const { onAction } = setup([makePlayer({ isOp: false })])

    await user.click(screen.getByRole('button', { name: 'Steve 操作菜单' }))
    await user.click(await screen.findByRole('menuitem', { name: '设为 OP' }))
    expect(onAction).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog', { name: '确认设为 OP' })
    expect(dialog).toHaveTextContent(/Steve.*管理员/)
    await user.click(within(dialog).getByRole('button', { name: '设为 OP' }))
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ kind: 'op', playerName: 'Steve' })
    expect(await screen.findByText('已设置 Steve 为 OP')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
  })

  it('<640px：卡片勾选写入选中集（批量条依赖同一 store）', async () => {
    restoreMedia = mockBreakpoints([CARD_LAYOUT_QUERY])
    restoreObserver = mockTableWidth(375)
    usePlayersUiStore.setState({ selectedUuids: [] })
    const user = userEvent.setup()
    setup([makePlayer()])

    await user.click(screen.getByRole('checkbox', { name: '选择 Steve' }))
    expect(usePlayersUiStore.getState().selectedUuids).toEqual([
      '00000000-0000-4000-8000-000000000002',
    ])
  })

  it('<1016px（≥640px）：表格裁到核心列，次级列不参与布局（免横向溢出）', async () => {
    restoreObserver = mockTableWidth(784)
    setup([makePlayer()])

    expect(await screen.findByRole('table')).toBeInTheDocument()
    for (const label of ['玩家', '当前状态']) {
      expect(screen.getByRole('columnheader', { name: label })).toBeInTheDocument()
    }
    for (const label of ['模式', '所在位置', '延迟', '本次在线', '累计游戏']) {
      expect(screen.queryByRole('columnheader', { name: label })).toBeNull()
    }
    expect(screen.getByRole('checkbox', { name: '选择 Steve' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Steve 操作菜单' })).toBeInTheDocument()
  })

  it('裁列态下「显示全部列」能把次级列要回（静默删列必须可见且可逆）', async () => {
    restoreObserver = mockTableWidth(784)
    setup([makePlayer()])
    expect(await screen.findByRole('table')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /显示全部列（已隐藏 5 列/ }))

    for (const label of ['模式', '所在位置', '延迟', '本次在线', '累计游戏']) {
      expect(screen.getByRole('columnheader', { name: label })).toBeInTheDocument()
    }
    // 展开后不再谎报「已隐藏」，按钮翻回收起入口
    expect(screen.queryByRole('button', { name: /显示全部列/ })).toBeNull()
    expect(screen.getByRole('button', { name: '收起次要列' })).toBeInTheDocument()
  })

  it('≥1016px：完整 10 列（响应式不收窄宽屏；折叠侧栏 1279 视口表格区 1191px 也命中此档）', async () => {
    restoreObserver = mockTableWidth(1191)
    setup([makePlayer()])

    expect(await screen.findByRole('table')).toBeInTheDocument()
    for (const label of ['玩家', '当前状态', '所在位置', '模式', '延迟', '本次在线', '累计游戏']) {
      expect(screen.getByRole('columnheader', { name: label })).toBeInTheDocument()
    }
  })

  it('未测到宽度（首帧前 / 无布局引擎）：按宽兜底给全列，不闪裁列形态', async () => {
    // 不装 mockTableWidth：setup.ts 的 RO 空实现 ⇒ width 保持 null
    setup([makePlayer()])

    expect(await screen.findByRole('table')).toBeInTheDocument()
    for (const label of ['模式', '所在位置', '延迟', '本次在线', '累计游戏']) {
      expect(screen.getByRole('columnheader', { name: label })).toBeInTheDocument()
    }
  })
})
