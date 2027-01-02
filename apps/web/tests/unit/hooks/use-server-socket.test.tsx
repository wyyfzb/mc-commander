import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { useServerStore } from '@/stores/server'
import { useServerSocket, getSocketSingleton } from '@/hooks/use-server-socket'
import { useNotificationToasts } from '@/hooks/use-notification-toasts'
import { useConnectionStore } from '@/stores/connection'
import { useAuthStore, type StoredSession } from '@/stores/auth'
import { useHealthAlertStore } from '@/stores/health-alerts'
import { useRestartPendingStore } from '@/stores/restart-pending'
import { useDeployStore } from '@/stores/deploy'
import { useBackupProgressStore, clearBackupProgress } from '@/stores/backup-progress'
import { useWorldUpgradeProgressStore } from '@/stores/world-upgrade-progress'
import { queryKeys } from '@/api/queries'
import * as worldApi from '@/api/world'
import { useGamerules } from '@/features/world/queries'
import type { GamerulesResponse } from '@/api/types'
import type { WebSocketLike, WebSocketCtor } from '@/api/ws'
import type { NotificationItem } from '@mc-commander/schemas'
import { mockInstanceStatus } from '@tests/support/handlers'

const apiGetNotificationsMock = vi.hoisted(() => vi.fn())
vi.mock('@/api/notifications', () => ({
  apiGetNotifications: apiGetNotificationsMock,
}))

// sonner 的默认调用（info 档 toast）也要能断言：实时层对玩家事件走的是 toast(...)
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), {
    error: vi.fn(),
    warning: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
  }),
}))

/**
 * WS 单例治理hook 层测试：
 * - 凭据变更（换 token）→ 旧连接 close、新连接首帧 auth 携带新凭据
 * - 登出（session 清空）→ 单例关闭置空、重连定时器清空
 * - 服务器切换/effect 重跑 → connect 幂等不产生双 WebSocket
 * - 断线补齐游标（lastEventId）存 localStorage，重建后订阅仍携带
 *
 * 首帧鉴权：open 后客户端发 {type:'auth', ...}，服务端回
 * {type:'auth', ok:true} 后连接才可用（订阅在鉴权后发出）
 * hook 内 McSocket 默认用全局 WebSocket → vi.stubGlobal 注入 FakeWebSocket
 */

/** 测试用会话凭据（虚构 token，杜绝真实凭据入库） */
function makeSession(token: string): StoredSession {
  return { token, sessionId: `sid-${token}`, expiresAt: '2030-01-01T00:00:00.000Z' }
}

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = []
  static CONNECTING = 0
  static OPEN = 1

  readyState = FakeWebSocket.CONNECTING
  sent: string[] = []
  url: string
  protocols?: string | string[]
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: { code: number; reason: string }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null

  constructor(url: string, protocols?: string | string[]) {
    this.url = url
    this.protocols = protocols
    FakeWebSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(data)
  }

  close() {
    this.readyState = 3
  }

  /** 测试辅助：模拟握手成功 */
  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.(null)
  }

  /** 测试辅助：模拟收到服务端消息 */
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
}

const FakeCtor = FakeWebSocket as unknown as WebSocketCtor

/** 模拟握手 + 首帧鉴权完成（服务端回 auth-ok；首帧鉴权流程） */
function openAndAuth(ws: FakeWebSocket) {
  ws.open()
  ws.receive({ type: 'auth', ok: true })
}

/** 读取某个 FakeWebSocket 已发送的首帧 auth 消息 */
function sentAuth(ws: FakeWebSocket): Record<string, unknown> {
  return JSON.parse(ws.sent[0]!) as Record<string, unknown>
}

function createWrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const wrapper = function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  }
  // 暴露 qc：断言事件分支的 query 失效行为用
  return Object.assign(wrapper, { qc })
}

