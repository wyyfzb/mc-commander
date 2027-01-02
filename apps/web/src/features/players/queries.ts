/**
 * 玩家域 TanStack Query hooks
 * - usePlayers：全量玩家列表，WS 事件 invalidate + 保底轮询（推送面在线 300s / 掉线 30s）
 * - usePlayerDetails：单人详情，物品栏与复活点只按目标读取
 * - usePlayerBans：封禁记录，打开期间保底轮询（同上，随推送面状态）
 */
import { useQuery, type QueryClient } from '@tanstack/react-query'
import type { WsPlayerStatsPayload } from '@mc-commander/schemas'
import { apiGet, ApiError } from '@/api/client'
import { ErrorCode } from '@/api/errors'
import { FALLBACK_POLL_INTERVAL_MS, PUSHED_POLL_INTERVAL_MS, queryKeys } from '@/api/queries'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import type { BanRecord, Player } from '@/api/types'

type Sample = WsPlayerStatsPayload['players'][number]
type Reading = Sample | Player

function mergeReadings(player: Player, sample?: Reading): Player {
  if (
    !sample ||
    !player.isOnline ||
    !player.sessionId ||
    player.sessionId !== sample.sessionId ||
    player.name !== sample.name ||
    sample.statsVersion <= player.statsVersion
  )
    return player
  return {
    ...player,
    statsVersion: sample.statsVersion,
    dimension: sample.dimension,
    gameMode: sample.gameMode,
    health: sample.health,
    armor: sample.armor,
    isSleeping: sample.isSleeping ?? player.isSleeping,
    position: sample.position,
  }
}

// 首个 HTTP 在途时还没有完整玩家，不能用半条推送伪造成功。暂存读数随该查询回收。
const pending = new WeakMap<object, Map<string, Sample>>()

function updateRoster(client: QueryClient, instanceId: string, update: (player: Player) => Player) {
  const roster = client.getQueryCache().find<Player[]>({ queryKey: queryKeys.players(instanceId) })
  const players = roster?.state.data
  if (!players) return
  const next = players.map(update)
  if (next.some((p, i) => p !== players[i])) roster.setState({ data: next })
}

export function applyPlayerStats(
  client: QueryClient,
  instanceId: string,
  payload: WsPlayerStatsPayload,
) {
  if (!payload.players.length) return
  const key = queryKeys.players(instanceId)
  const bySession = new Map(payload.players.map((sample) => [sample.sessionId, sample]))
  const cache = client.getQueryCache()
  const details = cache.findAll({ queryKey: [...key, 'details'] })
  const roster = cache.find<Player[]>({ queryKey: key })
  for (const query of [roster, ...details]) {
    if (!query) continue
    if (query.state.fetchStatus === 'fetching' && !query.state.data) {
      const waiting = pending.get(query) ?? new Map<string, Sample>()
      for (const sample of bySession.values()) {
        if (query !== roster && sample.name !== query.queryKey[key.length + 1]) continue
        if (sample.statsVersion > (waiting.get(sample.sessionId)?.statsVersion ?? 0))
          waiting.set(sample.sessionId, sample)
      }
      pending.set(query, waiting)
    }
  }
  // 部分读数不代表整份名单或背包刷新成功：保留 HTTP 的失败相位和过期时间。
  const update = (player: Player) =>
    mergeReadings(player, player.sessionId ? bySession.get(player.sessionId) : undefined)
  updateRoster(client, instanceId, update)
  for (const query of details) {
    const previous = query.state.data as Player | undefined
    if (!previous) continue
    const next = update(previous)
    if (next !== previous) query.setState({ data: next })
  }
}

function takePending(client: QueryClient, key: readonly unknown[]) {
  const query = client.getQueryCache().find({ queryKey: key })
  if (!query) return
  const waiting = pending.get(query)
  pending.delete(query)
  return waiting
}

// 名单变化从服务器经面板送到浏览器，任一段断开都要缩短轮询。
function useRosterPollInterval(instanceId: string | null) {
  const live = useServerStore(
    (s) => s.socketConnected && s.instanceId === instanceId && s.status?.capabilities.msmpPush,
  )
  return live ? PUSHED_POLL_INTERVAL_MS : FALLBACK_POLL_INTERVAL_MS
}

/** 玩家列表（全量拉取无分页；WS 事件驱动 invalidate + 随推送状态的保底轮询） */
export function usePlayers(instanceId: string | null) {
  const config = useConnectionStore()
  // 推送在线时名单由事件驱动（加入/离开/名单变化都失效重取），轮询退成兜底
  const refetchInterval = useRosterPollInterval(instanceId)
  return useQuery({
    queryKey: queryKeys.players(instanceId ?? ''),
    queryFn: async ({ signal, client, queryKey }) => {
      const players = await apiGet<Player[]>(
        `/api/v1/instances/${instanceId}/players`,
        config,
        signal,
      )
      signal.throwIfAborted()
      const waiting = takePending(client, queryKey)
      const cached = client.getQueryData<Player[]>(queryKey)
      const latest = new Map(cached?.map((p) => [p.sessionId, p]))
      return players.map((p) =>
        p.sessionId
          ? mergeReadings(mergeReadings(p, latest.get(p.sessionId)), waiting?.get(p.sessionId))
          : p,
      )
    },
    enabled: config.status === 'ready' && Boolean(instanceId),
    refetchInterval,
    staleTime: 30_000,
  })
}

