import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MCServerInstance } from '../src/services/mc_server.js';
import { observePlayer } from '../src/services/mc-server/game-events.js';
import { factsFromEvent } from '../src/services/notification-catalog.js';

function fixture() {
  const mc = Object.assign(Object.create(MCServerInstance.prototype), new EventEmitter(), {
    isRunning: true,
    _playerStatsEpoch: 1,
    players: new Map([['Steve', { name: 'Steve' }]]),
    playerEvents: new Map(),
    logBuffer: [],
    _rconSend: vi.fn(async (cmd) =>
      cmd.endsWith('Health')
        ? 'Steve has the following entity data: 20.0f'
        : 'Steve has the following entity data: {pos: [I; 4, -60, 3], dimension: "minecraft:overworld"}',
    ),
  });
  Object.defineProperty(mc, 'isRconConnected', { value: true });
  return mc;
}
afterEach(() => vi.useRealTimers());

// 模拟实际 RCON 边界，采样、规则解析、存档对账和事件分发都走实例。
function liveFixture(version = '26.3', baseline = 4) {
  const mc = fixture();
  const game = { saved: baseline, total: baseline, broadcast: false };
  const events = [];
  mc.on('playerDeath', (e) => events.push(e));
  mc.on('playerRespawn', () => events.push('重生'));
  mc.players.clear();
  mc._pendingIps = new Map();
  mc._sleepingPlayers = 0;
  mc.process = {};
  mc._rconEnsureConnected = async () => {};
  mc._queryAttribute = async () => null;
  mc._getMcVersion = () => version;
  mc._loadPlayerData = () => null;
  mc._getPlayerUuid = () => '00000000-0000-4000-8000-000000000001';
  mc._loadPlayerRealStats = () => (game.saved == null ? null : { deaths: game.saved });
  mc._parseOutput('Steve joined the game');
  const player = mc.players.get('Steve');
  const respond = (cmd) => {
    if (cmd.startsWith('gamerule ')) {
      if (game.broadcast == null) return '';
      if (version === '1.21.4' && cmd === 'gamerule showDeathMessages')
        return `Gamerule showDeathMessages is currently set to: ${game.broadcast}`;
      if (version === '26.1' && cmd === 'gamerule show_death_messages')
        return `Gamerule show_death_messages is currently set to: ${game.broadcast}`;
      if (version !== '1.21.4' && cmd === 'gamerule show_death_messages')
        return `Game rule show_death_messages is currently set to ${game.broadcast}`;
      return 'Incorrect argument for command';
    }
    if (cmd.endsWith('Health')) return 'Steve has the following entity data: 20.0f';
    const value = cmd.match(/value:(?:\{min:(\d+)\}|(\d+))/);
    if (!value || !cmd.startsWith('execute as Steve ')) return '';
    const match = value[1] ? game.total >= Number(value[1]) : game.total === Number(value[2]);
    return match === cmd.includes(' if ') ? 'Test passed' : '';
  };
  mc._rconSend.mockImplementation(async (cmd) => respond(cmd));
  const commands = () =>
    mc._rconSend.mock.calls.map(([cmd]) => cmd).filter((cmd) => /^(gamerule|execute) /.test(cmd));
  return { mc, player, game, events, respond, commands };
}

