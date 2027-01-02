import { useState, type KeyboardEvent } from 'react'
import { AlertTriangle, CloudOff, History, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { fullItemId } from '@/lib/mc-items'
import { ItemIcon } from '@/components/mcs/item-icon'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import type { InventoryItem, Player, PlayerInventory } from '@/api/types'
import { NoticeBanner } from '@/components/mcs/notice-banner'

export interface InventoryTabProps {
  player: Player
  stale?: boolean
  onRetry?: () => void
}

/** 子 Tab：玩家物品栏 / 末影箱 */
type SubTab = 'player' | 'ender'

const SUB_TABS: Array<{ value: SubTab; label: string }> = [
  { value: 'player', label: '玩家物品栏' },
  { value: 'ender', label: '末影箱' },
]

const SLOT_SIZE = 44

/**
 * 格子网的漫游焦点（roving tabindex）：整张表只占**一个** Tab 停靠点，格间用方向键走。
 * 41 格若各自 tabIndex=0，键盘用户要逐个 Tab 才能穿过物品栏——本仓日历已用同一范式
 * （date-picker-calendar.tsx），不再造第二种键盘网格。
 * 刻意不声明 role="grid"：九列是 CSS grid，没有可供 row/gridcell 挂靠的行结构，
 * 只报 grid 不给行/单元是无效 ARIA，比不声明更糟。这里的收益是停靠点收敛与方向键导航。
 *
 * 方向按**槽位号**算而非按渲染出的按钮序号算：空槽不渲染按钮，若按序号走，
 * 主背包 slot 0 按「右」会跳到 slot 9（视觉上在正下方）。空槽按方向跳过、
 * 越界即停（不循环——绕到另一端会被误读成「跳到了别的物品」）。
 */
const ROVING_STEP: Record<string, number> = {
  ArrowLeft: -1,
  ArrowRight: 1,
  ArrowUp: -1,
  ArrowDown: 1,
}

function rovingGridKeys(event: KeyboardEvent<HTMLDivElement>, cols: number, total: number) {
  const step =
    event.key === 'ArrowUp' ? -cols : event.key === 'ArrowDown' ? cols : ROVING_STEP[event.key]
  const cells = new Map<number, HTMLElement>()
  for (const el of event.currentTarget.querySelectorAll<HTMLElement>('[data-slot-index]')) {
    cells.set(Number(el.dataset.slotIndex), el)
  }
  if (!cells.size) return

  if (event.key === 'Home' || event.key === 'End') {
    const order = [...cells.keys()].sort((a, b) => a - b)
    const target = event.key === 'Home' ? order[0] : order[order.length - 1]
    if (target != null) {
      event.preventDefault()
      cells.get(target)?.focus()
    }
    return
  }
  if (step == null) return

  let cur: number | null = null
  for (const [idx, el] of cells) if (el === document.activeElement) cur = idx
  if (cur == null) return

  for (let at = cur + step; at >= 0 && at < total; at += step) {
    // 横向不出行：行内一路是空槽时停住，不绕到下一行去（那会跳到视觉上方/下方的格子）
    if (
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      Math.floor(at / cols) !== Math.floor(cur / cols)
    )
      return
    const el = cells.get(at)
    if (el) {
      event.preventDefault()
      el.focus()
      return
    }
  }
}

/** 该格是否承载 Tab 落点＝本表第一个占用格（其余 tabIndex=-1，仍可被方向键聚焦） */
function isFirstOccupied(items: (InventoryItem | null)[], index: number) {
  return items.findIndex((it) => it != null) === index
}

export function InventoryTab({ player, onRetry, stale }: InventoryTabProps) {
  const [subTab, setSubTab] = useState<SubTab>('player')
  const inventory = player.inventory

  // ── 空态三分支（契约第 3 条）──
  const issue =
    player.inventoryIssue &&
    {
      failed: '物品栏读取失败',
      truncated: '物品栏响应被截断',
      incomplete: '物品栏读取不完整',
    }[player.inventoryIssue]
  const retry = onRetry && (
    <Button size="sm" variant="outline" onClick={onRetry}>
      重试
    </Button>
  )
  if (!inventory) {
    return (
      <div className="flex flex-col items-center gap-3">
        <EmptyState
          icon={issue ? AlertTriangle : CloudOff}
          message={issue ?? (player.isOnline ? '未取得物品栏数据' : '未取得存档快照')}
          subtext="目前无法判断是否为空。"
        />
        <details className="text-mcs-sm text-mcs-text-muted">
          <summary className="cursor-pointer">查看读取条件</summary>
          <p className="mt-2">在线读取需要 RCON 连接；离线查看需要服务器上可用的玩家存档。</p>
        </details>
        {retry}
      </div>
    )
  }
  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-3">
      {issue && (
        <NoticeBanner variant="warning" icon={AlertTriangle}>
          <div className="flex flex-wrap items-center gap-2">
            {issue}
            {retry}
          </div>
        </NoticeBanner>
      )}
      {inventory.source === 'realtime' && !stale && (
        <span className="text-mcs-xs text-mcs-text-muted">实时读取</span>
      )}
      {/* ── 子 Tab 切换器 ──
          走 ui/tabs 基座：aria-controls、roving tabindex（整条只占一个 Tab 停靠点）与
          方向键切换都由 Radix 提供。手写 tablist 曾缺 aria-controls 且每个 tab 都是
          tabIndex=0，键盘用户要逐个 Tab 才能穿过两个标签。 */}
      <Tabs
        value={subTab}
        onValueChange={(v) => setSubTab(v as SubTab)}
        className="gap-0 self-start"
      >
        <TabsList
          aria-label="物品栏子视图"
          className="h-auto min-h-0 gap-0 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-muted p-0.5"
        >
          {SUB_TABS.map((t) => (
            <TabsTrigger
              key={t.value}
              value={t.value}
              className="h-auto rounded-mcs-xs px-3 py-1 text-mcs-xs data-active:bg-mcs-accent-bg-subtle data-active:font-medium data-active:text-mcs-accent-fg data-[state=inactive]:text-mcs-text-muted"
            >
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {/* ── 快照提示条（契约第 4 条）── */}
      {inventory.source === 'snapshot' && (
        <NoticeBanner variant="info" icon={History}>
          数据来自上次存档快照，可能非实时
        </NoticeBanner>
      )}

      {/* ── partial 截断降级提示（契约第 5 条）── */}
      {inventory.partial && (
        <NoticeBanner variant="warning" icon={AlertTriangle}>
          物品栏数据不完整，仅显示已获取部分，未显示的槽位状态未知。
        </NoticeBanner>
      )}

      {subTab === 'player' ? (
        <PlayerInventoryPanel inventory={inventory} />
      ) : (
        <EnderChestPanel inventory={inventory} />
      )}
    </div>
  )
}

/** 玩家物品栏面板（41 格：装备 5 + 主背包 27 + 快捷栏 9 + 统计行） */
function PlayerInventoryPanel({ inventory }: { inventory: PlayerInventory }) {
  const quickbar = fillSlots(inventory.quickbar, 9)
  const main = fillSlots(inventory.main, 27)
  const equipment = inventory.equipment
  const equipmentItems = [
    equipment.helmet,
    equipment.chestplate,
    equipment.leggings,
    equipment.boots,
    equipment.offhand,
  ]
  const equipmentLabels = ['头盔', '胸甲', '护腿', '靴子', '副手']

  return (
    <div className="flex flex-col items-center gap-2 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-default p-1 @md:p-3">
      {/* 装备 5 格（带标签：头盔/胸甲/护腿/靴子 + 副手） */}
      <div
        className="grid w-full max-w-[244px] grid-cols-5 gap-1.5"
        onKeyDown={(e) => rovingGridKeys(e, 5, equipmentItems.length)}
      >
        {equipmentItems.map((item, i) => (
          <div key={equipmentLabels[i]} className="flex flex-col items-center gap-1">
            <InventorySlot
              item={item}
              focusable={isFirstOccupied(equipmentItems, i)}
              slotIndex={i}
            />
            <span className="text-mcs-xs text-mcs-text-muted">{equipmentLabels[i]}</span>
          </div>
        ))}
      </div>

      {/* 主背包 27 格 9×3 */}
      <div
        className="grid w-full max-w-[428px] grid-cols-9 gap-0.5 @md:gap-1"
        onKeyDown={(e) => rovingGridKeys(e, 9, main.length)}
      >
        {main.map((item, i) => (
          <InventorySlot
            key={`main-${i}`}
            item={item}
            focusable={isFirstOccupied(main, i)}
            slotIndex={i}
          />
        ))}
      </div>

      {/* 快捷栏 9 格 1 行 */}
      <div
        className="grid w-full max-w-[428px] grid-cols-9 gap-0.5 @md:gap-1"
        onKeyDown={(e) => rovingGridKeys(e, 9, quickbar.length)}
      >
        {quickbar.map((item, i) => (
          <InventorySlot
            key={`qb-${i}`}
            item={item}
            focusable={isFirstOccupied(quickbar, i)}
            slotIndex={i}
          />
        ))}
      </div>

      {/* 统计行 */}
      {!inventory.partial && (
        <div className="flex flex-wrap justify-center gap-3 pt-0.5">
          <SlotStat label="快捷栏" value={`${countUsed(quickbar)}/9`} />
          <SlotStat label="背包" value={`${countUsed(main)}/27`} />
          <SlotStat label="装备" value={`${countUsed(equipmentItems)}/5`} />
        </div>
      )}
    </div>
  )
}

/** 末影箱面板（27 格 9×3，紫色调） */
function EnderChestPanel({ inventory }: { inventory: PlayerInventory }) {
  const ender = fillSlots(inventory.enderChest, 27)
  const used = countUsed(ender)

  return (
    <div className="flex flex-col items-center gap-2 rounded-mcs-sm border border-mcs-purple-border bg-mcs-bg-default p-1 @md:p-3">
      <div
        className="grid w-full max-w-[428px] grid-cols-9 gap-0.5 @md:gap-1"
        onKeyDown={(e) => rovingGridKeys(e, 9, ender.length)}
      >
        {ender.map((item, i) => (
          <InventorySlot
            key={`ender-${i}`}
            item={item}
            variant="ender"
            focusable={isFirstOccupied(ender, i)}
            slotIndex={i}
          />
        ))}
      </div>

      {!inventory.partial && (
        <div className="flex flex-wrap justify-center gap-3 pt-0.5">
          <SlotStat label="末影箱" value={`${used}/27`} />
          <SlotStat label="空位" value={`${27 - used}`} accent />
        </div>
      )}
      {!inventory.partial && used === 0 && (
        <p className="text-mcs-sm text-mcs-text-muted">末影箱为空</p>
      )}
    </div>
  )
}

/** 单格：贴图 / 数量角标 / 耐久条 / 附魔紫光 / hover tooltip */
function InventorySlot({
  item,
  variant = 'default',
  focusable = true,
  slotIndex,
}: {
  item: InventoryItem | null
  variant?: 'default' | 'ender'
  /** 漫游焦点：只有本表第一个占用格承载 Tab 落点 */
  focusable?: boolean
  /** 槽位号：方向键按网格几何算步进要用它（不是渲染序号） */
  slotIndex: number
}) {
  const slotStyle = { width: '100%', aspectRatio: '1' }

  // 空槽（实底弱边框，无交互）
  if (!item) {
    return (
      <span
        data-testid="inv-slot"
        aria-hidden
        style={slotStyle}
        className={cn(
          'block rounded-mcs-xs border',
          variant === 'ender'
            ? 'border-mcs-purple-border bg-mcs-purple-bg-subtle'
            : 'border-mcs-border-subtle bg-mcs-bg-muted',
        )}
      />
    )
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="inv-slot"
          data-slot-index={slotIndex}
          tabIndex={focusable ? 0 : -1}
          aria-label={item.customName || fullItemId(item.id)}
          style={{
            ...slotStyle,
            // 附魔物品紫色微光（token 引用，非硬编码色值）
            ...(item.enchanted ? { boxShadow: '0 0 5px 0 var(--mcs-purple-fg)' } : {}),
          }}
          className={cn(
            // 格子是图形对象不是文本术语，故不套 InfoHint 的虚线下划线；
            // 但触发器必须是可聚焦的 button 且浮层走 Popover——Tooltip + 不可聚焦
            // <span> 会让键盘拿不到物品信息、触屏点按也不响应
            'relative block cursor-help rounded-mcs-xs border transition-colors',
            'hover:border-mcs-accent-border-strong focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-mcs-focus-ring',
            variant === 'ender'
              ? 'border-mcs-purple-border bg-mcs-purple-bg-subtle'
              : 'border-mcs-border-default bg-mcs-bg-muted',
            item.enchanted && 'border-mcs-purple-border',
          )}
        >
          <SlotIcon item={item} />

          {/* 数量角标（count>1 右下角） */}
          {item.count > 1 && (
            <span className="absolute bottom-0 right-0 rounded-sm bg-mcs-bg-emphasis px-0.5 font-mono text-mcs-2xs font-semibold leading-tight text-mcs-text-default tabular-nums">
              {item.count}
            </span>
          )}

          {/* 耐久条（底部 2px，绿→黄→红） */}
          {item.durability != null && (
            <span className="absolute inset-x-0.5 bottom-0 h-0.5 overflow-hidden rounded-full bg-mcs-bg-emphasis">
              <span
                className={cn('block h-full rounded-full', durabilityColor(item.durability))}
                style={{ width: `${Math.round(clamp01(item.durability) * 100)}%` }}
              />
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        aria-label={item.customName || fullItemId(item.id)}
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <span className="flex flex-col gap-0.5">
          {/* customName 玩家可控（铁砧限 35 字符但命令/数据包可超），break-all 防长串溢出浮层框 */}
          {item.customName && <span className="break-all font-medium">{item.customName}</span>}
          {/* 数据包可引入自定义命名空间 ID 且长度无上限，与 customName 行同防护 */}
          <span className="break-all font-mono">{fullItemId(item.id)}</span>
          <span>
            {item.count > 1 ? `数量 ×${item.count}` : '数量 ×1'}
            {item.durability != null && ` · 耐久 ${Math.round(clamp01(item.durability) * 100)}%`}
            {item.enchanted && ' · 已附魔'}
          </span>
        </span>
      </PopoverContent>
    </Popover>
  )
}

/** 物品贴图（随包资源；缺图/解码失败由 ItemIcon 回退首字占位块） */
function SlotIcon({ item }: { item: InventoryItem }) {
  return (
    <span className="absolute inset-0 flex items-center justify-center">
      <ItemIcon id={item.id} alt={item.id} size={SLOT_SIZE - 4} className="max-h-full max-w-full" />
    </span>
  )
}

/** 空态卡片 */
function EmptyState({
  icon: Icon,
  message,
  subtext,
}: {
  icon: LucideIcon
  message: string
  subtext?: string
}) {
  return (
    <div className="flex w-full flex-col items-center gap-2 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-default px-6 py-10">
      <Icon className="size-8 text-mcs-text-muted" aria-hidden />
      <p className="text-mcs-sm text-mcs-text-muted">{message}</p>
      {subtext && <p className="text-mcs-xs text-mcs-text-muted">{subtext}</p>}
    </div>
  )
}

/** 统计小卡片 */
function SlotStat({
  label,
  value,
  accent = false,
}: {
  label: string
  value: string
  accent?: boolean
}) {
  return (
    <span className="flex flex-col items-center gap-0.5 rounded-mcs-xs bg-mcs-bg-muted px-2.5 py-1">
      <span className="text-mcs-2xs text-mcs-text-muted">{label}</span>
      <span
        className={cn(
          'font-mono text-mcs-xs font-semibold tabular-nums',
          accent ? 'text-mcs-accent-fg' : 'text-mcs-text-default',
        )}
      >
        {value}
      </span>
    </span>
  )
}

/** 按槽位索引搬运到定长数组（服务端契约：数组已按槽位有序；null 原样搬运） */
function fillSlots(items: (InventoryItem | null)[], length: number): (InventoryItem | null)[] {
  const slots: (InventoryItem | null)[] = new Array(length).fill(null)
  for (let i = 0; i < Math.min(items.length, length); i++) {
    const item = items[i]
    if (item !== undefined) slots[i] = item
  }
  return slots
}

/** 统计非空格数 */
function countUsed(slots: (InventoryItem | null)[]): number {
  return slots.filter((s) => s !== null).length
}

/** 耐久分色（>0.6 绿 / >0.3 黄 / 否则红） */
function durabilityColor(durability: number): string {
  if (durability > 0.6) return 'bg-mcs-success-fg'
  if (durability > 0.3) return 'bg-mcs-warning-fg'
  return 'bg-mcs-error-fg'
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}