/** 读取某个 FakeWebSocket 已发送的 subscribe 消息 */
function sentSubscribe(
  ws: FakeWebSocket,
): Array<{ type: string; instanceId?: string; lastEventId?: number }> {
  return ws.sent
    .map((m) => JSON.parse(m) as { type: string; instanceId?: string; lastEventId?: number })
    .filter((m) => m.type === 'subscribe')
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('useServerSocket（WS 单例治理）', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    apiGetNotificationsMock.mockReset()
    apiGetNotificationsMock.mockResolvedValue({ items: [], unreadCount: 0, hasMore: false })
    localStorage.clear()
    vi.stubGlobal('WebSocket', FakeCtor)
    // 清理跨测试遗留的单例：无凭据跑一次 hook 触发「关闭置空」分支
    useConnectionStore.setState({ baseUrl: '', apiKey: '', status: 'unconfigured' })
    useAuthStore.setState({ session: null })
    // 世界格式升级进度是模块级瞬态 store：不清会把上一条用例的百分比漏给下一条
    useWorldUpgradeProgressStore.setState({ progress: {} })
    const { unmount } = renderHook(() => useServerSocket(null), { wrapper: createWrapper() })
    unmount()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('凭据变更（换 token）：旧连接 close、新连接首帧 auth 携带新凭据', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-old') })

    const wrapper = createWrapper()
    renderHook(() => useServerSocket('i-1'), { wrapper })

    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws1 = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws1)
    })
    await flushMicrotasks()
    expect(sentAuth(ws1)).toMatchObject({ type: 'auth', sessionToken: 'token-old' })
    const key = queryKeys.gamerules('i-1')
    wrapper.qc.setQueryData(key, { source: 'msmp', rules: [] })

    // 改密/踢单设备 → session token 变更（zustand setState 触发 effect 重跑）
    act(() => {
      useAuthStore.setState({ session: makeSession('token-new') })
    })

    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(2))
    expect(ws1.readyState).toBe(3) // 旧连接已 close，不再占用通道

    const ws2 = FakeWebSocket.instances[1]!
    act(() => {
      openAndAuth(ws2)
    })
    expect(sentAuth(ws2)).toMatchObject({ type: 'auth', sessionToken: 'token-new' })
    expect(wrapper.qc.getQueryState(key)?.isInvalidated).toBe(true)

    const singleton = getSocketSingleton()
    expect(singleton).not.toBeNull()
    expect(singleton!.credentialsMatch({ apiKey: 'k1', sessionToken: 'token-new' })).toBe(true)
    expect(singleton!.credentialsMatch({ apiKey: 'k1', sessionToken: 'token-old' })).toBe(false)
  })

  it('登出（session 清空且无 apiKey）：单例关闭置空、重连定时器清空，定时到点不重建', async () => {
    vi.useFakeTimers()
    useConnectionStore.setState({ baseUrl: '', apiKey: '', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-a') })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await flushMicrotasks()
    expect(FakeWebSocket.instances.length).toBe(1)
    act(() => {
      openAndAuth(FakeWebSocket.instances[0]!)
    })
    await flushMicrotasks()

    // 断线 → McSocket 安排重连定时器（1s 后）
    act(() => {
      FakeWebSocket.instances[0]!.onclose?.({ code: 1006, reason: '' })
    })

    // 登出：session 清空 + 连接状态回退 unconfigured
    act(() => {
      useAuthStore.setState({ session: null })
      useConnectionStore.setState({ status: 'unconfigured' })
    })

    // 重连定时器到点也不得重建（已被 close() 清空）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(FakeWebSocket.instances.length).toBe(1)
    expect(getSocketSingleton()).toBeNull()

    // 重新登录可再建
    useConnectionStore.setState({ status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-b') })
    await flushMicrotasks()
    expect(FakeWebSocket.instances.length).toBe(2)
    act(() => {
      openAndAuth(FakeWebSocket.instances[1]!)
    })
    expect(sentAuth(FakeWebSocket.instances[1]!)).toMatchObject({
      type: 'auth',
      sessionToken: 'token-b',
    })
  })

  it('登出回退：session 清空但 apiKey 存在时，凭据比对触发重建为 apiKey 通道', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-a') })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    act(() => {
      openAndAuth(FakeWebSocket.instances[0]!)
    })
    await flushMicrotasks()
    expect(sentAuth(FakeWebSocket.instances[0]!)).toMatchObject({
      type: 'auth',
      sessionToken: 'token-a',
    })

    // session 失效（服务端踢出/改密全踢）：sessionToken 变 null，apiKey 仍可用
    act(() => {
      useAuthStore.setState({ session: null })
    })

    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(2))
    expect(FakeWebSocket.instances[0]!.readyState).toBe(3)
    act(() => {
      openAndAuth(FakeWebSocket.instances[1]!)
    })
    expect(sentAuth(FakeWebSocket.instances[1]!)).toMatchObject({ type: 'auth', apiKey: 'k1' })
  })

  it('会话属于别的面板：WS 回落 API Key 通道（不拿 A 的令牌连 B 的实时通道）', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({
      session: { ...makeSession('token-foreign'), issuedFor: 'https://panel-a.example.com' },
    })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })

    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    act(() => {
      openAndAuth(FakeWebSocket.instances[0]!)
    })
    expect(sentAuth(FakeWebSocket.instances[0]!)).toMatchObject({ type: 'auth', apiKey: 'k1' })
  })

  it('effect 重跑（服务器切换）不产生双 WebSocket：connect 幂等复用同一连接', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: null })
    // 世界格式升级进度是模块级瞬态 store：不清会把上一条用例的百分比漏给下一条
    useWorldUpgradeProgressStore.setState({ progress: {} })

    const { rerender } = renderHook(({ id }) => useServerSocket(id), {
      wrapper: createWrapper(),
      initialProps: { id: 'i-1' },
    })
    await flushMicrotasks()
    act(() => {
      openAndAuth(FakeWebSocket.instances[0]!)
    })
    await flushMicrotasks()
    expect(FakeWebSocket.instances.length).toBe(1)
    expect(sentSubscribe(FakeWebSocket.instances[0]!)).toEqual([
      { type: 'subscribe', instanceId: 'i-1' },
    ])

    // 服务器切换：订阅更新，连接复用（无第二次构造）
    rerender({ id: 'i-2' })
    await flushMicrotasks()
    expect(FakeWebSocket.instances.length).toBe(1)
    const subs = sentSubscribe(FakeWebSocket.instances[0]!)
    expect(subs.some((m) => m.instanceId === 'i-2')).toBe(true)
  })

  it('worldUpgrade 的进度落进瞬态 store 而非通知条目，终态把它清掉', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-world-progress') })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'worldUpgrade',
        instanceId: 'i-1',
        data: { state: 'started', progress: null },
      })
      // 夹具用真机量纲：协议给的是 0..1 的**分数**（见 @mc-commander/schemas 的载荷 schema）
      ws.receive({
        type: 'worldUpgrade',
        instanceId: 'i-1',
        data: { state: 'progress', progress: 0.37 },
      })
    })
    // 换算成百分数落进进度条的数据源（直灌原值会让条恒在 1% 以下、标签恒 0%）
    expect(useWorldUpgradeProgressStore.getState().progress['i-1']).toBeCloseTo(37)

    act(() => {
      ws.receive({
        type: 'worldUpgrade',
        instanceId: 'i-1',
        data: { state: 'finished', progress: null },
      })
    })
    // 终态：进度清掉（否则界面上会留着一条不动的百分比）
    expect(useWorldUpgradeProgressStore.getState().progress['i-1']).toBeUndefined()
  })

  it('状态快照带回在途的世界格式升级：0..1 分数换算成百分数落进进度数据源', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-snapshot-world') })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'statusSnapshot',
        instanceId: 'i-1',
        data: {
          status: 'running',
          isRunning: true,
          players: [],
          tps: 20,
          worldUpgrade: { progress: 0.42 },
        },
      })
    })
    // 快照回来的是分数，进度条吃百分数；这一条是「中途才连上的客户端」唯一的权威来源
    expect(useWorldUpgradeProgressStore.getState().progress['i-1']).toBeCloseTo(42)
  })

  it('快照里 worldUpgrade 为 null：确认空闲，清掉本地残留', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-snapshot-idle') })
    useWorldUpgradeProgressStore.setState({ progress: { 'i-1': 66 } })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'statusSnapshot',
        instanceId: 'i-1',
        data: { status: 'running', isRunning: true, players: [], tps: 20, worldUpgrade: null },
      })
    })
    expect(useWorldUpgradeProgressStore.getState().progress['i-1']).toBeUndefined()
  })

  it('快照里没有 worldUpgrade 字段：未知 ⇒ 不动已有值（不能读成「没有升级」）', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-snapshot-unknown') })
    useWorldUpgradeProgressStore.setState({ progress: { 'i-1': 66 } })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'statusSnapshot',
        instanceId: 'i-1',
        data: { status: 'running', isRunning: true, players: [], tps: 20 },
      })
    })
    expect(useWorldUpgradeProgressStore.getState().progress['i-1']).toBe(66)
  })

  it('快照带 msmpPush：就地写进详情缓存，界面不必等下一次轮询才翻转', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-msmp-push') })

    const wrapper = createWrapper()
    // 预置一份「已连通」的详情缓存：推送面断连不会让 REST 详情失效，
    // 界面若只靠轮询，会在这段时间里继续说「实时」
    wrapper.qc.setQueryData(queryKeys.instance('i-1'), {
      id: 'i-1',
      capabilities: { rcon: true, msmp: true, msmpPush: true },
    })
    renderHook(() => useServerSocket('i-1'), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'statusSnapshot',
        instanceId: 'i-1',
        data: { status: 'running', isRunning: true, players: [], tps: 20, msmpPush: false },
      })
    })
    expect(
      (
        wrapper.qc.getQueryData(queryKeys.instance('i-1')) as {
          capabilities: { msmpPush: boolean }
        }
      ).capabilities.msmpPush,
    ).toBe(false)
    // 其余能力位与详情字段不能被这次合并弄丢
    expect(
      (wrapper.qc.getQueryData(queryKeys.instance('i-1')) as { capabilities: { msmp: boolean } })
        .capabilities.msmp,
    ).toBe(true)
  })

  it('快照里没有 msmpPush 字段：未知（旧服务端）⇒ 保持缓存现状，不臆断成断开', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-msmp-unknown') })

    const wrapper = createWrapper()
    wrapper.qc.setQueryData(queryKeys.instance('i-1'), {
      id: 'i-1',
      capabilities: { rcon: true, msmp: true, msmpPush: true },
    })
    renderHook(() => useServerSocket('i-1'), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'statusSnapshot',
        instanceId: 'i-1',
        data: { status: 'running', isRunning: true, players: [], tps: 20 },
      })
    })
    expect(
      (
        wrapper.qc.getQueryData(queryKeys.instance('i-1')) as {
          capabilities: { msmpPush: boolean }
        }
      ).capabilities.msmpPush,
    ).toBe(true)
  })

  it('载荷的 state 不在契约枚举里：留痕，并按终态路径处置（不把整条事件静默丢掉）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-world-drift') })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'worldUpgrade',
        instanceId: 'i-1',
        data: { state: 'started', progress: null },
      })
      ws.receive({
        type: 'worldUpgrade',
        instanceId: 'i-1',
        data: { state: 'progress', progress: 0.5 },
      })
      // 契约只认 started/progress/finished/failed；大小写写错即漂移
      ws.receive({
        type: 'worldUpgrade',
        instanceId: 'i-1',
        data: { state: 'PROGRESS', progress: 0.9 },
      })
    })

    // 漂移的载荷不能整条消失：留痕 + 按宽松路径处置（非 progress ⇒ 终态：清进度、进通知层）
    expect(warn).toHaveBeenCalledWith(
      '[ws] worldUpgrade 载荷不符合契约，按宽松读取处置：',
      expect.anything(),
    )
    expect(useWorldUpgradeProgressStore.getState().progress['i-1']).toBeUndefined()
  })

  it.each([
    [
      '字段缺失（零参通知的 params 整个缺席 ⇒ 服务端发 null）',
      { state: 'progress', progress: null },
      // 契约里 progress 是 number|null，故 null 合法，不该留痕
      false,
    ],
    ['字段整个不在', { state: 'progress' }, true],
    ['非数值', { state: 'progress', progress: 'n/a' }, true],
  ])(
    'worldUpgrade 的 progress %s 时不写进度（Number(null) 是 0，会把「没取到」画成 0%）',
    async (_label, data, expectsContractWarning) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
      useAuthStore.setState({ session: makeSession('token-world-nan') })

      renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
      await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
      const ws = FakeWebSocket.instances[0]!
      act(() => {
        openAndAuth(ws)
      })
      await flushMicrotasks()

      act(() => {
        ws.receive({ type: 'worldUpgrade', instanceId: 'i-1', data })
      })
      // 契约不认的载荷要留痕，同时**不能整条丢掉**（宽松路径照旧处置）
      if (expectsContractWarning) {
        expect(warn).toHaveBeenCalledWith(
          '[ws] worldUpgrade 载荷不符合契约，按宽松读取处置：',
          expect.anything(),
        )
      } else {
        expect(warn).not.toHaveBeenCalled()
      }
      expect(useWorldUpgradeProgressStore.getState().progress['i-1']).toBeUndefined()
    },
  )

  it('凭据重建后断线补齐游标保持有效（lastEventId 存 localStorage，不随单例丢失）', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-old') })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws1 = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws1)
    })
    await flushMicrotasks()

    // 连接1 收到带 eventId 的通知事件 → 游标写入 localStorage
    act(() => {
      ws1.receive({ type: 'playerJoin', eventId: 42, instanceId: 'i-1', data: {} })
    })

    // 凭据变更重建
    act(() => {
      useAuthStore.setState({ session: makeSession('token-new') })
    })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(2))
    const ws2 = FakeWebSocket.instances[1]!
    act(() => {
      openAndAuth(ws2)
    })
    await flushMicrotasks()

    // 新连接的 subscribe 携带 lastEventId=42（断线补齐锚点不丢失）
    const subs = sentSubscribe(ws2)
    expect(subs).toEqual([{ type: 'subscribe', instanceId: 'i-1', lastEventId: 42 }])
  })
})

