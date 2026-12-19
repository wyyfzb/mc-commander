import { describe, it, expect, beforeEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { DEFAULT_PLAYERS_FILTER, usePlayersUiStore } from '@/features/players/store'
import { MemoryRouter } from 'react-router'
import {
  HostResourcesCard,
  PlayersCard,
  RuntimeInfoCard,
  tpsColor,
} from '@/features/dashboard/components/stat-cards'
import { useServerStore } from '@/stores/server'
import { mockInstanceStatus } from '@tests/support/handlers'
import { formatStartTime } from '@/lib/format'

/**
 * 统计卡组件测试：TPS 阈值变色 / 资源卡三行 / 在线玩家整行可点 / 运行信息
 */

function setState(status = mockInstanceStatus) {
  useServerStore.setState({
    status,
    systemStats: {
      cpuUsage: 12.5,
      memoryUsage: 4.2,
      totalMemory: 16,
      memoryPercent: 26.3,
      cpuCores: 4,
      loadAvg: [0.1],
      uptime: 86400,
    },
    instanceId: 'demo',
    socketConnected: true,
    lastStatusEvent: null,
  })
}

describe('tpsColor 阈值规则（≥19 健康 / 15-19 卡顿 / <15 严重）', () => {
  it('阈值分档', () => {
    expect(tpsColor(20, true)).toBe('text-mcs-success-fg')
    expect(tpsColor(19, true)).toBe('text-mcs-success-fg')
    expect(tpsColor(18, true)).toBe('text-mcs-warning-fg')
    expect(tpsColor(15, true)).toBe('text-mcs-warning-fg')
    expect(tpsColor(14, true)).toBe('text-mcs-error-fg')
  })

  it('未运行或 TPS 缺失 → 灰', () => {
    expect(tpsColor(null, false)).toBe('text-mcs-text-muted')
    expect(tpsColor(20, false)).toBe('text-mcs-text-muted')
  })
})

describe('HostResourcesCard 资源卡', () => {
  beforeEach(() => setState())

  it('整机 CPU/内存/磁盘数值与进度条', () => {
    render(<HostResourcesCard />)
    expect(screen.getByText('12.5%')).toBeInTheDocument()
    expect(screen.getByText('4 核')).toBeInTheDocument()
    expect(screen.getByText('4.2')).toBeInTheDocument()
    expect(screen.getByText((content) => content.includes('/ 16 GB'))).toBeInTheDocument()
    expect(screen.getByText('磁盘')).toBeInTheDocument()
    // 进度条语义：只有拿到数据的行才是 progressbar（本夹具无 diskUsage，磁盘行不带语义）
    expect(screen.getAllByRole('progressbar')).toHaveLength(2)
  })

  it('整机读数与实例快照独立，各资源有独立的读屏名称并保留采样精度', () => {
    useServerStore.setState({ status: null })
    render(<HostResourcesCard />)
    expect(screen.getByRole('progressbar', { name: 'CPU 使用率' })).toHaveAttribute(
      'aria-valuenow',
      '12.5',
    )
    expect(screen.getByRole('progressbar', { name: '内存 使用率' })).toHaveAttribute(
      'aria-valuenow',
      '26.3',
    )
  })

  it('整机数据未到：CPU/内存显示「暂无数据」，不拿服务器口径（进程 RSS / 整机总量）顶替', () => {
    // 服务器状态在（status 有 memoryUsage=3.2 / cpuUsage），但 /system-stats 尚未送达
    useServerStore.setState({ systemStats: null })
    render(<HostResourcesCard />)

    // 混用会渲染成「进程 RSS / 整机总量」的失真比例与百分比
    expect(screen.getAllByText('暂无数据')).toHaveLength(3)
    expect(screen.queryByText('3.2')).not.toBeInTheDocument()
    expect(screen.queryByText((content) => content.includes('/ 16 GB'))).not.toBeInTheDocument()
    // 无数据的行不得暴露进度语义：否则读屏播报「0%」，与可见文案「暂无数据」互相矛盾
    expect(screen.queryAllByRole('progressbar')).toHaveLength(0)
  })

  it.each([
    { totalMemory: 0, memoryUsage: 0 },
    { totalMemory: -1, memoryUsage: 0 },
    { totalMemory: 16, memoryUsage: -1 },
  ])('缺少有效读数（$memoryUsage / $totalMemory）时不显示内存百分比或进度', (memory) => {
    const stats = useServerStore.getState().systemStats!
    useServerStore.setState({ systemStats: { ...stats, ...memory, memoryPercent: 0 } })
    render(<HostResourcesCard />)
    expect(screen.getAllByText('暂无数据')).toHaveLength(2)
    expect(screen.queryByText('0.0%')).not.toBeInTheDocument()
    expect(screen.getAllByRole('progressbar')).toHaveLength(1)
  })

  it('总量有效时保留真实的 0% 用量', () => {
    const stats = useServerStore.getState().systemStats!
    useServerStore.setState({ systemStats: { ...stats, memoryUsage: 0, memoryPercent: 0 } })
    render(<HostResourcesCard />)
    expect(screen.getByText('0.0%')).toBeInTheDocument()
    expect(screen.getByText('0.0')).toBeInTheDocument()
    expect(screen.getAllByRole('progressbar')[1]).toHaveAttribute('aria-valuenow', '0')
  })
})

describe('PlayersCard 在线名单', () => {
  beforeEach(() => setState())

  const renderCard = () =>
    render(
      <MemoryRouter>
        <PlayersCard />
      </MemoryRouter>,
    )

  it('正常态：online/max + OP 徽章 + 每行直达详情 + 入睡/清醒计数', () => {
    renderCard()
    // 主数字分母独立节点（值大/分母小淡的分层排版），分别断言
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText('/20')).toBeInTheDocument()
    expect(screen.getByText('OP 1/3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看 Steve 详情' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看 Alex 详情' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看 Bot_farm1 详情' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看全部玩家' })).toBeInTheDocument()
    expect(screen.getAllByText('入睡').length).toBeGreaterThan(0)
    expect(screen.getAllByText('清醒').length).toBeGreaterThan(0)
  })

  it('查看全部玩家清空搜索、状态、游戏模式和维度筛选', () => {
    usePlayersUiStore
      .getState()
      .setFilter({ q: 'Steve', mode: 'op', gameMode: 'creative', dimension: 'the_nether' })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: '查看全部玩家' }))
    expect(usePlayersUiStore.getState().filter).toEqual(DEFAULT_PLAYERS_FILTER)
  })

  it('无玩家 + 运行中 → 「暂无玩家在线」', () => {
    setState({
      ...mockInstanceStatus,
      playerCount: 0,
      opCount: 0,
      opNames: [],
      sleepingPlayers: 0,
      sleepingPlayerNames: [],
      awakePlayerNames: [],
    })
    renderCard()
    expect(screen.getByText('暂无玩家在线')).toBeInTheDocument()
  })

  it('无玩家 + 停止 → 「服务器已停止，暂无玩家数据」', () => {
    setState({
      ...mockInstanceStatus,
      isRunning: false,
      startupState: 'stopped',
      playerCount: 0,
      opCount: 0,
      opNames: [],
      sleepingPlayers: 0,
      sleepingPlayerNames: [],
      awakePlayerNames: [],
    })
    renderCard()
    expect(screen.getByText('服务器已停止，暂无玩家数据')).toBeInTheDocument()
  })

  it('已有在线人数但明细缺失时，不从 RCON 配置推断无人在线或强制用户启用 RCON', () => {
    setState({
      ...mockInstanceStatus,
      capabilities: { rcon: false, msmp: true, msmpPush: true },
      sleepingPlayerNames: [],
      awakePlayerNames: [],
    })
    renderCard()
    expect(screen.getByText('暂无玩家明细')).toBeInTheDocument()
    expect(screen.queryByText('暂无玩家在线')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '前往服务器属性' })).not.toBeInTheDocument()
  })

  it.each(['starting', 'unknown'] as const)(
    '状态 %s 不展示未确认的在线名单或 OP 数',
    (startupState) => {
      setState({ ...mockInstanceStatus, startupState })
      renderCard()
      expect(screen.getByText('尚未确认在线玩家')).toBeInTheDocument()
      expect(screen.queryByText('OP 1/3')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '查看 Steve 详情' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: '查看全部玩家' })).toBeEnabled()
    },
  )

  it('已切换服务器但快照仍来自上一服务器时不显示该快照', () => {
    useServerStore.setState({ instanceId: '另一个服务器' })
    renderCard()
    expect(screen.getByText('尚未确认在线玩家')).toBeInTheDocument()
    expect(screen.queryByText('服务器已停止，暂无玩家数据')).not.toBeInTheDocument()
    expect(screen.queryByText('OP 1/3')).not.toBeInTheDocument()
  })
})

