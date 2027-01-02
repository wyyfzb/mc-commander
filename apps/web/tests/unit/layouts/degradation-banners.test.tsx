/**
 * DegradationBanners 测试（降级横幅）：
 * - WS 断开（hasConnectedOnce + 未连接）→ error 横幅 + 重连按钮 + 轮询间隔（取 queries 常量）
 * - WS 断开且服务端有部署在途 → 补写「进度由服务端刷新、勿重新发起部署」（断线提示）
 * - 从未连上（冷启动即断线）且兜底轮询已接管 → 同一降级事实的据实提示；
 *   仅挂载探针时不得出现（正常握手期内不闪）
 * - RCON 未连接（运行中服务器）→ warning 横幅 + 写明服务器侧动作；不得给界面做不到的出口
 *   （enable-rcon 属安全敏感项，properties-panel 恒渲染只读占位符）
 * - 正常状态 → 不渲染
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { useDeployStore } from '@/stores/deploy'
import { FALLBACK_POLL_INTERVAL_MS, queryKeys } from '@/api/queries'
import { WS_HANDSHAKE_GRACE_MS } from '@/features/instances/hooks/use-deploy-status-fallback'
import * as instancesApi from '@/api/instances'
import * as panelApi from '@/api/panel'
import * as panelReload from '@/lib/panel-update-reload'
import { DegradationBanners } from '@/layouts/degradation-banners'
import type { DeployStatusResponse } from '@/api/types'

/** 兜底查询替身（默认空态；用例覆写为在途快照） */
let deployStatusImpl: () => Promise<DeployStatusResponse>

/** 在途快照（结构占位虚构数据） */
const IN_FLIGHT: DeployStatusResponse = {
  deploying: true,
  instanceId: 'paper-a1b2c3d4',
  instanceName: '生存服',
  type: 'paper',
  mcVersion: '1.21.4',
  stage: 'download',
  percent: 0.45,
  transferred: 52_428_800,
  total: 104_857_600,
  updatedAt: Date.now(),
}

function renderBanners() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <DegradationBanners />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return qc
}

/**
 * 推进假时钟并落定 React Query 的订阅通知：只 advance(0) 时查询结果已入缓存，
 * 但订阅者的重渲染批次不在同一个 act 内，横幅断言会读到旧值
 */
async function advanceAndFlush(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await vi.advanceTimersByTimeAsync(1)
  })
}

