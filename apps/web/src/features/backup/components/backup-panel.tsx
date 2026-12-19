import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import {
  ArchiveRestore,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CloudUpload,
  Download,
  HardDrive,
  Loader2,
  ServerOff,
  Trash2,
  X,
} from 'lucide-react'
import { LoadingButton } from '@/components/mcs/loading-button'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { StaleQueryNotice } from '@/components/mcs/data-states'
import { toast } from 'sonner'
import { ErrorCode, getFriendlyErrorText } from '@/api/errors'
import { queryPhase } from '@/lib/query-phase'
import { ApiError } from '@/api/client'
import { apiDownloadBackup } from '@/api/backups'
import type { BackupItem } from '@/api/types'
import { useConnectionStore } from '@/stores/connection'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { EmptyState } from '@/components/mcs/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { cn } from '@/lib/utils'
import { StatusPill } from '@/components/mcs/status-pill'
import { ProgressBar } from '@/components/mcs/progress-bar'
import { Card, CardTitle } from '@/components/mcs/card'
import { InfoHint } from '@/components/mcs/info-hint'
import { NoTranslate } from '@/components/mcs/no-translate'
import { useBackupProgressStore } from '@/stores/backup-progress'
import { toneClasses } from '@/components/mcs/tone'
import {
  backupStatusLabel,
  backupStatusTone,
  formatBackupDate,
  formatBackupSize,
} from '@/lib/mc-backup'
import { confirmTargetLabel } from '@/lib/format'
import { restoreConfirmTarget } from '@mc-commander/schemas'
import {
  useBackups,
  useCancelBackupOperation,
  useCreateBackup,
  useDeleteBackup,
  useRestoreBackup,
} from '../queries'
import { useInstances, useInstanceStatus } from '@/api/queries'
import { useStopInstance } from '@/hooks/use-instance-stop'

/** 备份面板只挂在一台服务器上：无服务器的空态由页面（backups-page）统一承担 */
interface BackupPanelProps {
  instanceId: string
}

function backupMeta(backup: BackupItem) {
  const date = formatBackupDate(backup.createdAt) || '时间未知'
  const size = formatBackupSize(backup.size)
  return size ? `${date} · ${size}` : date
}

function backupName(backup: BackupItem) {
  return backup.name.trim() || '未命名备份'
}

function canDelete(backup: BackupItem) {
  return backup.status === 'completed' || backup.status === 'failed'
}

function sameBackupIdentity(left: BackupItem, right: BackupItem) {
  return (
    left.id === right.id &&
    left.instanceId === right.instanceId &&
    left.name === right.name &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.worldName === right.worldName &&
    left.size === right.size &&
    left.status === right.status &&
    left.sourceArchiveId === right.sourceArchiveId
  )
}

/**
 * 下载文件名：快照名 + 创建时间戳（紧凑 yyyyMMdd-HHmm，随本地时区）+ .tar.gz。
 * 服务端响应为 tar.gz 流且前端 blob 模式拿不到 Content-Disposition，
 * 由前端生成确定性文件名（时间戳来自 createdAt，满足「文件名含备份时间戳」）。
 * export 供测试断言（时区中立）。
 */
