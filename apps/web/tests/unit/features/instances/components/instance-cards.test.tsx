/**
 * InstanceCards 测试：
 * 卡片渲染（名称/状态文本/版本 mono 徽章）/ 状态点 token / 当前徽章 + 无切换按钮 /
 * 操作行收敛（主操作两个 + 操作菜单）/ 切换·服务器设置·升级·卸载回调 /
 * 卸载中禁用（他卡不受影响）/ 详情加载骨架 / 空态 + 部署入口 /
 * 反复退出时可重试启动并跳转到对应服务器排障。
 * mock 数据为结构占位虚构（虚构服务器名/版本），严禁真实服务器信息
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { Toaster } from 'sonner'
import type { ReactElement } from 'react'
import {
  InstanceCards,
  type InstanceCardsProps,
} from '@/features/instances/components/instance-cards'
import { mockInstanceStatus } from '@tests/support/handlers'
import { FALLBACK_POLL_INTERVAL_MS } from '@/api/queries'
import { useUpgradeStore } from '@/stores/upgrade'
import { useRestartPendingStore } from '@/stores/restart-pending'
import { useServerStore } from '@/stores/server'
import type { InstanceStatus, InstanceSummary } from '@/api/types'
import type { ReachabilityState } from '@/lib/mc-reachability'

// ── 虚构占位数据（虚构服务器名，非真实服务器）──────────────────

const alpha = {
  id: 'alpha',
  name: '虚构甲服',
  isRunning: true,
  startupState: 'ready',
  playerCount: 3,
} as const satisfies InstanceSummary
const beta = {
  id: 'beta',
  name: '虚构乙服',
  isRunning: false,
  startupState: 'stopped',
  playerCount: 0,
} as const satisfies InstanceSummary
const readyDetail = { ...mockInstanceStatus, startupState: 'ready' } as const

/** 打开某张卡的「操作菜单」（radix 触发器吃 pointerdown，须走 userEvent） */
async function openMenu(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('button', { name: `${name} 操作菜单` }))
}

