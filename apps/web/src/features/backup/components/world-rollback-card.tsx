/**
 * WorldRollbackCard —— 上一代存档（level.dat_old）回退入口。
 *
 * 位置在备份页而不是世界页：用户来这里的心态就是「把东西恢复回去」。但它与整包备份
 * 不是一回事，卡片正文必须先把边界说清——只回退 level.dat 元数据（种子/难度/出生点等），
 * 区块数据不动；把它当成「整包恢复」会让用户以为地图也回退了。
 *
 * 回退要求服务器已停止（运行中写 level.dat 会被下一次保存覆盖），并且请求体带
 * confirm:true；服务端另存一份当前 level.dat 的本地副本，回退本身失误时还有退路。
 */
import { useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { useNavigate } from 'react-router'
import { getFriendlyErrorText } from '@/api/errors'
import { Button } from '@/components/ui/button'
import { Card, CardBody, CardHeader, CardTitle } from '@/components/mcs/card'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { formatFileSize } from '@/lib/mc-files'
import { useRollbackWorld, useWorldRollback } from '../queries'

function formatTime(value: string | null): string {
  return value ? new Date(value).toLocaleString('zh-CN') : '—'
}

function fileLine(
  label: string,
  info: { exists: boolean; sizeBytes: number | null; modifiedAt: string | null },
) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5">
      <span className="text-mcs-xs text-mcs-text-muted">{label}</span>
      <span className="text-mcs-xs text-mcs-text-default">
        {info.exists
          ? `${info.sizeBytes == null ? '大小未知' : formatFileSize(info.sizeBytes)} · ${formatTime(info.modifiedAt)}`
          : '不存在'}
      </span>
    </div>
  )
}

export function WorldRollbackCard({
  instanceId,
  instanceName,
}: {
  instanceId: string
  instanceName: string
}) {
  const navigate = useNavigate()
  const infoQuery = useWorldRollback(instanceId)
  const rollback = useRollbackWorld(instanceId)
  const info = infoQuery.data
  const [target, setTarget] = useState<typeof info>()
  const canRollback =
    !!info?.restorable &&
    !infoQuery.isError &&
    !infoQuery.isPaused &&
    !infoQuery.isFetching &&
    !rollback.isPending
  const confirmed =
    canRollback &&
    !!target &&
    target.levelDatOld.modifiedAt === info.levelDatOld.modifiedAt &&
    target.levelDatOld.sizeBytes === info.levelDatOld.sizeBytes &&
    target.levelDat.modifiedAt === info.levelDat.modifiedAt &&
    target.levelDat.sizeBytes === info.levelDat.sizeBytes

  const handleConfirm = async () => {
    if (!confirmed) return
    try {
      const result = await rollback.mutateAsync()
      setTarget(undefined)
      toast.success(
        result.safetyFile
          ? `已回退上一代存档，启动服务器后生效；回退前的 level.dat 已留副本 ${result.safetyFile}（世界目录 ${result.worldName}/）`
          : '已回退上一代存档，启动服务器后生效',
      )
    } catch (e) {
      setTarget(undefined)
      toast.error(`回退失败：${getFriendlyErrorText(e)}`)
      void infoQuery.refetch()
    }
  }

  return (
    <Card id="world-rollback" className="flex min-w-0 flex-col gap-2 scroll-mt-3">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <RotateCcw className="size-4 text-mcs-text-muted" aria-hidden="true" />
          上一代存档回退
        </CardTitle>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <p className="text-mcs-sm text-mcs-text-muted">
          如果 level.dat 损坏导致无法启动，可用上一代文件回退种子、难度和出生点等元数据。
          <b>不回退区块数据</b>，也不会替换插件或配置。
        </p>

        {infoQuery.isError ? (
          <NoticeBanner variant="warning">
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0">
                读取回退信息失败：{getFriendlyErrorText(infoQuery.error)}
              </span>
              <NoticeBannerAction
                onClick={() => void infoQuery.refetch()}
                disabled={infoQuery.isFetching}
              >
                重试
              </NoticeBannerAction>
            </span>
          </NoticeBanner>
        ) : !info ? (
          <p className="text-mcs-xs text-mcs-text-muted">读取回退信息中…</p>
        ) : (
          <>
            <div className="flex flex-col divide-y divide-mcs-border-subtle">
              {fileLine('当前 level.dat', info.levelDat)}
              {fileLine('上一代 level.dat_old', info.levelDatOld)}
            </div>

            {info.restorable ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-mcs-xs text-mcs-text-muted">
                  服务器已停止，可以回退。回退前会把当前 level.dat 在世界目录另存一份副本。
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!canRollback}
                  onClick={() => setTarget(info)}
                >
                  <RotateCcw aria-hidden />
                  用上一代存档恢复
                </Button>
              </div>
            ) : info.reason === 'server_running' ? (
              <NoticeBanner variant="info">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0">
                    服务器正在运行，回退前请先停止服务器（运行中写 level.dat 会被下一次保存覆盖）。
                  </span>
                  <NoticeBannerAction
                    onClick={() => navigate(`/instances?focus=${encodeURIComponent(instanceId)}`)}
                  >
                    去停止
                  </NoticeBannerAction>
                </span>
              </NoticeBanner>
            ) : (
              <NoticeBanner variant="neutral">
                没有可回退的上一代存档：level.dat_old 还没生成（服务端至少保存过两次后才会留下它）。
              </NoticeBanner>
            )}
          </>
        )}
      </CardBody>

      <ConfirmDialog
        open={!!target}
        onOpenChange={(open) => {
          if (!open) setTarget(undefined)
        }}
        confirmDisabled={!confirmed}
        title="用上一代存档恢复？"
        description="这会用 level.dat_old 覆盖当前 level.dat。只回退世界元数据（种子、难度、出生点等），区块数据不会回退；当前 level.dat 会先在世界目录另存一份副本。"
        cancelText="取消"
        confirmText="覆盖并回退"
        danger
        loading={rollback.isPending}
        onConfirm={() => void handleConfirm()}
      >
        {target && (
          <div className="text-mcs-sm">
            <p className="break-all font-semibold">
              目标服务器：{instanceName}（{instanceId}）
            </p>
            {fileLine('上一代 level.dat_old', target.levelDatOld)}
            {!confirmed && !rollback.isPending && (
              <NoticeBanner variant="warning" role="alert">
                文件或服务器状态已变化，请取消后重新核对。
              </NoticeBanner>
            )}
          </div>
        )}
      </ConfirmDialog>
    </Card>
  )
}
