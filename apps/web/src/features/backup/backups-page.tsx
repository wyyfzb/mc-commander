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
  /* 入口可能来自另一台服务器的异常现场：先按 URL 指定的服务器出内容，再把全局选择切过去。
     只滚动不切换会让用户对着当前服务器的回退卡操作——那是在回退另一份存档。
     列表已回但目标不在其中（如入口是旧链接、服务器已卸载）⇒ 不切全局选择，避免把整个面板
     指到一台不存在的服务器上。 */
  const requestedMissing =
    requestedInstanceId !== null &&
    instancesQuery.data !== undefined &&
    !instancesQuery.data.some((i) => i.id === requestedInstanceId)
  const instanceId = requestedMissing
    ? selectedInstanceId
    : (requestedInstanceId ?? selectedInstanceId)
  const instanceName = instancesQuery.data?.find((i) => i.id === instanceId)?.name ?? ''
  const focusRollback = searchParams.get('rollback') === '1'

  useEffect(() => {
    // 等服务器列表回来再判定目标是否存在；等不到就不消费参数，页面仍按 URL 那台出内容
    if (!requestedInstanceId || !instancesQuery.data) return
    const targetExists = instancesQuery.data.some((i) => i.id === requestedInstanceId)
    if (targetExists && requestedInstanceId !== selectedInstanceId) {
      setInstanceId(requestedInstanceId)
    }
    // 参数只表达一次性的「从哪台来」：不清掉会把用户之后在顶栏切的服务器又拽回来
    const next = new URLSearchParams(searchParams)
    next.delete('instance')
    setSearchParams(next, { replace: true })
  }, [
    requestedInstanceId,
    instancesQuery.data,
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
      target.scrollIntoView({ block: 'start', behavior: 'smooth' })
    }
  }, [focusRollback, instanceId])

  return (
    <div className="@container flex h-full min-h-0 flex-col gap-4 p-4">
      <PageHeader
        title="备份"
        description="备份就是这个服务器在某一刻的存档：世界、插件、配置一起被打包，恢复会整体回到那一刻。"
      />
      {/* 内容区独立滚动：备份列表可长到 10 条 + 归档快照，让页头跟着滚会让「这是哪个服务器的
          备份」在滚动后消失 */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-3">
          {instanceId ? (
            <>
              <AutoBackupSummary instanceId={instanceId} />
              <BackupPanel instanceId={instanceId} />
              <WorldRollbackCard instanceId={instanceId} />
            </>
          ) : (
            <InstanceRequiredState />
          )}
          <ArchivedSnapshotsCard instanceId={instanceId} instanceName={instanceName} />
        </div>
      </div>
    </div>
  )
}
