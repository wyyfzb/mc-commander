import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import { initDatabase } from '../src/db/index.js';
import { NotificationModel } from '../src/db/index.js';
import {
  createNotificationRoutes,
  setNotificationInboxChangeNotifier,
} from '../src/routes/notifications.js';

/**
 * 收件箱 REST 行为（真实 express + SQLite）。
 * 角色门（admin-only）由 readonly-role-guard 的全路由枚举承担；这里锁定读取/标读语义。
 */
let app;
let db;

beforeAll(() => {
  db = initDatabase();
  app = express();
  app.use(express.json());
  app.use('/api/v1', createNotificationRoutes());
});

afterAll(() => {
  db.close();
});

function seed(overrides = {}) {
  return NotificationModel.create({
    instanceId: 's1',
    category: 'player',
    type: 'join',
    severity: 'info',
    title: `玩家${Math.random().toString(36).slice(2, 6)} 加入了游戏`,
    body: null,
    groupKey: 's1:player',
    remind: false,
    anomaly: false,
    actor: 'system',
    occurredAt: '2026-12-01 00:00:00',
    ...overrides,
  });
}

describe('GET /api/v1/notifications', () => {
  it('倒序返回并附带未读提醒数；普通记录不计入', async () => {
    db.prepare('DELETE FROM notifications').run();
    seed();
    seed({ remind: true, type: 'backupFailed', category: 'ops', title: '备份失败' });

    const res = await request(app).get('/api/v1/notifications');
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(2);
    expect(res.body.data.items[0].title).toBe('备份失败');
    expect(res.body.data.unreadCount).toBe(1);
    // 普通未读记录也要计入可标读口径（铃铛只计 reminds）
    expect(res.body.data.unreadRecords).toBe(2);
    expect(res.body.data.hasMore).toBe(false);
  });

  it('limit 截断并给出 hasMore；beforeId 游标翻页不重叠', async () => {
    db.prepare('DELETE FROM notifications').run();
    const ids = [seed(), seed(), seed()];

    const first = await request(app).get('/api/v1/notifications?limit=2');
    expect(first.body.data.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
    expect(first.body.data.hasMore).toBe(true);

    const next = await request(app).get(
      `/api/v1/notifications?limit=2&beforeId=${first.body.data.items[1].id}`,
    );
    expect(next.body.data.items.map((i) => i.id)).toEqual([ids[0]]);
    expect(next.body.data.hasMore).toBe(false);
  });

  it('instanceId 过滤只返回该实例', async () => {
    db.prepare('DELETE FROM notifications').run();
    seed();
    seed({ instanceId: 's2', groupKey: 's2:player' });

    const res = await request(app).get('/api/v1/notifications?instanceId=s2');
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0].instanceId).toBe('s2');
  });

  it('游戏动态按服务器过滤，计数和已读不影响故障及其他服', async () => {
    db.prepare('DELETE FROM notifications').run();
    const game = { type: 'join', source: 'log', name: 'Steve' };
    const fault = seed({ type: 'serverCrash', anomaly: true, remind: true });
    const away = seed({ game, instanceId: 's2', remind: true });
    const row = seed({ game, remind: true });
    const res = await request(app).get('/api/v1/notifications?view=game&instanceId=s1');
    expect(res.body.data).toMatchObject({
      items: [{ id: row, game }],
      unreadCount: 1,
      unreadRecords: 1,
    });
    await request(app)
      .post('/api/v1/notifications/read-all')
      .send({ view: 'game', instanceId: 's1', beforeId: row });
    expect([fault, away, row].map((id) => NotificationModel.findById(id).readAt === null)).toEqual([
      true,
      true,
      false,
    ]);
  });

  it('未读游戏提醒在分页前筛选，标读只影响本服的提醒', async () => {
    db.prepare('DELETE FROM notifications').run();
    const game = { type: 'join', source: 'log', name: 'Steve' };
    const quiet = seed({ game });
    const other = seed({ game, remind: true, instanceId: 's2' });
    const fault = seed({ type: 'serverCrash', anomaly: true, remind: true });
    const wanted = seed({ game, remind: true });
    const seen = seed({ game, remind: true });
    NotificationModel.markRead([seen]);
    for (let i = 0; i < 51; i++) seed({ game });
    const res = await request(app).get('/api/v1/notifications?view=game-unread&instanceId=s1');
    expect(res.body.data).toMatchObject({
      items: [{ id: wanted }],
      unreadRecords: 1,
      hasMore: false,
    });
    await request(app)
      .post('/api/v1/notifications/read-all')
      .send({ view: 'game-unread', instanceId: 's1', beforeId: wanted });
    expect(
      [quiet, other, fault, wanted].map((id) => NotificationModel.findById(id).readAt === null),
    ).toEqual([true, true, true, false]);
  });

  it('view=anomaly 只返回目录口径的事故/告警，普通记录不出现', async () => {
    db.prepare('DELETE FROM notifications').run();
    seed({ anomaly: false, remind: true });
    seed({ anomaly: true, remind: false, type: 'lowTps', title: 'TPS 过低: 8.0' });

    const anomaly = await request(app).get('/api/v1/notifications?view=anomaly');
    expect(anomaly.body.data.items).toHaveLength(1);
    expect(anomaly.body.data.items[0].type).toBe('lowTps');
    expect(anomaly.body.data.items[0].anomaly).toBe(true);

    const all = await request(app).get('/api/v1/notifications?view=all');
    expect(all.body.data.items).toHaveLength(2);
  });
});

