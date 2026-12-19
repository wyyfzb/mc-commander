import { Cloud, CloudAlert, CloudCheck, CloudOff, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { SEMANTIC_TONE_CLASSES } from './tone'

export type IndicatorStatus = 'connected' | 'connecting' | 'disconnected' | 'degraded'

// 图标形状与颜色各自区分连接档位，窄屏只收起文字，不切换成服务器的运行或刷新状态。
const STATUS_CONFIG: Record<IndicatorStatus, { icon: LucideIcon; color: string; label: string }> = {
  connected: { icon: CloudCheck, color: SEMANTIC_TONE_CLASSES.success.text, label: '已连接' },
  connecting: { icon: Cloud, color: SEMANTIC_TONE_CLASSES.info.text, label: '连接中' },
  disconnected: { icon: CloudOff, color: 'text-mcs-text-muted', label: '未连接' },
  // 实时通道断开不代表 HTTP 不可达，也不足以保证轮询成功。
  degraded: { icon: CloudAlert, color: SEMANTIC_TONE_CLASSES.warning.text, label: '实时推送已断' },
}

interface StatusIndicatorProps {
  status: IndicatorStatus
  className?: string
}

export function StatusIndicator({ status, className }: StatusIndicatorProps) {
  const { icon: Icon, color, label } = STATUS_CONFIG[status]
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 text-mcs-xs font-medium whitespace-nowrap text-mcs-text-muted',
        className,
      )}
      data-status={status}
      aria-live="polite"
      aria-atomic="true"
      title={`面板${label}`}
    >
      <span
        className={cn('relative inline-flex size-4 items-center justify-center', color)}
        aria-hidden
      >
        {status === 'connecting' && (
          <span className="absolute size-3 animate-ping rounded-full bg-mcs-info-fg opacity-(--mcs-ripple-opacity)" />
        )}
        <Icon className="relative size-4" />
      </span>
      <span className="@max-lg:sr-only">
        面板<span>{label}</span>
      </span>
    </span>
  )
}
