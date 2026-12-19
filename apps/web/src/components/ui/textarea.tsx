import * as React from 'react'

import { cn } from '@/lib/utils'
import { FIELD_CONTROL, INPUT_TEXT } from '@/components/ui/input'

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        FIELD_CONTROL,
        INPUT_TEXT,
        'flex field-sizing-content min-h-16 w-full px-2.5 py-2',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
