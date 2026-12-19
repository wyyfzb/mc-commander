import * as React from 'react'
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui'

import { cn } from '@/lib/utils'
import { CONTROL_HIT_AREA } from '@/components/ui/button'

function RadioGroup({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return (
    <RadioGroupPrimitive.Root
      data-slot="radio-group"
      className={cn(
        'grid w-full gap-2',
        // 卡片用 label 承担交互面；隐藏的单选本体无法显示焦点环。
        '[&_label:has(>.sr-only:focus-visible)]:outline-2 [&_label:has(>.sr-only:focus-visible)]:outline-offset-2 [&_label:has(>.sr-only:focus-visible)]:outline-mcs-focus-ring',
        className,
      )}
      {...props}
    />
  )
}

function RadioGroupItem({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="radio-group-item"
      className={cn(
        CONTROL_HIT_AREA,
        'peer flex size-4 shrink-0 items-center justify-center rounded-full border border-mcs-border-default bg-mcs-bg-field bg-clip-padding transition-colors duration-mcs-fast enabled:hover:border-mcs-text-muted disabled:cursor-not-allowed disabled:opacity-70 aria-invalid:border-mcs-error-fg',
        '[&.sr-only]:absolute [&.sr-only]:size-px',
        'data-checked:border-mcs-accent-border-strong data-checked:bg-mcs-accent-bg-subtle data-checked:enabled:hover:border-mcs-accent-fg',
        className,
      )}
      {...props}
    >
      <RadioGroupPrimitive.Indicator
        data-slot="radio-group-indicator"
        className="size-2 rounded-full bg-mcs-accent-fg"
      />
    </RadioGroupPrimitive.Item>
  )
}

export { RadioGroup, RadioGroupItem }
