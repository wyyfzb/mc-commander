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

describe('游戏事件采集', () => {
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
    observePlayer(mc, { name: 'Steve' }, signal('overworld'), true);
    expect(events).toEqual([
      { name: 'Steve', from: 'minecraft:overworld', to: 'minecraft:the_nether' },
      { name: 'Steve', sleeping: false },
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
