/**
 * 名单类查询的保底轮询间隔。
 *
 * 承重点：推送面在线时名单由事件驱动（加入/离开/名单变化都失效重取），轮询要退成兜底；
 * 掉线则回到 30s。写死一个值会让「推送在线」这条优化在界面上看不出来，
 * 也会让掉线后的自愈变慢（300s 才发现）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { apiGet } from '@/api/client'
import type { Player } from '@/api/types'
import { mockPlayers } from '@tests/support/handlers'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { FALLBACK_POLL_INTERVAL_MS, PUSHED_POLL_INTERVAL_MS, queryKeys } from '@/api/queries'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import {
  applyPlayerStats,
  usePlayerBans,
  usePlayers,
  usePlayerDetails,
  withPlayerDetails,
} from '@/features/players/queries'

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  apiGet: vi.fn(async () => []),
}))

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  )
  return { qc, wrapper }
}

/** `refetchInterval` 是 observer 选项，缓存上留着的是一份松散副本，读它需要显式收窄 */
function intervalOf(qc: QueryClient, key: readonly unknown[]) {
  const options = qc.getQueryCache().find({ queryKey: key })?.options as
    | { refetchInterval?: unknown }
    | undefined
  return options?.refetchInterval
}

beforeEach(() => {
  useConnectionStore.setState({ status: 'ready', baseUrl: '', apiKey: 'k' })
  useServerStore.setState({ status: null, instanceId: 'i-1', socketConnected: true })
})

describe('名单类查询的轮询间隔随推送面状态切换', () => {
  it('可见单人详情每 30 秒只重查该目标，持续推送不推迟背包刷新，关闭后停止', async () => {
    vi.useFakeTimers()
    const { qc, wrapper } = setup()
    const player = mockPlayers[0]!
    const read = vi
      .mocked(apiGet)
      .mockClear()
      .mockResolvedValueOnce(player)
      .mockResolvedValueOnce({ ...player, inventoryIssue: 'truncated' })
    const view = renderHook(() => usePlayerDetails('i-1', player.name, player), { wrapper })
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      for (let step = 1; step <= 5; step++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5000)
          applyPlayerStats(qc, 'i-1', {
            players: [
              { ...player, sessionId: player.sessionId!, statsVersion: step, health: step },
            ],
          })
        })
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4999)
      })
      expect(read).toHaveBeenCalledTimes(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2)
      })
      expect(read.mock.calls.map(([url]) => url)).toEqual([
        '/api/v1/instances/i-1/players/Steve/details',
        '/api/v1/instances/i-1/players/Steve/details',
      ])
      expect(view.result.current.data).toMatchObject({ inventoryIssue: 'truncated', health: 5 })
      view.unmount()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      qc.clear()
      read.mockClear()
      vi.useRealTimers()
    }
  })

  it('同维度缺失的生命、护甲、位置必须清空，睡眠沿用已确认状态', () => {
    const { qc } = setup()
    const key = queryKeys.players('i-1')
    const player = { ...mockPlayers[0]!, isSleeping: true }
    qc.setQueryData(key, [player])
    applyPlayerStats(qc, 'i-1', {
      players: [
        {
          ...player,
          sessionId: player.sessionId!,
          statsVersion: 1,
          health: null,
          armor: null,
          position: null,
          isSleeping: null,
        },
      ],
    })
    expect(qc.getQueryData(key)).toMatchObject([
      { health: null, armor: null, position: null, isSleeping: true },
    ])
  })

  it.each([
    ['推送未连通', false, FALLBACK_POLL_INTERVAL_MS],
    ['推送已连通', true, PUSHED_POLL_INTERVAL_MS],
  ])('玩家列表：%s', (_label, msmpPush, expected) => {
    useServerStore.setState({
      status: { isRunning: true, capabilities: { rcon: true, msmp: true, msmpPush } } as never,
    })
    const { qc, wrapper } = setup()
    renderHook(() => usePlayers('i-1'), { wrapper })
    expect(intervalOf(qc, queryKeys.players('i-1'))).toBe(expected)
  })

  it.each([
    ['推送未连通', false, FALLBACK_POLL_INTERVAL_MS],
    ['推送已连通', true, PUSHED_POLL_INTERVAL_MS],
  ])('封禁记录：%s', (_label, msmpPush, expected) => {
    useServerStore.setState({
      status: { isRunning: true, capabilities: { rcon: true, msmp: true, msmpPush } } as never,
    })
    const { qc, wrapper } = setup()
    renderHook(() => usePlayerBans('i-1'), { wrapper })
    expect(intervalOf(qc, [...queryKeys.players('i-1'), 'bans'])).toBe(expected)
  })

  it.each(['玩家列表', '封禁记录'])('%s：浏览器断连时缩短轮询，重连后才恢复推送档', (kind) => {
    useServerStore.setState({
      status: { id: 'i-1', capabilities: { msmpPush: true } } as never,
    })
    const { qc, wrapper } = setup()
    const key = queryKeys.players('i-1')
    const list = kind === '玩家列表'
    const useList = list ? usePlayers : usePlayerBans
    renderHook(() => useList('i-1'), { wrapper })
    const interval = () => intervalOf(qc, list ? key : [...key, 'bans'])
    act(() => useServerStore.setState({ socketConnected: false }))
    expect(interval()).toBe(FALLBACK_POLL_INTERVAL_MS)
    act(() => useServerStore.setState({ socketConnected: true }))
    expect(interval()).toBe(PUSHED_POLL_INTERVAL_MS)
  })

  it('推送掉线后立刻回到兜底间隔（不是只在首挂载时判一次）', () => {
    useServerStore.setState({
      status: {
        isRunning: true,
        capabilities: { rcon: true, msmp: true, msmpPush: true },
      } as never,
    })
    const { qc, wrapper } = setup()
    const { rerender } = renderHook(() => usePlayers('i-1'), { wrapper })
    expect(intervalOf(qc, queryKeys.players('i-1'))).toBe(PUSHED_POLL_INTERVAL_MS)

    useServerStore.setState({
      status: {
        isRunning: true,
        capabilities: { rcon: true, msmp: true, msmpPush: false },
      } as never,
    })
    rerender()
    expect(intervalOf(qc, queryKeys.players('i-1'))).toBe(FALLBACK_POLL_INTERVAL_MS)
  })
})

