import type { Player } from '@/api/types'

export const GAME_MODE_LABELS: Record<string, string> = {
  survival: '生存',
  creative: '创造',
  adventure: '冒险',
  spectator: '旁观',
}

export const DIMENSION_LABELS: Record<string, string> = {
  overworld: '主世界',
  nether: '下界',
  end: '末地',
}

/** 详情回退只保证身份字段，动态读数可能缺席。 */
export function reading(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? value : null
}

/** 名单、概览和治疗入口必须使用同一条半血边界，不假设原版上限。 */
export function vitality(player: Pick<Player, 'health' | 'maxHealth' | 'armor'>) {
  const health = reading(player.health)
  const limit = reading(player.maxHealth)
  const maxHealth = limit !== null && limit > 0 ? limit : null
  return {
    health,
    maxHealth,
    armor: reading(player.armor),
    low: health !== null && maxHealth !== null && health < maxHealth / 2,
  }
}

export function toRomanLabel(level: number): string {
  const romans = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X']
  return romans[level - 1] ?? String(level)
}

export function formatEffectDuration(seconds: number): string {
  if (seconds < 0) return '∞'
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function formatPlayTime(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—'
  if (seconds < 60) return `${Math.floor(seconds)}s`
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`
}
