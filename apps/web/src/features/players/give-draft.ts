import { create } from 'zustand'
import {
  MINECRAFT_POTIONS,
  POTION_BOTTLE_TYPES,
  durationsForLevel,
  type PotionConfig,
} from '@/lib/mc-potions'
import { MAX_GIVE_COUNT, type GiveEntry, type GiveReceipt } from '@/lib/mc-give'
import type { MinecraftItem } from '@/lib/mc-items'
import { usePlayersUiStore } from './store'

interface Draft {
  entries: GiveEntry[]
  receipts: GiveReceipt[]
  running: boolean
  search: string
  category: string
}

function emptyDraft(): Draft {
  return { entries: [], receipts: [], running: false, search: '', category: '全部' }
}

interface GiveDraftState extends Draft {
  scope: string
  parked: Map<string, Draft>
  activateScope: (scope: string) => void
  start: (scope: string, entries: GiveEntry[]) => boolean
  finish: (scope: string, entries: GiveEntry[], receipts: GiveReceipt[]) => void
  addItem: (item: MinecraftItem, count?: number) => void
  removeItem: (id: string) => void
  setCount: (id: string, count: number) => void
  setEnchants: (id: string, enchants: Record<string, number>) => void
  setPotion: (id: string, potion: PotionConfig) => void
  setSearch: (search: string) => void
  setCategory: (category: string) => void
  clear: () => void
  reset: () => void
}

function makeEntry(item: MinecraftItem, count: number): GiveEntry {
  const effect = MINECRAFT_POTIONS.find((e) => e.effectId === item.id)
  const durations = effect ? durationsForLevel(effect, 1) : []
  return {
    item,
    count: Math.min(MAX_GIVE_COUNT, Math.max(1, count)),
    enchants: {},
    potion: effect
      ? { effect, bottle: POTION_BOTTLE_TYPES[0]!, level: 1, duration: durations[0]?.ticks ?? 1 }
      : null,
  }
}

export const useGiveDraftStore = create<GiveDraftState>()((set, get) => {
  // 重试清单只能重放明确失败的组合；新增奖品要先结束这轮核对。
  const edit = (update: (entries: GiveEntry[]) => GiveEntry[]) =>
    set((s) => (s.running || s.receipts.length ? s : { entries: update(s.entries) }))
  return {
    ...emptyDraft(),
    scope: '',
    parked: new Map(),
    activateScope: (scope) =>
      set((s) => {
        if (s.scope === scope) return s
        const parked = new Map(s.parked)
        const { entries, receipts, running, search, category } = s
        if (s.scope) parked.set(s.scope, { entries, receipts, running, search, category })
        const next = parked.get(scope) ?? emptyDraft()
        parked.delete(scope)
        return { scope, parked, ...next }
      }),
    start: (scope, entries) => {
      const current = get()
      if (current.scope !== scope || current.entries !== entries || current.running) return false
      set({ running: true })
      return true
    },
    finish: (scope, entries, receipts) =>
      set((s) => {
        const draft = scope === s.scope ? s : s.parked.get(scope)
        // 关闭再打开后可能还是同一人，只有原清单引用能确认回执归属。
        if (!draft || draft.entries !== entries) return s
        const pending = new Set(
          receipts.filter((r) => r.status === 'failed').map((r) => r.entry.item.id),
        )
        const next = {
          running: false,
          entries: entries.filter((e) => pending.has(e.item.id)),
          receipts: receipts.every((r) => r.status === 'success') ? [] : receipts,
        }
        if (scope === s.scope) return next
        return { parked: new Map(s.parked).set(scope, { ...draft, ...next }) }
      }),
    addItem: (item, count = 1) =>
      edit((entries) => {
        const current = entries.find((e) => e.item.id === item.id)
        if (!current) return [...entries, makeEntry(item, count)]
        return entries.map((e) =>
          e === current ? { ...e, count: Math.min(MAX_GIVE_COUNT, e.count + count) } : e,
        )
      }),
    removeItem: (id) => edit((entries) => entries.filter((e) => e.item.id !== id)),
    setCount: (id, count) =>
      edit((entries) =>
        count < 1
          ? entries.filter((e) => e.item.id !== id)
          : entries.map((e) =>
              e.item.id === id ? { ...e, count: Math.min(MAX_GIVE_COUNT, count) } : e,
            ),
      ),
    setEnchants: (id, enchants) =>
      edit((entries) => entries.map((e) => (e.item.id === id ? { ...e, enchants } : e))),
    setPotion: (id, potion) =>
      edit((entries) => entries.map((e) => (e.item.id === id ? { ...e, potion } : e))),
    setSearch: (search) => set({ search }),
    setCategory: (category) => set({ category }),
    clear: () => set((s) => (s.running ? s : { entries: [], receipts: [] })),
    reset: () => set({ ...emptyDraft(), scope: '', parked: new Map() }),
  }
})

// 由懒加载的草稿模块观察详情关闭与换服，首屏命令面板无需加载物品目录。
usePlayersUiStore.subscribe((next, prev) => {
  if (prev.detail && !next.detail) useGiveDraftStore.getState().reset()
})