describe('在线死亡计数', () => {
  it.each(['1.21.4', '26.1', '26.2', '26.3'])(
    '%s 关闭播报才核验正反阈值，累计差额无需存档、不推断重生',
    async (version) => {
      const { mc, game, player, events, commands } = liveFixture(version);
      await mc._collectPlayerStats();
      const key = version === '26.3' ? 'type' : 'condition';
      const pred = ['26.2', '26.3'].includes(version)
        ? '"minecraft:type_specific/player":{'
        : 'type_specific:{type:"minecraft:player",';
      const check = (branch) =>
        `execute as Steve ${branch} predicate {${key}:"minecraft:entity_properties",entity:"this",predicate:{${pred}stats:[{type:"minecraft:custom",stat:"minecraft:deaths",value:{min:5}}]}}}`;
      expect(commands()).toEqual([
        version === '1.21.4' ? 'gamerule showDeathMessages' : 'gamerule show_death_messages',
        check('if'),
        check('unless'),
      ]);
      expect(events).toEqual([]);
      game.total = 6;
      await mc._collectPlayerStats();
      await mc._collectPlayerStats();
      const history = mc.playerEvents.get('Steve');
      expect(mc._computePlayerStats([], history, player, 'Steve').deathCount).toBe(6);
      expect(history[0]).toMatchObject({
        type: 'death',
        count: 2,
        message: expect.stringMatching(/在线.*2 次死亡.*时间未知/),
      });
      game.saved = 6;
      mc._parseOutput('Saved the game');
      expect(events).toEqual([{ name: 'Steve', source: 'sample', count: 2 }]);
    },
  );

  it('同一轮只查一次规则；播报开启或读值未知不发玩家谓词，下轮重读', async () => {
    const { mc, game, commands } = liveFixture();
    mc._parseOutput('Alex joined the game');
    for (const setting of [true, null, false]) {
      game.broadcast = setting;
      await mc._collectPlayerStats();
    }
    expect(commands().map((cmd) => cmd.split(' predicate ')[0])).toEqual([
      'gamerule show_death_messages',
      'gamerule show_death_messages',
      'gamerule show_death_messages',
      'execute as Steve if',
      'execute as Steve unless',
      'execute as Alex if',
      'execute as Alex unless',
    ]);
  });

  it.each(['坏档', '负数', '小数', '仅名单', '同名身份变更', '不支持内联谓词', '未知版本'])(
    '%s 不在线追溯历史死亡',
    async (scenario) => {
      const baseline = { 坏档: null, 负数: -1, 小数: 1.5 }[scenario];
      const version = { 不支持内联谓词: '1.20.4', 未知版本: 'unknown' }[scenario];
      const { mc, player, game, events, commands } = liveFixture(version, baseline);
      if (scenario === '仅名单') {
        mc.players.clear();
        mc._registerPlayerJoin('Steve', 'sample');
      }
      if (scenario === '同名身份变更') player.uuid = '00000000-0000-4000-8000-000000000002';
      game.total = 20;
      await mc._collectPlayerStats();
      expect([commands(), events]).toEqual([[], []]);
    },
  );

  it.each(['两边都真', '两边都空', '正向异常', '反向异常', '超时', '精确失败', '精确冲突'])(
    '%s 时不猜测或推进计数，恢复后只补真实次数',
    async (scenario) => {
      const { mc, game, events, respond } = liveFixture('26.3', 0);
      game.total = 1;
      mc._rconSend.mockImplementation(async (cmd) => {
        if (cmd.includes('min:1}')) {
          if (scenario === '两边都真') return 'Test passed';
          if (scenario === '两边都空') return '';
          if (scenario === '正向异常' && cmd.includes(' if ')) return 'Test passed. Count: 1';
          if (scenario === '反向异常' && cmd.includes(' unless ')) return 'Incorrect argument';
          if (scenario === '超时') throw new Error('timeout');
        }
        if (cmd.includes('value:1}')) {
          if (scenario === '精确失败') return '';
          if (scenario === '精确冲突') return 'Test passed';
        }
        return respond(cmd);
      });
      await mc._collectPlayerStats();
      expect(events).toEqual([]);
      mc._rconSend.mockImplementation(async (cmd) => respond(cmd));
      await mc._collectPlayerStats();
      expect(events).toEqual([{ name: 'Steve', source: 'sample', count: 1 }]);
    },
  );

  it.each(['同名重连', '停止后重启', '采样轮次更新', '存档先到', '日志先到'])(
    '%s 后精确读数不覆盖会话或重计',
    async (scenario) => {
      vi.useFakeTimers();
      const { mc, game, events, respond } = liveFixture();
      game.total = 5;
      mc._rconSend.mockImplementation(async (cmd) => {
        if (cmd.includes('value:5}') && cmd.includes(' unless ')) {
          if (scenario === '同名重连') mc.players.set('Steve', { name: 'Steve' });
          if (scenario === '停止后重启') mc.process = {};
          if (scenario === '采样轮次更新') mc._playerStatsEpoch++;
          if (scenario === '日志先到') mc._parseOutput('Steve was killed');
          if (scenario === '存档先到') {
            game.saved = 5;
            mc._parseOutput('Saved the game');
          }
        }
        return respond(cmd);
      });
      await mc._collectPlayerStats();
      const expected = {
        日志先到: [{ name: 'Steve', cause: '死亡' }],
        存档先到: [{ name: 'Steve', source: 'save', count: 1 }],
      }[scenario];
      expect(events).toEqual(expected ?? []);
    },
  );

  it('回包忽略统计条件时核验有上限，大差额仍可由存档补录', async () => {
    const { mc, game, events, commands } = liveFixture();
    game.total = 1000000;
    await mc._collectPlayerStats();
    expect(commands().length).toBeLessThanOrEqual(17);
    game.saved = game.total;
    mc._parseOutput('Saved the game');
    expect(events).toEqual([{ name: 'Steve', source: 'save', count: 999996 }]);
  });

  it('已播报的实际死亡先计数；在线、落盘读数只补差额，不重复或倒退', async () => {
    vi.useFakeTimers();
    const { mc, game, player, events } = liveFixture();
    game.broadcast = true;
    mc._parseOutput('Steve was killed');
    expect(mc._computePlayerStats([], [], player, 'Steve').deathCount).toBe(5);
    game.total = 7;
    game.broadcast = false;
    await mc._collectPlayerStats();
    game.saved = 6;
    mc._parseOutput('Saved the game');
    game.saved = game.total = 8;
    mc._parseOutput('Saved the game');
    await mc._collectPlayerStats();
    expect(events).toEqual([
      { name: 'Steve', cause: '死亡' },
      '重生',
      { name: 'Steve', source: 'sample', count: 2 },
      { name: 'Steve', source: 'save', count: 1 },
    ]);
    game.saved = null;
    expect(
      mc._computePlayerStats([], mc.playerEvents.get('Steve'), player, 'Steve').deathCount,
    ).toBe(8);
  });
});

