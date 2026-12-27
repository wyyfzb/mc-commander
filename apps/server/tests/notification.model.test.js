import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * NotificationModel 持久层行为（真实 SQLite）。
 * 覆盖：入队往返 / id 游标分页 / 未读数只计提醒 / 标读幂等 / 水位标读不越界 /
 * 保留期清理（相对当前时间构造，避免写死日期随时间变成超龄）。
 */
const TEST_DIR = path.join(os.tmpdir(), `mcs-notification-model-${process.pid}-${Date.now()}`);
let db;

beforeAll(() => {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  db = new Database(path.join(TEST_DIR, 'test.db'));
  db.pragma('journal_mode = WAL');
  // 与 database.js 的 notifications 表结构一致
  db.exec(`
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT,
      category TEXT NOT NULL,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      group_key TEXT NOT NULL,
      remind INTEGER NOT NULL,
      anomaly INTEGER NOT NULL DEFAULT 0,
      correlation_id TEXT,
      game_event TEXT,
      actor TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      read_at TEXT,
      read_batch TEXT
    )
  `);
});

afterAll(() => {
  db.close();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

vi.mock('../src/db/database.js', () => ({
  getDb: () => db,
}));

const { NotificationModel } = await import('../src/db/notification.model.js');
const { toDbUtcString } = await import('../src/utils/db-time.js');

let seq = 0;
function fact(overrides = {}) {
  seq += 1;
  return {
    instanceId: 's1',
    category: 'player',
    type: 'join',
    severity: 'info',
    title: `玩家${seq} 加入了游戏`,
    body: null,
    groupKey: 's1:player',
    remind: false,
    anomaly: false,
    actor: 'system',
    occurredAt: toDbUtcString(Date.now() - 1_000),
    ...overrides,
  };
}

describe('NotificationModel.create / findById', () => {
  it('入队后可回读，字段按 camelCase 返回且时间为 ISO', () => {
    const id = NotificationModel.create(fact({ body: '详情', remind: true }));
    const row = NotificationModel.findById(id);
    expect(row.instanceId).toBe('s1');
    expect(row.type).toBe('join');
    expect(row.title).toContain('加入了游戏');
    expect(row.body).toBe('详情');
    expect(row.remind).toBe(true);
    expect(row.anomaly).toBe(false);
    expect(row.actor).toBe('system');
    expect(row.readAt).toBeNull();
    expect(row.occurredAt).toMatch(/Z$/);
  });

  it('未知 id 返回 null', () => {
    expect(NotificationModel.findById(999_999)).toBeNull();
  });
});

describe('NotificationModel.findAll', () => {
  it('倒序返回，beforeId 游标翻页不重叠', () => {
    const ids = [1, 2, 3].map(() => NotificationModel.create(fact()));
    const first = NotificationModel.findAll({ limit: 2 });
    expect(first.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    const next = NotificationModel.findAll({ limit: 2, beforeId: first[1].id });
    // 库里有前序用例写入的行，故只断言「都在游标之前且不含已看过的」
    expect(next.length).toBeGreaterThan(0);
    expect(next.every((r) => r.id < first[1].id)).toBe(true);
    expect(next.some((r) => r.id === ids[0])).toBe(true);
    expect(next.some((r) => first.some((f) => f.id === r.id))).toBe(false);
  });

  it('instanceId 过滤只返回该实例；unreadOnly 只返回未读', () => {
    const other = NotificationModel.create(fact({ instanceId: 's2', groupKey: 's2:player' }));
    const s2Rows = NotificationModel.findAll({ instanceId: 's2' });
    expect(s2Rows.map((r) => r.id)).toContain(other);

    const readId = NotificationModel.create(fact());
    NotificationModel.markRead([readId]);
    const unread = NotificationModel.findAll({ unreadOnly: true });
    expect(unread.some((r) => r.id === readId)).toBe(false);
  });
});

describe('NotificationModel 未读数与标读', () => {
  it('countUnread 只计 remind=1 且未读', () => {
    const before = NotificationModel.countUnread();
    NotificationModel.create(fact({ remind: false }));
    expect(NotificationModel.countUnread()).toBe(before);
    NotificationModel.create(fact({ remind: true }));
    expect(NotificationModel.countUnread()).toBe(before + 1);
  });

  it('markRead 幂等：重复标读返回 0，不覆盖首次 read_at', () => {
    const id = NotificationModel.create(fact({ remind: true }));
    expect(NotificationModel.markRead([id])).toBe(1);
    const first = NotificationModel.findById(id).readAt;
    expect(NotificationModel.markRead([id])).toBe(0);
    expect(NotificationModel.findById(id).readAt).toBe(first);
  });

  it('markReadBefore 只标水位之前（含）且可选实例过滤', () => {
    const a = NotificationModel.create(fact({ remind: true }));
    const b = NotificationModel.create(fact({ remind: true }));
    const other = NotificationModel.create(fact({ instanceId: 's2', remind: true }));

    const { updated } = NotificationModel.markReadBefore(b, { instanceId: 's1' });
    expect(updated).toBeGreaterThanOrEqual(2);
    expect(NotificationModel.findById(a).readAt).not.toBeNull();
    expect(NotificationModel.findById(b).readAt).not.toBeNull();
    expect(NotificationModel.findById(other).readAt).toBeNull();
  });

  it('anomalyOnly 只标事故行：普通记录保持未读', () => {
    const normal = NotificationModel.create(fact({ remind: true, anomaly: false }));
    const incident = NotificationModel.create(fact({ remind: true, anomaly: true }));
    const { updated } = NotificationModel.markReadBefore(incident, { anomalyOnly: true });
    expect(updated).toBeGreaterThanOrEqual(1);
    expect(NotificationModel.findById(incident).readAt).not.toBeNull();
    expect(NotificationModel.findById(normal).readAt).toBeNull();
  });

  it('撤销按批次令牌回滚：同秒单独标读与后续批次都不被误恢复', () => {
    // 同一秒内先单独标读一条，再批量标读：时间戳完全相同，靠令牌才分得清批次
    const single = NotificationModel.create(fact({ remind: true }));
    NotificationModel.markRead([single]);
    const a = NotificationModel.create(fact({ remind: true }));
    const b = NotificationModel.create(fact({ remind: true }));
    const first = NotificationModel.markReadBefore(b);
    expect(first.updated).toBeGreaterThanOrEqual(2);
    expect(NotificationModel.findById(a).readAt).not.toBeNull();

    // 后续批次：撤销第一次不能波及它
    const later = NotificationModel.create(fact({ remind: true }));
    const second = NotificationModel.markReadBefore(later);

    const restored = NotificationModel.markUnreadBatch(first.batch);
    expect(restored).toBeGreaterThanOrEqual(2);
    expect(NotificationModel.findById(a).readAt).toBeNull();
    expect(NotificationModel.findById(b).readAt).toBeNull();
    expect(NotificationModel.findById(single).readAt).not.toBeNull();
    expect(NotificationModel.findById(later).readAt).not.toBeNull();

    // 第二次撤销只回滚自己的批次
    expect(NotificationModel.markUnreadBatch(second.batch)).toBeGreaterThanOrEqual(1);
    expect(NotificationModel.findById(later).readAt).toBeNull();
    expect(NotificationModel.findById(single).readAt).not.toBeNull();
  });

  it('countUnread 支持按当前筛选计数，并区分提醒与全部未读事实', () => {
    const baseUnread = NotificationModel.countUnread({ instanceId: 'filter-scope' });
    NotificationModel.create(fact({ instanceId: 'filter-scope', remind: false }));
    NotificationModel.create(fact({ instanceId: 'filter-scope', remind: true, anomaly: true }));
    NotificationModel.create(fact({ instanceId: 'other-scope', remind: true }));

    expect(NotificationModel.countUnread({ instanceId: 'filter-scope' })).toBe(baseUnread + 1);
    expect(NotificationModel.countUnread({ instanceId: 'filter-scope', remindOnly: false })).toBe(
      baseUnread + 2,
    );
    expect(
      NotificationModel.countUnread({
        instanceId: 'filter-scope',
        anomalyOnly: true,
      }),
    ).toBe(1);
  });
});

describe('NotificationModel.prune', () => {
  it('删除超龄行，保留近期行；cutoff 按 naive UTC 串比较', () => {
    const oldId = NotificationModel.create({
      ...fact(),
      occurredAt: toDbUtcString(Date.now() - 40 * 86_400_000),
    });
    db.prepare('UPDATE notifications SET created_at = ? WHERE id = ?').run(
      toDbUtcString(Date.now() - 40 * 86_400_000),
      oldId,
    );
    const freshId = NotificationModel.create(fact());

    const removed = NotificationModel.prune(30);
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(NotificationModel.findById(oldId)).toBeNull();
    expect(NotificationModel.findById(freshId)).not.toBeNull();
  });

  it('同一天但晚于 cutoff 的行保留（字符串比较口径回归）', () => {
    const cutoffMs = Date.now() - 30 * 86_400_000;
    const justAfter = NotificationModel.create(fact());
    db.prepare('UPDATE notifications SET created_at = ? WHERE id = ?').run(
      toDbUtcString(cutoffMs + 1_000),
      justAfter,
    );
    const justBefore = NotificationModel.create(fact());
    db.prepare('UPDATE notifications SET created_at = ? WHERE id = ?').run(
      toDbUtcString(cutoffMs - 1_000),
      justBefore,
    );

    NotificationModel.prune(30);
    expect(NotificationModel.findById(justAfter)).not.toBeNull();
    expect(NotificationModel.findById(justBefore)).toBeNull();
  });
});