function renderCards(ui: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        {ui}
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function trippedDetail(overrides: Partial<InstanceStatus> = {}): InstanceStatus {
  return {
    ...mockInstanceStatus,
    id: 'alpha',
    name: '虚构甲服',
    circuitBreakerTripped: true,
    consecutiveCrashes: 3,
    ...overrides,
  }
}

function baseProps(overrides: Partial<InstanceCardsProps> = {}): InstanceCardsProps {
  return {
    instances: [alpha, beta],
    currentId: null,
    detailStatuses: {
      alpha: { ...mockInstanceStatus, id: 'alpha', name: '虚构甲服', mcVersion: '1.21.4' },
    },
    loadingIds: new Set<string>(),
    detailErrorIds: new Set<string>(),
    onRetryDetail: vi.fn(),
    uninstallingId: null,
    onSwitch: vi.fn(),
    onOpenSettings: vi.fn(),
    onUpgrade: vi.fn(),
    onUninstall: vi.fn(),
    onStart: vi.fn(),
    onStop: vi.fn(),
    onRestart: vi.fn(),
    startingId: null,
    stoppingId: null,
    phaseById: {},
    onDeploy: vi.fn(),
    onCheckReachability: vi.fn(),
    checkingReachabilityId: null,
    ...overrides,
  }
}

// ── 卡片渲染 ──────────────────────────────────────────────────────

describe('InstanceCards', () => {
  beforeEach(() => {
    useUpgradeStore.setState({ progress: {} })
  })

  afterEach(() => {
    useUpgradeStore.setState({ progress: {} })
  })

  it('就绪状态紧邻名称，在线人数只在指标中出现一次', () => {
    renderCards(<InstanceCards {...baseProps()} />)

    expect(screen.getByText('虚构甲服')).toBeInTheDocument()
    expect(screen.getByText('虚构乙服')).toBeInTheDocument()
    expect(screen.getByText('已就绪')).toBeInTheDocument()
    expect(screen.getByText('已停止')).toBeInTheDocument()
    const card = within(screen.getByRole('group', { name: '虚构甲服' }))
    expect(card.getByText('在线').parentElement).toHaveTextContent('3')
    expect(card.queryByText(/人在线/)).not.toBeInTheDocument()
  })

  it.each([
    ['starting', '启动中'],
    ['unknown', '就绪未知'],
  ] as const)('%s 不展示残留在线人数、TPS 和可达性结论，仍可停止', async (startupState, label) => {
    const user = userEvent.setup()
    const instance = { ...alpha, startupState }
    const props = baseProps({
      instances: [instance],
      detailStatuses: { alpha: { ...readyDetail, reachability: 'reachable' } },
      phaseById: startupState === 'starting' ? { alpha: 'starting' } : {},
      startingId: startupState === 'starting' ? alpha.id : null,
    })
    renderCards(<InstanceCards {...props} />)

    const card = within(screen.getByRole('group', { name: alpha.name }))
    expect(card.getByText(label)).toBeVisible()
    expect(card.getByText('在线').parentElement).toHaveTextContent('—')
    expect(card.getByText('TPS').parentElement).toHaveTextContent('—')
    expect(card.getByText('3.2 GB')).toBeVisible()
    expect(card.queryByText('外网可连')).not.toBeInTheDocument()
    expect(card.queryByText('外网可以连进来')).not.toBeInTheDocument()
    expect(card.queryByRole('button', { name: '检测玩家能否连进来' })).not.toBeInTheDocument()
    await user.click(card.getByRole('button', { name: '停止 虚构甲服' }))
    expect(props.onStop).toHaveBeenCalledExactlyOnceWith(instance)
  })

  it('世界指标走 formatWorldSize 统一格式化（mock worldSize=1.2 → 1.2 GB）', () => {
    renderCards(<InstanceCards {...baseProps()} />)
    // 有详情的卡显示格式化值；无详情卡显示 —（数量随 fixture detailStatuses 覆盖度变化，≥1 即证明格式化生效）
    expect(screen.getAllByText('1.2 GB').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('1.2GB')).not.toBeInTheDocument()
  })

  it('内存指标带 GB 单位，与同行「世界」口径一致（标签不写「JVM 堆」：字段实为进程内存）', () => {
    renderCards(<InstanceCards {...baseProps()} />)
    expect(screen.getAllByText('3.2 GB').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('3.2G')).not.toBeInTheDocument()
    expect(screen.queryByText('JVM 堆')).not.toBeInTheDocument()
  })

  it('统计未就绪（memoryUsage=0）时内存显示 —，不报「0 GB」', () => {
    // 只渲染甲服：乙服无详情也会渲染一枚「内存」标签，两枚会让 getByText 歧义
    renderCards(
      <InstanceCards
        {...baseProps({
          instances: [alpha],
          detailStatuses: {
            alpha: { ...mockInstanceStatus, id: 'alpha', name: '虚构甲服', memoryUsage: 0 },
          },
        })}
      />,
    )
    // 运行中却显示 0 GB 会被读成「内存耗光」；世界大小同行的缺省写法就是 —
    expect(screen.queryByText('0 GB')).not.toBeInTheDocument()
    expect(screen.getByText('内存').parentElement).toHaveTextContent('—')
  })

  it('升级中徽标：store 有非终态进度时显示', () => {
    act(() => {
      useUpgradeStore.setState({
        progress: {
          alpha: { instanceId: 'alpha', stage: 'download', percent: 40, detail: '', timestamp: 1 },
        },
      })
    })
    renderCards(<InstanceCards {...baseProps()} />)

    // 仅甲服有升级进度，徽标唯一
    expect(screen.getAllByText('升级中')).toHaveLength(1)
  })

  it('升级终态残留不误显示升级中徽标', () => {
    act(() => {
      useUpgradeStore.setState({
        progress: {
          alpha: {
            instanceId: 'alpha',
            stage: 'completed',
            percent: 100,
            detail: '',
            timestamp: 1,
          },
        },
      })
    })
    renderCards(<InstanceCards {...baseProps()} />)

    expect(screen.queryByText('升级中')).not.toBeInTheDocument()
  })

  it('取消终态同样算终态：不残留升级中徽标（判据与弹窗/WS 同源）', () => {
    act(() => {
      useUpgradeStore.setState({
        progress: {
          alpha: {
            instanceId: 'alpha',
            stage: 'cancelled',
            percent: 0,
            detail: '已取消，服务器保持 1.21.1',
            timestamp: 1,
          },
        },
      })
    })
    renderCards(<InstanceCards {...baseProps()} />)

    expect(screen.queryByText('升级中')).not.toBeInTheDocument()
  })

  it('版本徽章：detailStatuses 有 mcVersion 显示 mono 徽章，缺失不显示', () => {
    const { container } = renderCards(<InstanceCards {...baseProps()} />)

    // alpha 有详情 → 显示版本徽章（mono）
    expect(screen.getByText('1.21.4')).toBeInTheDocument()
    const badge = container.querySelector('[data-instance-id="alpha"] .font-mono') as HTMLElement
    expect(badge).not.toBeNull()
    expect(badge?.classList.contains('font-mono')).toBe(true)
    // beta 无详情 → 无版本徽章
    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    expect(betaCard?.querySelector('.font-mono')).toBeNull()
  })

  it('状态点：运行中 success token / 停止 muted token', () => {
    const { container } = renderCards(<InstanceCards {...baseProps()} />)
    const runningDot = container.querySelector('[data-instance-status="ready"]') as HTMLElement
    expect(runningDot.classList.contains('bg-mcs-success-fg')).toBe(true)
    const stoppedDot = container.querySelector('[data-instance-status="stopped"]') as HTMLElement
    expect(stoppedDot.classList.contains('bg-mcs-text-muted')).toBe(true)
  })

  it('卡片外沿：当前服务器 accent 边，非当前服务器沿用容器边', () => {
    const { container } = renderCards(<InstanceCards {...baseProps({ currentId: 'alpha' })} />)
    const alphaCard = container.querySelector('[data-instance-id="alpha"]') as HTMLElement
    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    expect(alphaCard.classList.contains('border-mcs-accent-border')).toBe(true)
    expect(betaCard.classList.contains('border-mcs-border-container')).toBe(true)
    // 非当前分支不得把基座的容器边覆盖回发丝线
    expect(betaCard.classList.contains('border-mcs-border-muted')).toBe(false)
  })

  it('服务器固定色相标识：左缘色条逐卡按 id 取槽（类名钉死，映射漂移即红）', () => {
    const { container } = renderCards(<InstanceCards {...baseProps()} />)
    const alphaCard = container.querySelector('[data-instance-id="alpha"]') as HTMLElement
    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    // 色条与状态点是两个不同来源：色条只回答「哪个服务器」，状态点回答「运行/停止」
    const alphaBar = alphaCard.querySelector('[data-instance-hue]')
    const betaBar = betaCard.querySelector('[data-instance-hue]')
    // 字面量断言（不调 instanceHueFillClass 自证）：alpha → slot 4、beta → slot 6
    expect(alphaBar).toHaveClass('bg-mcs-identity-4')
    expect(betaBar).toHaveClass('bg-mcs-identity-6')
    expect(alphaBar).toHaveAttribute('aria-hidden')
    // 不得与语义色混淆：色条不携带 success/error 状态类（语义色声明源只有 tone.ts）
    expect(alphaBar).not.toHaveClass('bg-mcs-success-fg')
    expect(alphaBar).not.toHaveClass('bg-mcs-error-fg')
  })

  it('详情加载中：仅该卡版本徽章位置显示骨架占位（他卡不受影响）', () => {
    const { container } = renderCards(
      <InstanceCards {...baseProps({ loadingIds: new Set(['alpha']) })} />,
    )
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBe(1)
    expect(screen.queryByText('1.21.4')).not.toBeInTheDocument()
    // beta 卡无骨架（详情未在途）
    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    expect(betaCard?.querySelector('[data-slot="skeleton"]')).toBeNull()
  })

  it('当前服务器：accent 徽章显示「当前」，且无切换按钮；其他服务器有切换按钮', () => {
    renderCards(<InstanceCards {...baseProps({ currentId: 'alpha' })} />)

    expect(screen.getByText('当前')).toBeInTheDocument()
    // accent 与 success 同为品牌绿：当前徽章必须有 Check 图标这一非颜色载体
    const currentBadge = screen.getByText('当前').closest('[data-status-pill]') as HTMLElement
    expect(currentBadge.querySelector('svg')).not.toBeNull()
    expect(screen.queryByRole('button', { name: '切换到 虚构甲服' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '切换到 虚构乙服' })).toBeInTheDocument()
  })

  it('点击「切换」回调 onSwitch 并携带该服务器', () => {
    const onSwitch = vi.fn()
    renderCards(<InstanceCards {...baseProps({ onSwitch })} />)

    fireEvent.click(screen.getByRole('button', { name: '切换到 虚构乙服' }))
    expect(onSwitch).toHaveBeenCalledTimes(1)
    expect(onSwitch).toHaveBeenCalledWith(beta)
  })

  // ── 操作行收敛────────────────────────────────────────────

  /* 运行中恒有「停止」与「重启」两枚：两者后果不同（停止中断服务、重启不停服），
     一枚顶替另一枚就会剥夺另一种操作——有待重启时尤其不能拿掉「停止」 */
  it('运行中恒给停止与重启两枚操作，已停止只给启动', () => {
    const { container } = renderCards(<InstanceCards {...baseProps()} />)
    const card = (id: string) =>
      container.querySelector(`[data-instance-id="${id}"]`) as HTMLElement

    // 卡片里另有两类按钮：玩家连接地址的复制键（地址行）与可达性检测键（运行中才有）
    const labels = (id: string) =>
      within(card(id))
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim() ?? '')
    expect(labels('alpha')).toEqual([
      '复制 虚构甲服 的玩家连接地址',
      '检测玩家能否连进来',
      '停止 虚构甲服',
      '重启 虚构甲服',
      '切换到 虚构甲服',
      '虚构甲服 操作菜单',
    ])
    // beta 没有详情数据：地址行不渲染（地址未知时不编造），故也没有复制键
    expect(labels('beta')).toEqual(['启动 虚构乙服', '切换到 虚构乙服', '虚构乙服 操作菜单'])
  })

  it('当前服务器只剩启停 + 操作菜单（无切换主操作）', () => {
    const { container } = renderCards(<InstanceCards {...baseProps({ currentId: 'alpha' })} />)
    const card = container.querySelector('[data-instance-id="alpha"]') as HTMLElement

    expect(
      within(card)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim() ?? ''),
    ).toEqual([
      '复制 虚构甲服 的玩家连接地址',
      '检测玩家能否连进来',
      '停止 虚构甲服',
      '重启 虚构甲服',
      '虚构甲服 操作菜单',
    ])
  })

  /* 横幅说「重启服务器后生效」，出口必须在这张卡上——只说「重启」而不给入口，
     用户得自己想明白「停止 + 启动」与重启等价，而那件事带停机窗口 */
  it('有待重启时仍保留「停止」，重启与停止各自触发对应的回调', async () => {
    const user = userEvent.setup()
    const onRestart = vi.fn()
    const onStop = vi.fn()
    useRestartPendingStore.setState({ pending: { alpha: Date.now() } })
    const { container } = renderCards(<InstanceCards {...baseProps({ onRestart, onStop })} />)
    const card = container.querySelector('[data-instance-id="alpha"]') as HTMLElement

    expect(
      within(card)
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label') ?? b.textContent?.trim() ?? ''),
    ).toEqual([
      '复制 虚构甲服 的玩家连接地址',
      '检测玩家能否连进来',
      '停止 虚构甲服',
      '重启 虚构甲服',
      '切换到 虚构甲服',
      '虚构甲服 操作菜单',
    ])

    await user.click(within(card).getByRole('button', { name: '重启 虚构甲服' }))
    expect(onRestart).toHaveBeenCalledWith(expect.objectContaining({ id: 'alpha' }))
    expect(onStop).not.toHaveBeenCalled()

    await user.click(within(card).getByRole('button', { name: '停止 虚构甲服' }))
    expect(onStop).toHaveBeenCalledWith(expect.objectContaining({ id: 'alpha' }))
  })

  it('操作菜单：服务器设置 / 升级版本 / 卸载服务器三项，卸载为破坏性样式且与安全项分隔', async () => {
    const user = userEvent.setup()
    renderCards(<InstanceCards {...baseProps()} />)
    await openMenu(user, '虚构乙服')

    expect(await screen.findByRole('menuitem', { name: '服务器设置' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '升级版本' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '卸载服务器' })).toHaveAttribute(
      'data-variant',
      'destructive',
    )
    // 破坏性项与安全项之间的视觉分组（收编前二者分属不同按钮，无此分组）；菜单挂在 body 上的 portal 里
    expect(document.querySelectorAll('[data-slot="dropdown-menu-separator"]')).toHaveLength(1)
  })

  it('运行中服务器的菜单不含「升级版本」（升级要求先停止）', async () => {
    const user = userEvent.setup()
    renderCards(<InstanceCards {...baseProps()} />)
    await openMenu(user, '虚构甲服')

    expect(await screen.findByRole('menuitem', { name: '服务器设置' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: '升级版本' })).not.toBeInTheDocument()
  })

  it('菜单「服务器设置」回调 onOpenSettings 并携带该服务器', async () => {
    const user = userEvent.setup()
    const onOpenSettings = vi.fn()
    renderCards(<InstanceCards {...baseProps({ onOpenSettings })} />)

    await openMenu(user, '虚构甲服')
    await user.click(await screen.findByRole('menuitem', { name: '服务器设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    expect(onOpenSettings).toHaveBeenCalledWith(alpha)
  })

  it('菜单「升级版本」回调 onUpgrade 并携带该服务器', async () => {
    const user = userEvent.setup()
    const onUpgrade = vi.fn()
    renderCards(<InstanceCards {...baseProps({ onUpgrade })} />)

    await openMenu(user, '虚构乙服')
    await user.click(await screen.findByRole('menuitem', { name: '升级版本' }))
    expect(onUpgrade).toHaveBeenCalledTimes(1)
    expect(onUpgrade).toHaveBeenCalledWith(beta)
  })

  it('菜单「卸载服务器」回调 onUninstall 并携带该服务器', async () => {
    const user = userEvent.setup()
    const onUninstall = vi.fn()
    renderCards(<InstanceCards {...baseProps({ onUninstall })} />)

    await openMenu(user, '虚构甲服')
    await user.click(await screen.findByRole('menuitem', { name: '卸载服务器' }))
    expect(onUninstall).toHaveBeenCalledTimes(1)
    expect(onUninstall).toHaveBeenCalledWith(alpha)
  })

  it('卸载中：对应卡菜单项禁用 + 「卸载中」，点击不触发；其他卡不受影响', async () => {
    const user = userEvent.setup()
    const onUninstall = vi.fn()
    renderCards(<InstanceCards {...baseProps({ uninstallingId: 'alpha', onUninstall })} />)

    // 卡片面承接在途信号（卸载反馈原挂在行内按钮上，收进菜单后靠触发器 spinner）
    expect(screen.getByRole('button', { name: '虚构甲服 操作菜单' })).toHaveAttribute(
      'aria-busy',
      'true',
    )
    expect(screen.getByRole('button', { name: '虚构乙服 操作菜单' })).not.toHaveAttribute(
      'aria-busy',
      'true',
    )

    await openMenu(user, '虚构甲服')
    // 卸载中：文案切换为「卸载中」（可访问名随内容变化）
    const uninstallAlpha = await screen.findByRole('menuitem', { name: '卸载中' })
    // radix DropdownMenuItem 的 disabled 是 aria-disabled（div 非原生 button）
    expect(uninstallAlpha).toHaveAttribute('aria-disabled', 'true')
    await user.click(uninstallAlpha)
    expect(onUninstall).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')

    // beta 菜单项仍可用
    await openMenu(user, '虚构乙服')
    const uninstallBeta = await screen.findByRole('menuitem', { name: '卸载服务器' })
    expect(uninstallBeta).not.toHaveAttribute('aria-disabled', 'true')
    expect(uninstallBeta).toHaveTextContent('卸载服务器')
    await user.click(uninstallBeta)
    expect(onUninstall).toHaveBeenCalledTimes(1)
    expect(onUninstall).toHaveBeenCalledWith(beta)
  })

  it('空态：提示文案 + 「部署新服务器」按钮触发 onDeploy', () => {
    const onDeploy = vi.fn()
    renderCards(<InstanceCards {...baseProps({ instances: [], onDeploy })} />)

    expect(screen.getByText('暂无已安装的服务器')).toBeInTheDocument()
    expect(screen.getByText('使用部署向导创建第一个服务器')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '部署新服务器' }))
    expect(onDeploy).toHaveBeenCalledTimes(1)
  })

  it('「当前」徽章只出现在当前服务器卡内', () => {
    const { container } = renderCards(<InstanceCards {...baseProps({ currentId: 'beta' })} />)

    const alphaCard = container.querySelector('[data-instance-id="alpha"]') as HTMLElement
    expect(within(alphaCard).queryByText('当前')).not.toBeInTheDocument()
    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    expect(within(betaCard).getByText('当前')).toBeInTheDocument()
  })
})

