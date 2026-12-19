import * as React from 'react'

import { cn } from '@/lib/utils'

// 输入、选择和组合输入共用外框。校验只改描边，键盘焦点由独立的全局轮廓承担。
export const FIELD_FRAME =
  'rounded-mcs-sm border border-mcs-border-default bg-mcs-bg-field bg-clip-padding text-mcs-text-default transition-colors duration-mcs-fast ease-mcs-out hover:border-mcs-text-muted'

export const FIELD_CONTROL = `${FIELD_FRAME} disabled:pointer-events-none disabled:border-mcs-border-container disabled:bg-mcs-bg-subtle disabled:text-mcs-text-muted aria-invalid:border-mcs-error-fg`

// 单行、多行和命令输入共用移动端字号，避免 iOS 聚焦放大。
export const INPUT_TEXT = 'text-base placeholder:text-mcs-text-muted md:text-mcs-sm'

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        FIELD_CONTROL,
        INPUT_TEXT,
        'h-10 w-full min-w-0 px-2.5 py-1 file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-mcs-md file:font-medium file:text-mcs-text-default',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
