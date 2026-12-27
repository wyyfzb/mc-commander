/**
 * useNotificationToasts 单测：只播 remind 事实、严重度分级、双重限流、未挂载不补弹
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { toast } from 'sonner'
import type { NotificationItem, NotificationTypeId } from '@mc-commander/schemas'
import { emitRemindedNotifications, useNotificationToasts } from '@/hooks/use-notification-toasts'

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), warning: vi.fn(), success: vi.fn() }),
}))

const mockedToast = vi.mocked(toast)

let seq = 0
function makeItem(overrides: Partial<NotificationItem> = {}): NotificationItem {
  seq += 1
  return {
    id: seq,
    instanceId: null,
    category: 'health',
    type: 'serverCrash' as NotificationTypeId,
    severity: 'critical',
    title: `事件 ${seq}`,
    body: null,
    groupKey: 'host:crash',
    remind: true,
    anomaly: true,
    correlationId: null,
    actor: 'system',
    occurredAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    readAt: null,
    ...overrides,
  }
}

function emit(items: NotificationItem[]) {
  act(() => {
    emitRemindedNotifications(items)
  })
}

function renderToasts() {
  return renderHook(() => useNotificationToasts(), {
    wrapper: ({ children }) => <MemoryRouter>{children}</MemoryRouter>,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 8, 8, 10, 0, 0))
  mockedToast.mockClear()
  mockedToast.error.mockClear()
  mockedToast.warning.mockClear()
  seq = 0
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useNotificationToasts', () => {
  it('未挂载时发生的事实不补弹（只消费当次新增）', () => {
    emit([makeItem()])

    renderToasts()

    expect(mockedToast).not.toHaveBeenCalled()
  })

  it('remind=false 的事实不播报（偏好已在服务端落定）', () => {
    renderToasts()

    emit([makeItem({ remind: false, severity: 'info' })])

    expect(mockedToast).not.toHaveBeenCalled()
  })

  it('按严重度分级播报，标题用服务端事实原文', () => {
    renderToasts()

    emit([
      makeItem({ title: '服务器意外退出', severity: 'critical' }),
      makeItem({ title: 'TPS 过低: 12.4', severity: 'warning', type: 'lowTps' }),
      makeItem({ title: '玩家加入了游戏', severity: 'info', type: 'join' }),
    ])

    expect(mockedToast.error).toHaveBeenCalledWith(
      '服务器意外退出',
      expect.objectContaining({ description: expect.any(String) }),
    )
    expect(mockedToast.warning).toHaveBeenCalledWith(
      'TPS 过低: 12.4',
      expect.objectContaining({ description: expect.any(String) }),
    )
    expect(mockedToast).toHaveBeenCalledWith(
      '玩家加入了游戏',
      expect.objectContaining({ description: expect.any(String) }),
    )
  })

  it('同类型 2s 内只播报一次（聊天刷屏防护）', () => {
    renderToasts()

    emit([makeItem({ type: 'chat', severity: 'info', title: 'Steve: hi' })])
    act(() => vi.advanceTimersByTime(1000))
    emit([makeItem({ type: 'chat', severity: 'info', title: 'Alex: yo' })])

    expect(mockedToast).toHaveBeenCalledTimes(1)
  })

  it('全局窗口 5s 内播报达上限后静默丢弃', () => {
    renderToasts()

    emit([
      makeItem({
        type: 'join',
        severity: 'info',
        title: 'P1 加入了游戏',
        game: { type: 'join', name: 'P1', source: 'log' },
      }),
    ])
    emit([
      makeItem({
        type: 'leave',
        severity: 'info',
        title: 'P2 离开了游戏',
        game: { type: 'leave', name: 'P2', source: 'log' },
      }),
    ])
    emit([
      makeItem({
        type: 'death',
        severity: 'info',
        title: 'P3 死亡',
        game: { type: 'death', name: 'P3', source: 'log' },
      }),
    ])
    emit([
      makeItem({
        type: 'achievement',
        severity: 'info',
        title: 'P4 达成成就',
        game: {
          type: 'achievement',
          name: 'P4',
          source: 'log',
          frame: 'goal',
          advancement: '目标',
        },
      }),
    ])
    emit([
      makeItem({
        type: 'sleep',
        severity: 'info',
        title: 'P5 入睡',
        game: { type: 'sleep', name: 'P5', sleeping: true, source: 'sample' },
      }),
    ])

    expect(mockedToast).toHaveBeenCalledTimes(4)
    emit([makeItem({ type: 'serverCrash', severity: 'critical' })])
    expect(mockedToast.error).toHaveBeenCalledOnce()
  })

  it('带服务器的事实给出「查看服务器」动作', () => {
    renderToasts()

    emit([makeItem({ instanceId: 'inst-1', title: '生存服意外退出' })])

    expect(mockedToast.error).toHaveBeenCalledWith(
      '生存服意外退出',
      expect.objectContaining({
        action: expect.objectContaining({ label: '查看服务器' }),
      }),
    )
  })
})