export function buildBackupDownloadName(backup: Pick<BackupItem, 'name' | 'createdAt'>): string {
  const d = new Date(backup.createdAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = Number.isNaN(d.getTime())
    ? ''
    : `_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  return `${backup.name}${stamp}.tar.gz`
}

export function BackupPanel({ instanceId }: BackupPanelProps) {
  const navigate = useNavigate()
  const panel = useRef<HTMLElement>(null)
  const [checking, setChecking] = useState<'restore' | 'delete' | null>(null)
  const restoreTrigger = useRef<HTMLButtonElement | null>(null)
  const [restoreTarget, setRestoreTarget] = useState<BackupItem | null>(null)
  /** 恢复危险确认：服务器名输入（不匹配禁用确认） */
  const [restoreInput, setRestoreInput] = useState('')
  /** 是否展开全部备份（默认只显示最近 10 条，超出时提供展开入口） */
  const [showAll, setShowAll] = useState(false)

  // 服务器名（恢复危险确认输入匹配；无服务器时按钮路径已拦截）
  const instancesQuery = useInstances()
  const instance = instancesQuery.data?.find((i) => i.id === instanceId)
  const instanceName = instance?.name ?? ''
  const instanceKnown =
    !!instance && queryPhase(instancesQuery) === 'ready' && !instancesQuery.isPaused
  // 运行状态走查询而非 useServerStore.status：后者只由仪表盘页写入，其他页读到 null
  const statusQuery = useInstanceStatus(instanceId)
  const stopMutation = useStopInstance()
  const statusKnown =
    statusQuery.data?.id === instanceId &&
    queryPhase(statusQuery) === 'ready' &&
    !statusQuery.isPaused
  const isRunning = statusKnown && statusQuery.data?.isRunning === true

  const backupsQuery = useBackups(instanceId)
  /** 列表相位：有旧值可留时不把一次轮询抖动呈现成整屏故障 */
  const backupsPhase = queryPhase(backupsQuery)
  const createMutation = useCreateBackup(instanceId)
  // 确认串随恢复请求下发（服务端强制比对）：输入框是同一确认的界面，不再是唯一闸门
  const restoreMutation = useRestoreBackup(instanceId)
  const deleteMutation = useDeleteBackup(instanceId)
  const cancelMutation = useCancelBackupOperation(instanceId)
  const backups = backupsQuery.data ?? []
  const isTruncated = backups.length > 10
  const items = showAll ? backups : backups.slice(0, 10)
  const lastCompleted = backups.find((b) => b.status === 'completed')
  // 同服互斥覆盖折叠行；进度只属于当前操作，不能把上一次的百分比交给新任务。
  const active = backups.find((b) => b.status === 'creating' || b.status === 'restoring')
  const activeInProgress = !!active || createMutation.isPending || restoreMutation.isPending
  const restoring = restoreMutation.isPending || active?.status === 'restoring'
  const inProgressLabel = restoring ? '恢复中' : '备份中'
  const pushed = useBackupProgressStore((s) => s.progress[instanceId])
  const progress =
    pushed && active?.id === pushed.backupId && pushed.kind === (restoring ? 'restore' : 'create')
      ? pushed
      : undefined
  const listReady = backupsPhase === 'ready' && !backupsQuery.isPaused && !backupsQuery.isFetching
  const canCancel =
    !!active && active.instanceId === instanceId && listReady && !cancelMutation.isPending
  const deleting = checking === 'delete' || deleteMutation.isPending
  const restoringBusy = checking === 'restore' || restoreMutation.isPending
  const currentRestoreTarget =
    restoreTarget &&
    restoreTarget.instanceId === instanceId &&
    restoreTarget.status === 'completed' &&
    backups.some((b) => sameBackupIdentity(b, restoreTarget))
  const restoreConfirm = restoreTarget
    ? restoreConfirmTarget({
        instanceName,
        backupName: restoreTarget.name,
        backupId: restoreTarget.id,
      })
    : ''
  const canRestore =
    currentRestoreTarget &&
    listReady &&
    instanceKnown &&
    statusKnown &&
    statusQuery.data?.isRunning === false &&
    !stopMutation.isPending &&
    !activeInProgress &&
    !checking &&
    restoreInput.trim() === restoreConfirm

  const handleCancel = async () => {
    if (!canCancel) return
    try {
      await cancelMutation.mutateAsync()
      toast.info('已请求取消，请等待操作结果')
      // 终态由 backup/restoreCancelled 事件推送（通知中心可见），此处不重复播报
    } catch (e) {
      // 40904＝点下时操作刚结束（良性竞态）：列表失效后自然看到终态，
      // 报「取消失败」会与用户刚看到的完成通知矛盾
      if (e instanceof ApiError && e.code === ErrorCode.BACKUP_NOT_ACTIVE) {
        toast.info('该操作已结束')
        return
      }
      toast.error(`取消失败：${getFriendlyErrorText(e)}`)
    }
  }

  const lastBackupText =
    backupsPhase === 'loading'
      ? '正在读取备份列表…'
      : backupsPhase !== 'ready'
        ? '暂时无法确认上次备份，请重试'
        : lastCompleted
          ? `上次备份：${backupMeta(lastCompleted)}`
          : backups.length
            ? '暂无已就绪的备份'
            : '尚未创建备份'

  const handleCreate = async () => {
    if (!listReady || activeInProgress) return
    try {
      await createMutation.mutateAsync()
      toast.success('备份任务已启动')
    } catch (e) {
      toast.error(`操作失败：${getFriendlyErrorText(e)}`)
    }
  }

  // 写端按编号寻址。确认时重读列表，拦住两次轮询间的换档、重新挂载和状态变化。
  const checkTarget = async (target: BackupItem) => {
    const owner = panel.current
    const latest = await backupsQuery.refetch()
    if (!owner?.isConnected || owner.dataset.instanceId !== instanceId) return false
    if (latest.isError || latest.isPaused || latest.isFetching) {
      toast.error('无法确认最新备份，请重试')
      return false
    }
    if (!latest.data?.some((b) => sameBackupIdentity(b, target) && b.instanceId === instanceId)) {
      toast.error('备份已变化，请重新核对')
      return false
    }
    return true
  }

  const handleRestoreConfirm = async () => {
    if (!canRestore || !restoreTarget) return
    setChecking('restore')
    try {
      if (!(await checkTarget(restoreTarget))) return
      await restoreMutation.mutateAsync({
        backupId: restoreTarget.id,
        confirmName: restoreInput.trim(),
      })
      setRestoreTarget(null)
      setRestoreInput('')
      toast.success('恢复已开始，完成后请启动服务器生效')
    } catch (e) {
      toast.error(`恢复失败：${getFriendlyErrorText(e)}`)
      void statusQuery.refetch()
    } finally {
      setChecking(null)
    }
  }

  const handleDeleteConfirm = async (target: BackupItem) => {
    if (
      !listReady ||
      deleting ||
      !canDelete(target) ||
      target.instanceId !== instanceId ||
      !backups.some((b) => sameBackupIdentity(b, target))
    )
      return
    setChecking('delete')
    try {
      if (!(await checkTarget(target))) return
      await deleteMutation.mutateAsync(target.id)
      toast.success(`已删除备份 #${target.id}`)
    } catch (e) {
      toast.error(`删除失败：${getFriendlyErrorText(e)}`)
    } finally {
      setChecking(null)
    }
  }

  return (
    <Card
      as="div"
      ref={panel}
      data-instance-id={instanceId}
      size="flush"
      className="@container/backup overflow-hidden"
    >
      <div className="flex flex-wrap items-center gap-2 px-4 pt-4">
        <CardTitle className="flex items-center gap-1">
          备份列表
          {/* 保留策略服务端可配且 API 未暴露，不硬编码数值——避免与服务端实际配置漂移 */}
          <InfoHint label="快照备份说明">
            每份快照都可独立恢复。支持增量复制时会复用未修改的文件，超出保留策略的快照会被自动清理。
          </InfoHint>
        </CardTitle>
        <LoadingButton
          className="ml-auto"
          loading={createMutation.isPending}
          loadingText="备份中..."
          disabled={!listReady || activeInProgress}
          onClick={() => void handleCreate()}
        >
          <CloudUpload aria-hidden />
          立即备份
        </LoadingButton>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-4 pt-1.5 pb-3 text-mcs-sm">
        <p className="text-mcs-text-muted">{lastBackupText}</p>
        {lastCompleted && backupsPhase === 'ready' && (
          <span className="break-all font-medium">
            可恢复至 {backupName(lastCompleted)} #{lastCompleted.id}
          </span>
        )}
      </div>

      {/* 进行中进度区：WS 推送有百分比走进度条，否则转圈不确定态；取消请求
          异步生效（服务端 abort 子进程），终态经事件推送，按钮只做发起 */}
      {activeInProgress && (
        <div
          data-testid="backup-progress"
          className="flex items-center gap-3 border-t border-mcs-border-subtle px-4 py-2.5"
        >
          {active && <span className="mcs-num text-mcs-xs">#{active.id}</span>}
          {progress ? (
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="text-mcs-xs text-mcs-text-muted">{inProgressLabel}</span>
                <span className="text-mcs-xs text-mcs-text-muted">
                  {Math.round(progress.percent)}%
                </span>
              </div>
              <ProgressBar percent={progress.percent} />
            </div>
          ) : (
            <>
              <Loader2 className="size-3.5 shrink-0 animate-spin text-mcs-text-muted" aria-hidden />
              <span className="min-w-0 flex-1 text-mcs-xs text-mcs-text-muted">
                {inProgressLabel}…
              </span>
            </>
          )}
          <LoadingButton
            variant="outline"
            size="sm"
            disabled={!canCancel}
            loading={cancelMutation.isPending}
            loadingText="取消中..."
            onClick={() => void handleCancel()}
          >
            {/* 文案区别于确认弹窗的「取消」：同名会让同屏两个取消按钮无法按名区分 */}
            取消操作
          </LoadingButton>
        </div>
      )}

      {/* 列表 / 空态 / 骨架 */}
      <div className="border-t border-mcs-border-subtle">
        {backupsQuery.isPaused && (
          <NoticeBanner variant="warning" className="m-2">
            网络已断开，请恢复连接后再核对备份。
          </NoticeBanner>
        )}
        {backupsPhase === 'stale' && (
          <StaleQueryNotice
            className="m-2"
            error={backupsQuery.error}
            onRetry={() => void backupsQuery.refetch()}
          />
        )}
        {backupsPhase === 'loading' ? (
          <div data-testid="backup-skeletons" aria-label="加载备份中" className="space-y-1 p-4">
            {Array.from({ length: 3 }, (_, i) => (
              <div key={i} className="flex items-center gap-3 py-2">
                <Skeleton className="size-9 shrink-0" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-4 w-1/3" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              </div>
            ))}
          </div>
        ) : backupsPhase === 'failed' ? (
          /* 错误态：明确报错 + 重试（避免错误被空态分支伪装成「点击立即备份」引导） */
          <EmptyState
            icon={CircleAlert}
            title="加载失败"
            hint={`无法获取备份列表：${getFriendlyErrorText(backupsQuery.error)}`}
            action={{ label: '重试', onClick: () => void backupsQuery.refetch() }}
          />
        ) : !listReady && items.length === 0 ? null : items.length === 0 ? (
          /* 空态：引导立即备份或配置定时备份（后者跳 /tasks） */
          <div className="flex flex-col items-center gap-1.5 px-4 py-10 text-center text-mcs-text-muted">
            <HardDrive className="size-8 opacity-60" aria-hidden />
            <p className="mt-1 text-mcs-sm">点击“立即备份”或配置定时备份任务</p>
            <Button variant="link" size="sm" className="mt-1" onClick={() => navigate('/tasks')}>
              <CalendarClock className="size-3.5" aria-hidden />
              配置定时备份
            </Button>
          </div>
        ) : (
          <>
            <div className="divide-y divide-mcs-border-subtle">
              {items.map((backup) => (
                <BackupRow
                  key={`${instanceId}:${backup.id}`}
                  backup={backup}
                  instanceName={instanceName || instanceId}
                  ready={listReady && backup.instanceId === instanceId}
                  deleting={deleting}
                  restoringLocked={activeInProgress}
                  onRestore={(record, trigger) => {
                    restoreTrigger.current = trigger
                    setRestoreTarget(record)
                  }}
                  canCancel={canCancel && active?.id === backup.id}
                  onDelete={handleDeleteConfirm}
                  onCancel={() => void handleCancel()}
                />
              ))}
            </div>
            {/* 底栏：总数统计（始终显示）+ 展开/收起按钮（仅超出时显示） */}
            <div className="flex items-center justify-between border-t border-mcs-border-subtle px-4 py-2.5">
              <span className="text-mcs-xs text-mcs-text-muted">
                {backups.length === 100 ? '最近' : '共'} {backups.length} 条备份
                {isTruncated && !showAll && `，已显示 ${items.length} 条`}
              </span>
              {isTruncated && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-mcs-accent-fg"
                  onClick={() => setShowAll((prev) => !prev)}
                >
                  {showAll ? (
                    <>
                      <ChevronUp className="size-3.5" aria-hidden />
                      收起
                    </>
                  ) : (
                    <>
                      <ChevronDown className="size-3.5" aria-hidden />
                      显示全部
                    </>
                  )}
                </Button>
              )}
            </div>
          </>
        )}
      </div>

      <ConfirmDialog
        open={restoreTarget !== null}
        onCloseAutoFocus={(event) => {
          if (restoreTrigger.current?.isConnected) {
            event.preventDefault()
            restoreTrigger.current.focus()
          }
        }}
        onOpenChange={(open) => {
          if (!open) {
            setRestoreTarget(null)
            setRestoreInput('')
          }
        }}
        title="恢复备份（危险操作）"
        description="整份恢复会覆盖世界、插件、模组、配置和白名单等数据。快照后的更改将丢失，此操作不可撤销。"
        confirmText={`恢复到「${
          restoreTarget ? confirmTargetLabel(restoreTarget.name) || `#${restoreTarget.id}` : ''
        }」`}
        cancelText="取消"
        danger
        warning="请先停服。恢复成功后需手动启动服务器，不会回退服务端 JAR。"
        loading={restoringBusy}
        confirmDisabled={!canRestore}
        onConfirm={() => void handleRestoreConfirm()}
      >
        {!restoringBusy && (!currentRestoreTarget || !listReady) ? (
          <NoticeBanner variant="warning" role="alert">
            无法确认最新备份，请取消后重新核对。
          </NoticeBanner>
        ) : !restoringBusy && activeInProgress ? (
          <NoticeBanner variant="warning" role="alert">
            这台服务器正在{inProgressLabel}，请等待结束。
          </NoticeBanner>
        ) : !instanceKnown || !statusKnown ? (
          <NoticeBanner variant="warning" role="alert">
            无法确认服务器名称或运行状态。{' '}
            <NoticeBannerAction
              onClick={() => {
                void instancesQuery.refetch()
                void statusQuery.refetch()
              }}
            >
              重试
            </NoticeBannerAction>
          </NoticeBanner>
        ) : (
          isRunning && (
            <NoticeBanner variant="warning" icon={ServerOff} role="alert">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                服务器正在运行。停止后在线玩家会断开连接。
                <LoadingButton
                  size="sm"
                  variant="outline"
                  loading={stopMutation.isPending}
                  onClick={() => stopMutation.mutate(instanceId)}
                >
                  停止服务器
                </LoadingButton>
              </span>
            </NoticeBanner>
          )
        )}

        {/* 目标快照信息块：名称/时间/覆盖范围（恢复为目录快照复制，非命令下发，故无命令预览） */}
        <div className="flex flex-col gap-1 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-default px-2.5 py-2 text-mcs-xs text-mcs-text-muted">
          <div className="flex items-center gap-1.5">
            <HardDrive className="size-3 shrink-0 text-mcs-accent-fg" aria-hidden />
            <span
              className="min-w-0 break-all text-mcs-sm font-semibold text-mcs-text-default"
              title={restoreTarget ? `${backupName(restoreTarget)} #${restoreTarget.id}` : ''}
            >
              {restoreTarget ? `${backupName(restoreTarget)} #${restoreTarget.id}` : ''}
            </span>
          </div>
          {restoreTarget && (
            <>
              <div className="flex items-center gap-1.5">
                <CalendarClock className="size-3 shrink-0 text-mcs-text-muted" aria-hidden />
                <span>快照时间：{backupMeta(restoreTarget)}</span>
              </div>
              <p className="break-all">实例 ID：{restoreTarget.instanceId}</p>
            </>
          )}
          <div className="flex items-center gap-1.5">
            <ServerOff className="size-3 shrink-0 text-mcs-error-fg" aria-hidden />
            <span className="break-all">
              目标服务器：{instanceName.trim() || instanceId} · 存档：{restoreTarget?.worldName}
            </span>
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <NoTranslate className="flex flex-col gap-1.5">
            <label
              htmlFor="restore-confirm-input"
              className="break-all text-mcs-xs font-semibold text-mcs-text-muted"
            >
              输入
              {instanceName.trim()
                ? '服务器名'
                : restoreTarget?.name.trim()
                  ? '备份名'
                  : '备份编号'}
              「{restoreConfirm}」以确认
            </label>
            {/* 归 ui/input 基座，只保留危险语义焦点环（确认框的「红色 = 不可逆」提示） */}
            <Input
              id="restore-confirm-input"
              disabled={!instanceKnown || restoringBusy}
              value={restoreInput}
              onChange={(e) => setRestoreInput(e.target.value)}
              placeholder={restoreConfirm}
              className="font-mono focus-visible:border-mcs-error-fg focus-visible:ring-mcs-error-fg"
            />
          </NoTranslate>
        </div>
      </ConfirmDialog>
    </Card>
  )
}

