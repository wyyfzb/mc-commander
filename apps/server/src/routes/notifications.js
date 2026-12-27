/**
 * 通知收件箱（admin-only：聚合层默认拒绝，只读角色拿不到正文/计数）。
 *
 * 一行一条事实，分页用 id 游标而不是页码：翻页期间新写入不会把已看到的内容挤到下一页。
 * 标读只改 read_at，事实字段不可变；批量标读按水位，重试不波及水位之后的新条目。
 */
import { Router } from 'express';
import {
  notificationListSchema,
  notificationsReadBodySchema,
  notificationsReadAllBodySchema,
  notificationsUndoReadBodySchema,
} from '@mc-commander/schemas';
import { validateBody, validatedSuccess } from '../middleware/validate.js';
import { success } from '../utils/response.js';
import { NotificationModel } from '../db/index.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/**
 * 标读也要广播失效：另一个浏览器/标签页的徽标与列表靠它收敛（读状态同样属于收件箱变化）。
 * `reason='read'` 表示没有新事实——订阅方据此只重取列表，不补播提醒。
 * WS setup 晚于路由装配，故由 index.js 在 websocket 就绪后注入。
 */
let onInboxChanged = () => {};

export function setNotificationInboxChangeNotifier(fn) {
  onInboxChanged = typeof fn === 'function' ? fn : () => {};
}

function positiveInt(value) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function inboxFilters({ instanceId, view }) {
  return {
    instanceId: typeof instanceId === 'string' ? instanceId : null,
    anomalyOnly: view === 'anomaly',
    gameOnly: view === 'game' || view === 'game-unread',
    unreadOnly: view === 'game-unread',
    remindOnly: view === 'game-unread',
  };
}

export function createNotificationRoutes() {
  const router = Router();

  router.get('/notifications', (req, res) => {
    const limit = Math.min(positiveInt(req.query.limit) ?? DEFAULT_LIMIT, MAX_LIMIT);
    const beforeId = positiveInt(req.query.beforeId);
    const filters = inboxFilters(req.query);
    const { instanceId } = filters;

    // 多取一条判是否还有下一页，不额外 COUNT
    const rows = NotificationModel.findAll({
      limit: limit + 1,
      beforeId,
      ...filters,
    });
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;

    res.json(
      validatedSuccess(notificationListSchema, {
        items,
        unreadCount: NotificationModel.countUnread({ ...filters, remindOnly: true }),
        unreadGame: NotificationModel.countUnread({ instanceId, gameOnly: true }),
        unreadAnomaly: NotificationModel.countUnread({ instanceId, anomalyOnly: true }),
        unreadRecords: NotificationModel.countUnread(filters),
        hasMore,
      }),
    );
  });

  router.post('/notifications/read', validateBody(notificationsReadBodySchema), (req, res) => {
    const updated = NotificationModel.markRead(req.body.ids);
    if (updated > 0) onInboxChanged('read');
    res.json(success({ updated }));
  });

  router.post(
    '/notifications/read-all',
    validateBody(notificationsReadAllBodySchema),
    (req, res) => {
      const { updated, batch } = NotificationModel.markReadBefore(
        req.body.beforeId,
        inboxFilters(req.body),
      );
      if (updated > 0) onInboxChanged('read');
      res.json(success({ updated, batch }));
    },
  );

  router.post(
    '/notifications/read-all/undo',
    validateBody(notificationsUndoReadBodySchema),
    (req, res) => {
      const updated = NotificationModel.markUnreadBatch(req.body.batch);
      if (updated > 0) onInboxChanged('read');
      res.json(success({ updated }));
    },
  );

  return router;
}