describe('DegradationBanners', () => {
  beforeEach(() => {
    deployStatusImpl = () => Promise.resolve({ deploying: false })
    vi.spyOn(instancesApi, 'apiGetDeployStatus').mockImplementation(() => deployStatusImpl())
    // 默认健康检查回本页构建版本：不触发「版本落后」横幅，避免干扰其余用例
    vi.spyOn(panelApi, 'apiPanelHealth').mockResolvedValue(__APP_VERSION__)
    sessionStorage.clear()
    useServerStore.setState({
      socketConnected: true,
      hasConnectedOnce: true,
      status: { isRunning: true, capabilities: { rcon: true, msmp: false } } as never,
    })
    useConnectionStore.setState({ status: 'ready', apiKey: '' })
    useDeployStore.getState().resetDeploy()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('正常状态（WS 连接 + RCON 连接）：不渲染任何横幅', () => {
    renderBanners()
    expect(screen.queryByText(/WebSocket 已断开/)).not.toBeInTheDocument()
    expect(screen.queryByText(/RCON 未连接/)).not.toBeInTheDocument()
  })

  it('提供本页的面板已更新：自动重新加载，不要求用户点刷新', async () => {
    vi.mocked(panelApi.apiPanelHealth).mockResolvedValue('0.0.1')
    renderBanners()
    expect(await screen.findByText(/面板版本 v0\.0\.1/)).toBeInTheDocument()
    expect(screen.getByText(/正在自动重新加载新界面/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /重新加载|刷新/ })).not.toBeInTheDocument()
  })

  it('直连密钥在页面内时取消已安排的重载，提示备份后手动重新加载', async () => {
    vi.useFakeTimers()
    vi.mocked(panelApi.apiPanelHealth).mockResolvedValue('0.0.1')
    const reload = vi.fn()
    const arm = panelReload.scheduleAutoReload
    vi.spyOn(panelReload, 'scheduleAutoReload').mockImplementation((version) =>
      arm(version, { reload }),
    )
    renderBanners()
    await advanceAndFlush(0)
    expect(screen.getByText(/正在自动重新加载新界面/)).toBeInTheDocument()
    act(() => useConnectionStore.setState({ apiKey: 'test-only' }))
    await advanceAndFlush(panelReload.AUTO_RELOAD_DELAY_MS)
    expect.soft(reload).not.toHaveBeenCalled()
    expect.soft(screen.queryByText(/请先备份 API Key/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新加载' })).toBeEnabled()
  })

  it('页面来源的 /health 发出阻断后取消已安排的自动重新加载', async () => {
    vi.useFakeTimers()
    let blocked = false
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json(
            { status: 'ok', data: { status: 'ok', version: '0.0.1' } },
            { headers: blocked ? { 'X-Panel-Reload-Blocked': '1' } : {} },
          ),
        ),
      )
    vi.stubGlobal('fetch', fetch)
    vi.mocked(panelApi.apiPanelHealth).mockRestore()
    const reload = vi.fn()
    const scheduleAutoReload = panelReload.scheduleAutoReload
    const schedule = vi
      .spyOn(panelReload, 'scheduleAutoReload')
      .mockImplementation((version) => scheduleAutoReload(version, { reload }))
    const originalBase = useConnectionStore.getState().baseUrl
    try {
      useConnectionStore.setState({ baseUrl: 'https://other-panel.example.test' })
      const qc = renderBanners()
      await advanceAndFlush(0)
      expect(fetch).toHaveBeenCalledWith('/health', expect.objectContaining({ cache: 'no-store' }))
      expect(schedule).toHaveBeenCalledExactlyOnceWith('0.0.1')

      blocked = true
      await act(async () => {
        await qc.invalidateQueries({ queryKey: queryKeys.panelHealth() })
      })
      await advanceAndFlush(0)
      expect(screen.queryByText(/面板版本 v0\.0\.1/)).not.toBeInTheDocument()
      await advanceAndFlush(panelReload.AUTO_RELOAD_DELAY_MS)
      expect(reload).not.toHaveBeenCalled()
      expect(sessionStorage.getItem('mcs-auto-reload-version')).toBeNull()
    } finally {
      useConnectionStore.setState({ baseUrl: originalBase })
      vi.unstubAllGlobals()
    }
  })

  it('自动重新加载后仍是旧界面：显示一次手动兜底，不再循环刷新', async () => {
    sessionStorage.setItem('mcs-auto-reload-version', '0.0.1')
    vi.mocked(panelApi.apiPanelHealth).mockResolvedValue('0.0.1')
    renderBanners()
    expect(await screen.findByText(/自动重新加载没有换上新界面/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重新加载/ })).toBeInTheDocument()
  })

  it('WS 断开（曾连接过）：error 横幅 + 重连按钮 + 真实轮询间隔', () => {
    useServerStore.setState({ socketConnected: false, hasConnectedOnce: true })
    renderBanners()
    expect(screen.getByText(/WebSocket 已断开/)).toBeInTheDocument()
    // 文案里的间隔由 FALLBACK_POLL_INTERVAL_MS 拼接（曾各自写死，横幅长期谎报 5s）
    expect(
      screen.getByText(new RegExp(`每 ${FALLBACK_POLL_INTERVAL_MS / 1000} 秒`)),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重连/ })).toBeInTheDocument()
  })

  it('WS 断开 + 服务端有部署在途：提示进度刷新方式且明确不得重新发起部署', async () => {
    deployStatusImpl = () => Promise.resolve(IN_FLIGHT)
    useServerStore.setState({ socketConnected: false, hasConnectedOnce: true })
    renderBanners()

    // 可兑现文案：说清进度的获取方式，并给出「不要重复发起」的明确动作
    expect(await screen.findByText(/服务端仍有部署在进行，进度经服务端刷新/)).toBeInTheDocument()
    expect(screen.getByText(/请勿重新发起部署（会重复创建服务器）/)).toBeInTheDocument()
  })

  it('从未连上且连接超宽限期：据实提示实时通道不可用（冷启动即断线）', async () => {
    vi.useFakeTimers()
    useServerStore.setState({ socketConnected: false, hasConnectedOnce: false })
    act(() => {
      // 进度视图在展示：冷启动断线时它只能靠兜底快照刷新
      useDeployStore.getState().applyDeployStatus(IN_FLIGHT)
    })
    renderBanners()

    // 宽限期内不断言（正常握手不许闪）
    await advanceAndFlush(WS_HANDSHAKE_GRACE_MS / 2)
    expect(screen.queryByText(/实时通道未连接/)).not.toBeInTheDocument()

    // 超宽限期仍未连上 → 顶栏只会停在「连接中」，这里补齐降级事实与重连出口
    await advanceAndFlush(WS_HANDSHAKE_GRACE_MS / 2)
    expect(screen.getByText(/实时通道未连接/)).toBeInTheDocument()
    expect(screen.getByText(/已降级为定时刷新/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /重连/ })).toBeInTheDocument()
  })

  it('RCON 未连接（运行中）：warning 横幅写明服务器侧动作，不给做不到的出口', () => {
    useServerStore.setState({
      status: { isRunning: true, capabilities: { rcon: false, msmp: false } } as never,
    })
    renderBanners()
    expect(screen.getByText(/RCON 未连接/)).toBeInTheDocument()
    // 可兑现的说明：改哪个键、在哪改、怎么生效
    expect(screen.getByText(/enable-rcon 设为 true/)).toBeInTheDocument()
    expect(screen.getByText(/重启服务器/)).toBeInTheDocument()
    // enable-rcon 在属性页是只读占位符（敏感键），故不得再挂「前往启用」类链接
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('部署在途：常驻进度条带服务器名、阶段与百分比，并给回看入口', async () => {
    // 兜底快照也须报在途：它会按服务端真值复位本地 store，否则注入的进度被覆盖
    deployStatusImpl = () => Promise.resolve(IN_FLIGHT)
    useDeployStore.setState({
      deploying: true,
      progress: {
        stage: 'download',
        percent: 0.45,
        transferred: 0,
        total: 0,
        instanceName: '生存服',
      } as never,
    })
    renderBanners()
    await waitFor(() => expect(screen.getByText(/正在部署/)).toBeInTheDocument())
    // 关掉向导后进度不能跟着消失：否则「我关掉后它还在跑吗」无从确认
    // 文案被 <b> 与阶段 span 拆开，按片段断言（整句匹配会落空）
    expect(screen.getByText(/正在部署「生存服」/)).toBeInTheDocument()
    expect(screen.getByText(/正在下载服务端核心…/)).toBeInTheDocument()
    expect(screen.getByText(/45%/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看进度' })).toBeInTheDocument()
    useDeployStore.setState({ deploying: false, progress: null })
  })

  it('部署结束：常驻条消失', () => {
    useDeployStore.setState({ deploying: false, progress: null })
    renderBanners()
    expect(screen.queryByText(/正在部署/)).not.toBeInTheDocument()
  })

  it('连接未配置：不渲染（onboarding 场景）', () => {
    useConnectionStore.setState({ status: 'unconfigured' })
    useServerStore.setState({ socketConnected: false, hasConnectedOnce: true })
    renderBanners()
    expect(screen.queryByText(/WebSocket 已断开/)).not.toBeInTheDocument()
  })
})
