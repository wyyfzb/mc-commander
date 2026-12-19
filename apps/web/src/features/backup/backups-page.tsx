/**
 * BackupsPage —— 侧栏一级「备份」页（服务器级，与 玩家/世界/文件/插件/任务 同构）
 *
 * 页面上有两类东西，边界是「属于谁」：
 * - 该服务器的备份（列表 / 恢复 / 删除 / 自动备份现状）—— 必须有服务器
 * - 归档快照（卸载后保留、已无索引的快照目录）—— **面板级**，没有服务器时也在
 *
 * 后者不跟着前者一起被空态挡住：卸载最后一台服务器时确认框刚说过「已保留 N 份备份」，
 * 用户转身来这一页却什么都看不到，那是最需要它的时刻。
 */
import { useEffect } from 'react'
import { useSearchParams } from 'react-router'
import { PageHeader } from '@/components/mcs/page-header'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { instanceLabel } from '@/lib/instance-label'
import { queryPhase } from '@/lib/query-phase'
import { useInstances } from '@/api/queries'
import { InstanceRequiredState } from '@/features/instances/components/instance-required-state'
import { useServerStore } from '@/stores/server'
import { AutoBackupSummary } from './components/auto-backup-summary'
import { ArchivedSnapshotsCard } from './components/archived-snapshots-card'
import { BackupPanel } from './components/backup-panel'
import { WorldRollbackCard } from './components/world-rollback-card'

export function BackupsPage() {
  const selectedInstanceId = useServerStore((s) => s.instanceId)
  const setInstanceId = useServerStore((s) => s.setInstanceId)
  const instancesQuery = useInstances()
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedInstanceId = searchParams.get('instance')
  const targetId = requestedInstanceId ?? selectedInstanceId
  const instance = instancesQuery.data?.find((i) => i.id === targetId)
  const instanceId = instance?.id ?? null
  const instanceName = instance ? instanceLabel(instance) : ''
  const listReady = queryPhase(instancesQuery) === 'ready' && !instancesQuery.isPaused
  const requestedMissing = requestedInstanceId !== null && listReady && !instance
  const focusRollback = searchParams.get('rollback') === '1'

  useEffect(() => {
    // 失效深链不自动回退到另一台服务器，须由用户重新选择。
    if (!requestedInstanceId || !instanceId || !listReady) return
    if (instanceId !== selectedInstanceId) setInstanceId(instanceId)
    // 参数只表达一次性的「从哪台来」：不清掉会把用户之后在顶栏切的服务器又拽回来
    const next = new URLSearchParams(searchParams)
    next.delete('instance')
    setSearchParams(next, { replace: true })
  }, [
    requestedInstanceId,
    instanceId,
    listReady,
    selectedInstanceId,
    setInstanceId,
    searchParams,
    setSearchParams,
  ])

  // 从崩溃/回退入口进来时把回退卡滚到可视区：内容在独立滚动容器里，
  // 浏览器不会替跨页 URL 参数做定位。
  useEffect(() => {
    if (!focusRollback || !instanceId) return
    const target = document.getElementById('world-rollback')
    if (typeof target?.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'start' })
    }
  }, [focusRollback, instanceId])

  return (
    <div className="@container flex h-full min-h-0 flex-col gap-4 p-4">
      <PageHeader
        title="备份"
        description={
          instance && (
            <span className="break-all">
              <strong className="text-mcs-sm text-mcs-text-default">{instanceName}</strong> ·
              整份恢复会覆盖世界、插件和配置；上一代存档只回退 level.dat。
            </span>
          )
        }
      />
      {/* 内容区独立滚动：备份列表可长到 10 条 + 归档快照，让页头跟着滚会让「这是哪个服务器的
          备份」在滚动后消失 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-3">
          {requestedMissing ? (
            <NoticeBanner variant="warning" role="alert">
              <span className="flex flex-wrap items-center justify-between gap-2 break-all">
                找不到目标服务器「{requestedInstanceId}」，未打开其他存档。
                <NoticeBannerAction onClick={() => setSearchParams({}, { replace: true })}>
                  查看当前服务器
                </NoticeBannerAction>
              </span>
            </NoticeBanner>
          ) : instanceId ? (
            <>
              <AutoBackupSummary instanceId={instanceId} />
              <BackupPanel key={instanceId} instanceId={instanceId} />
              <WorldRollbackCard
                key={`rollback:${instanceId}`}
                instanceId={instanceId}
                instanceName={instanceName}
              />
            </>
          ) : (
            <InstanceRequiredState />
          )}
          <ArchivedSnapshotsCard
            key={`archive:${instanceId}`}
            instanceId={listReady ? instanceId : null}
            instanceName={instanceName}
          />
        </div>
      </div>
    </div>
  )
}
