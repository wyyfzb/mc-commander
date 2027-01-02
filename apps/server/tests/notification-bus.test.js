import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * 通知总线：事件 → 事实落库、同事实去重、告警跃迁、失效信号合并。
 * 真实 SQLite + 真 EventEmitter；不 mock 目录与模型。
 */
const TEST_DIR = path.join(os.tmpdir(), `mcs-notification-bus-${process.pid}-${Date.now()}`);
let db;

beforeAll(() => {
  fs.mkdirSync(TEST_DIR, { recursive: true });
  db = new Database(path.join(TEST_DIR, 'test.db'));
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

const { setupNotificationBus, DEDUPE_WINDOW_MS } = await import(
  '../src/services/notification-bus.js'
);

class FakeManager extends EventEmitter {
  constructor() {
    super();
    this.instances = new Map([['s1', { id: 's1', name: '生存服' }]]);
  }
  getInstance(id) {
    return this.instances.get(id);
  }
}

let manager;
let bus;
let changed;
let prefs;

beforeEach(() => {
  db.prepare('DELETE FROM notifications').run();
  manager = new FakeManager();
  changed = vi.fn();
  prefs = {};
  bus = setupNotificationBus({
    serverManager: manager,
    onChanged: changed,
    getPreferences: () => prefs,
  });
});

const flushImmediate = () => new Promise((resolve) => setImmediate(resolve));

function rows() {
  return db.prepare('SELECT * FROM notifications ORDER BY id').all();
}

describe('事件落库与去重', () => {
  it('玩家加入写一条事实，字段按目录补齐', async () => {
    manager.emit('instance:playerJoin', { instanceId: 's1', name: 'Steve' });
    await flushImmediate();
    const [row] = rows();
    expect(row).toMatchObject({
      instance_id: 's1',
      category: 'player',
      type: 'join',
      severity: 'info',
      title: 'Steve 加入了游戏',
      remind: 0,
      group_key: 's1:player',
    });
    expect(changed).toHaveBeenCalledTimes(1);
    // 有新事实 → reason=new（读状态变化才会是 read，客户端据它决定是否补播提醒）
    expect(changed).toHaveBeenCalledWith('new');
  });

  it('同文聊天和短时重连保留每一次，首次同步名单不冒充进服', () => {
    const player = { instanceId: 's1', name: 'Steve' };
    manager.emit('instance:playerJoin', { ...player, source: 'sample' });
    for (let i = 0; i < 2; i++) {
      manager.emit('instance:playerJoin', player);
      manager.emit('instance:playerChat', { ...player, message: '早安' });
      manager.emit('instance:playerLeave', player);
    }
    expect(rows().map((r) => r.type)).toEqual(['join', 'chat', 'leave', 'join', 'chat', 'leave']);
  });

  it('超出窗口后同一文案可再次入队（真实重复不是同一次事实）', () => {
    vi.useFakeTimers();
    try {
      manager.emit('instance:status', { instanceId: 's1', event: 'save' });
      manager.emit('instance:status', { instanceId: 's1', event: 'save' });
      expect(rows()).toHaveLength(1);

      vi.advanceTimersByTime(DEDUPE_WINDOW_MS + 1);
      manager.emit('instance:status', { instanceId: 's1', event: 'save' });
      expect(rows()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('状态快照与 started/unknown 不落库', () => {
    manager.emit('instance:status', { instanceId: 's1', status: 'ready', isRunning: true });
    manager.emit('instance:status', {
      instanceId: 's1',
      event: 'started',
      startupState: 'unknown',
    });
    expect(rows()).toHaveLength(0);
  });

  it('采样差额和天气变化按订阅各入库一次，首次天气基线不播报', () => {
    prefs = {
      notificationPreferences: {
        level: 'faults-only',
        scope: 's1',
        gameEvents: ['death', 'weatherChange'],
      },
    };
    const sample = { instanceId: 's1', source: 'sample' };
    manager.emit('instance:weatherUpdate', { ...sample, weather: 'rain', baseline: true });
    manager.emit('instance:playerDeath', { ...sample, name: 'Steve', count: 2 });
    manager.emit('instance:weatherUpdate', { ...sample, weather: 'clear' });
    expect(rows().map((r) => [r.title, JSON.parse(r.game_event), r.remind])).toEqual([
      [
        'Steve 的在线统计新增 2 次死亡（具体时间未知）',
        { type: 'death', source: 'sample', name: 'Steve', count: 2 },
        1,
      ],
      ['天气变为晴天', { type: 'weatherChange', source: 'sample', weather: 'clear' }, 1],
    ]);
  });

  it('团灭事件逐人一条', () => {
    for (const name of ['Steve', 'Alex']) {
      manager.emit('instance:playerDeath', { instanceId: 's1', name });
    }
    expect(rows().map((row) => JSON.parse(row.game_event).name)).toEqual(['Steve', 'Alex']);
  });

  it('关键失败事实点铃铛（remind=1）', () => {
    manager.emit('instance:backupFailed', { instanceId: 's1' });
    expect(rows()[0]).toMatchObject({ type: 'backupFailed', remind: 1 });
  });

  it('未知事件不产生事实', () => {
    manager.emit('instance:backupProgress', { instanceId: 's1', percent: 40 });
    expect(rows()).toHaveLength(0);
  });

  it('范围指向已删除的服务器时按「所有服务器」处理，不永久抑制提醒', async () => {
    prefs = {
      notificationPreferences: {
        level: 'faults-and-alerts',
        scope: 'deleted-server',
        gameEvents: [],
      },
    };
    manager.emit('instance:backupFailed', { instanceId: 's1' });
    await flushImmediate();
    expect(rows()[0]).toMatchObject({ type: 'backupFailed', remind: 1 });
  });

  it('主机关联提醒不受服务器范围限制', async () => {
    prefs = {
      notificationPreferences: {
        level: 'faults-and-alerts',
        scope: 's1',
        gameEvents: [],
      },
    };
    manager.instances.set('s2', { id: 's2', name: '另一台' });
    manager.emit('instance:backupFailed', { instanceId: 's2' });
    await flushImmediate();
    expect(rows().find((row) => row.instance_id === 's2')?.remind).toBe(0);
  });

  it('服务器重启后告警基线重置：同样的低 TPS 再次入库', () => {
    vi.useFakeTimers();
    try {
      manager.emit('instance:performanceUpdate', { instanceId: 's1', tps: 10 });
      vi.advanceTimersByTime(DEDUPE_WINDOW_MS + 1);
      manager.emit('instance:status', {
        instanceId: 's1',
        event: 'started',
        startupState: 'ready',
      });
      vi.advanceTimersByTime(DEDUPE_WINDOW_MS + 1);
      manager.emit('instance:performanceUpdate', { instanceId: 's1', tps: 10 });
      expect(rows().filter((row) => row.type === 'lowTps')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('偏好策略（写入时落 remind，anomaly 口径不变）', () => {
  it('record-only：故障也只记录，但 anomaly 仍为事故', () => {
    prefs = {
      notificationPreferences: {
        level: 'record-only',
        scope: null,
        gameEvents: [],
      },
    };
    manager.emit('instance:backupFailed', { instanceId: 's1' });
    expect(rows()[0]).toMatchObject({ remind: 0, anomaly: 1 });
  });

  it('faults-only：告警跃迁不提醒，critical 仍提醒', () => {
    prefs = {
      notificationPreferences: {
        level: 'faults-only',
        scope: null,
        gameEvents: [],
      },
    };
    manager.emit('instance:performanceUpdate', { instanceId: 's1', tps: 12, cpu: 10 });
    manager.emit('instance:backupFailed', { instanceId: 's1' });
    const all = rows();
    expect(all.find((r) => r.type === 'lowTps')).toMatchObject({ remind: 0, anomaly: 1 });
    expect(all.find((r) => r.type === 'backupFailed')).toMatchObject({ remind: 1 });
  });

  it('scope：范围外实例不提醒，主机级事实不受实例范围影响', () => {
    prefs = {
      notificationPreferences: {
        level: 'faults-and-alerts',
        scope: 's1',
        gameEvents: [],
      },
    };
    manager.emit('instance:backupFailed', { instanceId: 's1' });
    manager.emit('instance:backupFailed', { instanceId: 's2' });
    bus.observeHostStats({
      memoryPercent: 85,
      diskUsage: { primary: { percent: 50 } },
      memoryAlert: { warningPercent: 80 },
      diskAlert: { warningPercent: 85, errorPercent: 92 },
    });
    const all = rows();
    expect(all.find((r) => r.instance_id === 's2').remind).toBe(0);
    expect(all.find((r) => r.instance_id === 's1').remind).toBe(1);
    expect(all.find((r) => r.type === 'highMemory').remind).toBe(1);
  });

  it('选择游戏动态：玩家上下线显式点铃铛', () => {
    prefs = {
      notificationPreferences: {
        level: 'faults-and-alerts',
        scope: null,
        gameEvents: ['join', 'leave'],
      },
    };
    manager.emit('instance:playerJoin', { instanceId: 's1', name: 'Steve' });
    manager.emit('instance:playerChat', { instanceId: 's1', name: 'Steve', message: 'hi' });
    const all = rows();
    expect(all.find((r) => r.type === 'join').remind).toBe(1);
    expect(all.find((r) => r.type === 'chat').remind).toBe(0);
  });

  it('偏好读取失败按默认策略写入，不吞事实', () => {
    bus = setupNotificationBus({
      serverManager: manager,
      onChanged: changed,
      getPreferences: () => {
        throw new Error('db down');
      },
    });
    manager.emit('instance:backupFailed', { instanceId: 's1' });
    expect(rows()[0]).toMatchObject({ type: 'backupFailed', remind: 1 });
  });
});

describe('告警状态机（无浏览器也产生事实）', () => {
  it('同一档位只写一次，恢复写一条不点铃铛', () => {
    manager.emit('instance:performanceUpdate', { instanceId: 's1', tps: 12, cpu: 10 });
    manager.emit('instance:performanceUpdate', { instanceId: 's1', tps: 12, cpu: 10 });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ type: 'lowTps', remind: 1 });

    manager.emit('instance:performanceUpdate', { instanceId: 's1', tps: 20, cpu: 10 });
    const all = rows();
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ type: 'lowTps', remind: 0 });
  });

  it('主机读数由常驻采样喂入：内存/磁盘跃迁各成事实，恢复也留记录不点铃铛', () => {
    const stats = (memoryPercent, diskPercent) => ({
      memoryPercent,
      diskUsage: { primary: { percent: diskPercent } },
      memoryAlert: { warningPercent: 80 },
      diskAlert: { warningPercent: 85, errorPercent: 92 },
    });
    bus.observeHostStats(stats(85, 70));
    bus.observeHostStats(stats(85, 70));
    bus.observeHostStats(stats(70, 86));
    bus.observeHostStats(stats(70, 95));

    const rowsNow = rows();
    expect(rowsNow.map((r) => r.type)).toEqual([
      'highMemory',
      'highMemory',
      'highDisk',
      'criticalDisk',
    ]);
    // 第二条是内存恢复（remind=0），磁盘升档只有 critical 一条
    expect(rowsNow.map((r) => r.remind)).toEqual([1, 0, 1, 1]);
    expect(rowsNow.every((r) => r.group_key.startsWith('host:'))).toBe(true);
  });
});

describe('失效信号', () => {
  it('同一 tick 多次写入只发一次', async () => {
    manager.emit('instance:playerJoin', { instanceId: 's1', name: 'Steve' });
    manager.emit('instance:playerJoin', { instanceId: 's1', name: 'Alex' });
    await flushImmediate();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('没有写入就不发信号', async () => {
    manager.emit('instance:status', { instanceId: 's1', status: 'ready' });
    await flushImmediate();
    expect(changed).not.toHaveBeenCalled();
  });
});
