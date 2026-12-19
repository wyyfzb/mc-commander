/**
 * FleetPage —— 多服务器总览（一屏看清全部服务器的健康与负载）
 *
 * 与服务器页的分工：服务器页逐台办事（部署/启停/设置/升级/卸载），总览只回答「现在哪台要管」。
 * 两者共用 `GET /instances` 的同一份缓存条目，切页不重新取数。
 *
 * 为什么是清单不是卡片墙：卡片墙每张约 180px，12 个服务器要滚两屏，而跨服务器比较靠的是
 * 指标对齐——同一列上下扫才看得出离群值。
 *
 * 页根声明 `@container`：列与摘要行按这块的**实宽**切档，视口断点在侧栏折叠/抽屉化/
 * 主从页借宽这三种场景下原理上判不准。
 */
import { AlertTriangle } from 'lucide-react'
import { PageHeader } from '@/components/mcs/page-header'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { Button } from '@/components/ui/button'
import { buildFleetRows, countIssues } from './fleet-health'
import { useFleetData } from './use-fleet-data'
import { FleetIssueSummary, FleetSummary } from './components/fleet-summary'
import { FleetTable } from './components/fleet-table'
import { useServerStore } from '@/stores/server'

export function FleetPage() {
  const {
    instances,
    overview,
    overviewPhase,
    refetchOverview,
    isLoading,
    phase,
    listError,
    refetchList,
    refetchAll,
  } = useFleetData()

  const phases = useServerStore((s) => s.phase)
  const rows = buildFleetRows(instances, phases)
  const { total: issueCount, errors: errorCount } = countIssues(rows)

  return (
    <div className="@container flex h-full min-h-0 flex-col gap-4 p-4">
      <PageHeader
        title="服务器总览"
        description={
          phase === 'loading' ? (
            '正在加载服务器状态'
          ) : phase === 'failed' ? (
            '无法获取服务器状态'
          ) : rows.length === 0 ? (
            '还没有已安装的服务器'
          ) : (
            <FleetIssueSummary total={issueCount} errors={errorCount} />
          )
        }
        actions={
          <Button size="sm" variant="outline" onClick={refetchAll} disabled={isLoading}>
            刷新
          </Button>
        }
        banner={
          phase === 'stale' ? (
            <NoticeBanner variant="warning" icon={AlertTriangle}>
              <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span>服务器清单更新失败，当前显示上一轮结果</span>
                <Button size="xs" variant="outline" onClick={refetchList}>
                  重试
                </Button>
              </span>
            </NoticeBanner>
          ) : undefined
        }
      />

      {(overviewPhase === 'failed' || overviewPhase === 'stale') && (
        <NoticeBanner variant="warning" icon={AlertTriangle}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {overviewPhase === 'stale'
                ? '整机读数更新失败，当前显示上一轮结果'
                : '整机读数获取失败'}
            </span>
            <Button size="xs" variant="outline" onClick={refetchOverview}>
              重试整机读数
            </Button>
          </div>
        </NoticeBanner>
      )}
      <FleetSummary
        rows={rows}
        overview={overview}
        listUnavailable={isLoading || phase === 'failed'}
      />

      {/* 顺序在清单上方交代一句：静默重排会让用户以为清单漏了服务器 */}
      {rows.length > 1 && (
        <p className="shrink-0 text-mcs-xs text-mcs-text-muted">
          按需关注程度排序：故障与告警在前，其余按运行状态
        </p>
      )}

      <FleetTable
        rows={rows}
        isLoading={isLoading}
        error={phase === 'failed' ? listError : undefined}
      />
    </div>
  )
}
