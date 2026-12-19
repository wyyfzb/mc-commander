import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Button } from '@/components/ui/button'
import { useRadioGroup } from '@/hooks/use-radio-group'
import { useContainerWidth } from '@/hooks/use-container-width'
import { useTerminalStore } from '@/stores/terminal'
import { describeReachability } from '@/lib/mc-reachability'
import { cn } from '@/lib/utils'
import { RefreshCw } from 'lucide-react'
import {
  CompactOverview,
  HostResourcesCard,
  PlayersCard,
  RuntimeInfoCard,
} from './components/stat-cards'
import { InstanceControls } from './components/instance-controls'
import { ServerTerminal } from './components/server-terminal'
import { CommandInput } from './components/command-input'
import { McClockCard } from './components/mc-clock-card'
import { RecentBackupsCard } from './components/recent-backups-card'
import { AnnouncementCard } from './components/announcement-card'
import { AlertBanner } from './components/alert-banner'
import { CrashPointerNotice } from './components/crash-report-card'
import { Card } from '@/components/mcs/card'
import { StatusPill } from '@/components/mcs/status-pill'
import { useInstanceStatus, useSystemErrors, useSystemStats } from '@/api/queries'
import { useServerStore } from '@/stores/server'
import { useHealthAlertStore } from '@/stores/health-alerts'
import { InstanceRequiredState } from '@/features/instances/components/instance-required-state'
import { instanceLifecycle, INSTANCE_LIFECYCLE } from '@/features/instances/fleet-health'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { PageHeader } from '@/components/mcs/page-header'
import { serverTypeLabel } from '@/lib/instance-label'
import { queryFailed } from '@/lib/query-phase'

const VIEWS = ['概况', '终端与命令'] as const
type View = (typeof VIEWS)[number]

function DashboardViews({ view, onChange }: { view: View; onChange: (view: View) => void }) {
  const group = useRadioGroup({ label: '仪表盘视图', values: VIEWS, value: view, onChange })
  const instanceId = useServerStore((s) => s.instanceId)
  const issue = useTerminalStore(
    (s) =>
      s.instanceId === instanceId &&
      s.buffer
        .slice(-20)
        .reverse()
        .find((line) => !line.jvmWarning && (line.level === 'ERROR' || line.level === 'WARN'))
        ?.level,
  )
  return (
    <div
      {...group.groupProps}
      className="col-span-full grid shrink-0 grid-cols-[1fr_1.6fr] gap-1 rounded-mcs-sm bg-mcs-bg-secondary p-1 @xl:grid-cols-2 @xl:col-span-1"
    >
      {VIEWS.map((v, i) => (
        <Button
          key={v}
          {...group.itemProps(i)}
          aria-label={v}
          aria-description={
            i === 1 && issue
              ? issue === 'ERROR'
                ? '最近 20 条日志中有报错'
                : '最近 20 条日志中有警告'
              : undefined
          }
          variant={view === v ? 'selected' : 'ghost'}
          className="h-9 min-w-0 gap-1 px-1"
          onClick={() => onChange(v)}
        >
          {v}
          {i === 1 && issue && (
            <span className="text-mcs-xs text-mcs-text-muted">
              {issue === 'ERROR' ? '日志报错' : '日志警告'}
            </span>
          )}
        </Button>
      ))}
    </div>
  )
}

