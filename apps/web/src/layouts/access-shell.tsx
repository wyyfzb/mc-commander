import type { ReactNode } from 'react'
import { Moon, Sun } from 'lucide-react'
import { AccessScene } from '@/components/mcs/access-scene'
import { BrandLogo } from '@/components/mcs/brand-logo'
import { Card } from '@/components/mcs/card'
import { IconButton } from '@/components/mcs/icon-button'
import { changeThemeFrom, useResolvedTheme } from '@/hooks/use-resolved-theme'
import '@/styles/access.css'

interface AccessShellProps {
  title: string
  description: string
  headline: string
  children: ReactNode
  footer?: ReactNode
}

/** 登录和 API Key 直连共用品牌外壳，表单自行管理步骤和提交状态。 */
export function AccessShell({ title, description, headline, children, footer }: AccessShellProps) {
  const dark = useResolvedTheme() === 'dark'
  const ThemeIcon = dark ? Sun : Moon
  const switchLabel = dark ? '切换到亮色主题' : '切换到暗色主题'
  return (
    <div className="access-shell text-mcs-text-default">
      <div className="access-sky mcs-grain" aria-hidden />
      <header className="access-header">
        <div className="flex min-w-0 items-center gap-2.5">
          <BrandLogo className="size-9" label="MC Commander Logo" />
          <span className="text-mcs-lg font-semibold">MC Commander</span>
          <span className="access-byline border-l border-mcs-border-container pl-4 text-mcs-sm text-mcs-text-muted">
            Minecraft 服务器管理面板
          </span>
        </div>
        <IconButton
          size="icon"
          aria-label={switchLabel}
          title={switchLabel}
          onClick={(event) => changeThemeFrom(event.currentTarget)}
          className="border-mcs-border-container bg-mcs-bg-muted"
        >
          <ThemeIcon aria-hidden className="size-5" />
        </IconButton>
      </header>
      <main className="access-content">
        <div className="access-world" aria-hidden>
          <AccessScene />
          <p className="access-headline text-mcs-brand font-semibold">{headline}</p>
        </div>
        <div className="access-task">
          <Card
            as="section"
            surface="access"
            size="flush"
            className="access-panel"
            aria-label={title}
          >
            <header className="space-y-2">
              <h1 className="text-mcs-access font-semibold">{title}</h1>
              <p className="text-mcs-sm text-balance text-mcs-text-muted">{description}</p>
            </header>
            {children}
          </Card>
          {footer && (
            <footer className="access-footer text-mcs-xs text-mcs-text-muted">{footer}</footer>
          )}
        </div>
      </main>
    </div>
  )
}
