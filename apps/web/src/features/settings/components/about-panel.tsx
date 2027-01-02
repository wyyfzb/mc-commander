/**
 * AboutPanel —— 「关于」子页的静态内容：应用信息 + 开源声明 + 相关链接 + 版权。
 *
 * 版本标识和当前更新状态相邻；更新动作由子页组合，静态内容不发请求。
 * 静态块与状态卡同属一列，间距由页面容器统一分配。
 */
import type { ReactNode } from 'react'
import {
  ChevronRight,
  Code,
  GitBranch,
  Heart,
  Link as LinkIcon,
  MessageSquareWarning,
  Tag,
} from 'lucide-react'
import { Card, CardBody, CardHeader, CardTitle } from '@/components/mcs/card'
import { SEMANTIC_TONE_CLASSES } from '@/components/mcs/tone'

/** 开源仓库主页（GitHub 主仓；Releases/Issues 由子路径拼接） */
const REPO_URL = 'https://github.com/wyyfzb/mc-commander'
/** Gitee 国内镜像仓库主页 */
const GITEE_REPO_URL = 'https://gitee.com/wyyfzb/mc-commander'
/** 作者主页 */
const AUTHOR_URL = 'https://github.com/wyyfzb'

/** 外链行：标题/副标题/地址 + 图标（图标底色走语义 token） */
const LINKS = [
  {
    title: 'GitHub 仓库',
    subtitle: '查看源代码与版本记录',
    href: REPO_URL,
    icon: Code,
    iconClass: 'bg-mcs-bg-emphasis',
  },
  {
    title: 'Gitee 镜像仓库',
    subtitle: '国内访问 · 自动同步',
    href: GITEE_REPO_URL,
    icon: GitBranch,
    iconClass: SEMANTIC_TONE_CLASSES.accent.bg,
  },
  {
    title: '项目 Releases',
    subtitle: '查看版本发布与更新日志',
    href: `${REPO_URL}/releases`,
    icon: Tag,
    iconClass: SEMANTIC_TONE_CLASSES.info.bg,
  },
  {
    title: '问题反馈',
    subtitle: '报告 Bug 或建议新功能',
    href: `${REPO_URL}/issues`,
    icon: MessageSquareWarning,
    iconClass: SEMANTIC_TONE_CLASSES.warning.bg,
  },
] as const

export function AboutPanel({ versionStatus }: { versionStatus?: ReactNode }) {
  return (
    <>
      <Card surface="plain" size="flush" className="flex flex-col gap-1">
        <CardHeader className="flex-wrap gap-x-3 gap-y-1">
          <CardTitle>MC Commander</CardTitle>
          <span className="mcs-num text-mcs-sm font-medium text-mcs-text-default">
            v{__APP_VERSION__}
          </span>
        </CardHeader>
        <p className="text-mcs-sm text-mcs-text-muted">
          在浏览器里了解游戏动态，管理玩家和世界，维护 Minecraft Java 版服务器。
        </p>
      </Card>

      {versionStatus}

      <div className="flex flex-wrap items-center gap-2 text-mcs-xs text-mcs-text-muted">
        <Heart className="size-4" aria-hidden />
        <span className="font-semibold text-mcs-text-default">开源项目</span>
        <span>基于 AGPL-3.0 协议开源</span>
      </div>

      {/* ── 相关链接 ── */}
      <Card size="flush">
        <CardHeader className="gap-3 border-b border-mcs-border-subtle px-4 py-3">
          <LinkIcon className={`size-4 ${SEMANTIC_TONE_CLASSES.accent.text}`} aria-hidden />
          <CardTitle>相关链接</CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-1.5 p-3">
          {LINKS.map(({ title, subtitle, href, icon: Icon, iconClass }) => (
            <a
              key={href}
              href={href}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-3 rounded-mcs-sm border border-mcs-border-subtle bg-mcs-bg-subtle px-3 py-2.5 transition-colors hover:bg-mcs-state-hover"
            >
              <span
                className={`flex size-9 shrink-0 items-center justify-center rounded-mcs-sm ${iconClass}`}
              >
                <Icon className="size-4 text-mcs-text-muted" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-mcs-sm font-semibold text-mcs-text-default">
                  {title}
                </span>
                <span className="block text-mcs-xs text-mcs-text-muted">{subtitle}</span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-mcs-text-muted" aria-hidden />
            </a>
          ))}
        </CardBody>
      </Card>

      {/* ── 版权与作者（居中 subtle）── */}
      <div className="flex flex-col gap-1 py-2 text-center">
        <p className="text-mcs-xs text-mcs-text-muted">© 2026 MC_Commander · 社区开源项目</p>
        <p className="text-mcs-xs text-mcs-text-muted">
          作者{' '}
          <a
            href={AUTHOR_URL}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-mcs-accent-fg underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-mcs-focus-ring focus-visible:outline-offset-2"
          >
            @wyyfzb
          </a>
        </p>
      </div>
    </>
  )
}
