/**
 * AboutPanel —— 「关于」子页的静态内容：应用信息 + 开源声明 + 相关链接 + 版权。
 *
 * 这一页没有可操作的东西，但它是「我在跑哪个版本、去哪反馈」的唯一常驻入口，
 * 故用子页承载而不是弹窗：弹窗再套一层卡片面，同屏会多出「外壳 → 弹窗 → 卡片」
 * 三级面层，且关掉就找不到。更新检查与运行环境由子页组合，不在本组件里。
 *
 * 返回 Fragment 而不是自带列容器的 div：间距由 AboutSettingsPage 一处给，
 * 静态块与更新卡同属一列，不在中间多垫一层 flex 容器。
 */
import {
  ChevronRight,
  Code,
  GitBranch,
  Heart,
  Link as LinkIcon,
  MessageSquareWarning,
  Tag,
} from 'lucide-react'
import { Card, CardBody, CardHeader } from '@/components/mcs/card'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { toneClasses } from '@/components/mcs/tone'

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
    iconClass: 'bg-mcs-accent-bg-subtle',
  },
  {
    title: '项目 Releases',
    subtitle: '查看版本发布与更新日志',
    href: `${REPO_URL}/releases`,
    icon: Tag,
    iconClass: 'bg-mcs-info-bg-subtle',
  },
  {
    title: '问题反馈',
    subtitle: '报告 Bug 或建议新功能',
    href: `${REPO_URL}/issues`,
    icon: MessageSquareWarning,
    iconClass: 'bg-mcs-warning-bg-subtle',
  },
] as const

export function AboutPanel() {
  return (
    <>
      {/* ── 应用信息：应用名 + 副标题 + 版本徽章 ── */}
      <Card className="flex flex-col items-center gap-1.5 px-4 py-6">
        <h3 className="text-mcs-xl font-semibold text-mcs-text-default">MC Commander</h3>
        <p className="text-mcs-sm text-mcs-text-muted">自托管 Minecraft 服务器管理客户端</p>
        <span
          className={`mt-1 inline-flex h-5 items-center rounded-full border px-2 font-mono text-mcs-xs font-semibold ${toneClasses('accent')}`}
        >
          v{__APP_VERSION__}
        </span>
      </Card>

      {/* ── 开源声明 ── */}
      <NoticeBanner variant="success" form="card" icon={Heart}>
        <div className="font-semibold text-mcs-text-default">开源项目</div>
        <div className="text-mcs-xs text-mcs-text-muted">基于 AGPL-3.0 协议开源</div>
      </NoticeBanner>

      {/* ── 相关链接 ── */}
      <Card size="flush">
        <CardHeader className="gap-3 border-b border-mcs-border-subtle px-4 py-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-mcs-sm bg-mcs-accent-bg-subtle">
            <LinkIcon className="size-4 text-mcs-accent-fg" aria-hidden />
          </span>
          <h3 className="text-mcs-lg font-semibold">相关链接</h3>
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