/**
 * 详情查询失败：失败必须与「本来就没有这个值」可分。
 * 只取 data/isLoading 会把 isError 静默丢掉 ⇒ 版本徽章凭空消失、指标全「—」，
 * 用户会把上游故障读成「这台机器就是没有 TPS/世界大小」。
 */
describe('InstanceCards 详情失败', () => {
  it('失败且无旧值：给失败提示 + 重试，且版本徽章显「版本未知」而非消失', () => {
    const onRetryDetail = vi.fn()
    const { container } = renderCards(
      <InstanceCards
        {...baseProps({
          detailStatuses: {},
          detailErrorIds: new Set(['beta']),
          onRetryDetail,
        })}
      />,
    )

    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    expect(within(betaCard).getByText('运行详情获取失败，上方指标不可用')).toBeInTheDocument()
    // 静默消失会让用户以为服务器没问题；「版本未知」把「取不到」与「没有」分开
    expect(within(betaCard).getByText('版本未知')).toBeInTheDocument()

    fireEvent.click(within(betaCard).getByRole('button', { name: '重试' }))
    expect(onRetryDetail).toHaveBeenCalledWith('beta')
  })

  it('他卡不受影响：未失败的卡既无失败提示也无「版本未知」', () => {
    const { container } = renderCards(
      <InstanceCards {...baseProps({ detailErrorIds: new Set(['beta']) })} />,
    )

    const alphaCard = container.querySelector('[data-instance-id="alpha"]') as HTMLElement
    expect(within(alphaCard).queryByText(/运行详情获取失败/)).not.toBeInTheDocument()
    expect(within(alphaCard).queryByText('版本未知')).not.toBeInTheDocument()
    expect(within(alphaCard).getByText('1.21.4')).toBeInTheDocument()
  })

  it('失败集不跨卡泄漏：只有卡在集里才出提示（无数据 + 未失败的卡两者皆无）', () => {
    // alpha 有 detail、beta 未失败但也没有 detail（overrides 清空 detailStatuses）。
    // 「有 detail」的卡即使失败集命中也会走 mcVersion 分支，看不出泄漏；
    // 真正的判定面是**无数据且未失败**的卡——它必须既无提示也无「版本未知」，
    // 否则说明实现用的是 detailErrorIds.size > 0 而非 .has(id)
    const { container } = renderCards(
      <InstanceCards
        {...baseProps({
          detailStatuses: {
            alpha: { ...mockInstanceStatus, id: 'alpha', name: '虚构甲服', mcVersion: '1.21.4' },
          },
          detailErrorIds: new Set(['alpha']),
        })}
      />,
    )

    const alphaCard = container.querySelector('[data-instance-id="alpha"]') as HTMLElement
    // alpha 有旧值 ⇒ 不出失败提示（同 query-phase 的 stale 口径）
    expect(within(alphaCard).queryByText(/运行详情获取失败/)).not.toBeInTheDocument()

    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    // beta 无数据、未失败 ⇒ 不得因「别卡失败」而出现任何失败痕迹
    expect(within(betaCard).queryByText(/运行详情获取失败/)).not.toBeInTheDocument()
    expect(within(betaCard).queryByText('版本未知')).not.toBeInTheDocument()
  })

  it('有旧值时保留读数，并在故障卡上提示过期和重试', () => {
    const { container } = renderCards(
      <InstanceCards
        {...baseProps({
          detailErrorIds: new Set(['alpha']),
        })}
      />,
    )

    const alphaCard = container.querySelector('[data-instance-id="alpha"]') as HTMLElement
    expect(within(alphaCard).getByText('运行详情更新失败，显示上次读数')).toBeVisible()
    expect(within(alphaCard).getByRole('button', { name: '重试' })).toBeEnabled()
    expect(within(alphaCard).getByText('1.21.4')).toBeInTheDocument()
  })
})

