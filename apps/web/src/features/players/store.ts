/**
 * 玩家页 UI 态（zustand）
 * - 选中集按玩家身份键；切换服务器清空
 * - 筛选/排序规则为纯函数（matchesSearch/matchesModeFilter/sortPlayers，applyPlayersFilter 供表格数据源）
 * - 详情面板状态（单个玩家 / 批量模式）
 * 列表数据本体走 TanStack Query（usePlayers），本 store 不存数据。
 */
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { Player } from '@/api/types'
import { useServerStore } from '@/stores/server'

export type PlayersFilterMode = 'all' | 'online' | 'offline' | 'op' | 'whitelist' | 'banned'

export interface PlayersFilter {
  /** 搜索词（匹配名字或 UUID 小写包含） */
  q: string
  /** 状态筛选 */
  mode: PlayersFilterMode
  /** 游戏模式筛选（'' = 全部） */
  gameMode: string
  /** 维度筛选（'' = 全部） */
  dimension: string
}

export const DEFAULT_PLAYERS_FILTER: PlayersFilter = {
  q: '',
  mode: 'all',
  gameMode: '',
  dimension: '',
}

/** 筛选状态标签（FilterBar 选项） */
export const FILTER_MODE_OPTIONS: Array<{ value: PlayersFilterMode; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'online', label: '在线' },
  { value: 'offline', label: '离线' },
  { value: 'op', label: 'OP' },
  { value: 'whitelist', label: '白名单' },
  { value: 'banned', label: '封禁' },
]

export const GAME_MODE_OPTIONS = ['生存', '创造', '冒险', '旁观'] as const
export const DIMENSION_OPTIONS = [
  { value: 'overworld', label: '主世界' },
  { value: 'nether', label: '下界' },
  { value: 'end', label: '末地' },
] as const

/**
 * 应用状态筛选
 */
export function matchesModeFilter(player: Player, mode: PlayersFilterMode): boolean {
  switch (mode) {
    case 'online':
      return player.isOnline
    case 'offline':
      return !player.isOnline
    case 'op':
      return player.isOp
    case 'whitelist':
      return player.isWhitelisted
    case 'banned':
      return player.isBanned || player.isIpBanned
    case 'all':
      return true
  }
}

/** 搜索匹配（名字或 UUID 小写包含） */
export function matchesSearch(player: Player, q: string): boolean {
  const query = q.trim().toLowerCase()
  if (query.length === 0) return true
  return player.name.toLowerCase().includes(query) || player.uuid.toLowerCase().includes(query)
}

/**
 * 排序规则（收敛排序，UI 不重复排序防行抖动）：
 * 1. 在线 > 离线
 * 2. OP > 非 OP
 * 3. lastSeen 升序（先下线者在前；null 视为最远 → 排最后）
 * 4. totalPlayTime 多者优先
 */
export function sortPlayers(a: Player, b: Player): number {
  if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1
  if (a.isOp !== b.isOp) return a.isOp ? -1 : 1
  // lastSeen 可为 null（服务端详情/离线项），null 视为从未 → 排最后
  const seenOrMax = (s: string | null) => {
    if (s == null) return Number.MAX_SAFE_INTEGER
    const t = new Date(s).getTime()
    return Number.isNaN(t) ? Number.MAX_SAFE_INTEGER : t
  }
  const aSeen = seenOrMax(a.lastSeen)
  const bSeen = seenOrMax(b.lastSeen)
  if (aSeen !== bSeen) return aSeen - bSeen
  return b.totalPlayTime - a.totalPlayTime
}

/** 完整过滤 + 排序流水线（供表格数据源使用） */
export function applyPlayersFilter(players: Player[], filter: PlayersFilter): Player[] {
  return players
    .filter(
      (p) =>
        matchesSearch(p, filter.q) &&
        matchesModeFilter(p, filter.mode) &&
        (filter.gameMode === '' || p.gameMode === filter.gameMode) &&
        (filter.dimension === '' || p.dimension === filter.dimension),
    )
    .sort(sortPlayers)
}

export type PlayerDetailTab = 'overview' | 'inventory' | 'teleport' | 'give' | 'actions' | 'log'

export const DETAIL_TAB_LABELS: Array<{ value: PlayerDetailTab; label: string }> = [
  { value: 'overview', label: '概览' },
  { value: 'inventory', label: '物品栏' },
  { value: 'teleport', label: '传送' },
  { value: 'give', label: '给予物品' },
  { value: 'actions', label: '操作' },
  { value: 'log', label: '日志' },
]

export interface PlayersDetailState {
  /** 单个玩家模式：玩家名；批量模式：null（目标取 selectedUuids） */
  playerName: string | null
  tab: PlayerDetailTab
  batchMode: boolean
}

/** 名单可含多个尚无 UUID 的玩家；名字前缀使临时键与 UUID 不相撞。 */
export function playerSelectionKey(player: Pick<Player, 'uuid' | 'name'>) {
  return player.uuid || `name:${player.name}`
}