function samePlayer(a: Player, b: Player) {
  return (
    a.sessionId === b.sessionId &&
    a.uuid === b.uuid &&
    a.name === b.name &&
    a.isOnline === b.isOnline
  )
}

/** 名字相同的重连玩家不能复用上一次在线期间的背包和复活点。 */
export function usePlayerDetails(
  instanceId: string,
  playerName: string | null,
  player: Player | null = null,
) {
  const config = useConnectionStore()
  const prefix = [...queryKeys.players(instanceId), 'details', playerName ?? '']
  return useQuery({
    queryKey: player ? [...prefix, player.sessionId] : prefix,
    queryFn: async ({ signal, client, queryKey }) => {
      const listKey = queryKeys.players(instanceId)
      let details: Player
      try {
        details = await apiGet<Player>(
          `/api/v1/instances/${encodeURIComponent(instanceId)}/players/${encodeURIComponent(playerName ?? '')}/details`,
          config,
          signal,
        )
        signal.throwIfAborted()
        if (details.name !== playerName || (player && !samePlayer(player, details))) {
          throw new ApiError(ErrorCode.PLAYER_SESSION_CHANGED, 409, '玩家身份已变化', null)
        }
      } catch (error) {
        if (
          !signal.aborted &&
          error instanceof ApiError &&
          error.code === ErrorCode.PLAYER_SESSION_CHANGED
        ) {
          void client.invalidateQueries({ queryKey: listKey, exact: true })
        }
        throw error
      }
      const waiting = takePending(client, queryKey)
      const current = client.getQueryData<Player[]>(listKey)?.find((p) => p.name === playerName)
      const cached = client.getQueryData<Player>(queryKey)
      const latest = mergeReadings(mergeReadings(details, cached), current)
      const resolved = details.sessionId
        ? mergeReadings(latest, waiting?.get(details.sessionId))
        : latest
      // 单人补读可能早于首轮采样。名单只同步读数，不能把背包或权限整份回灌。
      if (current && resolved.statsVersion > current.statsVersion) {
        updateRoster(client, instanceId, (p) => mergeReadings(p, resolved))
      }
      return resolved
    },
    enabled: config.status === 'ready' && Boolean(instanceId) && Boolean(playerName),
    // 推送也会重排查询定时器。以最近一次完整请求落定为准，避免每五秒的局部读数无限推迟背包刷新。
    refetchInterval: ({ state }) => {
      if (!state.data?.isOnline || state.fetchStatus !== 'idle') return false
      const settled = Math.max(state.dataUpdatedAt, state.errorUpdatedAt)
      return Math.max(1000, FALLBACK_POLL_INTERVAL_MS - (Date.now() - settled))
    },
    staleTime: 0,
    gcTime: 0,
  })
}

/** 动态指标按会话和采样版本合并，名单仍是身份、权限和事件的依据。 */
export function withPlayerDetails(player: Player | null, details?: Player) {
  if (!player) return details ?? null
  if (!details || !samePlayer(player, details)) return player
  return {
    ...mergeReadings(player, details),
    inventory: details.inventory,
    inventoryIssue: details.inventoryIssue,
    respawnKnown: details.respawnKnown,
    respawnPoint: details.respawnPoint,
    spawnPoint: details.spawnPoint ?? player.spawnPoint,
    maxHealth: details.maxHealth ?? player.maxHealth,
    hunger: details.hunger ?? player.hunger,
    xpLevel: details.xpLevel ?? player.xpLevel,
    xpProgress: details.xpProgress ?? player.xpProgress,
    isBurning: details.isBurning ?? player.isBurning,
    isFrozen: details.isFrozen ?? player.isFrozen,
    potionEffects: details.potionEffects ?? player.potionEffects,
    ipHistory: details.ipHistory ?? player.ipHistory,
  }
}

/** 封禁记录（生效中+历史；详情面板打开期间保底轮询，随推送面状态） */
export function usePlayerBans(instanceId: string | null, enabled = true) {
  const config = useConnectionStore()
  const refetchInterval = useRosterPollInterval(instanceId)
  return useQuery({
    queryKey: [...queryKeys.players(instanceId ?? ''), 'bans'],
    queryFn: ({ signal }) =>
      apiGet<BanRecord[]>(`/api/v1/instances/${instanceId}/players/bans`, config, signal),
    enabled: config.status === 'ready' && Boolean(instanceId) && enabled,
    // 封禁/解封（含服务端到期清扫经 MSMP 解封）都会推送名单变化 ⇒ 同样降为兜底
    refetchInterval,
  })
}