describe('useServerSocket（备份进度与取消接线）', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    apiGetNotificationsMock.mockReset()
    apiGetNotificationsMock.mockResolvedValue({ items: [], unreadCount: 0, hasMore: false })
    localStorage.clear()
    vi.stubGlobal('WebSocket', FakeCtor)
    useConnectionStore.setState({ baseUrl: '', apiKey: '', status: 'unconfigured' })
    useAuthStore.setState({ session: null })
    // 世界格式升级进度是模块级瞬态 store：不清会把上一条用例的百分比漏给下一条
    useWorldUpgradeProgressStore.setState({ progress: {} })
    useHealthAlertStore.setState({ activeAlerts: new Set() })
    clearBackupProgress('i-1')
    const { unmount } = renderHook(() => useServerSocket(null), { wrapper: createWrapper() })
    unmount()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** 建立已连接的 socket（与上方 describe 同实现；各自作用域内维护） */
  async function connectReady(instanceId: string, wrapper = createWrapper()) {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    renderHook(() => useServerSocket(instanceId), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()
    return ws
  }

  it('backupProgress → 进度 store（不进通知中心，1s 级推送不落库）', async () => {
    const ws = await connectReady('i-1')
    act(() => {
      ws.receive({
        type: 'backupProgress',
        instanceId: 'i-1',
        data: { backupId: 7, percent: 41.2 },
      })
    })
    expect(useBackupProgressStore.getState().progress['i-1']).toEqual({
      kind: 'create',
      backupId: 7,
      percent: 41.2,
    })
  })

  it('backupStart 清除上一次的进度条目（终态在别处错过时，新操作不得显示陈旧百分比）', async () => {
    useBackupProgressStore.setState({
      progress: { 'i-1': { kind: 'create', backupId: 7, percent: 88 } },
    })
    const ws = await connectReady('i-1')
    act(() => {
      ws.receive({ type: 'backupStart', instanceId: 'i-1', data: { backupId: 8 } })
    })
    expect(useBackupProgressStore.getState().progress['i-1']).toBeUndefined()
  })

  it('终态 backupCancelled 清除进度并直接失效备份列表', async () => {
    useBackupProgressStore.setState({
      progress: { 'i-1': { kind: 'create', backupId: 7, percent: 50 } },
    })
    const wrapper = createWrapper()
    wrapper.qc.setQueryData(queryKeys.backups('i-1'), [])
    const ws = await connectReady('i-1', wrapper)
    act(() => {
      ws.receive({
        type: 'backupCancelled',
        instanceId: 'i-1',
        data: { backupId: 7, content: '备份已取消' },
      })
    })
    expect(useBackupProgressStore.getState().progress['i-1']).toBeUndefined()
    expect(wrapper.qc.getQueryState(queryKeys.backups('i-1'))?.isInvalidated).toBe(true)
  })
  it('终态 backupFailed 清除进度并失效备份列表（全局失败分支不得吞掉它）', async () => {
    useBackupProgressStore.setState({
      progress: { 'i-1': { kind: 'create', backupId: 7, percent: 71 } },
    })
    const wrapper = createWrapper()
    wrapper.qc.setQueryData(queryKeys.backups('i-1'), [])
    const ws = await connectReady('i-1', wrapper)
    act(() => {
      ws.receive({
        type: 'backupFailed',
        instanceId: 'i-1',
        data: { backupId: 7, error: '磁盘空间不足' },
      })
    })
    expect(useBackupProgressStore.getState().progress['i-1']).toBeUndefined()
    expect(wrapper.qc.getQueryState(queryKeys.backups('i-1'))?.isInvalidated).toBe(true)
  })
})

