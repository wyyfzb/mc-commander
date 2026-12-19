import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { Slot } from 'radix-ui'

import { cn } from '@/lib/utils'
import { TONE_SELECTED_CLASSES } from '@/components/mcs/tone'

// 圆角按钮的四角不接收点击；中心 24×24 的透明方形保持命中，不向相邻控件延伸。
export const CONTROL_HIT_AREA =
  'relative after:absolute after:top-1/2 after:left-1/2 after:size-6 after:-translate-1/2'

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-mcs-sm border border-transparent bg-clip-padding text-mcs-md font-medium whitespace-nowrap transition-colors duration-mcs-fast ease-mcs-out select-none disabled:pointer-events-none disabled:opacity-70 aria-invalid:border-mcs-error-fg [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'border-mcs-accent-border-strong bg-mcs-accent text-mcs-on-accent shadow-mcs-accent-button hover:bg-mcs-accent-hover active:shadow-none',
        outline:
          'border-mcs-border-default text-mcs-text-default hover:border-mcs-text-muted hover:bg-mcs-state-hover active:bg-mcs-state-pressed aria-expanded:bg-mcs-state-pressed',
        // 选中底色承载持续状态，鼠标悬停时只加强边界。
        selected: `${TONE_SELECTED_CLASSES} hover:border-mcs-accent-fg active:inset-ring active:inset-ring-mcs-accent-fg`,
        secondary:
          'bg-mcs-bg-secondary text-mcs-text-default hover:bg-mcs-state-hover active:bg-mcs-state-pressed aria-expanded:bg-mcs-state-pressed',
        ghost:
          'text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default active:bg-mcs-state-pressed aria-expanded:bg-mcs-state-pressed aria-expanded:text-mcs-text-default aria-pressed:bg-mcs-state-pressed aria-pressed:text-mcs-text-default',
        destructive:
          'border-mcs-error-border-strong bg-mcs-error-bg-subtle text-mcs-error-fg hover:border-mcs-error-fg hover:shadow-mcs-glow-error active:shadow-none',
        'destructive-outline':
          'border-mcs-error-border-strong bg-mcs-bg-secondary text-mcs-error-fg hover:bg-mcs-state-hover-error active:border-mcs-error-fg',
        link: 'text-mcs-accent-fg underline underline-offset-4 hover:decoration-2 active:underline-offset-2',
      },
      size: {
        default:
          'h-10 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5',
        xs: "h-6 gap-1 rounded-mcs-xs px-2 text-mcs-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        sm: "h-7 gap-1 px-2.5 text-mcs-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: 'h-11 gap-2 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3',
        icon: 'size-10',
        'icon-xs': `${CONTROL_HIT_AREA} size-6 rounded-mcs-xs text-mcs-xs [&_svg:not([class*='size-'])]:size-3.5`,
        'icon-sm': 'size-7 text-mcs-xs',
        'icon-lg': 'size-11',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

function Button({
  className,
  variant = 'default',
  size = 'default',
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : 'button'

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