/**
 * 服务器级事实在屏上的常驻落点：数据刷新时机、服务器健康（低 TPS）、待重启。
 * 这三条不得落在顶栏状态点/窄屏药丸与服务器页页头横幅上——否则外壳槽位会按视口切换属性，
 * 低 TPS 还会把「面板连接状态点」染成「异常」。本组锁住：事实一律落在服务器卡片上。
 */
describe('InstanceCards 服务器事实载体（刷新时机 / 低 TPS / 待重启）', () => {
  beforeEach(() => {
    useRestartPendingStore.setState({ pending: {} })
    useServerStore.setState({ socketConnected: true })
  })

  afterEach(() => {
    useRestartPendingStore.setState({ pending: {} })
    useServerStore.setState({ socketConnected: false })
  })

  /** 单卡渲染：详情按用例覆盖（caps / tps 是这三条事实的真值来源） */
  function renderOne(
    detail: Partial<InstanceStatus> = {},
    instance: Partial<InstanceSummary> = {},
  ) {
    return renderCards(
      <InstanceCards
        {...baseProps({
          instances: [{ ...alpha, ...instance }],
          detailStatuses: {
            alpha: { ...mockInstanceStatus, id: 'alpha', name: '虚构甲服', ...detail },
          },
        })}
      />,
    )
  }

  it('推送连通 ⇒ 卡上明说「实时推送」（不是光一个「实时」，免得被读成运行状态）', () => {
    renderOne({ capabilities: { rcon: true, msmp: true, msmpPush: true } })

    const pill = screen.getByText('实时推送')
    expect(pill).toHaveAttribute('title', '实时推送已连通，服务器的状态变化会立即到达面板')
    expect(pill).toHaveAttribute('data-status-tone', 'success')
  })

  it('推送未连通 ⇒ 说「轮询刷新」，秒数取 queries 常量（写死会与真实间隔漂移）', () => {
    renderOne({ capabilities: { rcon: true, msmp: true, msmpPush: false } })

    const pill = screen.getByText('轮询刷新')
    expect(pill).toHaveAttribute(
      'title',
      `实时推送未连通，面板每 ${FALLBACK_POLL_INTERVAL_MS / 1000} 秒刷新一次状态`,
    )
    // 轮询是文档化的回落档、不是故障 ⇒ 中性档，不报警
    expect(pill).toHaveAttribute('data-status-tone', 'muted')
  })

  it('面板实时通道断开 ⇒ 两档都不给：此时轮询是否真在刷新无从判定', () => {
    useServerStore.setState({ socketConnected: false })
    renderOne({ capabilities: { rcon: true, msmp: true, msmpPush: true } })

    // 正向锚点：只有「都没出现」这类否定断言时，整卡不渲染（可编译变异）也会判绿
    expect(screen.getByText('已就绪')).toBeInTheDocument()
    expect(screen.queryByText('实时推送')).toBeNull()
    expect(screen.queryByText('轮询刷新')).toBeNull()
  })

  it('详情里没有 msmpPush 字段 ⇒ 不落药丸：宁可不说，也不说错', () => {
    // 「有详情但推送读数缺失」是卡片侧的独立门控（侧栏另有用例）；`?? false` 会把它说成「轮询刷新」
    renderOne({ capabilities: { rcon: true, msmp: false, msmpPush: undefined } as never })

    expect(screen.getByText('已就绪')).toBeInTheDocument()
    expect(screen.queryByText('轮询刷新')).toBeNull()
    expect(screen.queryByText('实时推送')).toBeNull()
  })

  it('待重启徽章只出现在置位的那台卡上', () => {
    useRestartPendingStore.setState({ pending: { alpha: Date.now() } })
    const { container } = renderCards(<InstanceCards {...baseProps()} />)

    const alphaCard = container.querySelector('[data-instance-id="alpha"]') as HTMLElement
    const betaCard = container.querySelector('[data-instance-id="beta"]') as HTMLElement
    expect(within(alphaCard).getByText('待重启')).toBeInTheDocument()
    expect(within(alphaCard).getByTitle('面板已改，重启服务器后生效')).toBeInTheDocument()
    expect(within(betaCard).queryByText('待重启')).toBeNull()
  })

  it('重启后消费（事件那一路）：清除该服务器的待重启状态后徽章消失', () => {
    useRestartPendingStore.setState({ pending: { alpha: Date.now() } })
    renderOne()
    expect(screen.getByText('待重启')).toBeInTheDocument()

    // 与 use-server-socket 收到 started 时调用的同一个动作
    act(() => useRestartPendingStore.getState().clearPending('alpha'))
    expect(screen.queryByText('待重启')).toBeNull()
  })

  it('重启后消费（详情那一路）：进程启动即按运行起点判「已生效」', () => {
    /* 2 分钟前置位；详情显示该服务器运行了 10 秒 ⇒ 运行起点晚于置位 ⇒ 那次改动已被重启消费。
       这条不依赖 WS：前端只订阅当前服务器，非当前服务器的 started 根本不会到本端 */
    useRestartPendingStore.setState({ pending: { alpha: Date.now() - 120_000 } })
    renderOne(
      { isRunning: true, startupState: 'starting', uptime: 10 },
      { startupState: 'starting' },
    )

    expect(screen.queryByText('待重启')).toBeNull()
    expect(useRestartPendingStore.getState().pending['alpha']).toBeUndefined()
  })

  it('运行起点早于置位 ⇒ 徽章保留：该服务器还没来得及重启，改动确实还没生效', () => {
    // 置位在 10 秒前，而服务器已运行 3600 秒（先起后改）⇒ 不能消费
    useRestartPendingStore.setState({ pending: { alpha: Date.now() - 10_000 } })
    renderOne({ isRunning: true, uptime: 3600 })

    expect(screen.getByText('待重启')).toBeInTheDocument()
    expect(useRestartPendingStore.getState().pending['alpha']).toBeTypeOf('number')
  })

  it('服务器已停止 ⇒ 不消费：停着说明改动还没被应用', () => {
    useRestartPendingStore.setState({ pending: { alpha: Date.now() - 120_000 } })
    renderOne({ isRunning: false, startupState: 'stopped', uptime: 0 })

    expect(screen.getByText('待重启')).toBeInTheDocument()
  })

  it('低 TPS：数值按 lib/mc-tps 分级上色并给出说明', () => {
    renderOne({ tps: 8 })

    const value = screen.getByText('8.0')
    expect(value).toHaveClass('text-mcs-error-fg')
    // 说明与可见值同一写法（都 toFixed(1)）：同一指标给两种写法会让用户以为读数不一致
    expect(value).toHaveAttribute('title', 'TPS 偏低（8.0）')
  })

  it('低 TPS 不只靠颜色：标签行有语义图标（形状通道）、值后有读屏文本', () => {
    const { container } = renderOne({ tps: 8 })

    // 颜色是单通道（色觉障碍者区分不出 warning/error，读屏也拿不到「偏低」）
    const tpsCell = screen.getByText('TPS').parentElement as HTMLElement
    expect(tpsCell.querySelector('svg')).not.toBeNull()
    const value = screen.getByText('8.0')
    expect(value.textContent).toContain('TPS 偏低')
    expect(container.textContent).toContain('TPS 偏低')
  })

  it('TPS 处于告警档（<19 且 ≥15）：上 warning 色，不是 error', () => {
    renderOne({ tps: 17 })

    const value = screen.getByText('17.0')
    expect(value).toHaveClass('text-mcs-warning-fg')
    expect(value).not.toHaveClass('text-mcs-error-fg')
  })

  it('TPS 健康：数值不上色、说明就是数值本身（健康不该看起来像告警）', () => {
    renderOne({ tps: 20 })

    const value = screen.getByText('20.0')
    expect(value).not.toHaveClass('text-mcs-warning-fg')
    expect(value).not.toHaveClass('text-mcs-error-fg')
    expect(value).toHaveAttribute('title', '20.0')
  })
  /* 玩家连接地址的正确归宿：顶栏那份只在 lg 以上可见，且随选中服务器变化，
     多服务器时用户无法从顶栏看出「这个服」的地址——必须落到卡片上 */
  describe('玩家连接地址与可达性', () => {
    const card = (c: HTMLElement, id = 'alpha') =>
      c.querySelector(`[data-instance-id="${id}"]`) as HTMLElement

    it('卡片显示该服务器自己的连接地址', () => {
      const { container } = renderCards(<InstanceCards {...baseProps()} />)
      expect(within(card(container)).getByText('1.2.3.4:25565')).toBeInTheDocument()
    })

    it('没有详情时不编造地址', () => {
      const { container } = renderCards(<InstanceCards {...baseProps()} />)
      // beta 无详情数据
      expect(within(card(container, 'beta')).queryByText('玩家连接')).not.toBeInTheDocument()
    })

    const renderWithReachability = (reachability: ReachabilityState | null) =>
      renderCards(
        <InstanceCards
          {...baseProps({
            detailStatuses: {
              alpha: {
                ...mockInstanceStatus,
                id: 'alpha',
                name: '虚构甲服',
                reachability,
              },
            },
          })}
        />,
      )

    it('blocked：说结论，并给出去云控制台放行哪个端口的动作', () => {
      const { container } = renderWithReachability('blocked')
      // 端口必须取自地址本身（1.2.3.4:25565 ⇒ 25565），用户才知道放行哪个
      expect(within(card(container)).getByText('外网连不进来')).toBeInTheDocument()
      expect(within(card(container)).getByText(/TCP 25565/)).toBeInTheDocument()
      expect(within(card(container)).getByText(/安全组/)).toBeInTheDocument()
    })

    it('reachable：说外网可连，且不给多余动作', () => {
      const { container } = renderWithReachability('reachable')
      expect(within(card(container)).getByText('外网可以连进来')).toBeInTheDocument()
      expect(within(card(container)).queryByText(/安全组/)).not.toBeInTheDocument()
    })

    it('not_listening / no_public_address 各自有对应说明（不能与「没检测」同貌）', () => {
      const notListening = renderWithReachability('not_listening')
      expect(within(card(notListening.container)).getByText('端口还没有监听')).toBeInTheDocument()
      notListening.unmount()

      const noAddress = renderWithReachability('no_public_address')
      expect(within(card(noAddress.container)).getByText('拿不到公网地址')).toBeInTheDocument()
      noAddress.unmount()
    })

    it('未检测（null）时不渲染结果行', () => {
      const { container } = renderWithReachability(null)
      expect(within(card(container)).queryByText('外网可以连进来')).not.toBeInTheDocument()
      expect(within(card(container)).queryByText(/安全组/)).not.toBeInTheDocument()
    })

    it('运行中的服务器才有检测按钮，已停止不给（端口未监听，测了只会误报）', () => {
      const { container } = renderCards(<InstanceCards {...baseProps()} />)
      expect(
        within(card(container)).getByRole('button', { name: '检测玩家能否连进来' }),
      ).toBeInTheDocument()
      // beta 已停止
      expect(
        within(card(container, 'beta')).queryByRole('button', { name: '检测玩家能否连进来' }),
      ).toBeNull()
    })

    it('点检测触发回调并携带服务器 id', async () => {
      const user = userEvent.setup()
      const onCheckReachability = vi.fn()
      const { container } = renderCards(<InstanceCards {...baseProps({ onCheckReachability })} />)
      await user.click(within(card(container)).getByRole('button', { name: '检测玩家能否连进来' }))
      expect(onCheckReachability).toHaveBeenCalledWith('alpha')
    })

    it('检测中按钮转文案并禁用', () => {
      const { container } = renderCards(
        <InstanceCards {...baseProps({ checkingReachabilityId: 'alpha' })} />,
      )
      const btn = within(card(container)).getByRole('button', { name: '正在检测外网连通…' })
      expect(btn).toBeDisabled()
    })
  })
})

