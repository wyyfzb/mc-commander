/**
 * 发放清单（工作台右栏）——行式清单 + 行内属性 + 折叠命令 + 发放按钮
 *
 * 每一项只占一行（缩略图 / 名称与属性摘要 / 数量步进器 / 属性入口 / 移除），属性编辑就地
 * 展开在该行下方。命令是结果不是内容：默认只留一条可见，其余折进「等 N 条」，不与清单
 * 争夺纵向空间。
 */
import { useState, useId, type RefObject } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  FlaskConical,
  Minus,
  Package,
  Plus,
  Terminal,
  Wand2,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { COMMAND_PREVIEW_ACTION, CommandPreviewCopy } from '@/components/mcs/command-preview'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { useRadioGroup } from '@/hooks/use-radio-group'
import { cn } from '@/lib/utils'
import { copyText } from '@/lib/clipboard'
import { getEnchantmentsForItem, areEnchantmentsConflicting, toRoman } from '@/lib/mc-enchantments'
import {
  POTION_BOTTLE_TYPES,
  POTION_LEVEL_ROMAN,
  POTION_MAX_LEVEL,
  durationsForLevel,
} from '@/lib/mc-potions'
import { summarizeGiveEntry, type GiveEntry, type GivePlan } from '@/lib/mc-give'
import { ItemThumb, effectColorHex } from './give-item-catalog'
import { EnchantToggle } from './give-item-enchant-toggle'

/** 快速数量档 */
const QUICK_COUNTS = [1, 16, 64, 256, 640, 6400]

