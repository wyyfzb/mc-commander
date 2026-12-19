import type { ReactNode, Ref } from 'react'
import { cn } from '@/lib/utils'
import { TONE_SELECTED_CLASSES, toneClasses } from './tone'

/**
 * Chip —— 通用标签/切换chip（全 token；Tasteful Friction 系列）
 * - 无 onClick → 静态展示 chip（tone 决定语义色）
 * - 有 onClick + selected → 切换按钮（aria-pressed）
 * - 有 onClick 无 selected → 动作按钮（模板填充等）
 * - 只读状态展示请用 StatusPill（同一 tone 词表，形状与档位不同）
 *
 * 作为**单选组成员**时由 `useRadioGroup().itemProps(i)` 展开传入 role/aria-checked/tabIndex/ref：
 * 此时按 radio 渲染、不再发 aria-pressed（两套语义互斥，同时出现读屏会播报矛盾信息）。
 */

export type ChipTone =
  | 'default'
  | 'muted'
  | 'accent'
  | 'success'
  | 'warning'
  | 'error'
  | 'info'
  | 'purple'

/** 中性两档：Chip 的静态面用 bg-default、次级用 bg-subtle（语义六色走共用词表 mcs/tone） */
const NEUTRAL_TONE_CLASSES: Record<'default' | 'muted', string> = {
  default: 'border-mcs-border-muted bg-mcs-bg-default text-mcs-text-muted',
  muted: 'border-mcs-border-muted bg-mcs-bg-subtle text-mcs-text-muted',
}

const TONE_CLASSES: Record<ChipTone, string> = {
  ...NEUTRAL_TONE_CLASSES,
  accent: toneClasses('accent'),
  success: toneClasses('success'),
  warning: toneClasses('warning'),
  error: toneClasses('error'),
  info: toneClasses('info'),
  purple: toneClasses('purple'),
}

interface ChipProps {
  tone?: ChipTone
  /** 选中态（accent 强调）；仅切换类 chip 使用 */
  selected?: boolean
  disabled?: boolean
  /** 提供 onClick 才渲染为 button */
  onClick?: () => void
  ariaLabel?: string
  /** 悬停完整内容提示（截断展示用） */
  title?: string
  className?: string
  children: ReactNode
  /** 指针事件透传（命令预览悬停等场景） */
  onPointerEnter?: (e: React.PointerEvent) => void
  onPointerLeave?: (e: React.PointerEvent) => void
  /** 单选组成员语义（由 useRadioGroup 展开传入；给了 role 就不再发 aria-pressed） */
  role?: 'radio'
  'aria-checked'?: boolean
  tabIndex?: number
  ref?: Ref<HTMLButtonElement>
}

export function Chip({
  tone = 'default',
  selected,
  disabled = false,
  onClick,
  ariaLabel,
  title,
  className,
  children,
  onPointerEnter,
  onPointerLeave,
  role,
  'aria-checked': ariaChecked,
  tabIndex,
  ref,
}: ChipProps) {
  const base =
    'inline-flex h-6 max-w-full items-center justify-center gap-1 truncate rounded-mcs-xs border bg-clip-padding px-2 text-mcs-xs'
  const toneClass = selected ? TONE_SELECTED_CLASSES : TONE_CLASSES[tone]

  if (onClick != null) {
    return (
      <button
        type="button"
        ref={ref}
        onClick={onClick}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        disabled={disabled}
        role={role}
        aria-checked={role === 'radio' ? ariaChecked : undefined}
        aria-pressed={
          role === 'radio'
            ? undefined
            : selected != null
              ? selected
                ? 'true'
                : 'false'
              : undefined
        }
        tabIndex={tabIndex}
        aria-label={ariaLabel}
        title={title}
        className={cn(
          base,
          toneClass,
          'min-w-6 cursor-pointer font-medium select-none transition-colors duration-mcs-fast ease-mcs-out disabled:cursor-not-allowed disabled:opacity-70',
          selected
            ? 'enabled:hover:border-mcs-accent-fg enabled:active:inset-ring enabled:active:inset-ring-mcs-accent-fg'
            : 'border-mcs-border-default enabled:hover:bg-mcs-state-hover enabled:active:bg-mcs-state-pressed',
          className,
        )}
      >
        {children}
      </button>
    )
  }
  return (
    <span
      title={title}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={cn(base, toneClass, className)}
    >
      {children}
    </span>
  )
}
