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
  it('首次安排：延迟到点后自动刷新，期间无需用户操作', () => {
    vi.useFakeTimers()
    const reload = vi.fn()
    expect(hasAttemptedAutoReload('0.14.1')).toBe(false)
    const timer = scheduleAutoReload('0.14.1', { reload })
    expect(timer).not.toBeNull()
    expect(reload).not.toHaveBeenCalled()
    vi.advanceTimersByTime(AUTO_RELOAD_DELAY_MS)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('同一版本在之前的加载里已尝试：不再循环刷新，返回 null', () => {
    sessionStorage.setItem('mcs-auto-reload-version', JSON.stringify({ version: '0.14.1', at: 0 }))
    vi.useFakeTimers()
    const reload = vi.fn()
    expect(hasAttemptedAutoReload('0.14.1')).toBe(true)
    expect(scheduleAutoReload('0.14.1', { reload })).toBeNull()
    vi.advanceTimersByTime(AUTO_RELOAD_DELAY_MS * 2)
    expect(reload).not.toHaveBeenCalled()
  })

  it('本次加载刚安排的刷新不算「已尝试过」：页面内重渲染仍显示自动刷新中', () => {
    vi.useFakeTimers()
    scheduleAutoReload('0.14.1', { reload: vi.fn() })
    // 标记时间 ≥ 本次页面加载时刻：同一次加载里的重渲染不该被误判成兜底态
    expect(hasAttemptedAutoReload('0.14.1')).toBe(false)
  })
})
