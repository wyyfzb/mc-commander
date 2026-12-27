import { randomUUID } from 'node:crypto';
import { getDb } from './database.js';
import { toIsoUtc, toDbUtcString } from '../utils/db-time.js';

/**
 * NotificationModel —— 收件箱事实表（一行一条事实，展示分组在查询层做）
 *
 * 与 `notification_events` 分工：后者只服务 WS 断线补齐（实例游标），本表是
 * 用户可见的收件箱，由服务端在事实发生时写入，不依赖浏览器在线。
 *
 * `remind` 在写入时定：只有它为 1 且未读的条目进铃铛计数；普通记录安静留存。
 * `read_at` 只随标读更新，事实字段（title/body/severity 等）不可变。
 */
export class NotificationModel {
  /** 入队一条事实；返回插入行的 id */
  static create(fact) {
    const db = getDb();
    const result = db
      .prepare(`
      INSERT INTO notifications (
        instance_id, category, type, severity, title, body, group_key,
        remind, anomaly, correlation_id, actor, occurred_at, game_event
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
      .run(
        fact.instanceId ?? null,
        fact.category,
        fact.type,
        fact.severity,
        fact.title,
        fact.body ?? null,
        fact.groupKey,
        fact.remind ? 1 : 0,
        fact.anomaly ? 1 : 0,
        fact.correlationId ?? null,
        fact.actor ?? 'system',
        fact.occurredAt ?? toDbUtcString(Date.now()),
        fact.game ? JSON.stringify(fact.game) : null,
      );
    return Number(result.lastInsertRowid);
  }

  static findById(id) {
    const db = getDb();
    const row = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
    return row ? this._toCamel(row) : null;
  }

  /**
   * 倒序分页。`beforeId` 用作游标（上一页最后一条的 id），翻页期间新写入不挤走
   * 已看到的内容；`instanceId` 为过滤项，不传即全局；`anomalyOnly` 只取事故/告警跃迁。
   */
  static findAll({
    limit = 50,
    beforeId = null,
    instanceId = null,
    unreadOnly = false,
    remindOnly = false,
    gameOnly = false,
    anomalyOnly = false,
  } = {}) {
    const db = getDb();
    const where = [];
    const params = [];
    if (beforeId != null) {
      where.push('id < ?');
      params.push(beforeId);
    }
    if (instanceId != null) {
      where.push('instance_id = ?');
      params.push(instanceId);
    }
    if (anomalyOnly) where.push('anomaly = 1');
    if (gameOnly) where.push('game_event IS NOT NULL');
    if (unreadOnly) where.push('read_at IS NULL');
    if (remindOnly) where.push('remind = 1');
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM notifications ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit);
    return rows.map((row) => this._toCamel(row));
  }

  /**
   * 未读数。`remindOnly` 只计会点铃铛的条目（铃铛徽标口径），否则计全部未读事实
   * （「标记筛选为已读」的可用性口径——普通记录也能被标读）。
   */
  static countUnread({
    instanceId = null,
    gameOnly = false,
    anomalyOnly = false,
    remindOnly = true,
  } = {}) {
    const db = getDb();
    const where = ['read_at IS NULL'];
    const params = [];
    if (remindOnly) where.push('remind = 1');
    if (instanceId != null) {
      where.push('instance_id = ?');
      params.push(instanceId);
    }
    if (anomalyOnly) where.push('anomaly = 1');
    if (gameOnly) where.push('game_event IS NOT NULL');
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM notifications WHERE ${where.join(' AND ')}`)
      .get(...params);
    return row ? Number(row.n) : 0;
  }

  /** 按 id 标读；返回实际更新条数（重复标读为 0） */
  static markRead(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    const db = getDb();
    const placeholders = ids.map(() => '?').join(',');
    const result = db
      .prepare(
        `UPDATE notifications SET read_at = CURRENT_TIMESTAMP
         WHERE read_at IS NULL AND id IN (${placeholders})`,
      )
      .run(...ids);
    return result.changes;
  }

  /**
   * 标读「截至某一水位」之前的条目，可选按服务器/视图过滤。
   * 水位由调用方在用户确认时读取并锁定：重试不会把水位之后新写入的条目一并标掉。
   * 每次批量标读生成唯一 `batch` 令牌，撤销按它精确回滚——不凭时间戳猜批次，
   * 同一秒内的单独标读或后续批次都不会被误恢复。
   */
  static markReadBefore(
    beforeId,
    { instanceId = null, gameOnly = false, anomalyOnly = false, remindOnly = false } = {},
  ) {
    const db = getDb();
    const readAt = db.prepare('SELECT CURRENT_TIMESTAMP AS t').get().t;
    const batch = randomUUID();
    const where = ['read_at IS NULL', 'id <= ?'];
    const params = [readAt, batch, beforeId];
    if (remindOnly) where.push('remind = 1');
    if (instanceId != null) {
      where.push('instance_id = ?');
      params.push(instanceId);
    }
    if (anomalyOnly) where.push('anomaly = 1');
    if (gameOnly) where.push('game_event IS NOT NULL');
    const result = db
      .prepare(`UPDATE notifications SET read_at = ?, read_batch = ? WHERE ${where.join(' AND ')}`)
      .run(...params);
    return { updated: result.changes, batch };
  }

  /**
   * 撤销一次批量标读：只把这一批次（batch 令牌）恢复未读。
   * 令牌由标读写入时生成，不能用客户端当前时间或时间戳比较——库内时间只有秒级精度，
   * 同一秒内的单独标读与后续批次无法区分。
   */
  static markUnreadBatch(batch) {
    if (!batch) return 0;
    const db = getDb();
    const result = db
      .prepare(
        'UPDATE notifications SET read_at = NULL, read_batch = NULL WHERE read_batch = ? AND read_at IS NOT NULL',
      )
      .run(batch);
    return result.changes;
  }

  /** 分批清理超龄行；cutoff 与 created_at 同为 naive UTC 串，避免同日误删 */
  static prune(days = 30, now = Date.now()) {
    const db = getDb();
    const cutoff = toDbUtcString(now - days * 86_400_000);
    const result = db.prepare('DELETE FROM notifications WHERE created_at < ?').run(cutoff);
    return result.changes;
  }

  static _toCamel(row) {
    return {
      id: Number(row.id),
      instanceId: row.instance_id,
      category: row.category,
      type: row.type,
      severity: row.severity,
      title: row.title,
      ...(row.game_event ? { game: JSON.parse(row.game_event) } : {}),
      body: row.body,
      groupKey: row.group_key,
      remind: row.remind === 1,
      anomaly: row.anomaly === 1,
      correlationId: row.correlation_id,
      actor: row.actor,
      occurredAt: toIsoUtc(row.occurred_at),
      createdAt: toIsoUtc(row.created_at),
      readAt: toIsoUtc(row.read_at),
    };
  }
}

export default { NotificationModel };