interface PlayersUiState {
  /** 按 playerSelectionKey 勾选，不把临时键回写至玩家数据。 */
  selectedUuids: string[]
  filter: PlayersFilter
  /**
   * 表格当前行序（玩家名）。由 PlayerTable 在渲染后上报，供详情 ‹ › 换人使用。
   *
   * 不在页面侧复算：排序状态在表格内部（列 id 与 accessorFn 也是表格的私事），
   * 外部复算要同时复制排序键、列 id 与 undefined 口径，任何一处漂移都会让 ‹ › 跳到
   * 用户看不见的名字上。上报真实行序是唯一不会分叉的口径。
   */
  rowOrder: string[]
  setRowOrder: (names: string[]) => void
  detail: PlayersDetailState | null
  toggleSelect: (uuid: string) => void
  /** 表头 tristate：全部选中则取消全选，否则全选当前页 */
  toggleSelectPage: (pageUuids: string[]) => void
  clearSelection: () => void
  setFilter: (partial: Partial<PlayersFilter>) => void
  resetFilter: () => void
  openPlayerDetail: (playerName: string, tab?: PlayerDetailTab) => void
  /** 批量模式打开详情面板（传送/给予物品复用） */
  openBatchDetail: (tab: PlayerDetailTab) => void
  setDetailTab: (tab: PlayerDetailTab) => void
  /** 在当前详情里换人（保留 Tab；仅单个模式有意义） */
  switchPlayerDetail: (playerName: string) => void
  closeDetail: () => void
  /** 服务器切换时重置（清空选中+重置筛选） */
  resetForInstance: () => void
}

/** 列表核实选择前，筛选偏好归属本机记住的实例；不据此发请求。 */
function filterOwner({
  instanceId,
  pendingInstanceId,
}: ReturnType<typeof useServerStore.getState>) {
  return instanceId ?? pendingInstanceId
}

export const usePlayersUiStore = create<PlayersUiState>()(
  persist(
    (set) => ({
      selectedUuids: [],
      filter: { ...DEFAULT_PLAYERS_FILTER },
      rowOrder: [],
      detail: null,

      setRowOrder: (rowOrder) =>
        set((s) =>
          s.rowOrder.length === rowOrder.length &&
          s.rowOrder.every((name, i) => name === rowOrder[i])
            ? s
            : { rowOrder },
        ),

      toggleSelect: (uuid) =>
        set((s) => ({
          selectedUuids: s.selectedUuids.includes(uuid)
            ? s.selectedUuids.filter((u) => u !== uuid)
            : [...s.selectedUuids, uuid],
        })),

      toggleSelectPage: (pageUuids) =>
        set((s) => {
          const allSelected = pageUuids.every((u) => s.selectedUuids.includes(u))
          if (allSelected) {
            // 全部选中 → 取消本页选中
            const pageSet = new Set(pageUuids)
            return { selectedUuids: s.selectedUuids.filter((u) => !pageSet.has(u)) }
          }
          // 部分/未选中 → 全选本页（并集去重）
          const merged = new Set([...s.selectedUuids, ...pageUuids])
          return { selectedUuids: [...merged] }
        }),

      clearSelection: () => set({ selectedUuids: [] }),

      setFilter: (partial) => set((s) => ({ filter: { ...s.filter, ...partial } })),

      resetFilter: () => set({ filter: { ...DEFAULT_PLAYERS_FILTER } }),

      openPlayerDetail: (playerName, tab = 'overview') =>
        set({ detail: { playerName, tab, batchMode: false } }),

      openBatchDetail: (tab) => set({ detail: { playerName: null, tab, batchMode: true } }),

      setDetailTab: (tab) => set((s) => (s.detail ? { detail: { ...s.detail, tab } } : s)),

      /** 换人：保留 Tab，只换目标（弹窗头 ‹ › 与批量查看共用） */
      switchPlayerDetail: (playerName) =>
        set((s) => (s.detail ? { detail: { ...s.detail, playerName, batchMode: false } } : s)),

      closeDetail: () => set({ detail: null }),

      resetForInstance: () =>
        set({
          selectedUuids: [],
          filter: { ...DEFAULT_PLAYERS_FILTER },
          rowOrder: [],
          detail: null,
        }),
    }),
    {
      name: 'mcs-players-ui',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        instanceId: filterOwner(useServerStore.getState()),
        filter: state.filter,
      }),
      merge: (persisted, current) => {
        const stored = persisted as { instanceId: string | null; filter: PlayersFilter } | undefined
        if (stored?.instanceId !== filterOwner(useServerStore.getState())) return current
        return { ...current, filter: { ...DEFAULT_PLAYERS_FILTER, ...stored.filter } }
      },
    },
  ),
)

// 命令面板和筛选偏好跨路由存活，离开玩家页后切服也必须同步清场。
useServerStore.subscribe((next, prev) => {
  if (filterOwner(next) !== filterOwner(prev)) usePlayersUiStore.getState().resetForInstance()
})