function BackupRow({
  backup,
  instanceName,
  ready,
  deleting,
  restoringLocked,
  onRestore,
  onDelete,
  canCancel,
  onCancel,
}: {
  backup: BackupItem
  instanceName: string
  ready: boolean
  deleting: boolean
  restoringLocked: boolean
  canCancel: boolean
  onRestore: (backup: BackupItem, trigger: HTMLButtonElement) => void
  onDelete: (backup: BackupItem) => Promise<void>
  onCancel: () => void
}) {
  const [deleteSnapshot, setDeleteSnapshot] = useState<BackupItem | null>(null)
  const confirmation = deleteSnapshot ?? backup
  const deletable = ready && !deleting && canDelete(backup)
  const confirmed = deleteSnapshot && sameBackupIdentity(deleteSnapshot, backup) && deletable
  const status = backup.status
  const tone = backupStatusTone(status)
  const name = backupName(backup)
  const isInProgress = status === 'creating' || status === 'restoring'
  const completed = status === 'completed'
  const metaLine = backupMeta(backup)
  const identity = `${name} #${backup.id}`

  const config = useConnectionStore()
  /** 下载在途（行级独立 loading，不影响其他行按钮） */
  const [downloading, setDownloading] = useState(false)

  const handleDownload = async () => {
    setDownloading(true)
    try {
      const blob = await apiDownloadBackup(config, backup.id)
      const objectUrl = URL.createObjectURL(blob)
      // a[download] 需挂在 DOM 中触发（Firefox）；点击后同步 revoke 释放内存
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = buildBackupDownloadName(backup)
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(objectUrl)
      toast.success('备份已开始下载')
    } catch (e) {
      toast.error(`下载失败：${getFriendlyErrorText(e)}`)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div
      role="group"
      aria-label={identity}
      className="flex flex-col gap-3 px-4 py-3 @2xl/backup:flex-row @2xl/backup:items-center"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3 @2xl/backup:items-center">
        <span
          className={cn(
            'hidden size-9 shrink-0 items-center justify-center rounded-mcs-sm @2xl/backup:flex',
            toneClasses(tone),
          )}
          aria-hidden
        >
          {isInProgress ? (
            <Loader2 className="size-4 animate-spin" />
          ) : status === 'failed' ? (
            <CircleAlert className="size-4" />
          ) : (
            <HardDrive className="size-4" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <span className="break-all text-mcs-sm font-semibold text-mcs-text-default">
              {name}
            </span>
            <span className="mcs-num text-mcs-xs text-mcs-text-muted">#{backup.id}</span>
          </div>
          <p className="mt-1 text-mcs-xs text-mcs-text-muted">{metaLine}</p>
          {status === 'failed' && (
            <p className="mt-1 text-mcs-xs text-mcs-text-muted">
              不可恢复或下载。请用「立即备份」重新创建。
            </p>
          )}
          {backup.sourceArchiveId && (
            <p className="mt-1 break-all text-mcs-xs text-mcs-text-muted">
              挂载自 {backup.sourceArchiveId}，删除会清除原归档。
            </p>
          )}
        </div>
        <StatusPill tone={tone} className="text-mcs-xs">
          {backupStatusLabel(status)}
        </StatusPill>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          aria-label={`${name} 下载 #${backup.id}`}
          disabled={!completed || downloading || !ready}
          title={downloading ? '正在下载...' : !completed ? '仅已就绪的备份可下载' : undefined}
          onClick={() => void handleDownload()}
        >
          {downloading ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : (
            <Download aria-hidden />
          )}
          下载
        </Button>
        <Button
          variant="outline"
          aria-label={`${name} 恢复 #${backup.id}`}
          disabled={!completed || restoringLocked || !ready}
          title={
            restoringLocked
              ? '备份或恢复进行中，请稍候'
              : !completed
                ? '仅已就绪的备份可恢复'
                : undefined
          }
          onClick={(event) => onRestore(backup, event.currentTarget)}
        >
          <ArchiveRestore aria-hidden />
          恢复
        </Button>
        {isInProgress ? (
          <Button
            variant="ghost"
            className="ml-auto"
            aria-label={`${name} 取消 #${backup.id}`}
            disabled={!canCancel}
            onClick={onCancel}
          >
            <X aria-hidden />
            取消
          </Button>
        ) : (
          <ConfirmDialog
            trigger={
              <Button
                variant="ghost"
                className="ml-auto text-mcs-error-fg hover:text-mcs-error-fg hover:bg-mcs-state-hover-error"
                aria-label={`${name} 删除 #${backup.id}`}
                disabled={!deletable}
              >
                <Trash2 aria-hidden />
                删除
              </Button>
            }
            open={deleteSnapshot !== null}
            onOpenChange={(open) => setDeleteSnapshot(open && deletable ? backup : null)}
            title={`删除备份 #${confirmation.id}？`}
            description={
              confirmation.status === 'failed'
                ? '将删除这条失败记录及残留的快照文件，不影响当前世界。'
                : '删除后不能再用这份备份恢复。请核对服务器、备份名称和时间。'
            }
            warning={
              confirmation.sourceArchiveId
                ? `此条目挂载自归档 ${confirmation.sourceArchiveId}：删除会一并删除磁盘上的原归档快照（不复制，没有第二份副本）`
                : '此操作不可撤销'
            }
            confirmText={`删除备份 #${confirmation.id}`}
            danger
            loading={deleting}
            confirmDisabled={!confirmed}
            onConfirm={() => {
              if (confirmed) void onDelete(deleteSnapshot).then(() => setDeleteSnapshot(null))
            }}
          >
            <div className="flex min-w-0 flex-col gap-1.5 rounded-mcs-sm bg-mcs-bg-default p-3 text-mcs-sm">
              <p className="break-all font-semibold">
                {backupName(confirmation)} #{confirmation.id}
              </p>
              <p className="break-all">服务器：{instanceName}</p>
              <p className="break-all">实例 ID：{confirmation.instanceId}</p>
              <p className="break-all">存档：{confirmation.worldName}</p>
              <p>{backupMeta(confirmation)}</p>
              <StatusPill tone={backupStatusTone(confirmation.status)} className="self-start">
                {backupStatusLabel(confirmation.status)}
              </StatusPill>
            </div>
            {!deleting && !confirmed && (
              <NoticeBanner role="alert" variant="error">
                无法确认最新备份，请取消后重试。
              </NoticeBanner>
            )}
          </ConfirmDialog>
        )}
      </div>
    </div>
  )
}
