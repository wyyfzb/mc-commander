import { describe, it, expect } from 'vitest';
import { NOTIFICATION_TYPES as CONTRACT_TYPES } from '@mc-commander/schemas';
import {
  FACT_DEFS,
  NOTIFICATION_TYPES,
  alertFacts,
  buildFact,
  factsFromEvent,
  groupKeyFor,
} from '../src/services/notification-catalog.js';

describe('通知目录冻结', () => {
  it('游戏与运维事件和共享契约逐项一致，无多无少', () => {
    expect(NOTIFICATION_TYPES).toHaveLength(41);
    expect(new Set(NOTIFICATION_TYPES)).toEqual(new Set(CONTRACT_TYPES));
  });

  it('每类都声明分类/严重度/提醒策略/折叠组/生产者', () => {
    for (const type of NOTIFICATION_TYPES) {
      const def = FACT_DEFS[type];
      expect(['player', 'health', 'ops']).toContain(def.category);
      expect(['critical', 'warning', 'info']).toContain(def.severity);
      expect(['always', 'alert-transition', 'never']).toContain(def.remind);
      expect(def.group).toBeTruthy();
      expect(def.producer).toBeTruthy();
    }
  });

  it('故障类默认提醒、玩家动态与成功类只记录', () => {
    for (const type of [
      'serverCrash',
      'circuitBreaker',
      'criticalDisk',
      'backupFailed',
      'restoreFailed',
      'taskFailed',
      'webhookFailed',
      'deployFailed',
      'upgradeFailed',
      'worldUpgradeFailed',
    ]) {
      expect(FACT_DEFS[type].remind).toBe('always');
    }
    for (const type of ['join', 'leave', 'chat', 'death', 'save', 'backupComplete']) {
      expect(FACT_DEFS[type].remind).toBe('never');
    }
    for (const type of ['lowTps', 'highCpu', 'highMemory', 'highDisk']) {
      expect(FACT_DEFS[type].remind).toBe('alert-transition');
    }
  });
});

