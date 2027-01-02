/** 直连表单始终可用。部署是可选帮助，连接后的清单不阻断进入面板。 */
import { useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { Check, ChevronDown, Copy, Package, Server, Terminal } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { useRadioGroup, type RadioGroupItemProps } from '@/hooks/use-radio-group'
import { TONE_SELECTED_SURFACE_CLASSES } from '@/components/mcs/tone'
import { Card, CardTitle } from '@/components/mcs/card'
import { copyText } from '@/lib/clipboard'
import { AccessShell } from '@/layouts/access-shell'
import { Button } from '@/components/ui/button'
import { ConnectionForm } from '@/features/settings/components/connection-form'

type DeployMode = 'already' | 'linux' | 'windows'

/** 单选组内顺序（方向键按此循环；必须与卡片渲染顺序一致） */
const MODE_ORDER: DeployMode[] = ['already', 'linux', 'windows']

const LINUX_POINTS = [
  '在支持 systemd 的 Linux 上打开 Bash，确保可以使用 sudo，且 25566 端口空闲。',
  '脚本会自动安装 Node.js 和 Java 17/21/25。请先确认能访问 GitHub 和 npm。',
  '在浏览器打开安装完成时打印的面板地址，按提示用一次性 SETUP_TOKEN 设密。它不是 API Key。',
]

const POST_CONNECT_STEPS = [
  {
    title: '部署服务器',
    detail: '在「服务器」页部署，确认 EULA 后启动，等卡片显示已就绪。',
  },
  {
    title: '确认 RCON',
    detail: '若 RCON 未连接，检查 enable-rcon 和 rcon.password，修改后重启服务器。',
  },
  {
    title: '加首位白名单',
    detail: '开启了白名单时，到「玩家」页添加允许加入的玩家。',
  },
]

/** 部署方式卡片（已有服务端 / Linux 一键 / Windows 手动）——三选一的单选组，非独立开关 */
function ModeCard({
  mode,
  active,
  title,
  description,
  icon: Icon,
  onSelect,
  radioProps,
}: {
  mode: DeployMode
  active: boolean
  title: string
  description: string
  icon: typeof Server
  onSelect: (mode: DeployMode) => void
  /** radio 语义（role/aria-checked/roving tabindex/ref）由 useRadioGroup 统一管理 */
  radioProps: RadioGroupItemProps
}) {
  return (
    <Card
      as="button"
      {...radioProps}
      type="button"
      onClick={() => onSelect(mode)}
      surface="plain"
      size="compact"
      className={cn(
        'flex w-full items-center gap-3 rounded-mcs-sm border text-left transition-colors',
        active
          ? TONE_SELECTED_SURFACE_CLASSES
          : 'border-mcs-border-container hover:bg-mcs-state-hover',
      )}
    >
      <Icon
        className={cn('size-5 shrink-0', active ? 'text-mcs-accent-fg' : 'text-mcs-text-muted')}
        aria-hidden
      />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-mcs-sm font-medium text-mcs-text-default">{title}</span>
        <span className="text-mcs-xs text-mcs-text-muted">{description}</span>
      </span>
      {active && <Check aria-hidden className="size-4 shrink-0 text-mcs-accent-fg" />}
    </Card>
  )
}

function InstallCommand({ mode }: { mode: Exclude<DeployMode, 'already'> }) {
  const linux = mode === 'linux'
  const title = linux ? 'Linux 一键部署命令' : 'Windows 手动部署命令'
  const command = __INSTALL_GUIDE__[mode]
  async function copy() {
    if (await copyText(command)) toast.success('命令已复制', { duration: 1500 })
    else toast.error('复制失败，请手动复制')
  }
  return (
    <section aria-label={title} className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-mcs-sm font-medium">{title}</h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={linux ? '复制部署命令' : '复制 Windows 部署命令'}
          onClick={() => void copy()}
        >
          <Copy aria-hidden />
          复制命令
        </Button>
      </div>
      <pre
        aria-label={title + '全文'}
        tabIndex={0}
        className="max-h-44 select-all overflow-auto rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-inset p-3 font-mono text-mcs-xs whitespace-pre-wrap break-all"
      >
        <code>{command}</code>
      </pre>
    </section>
  )
}

export function OnboardingPage() {
  const navigate = useNavigate()
  const [mode, setMode] = useState<DeployMode>('already')
  // 部署方式区默认收起：面板可达即后端已部署，先把连接表单交到用户手里
  const [deployOpen, setDeployOpen] = useState(false)

  // 单选组接线（roving tabindex + 方向键移动即选中、焦点跟随）统一走 useRadioGroup，
  // 与 webhook 渠道预设等其它单选组共用同一键盘模型
  const { groupProps, itemProps } = useRadioGroup<DeployMode>({
    label: '部署方式',
    value: mode,
    values: MODE_ORDER,
    onChange: setMode,
  })

  return (
    <AccessShell
      title="使用 API Key 直连"
      description="进入面板前会自动测试连接。浏览器只保存面板地址，刷新或关闭页面后需重填 API Key。"
      headline="连接你的世界。"
      footer={
        <>
          <Link
            to="/login"
            className="inline-flex min-h-7 items-center font-medium text-mcs-accent-fg hover:underline"
          >
            ← 返回登录页
          </Link>
          <a
            href="https://gitee.com/wyyfzb/mc-commander"
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-7 items-center hover:underline"
          >
            查看部署文档 →
          </a>
        </>
      }
    >
      <ConnectionForm variant="onboarding" bare onSaved={() => navigate('/dashboard')} />
      <section>
        <button
          type="button"
          onClick={() => setDeployOpen((open) => !open)}
          aria-expanded={deployOpen}
          className="flex min-h-10 w-full items-center justify-between gap-2 rounded-mcs-sm bg-mcs-bg-secondary px-3 py-2 text-left transition-colors hover:bg-mcs-state-hover"
        >
          <span className="text-mcs-sm font-medium text-mcs-text-default">
            还没有服务端？查看部署方式
          </span>
          <ChevronDown
            className={cn(
              'size-4 shrink-0 text-mcs-text-muted transition-transform',
              deployOpen && 'rotate-180',
            )}
            aria-hidden
          />
        </button>

        {deployOpen && (
          <div className="mt-3 flex flex-col gap-3">
            {/* 部署方式选择（三选一单选组） */}
            <div {...groupProps} className="grid grid-cols-1 gap-2">
              <ModeCard
                mode="already"
                active={itemProps(0)['aria-checked']}
                title="已有服务端"
                description="我已部署，直接连接"
                icon={Server}
                onSelect={setMode}
                radioProps={itemProps(0)}
              />
              <ModeCard
                mode="linux"
                active={itemProps(1)['aria-checked']}
                title="Linux 一键部署"
                description="一条命令装好运行环境"
                icon={Terminal}
                onSelect={setMode}
                radioProps={itemProps(1)}
              />
              <ModeCard
                mode="windows"
                active={itemProps(2)['aria-checked']}
                title="Windows 手动部署"
                description="PowerShell 7 · 从源码构建"
                icon={Package}
                onSelect={setMode}
                radioProps={itemProps(2)}
              />
            </div>
            <p className="text-mcs-xs text-mcs-text-muted">
              Docker 不在支持范围内：官方不提供镜像，请用上方任一方式部署。
            </p>

            {mode === 'windows' && (
              <>
                <p className="text-mcs-sm">
                  未提供 Windows 安装包。安装 Node.js {__INSTALL_GUIDE__.node} 和 PowerShell
                  7，在解压后的仓库根目录执行下方命令。
                </p>
                <InstallCommand mode={mode} />
                <p className="text-mcs-xs text-mcs-text-muted">
                  启动后在本机打开 http://localhost:25566 设密。Windows 为实验性支持，也可在支持
                  systemd 的 WSL2 里选择 Linux 一键部署。
                </p>
              </>
            )}
            {mode === 'linux' && (
              <>
                <ul className="list-disc space-y-1.5 pl-4 text-mcs-xs text-mcs-text-muted">
                  {LINUX_POINTS.map((point) => (
                    <li key={point}>{point}</li>
                  ))}
                </ul>
                <InstallCommand mode={mode} />
              </>
            )}
          </div>
        )}
      </section>

      <section className="space-y-2.5">
        <CardTitle as="h2">连接成功后的三步</CardTitle>
        <ol
          aria-label="连接成功后的三步"
          className="list-decimal space-y-2 pl-4 text-mcs-xs text-mcs-text-muted marker:font-mono"
        >
          {POST_CONNECT_STEPS.map((step) => (
            <li key={step.title} className="pl-1">
              <span className="font-medium text-mcs-text-default">{step.title}</span>
              {' — '}
              {step.detail}
            </li>
          ))}
        </ol>
      </section>
    </AccessShell>
  )
}
