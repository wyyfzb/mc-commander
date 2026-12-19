import { Heart, Shield } from 'lucide-react'
import type { Player } from '@/api/types'
import { cn } from '@/lib/utils'
import { vitality } from './detail-overview-format'

export function HeartsArmor(props: Pick<Player, 'health' | 'maxHealth' | 'armor'>) {
  const { health, maxHealth, armor, low } = vitality(props)
  if (health === null && maxHealth === null && armor === null) {
    return <span className="text-mcs-xs text-mcs-text-muted">--</span>
  }

  const hp = health === null ? '生命未采集' : `生命 ${health}`
  const limit =
    maxHealth === null
      ? health === null
        ? ''
        : '，上限未知'
      : health === null
        ? `，上限 ${maxHealth}`
        : `/${maxHealth}`
  const label = `${hp}${limit}，${armor === null ? '护甲未采集' : `护甲 ${armor}`}${low ? '，生命不足一半' : ''}`
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="mcs-num inline-flex min-w-0 items-center gap-2 whitespace-nowrap text-mcs-xs text-mcs-text-default"
    >
      <span className={cn('inline-flex min-w-0 items-center gap-1', low && 'text-mcs-error-fg')}>
        <Heart aria-hidden className="size-3.5 shrink-0" fill={low ? 'currentColor' : 'none'} />
        <span className="truncate">
          {health ?? '--'}
          {(health !== null || maxHealth !== null) && (
            <span className="text-mcs-text-muted">/{maxHealth ?? '—'}</span>
          )}
        </span>
      </span>
      <span className="inline-flex shrink-0 items-center gap-1">
        <Shield className="size-3.5 text-mcs-info-fg" aria-hidden />
        {armor ?? '--'}
      </span>
    </span>
  )
}
