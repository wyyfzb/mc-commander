/**
 * 世界/属性域 TanStack Query hooks
 * - useWorldInfo：世界信息，30s 轮询（对齐 usePlayers 的 enabled 模式）
 * - useServerProperties：server.properties，30s 轮询
 * - useUpdateProperties：保存属性，成功后失效 properties + world（difficulty/
 *   gameMode/viewDistance 等世界字段直接来源于 properties，需同步刷新）
 */
import { getFriendlyErrorText } from '@/api/errors'
import { ApiError } from '@/api/client'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { WsGameruleChangedPayload } from '@mc-commander/schemas'
import { queryKeys } from '@/api/queries'
import { apiGetGamerules, apiGetProperties, apiGetWorld, apiUpdateProperties } from '@/api/world'
import { useConnectionStore } from '@/stores/connection'
import type { GameruleEntry, GamerulesResponse, ServerProperties } from '@/api/types'
import { buildDatapackListCommand, parseDatapackList } from '@/lib/mc-datapack'

/** 世界信息（30s 轮询；WS 事件/属性保存后另行失效） */
export function useWorldInfo(instanceId: string | null) {
  const config = useConnectionStore()
  return useQuery({
    queryKey: queryKeys.world(instanceId ?? ''),
    queryFn: () => apiGetWorld(config, instanceId ?? ''),
    enabled: config.status === 'ready' && Boolean(instanceId),
    refetchInterval: 30_000,
  })
}

// 只保留该轮 REST 读取开始之后的推送。按 Query 对象隔离面板、实例与缓存生命周期。
type RuleUpdates = Map<string, WsGameruleChangedPayload['value']>
const duringRead = new WeakMap<object, RuleUpdates>()

function mergeGamerules(data: GamerulesResponse, updates: RuleUpdates) {
  if (!updates.size) return data
  const rules = data.rules.map((rule): GameruleEntry => {
    const value = updates.get(rule.name)
    if (value === undefined) return rule
    return {
      ...rule,
      status: 'current',
      type: typeof value === 'boolean' ? 'boolean' : 'integer',
      value: String(value),
    }
  })
  return { ...data, rules }
}

export function applyGameruleChange(
  client: QueryClient,
  id: string,
  { key, value }: WsGameruleChangedPayload,
) {
  const queryKey = queryKeys.gamerules(id)
  const query = client.getQueryCache().find<GamerulesResponse>({ queryKey, exact: true })
  if (!query) return
  const name = key.replace(/^minecraft:/, '')
  duringRead.get(query)?.set(name, value)
  // 局部推送不刷新整份名单的读取时间，也不能把失败或等待对账的查询标成成功。
  const data = query.state.data
  if (data?.rules.some((rule) => rule.name === name)) {
    query.setState({ data: mergeGamerules(data, new Map([[name, value]])) })
  }
}

/** 规则名单可能要串行读取几十条命令，不轮询；短时重挂复用快照及在途请求。 */
export function useGamerules(instanceId: string | null, enabled = true) {
  const config = useConnectionStore()
  const id = instanceId ?? ''
  return useQuery({
    queryKey: queryKeys.gamerules(id),
    // 不消费 signal：StrictMode 卸载再挂时应复用同一发昂贵的只读查询。
    queryFn: async ({ client, queryKey }) => {
      const query = client.getQueryCache().find({ queryKey, exact: true })!
      const updates: RuleUpdates = new Map()
      duringRead.set(query, updates)
      try {
        return mergeGamerules(await apiGetGamerules(config, id), updates)
      } finally {
        if (duringRead.get(query) === updates) duringRead.delete(query)
      }
    },
    enabled: enabled && config.status === 'ready' && Boolean(instanceId),
    staleTime: 30_000,
    retry: false,
  })
}

/** server.properties（30s 轮询；仅连接就绪时启用） */
export function useServerProperties(instanceId: string | null) {
  const config = useConnectionStore()
  return useQuery({
    queryKey: queryKeys.properties(instanceId ?? ''),
    queryFn: () => apiGetProperties(config, instanceId ?? ''),
    enabled: config.status === 'ready' && Boolean(instanceId),
    refetchInterval: 30_000,
  })
}

/** 保存 server.properties；成功后失效 properties 与 world 查询（UI 层负责 toast/restartRequired 提示） */
export function useUpdateProperties(instanceId: string | null) {
  const config = useConnectionStore()
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (props: ServerProperties) => {
      if (!instanceId) throw new Error('未选择服务器')
      return apiUpdateProperties(config, instanceId, props)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.properties(instanceId ?? '') })
      void queryClient.invalidateQueries({ queryKey: queryKeys.world(instanceId ?? '') })
    },
  })
}

/**
 * 数据包列表（`datapack list` 的命令返回）。
 *
 * **不轮询**：数据包的增删只来自本面板发出的命令，动作完成后由调用方 `refetch` 即可；
 * 轮询等于每次都给服务器发一条命令并解析。
 *
 * 命令通道没回执、或返回措辞不认识时**抛错**——显示一个空列表会让用户以为
 * 「这个服务器一个数据包都没有」，那是把「读不到」谎报成「没有」。
 */
export function useDatapackList(
  instanceId: string | null,
  sendCommand: (command: string) => Promise<string | null>,
  isReady: boolean,
) {
  return useQuery({
    queryKey: queryKeys.datapacks(instanceId ?? ''),
    queryFn: async () => {
      const raw = await sendCommand(buildDatapackListCommand()).catch((error: unknown) => {
        if (error instanceof ApiError) throw new Error(getFriendlyErrorText(error))
        throw error
      })
      if (raw == null) throw new Error('命令通道没有返回内容，读不到数据包列表')
      const parsed = parseDatapackList(raw)
      if (parsed.unparsed !== null) throw new Error(`无法识别服务端返回：${parsed.unparsed}`)
      return parsed
    },
    enabled: isReady && Boolean(instanceId),
    retry: false,
  })
}
