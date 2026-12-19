import {
  buildGiveCommand,
  getEnchantmentById,
  toRoman,
  type GiveCommandParams,
} from './mc-enchantments'
import { isItemAvailableIn, requiredVersionFor } from './mc-item-versions'
import type { MinecraftItem } from './mc-items'
import { POTION_LEVEL_ROMAN, type PotionConfig } from './mc-potions'

export interface GiveEntry {
  item: MinecraftItem
  count: number
  enchants: Record<string, number>
  potion: PotionConfig | null
}

/** 面板单项数量上限，不代表服务器的协议上限。 */
export const MAX_GIVE_COUNT = 6400

export function itemAvailabilityError(item: MinecraftItem, mcVersion: string): string | null {
  if (!mcVersion) return null
  const need = requiredVersionFor(item.id)
  if (need === null || isItemAvailableIn(item.id, mcVersion)) return null
  return `「${item.name}」需要 MC ${need}+，当前服务器是 ${mcVersion}`
}

export type GiveCommandResult = { ok: true; command: string } | { ok: false; error: string }

/** 版本不支持是清单可恢复的状态，不能让渲染中断。 */
export function tryBuildGiveCommand(params: GiveCommandParams): GiveCommandResult {
  try {
    return { ok: true, command: buildGiveCommand(params) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '命令生成失败' }
  }
}

function formatDuration(ticks: number): string {
  const seconds = Math.round(ticks / 20)
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return minutes > 0 ? `${minutes}:${String(rest).padStart(2, '0')}` : `${seconds}秒`
}

export function stackHint(item: MinecraftItem, count: number): string {
  if (item.stackSize <= 1 || count <= item.stackSize) return ''
  const stacks = Math.floor(count / item.stackSize)
  const rest = count % item.stackSize
  return rest > 0 ? `≈${stacks}组+${rest}` : `=${stacks}组`
}

export function summarizeGiveEntry(entry: GiveEntry): string {
  const parts: string[] = []
  const enchants = Object.entries(entry.enchants)
  if (enchants.length > 0) {
    parts.push(
      enchants
        .map(([id, level]) => `${getEnchantmentById(id)?.name ?? id} ${toRoman(level)}`)
        .join('、'),
    )
  }
  if (entry.potion !== null) {
    const { effect, bottle, level, duration } = entry.potion
    const bottleLabel =
      bottle.itemId === 'splash_potion'
        ? '喷溅'
        : bottle.itemId === 'lingering_potion'
          ? '滞留'
          : '饮用'
    const roman = POTION_LEVEL_ROMAN[level - 1] ?? String(level)
    const levelLabel = level > effect.vanillaMaxLevel ? `${roman}·自定义` : roman
    parts.push(
      `${bottleLabel} ${levelLabel} · ${effect.isInstant ? '瞬时' : formatDuration(duration)}`,
    )
  }
  const stacks = stackHint(entry.item, entry.count)
  if (stacks) parts.push(stacks)
  return parts.join(' · ')
}

export interface GiveTarget {
  key: string
  name: string
  isOnline: boolean
}

export interface GiveLine {
  key: string
  target: GiveTarget
  entry: GiveEntry
  command: string
}

export interface GiveReceipt extends GiveLine {
  status: 'success' | 'failed' | 'unconfirmed'
  error?: string
}

export interface GivePlanInput {
  instanceId: string
  mcVersion: string
  batch: boolean
  targets: GiveTarget[]
  entries: GiveEntry[]
  disabledReason?: string
  receipts: GiveReceipt[]
}

export type GivePlan = ReturnType<typeof buildGivePlan>

/** 重试以玩家身份和物品 ID 配对，不能用姓名、行号或整位玩家的成败代替。 */
export function buildGivePlan(input: GivePlanInput) {
  const { instanceId, mcVersion, batch, entries, receipts } = input
  const targets = Array.from(new Map(input.targets.map((t) => [t.key, t])).values())
  const retry = receipts.length > 0
  const failed = new Set(receipts.filter((r) => r.status === 'failed').map((r) => r.key))
  const recipients: GiveTarget[] = []
  const offline: GiveTarget[] = []
  const skipped: GiveTarget[] = []
  const counts: number[] = []
  const pending: GiveLine[] = []
  let blocked = input.disabledReason
  for (const target of targets) {
    const items = entries.flatMap((entry) => {
      const key = JSON.stringify([target.key, entry.item.id])
      return retry && !failed.has(key) ? [] : [{ key, entry }]
    })
    if (retry && items.length === 0) {
      skipped.push(target)
      continue
    }
    if (!target.isOnline) {
      offline.push(target)
      continue
    }
    recipients.push(target)
    counts.push(items.reduce((sum, { entry }) => sum + entry.count, 0))
    for (const { key, entry } of items) {
      if (blocked) break
      const built = tryBuildGiveCommand({ ...entry, playerName: target.name, mcVersion })
      if (!built.ok) blocked = `${built.error}，请移除该项或核对服务器版本。`
      else pending.push({ key, target, entry, command: built.command })
    }
  }
  if (!targets.length || targets.some((target) => !target.name.trim())) {
    blocked = '玩家状态未确认，请刷新名单后重试。'
  } else if (!recipients.length) {
    blocked =
      retry && !failed.size
        ? '没有可重试的命令，请先在游戏内核对未确认项。'
        : retry
          ? '待重试的玩家已离线，请等待上线。'
          : batch
            ? '所选玩家均已离线，无法执行'
            : `${targets[0]!.name} 已离线，无法发放。`
  }
  // 有一项不合法时整单阻断，避免复制或提交一份静默缺项的计划。
  const lines = blocked ? [] : pending
  const commands = lines.map((line) => line.command).join('\n')
  const total = lines.reduce((sum, line) => sum + line.entry.count, 0)
  const each = counts.every((count) => count === counts[0]) ? counts[0] : undefined
  const summary = !entries.length
    ? '清单为空'
    : blocked
      ? '暂停发放'
      : `${each === undefined ? '按人补发' : `每人 ${each} 个`} · 共 ${total} 个 · ${lines.length} 条命令`
  const scope = batch
    ? `已选 ${targets.length} 人 · 发给 ${recipients.length} 人`
    : targets[0]?.isOnline
      ? `发放给 ${targets[0].name}`
      : `目标：${targets[0]?.name ?? '待确认玩家'}`
  const action =
    blocked && !recipients.length
      ? '无法发放'
      : `${retry ? '重试' : '给予'} ${batch ? `${recipients.length} 名玩家` : targets[0]?.name}`
  const fingerprint = JSON.stringify([instanceId, mcVersion, batch, targets, blocked, commands])
  return {
    ...input,
    targets,
    recipients,
    offline,
    skipped,
    lines,
    commands,
    summary,
    scope,
    action,
    blocked,
    retry,
    fingerprint,
  }
}