describe('RuntimeInfoCard', () => {
  beforeEach(() => setState())

  it.each([
    [20, '健康', 'text-mcs-success-fg'],
    [17, '卡顿', 'text-mcs-warning-fg'],
    [14, '严重卡顿', 'text-mcs-error-fg'],
  ] as const)('TPS %s 的结论与分级一致', (tps, label, color) => {
    setState({ ...mockInstanceStatus, tps })
    render(<RuntimeInfoCard />)
    expect(screen.getByText(label)).toHaveClass(color)
    expect(screen.getByText(tps.toFixed(1))).toBeInTheDocument()
  })

  it.each([
    { isRunning: true, tps: null },
    { isRunning: false, tps: 0 },
  ])('未运行或未采样不判断 TPS 健康程度', (sample) => {
    setState({ ...mockInstanceStatus, ...sample })
    render(<RuntimeInfoCard />)
    expect(screen.getByText('TPS 暂无读数')).toBeInTheDocument()
    expect(screen.queryByText(/健康|卡顿/)).not.toBeInTheDocument()
  })

  it('只有每刻耗时时不代填 TPS，停服后不显示留存耗时', () => {
    setState({ ...mockInstanceStatus, tps: null, mspt: 0.4 })
    render(<RuntimeInfoCard />)
    expect(screen.getByText('每刻 0.4 ms')).toBeVisible()
    expect(screen.getByText('TPS 暂无读数')).toBeVisible()
    act(() =>
      setState({
        ...mockInstanceStatus,
        tps: null,
        mspt: 0.4,
        isRunning: false,
        startupState: 'stopped',
      }),
    )
    expect(screen.queryByText('每刻 0.4 ms')).toBeNull()
  })

  it('显示本次运行时长/累计运行/启动时间/上次存档', () => {
    render(<RuntimeInfoCard />)
    expect(screen.getByText('2h 0m')).toBeInTheDocument() // 7200s
    expect(screen.getByText('1d 0h')).toBeInTheDocument() // 86400s=1天整
    expect(screen.getByText('上次存档')).toBeInTheDocument()
    // 上次存档改绝对时间显示（「5分钟前」类模糊值降级为悬停提示）
    expect(screen.getByText(formatStartTime(mockInstanceStatus.lastSave))).toBeInTheDocument()
    expect(screen.queryByText('5分钟前')).not.toBeInTheDocument()
    expect(screen.getByText('本次运行')).toBeInTheDocument()
  })

  it('进程时长不等于就绪：未确认就绪时不评价 TPS，明确停机才显示未运行', () => {
    setState({ ...mockInstanceStatus, startupState: 'starting' })
    render(<RuntimeInfoCard />)
    expect(screen.getByText('2h 0m')).toBeInTheDocument()
    expect(screen.queryByText('健康')).not.toBeInTheDocument()
    act(() => setState({ ...mockInstanceStatus, startupState: 'unknown' }))
    expect(screen.queryByText('健康')).not.toBeInTheDocument()
    act(() => setState({ ...mockInstanceStatus, startupState: 'ready' }))
    expect(screen.getByText('健康')).toBeInTheDocument()
    act(() =>
      setState({ ...mockInstanceStatus, isRunning: false, startupState: 'stopped', uptime: 0 }),
    )
    expect(screen.getByText('未运行')).toBeInTheDocument()
  })

  it('状态刷新失败保留上次读数，不评价当前健康程度', () => {
    render(<RuntimeInfoCard stale />)
    expect(screen.getByText('读数可能已过期')).toBeInTheDocument()
    expect(screen.queryByText(/健康|卡顿/)).not.toBeInTheDocument()
  })
})