/** 清单行内的数量步进器（− 输入 + 快速档） */
function CountStepper({
  entry,
  onSetCount,
}: {
  entry: GiveEntry
  onSetCount: (count: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const shown = draft ?? String(entry.count)
  const commit = (raw: string) => {
    const value = Number(raw)
    setDraft(null)
    if (!Number.isFinite(value) || raw.trim() === '') return
    onSetCount(Math.floor(value))
  }
  return (
    /* 步进器高 24px（h-6）：WCAG 2.2 SC 2.5.8 的指针目标下限。三个按钮各占 24px 宽
       （w-6），不再用 w-5/w-4——20px 与 16px 的按钮在触摸屏上点不中，且它们是本界面
       最高频的操作。 */
    <span className="inline-flex h-6 shrink-0 items-center overflow-hidden rounded-mcs-xs border border-mcs-border-muted bg-mcs-bg-default">
      <button
        type="button"
        onClick={() => onSetCount(entry.count - 1)}
        aria-label={`减少 ${entry.item.name} 数量`}
        className="flex h-full w-6 items-center justify-center text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default"
      >
        <Minus className="size-3" aria-hidden />
      </button>
      <input
        type="number"
        min={1}
        max={6400}
        value={shown}
        aria-label={`${entry.item.name} 数量`}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit(e.currentTarget.value)
            e.currentTarget.blur()
          }
        }}
        className="h-full w-9 border-0 bg-transparent p-0 text-center font-mono text-mcs-xs font-semibold text-mcs-accent-fg tabular-nums [appearance:textfield] focus-visible:ring-1 focus-visible:ring-mcs-focus-ring focus-visible:outline-2 focus-visible:outline-mcs-focus-ring focus-visible:-outline-offset-2 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <button
        type="button"
        onClick={() => onSetCount(entry.count + 1)}
        aria-label={`增加 ${entry.item.name} 数量`}
        className="flex h-full w-6 items-center justify-center text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default"
      >
        <Plus className="size-3" aria-hidden />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${entry.item.name} 快速数量`}
            className="flex h-full w-6 items-center justify-center border-l border-mcs-border-muted text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default"
          >
            <ChevronDown className="size-3" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {QUICK_COUNTS.map((n) => (
            <DropdownMenuItem key={n} onClick={() => onSetCount(n)}>
              {n}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )
}

function EnchantLevel({
  name,
  level,
  max,
  onChange,
}: {
  name: string
  level: number
  max: number
  onChange: (level: number) => void
}) {
  const values = Array.from({ length: max }, (_, i) => i + 1)
  const { groupProps, itemProps } = useRadioGroup({
    label: name + ' 等级',
    value: level,
    values,
    onChange,
  })
  return (
    <div {...groupProps} className="flex flex-wrap gap-1">
      {values.map((n, i) => (
        <Button
          key={n}
          size="xs"
          variant={level === n ? 'secondary' : 'ghost'}
          className="min-w-6 px-1 font-mono"
          {...itemProps(i)}
          onClick={() => onChange(n)}
        >
          {toRoman(n)}
        </Button>
      ))}
    </div>
  )
}

function EnchantBody({
  entry,
  onToggle,
  onSetLevel,
}: {
  entry: GiveEntry
  onToggle: (enchId: string) => void
  onSetLevel: (enchId: string, level: number) => void
}) {
  const available = getEnchantmentsForItem(entry.item)
  const id = useId()
  const selected = available.filter((e) => entry.enchants[e.id] !== undefined)
  const choices = available.map((ench) => {
    const conflict = selected.find((other) => areEnchantmentsConflicting(ench.id, other.id))
    const group = entry.enchants[ench.id] !== undefined ? '已选' : conflict ? '互斥' : '可添加'
    return { ench, group, conflict }
  })
  return (
    <div className="rounded-mcs-sm border border-mcs-purple-border bg-mcs-purple-bg-subtle p-2">
      <div className="mb-1.5 flex items-center gap-1.5">
        <Wand2 className="size-3.5 shrink-0 text-mcs-purple-fg" aria-hidden />
        <span className="truncate text-mcs-xs font-semibold text-mcs-purple-fg">
          附魔 · {entry.item.name}
        </span>
        <span className="shrink-0 font-mono text-mcs-2xs text-mcs-text-muted">
          {available.length} 种可用
        </span>
      </div>
      <div className="max-h-60 space-y-2 overflow-y-auto border-t border-mcs-purple-border pt-1">
        {['已选', '可添加', '互斥'].flatMap((group) => {
          const items = choices.filter((e) => e.group === group)
          if (!items.length) return null
          return [
            <p key={group} className="mb-1 text-mcs-xs font-medium text-mcs-purple-fg">
              {group} · {items.length}
            </p>,
            ...items.map(({ ench, conflict }) => {
              const isOn = group === '已选'
              const descriptionId = conflict ? id + '-' + ench.id : undefined
              return (
                <div
                  key={ench.id}
                  className={cn(
                    'flex min-h-8 min-w-0 flex-wrap items-center gap-1.5 rounded-mcs-xs px-1',
                  )}
                >
                  <EnchantToggle
                    label={`${ench.name} 附魔开关`}
                    on={isOn}
                    disabled={!!conflict}
                    descriptionId={descriptionId}
                    onToggle={() => onToggle(ench.id)}
                  />
                  <span
                    className={cn(
                      'min-w-14 flex-1 truncate text-mcs-xs',
                      isOn ? 'font-medium text-mcs-purple-fg' : 'text-mcs-text-default',
                    )}
                  >
                    {ench.name}
                  </span>
                  <span className="shrink-0 font-mono text-mcs-2xs text-mcs-text-muted">
                    {conflict ? (
                      <span id={descriptionId} className="text-mcs-xs">
                        与{conflict.name}互斥
                      </span>
                    ) : ench.maxLevel === 1 ? (
                      'I'
                    ) : (
                      'I-' + toRoman(ench.maxLevel)
                    )}
                  </span>
                  {isOn && ench.maxLevel > 1 ? (
                    <EnchantLevel
                      name={ench.name}
                      level={entry.enchants[ench.id] ?? 1}
                      max={ench.maxLevel}
                      onChange={(level) => onSetLevel(ench.id, level)}
                    />
                  ) : null}
                </div>
              )
            }),
          ]
        })}
      </div>
    </div>
  )
}

/** 药水配置（就地展开在该行下方） */
function PotionBody({
  entry,
  onSet,
}: {
  entry: GiveEntry
  onSet: (potion: NonNullable<GiveEntry['potion']>) => void
}) {
  const potion = entry.potion
  if (!potion) return null
  const effect = potion.effect
  const durations = durationsForLevel(effect, potion.level)
  const color = effectColorHex(effect)
  return (
    <div
      className="rounded-mcs-sm border p-2"
      style={{
        borderColor: `color-mix(in srgb, ${color} 30%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${color} 10%, var(--mcs-bg-default))`,
      }}
    >
      <div className="mb-1.5 flex items-center gap-1.5">
        <span
          data-testid="potion-panel-dot"
          className="size-3.5 shrink-0 rounded-mcs-xs"
          style={{ backgroundColor: color }}
        />
        {/* 数据色只作色点/描边：MC 药水色作文字时亮暗各有约半数不达 4.5:1 */}
        <span className="truncate text-mcs-xs font-semibold text-mcs-text-default">
          药水 · {effect.name}
        </span>
        <span className="shrink-0 text-mcs-2xs text-mcs-text-muted">
          等级{' '}
          {potion.level > effect.vanillaMaxLevel
            ? `${POTION_LEVEL_ROMAN[potion.level - 1]}（自定义）`
            : POTION_LEVEL_ROMAN[potion.level - 1]}
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <span className="w-8 shrink-0 text-mcs-2xs text-mcs-text-muted">瓶型</span>
          <Select
            value={potion.bottle.itemId}
            onValueChange={(v) => {
              const bottle = POTION_BOTTLE_TYPES.find((b) => b.itemId === v)
              if (bottle) onSet({ ...potion, bottle })
            }}
          >
            <SelectTrigger size="sm" aria-label="瓶型" className="min-w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {POTION_BOTTLE_TYPES.map((b) => (
                <SelectItem key={b.itemId} value={b.itemId}>
                  {b.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-8 shrink-0 text-mcs-2xs text-mcs-text-muted">等级</span>
          <Select
            value={String(potion.level)}
            onValueChange={(v) => {
              const level = Number(v)
              const nextDurations = durationsForLevel(effect, level)
              onSet({ ...potion, level, duration: nextDurations[0]?.ticks ?? 1 })
            }}
          >
            <SelectTrigger size="sm" aria-label="效果等级" className="min-w-28">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Array.from({ length: POTION_MAX_LEVEL }, (_, i) => i + 1).map((lvl) => (
                <SelectItem key={lvl} value={String(lvl)}>
                  {lvl > effect.vanillaMaxLevel
                    ? `${POTION_LEVEL_ROMAN[lvl - 1] ?? lvl}·自定义`
                    : (POTION_LEVEL_ROMAN[lvl - 1] ?? String(lvl))}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {durations.length > 0 ? (
          <div className="flex items-center gap-2">
            <span className="w-8 shrink-0 text-mcs-2xs text-mcs-text-muted">时长</span>
            <Select
              value={String(potion.duration)}
              onValueChange={(v) => onSet({ ...potion, duration: Number(v) })}
            >
              <SelectTrigger size="sm" aria-label="时长" className="min-w-28">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {durations.map((d) => (
                  <SelectItem key={d.ticks} value={String(d.ticks)}>
                    {d.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : (
          <p className="text-mcs-xs text-mcs-text-muted">
            <FlaskConical className="mr-1 inline size-3 align-[-2px]" aria-hidden />
            瞬时效果（duration=1tick），饮用即刻生效
          </p>
        )}
      </div>
    </div>
  )
}

/** 单行（属性就地展开在该行下方） */
function TicketRow({
  entry,
  openPanel,
  onTogglePanel,
  onSetCount,
  onToggleEnchant,
  onSetEnchantLevel,
  onSetPotion,
  onRemove,
}: {
  entry: GiveEntry
  openPanel: 'ench' | 'potion' | null
  onTogglePanel: (kind: 'ench' | 'potion') => void
  onSetCount: (count: number) => void
  onToggleEnchant: (enchId: string) => void
  onSetEnchantLevel: (enchId: string, level: number) => void
  onSetPotion: (potion: NonNullable<GiveEntry['potion']>) => void
  onRemove: () => void
}) {
  const canEnchant = getEnchantmentsForItem(entry.item).length > 0
  const effect = entry.potion?.effect ?? null
  const summary = summarizeGiveEntry(entry)
  return (
    <li className="border-b border-mcs-border-subtle" data-testid={`give-line-${entry.item.id}`}>
      <div className="flex items-center gap-2 px-2.5 py-2 hover:bg-mcs-state-hover">
        <span className="flex size-7 shrink-0 items-center justify-center">
          <ItemThumb item={entry.item} size={28} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col justify-center">
          <span className="truncate text-mcs-xs font-medium text-mcs-text-default">
            {entry.item.name}
          </span>
          <span
            className={cn(
              'truncate text-mcs-xs',
              Object.keys(entry.enchants).length > 0 ? 'text-mcs-purple-fg' : 'text-mcs-text-muted',
            )}
          >
            {summary || '无附加属性'}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5">
          <CountStepper entry={entry} onSetCount={onSetCount} />
          {canEnchant ? (
            <button
              type="button"
              onClick={() => onTogglePanel('ench')}
              aria-expanded={openPanel === 'ench'}
              aria-label={`${entry.item.name} 附魔设置`}
              className={cn(
                'flex size-6 items-center justify-center rounded-mcs-xs',
                openPanel === 'ench'
                  ? 'bg-mcs-purple-bg-subtle text-mcs-purple-fg'
                  : 'text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default',
              )}
            >
              <Wand2 className="size-3.5" aria-hidden />
            </button>
          ) : effect ? (
            <button
              type="button"
              onClick={() => onTogglePanel('potion')}
              aria-expanded={openPanel === 'potion'}
              aria-label={`${entry.item.name} 药水配置`}
              className={cn(
                'flex size-6 items-center justify-center rounded-mcs-xs',
                openPanel === 'potion'
                  ? 'bg-mcs-bg-secondary text-mcs-text-default'
                  : 'text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default',
              )}
              style={{ color: openPanel === 'potion' ? effectColorHex(effect) : undefined }}
            >
              <FlaskConical className="size-3.5" aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onRemove}
            aria-label={`移除 ${entry.item.name}`}
            className="flex size-6 items-center justify-center rounded-mcs-xs text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-error-fg"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </span>
      </div>
      {openPanel === 'ench' && (
        <div className="px-2.5 pb-2.5">
          <EnchantBody entry={entry} onToggle={onToggleEnchant} onSetLevel={onSetEnchantLevel} />
        </div>
      )}
      {openPanel === 'potion' && entry.potion !== null && (
        <div className="px-2.5 pb-2.5">
          <PotionBody entry={entry} onSet={onSetPotion} />
        </div>
      )}
    </li>
  )
}

export interface GiveTicketProps {
  plan: GivePlan
  expired: boolean
  submitRef: RefObject<HTMLButtonElement | null>
  running: boolean
  openPanelId: string | null
  openPanelKind: 'ench' | 'potion' | null
  onTogglePanel: (id: string, kind: 'ench' | 'potion') => void
  onSetCount: (id: string, count: number) => void
  onToggleEnchant: (id: string, enchId: string) => void
  onSetEnchantLevel: (id: string, enchId: string, level: number) => void
  onSetPotion: (id: string, potion: NonNullable<GiveEntry['potion']>) => void
  onRemove: (id: string) => void
  onClear: () => void
  onGive: () => void
  /** 窄容器下的底部抽屉关闭（宽容器不需要） */
  onCloseDrawer?: () => void
}

function Recipients({ plan }: { plan: GivePlan }) {
  return (
    <div className="space-y-1 text-mcs-xs wrap-anywhere">
      <p className="font-medium text-mcs-text-default">{plan.scope}</p>
      {plan.batch && plan.recipients.length > 0 && (
        <p>{plan.recipients.map((t) => t.name).join('、')}</p>
      )}
      {plan.offline.length > 0 && plan.batch && (
        <p className="text-mcs-warning-fg">
          离线跳过 {plan.offline.length} 人：{plan.offline.map((t) => t.name).join('、')}
        </p>
      )}
      {plan.skipped.length > 0 && <p>不重复发放：{plan.skipped.map((t) => t.name).join('、')}</p>}
    </div>
  )
}
function Commands({ plan }: { plan: GivePlan }) {
  return (
    <pre
      aria-label="全部发放命令"
      className="max-h-32 overflow-auto rounded-mcs-xs bg-mcs-terminal-bg p-2 font-mono text-mcs-xs whitespace-pre-wrap break-all text-mcs-terminal-fg"
    >
      {plan.commands}
    </pre>
  )
}
export function GiveReview({ plan }: { plan: GivePlan }) {
  return (
    <div className="min-w-0 space-y-2 text-mcs-sm">
      <Recipients plan={plan} />
      <p>
        {plan.recipients.length} 名在线玩家 · {plan.summary}
      </p>
      <ul>
        {plan.entries.map((e) => (
          <li key={e.item.id}>
            {e.item.name} × {e.count} {summarizeGiveEntry(e)}
          </li>
        ))}
      </ul>
      <Commands plan={plan} />
    </div>
  )
}
export function GiveTicket({
  plan,
  expired,
  submitRef,
  running,
  openPanelId,
  openPanelKind,
  onTogglePanel,
  onSetCount,
  onToggleEnchant,
  onSetEnchantLevel,
  onSetPotion,
  onRemove,
  onClear,
  onGive,
  onCloseDrawer,
}: GiveTicketProps) {
  const [showAllCommands, setShowAllCommands] = useState(false)

  const { entries, receipts, lines, blocked, action, summary } = plan
  const first = lines[0]
  const copyAll = async () => {
    if (await copyText(plan.commands)) toast.success('命令已复制', { duration: 1500 })
    else toast.error('复制失败，请手动复制')
  }
  return (
    <aside
      className="flex min-h-0 min-w-0 flex-col overflow-y-auto border-l border-mcs-border-muted bg-mcs-bg-muted"
      aria-label="发放清单"
      data-testid="give-ticket"
    >
      <div className="flex min-h-10 shrink-0 items-center gap-2 px-3 text-mcs-sm">
        <strong>发放清单</strong>
        <span className="text-mcs-xs text-mcs-text-muted">{entries.length} 种</span>
        <div className="ml-auto flex gap-1">
          {(entries.length > 0 || plan.retry) && (
            <Button
              variant="ghost"
              size="xs"
              disabled={running}
              onClick={onClear}
              aria-label="清空已选物品"
            >
              {plan.retry ? '结束本次发放' : '清空'}
            </Button>
          )}
          {onCloseDrawer && (
            <Button variant="ghost" size="icon-sm" onClick={onCloseDrawer} aria-label="收起清单">
              <X aria-hidden />
            </Button>
          )}
        </div>
      </div>
      <div className="min-h-24 flex-1 overflow-y-auto text-mcs-text-muted">
        <div className="border-b border-mcs-border-muted px-3 pb-2">
          <Recipients plan={plan} />
        </div>
        {plan.retry && (
          <div role="status" className="space-y-1 px-3 py-2 text-mcs-xs wrap-anywhere">
            <p>
              成功 {receipts.filter((r) => r.status === 'success').length} 条，失败{' '}
              {receipts.filter((r) => r.status === 'failed').length} 条，未确认{' '}
              {receipts.filter((r) => r.status === 'unconfirmed').length} 条
            </p>
            {receipts
              .filter((r) => r.status !== 'success')
              .map((r) => (
                <p key={r.key}>
                  {r.target.name} · {r.entry.item.name} × {r.entry.count}：
                  {r.status === 'failed' ? '失败，可重试' : '未确认，请先在游戏中核对'} · {r.error}
                </p>
              ))}
          </div>
        )}
        {!entries.length && !plan.retry && (
          <div className="flex flex-col items-center gap-3 px-5 py-8 text-center text-mcs-sm">
            <Package className="size-8" aria-hidden />
            <p>还没有物品。点选目录里的物品，或直接从礼包开始。</p>
          </div>
        )}
        <fieldset disabled={running || plan.retry} className="min-w-0">
          <ul>
            {entries.map((entry) => (
              <TicketRow
                key={entry.item.id}
                entry={entry}
                openPanel={openPanelId === entry.item.id ? openPanelKind : null}
                onTogglePanel={(kind) => onTogglePanel(entry.item.id, kind)}
                onSetCount={(count) => onSetCount(entry.item.id, count)}
                onToggleEnchant={(enchId) => onToggleEnchant(entry.item.id, enchId)}
                onSetEnchantLevel={(enchId, level) =>
                  onSetEnchantLevel(entry.item.id, enchId, level)
                }
                onSetPotion={(potion) => onSetPotion(entry.item.id, potion)}
                onRemove={() => onRemove(entry.item.id)}
              />
            ))}
          </ul>
        </fieldset>
      </div>
      <div className="flex shrink-0 flex-col gap-2 border-t border-mcs-border-muted p-3">
        {expired && (
          <p role="status" className="text-mcs-xs text-mcs-warning-fg">
            发放范围、清单或服务器状态已变化，请重新核对。
          </p>
        )}
        {blocked && (
          <NoticeBanner variant="warning" icon={AlertTriangle}>
            {blocked}
          </NoticeBanner>
        )}
        {first && (
          <>
            <div className="flex items-center gap-2 rounded-mcs-sm bg-mcs-terminal-bg py-1.5 pr-1.5 pl-2.5">
              <Terminal className="size-3.5 shrink-0 text-mcs-terminal-accent" aria-hidden />
              <code
                className="min-w-0 flex-1 truncate font-mono text-mcs-xs text-mcs-terminal-fg-bright"
                title={first.command}
                data-testid="give-command-preview"
              >
                {first.command}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setShowAllCommands((v) => !v)}
                aria-expanded={showAllCommands}
                className={COMMAND_PREVIEW_ACTION}
              >
                {showAllCommands
                  ? '收起'
                  : lines.length > 1
                    ? '等 ' + lines.length + ' 条'
                    : '展开'}
              </Button>
              <CommandPreviewCopy onClick={() => void copyAll()} />
            </div>
            {showAllCommands && <Commands plan={plan} />}
          </>
        )}
        <p
          data-testid="give-summary"
          className="text-mcs-xs text-mcs-text-muted tabular-nums"
          aria-live="polite"
        >
          {summary}
        </p>
        <Button ref={submitRef} disabled={!first || running} onClick={onGive} aria-label={action}>
          <Check aria-hidden />
          {running ? '执行中…' : action}
        </Button>
      </div>
    </aside>
  )
}
