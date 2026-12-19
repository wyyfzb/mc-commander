'use client'

import * as React from 'react'
import { Checkbox as CheckboxPrimitive } from 'radix-ui'

import { cn } from '@/lib/utils'
import { CONTROL_HIT_AREA } from '@/components/ui/button'
import { CheckIcon, MinusIcon } from 'lucide-react'

function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        CONTROL_HIT_AREA,
        'peer flex size-4 shrink-0 items-center justify-center rounded-mcs-xs border border-mcs-border-default bg-mcs-bg-field bg-clip-padding transition-colors duration-mcs-fast enabled:hover:border-mcs-text-muted disabled:cursor-not-allowed disabled:opacity-70 aria-invalid:border-mcs-error-fg',
        'not-data-unchecked:border-mcs-accent-border-strong not-data-unchecked:bg-mcs-accent not-data-unchecked:text-mcs-on-accent not-data-unchecked:enabled:hover:border-mcs-accent-fg not-data-unchecked:enabled:hover:bg-mcs-accent-hover',
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current [&>svg]:size-3.5"
      >
        {props.checked === 'indeterminate' ? <MinusIcon /> : <CheckIcon />}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