/** 实例详情随外壳同步，整机资源在仪表盘独立取数。 */
export function DashboardPage() {
  const instanceId = useServerStore((s) => s.instanceId)
  const phase = useServerStore((s) => (s.instanceId ? s.phase[s.instanceId] : undefined))
  const setSystemStats = useServerStore((s) => s.setSystemStats)
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const hasSystemStats = useServerStore((s) => s.systemStats != null)
  const activeAlerts = useHealthAlertStore((s) => s.activeAlerts)
  const statusQuery = useInstanceStatus(instanceId)
  const systemStatsQuery = useSystemStats()
  const systemErrorsQuery = useSystemErrors()
  const [ref, width] = useContainerWidth<HTMLDivElement>()
  // 取与三栏概况相同的内容宽，抽屉与侧栏切换时仍按实际工作区判断。
  const compact = width != null && width < 768
  const [view, setView] = useState<View>('概况')
  const terminalVisible = !compact || view === '终端与命令'

  useEffect(() => {
    if (systemStatsQuery.data) setSystemStats(systemStatsQuery.data)
  }, [systemStatsQuery.data, setSystemStats])

  if (!instanceId) return <InstanceRequiredState />

  const statusFailed = queryFailed(statusQuery)
  const statusLoading = !status && !statusFailed
  const statsLoading = !hasSystemStats && !queryFailed(systemStatsQuery)
  const lifecycle = status && INSTANCE_LIFECYCLE[instanceLifecycle(status, phase)]
  const transitioning =
    phase === 'stopping' || (phase === 'starting' && status?.startupState === 'stopped')
  const connectionIssue =
    !statusFailed &&
    !transitioning &&
    status?.startupState === 'ready' &&
    status.reachability &&
    status.reachability !== 'reachable'
      ? describeReachability(status.reachability, status.address)
      : null
  const failedSources = [
    { name: '服务器状态', query: statusQuery },
    { name: '系统资源', query: systemStatsQuery },
    { name: '面板错误日志', query: systemErrorsQuery },
  ].filter(({ query }) => queryFailed(query))

  return (
    <div
      ref={ref}
      data-testid="dashboard-page"
      className={cn(
        '@container/dashboard flex h-full flex-col gap-3.5 overflow-y-auto p-4',
        compact && '[@media(max-height:480px)]:gap-2 [@media(max-height:480px)]:py-2',
      )}
    >
      <PageHeader
        title="仪表盘"
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span role="status" aria-label="服务器就绪状态">
              <StatusPill tone={statusFailed ? 'muted' : lifecycle?.tone} className="gap-1.5">
                <span className="size-1.5 rounded-full bg-current" aria-hidden />
                {statusLoading
                  ? '读取中'
                  : lifecycle
                    ? `${statusFailed ? '上次：' : ''}${lifecycle.label}`
                    : '状态未知'}
              </StatusPill>
            </span>
            {!compact && status?.mcVersion && (
              <span className="tnum wrap-anywhere text-mcs-xs @lg:text-mcs-sm">
                {serverTypeLabel(status.modLoader)} {status.mcVersion}
              </span>
            )}
          </span>
        }
        className={cn(
          '[&>div:first-child]:flex-row [&>div:first-child]:items-center [&>div:first-child]:gap-2',
          compact
            ? 'grid grid-cols-[1fr_auto] [&>div:last-child]:contents @xl:grid-cols-[auto_auto_minmax(0,1fr)]'
            : '[&>div:last-child]:ml-auto',
        )}
        inlineDescription
        actions={
          <>
            <InstanceControls key={instanceId} compact={compact} stale={statusFailed} />
            {compact && <DashboardViews view={view} onChange={setView} />}
          </>
        }
        banner={
          <>
            {failedSources.length > 0 && (
              <NoticeBanner variant="error" className="shrink-0">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span className="min-w-0">
                    <b>{failedSources.map(({ name }) => name).join('与')}获取失败</b> ·
                    相关数据可能缺失或已过期
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {failedSources.map(({ name, query }) => (
                      <NoticeBannerAction
                        key={name}
                        onClick={() => void query.refetch()}
                        disabled={query.isFetching}
                      >
                        <RefreshCw className="size-3" aria-hidden />
                        重试{failedSources.length > 1 && name}
                      </NoticeBannerAction>
                    ))}
                  </div>
                </div>
              </NoticeBanner>
            )}
            {connectionIssue && (
              <NoticeBanner variant="warning">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  {connectionIssue.summary}
                  <Link
                    className="font-medium underline"
                    to={`/instances?focus=${encodeURIComponent(instanceId)}`}
                  >
                    检查外网连通
                  </Link>
                </span>
              </NoticeBanner>
            )}
            <AlertBanner
              alerts={activeAlerts}
              tpsUnknown={statusFailed || status?.tps == null || status.startupState !== 'ready'}
            />
          </>
        }
      />

      {compact ? (
        !terminalVisible && (
          <CompactOverview
            key={instanceId}
            isLoading={statusLoading}
            stale={statusFailed}
            transitioning={transitioning}
          />
        )
      ) : (
        <Card
          size="flush"
          aria-label="服务器概况"
          className="grid shrink-0 gap-y-3 py-3 grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1.22fr)] @5xl:py-4"
        >
          <PlayersCard isLoading={statusLoading} />
          <RuntimeInfoCard isLoading={statusLoading} stale={statusFailed} />
          <HostResourcesCard isLoading={statsLoading} />
        </Card>
      )}

      {/* 窄屏由页面滚动，宽屏右栏独立滚动，长名单和告警不能压掉命令输入。 */}
      <div
        className={cn(
          'grid shrink-0 grid-cols-1 gap-3.5 @5xl:min-h-80 @5xl:flex-1 @5xl:grid-cols-[minmax(0,1fr)_21rem] @5xl:grid-rows-1 @5xl:gap-4',
          compact && terminalVisible && 'flex-auto',
        )}
      >
        <Card
          size="flush"
          className={cn(
            'min-w-0 flex-col overflow-hidden @5xl:min-h-0 @5xl:overflow-y-auto',
            terminalVisible ? 'flex' : 'hidden',
          )}
          aria-label="服务器终端与命令"
        >
          <ServerTerminal
            visible={terminalVisible}
            compact={compact}
            headerNotice={<CrashPointerNotice instanceId={instanceId} />}
          />
          <CommandInput key={instanceId} active={terminalVisible} compact={compact} />
        </Card>
        <aside
          aria-label="世界与运维"
          data-testid="dashboard-aside"
          className={cn(
            'min-w-0 flex-col gap-3.5',
            compact
              ? terminalVisible
                ? 'hidden'
                : 'flex'
              : 'grid grid-cols-2 [&>*:first-child]:col-span-full @5xl:flex @5xl:min-h-0 @5xl:overflow-y-auto',
          )}
        >
          {compact && (
            <Card size="flush" className="py-3">
              <HostResourcesCard isLoading={statsLoading} />
            </Card>
          )}
          <McClockCard key={instanceId} />
          <RecentBackupsCard />
          <AnnouncementCard key={`announcement:${instanceId}`} />
        </aside>
      </div>
    </div>
  )
}