describe('游戏事件采集', () => {
  it('接管尾读前先收到 MSMP 保存、离线与重连时，同一死亡和会话只记一次', () => {
    vi.useFakeTimers();
    const { mc, game, events, player } = liveFixture();
    mc.adopted = true;
    mc.process = null;
    mc._msmpNotifConnected = true;
    mc._savePlayerData = vi.fn();
    mc.serverPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-adopt-order-'));
    const file = path.join(mc.serverPath, 'logs', 'latest.log');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'old\n');
    mc._startAdoptedLogTail();
    onTestFinished(() => {
      mc._stopAdoptedLogTail();
      fs.rmSync(mc.serverPath, { recursive: true, force: true });
    });
    const push = (event) =>
      mc._msmpNotifHandleMessage(
        JSON.stringify({ method: 'minecraft:notification/' + event, params: [{ name: 'Steve' }] }),
      );
    const edges = [];
    mc.on('playerJoin', () => edges.push('join'));
    mc.on('playerLeave', () => edges.push('leave'));
    fs.appendFileSync(file, 'Steve was killed\n');
    game.saved = 5;
    push('server/saved');
    mc._pollAdoptedLogTail();
    const total = mc._computePlayerStats([], [], player, 'Steve').deathCount;
    push('players/left');
    push('players/joined');
    const latest = mc.players.get('Steve');
    fs.appendFileSync(file, 'Steve left the game\nSteve joined the game\n');
    mc._pollAdoptedLogTail();
    expect([total, events, edges, mc.players.get('Steve') === latest]).toEqual([
      5,
      [{ name: 'Steve', cause: '死亡' }],
      ['leave', 'join'],
      true,
    ]);
  });

  it('同文中文分块、Paper 颜色与原版系统公告都保留，聊天不触发游戏变化', () => {
    const mc = fixture();
    const seen = [];
    for (const name of ['playerChat', 'achievement', 'weatherUpdate', 'status'])
      mc.on(name, (x) => seen.push(x));
    const chat = Buffer.from('[01:12:34 INFO]: [Not Secure] <Steve> 早安\r\n');
    const split = chat.indexOf(Buffer.from('早')) + 1;
    mc._ingestStreamChunk(chat.subarray(0, split), 'stdout');
    mc._ingestStreamChunk(chat.subarray(split), 'stdout');
    mc._parseOutput(
      '[01:12:34 INFO]: Steve has reached the goal \u001b[38;5;10m[Zombie Doctor]\u001b[0m',
    );
    mc._parseOutput(
      '[01:12:34] [Server thread/INFO]: System chat: Steve has completed the challenge [Sniper Duel]',
    );
    mc._parseOutput('<Steve> Set the weather to rain Saved the game');
    expect(seen).toEqual([
      { name: 'Steve', message: '早安' },
      { name: 'Steve', advancement: 'Zombie Doctor', isGoal: true },
      { name: 'Steve', advancement: 'Sniper Duel', isChallenge: true },
      { name: 'Steve', message: 'Set the weather to rain Saved the game' },
    ]);
  });
  it('同会话死亡后确认存活才发重生，位置取自最近死亡字段', async () => {
    vi.useFakeTimers();
    const mc = fixture();
    const events = [];
    mc.on('playerRespawn', (e) => events.push(e));
    mc._parseOutput('System chat: Steve was killed');
    await vi.runAllTimersAsync();
    mc._parseOutput('Steve respawned');
    expect(events).toEqual([
      {
        name: 'Steve',
        source: 'sample',
        lastDeath: { dimension: 'minecraft:overworld', x: 4, y: -60, z: 3 },
      },
    ]);
  });
  it.each(['离线重连', '停服换代', '死亡画面', '读取失败'])('%s 不确认重生', async (scenario) => {
    vi.useFakeTimers();
    const mc = fixture();
    const emit = vi.fn();
    mc.on('playerRespawn', emit);
    mc._parseOutput('Steve was killed');
    if (scenario === '离线重连') mc.players.set('Steve', { name: 'Steve' });
    if (scenario === '停服换代') mc._playerStatsEpoch++;
    if (scenario === '死亡画面')
      mc._rconSend.mockResolvedValueOnce('Steve has the following entity data: 0.0f');
    if (scenario === '读取失败') mc._rconSend.mockRejectedValueOnce(new Error('超时'));
    await vi.runAllTimersAsync();
    if (scenario === '离线重连' || scenario === '停服换代') {
      expect(mc._rconSend).not.toHaveBeenCalled();
    }
    expect(emit).not.toHaveBeenCalled();
  });
  it.each(['players/stats', 'stats'])('%s 存档只补未播报的死亡，不合成重生或重复提醒', (layout) => {
    vi.useFakeTimers();
    const mc = fixture();
    mc.players.clear();
    mc._pendingIps = new Map();
    mc.serverPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-events-'));
    onTestFinished(() => fs.rmSync(mc.serverPath, { recursive: true, force: true }));
    const uuid = '00000000-0000-4000-8000-000000000001';
    fs.writeFileSync(
      path.join(mc.serverPath, 'usercache.json'),
      JSON.stringify([{ name: 'Steve', uuid }]),
    );
    const dir = path.join(mc.serverPath, 'world', layout);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${uuid}.json`);
    const events = [];
    mc.on('playerDeath', (e) => events.push(factsFromEvent('instance:playerDeath', e)[0].game));
    mc.on('playerRespawn', () => events.push('重生'));
    const save = (deaths) => {
      fs.writeFileSync(
        file,
        JSON.stringify({ stats: { 'minecraft:custom': { 'minecraft:deaths': deaths } } }),
      );
      mc._parseOutput('Saved the game');
    };
    mc._parseOutput('Steve joined the game\nSteve was killed');
    save(3);
    save(3);
    mc._parseOutput('Steve was killed');
    save(3);
    save(4);
    mc._parseOutput('Steve left the game\nSteve joined the game');
    save(4);
    save(1);
    mc._parseOutput('Steve left the game');
    expect(events).toEqual([
      { type: 'death', name: 'Steve', source: 'log', cause: '死亡' },
      { type: 'death', name: 'Steve', source: 'save', count: 2 },
      { type: 'death', name: 'Steve', source: 'log', cause: '死亡' },
    ]);
  });
  it('维度与睡眠的首帧、缺测和新会话不产生变化', () => {
    const mc = fixture();
    const events = [];
    const player = mc.players.get('Steve');
    for (const name of ['playerSleep', 'dimensionChange']) mc.on(name, (x) => events.push(x));
    const signal = (id) => `Steve has the following entity data: "minecraft:${id}"`;
    observePlayer(mc, player, signal('overworld'), true);
    observePlayer(mc, player, null, null);
    observePlayer(mc, player, signal('the_nether'), false);
    observePlayer(mc, player, 'Alex has the following entity data: "minecraft:overworld"', null);
    observePlayer(mc, player, 'Steve has the following entity data: custom:sky/room', null);
    observePlayer(mc, { name: 'Steve' }, signal('overworld'), true);
    expect(events).toEqual([
      { name: 'Steve', from: 'minecraft:overworld', to: 'minecraft:the_nether' },
      { name: 'Steve', sleeping: false },
      { name: 'Steve', from: 'minecraft:the_nether', to: 'custom:sky/room' },
    ]);
  });
  it('游戏事件只允许展示必要字段，IP 名单不展开目标', () => {
    const facts = factsFromEvent('instance:nameListChanged', {
      list: 'ipBans',
      action: 'added',
      target: '1.2.3.4',
    });
    expect(facts[0].game).toEqual({
      type: 'nameList',
      source: 'msmp',
      list: 'ipBans',
      action: 'added',
    });
  });
});