describe('factsFromEvent 正/反样本', () => {
  const ctx = { instanceId: 's1', instanceName: '生存服' };

  it('玩家加入/离开/聊天各生成一条，标题带玩家名', () => {
    expect(factsFromEvent('instance:playerJoin', { name: 'Steve' }, ctx)[0]).toMatchObject({
      type: 'join',
      instanceId: 's1',
      title: 'Steve 加入了游戏',
    });
    expect(factsFromEvent('instance:playerLeave', { name: 'Alex' }, ctx)[0].title).toBe(
      'Alex 离开了游戏',
    );
    expect(
      factsFromEvent('instance:playerChat', { name: 'Steve', message: 'hi' }, ctx)[0].title,
    ).toBe('Steve: hi');
  });

  it('实时死亡与存档补录明确区分，补录不猜发生时间', () => {
    const facts = [
      { name: 'Steve', cause: '被僵尸击杀' },
      { name: 'Alex', source: 'save', count: 2 },
    ].flatMap((data) => factsFromEvent('instance:playerDeath', data, ctx));
    expect(facts.map((f) => f.title)).toEqual([
      'Steve 被僵尸击杀',
      'Alex 的存档补录了 2 次死亡（具体时间未知）',
    ]);
  });

  it('在线核验只保留正整数差额，不展示死因、击杀者或具体时间', () => {
    const facts = [2, 0, -1, 1.5, undefined].flatMap((count) =>
      factsFromEvent(
        'instance:playerDeath',
        { name: 'Steve', source: 'sample', count, cause: '摔落', killer: 'Alex' },
        ctx,
      ),
    );
    expect(facts.map(({ game, title }) => ({ game, title }))).toEqual([
      {
        game: { type: 'death', source: 'sample', name: 'Steve', count: 2 },
        title: 'Steve 的在线统计新增 2 次死亡（具体时间未知）',
      },
    ]);
  });

  it('规则提醒保留游戏原键，跨版的死亡消息设置显示同一含义', () => {
    const keys = ['showDeathMessages', 'minecraft:show_death_messages'];
    expect(
      keys
        .map((key) => factsFromEvent('instance:gameruleChanged', { key, value: false }, ctx)[0])
        .map(({ game, title }) => [game.key, title]),
    ).toEqual(keys.map((key) => [key, '游戏规则「死亡消息」设为关闭']));
  });

  it('started 且 startupState=unknown 不伪造就绪；ready 才产生启动事实', () => {
    expect(
      factsFromEvent('instance:status', { event: 'started', startupState: 'unknown' }, ctx),
    ).toEqual([]);
    expect(
      factsFromEvent('instance:status', { event: 'started', startupState: 'starting' }, ctx)[0]
        .title,
    ).toBe('服务器正在启动');
    expect(factsFromEvent('instance:status', { event: 'ready' }, ctx)[0].title).toBe(
      '服务器已就绪',
    );
  });

  it('状态快照（无 event）不产生事实', () => {
    expect(factsFromEvent('instance:status', { status: 'ready', isRunning: true }, ctx)).toEqual(
      [],
    );
  });

  it('世界格式升级只认 started/finished/failed，progress 不入库', () => {
    expect(
      factsFromEvent('instance:worldUpgrade', { state: 'progress', progress: 0.4 }, ctx),
    ).toEqual([]);
    expect(factsFromEvent('instance:worldUpgrade', { state: 'failed' }, ctx)[0]).toMatchObject({
      type: 'worldUpgradeFailed',
      remind: true,
    });
  });

  it('备份/恢复取消直接取服务端 content（回滚失败明细不能被吞）', () => {
    expect(
      factsFromEvent(
        'instance:restoreCancelled',
        { content: '恢复已取消，但回滚失败，请人工检查' },
        ctx,
      )[0].title,
    ).toContain('回滚失败');
  });

  it('部署/升级终态各一条；进度不产生', () => {
    expect(factsFromEvent('deployProgress', { stage: 'downloading', percent: 40 }, ctx)).toEqual(
      [],
    );
    expect(
      factsFromEvent('deployProgress', { stage: 'complete', instanceId: 's1' }, ctx)[0].type,
    ).toBe('deployComplete');
    expect(factsFromEvent('deployProgress', { stage: 'error' }, ctx)[0]).toMatchObject({
      type: 'deployFailed',
      remind: true,
    });
    // 取消但收尾失败是事故，按失败档落库
    expect(
      factsFromEvent('deployProgress', { stage: 'cancelled', error: '实例目录未能删除' }, ctx)[0],
    ).toMatchObject({ type: 'deployFailed', remind: true });
    expect(
      factsFromEvent('deployProgress', { stage: 'cancelled', instanceName: 'Steve 服' }, ctx)[0],
    ).toMatchObject({ type: 'deployCancelled', remind: false });
    // rolled_back 是回滚中的进度档：最终 failed 才落一条事实，避免把在途文案记成终态
    expect(factsFromEvent('instance:upgradeProgress', { stage: 'rolled_back' }, ctx)).toEqual([]);
    expect(
      factsFromEvent(
        'instance:upgradeProgress',
        { stage: 'failed', detail: '升级失败并已回滚' },
        ctx,
      )[0],
    ).toMatchObject({ type: 'upgradeFailed', remind: true });
    expect(factsFromEvent('instance:upgradeProgress', { stage: 'completed' }, ctx)[0].remind).toBe(
      false,
    );
  });

  it('取消恢复但回滚失败按事故落库，不是普通「已取消」', () => {
    expect(
      factsFromEvent(
        'instance:restoreCancelled',
        { rollbackFailed: true, content: '恢复已取消，但原数据回滚失败' },
        ctx,
      )[0],
    ).toMatchObject({ type: 'restoreFailed', remind: true });
    expect(
      factsFromEvent(
        'instance:restoreCancelled',
        { rollbackFailed: false, content: '已还原' },
        ctx,
      )[0],
    ).toMatchObject({ type: 'restoreCancelled', remind: false });
  });
});

describe('buildFact / groupKey', () => {
  it('实例级折叠键带实例 id；主机级不串实例', () => {
    expect(groupKeyFor('join', 's1')).toBe('s1:player');
    expect(groupKeyFor('highMemory', 's1')).toBe('host:memory');
    expect(groupKeyFor('highDisk', null)).toBe('host:disk');
  });

  it('补齐目录字段并把时间转成 ISO', () => {
    const fact = buildFact(
      { type: 'taskFailed', instanceId: 's1', title: '任务失败', remind: true },
      { occurredAt: new Date('2026-12-01T00:00:00Z') },
    );
    expect(fact).toMatchObject({
      category: 'ops',
      severity: 'critical',
      groupKey: 's1:task',
      remind: true,
      actor: 'system',
      occurredAt: '2026-12-01T00:00:00.000Z',
    });
  });
});

describe('告警状态机', () => {
  it('同一档位只出一次；恢复事实不点铃铛', () => {
    let active = new Set();
    const on = alertFacts({ tps: 12 }, {}, active);
    expect(on.facts).toHaveLength(1);
    expect(on.facts[0]).toMatchObject({ type: 'lowTps', remind: true });
    active = on.activeAlerts;

    expect(alertFacts({ tps: 12 }, {}, active).facts).toEqual([]);

    const off = alertFacts({ tps: 19 }, {}, active);
    expect(off.facts[0]).toMatchObject({ type: 'lowTps', title: 'TPS 已恢复正常', remind: false });
  });

  it('磁盘升档只发一条 critical，不连发 warning', () => {
    const { facts } = alertFacts(
      { diskPercent: 96 },
      { diskWarning: 80, diskError: 90 },
      new Set(),
    );
    expect(facts.map((f) => f.type)).toEqual(['criticalDisk']);
  });

  it('磁盘阈值缺一半则不判', () => {
    expect(alertFacts({ diskPercent: 96 }, { diskWarning: 80 }, new Set()).facts).toEqual([]);
  });
});