describe('POST 标读', () => {
  it('标读成功后广播失效信号（另一浏览器据此收敛徽标）', async () => {
    db.prepare('DELETE FROM notifications').run();
    const id = seed({ remind: true });
    const changed = [];
    setNotificationInboxChangeNotifier(() => changed.push(1));
    try {
      await request(app)
        .post('/api/v1/notifications/read')
        .send({ ids: [id] });
      expect(changed).toEqual([1]);

      // 重复标读不产生更新 → 也不再广播
      await request(app)
        .post('/api/v1/notifications/read')
        .send({ ids: [id] });
      expect(changed).toEqual([1]);
    } finally {
      setNotificationInboxChangeNotifier(() => {});
    }
  });

  it('按 id 标读：更新计数并反映到 unreadCount', async () => {
    db.prepare('DELETE FROM notifications').run();
    const a = seed({ remind: true });
    seed({ remind: true });

    const res = await request(app)
      .post('/api/v1/notifications/read')
      .send({ ids: [a] });
    expect(res.status).toBe(200);
    expect(res.body.data.updated).toBe(1);

    const list = await request(app).get('/api/v1/notifications');
    expect(list.body.data.unreadCount).toBe(1);
  });

  it('非法 ids 被契约拦下（400）', async () => {
    const res = await request(app).post('/api/v1/notifications/read').send({ ids: [] });
    expect(res.status).toBe(400);
  });

  it('按水位标读：重试幂等，不波及水位之后的新条目', async () => {
    db.prepare('DELETE FROM notifications').run();
    seed({ remind: true });
    const water = seed({ remind: true });
    const after = seed({ remind: true });

    const first = await request(app)
      .post('/api/v1/notifications/read-all')
      .send({ beforeId: water });
    expect(first.status).toBe(200);
    expect(first.body.data.updated).toBeGreaterThanOrEqual(2);

    const retry = await request(app)
      .post('/api/v1/notifications/read-all')
      .send({ beforeId: water });
    expect(retry.body.data.updated).toBe(0);
    expect(NotificationModel.findById(after).readAt).toBeNull();

    // 撤销凭据是批次令牌，不是客户端可推算的时间戳
    expect(first.body.data.batch).toEqual(expect.any(String));
    expect(first.body.data.batch.length).toBeGreaterThan(0);
  });

  it('撤销批量标读：按批次令牌只回滚该次标读，恢复未读并广播读状态', async () => {
    db.prepare('DELETE FROM notifications').run();
    const a = seed({ remind: true, anomaly: true });
    const b = seed({ remind: true, anomaly: true });
    const changed = [];
    setNotificationInboxChangeNotifier((reason) => changed.push(reason));
    try {
      const marked = await request(app)
        .post('/api/v1/notifications/read-all')
        .send({ beforeId: b });
      expect(marked.body.data.updated).toBe(2);

      const undone = await request(app)
        .post('/api/v1/notifications/read-all/undo')
        .send({ batch: marked.body.data.batch });
      expect(undone.status).toBe(200);
      expect(undone.body.data.updated).toBe(2);
      expect(NotificationModel.findById(a).readAt).toBeNull();
      expect(NotificationModel.findById(b).readAt).toBeNull();
      expect(changed).toEqual(['read', 'read']);

      // 同一令牌重复撤销没有可恢复行
      const again = await request(app)
        .post('/api/v1/notifications/read-all/undo')
        .send({ batch: marked.body.data.batch });
      expect(again.body.data.updated).toBe(0);
    } finally {
      setNotificationInboxChangeNotifier(() => {});
    }
  });
});
