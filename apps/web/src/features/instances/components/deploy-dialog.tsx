/**
 * DeployDialog —— 部署新服务器三步向导（编排层：状态机 + 数据流，展示件见 ./deploy/）
 * - 三步流程状态：step 推进 / 表单与基线（dirty 判定）/ EULA / 自动启动 / 结果 / 关闭确认
 * - 步骤① 服务端类型 5 卡单选 + 版本 Select（useServerVersions 按类型拉取，切换类型触发新查询）
 *   + fabric/forge loader Select；步骤② 名称 + 内存分配；步骤③ 确认摘要 + EULA
 * - 自动回填：版本/加载器列表就绪回填首个；系统内存 → 推荐值（用户手动调整后不覆盖），
 *   回填值同步基线不算 dirty
 * - EULA 同意随部署请求下发（服务端据此写 eula.txt）；部署成功且已同意时发启动指令
 *   （POST /start），结果块展示启动状态（首启闭环）
 * - 视图状态机：部署中 → 成功 → 已取消 → 失败 → 表单三步；恢复场景保留进行中进度；
 *   服务端报告在途部署时禁止再次发起（消除重复部署）；部署中禁用上一步，但允许关闭——
 *   服务端执行体独立于弹窗，关窗后进度由常驻条承接、点「查看进度」可回到本视图；
 *   中止部署的出口是「取消部署」（服务端中断执行体并清理未完成目录）
 * - dirty 关闭拦截：表单与基线对比（自动回填的版本/加载器同步基线，不误判 dirty）
 * - 数据流：useDeployStore（progress/deploying/lastResult/cancelling/startDeploy/finishDeploy/resetDeploy）
 *   + useDeployStatusFallback（挂载/断线兜底快照）+ useDeployInstance().mutateAsync + apiCancelDeploy；关闭时 resetDeploy
 */
import { useEffect, useMemo, useState } from 'react'
import { CloudDownload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { toast } from 'sonner'
import { ApiError } from '@/api/client'
import { getFriendlyErrorText, ErrorCode } from '@/api/errors'
import { useConnectionStore } from '@/stores/connection'
import { FALLBACK_VERSIONS, type ServerType } from '@/lib/mc-deploy'
import { useDeployStore } from '@/stores/deploy'
import { useOverview } from '@/api/queries'
import { useDeployInstance, useServerVersions } from '../queries'
import { useDeployStatusFallback } from '../hooks/use-deploy-status-fallback'
import { apiCancelDeploy } from '@/api/instances'
import type { DeployRequest, DeployResult } from '@/api/types'
import { INITIAL_FORM, type DeployForm } from './deploy/types'
import { hasRoomForInstance, memoryBudget, recommendNewInstanceGB } from '@/lib/instance-memory'
import { Stepper } from './deploy/stepper'
import {
  DeployCancelledView,
  DeployErrorView,
  DeployProgressView,
  DeploySuccessView,
} from './deploy/views'
import { DeployStepConfig, DeployStepConfirm, DeployStepServer } from './deploy/steps'

const EMPTY_STRINGS: string[] = []

export interface DeployDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 部署成功后通知页面（刷新服务器列表/切换服务器由页面负责） */
  onDeployed: (result: DeployResult) => void
}

