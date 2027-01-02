/**
 * 传送 Tab 共享工具：维度展示与坐标格式化。
 *
 * 维度色走 --mcs-dimension-* token（未注册为 Tailwind 色板，行内 var 引用）；
 * 维度未识别回退 muted 文本色；坐标统一四舍五入取整展示。
 */
import { OVERWORLD, resolveRespawnTarget, type TeleportPoint } from '@/lib/mc-teleport'
import { DIMENSION_META, isVanillaDimension } from '../player-table-config'
import type { Player } from '@/api/types'

export function dimensionColor(dimension: string | null | undefined): string {
  return isVanillaDimension(dimension)
    ? `var(${DIMENSION_META[dimension].token})`
    : 'var(--mcs-text-muted)'
}

export function dimensionLabel(dimension: string | null | undefined): string {
  return isVanillaDimension(dimension) ? DIMENSION_META[dimension].label : dimension || '未知维度'
}

/** 不把尚未读取的个人复活点当成未设置，也不把原点当成世界出生点。 */
export function knownRespawnTarget(
  player: Pick<Player, 'respawnKnown' | 'respawnPoint' | 'spawnPoint'> | null,
) {
  return player?.respawnKnown ? resolveRespawnTarget(player.respawnPoint, player.spawnPoint) : null
}

export function formatDestination(point: TeleportPoint | null) {
  if (!point) return '--'
  const dimension = point.dimension ?? OVERWORLD
  const label =
    dimension === OVERWORLD
      ? '主世界'
      : dimension === 'minecraft:the_nether'
        ? '下界'
        : dimension === 'minecraft:the_end'
          ? '末地'
          : dimension
  return `${label} · ${formatCoords(point)}`
}

export function formatCoords(point: TeleportPoint | null | undefined): string {
  if (!point) return '--'
  return `${Math.round(point.x)}, ${Math.round(point.y)}, ${Math.round(point.z)}`
}
