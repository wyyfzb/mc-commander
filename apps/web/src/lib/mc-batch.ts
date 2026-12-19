import { ApiError } from '@/api/client'
import { getFriendlyErrorText, isCommandUnconfirmed } from '@/api/errors'

export interface BatchTarget {
  name: string
  isOnline: boolean
}

export interface BatchPlan<T extends BatchTarget> {
  ready: T[]
  offline: T[]
  unchanged: T[]
}

/** 确认清单和实际下发共用分组；同一人只计一次，在线要求优先于状态比较。 */
export function prepareBatch<T extends BatchTarget>(
  targets: T[],
  requireOnline: boolean,
  unchanged?: (target: T) => boolean,
): BatchPlan<T> {
  const plan: BatchPlan<T> = { ready: [], offline: [], unchanged: [] }
  for (const target of targets) {
    if (requireOnline && !target.isOnline) plan.offline.push(target)
    else if (unchanged?.(target)) plan.unchanged.push(target)
    else plan.ready.push(target)
  }
  return plan
}

export interface BatchFailure {
  target: string
  error: string
}

export interface BatchResult {
  successCount: number
  failCount: number
  unconfirmedCount: number
  /** 仅计因离线而跳过的玩家。 */
  skippedCount: number
  unchangedCount: number
  allOffline: boolean
  failures: BatchFailure[]
  unconfirmed: string[]
}

export interface RunBatchOptions {
  targets: BatchTarget[]
  requireOnline: boolean
  execute: (target: BatchTarget) => Promise<void>
}

export function runBatchForTargets({ targets, requireOnline, execute }: RunBatchOptions) {
  return runBatchPlan(prepareBatch(targets, requireOnline), execute)
}

/** RCON 按顺序逐名执行。未收到回执时游戏可能已执行，不自动重发。 */
export async function runBatchPlan<T extends BatchTarget>(
  { ready, offline, unchanged }: BatchPlan<T>,
  execute: (target: T) => Promise<void>,
): Promise<BatchResult> {
  let successCount = 0
  const failures: BatchFailure[] = []
  const unconfirmed: string[] = []
  for (const target of ready) {
    try {
      await execute(target)
      successCount += 1
    } catch (err) {
      if (isCommandUnconfirmed(err)) {
        unconfirmed.push(target.name)
      } else {
        failures.push({
          target: target.name,
          error:
            err instanceof ApiError
              ? getFriendlyErrorText(err)
              : err instanceof Error
                ? err.message
                : String(err),
        })
      }
    }
  }
  return {
    successCount,
    failCount: failures.length,
    unconfirmedCount: unconfirmed.length,
    skippedCount: offline.length,
    unchangedCount: unchanged.length,
    allOffline: offline.length > 0 && !ready.length && !unchanged.length,
    failures,
    unconfirmed,
  }
}

export function batchToastVariant(result: BatchResult): 'success' | 'warning' | 'error' {
  if (result.unconfirmedCount) return 'warning'
  if (result.failCount) return result.successCount ? 'warning' : 'error'
  return result.successCount ? 'success' : 'warning'
}

export function formatBatchSummary(actionLabel: string, result: BatchResult): string {
  if (result.allOffline) return '所选玩家均已离线，无法执行'
  const parts: string[] = []
  const completed = batchToastVariant(result) === 'success'
  if (result.successCount) parts.push(`成功 ${result.successCount}`)
  if (result.failCount || completed) parts.push(`失败 ${result.failCount}`)
  if (result.unconfirmedCount) parts.push(`未确认 ${result.unconfirmedCount}`)
  const skipped = parts.length === 0
  if (result.skippedCount) parts.push(`跳过离线 ${result.skippedCount}`)
  if (result.unchangedCount) parts.push(`跳过无变化 ${result.unchangedCount}`)
  const suffix = completed ? '完成' : skipped ? '未执行' : ''
  const sep = suffix && /[A-Za-z0-9]$/.test(actionLabel) ? ' ' : ''
  return `批量${actionLabel}${sep}${suffix}${parts.length ? `：${parts.join('，')}` : ''}`
}

export function formatFailureDetails(result: BatchResult): string | undefined {
  const lines = result.failures.map((f) => `• ${f.target}：${f.error}`)
  if (result.unconfirmedCount) {
    lines.push(
      `未确认：${result.unconfirmed.join('、')}。请先核对游戏中的实际结果，再决定是否重试。`,
    )
  }
  return lines.join('\n') || undefined
}
