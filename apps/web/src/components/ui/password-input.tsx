import { useState } from 'react'
import { Eye, EyeOff, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/**
 * PasswordInput —— 密码输入统一组件（显隐切换 + CapsLock 提醒）
 * 显隐交互由应用内按钮承载：Edge 注入的原生 reveal 按钮已在 index.css
 * 全局隐藏（须置于 @layer 外，见该处注释）
 * 高度不在基座（缺省随 ui/input 的 h-10，全站输入统一 40px 档），调用点无需自备高度类
 */
export function PasswordInput({
  id,
  value,
  onChange,
  placeholder,
  autoComplete,
  autoFocus,
  className,
  showCapsLock = true,
  revealLabels = { show: '显示密码', hide: '隐藏密码' },
}: {
  id: string
  value: string
  onChange: (v: string) => void
  placeholder?: string
  autoComplete?: string
  autoFocus?: boolean
  className?: string
  showCapsLock?: boolean
  /** 显隐按钮的可访问名：密钥/token 类字段须传入自身语义，避免读屏把密钥播报成「密码」 */
  revealLabels?: { show: string; hide: string }
}) {
  const [visible, setVisible] = useState(false)
  const [capsLock, setCapsLock] = useState(false)

  return (
    <div className="space-y-1">
      <div className="relative">
        <Input
          id={id}
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyUp={(e) => setCapsLock(e.getModifierState?.('CapsLock') ?? false)}
          placeholder={placeholder}
          autoComplete={autoComplete}
          autoFocus={autoFocus}
          className={cn('pr-10 font-mono', className)}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? revealLabels.hide : revealLabels.show}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-mcs-xs"
        >
          {visible ? (
            <EyeOff className="size-4" aria-hidden />
          ) : (
            <Eye className="size-4" aria-hidden />
          )}
        </Button>
      </div>
      {showCapsLock && capsLock && (
        <p className="flex items-center gap-1 text-mcs-xs text-mcs-warning-fg" role="status">
          <TriangleAlert className="size-3" aria-hidden />
          大写锁定已开启
        </p>
      )}
    </div>
  )
}
