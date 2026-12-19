import { Copy, Terminal } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { copyText } from '@/lib/clipboard'

// 终端始终深底；亮色主题的普通文字和悬停层在这里不可用。
export const COMMAND_PREVIEW_ACTION =
  'text-mcs-terminal-fg hover:bg-transparent hover:text-mcs-terminal-fg-bright hover:border-mcs-terminal-subtle active:border-mcs-terminal-fg-bright aria-expanded:text-mcs-terminal-fg-bright aria-expanded:border-mcs-terminal-subtle focus-visible:outline-mcs-terminal-fg-bright'

export function CommandPreviewCopy({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      onClick={onClick}
      aria-label="复制命令"
      className={COMMAND_PREVIEW_ACTION}
    >
      <Copy aria-hidden />
    </Button>
  )
}

export function CommandPreview({ command }: { command: string }) {
  if (!command) return null
  const copy = async () => {
    const ok = await copyText(command)
    if (ok) toast.success('命令已复制', { duration: 1500 })
    else toast.error('复制失败，请手动复制')
  }
  return (
    <div
      className="flex items-center gap-2 rounded-mcs-sm border border-mcs-border-muted bg-mcs-terminal-bg py-1.5 pr-1.5 pl-2.5"
      data-testid="command-preview"
    >
      <Terminal className="size-3.5 shrink-0 text-mcs-terminal-accent" aria-hidden />
      <code
        className="min-w-0 flex-1 truncate font-mono text-mcs-xs text-mcs-terminal-fg-bright"
        title={command}
      >
        {command}
      </code>
      <CommandPreviewCopy onClick={() => void copy()} />
    </div>
  )
}
