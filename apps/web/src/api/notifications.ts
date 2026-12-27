import type { NotificationList, NotificationView } from '@mc-commander/schemas'
import { apiGet, apiPost, type ConnectionConfig } from './client'

/** 收件箱分页入参：beforeId 取上一页最后一条的 id（倒序游标） */
export interface NotificationsQuery {
  limit?: number
  beforeId?: number
  instanceId?: string
  view?: NotificationView
}

function buildQuery(params: NotificationsQuery): string {
  const qs = new URLSearchParams()
  if (params.limit != null) qs.set('limit', String(params.limit))
  if (params.beforeId != null) qs.set('beforeId', String(params.beforeId))
  if (params.instanceId) qs.set('instanceId', params.instanceId)
  if (params.view && params.view !== 'all') qs.set('view', params.view)
  const q = qs.toString()
  return q ? `?${q}` : ''
}

/** 收件箱一页（事实行 + 全量未读提醒数 + 是否还有下一页） */
export function apiGetNotifications(
  config: ConnectionConfig,
  params: NotificationsQuery = {},
  signal?: AbortSignal,
) {
  return apiGet<NotificationList>(`/api/v1/notifications${buildQuery(params)}`, config, signal)
}

export function apiMarkNotificationsRead(
  config: ConnectionConfig,
  ids: number[],
  signal?: AbortSignal,
) {
  return apiPost<{ updated: number }>('/api/v1/notifications/read', config, { ids }, { signal })
}

/**
 * 按水位标读：beforeId 之前（含）的条目全部标读。
 * 用提交时的快照水位而不是「全部」——重试与并发写入都不会波及水位之后的新条目。
 * `view` 必须与当前筛选一致，否则会把筛选外的记录一并标掉。
 */
export function apiMarkNotificationsReadAll(
  config: ConnectionConfig,
  body: { beforeId: number; instanceId?: string; view?: NotificationView },
  signal?: AbortSignal,
) {
  return apiPost<{ updated: number; batch: string }>(
    '/api/v1/notifications/read-all',
    config,
    body,
    { signal },
  )
}

/** 撤销一次批量标读：只回滚该批次令牌自己标读的行 */
export function apiUndoNotificationsReadAll(
  config: ConnectionConfig,
  body: { batch: string },
  signal?: AbortSignal,
) {
  return apiPost<{ updated: number }>('/api/v1/notifications/read-all/undo', config, body, {
    signal,
  })
}
