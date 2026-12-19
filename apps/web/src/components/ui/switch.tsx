'use client'

import * as React from 'react'
import { Switch as SwitchPrimitive } from 'radix-ui'

import { cn } from '@/lib/utils'
import { CONTROL_HIT_AREA } from '@/components/ui/button'

function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        CONTROL_HIT_AREA,
        'peer inline-flex h-6 w-9 shrink-0 items-center rounded-full border border-mcs-border-default bg-mcs-bg-field bg-clip-padding p-0.5 transition-colors duration-mcs-fast ease-mcs-out enabled:hover:border-mcs-text-muted disabled:cursor-not-allowed disabled:opacity-70',
        // 自定义开关柄依赖轨道底色，悬停只加强轮廓。
        'data-checked:border-mcs-accent-border-strong data-checked:bg-mcs-accent data-checked:enabled:hover:border-mcs-accent-fg',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none block size-4 rounded-full bg-mcs-text-muted shadow-mcs-thumb transition-transform duration-mcs-fast ease-mcs-snappy data-checked:translate-x-3.5 data-checked:bg-mcs-on-accent"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