describe('useServerSocket（状态跃迁通知接线）', () => {
  beforeEach(() => {
    FakeWebSocket.instances = []
    apiGetNotificationsMock.mockReset()
    apiGetNotificationsMock.mockResolvedValue({ items: [], unreadCount: 0, hasMore: false })
    localStorage.clear()
    vi.stubGlobal('WebSocket', FakeCtor)
    useConnectionStore.setState({ baseUrl: '', apiKey: '', status: 'unconfigured' })
    useAuthStore.setState({ session: null })
    // 世界格式升级进度是模块级瞬态 store：不清会把上一条用例的百分比漏给下一条
    useWorldUpgradeProgressStore.setState({ progress: {} })
    // notifications store 为全局单例：清内存态防跨用例残留（items/告警状态机）
    useHealthAlertStore.setState({ activeAlerts: new Set() })
    const { unmount } = renderHook(() => useServerSocket(null), { wrapper: createWrapper() })
    unmount()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** 建立已连接的 socket，返回 FakeWebSocket */
  async function connectReady(instanceId: string, wrapper = createWrapper()) {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    renderHook(() => useServerSocket(instanceId), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()
    return ws
  }

  it('非当前服务器的 started 也消费它的「待重启」标记（卡片逐台置位，清除不该按当前服务器丢弃）', async () => {
    /* 前端只订阅当前服务器，但「待重启」会为任意服务器置位（从他人卡片进设置改东西）：
       那条事实的归属是**那台服务器**，与用户在看哪一台无关。 */
    useRestartPendingStore.setState({ pending: { 'i-other': Date.now() } })
    const ws = await connectReady('i-1')

    act(() => {
      ws.receive({ type: 'statusEvent', instanceId: 'i-other', data: { event: 'started' } })
    })

    expect(useRestartPendingStore.getState().pending['i-other']).toBeUndefined()
  })

  it('历史 started 保留本次待重启与进行中的操作，实时 started 才消费', async () => {
    const ws = await connectReady('i-1')
    const started = { type: 'statusEvent', instanceId: 'i-1', data: { event: 'started' } }
    useRestartPendingStore.setState({ pending: { 'i-1': 100 } })
    useServerStore.setState({ phase: { 'i-1': 'starting' }, lastStatusEvent: null })
    act(() => ws.receive({ ...started, eventId: 11, replayed: true, timestamp: 30 }))
    expect(useRestartPendingStore.getState().pending['i-1']).toBe(100)
    expect(useServerStore.getState().phase['i-1']).toBe('starting')
    expect(useServerStore.getState().lastStatusEvent).toBeNull()
    expect(getSocketSingleton()?.getLastEventId('i-1')).toBe(11)
    act(() => ws.receive({ ...started, eventId: 12 }))
    expect(useRestartPendingStore.getState().pending['i-1']).toBeUndefined()
    expect(useServerStore.getState().phase['i-1']).toBeUndefined()
    expect(useServerStore.getState().lastStatusEvent?.event).toBe('started')
  })

  const ruleSnapshot: GamerulesResponse = {
    source: 'msmp',
    rules: [
      { name: 'random_tick_speed', type: 'integer', status: 'current', value: '3' },
      { name: 'keepInventory', type: 'boolean', status: 'unreadable', value: null },
      { name: 'custom:random_tick_speed', type: 'integer', status: 'current', value: '5' },
    ],
  }

  it('规则增量按原键与实际类型合并，不重查、跨服写入或凭一条推送构造快照', async () => {
    const wrapper = createWrapper()
    const { qc } = wrapper
    const ws = await connectReady('i-1', wrapper)
    const key = queryKeys.gamerules('i-1')
    const patchRule = (key: string, value: unknown, instanceId = 'i-1') =>
      ws.receive({ type: 'gameruleChanged', instanceId, data: { key, value } })
    act(() => patchRule('keepInventory', false))
    expect(qc.getQueryData(key)).toBeUndefined()
    qc.setQueryData(key, ruleSnapshot, { updatedAt: 100 })
    qc.setQueryData(queryKeys.gamerules('i-2'), ruleSnapshot)
    const refresh = vi.spyOn(qc, 'invalidateQueries')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    act(() => {
      patchRule('minecraft:random_tick_speed', 0)
      patchRule('keepInventory', false)
      patchRule('custom:random_tick_speed', 7)
      patchRule('minecraft:random_tick_speed', 12, 'i-2')
      patchRule('minecraft:random_tick_speed', '34')
      patchRule('minecraft:not_in_roster', true)
    })
    expect(qc.getQueryData(key)).toEqual({
      source: 'msmp',
      rules: [
        { ...ruleSnapshot.rules[0], value: '0' },
        { name: 'keepInventory', type: 'boolean', status: 'current', value: 'false' },
        { ...ruleSnapshot.rules[2], value: '7' },
      ],
    })
    expect(qc.getQueryData(queryKeys.gamerules('i-2'))).toEqual(ruleSnapshot)
    expect(qc.getQueryState(key)?.dataUpdatedAt).toBe(100)
    expect(refresh).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('首读和手动刷新期间的规则推送均优先于迟到快照，后续新读仍可校正', async () => {
    const wrapper = createWrapper()
    const ws = await connectReady('i-1', wrapper)
    const read = vi.spyOn(worldApi, 'apiGetGamerules')
    let release!: (data: GamerulesResponse) => void
    read.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        }),
    )
    const { result } = renderHook(() => useGamerules('i-1'), { wrapper })
    const push = (value: number) =>
      ws.receive({
        type: 'gameruleChanged',
        instanceId: 'i-1',
        data: { key: 'minecraft:random_tick_speed', value },
      })
    act(() => {
      push(5)
      push(6)
      release(ruleSnapshot)
    })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.rules[0]?.value).toBe('6')
    act(() => {
      void result.current.refetch()
    })
    act(() => push(8))
    expect(
      wrapper.qc.getQueryData<GamerulesResponse>(queryKeys.gamerules('i-1'))?.rules[0]?.value,
    ).toBe('8')
    await act(async () => release(ruleSnapshot))
    await waitFor(() => expect(result.current.isFetching).toBe(false))
    expect(result.current.data?.rules[0]?.value).toBe('8')
    read.mockResolvedValue(ruleSnapshot)
    await act(async () => {
      await result.current.refetch()
    })
    await waitFor(() => expect(result.current.data?.rules[0]?.value).toBe('3'))
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('切服只读一次新服规则，切回对账且不串用离开期间的旧帧', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    const wrapper = createWrapper()
    const read = vi.spyOn(worldApi, 'apiGetGamerules').mockResolvedValue(ruleSnapshot)
    const view = renderHook(
      ({ id }) => {
        // 子页先挂载取数，外层 AppShell 再同步订阅。
        const rules = useGamerules(id)
        useServerSocket(id)
        return rules
      },
      { wrapper, initialProps: { id: 'i-1' } },
    )
    const ws = FakeWebSocket.instances[0]!
    act(() => openAndAuth(ws))
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    view.rerender({ id: 'i-2' })
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    act(() =>
      ws.receive({
        type: 'gameruleChanged',
        instanceId: 'i-1',
        data: { key: 'random_tick_speed', value: 9 },
      }),
    )
    expect(view.result.current.data?.rules[0]?.value).toBe('3')
    view.rerender({ id: 'i-1' })
    await flushMicrotasks()
    expect(read.mock.calls.map(([, id]) => id)).toEqual(['i-1', 'i-2', 'i-1'])
  })

  it('对账在途的规则即刻显示新值，读回失败仍保留错误态', async () => {
    const wrapper = createWrapper()
    const ws = await connectReady('i-1', wrapper)
    const key = queryKeys.gamerules('i-1')
    const read = vi.spyOn(worldApi, 'apiGetGamerules').mockResolvedValue(ruleSnapshot)
    const { result } = renderHook(() => useGamerules('i-1'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    let reject!: (error: Error) => void
    read.mockImplementation(
      () =>
        new Promise((_, fail) => {
          reject = fail
        }),
    )
    const push = (value: number) =>
      ws.receive({
        type: 'gameruleChanged',
        instanceId: 'i-1',
        data: { key: 'random_tick_speed', value },
      })
    act(() => {
      void wrapper.qc.invalidateQueries({ queryKey: key })
      push(7)
    })
    expect(wrapper.qc.getQueryData<GamerulesResponse>(key)?.rules[0]?.value).toBe('7')
    await act(async () => reject(new Error('未能读取')))
    await waitFor(() => expect(result.current.isError).toBe(true))
    act(() => push(9))
    expect(wrapper.qc.getQueryState(key)?.status).toBe('error')
  })

  it('MSMP 恢复和浏览器重连分别对账一次，不把重复状态当重连', async () => {
    const wrapper = createWrapper()
    const ws = await connectReady('i-1', wrapper)
    const read = vi.spyOn(worldApi, 'apiGetGamerules').mockResolvedValue(ruleSnapshot)
    const { result } = renderHook(() => useGamerules('i-1'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const playersKey = queryKeys.players('i-1')
    wrapper.qc.setQueryData(playersKey, [])
    const other = queryKeys.gamerules('i-2')
    wrapper.qc.setQueryData(other, ruleSnapshot)
    const state = (socket: FakeWebSocket, msmpPush: boolean) =>
      socket.receive({
        type: 'statusSnapshot',
        instanceId: 'i-1',
        data: {
          status: 'running',
          isRunning: true,
          startupState: 'ready',
          tps: 20,
          players: [],
          msmpPush,
        },
      })
    act(() => {
      state(ws, true)
      state(ws, false)
    })
    expect(read).toHaveBeenCalledTimes(1)
    act(() => {
      state(ws, true)
      state(ws, true)
    })
    await flushMicrotasks()
    expect(read).toHaveBeenCalledTimes(2)
    vi.useFakeTimers()
    act(() => ws.onclose?.({ code: 1006, reason: '' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })
    const next = FakeWebSocket.instances[1]!
    act(() => {
      openAndAuth(next)
      state(next, true)
    })
    await flushMicrotasks()
    expect(read).toHaveBeenCalledTimes(3)
    expect(wrapper.qc.getQueryState(playersKey)?.isInvalidated).toBe(true)
    expect(wrapper.qc.getQueryState(other)?.isInvalidated).toBe(false)
  })

  it.each(['playerJoin', 'playerLeave'])(
    '%s 打断首屏旧名单读取，迟到响应不能恢复旧会话',
    async (type) => {
      const wrapper = createWrapper()
      const ws = await connectReady('i-1', wrapper)
      const queryKey = queryKeys.players('i-1')
      let release!: (names: string[]) => void
      const pending = new Promise<string[]>((resolve) => {
        release = resolve
      })
      const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(['current'])
      const { result } = renderHook(() => useQuery({ queryKey, queryFn: read }), { wrapper })
      act(() => ws.receive({ type, instanceId: 'i-1', data: { name: 'Steve' } }))
      await act(async () => release(['stale']))
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(result.current.data).toEqual(['current'])
    },
  )

  it('在线采样只合并当前服同会话的较新版本，聊天不刷新正在看的完整详情', async () => {
    const wrapper = createWrapper()
    const { qc } = wrapper
    const ws = await connectReady('i-1', wrapper)
    const list = queryKeys.players('i-1')
    const detail = [...list, 'details', 'Steve', 'session-a']
    const original = {
      name: 'Steve',
      sessionId: 'session-a',
      isOnline: true,
      statsVersion: 1,
      dimension: 'overworld',
    }
    qc.setQueryData(list, [original])
    qc.setQueryData(detail, original)
    qc.setQueryData(queryKeys.players('i-2'), [original])
    const player = {
      name: 'Steve',
      sessionId: 'session-a',
      statsVersion: 2,
      dimension: 'nether',
      gameMode: 'survival',
      health: 20,
      armor: 7,
      position: { x: 1, y: 2, z: 3 },
      isSleeping: false,
    }
    const push = (update: typeof player, instanceId = 'i-1') =>
      ws.receive({ type: 'playerStatsUpdate', instanceId, data: { players: [update] } })
    act(() => {
      push(player)
      push({ ...player, sessionId: 'session-b', statsVersion: 3, health: 9 })
      push({ ...player, statsVersion: 1, health: 1 })
      push({ ...player, statsVersion: 4, health: 13 }, 'i-2')
    })
    expect(qc.getQueryData(list)).toMatchObject([player])
    expect(qc.getQueryData(detail)).toMatchObject(player)
    expect(qc.getQueryData(queryKeys.players('i-2'))).toEqual([original])
    act(() =>
      ws.receive({
        type: 'playerChat',
        instanceId: 'i-1',
        data: { name: 'Steve', message: '你好' },
      }),
    )
    expect(qc.getQueryState(list)?.isInvalidated).toBe(true)
    expect(qc.getQueryState(detail)?.isInvalidated).toBe(false)
  })

  it('崩溃与熔断不再由状态帧直接弹窗，状态仍照常应用', async () => {
    const showError = vi.spyOn(toast, 'error')
    const ws = await connectReady('i-1')
    const crash = {
      type: 'statusEvent',
      instanceId: 'i-1',
      data: { event: 'crash', autoRestart: true },
    }
    act(() => {
      ws.receive(crash)
      ws.receive(crash)
      ws.receive({ type: 'statusEvent', instanceId: 'i-1', data: { event: 'circuit_breaker' } })
      ws.receive({ type: 'statusEvent', instanceId: 'i-other', data: { event: 'circuit_breaker' } })
    })
    // 提醒统一由服务端事实（remind）决定，状态帧只更新状态，避免双报与绕过偏好
    expect(showError).not.toHaveBeenCalled()
    expect(useServerStore.getState().lastStatusEvent?.event).toBe('circuit_breaker')
  })

  it('自动启动恢复事件刷新对应服务器和列表，不再直接弹窗', async () => {
    const dismiss = vi.spyOn(toast, 'dismiss')
    const showSuccess = vi.spyOn(toast, 'success')
    const wrapper = createWrapper()
    const { qc } = wrapper
    useServerStore.setState({ lastStatusEvent: null })
    qc.setQueryData(queryKeys.instance('i-1'), { circuitBreakerTripped: true })
    qc.setQueryData(queryKeys.instance('i-other'), { circuitBreakerTripped: true })
    qc.setQueryData(queryKeys.instances(), [])
    const ws = await connectReady('i-1', wrapper)

    act(() => {
      ws.receive({
        type: 'statusEvent',
        instanceId: 'i-other',
        data: { event: 'auto_start_resumed' },
      })
    })
    expect(qc.getQueryState(queryKeys.instance('i-other'))?.isInvalidated).toBe(true)
    expect(qc.getQueryState(queryKeys.instances())?.isInvalidated).toBe(true)
    expect(qc.getQueryState(queryKeys.instance('i-1'))?.isInvalidated).toBe(false)
    expect(useServerStore.getState().lastStatusEvent).toBeNull()
    expect(showSuccess).not.toHaveBeenCalled()

    act(() => {
      ws.receive({ type: 'statusEvent', instanceId: 'i-1', data: { event: 'auto_start_resumed' } })
    })
    expect(qc.getQueryState(queryKeys.instance('i-1'))?.isInvalidated).toBe(true)
    expect(useServerStore.getState().lastStatusEvent?.event).toBe('auto_start_resumed')
    expect(dismiss).not.toHaveBeenCalled()
    expect(showSuccess).not.toHaveBeenCalled()
  })

  it('status 跃迁同步失效当前服务器详情 query（isRunning 源头；只刷列表会让停止状态条滞后到 30s 轮询）', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    const wrapper = createWrapper()
    const { qc } = wrapper
    // 预置详情/列表缓存，模拟面板已加载态
    qc.setQueryData(queryKeys.instance('i-1'), { isRunning: true })
    qc.setQueryData(queryKeys.instances(), [])
    renderHook(() => useServerSocket('i-1'), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({ type: 'statusEvent', instanceId: 'i-1', data: { event: 'stopped' } })
    })

    // 详情与列表都进入失效态：详情 refetch 后 isRunning 翻转，停止状态条即时出现
    expect(qc.getQueryState(queryKeys.instance('i-1'))?.isInvalidated).toBe(true)
    expect(qc.getQueryState(queryKeys.instances())?.isInvalidated).toBe(true)
  })

  it('systemStatsUpdate 失效系统指标 query（接线后该分支才第一次有消费方）', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    const wrapper = createWrapper()
    const { qc } = wrapper
    // 预置指标缓存，模拟仪表盘已加载态
    qc.setQueryData(queryKeys.systemStats(), { cpuUsage: 1 })
    renderHook(() => useServerSocket('i-1'), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    // 服务端每 15s 推一次（无 instanceId 的全局事件）：前端不直接写 store，
    // 而是失效指标 query 触发 HTTP 重取——数值只有 /system-stats 一个来源
    act(() => {
      ws.receive({ type: 'systemStatsUpdate', data: { cpuUsage: 12.5 } })
    })

    expect(qc.getQueryState(queryKeys.systemStats())?.isInvalidated).toBe(true)
  })

  it('systemStatsUpdate 带阈值且磁盘越线 → 生成磁盘告警通知', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    const wrapper = createWrapper()
    renderHook(() => useServerSocket('i-1'), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'systemStatsUpdate',
        data: {
          diskUsage: { primary: { mountpoint: '/', totalGB: 39, usedGB: 37, percent: 96.2 } },
          diskAlert: { warningPercent: 85, errorPercent: 95 },
        },
      })
    })

    expect(useHealthAlertStore.getState().activeAlerts.has('criticalDisk')).toBe(true)
  })

  it('systemStatsUpdate 缺阈值 → 不生成磁盘告警（不退回前端自带数字）', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    const wrapper = createWrapper()
    renderHook(() => useServerSocket('i-1'), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'systemStatsUpdate',
        data: {
          diskUsage: { primary: { mountpoint: '/', totalGB: 39, usedGB: 37, percent: 96.2 } },
        },
      })
    })

    expect(useHealthAlertStore.getState().activeAlerts.size).toBe(0)
  })

  it('systemStatsUpdate 的整机内存越阈值 → highMemory（读数与阈值同源）', async () => {
    const ws = await connectReady('i-1')

    act(() => {
      ws.receive({
        type: 'systemStatsUpdate',
        data: { totalMemory: 16, memoryPercent: 93.4, memoryAlert: { warningPercent: 90 } },
      })
    })

    // 93.4 > 服务端阈值 90：进入告警态
    expect(useHealthAlertStore.getState().activeAlerts.has('highMemory')).toBe(true)
  })

  it('服务端阈值高于读数 → 不告警（证明用的是载荷阈值而非前端兜底 80）', async () => {
    const ws = await connectReady('i-1')

    act(() => {
      ws.receive({
        type: 'systemStatsUpdate',
        data: { totalMemory: 16, memoryPercent: 85, memoryAlert: { warningPercent: 90 } },
      })
    })

    // 85 > 前端兜底 80 却 < 服务端 90 ⇒ 不告警。若前端拿自己的 80 判，这里会误报
    expect(useHealthAlertStore.getState().activeAlerts.has('highMemory')).toBe(false)
  })

  it('systemStatsUpdate 缺 memoryAlert → 不生成内存告警（不退回前端自带数字）', async () => {
    const ws = await connectReady('i-1')

    act(() => {
      ws.receive({ type: 'systemStatsUpdate', data: { totalMemory: 16, memoryPercent: 99 } })
    })

    expect(useHealthAlertStore.getState().activeAlerts.has('highMemory')).toBe(false)
  })

  it('整机内存总量缺失不发恢复通知，有效的 0% 读数才解除告警', async () => {
    const ws = await connectReady('i-1')
    const receiveMemory = (totalMemory: number, memoryPercent: number) => {
      act(() => {
        ws.receive({
          type: 'systemStatsUpdate',
          data: { totalMemory, memoryPercent, memoryAlert: { warningPercent: 90 } },
        })
      })
    }
    receiveMemory(16, 95)
    receiveMemory(0, 0)
    expect(useHealthAlertStore.getState().activeAlerts.has('highMemory')).toBe(true)

    receiveMemory(16, 0)
    expect(useHealthAlertStore.getState().activeAlerts.has('highMemory')).toBe(false)
  })

  it('整机内存与磁盘可同时告警（两条链路同源下发，互不吞并）', async () => {
    const ws = await connectReady('i-1')

    act(() => {
      ws.receive({
        type: 'systemStatsUpdate',
        data: {
          totalMemory: 16,
          memoryPercent: 95,
          memoryAlert: { warningPercent: 90 },
          diskUsage: { primary: { mountpoint: '/', totalGB: 39, usedGB: 37, percent: 96.2 } },
          diskAlert: { warningPercent: 85, errorPercent: 95 },
        },
      })
    })

    const alerts = useHealthAlertStore.getState().activeAlerts
    expect(alerts.has('criticalDisk')).toBe(true)
    expect(alerts.has('highMemory')).toBe(true)
  })

  it('notificationsChanged 只失效收件箱根键（不带正文/计数）', async () => {
    const wrapper = createWrapper()
    const scopeKey = queryKeys.notifications('测试面板')
    wrapper.qc.setQueryData(scopeKey, { items: [], unreadCount: 0, hasMore: false })
    const ws = await connectReady('i-1', wrapper)

    act(() => {
      ws.receive({ type: 'notificationsChanged', data: { reason: 'new' } })
    })

    // 客户端把高频失效合并到最多 1 次/秒
    await waitFor(() => expect(wrapper.qc.getQueryState(scopeKey)?.isInvalidated).toBe(true))
  })

  it('首次连接即失效收件箱（补取断线/离线期间写入的事实）', async () => {
    const wrapper = createWrapper()
    const scopeKey = queryKeys.notifications('测试面板')
    wrapper.qc.setQueryData(scopeKey, { items: [], unreadCount: 0, hasMore: false })

    await connectReady('i-1', wrapper)

    expect(wrapper.qc.getQueryState(scopeKey)?.isInvalidated).toBe(true)
  })

  it('失效帧后播报新增 remind 事实；首连只建立水位不补弹', async () => {
    const makeFact = (id: number, title: string): NotificationItem => ({
      id,
      instanceId: 'i-1',
      category: 'health',
      type: 'serverCrash',
      severity: 'critical',
      title,
      body: null,
      groupKey: 'i-1:crash',
      remind: true,
      anomaly: true,
      correlationId: null,
      actor: 'system',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      readAt: null,
    })
    const history = makeFact(99, '历史事故（不该补弹）')
    const fresh = makeFact(100, '新事故')
    let items = [history]
    apiGetNotificationsMock.mockImplementation(async () => ({
      items,
      unreadCount: items.length,
      unreadRecords: items.length,
      hasMore: false,
    }))
    const showError = vi.spyOn(toast, 'error')
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })

    const base = createWrapper()
    const wrapper = function Wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={base.qc}>
          <MemoryRouter>{children}</MemoryRouter>
        </QueryClientProvider>
      )
    }
    renderHook(
      () => {
        useServerSocket('i-1')
        useNotificationToasts()
      },
      { wrapper },
    )
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()
    // 首连基线：收件箱里已有的历史事故不补弹
    await waitFor(() => expect(apiGetNotificationsMock).toHaveBeenCalled())
    expect(showError).not.toHaveBeenCalled()

    items = [fresh, history]
    act(() => {
      ws.receive({ type: 'notificationsChanged', data: { reason: 'new' } })
    })

    await waitFor(() =>
      expect(showError).toHaveBeenCalledWith(
        '新事故',
        expect.objectContaining({ action: expect.objectContaining({ label: '查看服务器' }) }),
      ),
    )
    expect(showError).not.toHaveBeenCalledWith('历史事故（不该补弹）', expect.anything())
  })

  it('reason=read 的失效帧只重取列表，不补播提醒', async () => {
    const items: NotificationItem[] = []
    apiGetNotificationsMock.mockImplementation(async () => ({
      items,
      unreadCount: 0,
      unreadRecords: 0,
      hasMore: false,
    }))
    const wrapper = createWrapper()
    const scopeKey = queryKeys.notifications('测试面板')
    wrapper.qc.setQueryData(scopeKey, {
      items: [],
      unreadCount: 0,
      unreadRecords: 0,
      hasMore: false,
    })
    const ws = await connectReady('i-1', wrapper)
    await waitFor(() => expect(apiGetNotificationsMock).toHaveBeenCalled())
    const callsAfterBaseline = apiGetNotificationsMock.mock.calls.length

    act(() => {
      ws.receive({ type: 'notificationsChanged', data: { reason: 'read' } })
    })

    await waitFor(() => expect(wrapper.qc.getQueryState(scopeKey)?.isInvalidated).toBe(true))
    // 等过一个合并窗口，读状态变化不应触发提醒事实的补取
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(apiGetNotificationsMock.mock.calls.length).toBe(callsAfterBaseline)
  })

  it('重连后重建提醒水位并立即失效收件箱，断线期间的事实不补弹', async () => {
    const fact = (id: number, title: string): NotificationItem => ({
      id,
      instanceId: 'i-1',
      category: 'health',
      type: 'serverCrash',
      severity: 'critical',
      title,
      body: null,
      groupKey: 'i-1:crash',
      remind: true,
      anomaly: true,
      correlationId: null,
      actor: 'system',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      readAt: null,
    })
    const history = fact(99, '历史事故')
    let items = [history]
    apiGetNotificationsMock.mockImplementation(async () => ({
      items,
      unreadCount: items.length,
      unreadRecords: items.length,
      hasMore: false,
    }))
    const showError = vi.spyOn(toast, 'error')
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    const base = createWrapper()
    const wrapper = function Wrapper({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={base.qc}>
          <MemoryRouter>{children}</MemoryRouter>
        </QueryClientProvider>
      )
    }
    renderHook(
      () => {
        useServerSocket('i-1')
        useNotificationToasts()
      },
      { wrapper },
    )
    await flushMicrotasks()
    const first = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(first)
    })
    await flushMicrotasks()
    expect(apiGetNotificationsMock).toHaveBeenCalledTimes(1)
    expect(showError).not.toHaveBeenCalled()

    const scopeKey = queryKeys.notifications('测试面板')
    base.qc.setQueryData(scopeKey, { items: [], unreadCount: 0, unreadRecords: 0, hasMore: false })
    // 断线期间写入一条事故：重连只把它留在收件箱里，不补弹
    items = [fact(100, '断线期间事故'), history]
    act(() => {
      first.onclose?.({ code: 1006, reason: '' })
    })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(2), { timeout: 5000 })
    act(() => {
      openAndAuth(FakeWebSocket.instances[1]!)
    })
    await flushMicrotasks()

    // 重连：立即失效（离线写入不必等下一次信号），并重建水位（第二次取数）
    await waitFor(() => {
      expect(base.qc.getQueryState(scopeKey)?.isInvalidated).toBe(true)
      expect(apiGetNotificationsMock).toHaveBeenCalledTimes(2)
    })
    expect(showError).not.toHaveBeenCalled()

    // 下一次失效帧只播连接恢复后的新增事实
    items = [fact(101, '恢复后事故'), ...items]
    act(() => {
      FakeWebSocket.instances[1]!.receive({
        type: 'notificationsChanged',
        data: { reason: 'new' },
      })
    })
    await waitFor(() => expect(showError).toHaveBeenCalledWith('恢复后事故', expect.anything()))
    expect(showError).not.toHaveBeenCalledWith('断线期间事故', expect.anything())
  })

  it('取数在途时到达的失效帧不会丢：本轮结束后补取一次', async () => {
    const fact = (id: number, title: string): NotificationItem => ({
      id,
      instanceId: 'i-1',
      category: 'health',
      type: 'serverCrash',
      severity: 'critical',
      title,
      body: null,
      groupKey: 'i-1:crash',
      remind: true,
      anomaly: true,
      correlationId: null,
      actor: 'system',
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      readAt: null,
    })
    const history = fact(99, '历史事故')
    const slow = fact(100, '慢响应事故')
    const slowGate: { release?: () => void } = {}
    let call = 0
    apiGetNotificationsMock.mockImplementation(async () => {
      call += 1
      if (call === 2) {
        await new Promise<void>((resolve) => {
          slowGate.release = resolve
        })
      }
      const items = call >= 2 ? [slow, history] : [history]
      return { items, unreadCount: items.length, unreadRecords: items.length, hasMore: false }
    })
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    const wrapper = createWrapper()
    renderHook(() => useServerSocket('i-1'), { wrapper })
    await flushMicrotasks()
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()
    expect(call).toBe(1)

    act(() => {
      ws.receive({ type: 'notificationsChanged', data: { reason: 'new' } })
    })
    await waitFor(() => expect(call).toBe(2), { timeout: 3000 })

    // 在途期间再来一帧：不能因为 busy 就丢掉
    act(() => {
      ws.receive({ type: 'notificationsChanged', data: { reason: 'new' } })
    })
    await new Promise((resolve) => setTimeout(resolve, 1100))
    expect(call).toBe(2)

    slowGate.release?.()
    await waitFor(() => expect(call).toBe(3), { timeout: 3000 })
  })

  it('deployProgress 透传 instanceId（取消部署要按服务器 id 精确匹配服务端注册表）', async () => {
    const ws = await connectReady('i-1')

    act(() => {
      ws.receive({
        type: 'deployProgress',
        data: {
          stage: 'download',
          percent: 0.2,
          transferred: 2,
          total: 10,
          instanceId: 'paper-abc1',
          instanceName: '演示服务器',
        },
      })
    })

    expect(useDeployStore.getState().progress?.instanceId).toBe('paper-abc1')
  })

  it('名单变化：只失效重取，不落通知条目（面板自己的操作不该在通知中心出现两条）', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-1') })

    const wrapper = createWrapper()
    // 先在缓存里放两个名单类查询（列表 + 封禁记录），否则「失效」无对象可标
    wrapper.qc.setQueryData(queryKeys.players('i-1'), [])
    wrapper.qc.setQueryData([...queryKeys.players('i-1'), 'bans'], [])
    const listKey = queryKeys.players('i-1')

    renderHook(() => useServerSocket('i-1'), { wrapper })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'nameListChanged',
        instanceId: 'i-1',
        data: { list: 'bans', action: 'added', target: 'Steve' },
      })
    })
    await flushMicrotasks()

    // 失效重取：名单类查询全部落在 players 前缀下（列表与封禁记录一起被标脏）
    expect(wrapper.qc.getQueryState(listKey)?.isInvalidated).toBe(true)
    expect(wrapper.qc.getQueryState([...queryKeys.players('i-1'), 'bans'])?.isInvalidated).toBe(
      true,
    )
  })

  it('weatherUpdate：就地合并当前实例的天气读数', async () => {
    useConnectionStore.setState({ baseUrl: '', apiKey: 'k1', status: 'ready' })
    useAuthStore.setState({ session: makeSession('token-weather') })
    useServerStore.setState({
      instanceId: 'i-1',
      status: { ...mockInstanceStatus, id: 'i-1', weather: 'clear' },
    })

    renderHook(() => useServerSocket('i-1'), { wrapper: createWrapper() })
    await waitFor(() => expect(FakeWebSocket.instances.length).toBe(1))
    const ws = FakeWebSocket.instances[0]!
    act(() => {
      openAndAuth(ws)
    })
    await flushMicrotasks()

    act(() => {
      ws.receive({
        type: 'weatherUpdate',
        instanceId: 'i-1',
        data: { weather: 'rain' },
      })
    })
    expect(useServerStore.getState().status?.weather).toBe('rain')
    useServerStore.setState({ status: null, instanceId: null })
  })
})
