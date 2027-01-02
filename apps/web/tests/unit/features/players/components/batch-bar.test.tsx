import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toaster, toast as sonnerToast } from 'sonner'
import { NetworkError } from '@/api/client'
import { BatchBar } from '@/features/players/components/batch-bar'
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
    onlineTime: 0,
    totalPlayTime: 0,
    isOp: false,
    isWhitelisted: false,
    isBanned: false,
    banExpiresAt: null,
    isIpBanned: false,
    ipBanExpiresAt: null,
    isFakePlayer: false,
    lastSeen: '',
    health: null,
    maxHealth: null,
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

const steve = makePlayer()
const alex = makePlayer({
  name: 'Alex',
  uuid: '00000000-0000-4000-8000-000000000003',
})
const offlineAlex = { ...alex, isOnline: false }

describe('BatchBar', () => {
  const onOpenBatchDetail = vi.fn<(tab: 'teleport' | 'give') => void>()
  const onAction = vi.fn<(req: PlayerActionRequest) => Promise<void>>()
  let user: ReturnType<typeof userEvent.setup>

  beforeEach(() => {
    vi.clearAllMocks()
    sonnerToast.dismiss()
    onAction.mockResolvedValue(undefined)
    usePlayersUiStore.setState({
      filter: { q: '', mode: 'all', gameMode: '', dimension: '' },
    })
    user = userEvent.setup()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function setup(
    players: Player[],
    gates: {
      listWriteDisabledReason?: string
      commandWriteDisabledReason?: string
      outsideFilterCount?: number
    } = {},
  ) {
    return render(
      <>
        <Toaster />
        <BatchBar
          selectedPlayers={players}
          outsideFilterCount={gates.outsideFilterCount}
          listWriteDisabledReason={gates.listWriteDisabledReason}
          commandWriteDisabledReason={gates.commandWriteDisabledReason}
          onOpenBatchDetail={onOpenBatchDetail}
          onAction={onAction}
        />
      </>,
    )
  }

  it('按 playerSelectionKey 区分空 UUID 玩家并合并重复身份', async () => {
    const blankSteve = makePlayer({ uuid: '' })
    const blankAlex = makePlayer({ name: 'Alex', uuid: '' })
    setup([blankSteve, blankAlex, { ...blankSteve }])
    expect(screen.getByText('已选择 2 名玩家')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '清空背包' }))
    const dialog = screen.getByRole('dialog', { name: '批量清空背包' })
    expect(dialog).toHaveTextContent('Steve')
    expect(dialog).toHaveTextContent('Alex')
    await user.click(within(dialog).getByRole('button', { name: '清空背包' }))
    await screen.findByText('批量清空背包完成：成功 2，失败 0')
    expect(onAction).toHaveBeenCalledTimes(2)
    expect(onAction).toHaveBeenNthCalledWith(1, { kind: 'command', command: 'clear Steve' })
    expect(onAction).toHaveBeenNthCalledWith(2, { kind: 'command', command: 'clear Alex' })
  })

  it('导航入口、名单动作与在线动作入口均可见', () => {
    setup([steve, offlineAlex])
    expect(screen.getByText('已选择 2 名玩家')).toBeInTheDocument()
    for (const label of [
      '传送',
      '给予物品',
      '加入白名单',
      '移除白名单',
      '设为 OP',
      '取消 OP',
      '游戏模式',
      '清空背包',
      '踢出',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }
  })

  it('传送和给予入口只打开批量详情，不直接发命令', async () => {
    setup([steve])
    await user.click(screen.getByRole('button', { name: '传送' }))
    await user.click(screen.getByRole('button', { name: '给予物品' }))
    expect(onOpenBatchDetail).toHaveBeenNthCalledWith(1, 'teleport')
    expect(onOpenBatchDetail).toHaveBeenNthCalledWith(2, 'give')
    expect(onAction).not.toHaveBeenCalled()
  })

  it.each([
    ['加入白名单', 'whitelistAdd', false],
    ['移除白名单', 'whitelistRemove', true],
    ['设为 OP', 'op', false],
    ['取消 OP', 'deop', true],
  ])('%s 对离线玩家仍可执行，且不提供未经实现的撤销', async (label, kind) => {
    const offline = makePlayer({
      name: 'Alex',
      uuid: '00000000-0000-4000-8000-000000000003',
      isOnline: false,
      isWhitelisted: kind === 'whitelistRemove',
      isOp: kind === 'deop',
    })
    setup([offline])
    await user.click(screen.getByRole('button', { name: label }))
    if (kind === 'op' || kind === 'deop') {
      const dialog = await screen.findByRole('dialog')
      const confirmLabel = kind === 'op' ? '授予管理员权限' : '移除管理员权限'
      await user.click(within(dialog).getByRole('button', { name: confirmLabel }))
    }
    const actionLabel =
      kind === 'whitelistAdd'
        ? '加入白名单'
        : kind === 'whitelistRemove'
          ? '移除白名单'
          : kind === 'op'
            ? '设置 OP'
            : '取消 OP'
    const sep = /[A-Za-z0-9]$/.test(actionLabel) ? ' ' : ''
    await screen.findByText(`批量${actionLabel}${sep}完成：成功 1，失败 0`)
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ kind, playerName: 'Alex' })
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
  })

  it('按已选身份显示完整确认名单，离线玩家不执行踢出', async () => {
    setup([steve, offlineAlex])
    await user.click(screen.getByRole('button', { name: '踢出' }))
    const dialog = screen.getByRole('dialog', { name: '批量踢出玩家' })
    expect(within(dialog).getByRole('group', { name: '将处理' })).toHaveTextContent('Steve')
    expect(within(dialog).getByRole('group', { name: '跳过离线' })).toHaveTextContent('Alex')
    await user.click(within(dialog).getByRole('button', { name: '踢出玩家' }))
    await screen.findByText('批量踢出完成：成功 1，失败 0，跳过离线 1')
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ kind: 'kick', playerName: 'Steve' })
  })

  it('空选择与停服门控禁用动作并给出原因，恢复后可执行', async () => {
    const view = setup([], {
      listWriteDisabledReason: '请先启动服务器',
      commandWriteDisabledReason: '请先启动服务器',
    })
    expect(screen.getByRole('button', { name: '传送' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '传送' })).toHaveAttribute(
      'aria-description',
      '请先启动服务器',
    )
    expect(screen.getByRole('button', { name: '加入白名单' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '清空背包' })).toBeDisabled()
    expect(onAction).not.toHaveBeenCalled()

    view.rerender(
      <>
        <Toaster />
        <BatchBar
          selectedPlayers={[steve]}
          listWriteDisabledReason={undefined}
          commandWriteDisabledReason={undefined}
          onOpenBatchDetail={onOpenBatchDetail}
          onAction={onAction}
        />
      </>,
    )
    expect(screen.getByRole('button', { name: '传送' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '加入白名单' })).toBeEnabled()
  })

  it('名单通道不可用时仅禁用结构化写入，RCON 命令通道单独受门控', async () => {
    setup([steve], { listWriteDisabledReason: '需要 RCON 或 MSMP 请求通道' })
    await user.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByRole('button', { name: '加入白名单' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '设为 OP' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '踢出' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '清空背包' })).toBeEnabled()
  })

  it('RCON 命令通道不可用时禁用传送、给予、模式、清空和踢出', async () => {
    setup([steve], { commandWriteDisabledReason: '需要 RCON 连接' })
    expect(screen.getByRole('button', { name: '传送' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '给予物品' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByRole('button', { name: '游戏模式' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '清空背包' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '踢出' })).toBeEnabled()
  })

  it('筛选不缩小选择；确认名单展示 ready、离线和无变化分组中的真实姓名', async () => {
    const userFilter = usePlayersUiStore.getState().setFilter
    userFilter({ q: 'Steve' })
    setup(
      [
        steve,
        offlineAlex,
        makePlayer({
          name: 'Bob',
          uuid: '00000000-0000-4000-8000-000000000004',
          isOnline: true,
          isOp: true,
        }),
      ],
      { outsideFilterCount: 2 },
    )
    expect(screen.getByText('含 2 名筛选外玩家')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '踢出' }))
    const dialog = screen.getByRole('dialog', { name: '批量踢出玩家' })
    expect(dialog).toHaveTextContent('Steve')
    expect(dialog).toHaveTextContent('Alex')
    expect(dialog).toHaveTextContent('Bob')
    expect(within(dialog).getByRole('group', { name: '跳过离线' })).toHaveTextContent('Alex')
  })

  it('确认期间目标状态变化时禁用提交并要求重新核对', async () => {
    const view = setup([steve])
    await user.click(screen.getByRole('button', { name: '清空背包' }))
    expect(screen.getByRole('button', { name: /^清空背包$/ })).toBeEnabled()
    view.rerender(
      <>
        <Toaster />
        <BatchBar
          selectedPlayers={[{ ...steve, isOnline: false }]}
          listWriteDisabledReason={undefined}
          commandWriteDisabledReason={undefined}
          onOpenBatchDetail={onOpenBatchDetail}
          onAction={onAction}
        />
      </>,
    )
    expect(screen.getByText('操作对象有变化，请取消后重新核对。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^清空背包$/ })).toBeDisabled()
    expect(onAction).not.toHaveBeenCalled()
  })

  it('全部无变化时不下发，回执标明未执行', async () => {
    const alreadyOp = makePlayer({ isOp: true })
    setup([alreadyOp])
    await user.click(screen.getByRole('button', { name: '设为 OP' }))
    await screen.findByText('批量设置 OP 未执行：跳过无变化 1')
    expect(onAction).not.toHaveBeenCalled()
  })

  it('失败和未确认分别归类并提供逐名详情，不误报绿色成功', async () => {
    const errorToast = vi.spyOn(sonnerToast, 'error')
    const warningToast = vi.spyOn(sonnerToast, 'warning')
    onAction.mockRejectedValueOnce(new Error('命令被拒绝'))
    onAction.mockRejectedValueOnce(new NetworkError('连接中断'))
    setup([steve, alex])
    await user.click(screen.getByRole('button', { name: '更多操作' }))
    await user.click(screen.getByRole('button', { name: '加入白名单' }))
    await screen.findByText('批量加入白名单：失败 1，未确认 1')
    expect(errorToast).not.toHaveBeenCalled()
    expect(warningToast).toHaveBeenCalledWith(
      '批量加入白名单：失败 1，未确认 1',
      expect.objectContaining({
        description: expect.stringContaining('Steve：命令被拒绝'),
      }),
    )
    expect(screen.getByText(/未确认：Alex。请先核对游戏中的实际结果/)).toBeInTheDocument()
  })

  it('全失败使用错误 toast 并保留每个玩家的失败详情', async () => {
    const errorToast = vi.spyOn(sonnerToast, 'error')
    onAction.mockRejectedValue(new Error('玩家不存在'))
    setup([steve, alex])
    await user.click(screen.getByRole('button', { name: '更多操作' }))
    await user.click(screen.getByRole('button', { name: '加入白名单' }))
    await screen.findByText('批量加入白名单：失败 2')
    expect(errorToast).toHaveBeenCalledWith(
      '批量加入白名单：失败 2',
      expect.objectContaining({ description: '• Steve：玩家不存在\n• Alex：玩家不存在' }),
    )
  })

  it('执行期间不假设取消请求，弹窗取消禁用且其他动作受限', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    onAction.mockImplementation(() => pending)
    setup([steve])
    await user.click(screen.getByRole('button', { name: '更多操作' }))
    await user.click(screen.getByRole('button', { name: '踢出' }))
    const dialog = screen.getByRole('dialog', { name: '批量踢出玩家' })
    await user.click(within(dialog).getByRole('button', { name: '踢出玩家' }))
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeDisabled()
    expect(screen.getByLabelText('批量操作')).toHaveAttribute('aria-busy', 'true')
    release()
    await screen.findByText('批量踢出完成：成功 1，失败 0')
    await waitFor(() =>
      expect(screen.getByRole('group', { name: '批量操作' })).toHaveAttribute('aria-busy', 'false'),
    )
  })

  it('清除选择：点击后清空 store 选中集', async () => {
    usePlayersUiStore.setState({ selectedUuids: ['one', 'two'] })
    setup([steve])
    await user.click(screen.getByRole('button', { name: '清除选择' }))
    expect(usePlayersUiStore.getState().selectedUuids).toEqual([])
  })
})