describe('InstanceCards 反复退出', () => {
  it('暂停态提供排障与存档回退两个入口，重试复用启动回调', async () => {
    const user = userEvent.setup()
    const stopped = {
      ...alpha,
      id: 'alpha:test',
      isRunning: false,
      startupState: 'stopped',
    } as const
    const props = baseProps({
      instances: [stopped],
      detailStatuses: {
        [stopped.id]: trippedDetail({ id: stopped.id, isRunning: false, startupState: 'stopped' }),
      },
    })
    renderCards(<InstanceCards {...props} />)
    const card = within(screen.getByRole('group', { name: stopped.name }))
    expect(card.getByText('服务器反复退出，已暂停自动启动。')).toBeVisible()
    expect(card.getAllByRole('link')).toHaveLength(2)
    expect(card.getByRole('link', { name: '查看原因' })).toHaveAttribute(
      'href',
      '/help?instance=alpha%3Atest',
    )
    // 崩溃多半与存档写坏有关：回退入口必须出现在这个异常现场，而不只在备份页
    expect(card.getByRole('link', { name: '回退上一代存档' })).toHaveAttribute(
      'href',
      '/backups?rollback=1&instance=alpha%3Atest',
    )
    expect(card.queryByRole('button', { name: /^启动 / })).not.toBeInTheDocument()
    await user.click(card.getByRole('button', { name: '再试一次 虚构甲服' }))
    expect(props.onStart).toHaveBeenCalledExactlyOnceWith(stopped)
  })

  it('近期退出但没有暂停时仍可普通启动，不显示排障提醒', () => {
    renderCards(
      <InstanceCards
        {...baseProps({
          instances: [beta],
          detailStatuses: {
            beta: trippedDetail({
              id: 'beta',
              isRunning: false,
              startupState: 'stopped',
              circuitBreakerTripped: false,
              consecutiveCrashes: 2,
            }),
          },
        })}
      />,
    )
    const card = within(screen.getByRole('group', { name: beta.name }))
    expect(card.getByText('近期崩溃 2 次')).toBeVisible()
    expect(card.getByRole('button', { name: '启动 虚构乙服' })).toBeEnabled()
    expect(card.queryByRole('link', { name: '查看原因' })).not.toBeInTheDocument()
  })
})
