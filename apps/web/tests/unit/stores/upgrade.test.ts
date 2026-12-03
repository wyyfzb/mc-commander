/**
 * upgrade store 测试：
 * - applyUpgradeProgress 按服务器累积（多服务器互不覆盖）
 * - clearUpgradeProgress 只清指定服务器
 * - getUpgradeProgress 缺失返回 null
 * - UPGRADE_STAGE_LABELS 覆盖全部阶段（中文标签）
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  applyUpgradeProgress,
  clearUpgradeProgress,
  getUpgradeProgress,
  UPGRADE_STAGE_LABELS,
  useUpgradeStore,
} from '@/stores/upgrade'
import type { UpgradeStage } from '@/api/types'

beforeEach(() => {
  useUpgradeStore.setState({ progress: {} })
})

describe('upgrade store', () => {
  it('applyUpgradeProgress 按服务器累积，多服务器互不覆盖', () => {
    applyUpgradeProgress({ instanceId: 'a', stage: 'backup', percent: 0, detail: '', timestamp: 1 })
    applyUpgradeProgress({
      instanceId: 'b',
      stage: 'download',
      percent: 30,
      detail: '',
      timestamp: 2,
    })
    applyUpgradeProgress({
      instanceId: 'a',
      stage: 'download',
      percent: 50,
      detail: '',
      timestamp: 3,
    })

    expect(Object.keys(useUpgradeStore.getState().progress).sort()).toEqual(['a', 'b'])
    expect(getUpgradeProgress('a')).toMatchObject({ stage: 'download', percent: 50 })
    expect(getUpgradeProgress('b')).toMatchObject({ stage: 'download', percent: 30 })
  })

  it('clearUpgradeProgress 只清指定服务器', () => {
    applyUpgradeProgress({
      instanceId: 'a',
      stage: 'completed',
      percent: 100,
      detail: '',
      timestamp: 1,
    })
    applyUpgradeProgress({ instanceId: 'b', stage: 'failed', percent: 0, detail: '', timestamp: 2 })

    clearUpgradeProgress('a')
    expect(getUpgradeProgress('a')).toBeNull()
    expect(getUpgradeProgress('b')).not.toBeNull()
  })

  it('getUpgradeProgress 对未知服务器返回 null', () => {
    expect(getUpgradeProgress('ghost')).toBeNull()
  })

  it('UPGRADE_STAGE_LABELS 覆盖全部阶段', () => {
    const stages: UpgradeStage[] = [
      'backup',
      'download',
      'prepare_java',
      'forge_install',
      'replace',
      'verify',
      'completed',
      'failed',
      'rolled_back',
      'cancelled',
    ]
    expect(Object.keys(UPGRADE_STAGE_LABELS).sort()).toEqual([...stages].sort())
    expect(UPGRADE_STAGE_LABELS.backup).toBe('备份中')
    expect(UPGRADE_STAGE_LABELS.prepare_java).toBe('准备 Java 运行时')
    expect(UPGRADE_STAGE_LABELS.forge_install).toBe('安装 Forge')
    expect(UPGRADE_STAGE_LABELS.completed).toBe('升级完成')
    expect(UPGRADE_STAGE_LABELS.rolled_back).toBe('已回滚')
    expect(UPGRADE_STAGE_LABELS.cancelled).toBe('已取消')
  })
})