export function DeployDialog({ open, onOpenChange, onDeployed }: DeployDialogProps) {
  const config = useConnectionStore()
  const [step, setStep] = useState(0)
  const [draft, setDraft] = useState<Partial<DeployForm>>({})
  const type = draft.type ?? INITIAL_FORM.type
  /** EULA 同意（默认不勾；不参与 dirty 判定——流程性同意而非部署配置） */
  const [eulaAgreed, setEulaAgreed] = useState(false)
  const [nameError, setNameError] = useState('')
  const [result, setResult] = useState<DeployResult | null>(null)
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const [cancelConfirmId, setCancelConfirmId] = useState<string | null>(null)
  const deploying = useDeployStore((s) => s.deploying)
  const progress = useDeployStore((s) => s.progress)
  const cancellableDeployId =
    deploying && progress?.stage !== 'starting' ? progress?.instanceId : undefined
  const lastResult = useDeployStore((s) => s.lastResult)
  const cancelling = useDeployStore((s) => s.cancelling)
  const startDeploy = useDeployStore((s) => s.startDeploy)
  const finishDeploy = useDeployStore((s) => s.finishDeploy)
  const setCancelling = useDeployStore((s) => s.setCancelling)
  const resetDeploy = useDeployStore((s) => s.resetDeploy)

  const deployMutation = useDeployInstance()
  // 服务端快照兜底：刷新/断线后恢复在途进度，并作为「禁止重复部署」的服务端真值
  const { duplicateDeployBlocked } = useDeployStatusFallback()
  const versionsQuery = useServerVersions(type)
  // 版本列表失败时使用本地缓存，加载期间不提前选定版本。
  const versions = useMemo(
    () =>
      versionsQuery.data?.versions ??
      (versionsQuery.isError ? [...FALLBACK_VERSIONS] : EMPTY_STRINGS),
    [versionsQuery.data, versionsQuery.isError],
  )
  const loaders = versionsQuery.data?.loaders ?? EMPTY_STRINGS

  const overviewQuery = useOverview()
  const totalMemory = overviewQuery.data?.totalMemory ?? 4
  const budget = useMemo(
    () =>
      memoryBudget(
        totalMemory,
        (overviewQuery.data?.instances ?? []).map((i) => i.maxMemory),
      ),
    [totalMemory, overviewQuery.data],
  )
  const recommendGB = recommendNewInstanceGB(budget.availableGB, budget.allocatableGB)
  const defaults: DeployForm = {
    ...INITIAL_FORM,
    version: versions[0] ?? '',
    loader: loaders[0] ?? '',
    memory: `${recommendGB}G`,
  }
  // 仅存手动选择，自动推荐与关闭确认使用同一份默认值。
  const form: DeployForm = { ...defaults, ...draft }
  const dirty =
    form.type !== defaults.type ||
    form.version !== defaults.version ||
    form.loader !== defaults.loader ||
    form.name !== defaults.name ||
    form.memory !== defaults.memory

  // 在途部署可以从常驻进度条重新进入，终态不属于新向导。
  useEffect(() => {
    if (!open) return
    const store = useDeployStore.getState()
    const resuming =
      store.deploying &&
      store.progress != null &&
      store.progress.stage !== 'complete' &&
      store.progress.stage !== 'error' &&
      store.progress.stage !== 'cancelled'
    if (!resuming) {
      store.resetDeploy()
    }
  }, [open])

  // 关闭时仍要接收部署回执；下一次打开才清空本地表单。
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (open) {
      setStep(0)
      setDraft({})
      setResult(null)
      setNameError('')
      setEulaAgreed(false)
      setCloseConfirmOpen(false)
      setCancelConfirmId(null)
    }
  }

  /**
   * 服务端报告在途部署 → 禁止再次发起（重复部署会产出重复服务器目录与 DB 记录）。
   * 本地已有本轮终态结果（lastResult 非空）时放行：那是刚结束的部署，
   * 服务端快照可能尚未清理，不能因此永久禁用按钮（「重试」路径读同一条件）
   */
  const duplicateDeploy =
    duplicateDeployBlocked &&
    lastResult === null &&
    !(
      progress?.stage === 'complete' ||
      progress?.stage === 'error' ||
      progress?.stage === 'cancelled'
    )

  const changeType = (type: ServerType) => {
    if (type === form.type) return
    // 版本和加载器只对选定的服务端类型有效。
    setDraft((current) => {
      const next = { ...current, type }
      delete next.version
      delete next.loader
      return next
    })
  }

  const handleNext = () => {
    if (step === 0) {
      // 离开版本选择后，清单刷新不能替换用户已核对的版本和加载器。
      setDraft((current) => ({ ...current, version: form.version, loader: form.loader }))
    }
    if (step === 1 && form.name.trim() === '') {
      setNameError('请填写服务器名称')
      // 只显示一行小字时，用户点完「下一步」看不出哪里没填（焦点仍在按钮上，
      // 视线上移才看得见）。把焦点送到该填的框里，键盘用户也能直接开始输入
      document.getElementById('deploy-instance-name')?.focus()
      return
    }
    // 内存不够时不放行：服务端不校验总量，放过去就是一个必然与已有服务器抢内存的服务器，
    // 症状要等到运行时被 OOM 杀掉才出现，那时用户已经不知道是哪一步的错
    if (step === 1 && !hasRoomForInstance(budget.availableGB)) {
      setNameError('这台机器已没有可分配的内存，请先卸载不用的服务器')
      return
    }
    setNameError('')
    setStep((s) => Math.min(s + 1, 2))
  }

  const handleDeploy = async () => {
    if (form.version === '' || form.name.trim() === '') return
    if (!hasRoomForInstance(budget.availableGB)) {
      toast.error('这台机器已没有可分配的内存，请先卸载不用的服务器')
      return
    }
    // 服务端在途部署时不再发起（服务端同样以 409 拒绝，这里省掉一次注定失败的往返）
    if (duplicateDeploy) {
      toast.error('服务端已有部署在进行中，请等待其完成后再发起新部署')
      return
    }
    const payload: DeployRequest = {
      type: form.type,
      mcVersion: form.version,
      instanceName: form.name.trim(),
      maxMemory: form.memory,
      // EULA 同意随请求下发：服务端据此写 eula.txt（未同意写 false 且不首启）
      eula: eulaAgreed,
    }
    if ((form.type === 'fabric' || form.type === 'forge') && form.loader !== '') {
      payload.loaderVersion = form.loader
    }
    startDeploy()
    try {
      const deployed = await deployMutation.mutateAsync(payload)
      setResult(deployed)
      finishDeploy({ ok: true, instanceId: deployed.id })
      if (eulaAgreed && !deployed.started) {
        toast.error('服务器未能自动启动，请到服务器页手动启动')
      }
      if (deployed.warnings.length > 0) {
        // 部署本身成功，但收尾有未完成项：逐条说清，别让「部署成功」盖过去
        toast.warning('部署已完成，但有以下未完成项', {
          description: deployed.warnings.join('；'),
        })
      }
    } catch (e) {
      // 取消的回声（服务端以 409 TASK_CANCELLED 结束部署请求）：用户动作不能被
      // 显示成「部署失败」，走 cancelled 终态；其余错误照旧。
      // details.cleanup 是服务端的收尾明细（收尾未完成时才有）：WS 断线时前端只剩
      // 这条回声，缺了它会把「收尾未完成」显示成「已清理」
      const detail = e instanceof ApiError ? (e.details as { cleanup?: unknown } | null) : null
      const cleanup = typeof detail?.cleanup === 'string' ? detail.cleanup : ''
      if (e instanceof ApiError && e.code === ErrorCode.TASK_CANCELLED) {
        finishDeploy({ ok: false, cancelled: true, ...(cleanup ? { error: cleanup } : {}) })
      } else {
        const message = getFriendlyErrorText(e)
        finishDeploy({ ok: false, error: cleanup ? `${message}；清理未完成：${cleanup}` : message })
      }
    }
  }

  /**
   * 受理取消不代表目录已清理；以服务端 cancelled 终态为准。
   */
  const handleCancelDeploy = async () => {
    const taskId = cancelConfirmId
    setCancelConfirmId(null)
    if (!taskId || taskId !== cancellableDeployId) return
    setCancelling(true)
    try {
      await apiCancelDeploy(config, taskId)
      toast.success('已请求取消部署')
    } catch (e) {
      setCancelling(false)
      toast.error(`取消部署失败：${getFriendlyErrorText(e)}`)
    }
  }

  /** 真正关闭：清部署状态 + 通知页面 */
  const handleClose = () => {
    // 部署在途不重置：关窗只收起视图，进度须由常驻条与再次打开接住
    if (!deploying) resetDeploy()
    onOpenChange(false)
  }

  /** 关闭拦截：部署中可直接关（进度转常驻条）；表单有改动先确认 */
  const handleOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true)
      return
    }
    if (deploying) {
      handleClose()
      return
    }
    if (dirty) {
      setCloseConfirmOpen(true)
      return
    }
    handleClose()
  }

  /** 成功结果「完成」：通知页面 + 关闭 */
  const handleComplete = () => {
    if (result) onDeployed(result)
    handleClose()
  }

  /** 失败「重试」：清部署状态回步骤①（保留表单值供调整） */
  const handleRetry = () => {
    setResult(null)
    resetDeploy()
    setStep(0)
  }

  // ── 视图状态机：部署中 → 成功 → 已取消 → 失败 → 表单三步 ──
  const cancelled = lastResult?.cancelled === true
  const showProgress =
    !cancelled && (deploying || (progress != null && result === null && lastResult?.ok !== false))
  const showSuccess = result !== null
  const showCancelled = cancelled && result === null
  const showError = lastResult?.ok === false && !cancelled && result === null && !deploying

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md" showCloseButton>
        <DialogHeader>
          <DialogTitle>部署新服务器</DialogTitle>
          <DialogDescription>按步骤选择服务端类型、配置服务器并创建。</DialogDescription>
        </DialogHeader>

        {showProgress && (
          <DeployProgressView
            progress={progress}
            cancelling={cancelling}
            onCancel={
              cancellableDeployId ? () => setCancelConfirmId(cancellableDeployId) : undefined
            }
          />
        )}

        {showSuccess && result && (
          <DeploySuccessView result={result} eulaAgreed={eulaAgreed} onComplete={handleComplete} />
        )}

        {showCancelled && (
          <DeployCancelledView
            cleanupError={progress?.stage === 'cancelled' ? progress.error : undefined}
            onClose={handleClose}
            onRetry={handleRetry}
          />
        )}

        {showError && (
          <DeployErrorView
            errorText={lastResult?.error ?? '部署失败，请重试'}
            onCancel={handleClose}
            onRetry={handleRetry}
          />
        )}

        {!showProgress && !showSuccess && !showCancelled && !showError && (
          <>
            <Stepper step={step} />

            {step === 0 && (
              <DeployStepServer
                form={form}
                versions={versions}
                versionsLoading={versionsQuery.isLoading}
                versionsError={versionsQuery.isError}
                loaders={loaders}
                onTypeChange={changeType}
                onVersionChange={(v) => {
                  setNameError('')
                  setDraft((f) => ({ ...f, version: v }))
                }}
                onLoaderChange={(loader) => setDraft((f) => ({ ...f, loader }))}
              />
            )}

            {step === 1 && (
              <DeployStepConfig
                form={form}
                budget={budget}
                recommendGB={recommendGB}
                nameError={nameError}
                onNameChange={(name) => {
                  setNameError('')
                  setDraft((f) => ({ ...f, name }))
                }}
                onMemoryChange={(memory) => setDraft((f) => ({ ...f, memory }))}
              />
            )}

            {step === 2 && (
              <DeployStepConfirm
                form={form}
                loaders={loaders}
                eulaAgreed={eulaAgreed}
                onEulaAgreedChange={setEulaAgreed}
              />
            )}

            <DialogFooter>
              <Button variant="outline" onClick={handleClose}>
                取消
              </Button>
              {step > 0 && (
                <Button variant="outline" onClick={() => setStep((s) => s - 1)} aria-label="上一步">
                  上一步
                </Button>
              )}
              {step < 2 ? (
                <Button
                  onClick={handleNext}
                  disabled={step === 0 && form.version === ''}
                  aria-label="下一步"
                >
                  下一步
                </Button>
              ) : (
                // 按钮文案说「点下去的后果」，不说流程模式：「仅部署」曾与「部署并启动」
                // 并列为看似平级的选项，而前者实际通向「服务器起不来」——同一信息两个词，
                // 用户无法预判该点哪个。改为「部署（暂不启动）」，语义与勾选框解耦。
                <Button
                  onClick={() => void handleDeploy()}
                  disabled={duplicateDeploy}
                  aria-label={
                    duplicateDeploy
                      ? '已有部署在进行中'
                      : eulaAgreed
                        ? '部署并启动'
                        : '部署（暂不启动）'
                  }
                >
                  <CloudDownload className="size-4" aria-hidden />
                  {duplicateDeploy
                    ? '已有部署在进行中'
                    : eulaAgreed
                      ? '部署并启动'
                      : '部署（暂不启动）'}
                </Button>
              )}
            </DialogFooter>
          </>
        )}

        {/* dirty 关闭拦截确认 */}
        <ConfirmDialog
          open={closeConfirmOpen}
          onOpenChange={setCloseConfirmOpen}
          title="放弃部署配置？"
          description="当前配置尚未部署，关闭后表单内容将丢失。"
          cancelText="继续编辑"
          confirmText="放弃配置"
          danger
          onConfirm={() => {
            setCloseConfirmOpen(false)
            handleClose()
          }}
        />

        {/* 取消部署确认：中断不可撤销（已下载内容会被清理），故二次确认 */}
        <ConfirmDialog
          open={cancelConfirmId !== null && cancelConfirmId === cancellableDeployId}
          onOpenChange={(next) => {
            if (!next) setCancelConfirmId(null)
          }}
          title="取消部署？"
          description="将中断下载或安装，并清理未完成的服务器目录；需要时可重新部署。"
          cancelText="继续部署"
          confirmText="中断并清理"
          danger
          onConfirm={() => void handleCancelDeploy()}
        />
      </DialogContent>
    </Dialog>
  )
}
