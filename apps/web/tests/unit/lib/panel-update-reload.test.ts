/**
 * 面板更新后的自动重新加载（纯客户端行为）：
 * - 首次安排：延迟到点后自动 reload（不要求用户操作）
 * - 同一版本在之前的页面加载里已经自动刷新过：不再排定时器，交调用方显示兜底
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  AUTO_RELOAD_DELAY_MS,
  hasAttemptedAutoReload,
  scheduleAutoReload,
} from '@/lib/panel-update-reload'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  sessionStorage.clear()
})

describe('panel-update-reload', () => {
  it('延迟到点自动刷新，且仅在发出 reload 时写入跨加载标记', () => {
    vi.useFakeTimers()
    const version = '0.14.1'
    const markerKey = 'mcs-auto-reload-version'
    const reload = vi.fn(() => {
      expect(sessionStorage.getItem(markerKey)).toBe(version)
    })
    expect(hasAttemptedAutoReload(version)).toBe(false)
    const timer = scheduleAutoReload(version, { reload })
    expect(timer).not.toBeNull()
    vi.advanceTimersByTime(AUTO_RELOAD_DELAY_MS - 1)
    expect(reload).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(markerKey)).toBeNull()
    vi.advanceTimersByTime(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('同一版本在之前的加载里已尝试：不再循环刷新，返回 null', () => {
    sessionStorage.setItem('mcs-auto-reload-version', '0.14.2')
    vi.useFakeTimers()
    const reload = vi.fn()
    expect(hasAttemptedAutoReload('0.14.2')).toBe(true)
    expect(scheduleAutoReload('0.14.2', { reload })).toBeNull()
    vi.advanceTimersByTime(AUTO_RELOAD_DELAY_MS * 2)
    expect(reload).not.toHaveBeenCalled()
  })

  it('两个入口等待同一版本时只执行一次；取消定时器不记录为已刷新', () => {
    vi.useFakeTimers()
    const reload = vi.fn()
    const version = '9.9.1'
    const cancelled = scheduleAutoReload(version, { reload })
    expect(cancelled).not.toBeNull()
    window.clearTimeout(cancelled ?? undefined)
    expect(sessionStorage.getItem('mcs-auto-reload-version')).toBeNull()
    scheduleAutoReload(version, { reload })
    scheduleAutoReload(version, { reload })
    vi.advanceTimersByTime(AUTO_RELOAD_DELAY_MS)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('已有刷新标记不挡住不同版本', () => {
    vi.useFakeTimers()
    sessionStorage.setItem('mcs-auto-reload-version', '0.14.2')
    expect(scheduleAutoReload('0.14.3', { reload: vi.fn() })).not.toBeNull()
    expect(hasAttemptedAutoReload('0.14.3')).toBe(false)
  })
})
