import { describe, expect, it, vi } from 'vitest'
import { ApiError, NetworkError } from '@/api/client'
import { ErrorCode } from '@/api/errors'
import {
  batchToastVariant,
  formatBatchSummary,
  formatFailureDetails,
  prepareBatch,
  runBatchForTargets,
  runBatchPlan,
} from '@/lib/mc-batch'

const steve = { name: 'Steve', isOnline: true }
const alex = { name: 'Alex', isOnline: true }
const bob = { name: 'Bob', isOnline: false }

describe('批量目标与回执', () => {
  it('按名单顺序逐名执行，首名未结束时不开始下一名', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const execute = vi.fn(async () => gate)
    const pending = runBatchForTargets({ targets: [steve, bob], requireOnline: false, execute })
    expect(execute.mock.calls).toEqual([[steve]])
    release()
    const result = await pending
    expect(execute.mock.calls).toEqual([[steve], [bob]])
    expect(result).toEqual({
      successCount: 2,
      failCount: 0,
      unconfirmedCount: 0,
      skippedCount: 0,
      unchangedCount: 0,
      allOffline: false,
      failures: [],
      unconfirmed: [],
    })
    expect(batchToastVariant(result)).toBe('success')
    expect(formatBatchSummary('设置 OP', result)).toBe('批量设置 OP 完成：成功 2，失败 0')
    expect(formatFailureDetails(result)).toBeUndefined()
  })

  it('离线优先于无变化，不重复计数，执行与预览同一份名单', async () => {
    const plan = prepareBatch([steve, bob, alex], true, (p) => p.name !== 'Alex')
    expect(plan).toEqual({ ready: [alex], offline: [bob], unchanged: [steve] })
    const execute = vi.fn(async () => {})
    const result = await runBatchPlan(plan, execute)
    expect(execute.mock.calls).toEqual([[alex]])
    expect(formatBatchSummary('切换模式', result)).toBe(
      '批量切换模式完成：成功 1，失败 0，跳过离线 1，跳过无变化 1',
    )
  })

  it('全部离线不执行，空名单和全部无变化都不冒充离线或成功', async () => {
    const execute = vi.fn(async () => {})
    const offline = await runBatchForTargets({ targets: [bob], requireOnline: true, execute })
    expect(offline.allOffline).toBe(true)
    expect(formatBatchSummary('传送', offline)).toBe('所选玩家均已离线，无法执行')
    for (const targets of [[], [steve], [steve, bob]]) {
      const result = await runBatchPlan(
        prepareBatch(targets, true, () => true),
        execute,
      )
      expect(result.allOffline).toBe(false)
      expect(batchToastVariant(result)).toBe('warning')
      expect(formatBatchSummary('切换模式', result)).toMatch(/^批量切换模式未执行/)
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it('明确失败、未确认与成功分开统计，前两者都不阻断后续目标', async () => {
    const result = await runBatchForTargets({
      targets: [steve, alex, bob, { name: 'Charlie', isOnline: true }],
      requireOnline: false,
      execute: async ({ name }) => {
        if (name === 'Steve') throw new ApiError(ErrorCode.COMMAND_NOT_SENT, 503, '', null)
        if (name === 'Alex') throw new ApiError(ErrorCode.COMMAND_UNCONFIRMED, 503, '', null)
        if (name === 'Bob') throw new NetworkError('请求超时')
      },
    })
    expect(result).toMatchObject({
      successCount: 1,
      failCount: 1,
      unconfirmedCount: 2,
      failures: [{ target: 'Steve', error: '命令未送达：没有可写的命令连接' }],
      unconfirmed: ['Alex', 'Bob'],
    })
    expect(batchToastVariant(result)).toBe('warning')
    expect(formatBatchSummary('设置 OP', result)).toBe('批量设置 OP：成功 1，失败 1，未确认 2')
    expect(formatFailureDetails(result)).toMatch(/Steve：命令未送达.*\n未确认：Alex、Bob。请先核对/)
  })

  it('只有未确认时不报失败，也不计成功', async () => {
    const result = await runBatchForTargets({
      targets: [steve],
      requireOnline: false,
      execute: async () => {
        throw new NetworkError('连接中断')
      },
    })
    expect(batchToastVariant(result)).toBe('warning')
    expect(formatBatchSummary('踢出', result)).toBe('批量踢出：未确认 1')
  })

  it('部分失败提示警告，全失败提示错误，保留逐名错误原因', async () => {
    const execute = async ({ name }: { name: string }) => {
      if (name === 'Steve') throw new Error('玩家不存在')
      if (name === 'Alex') throw '命令被拒绝'
    }
    const failed = await runBatchForTargets({
      targets: [steve, alex],
      requireOnline: true,
      execute,
    })
    expect(batchToastVariant(failed)).toBe('error')
    expect(formatBatchSummary('踢出', failed)).toBe('批量踢出：失败 2')
    expect(formatFailureDetails(failed)).toBe('• Steve：玩家不存在\n• Alex：命令被拒绝')
    const partial = await runBatchForTargets({
      targets: [steve, bob],
      requireOnline: false,
      execute,
    })
    expect(batchToastVariant(partial)).toBe('warning')
    expect(formatBatchSummary('加入白名单', partial)).toBe('批量加入白名单：成功 1，失败 1')
  })
})
