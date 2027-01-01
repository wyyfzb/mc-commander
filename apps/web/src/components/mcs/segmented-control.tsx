import type { CSSProperties } from 'react'
import type { LucideIcon } from 'lucide-react'
import { useRadioGroup } from '@/hooks/use-radio-group'
import { cn } from '@/lib/utils'
import { TONE_SELECTED_SURFACE_CLASSES } from './tone'

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  icon?: LucideIcon
  description?: string
}

interface SegmentedControlProps<T extends string> {
  /** 单选组可访问名（读屏播报「<名>，单选组」） */
  label: string
  /** null 表示当前无选中（例如读数未知），滑块隐藏但选项仍可操作 */
  value: T | null
  options: readonly SegmentedOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  /** 在途时保留焦点和方向键导航，不接受重复激活。 */
  busy?: boolean
  /** 0–1 的时段进度；给定时在滑块底部显示填充进度 */
  progress?: number | null
  className?: string
}

/**
 * SegmentedControl —— 互斥选项组滑块。
 * 用同一轨道内的滑块表达「这一组只能选一个」，而不是一排互不相干的按钮；
 * 键盘与读屏语义由 useRadioGroup 统一承担（radiogroup / radio / roving tabindex）。
 * 方向键只移动焦点，Enter/Space 或点击才触发 onChange（选项可能直接发送命令）。
 */
export function SegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  busy = false,
  progress = null,
  className,
}: SegmentedControlProps<T>) {
  function select(next: T) {
    if (!disabled && !busy && next !== value) onChange(next)
  }
  const group = useRadioGroup<T>({
    label,
    value,
    values: options.map((option) => option.value),
    onChange: select,
    selectOnFocus: false,
  })
  const selectedIndex = options.findIndex((option) => option.value === value)
  const progressPct = progress == null ? null : Math.max(0, Math.min(1, progress)) * 100

  return (
    <div
      {...group.groupProps}
      aria-disabled={disabled || undefined}
      aria-busy={busy || undefined}
      className={cn(
        'relative grid auto-cols-fr grid-flow-col rounded-mcs-sm bg-mcs-bg-secondary p-0.5',
        className,
      )}
    >
      {selectedIndex >= 0 && (
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-y-0.5 left-0.5 rounded-mcs-xs border shadow-mcs-thumb motion-safe:transition-transform duration-mcs-base ease-mcs-snappy',
            progressPct != null && 'mcs-segmented-thumb-progress',
            TONE_SELECTED_SURFACE_CLASSES,
          )}
          style={
            {
              width: `calc((100% - 0.25rem) / ${options.length})`,
              transform: `translateX(${selectedIndex * 100}%)`,
              ...(progressPct != null ? { '--seg-progress': `${progressPct}%` } : {}),
            } as CSSProperties
          }
        />
      )}
      {options.map((option, index) => {
        const selected = option.value === value
        const Icon = option.icon
        return (
          <button
            key={option.value}
            type="button"
            disabled={disabled}
            {...group.itemProps(index)}
            aria-disabled={busy || undefined}
            aria-description={selected || disabled ? undefined : option.description}
            title={selected || disabled ? undefined : option.description}
            onClick={() => select(option.value)}
            className={cn(
              'relative z-(--mcs-z-local) inline-flex h-8 min-w-0 items-center justify-center gap-1 rounded-mcs-xs px-1 text-mcs-xs font-medium whitespace-nowrap transition-colors duration-mcs-fast ease-mcs-out',
              'focus-visible:-outline-offset-2',
              selected
                ? 'text-mcs-accent-fg'
                : 'text-mcs-text-muted enabled:hover:bg-mcs-state-hover enabled:hover:text-mcs-text-default enabled:active:bg-mcs-state-pressed',
              disabled && 'cursor-not-allowed',
              busy && 'cursor-wait',
            )}
          >
            {Icon && <Icon className="size-3.5 shrink-0" aria-hidden />}
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