describe('名单与详情快照的顺序', () => {
  it('单人详情较新时只同步轻量读数到名单，不带入背包或改写权限', async () => {
    const { qc, wrapper } = setup()
    const key = queryKeys.players('i-1')
    const player = {
      ...mockPlayers[0]!,
      sessionId: 'a',
      statsVersion: 0,
      position: null,
      health: null,
      dimension: null,
    }
    const read = { health: 16, dimension: 'end', statsVersion: 1, position: { x: 2, y: 3, z: 5 } }
    qc.setQueryData(key, [player])
    vi.mocked(apiGet).mockResolvedValueOnce({
      ...player,
      ...read,
      isOp: false,
      inventoryIssue: 'truncated',
    })
    const { result } = renderHook(() => usePlayerDetails('i-1', 'Steve', player), { wrapper })
    await waitFor(() => expect(result.current.data?.inventoryIssue).toBe('truncated'))
    expect(qc.getQueryData(key)).toEqual([{ ...player, ...read }])
  })

  it('迟到的名单带回名单标记，不把同会话的维度、模式与位置倒回去', async () => {
    const { qc, wrapper } = setup()
    const key = queryKeys.players('i-1')
    const player = { ...mockPlayers[0]!, isOp: false, statsVersion: 3, sessionId: 'a' }
    let finish!: (players: Player[]) => void
    vi.mocked(apiGet).mockImplementationOnce(
      () =>
        new Promise<Player[]>((resolve) => {
          finish = resolve
        }),
    )
    const { result } = renderHook(() => usePlayers('i-1'), { wrapper })
    const latest = {
      ...player,
      statsVersion: 4,
      dimension: 'nether',
      gameMode: 'creative' as const,
      position: { x: 8, y: 17, z: 4 },
    }
    act(() => qc.setQueryData(key, [latest]))
    finish([{ ...player, isOp: true }])
    await waitFor(() => expect(result.current.data?.[0]).toMatchObject({ ...latest, isOp: true }))
  })

  it('首轮名单和详情同时在途，推送只附着于同名同会话，不伪造空名单或完整详情', async () => {
    const { qc, wrapper } = setup()
    const player = { ...mockPlayers[0]!, sessionId: 'a', statsVersion: 1 }
    let finishPlayers!: (value: Player[]) => void
    let finishDetails!: (value: Player) => void
    vi.mocked(apiGet)
      .mockImplementationOnce(
        () =>
          new Promise<Player[]>((resolve) => {
            finishPlayers = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Player>((resolve) => {
            finishDetails = resolve
          }),
      )
    const { result } = renderHook(
      () => ({ list: usePlayers('i-1'), detail: usePlayerDetails('i-1', 'Steve', player) }),
      { wrapper },
    )
    const fresh = {
      name: 'Steve',
      sessionId: 'a',
      statsVersion: 5,
      health: 0,
      armor: 0,
      position: { x: 1, y: 3, z: 5 },
      isSleeping: true,
      dimension: 'example:moon',
      gameMode: 'creative' as const,
    }
    act(() => applyPlayerStats(qc, 'i-1', { players: [fresh] }))
    act(() =>
      applyPlayerStats(qc, 'i-1', {
        players: [
          { ...fresh, statsVersion: 3, health: 6 },
          { ...fresh, sessionId: 'b', statsVersion: 7, health: 2 },
        ],
      }),
    )
    expect(result.current.list.data).toBeUndefined()
    expect(result.current.detail.data).toBeUndefined()
    finishDetails({ ...player, inventoryIssue: 'truncated' })
    await waitFor(() =>
      expect(result.current.detail.data).toMatchObject({ ...fresh, inventoryIssue: 'truncated' }),
    )
    finishPlayers([player])
    await waitFor(() => expect(result.current.list.data?.[0]).toMatchObject(fresh))
  })

  it('局部推送保留名单错误和详情时效，跨维度清坐标，过期和其他会话不能写入', async () => {
    const { qc } = setup()
    const key = queryKeys.players('i-1')
    const player = { ...mockPlayers[0]!, sessionId: 'a', statsVersion: 1 }
    const old = { ...player, sessionId: 'b' }
    const detailKey = [...key, 'details', player.name, 'a']
    qc.setQueryData(key, [player, old], { updatedAt: 12 })
    qc.setQueryData(detailKey, { ...player, inventoryIssue: 'incomplete' }, { updatedAt: 14 })
    await qc
      .fetchQuery({
        queryKey: key,
        queryFn: async () => {
          throw new Error('读取名单失败')
        },
      })
      .catch(() => {})
    const fresh = {
      name: 'Steve',
      sessionId: 'a',
      statsVersion: 2,
      health: null,
      armor: 0,
      position: null,
      isSleeping: true,
      dimension: 'nether',
      gameMode: 'creative' as const,
    }
    applyPlayerStats(qc, 'i-1', { players: [fresh] })
    const expected = { ...player, ...fresh }
    expect(qc.getQueryData(key)).toEqual([expected, old])
    expect(qc.getQueryState(key)).toMatchObject({ status: 'error', dataUpdatedAt: 12 })
    expect(qc.getQueryState(detailKey)).toMatchObject({
      data: { ...expected, inventoryIssue: 'incomplete' },
      dataUpdatedAt: 14,
    })
    applyPlayerStats(qc, 'i-1', { players: [{ ...fresh, statsVersion: 1, dimension: 'end' }] })
    expect(qc.getQueryData(key)).toEqual([expected, old])
    applyPlayerStats(qc, 'i-1', {
      players: [{ ...fresh, statsVersion: 3, gameMode: null, dimension: null }],
    })
    expect(qc.getQueryData(detailKey)).toMatchObject({ dimension: null, gameMode: null })
  })

  it('首轮采样前，以单人补读呈现位置；名单会话读数更新后不倒退或复用旧权限', () => {
    const player = {
      ...mockPlayers[0]!,
      sessionId: 'a',
      statsVersion: 0,
      position: null,
      health: null,
      dimension: null,
    }
    const details = {
      ...player,
      statsVersion: 1,
      health: 16,
      dimension: 'end',
      position: { x: 2, y: 3, z: 5 },
      isOp: false,
      respawnPoint: { x: 6, y: 7, z: 8 },
      respawnKnown: true,
    }
    expect(withPlayerDetails(player, details)).toMatchObject({ ...details, isOp: player.isOp })
    const fresh = { ...player, health: 1, statsVersion: 2, dimension: 'nether' }
    expect(withPlayerDetails(fresh, details)).toMatchObject({
      ...fresh,
      respawnPoint: details.respawnPoint,
      respawnKnown: true,
    })
  })
})
