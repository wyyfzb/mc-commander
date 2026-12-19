'use client'

/**
 * Slider —— shadcn/ui radix-nova 滑块基座（radix-ui Slider 封装，服务器内存分配用）
 */
import * as React from 'react'
import { Slider as SliderPrimitive } from 'radix-ui'

import { cn } from '@/lib/utils'
import { CONTROL_HIT_AREA } from '@/components/ui/button'

function Slider({
  className,
  'aria-label': ariaLabel,
  ...props
}: React.ComponentProps<typeof SliderPrimitive.Root>) {
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      className={cn(
        'relative flex h-6 w-full touch-none items-center select-none data-disabled:pointer-events-none data-disabled:opacity-70',
        className,
      )}
      {...props}
    >
      <SliderPrimitive.Track
        data-slot="slider-track"
        className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-mcs-bg-secondary"
      >
        <SliderPrimitive.Range
          data-slot="slider-range"
          className="absolute h-full bg-mcs-accent-fg"
        />
      </SliderPrimitive.Track>
      {/* radix 1.x：role=slider 与可访问名在 Thumb 上，Root 不接受 aria-label */}
      <SliderPrimitive.Thumb
        data-slot="slider-thumb"
        aria-label={ariaLabel}
        className={cn(
          CONTROL_HIT_AREA,
          'block size-6 shrink-0 rounded-full border-2 border-mcs-accent-fg bg-mcs-bg-field shadow-mcs-thumb transition-colors duration-mcs-fast hover:border-mcs-text-default',
        )}
      />
    </SliderPrimitive.Root>
  )
}

export { Slider }
