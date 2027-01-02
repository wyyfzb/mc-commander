import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toaster, toast } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ApiError, NetworkError } from '@/api/client'
import { ErrorCode } from '@/api/errors'
import { useServerStore } from '@/stores/server'
import { OverviewTab } from '@/features/players/components/detail-overview-tab'
import type { Player } from '@/api/types'
import type { PlayerActionRequest } from '@/features/players/mutations'

vi.mock('sonner', () => ({
  Toaster: () => null,
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    name: 'Steve',
    uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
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
    lastSeen: '2024-06-01T13:00:00.000Z',
    health: 20,
    maxHealth: 20,
    hunger: 20,
    xpLevel: 0,
    spawnPoint: null,
    respawnPoint: null,
    respawnKnown: false,
    sessionId: overrides.isOnline === false ? null : `session-${overrides.name ?? 'Steve'}`,
    statsVersion: 0,
    position: { x: 100, y: 64, z: -200 },
    gameMode: 'survival',
    dimension: 'overworld',
    armor: 0,
    xpProgress: 0,
    ping: 50,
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

const mockAction = vi.fn<(req: PlayerActionRequest) => Promise<void>>()

function renderOverview(player: Player) {
  mockAction.mockReset()
  mockAction.mockResolvedValue(undefined)
  return render(
    <TooltipProvider>
      <Toaster />
      <OverviewTab
        instanceId="demo"
        instanceName="示例生存服"
        mode="actions"
        player={player}
        isRconConnected={true}
        bans={[]}
        bansPhase="ready"
        bansError={null}
        onRetryBans={() => {}}
        onAction={mockAction}
        listWriteDisabledReason={undefined}
        commandWriteDisabledReason={undefined}
        onOpenBanDialog={() => {}}
      />
    </TooltipProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  useServerStore.setState({ instanceId: 'demo' })
})

describe('OverviewTab 单人操作回执', () => {
  it('常用 OP 修改先确认目标和权限，成功只回报结果且不提供反向请求', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer({ isOp: false }))
    const trigger = screen.getByRole('button', { name: '设为 OP' })
    await user.click(trigger)
    const dialog = await screen.findByRole('dialog', { name: '确认设为 OP' })
    expect(dialog).toHaveTextContent('示例生存服')
    expect(dialog).toHaveTextContent('Steve 将成为游戏内的管理员（OP）')
    expect(dialog).toHaveTextContent('请只授予你信任的玩家。')
    expect(mockAction).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(mockAction).not.toHaveBeenCalled()
    expect(trigger).toHaveFocus()

    await user.click(trigger)
    const confirm = await screen.findByRole('dialog', { name: '确认设为 OP' })
    await user.click(within(confirm).getByRole('button', { name: '设为 OP' }))
    expect(mockAction).toHaveBeenCalledExactlyOnceWith({ kind: 'op', playerName: 'Steve' })
    await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith('已设置 Steve 为 OP'))
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
    expect(mockAction).toHaveBeenCalledTimes(1)
  })

  it('取消 OP 明示权限损失，保留满员免排队权限不自动恢复的说明', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer({ isOp: true, bypassesPlayerLimit: true }))
    await user.click(screen.getByRole('button', { name: '取消 OP' }))
    const dialog = await screen.findByRole('dialog', { name: '确认取消 OP' })
    expect(dialog).toHaveTextContent('Steve 将失去游戏内的管理员权限')
    expect(dialog).toHaveTextContent('重新设为 OP 不会自动恢复这项设置')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(mockAction).not.toHaveBeenCalled()
  })

  it('白名单是可重选设置，加入或移除直接执行且各只提交一次', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer())
    await user.click(screen.getByRole('button', { name: '加入白名单' }))
    expect(mockAction).toHaveBeenCalledExactlyOnceWith({
      kind: 'whitelistAdd',
      playerName: 'Steve',
    })
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledExactlyOnceWith('已添加 Steve 至白名单'),
    )
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
  })

  it('当前游戏模式禁用，其他模式直接提交无反向命令', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer({ gameMode: 'survival' }))
    await user.click(screen.getByRole('button', { name: '游戏模式' }))
    const survival = screen.getByRole('menuitem', { name: /生存/ })
    expect(survival).toHaveAttribute('aria-disabled', 'true')
    await user.click(screen.getByRole('menuitem', { name: /创造/ }))
    expect(mockAction).toHaveBeenCalledExactlyOnceWith({
      kind: 'command',
      command: 'gamemode creative Steve',
    })
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledExactlyOnceWith('已向 Steve 发送切换至创造模式的命令'),
    )
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
  })

  it('踢出确认说明允许重新连接，取消不发送命令，确认只踢一次', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer())
    const kick = screen.getByRole('button', { name: '踢出' })
    await user.click(kick)
    const dialog = await screen.findByRole('dialog', { name: '确认踢出' })
    expect(dialog).toHaveTextContent('踢出不会封禁玩家，对方可以重新连接')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(mockAction).not.toHaveBeenCalled()
    expect(kick).toHaveFocus()
    await user.click(kick)
    const confirm = await screen.findByRole('dialog', { name: '确认踢出' })
    await user.dblClick(within(confirm).getByRole('button', { name: '踢出' }))
    expect(mockAction).toHaveBeenCalledExactlyOnceWith({ kind: 'kick', playerName: 'Steve' })
    await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith('已踢出 Steve'))
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
  })

  it('清空背包继续要求确认并说明装备也会永久删除', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer())
    await user.click(screen.getByRole('button', { name: '清空背包' }))
    const dialog = await screen.findByRole('dialog', { name: '确认清空背包' })
    expect(dialog).toHaveTextContent('将删除 Steve 背包中的全部物品，包括穿戴的装备')
    expect(dialog).toHaveTextContent('物品会被永久删除，无法撤销')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(mockAction).not.toHaveBeenCalled()
  })

  it('明确失败显示一次失败回执，网络断线或 50305 只提示结果未确认', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer())
    mockAction.mockRejectedValueOnce(new Error('RCON 连接失败'))
    await user.click(screen.getByRole('button', { name: '加入白名单' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('加入白名单失败：网络错误'),
    )
    expect(toast.warning).not.toHaveBeenCalled()

    vi.clearAllMocks()
    mockAction.mockRejectedValueOnce(new NetworkError('response lost'))
    await user.click(screen.getByRole('button', { name: '加入白名单' }))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('加入白名单结果未确认'),
      ),
    )
    expect(toast.error).not.toHaveBeenCalled()

    vi.clearAllMocks()
    mockAction.mockRejectedValueOnce(
      new ApiError(ErrorCode.COMMAND_UNCONFIRMED, 503, '未收到游戏回执', null),
    )
    await user.click(screen.getByRole('button', { name: '加入白名单' }))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('加入白名单结果未确认'),
      ),
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument()
  })
})
