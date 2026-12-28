import { z } from 'zod'

import { gameEventSchema } from './game-event'

export const NOTIFICATION_TYPES = [
  'join',
  'leave',
  'death',
  'revive',
  'achievement',
  'chat',
  'sleep',
  'dimension',
  'nameList',
  'gamerule',
  'serverStart',
  'serverStop',
  'serverCrash',
  'circuitBreaker',
  'save',
  'lowTps',
  'highCpu',
  'highMemory',
  'highDisk',
  'criticalDisk',
  'weatherChange',
  'backupStart',
  'backupComplete',
  'backupFailed',
  'backupSkipped',
  'backupCancelled',
  'restoreStart',
  'restoreComplete',
  'restoreFailed',
  'restoreCancelled',
  'taskFailed',
  'webhookFailed',
  'deployComplete',
  'deployFailed',
  'deployCancelled',
  'upgradeComplete',
  'upgradeFailed',
  'upgradeCancelled',
  'worldUpgradeStart',
  'worldUpgradeComplete',
  'worldUpgradeFailed',
] as const

export const notificationTypeSchema = z.enum(NOTIFICATION_TYPES)

/** 展示分类：玩家动态 / 服务器健康 / 运维结果 */
export const notificationCategorySchema = z.enum(['player', 'health', 'ops'])

export const notificationSeveritySchema = z.enum(['critical', 'warning', 'info'])

export const notificationSchema = z.object({
  id: z.number(),
  instanceId: z.string().nullable(),
  category: notificationCategorySchema,
  type: notificationTypeSchema,
  severity: notificationSeveritySchema,
  title: z.string(),
  game: gameEventSchema.optional(),
  body: z.string().nullable(),
  groupKey: z.string(),
  /** 写入时定：true 才点铃铛/可 toast；普通记录安静留存 */
  remind: z.boolean(),
  /** 目录口径的「事故/告警跃迁」，与用户偏好无关（分诊「异常」视图按它筛，不按 remind） */
  anomaly: z.boolean(),
  correlationId: z.string().nullable(),
  actor: z.enum(['system', 'admin']),
  occurredAt: z.string(),
  createdAt: z.string(),
  readAt: z.string().nullable(),
})

export const notificationListSchema = z.object({
  items: z.array(notificationSchema),
  /** 当前筛选下的未读提醒数（铃铛口径：remind = 1） */
  unreadCount: z.number(),
  /** 当前筛选下全部未读事实数（含普通记录）：「标记筛选为已读」的可用性口径 */
  unreadRecords: z.number(),
  /** 当前服务器范围内，跨视图的未读提醒数。 */
  unreadGame: z.number().optional(),
  unreadAnomaly: z.number().optional(),
  hasMore: z.boolean(),
})

/** GET /notifications 查询：游标取上一页最后一条的 id，翻页期间新写入不挤走已看内容 */
export const NOTIFICATION_VIEWS = ['anomaly', 'game', 'game-unread', 'all'] as const
export const notificationViewSchema = z.enum(NOTIFICATION_VIEWS)

export const notificationsQuerySchema = z.object({
  limit: z.string().optional(),
  beforeId: z.string().optional(),
  instanceId: z.string().optional(),
  /** 未指定视图时包含所有记录。 */
  view: notificationViewSchema.optional(),
})

export const notificationsReadBodySchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(200),
})

/** 批量标读按水位：只影响 beforeId 之前（含）的条目，重试不波及新写入 */
export const notificationsReadAllBodySchema = z.object({
  beforeId: z.number().int().positive(),
  instanceId: z.string().optional(),
  view: notificationViewSchema.optional(),
})

/** 撤销一次批量标读：只回滚该批次令牌自己标读的行 */
export const notificationsUndoReadBodySchema = z.object({
  batch: z.string().min(1).max(64),
})

/** 收件箱变化信号：不带正文/计数，只告诉客户端去重取 REST。`reason=read` 时没有新事实 */
export const wsNotificationsChangedPayloadSchema = z.object({
  reason: z.enum(['new', 'read']),
})

export type NotificationTypeId = (typeof NOTIFICATION_TYPES)[number]
export type NotificationView = (typeof NOTIFICATION_VIEWS)[number]
export type NotificationItem = z.infer<typeof notificationSchema>
export type NotificationList = z.infer<typeof notificationListSchema>
export type NotificationsQuery = z.infer<typeof notificationsQuerySchema>
export type WsNotificationsChangedPayload = z.infer<typeof wsNotificationsChangedPayloadSchema>
