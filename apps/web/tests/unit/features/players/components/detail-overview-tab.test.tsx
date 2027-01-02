import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { Player } from '@/api/types'
import type { QueryPhase } from '@/lib/query-phase'
import { TooltipProvider } from '@/components/ui/tooltip'
import { OverviewTab } from '@/features/players/components/detail-overview-tab'
import type { BanRecord } from '@/api/types'

function makePlayer(overrides: Partial<Player>): Player {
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
    respawnKnown: false,
    sessionId: overrides.isOnline ? `session-${overrides.name ?? 'Steve'}` : null,
    statsVersion: 0,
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

function renderOverview(player: Player, bansPhase: QueryPhase = 'ready', bans: BanRecord[] = []) {
  return render(
    <TooltipProvider>
      <OverviewTab
        instanceId="demo"
        player={player}
        isRconConnected={false}
        listWriteDisabledReason="需要通道"
        commandWriteDisabledReason="需要 RCON 连接"
        bans={bans}
        bansPhase={bansPhase}
        bansError={bansPhase === 'failed' ? new Error('boom') : null}
        onRetryBans={() => {}}
        onAction={async () => {}}
        onOpenBanDialog={() => {}}
      />
    </TooltipProvider>,
  )
}

describe('概览读数与处境', () => {
  it.each([
    [9.5, 20, false, true],
    [10, 20, true, false],
    [12, 20, false, false],
    [5, 16, true, true],
    [3, null, true, false],
    [null, 20, true, false],
  ] as const)('生命 %s/%s，燃烧 %s，低血 %s：两种提醒独立', (health, maxHealth, isBurning, low) => {
    renderOverview(makePlayer({ isOnline: true, health, maxHealth, isBurning }))
    expect(Boolean(screen.queryByText(/生命不足一半/))).toBe(low)
    expect(Boolean(screen.queryByText(/治疗不会解除燃烧/))).toBe(isBurning)
    expect(screen.getByRole('button', { name: '治疗' })).toHaveAttribute(
      'data-variant',
      low ? 'default' : 'secondary',
    )
  })

  it('生命上限未知时保留当前值和独立零读数，只有已知量程才画刻度', () => {
    renderOverview(makePlayer({ isOnline: true, health: 6, hunger: 0, armor: 15, xpLevel: 0 }))
    expect(screen.getByText(/生命上限未知/)).toBeVisible()
    expect(screen.getByText('生命').parentElement).toHaveTextContent('6 / —')
    expect(screen.getByText('等级').parentElement).toHaveTextContent('0 级')
    expect(screen.queryByRole('meter', { name: '生命' })).not.toBeInTheDocument()
    expect(screen.getByRole('meter', { name: '饥饿' })).toHaveAttribute('aria-valuenow', '0')
    expect(screen.getByRole('meter', { name: '护甲' })).toHaveAttribute('aria-valuenow', '15')
    expect(screen.getByRole('meter', { name: '护甲' }).children[7]?.firstElementChild).toHaveStyle({
      width: '50%',
    })
  })

  it('自定义上限下，图形刻度不舍入原始生命值，也不把冻结当作燃烧', () => {
    renderOverview(makePlayer({ isOnline: true, health: 0, maxHealth: 32, isFrozen: true }))
    const meter = screen.getByRole('meter', { name: '生命' })
    expect(meter).toHaveAttribute('aria-valuemax', '32')
    expect(meter).toHaveAttribute('aria-valuenow', '0')
    expect(meter.children).toHaveLength(10)
    expect(screen.getByText('冻结中')).toBeVisible()
    expect(screen.queryByText(/燃烧/)).not.toBeInTheDocument()
  })

  it.each([
    ['overworld', '主世界'],
    ['nether', '下界'],
    ['end', '末地'],
  ] as const)('位置合并 %s 和坐标', (dimension, label) => {
    renderOverview(makePlayer({ isOnline: true, dimension, position: { x: -238, y: 67, z: 105 } }))
    const where = screen.getByRole('group', { name: '当前位置' })
    expect(where).toHaveTextContent(label)
    expect(where.querySelector('[data-world]')).toHaveAttribute('data-world', dimension)
    expect(where).toHaveTextContent(/X -238.*Y 67.*Z 105/)
  })

  it('自定义维度按资源名显示，复活点未读取不冒充世界出生点', () => {
    const player = {
      ...makePlayer({
        isOnline: true,
        dimension: 'example:moon',
        spawnPoint: { x: 18, y: 70, z: 2 },
      }),
      respawnKnown: false,
    }
    renderOverview(player)
    expect(screen.getByRole('group', { name: '当前位置' })).toHaveTextContent('example:moon')
    expect(screen.getByText('复活点').parentElement).toHaveTextContent('未知')
  })

  it('已知坐标、未知维度，不显示主世界或默认插画', () => {
    renderOverview(makePlayer({ isOnline: true, position: { x: 0, y: 64, z: 0 } }))
    const where = screen.getByRole('group', { name: '当前位置' })
    expect(where).toHaveTextContent('维度未知')
    expect(where).toHaveTextContent(/X 0.*Y 64.*Z 0/)
    expect(where).not.toHaveTextContent('主世界')
  })

  it('离线位置与生命均是历史，过往行为不参与当前告警；档案可展开', async () => {
    const user = userEvent.setup()
    renderOverview(
      makePlayer({ dimension: 'end', health: 2, maxHealth: 20, isBurning: true, ip: '192.0.2.3' }),
    )
    expect(screen.getByRole('group', { name: '最后记录的位置' })).toHaveTextContent('末地')
    expect(screen.getByText('最后在线')).toBeVisible()
    expect(screen.getByText(/离线期间无法获取实时状态/)).toBeVisible()
    expect(screen.queryByText(/燃烧|生命不足一半/)).not.toBeInTheDocument()
    await user.click(screen.getByText('更多资料与封禁记录'))
    expect(screen.getByText('192.0.2.3')).toBeVisible()
    expect(screen.getByText('上次记录的生命').parentElement).toHaveTextContent('2 / 20')
  })
})

describe('OverviewTab 生产契约回归', () => {
  it.each(['loading', 'stale'] as const)('封禁记录 %s 时不能给出无记录的结论', (phase) => {
    renderOverview(makePlayer({}), phase)
    expect(screen.queryByText('无封禁记录')).not.toBeInTheDocument()
    expect(
      screen.getByText(phase === 'loading' ? /封禁记录加载中/ : /封禁记录更新失败/),
    ).toBeVisible()
  })

  it('已生效的 IP 封禁前置，名单不可写时不能解封', async () => {
    const user = userEvent.setup()
    renderOverview(makePlayer({ ip: '192.0.2.4' }), 'ready', [
      {
        targetType: 'ip',
        target: '192.0.2.4',
        isActive: true,
        isPermanent: true,
        reason: '测试',
        createdAt: null,
        expiresAt: null,
        expired: false,
      },
    ])
    expect(screen.getByText('IP 封禁中')).toBeVisible()
    await user.click(screen.getByText('更多资料与封禁记录'))
    const bans = screen.getByRole('group', { name: '封禁记录' })
    expect(within(bans).getByRole('button', { name: '解封' })).toBeDisabled()
  })

  it('封禁查询失败时不得渲染「无封禁记录」——请求故障不能伪装成「该玩家干净」的结论', () => {
    renderOverview(makePlayer({}), 'failed')
    expect(screen.queryByText('无封禁记录')).not.toBeInTheDocument()
    expect(screen.getByText(/封禁记录加载失败/)).toBeInTheDocument()
  })

  it('真实服务端契约：无 potionEffects/ipHistory 字段（undefined）渲染不崩溃', () => {
    // 模拟真实详情接口 JSON：这两个键根本不存在（= undefined），
    // 类型断言仅为通过编译——运行时形态与生产一致
    const minimal = {
      ...makePlayer({}),
      potionEffects: undefined,
      ipHistory: undefined,
    } as unknown as Player
    renderOverview(minimal)
    expect(screen.getByText('玩家档案')).toBeInTheDocument()
    expect(screen.queryByText('IP 登录历史')).not.toBeInTheDocument()
  })

  it('在线玩家同样缺 potionEffects（isOnline=true 分支）不崩溃', () => {
    const minimal = {
      ...makePlayer({ isOnline: true, isSleeping: true, isAfk: true }),
      potionEffects: undefined,
      ipHistory: undefined,
    } as unknown as Player
    renderOverview(minimal)
    expect(screen.getByText('玩家档案')).toBeInTheDocument()
    expect(screen.queryByText('药水效果')).not.toBeInTheDocument()
  })

  it('提供字段时展示 IP 登录历史', () => {
    renderOverview(
      makePlayer({
        ipHistory: [{ ip: '203.0.113.1', lastSeen: '2024-06-01', count: 2 }],
      }),
    )
    expect(screen.getByText('IP 登录历史')).toBeInTheDocument()
    expect(screen.getByText('203.0.113.1')).toBeInTheDocument()
  })
})

describe('封禁状态文案：结束原因由服务端判定', () => {
  const lifted = (overrides: Partial<BanRecord> = {}): BanRecord => ({
    targetType: 'player',
    target: 'Steve',
    reason: '恶意破坏',
    isActive: false,
    isPermanent: false,
    expiresAt: Date.parse('2026-09-01T00:00:00Z'),
    expired: false,
    createdAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  })

  it('提前解封、且原到期时间已过：不写成「已到期」（结束原因是解封，不是时间）', () => {
    renderOverview(makePlayer({}), 'ready', [lifted()])

    expect(screen.queryByText(/已到期/)).not.toBeInTheDocument()
  })

  it('服务端判定为到期结束：才写「已到期」', () => {
    renderOverview(makePlayer({}), 'ready', [lifted({ expired: true })])

    expect(screen.getByText(/已到期/)).toBeInTheDocument()
  })

  it('谁封的：原版条目带 source 时随行展示', () => {
    renderOverview(makePlayer({}), 'ready', [lifted({ source: 'Server' })])

    expect(screen.getByText(/来源 Server/)).toBeInTheDocument()
  })

  it('旧文件缺 source：不出现来源段', () => {
    renderOverview(makePlayer({}), 'ready', [lifted()])

    expect(screen.queryByText(/来源 /)).not.toBeInTheDocument()
  })
})
