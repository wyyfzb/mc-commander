import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// ── Mock 隔离：子进程 / RCON / SQLite 模型（config 用真实值）──
vi.mock('child_process', () => {
  const spawn = vi.fn();
  const spawnSync = vi.fn();
  const exec = vi.fn();
  return { spawn, spawnSync, exec, default: { spawn, spawnSync, exec } };
});

vi.mock('rcon-client', () => {
  const Rcon = vi.fn();
  Rcon.connect = vi.fn();
  return { Rcon };
});

vi.mock('../src/db/index.js', () => ({
  InstanceModel: {
    getAll: vi.fn(() => []),
    getById: vi.fn(() => null),
    migrateFromJson: vi.fn(),
    addUptime: vi.fn(),
    update: vi.fn(),
    getTotalUptime: vi.fn(() => 0),
  },
  CommandHistoryModel: { create: vi.fn() },
}));

import { MCServerInstance } from '../src/services/mc_server.js';

describe('MCServerInstance - getPlayerDetails RCON 链路与异常降级', () => {
  let tmpDir;
  let instance;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-detail-'));
    instance = new MCServerInstance({
      id: 'detail-test',
      name: 'Detail Test',
      javaPath: 'java',
      jarFile: 'server.jar',
      maxMemory: '2G',
      minMemory: '1G',
      serverPath: tmpDir,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // 按 data get / attribute 命令分发 RCON 响应
  function mockRconData(instance, overrides = {}) {
    instance.isRunning = true;
    instance.players.set('Steve', { joinTime: Date.now() });
    // isRconConnected 是读 server.properties 的 getter：用实例属性遮蔽模拟连接态
    Object.defineProperty(instance, 'isRconConnected', { value: true, configurable: true });
    const defaultData = {
      Pos: '[100.5d, 64.0d, -50.25d]',
      Health: '18.5f',
      foodLevel: '17',
      XpLevel: '42',
      playerGameType: '1',
      Dimension: 'minecraft:the_nether',
      Inventory: '[]',
      EnderItems: '[]',
      equipment: '{}',
      'respawn.pos': '[I; 100, 64, -50]',
      'respawn.dimension': '"minecraft:overworld"',
      SpawnX: null,
      SpawnY: null,
      SpawnZ: null,
      ...overrides,
    };
    return vi.spyOn(instance, 'sendCommandWithResponse').mockImplementation(async (cmd) => {
      // attribute 查询（旧版 generic.* 失败 → 新版命中）
      if (cmd.startsWith('attribute ')) {
        if (cmd.includes('generic.')) return null;
        if (cmd.includes('max_health'))
          return 'Base value of attribute minecraft:max_health is 20.0';
        if (cmd.includes('armor')) return 'Total value of attribute minecraft:armor is 8.5';
        return null;
      }
      for (const [key, val] of Object.entries(defaultData)) {
        if (cmd.endsWith(` ${key}`)) {
          if (val === null) return `Found no elements matching ${key}`;
          if (val instanceof Error) throw val;
          return `Steve has the following entity data: ${val}`;
        }
      }
      return null;
    });
  }

  it('服务器未运行：返回基本详情，health/position 等字段为 null', async () => {
    instance.isRunning = false;
    const d = await instance.getPlayerDetails('Steve');
    expect(d.name).toBe('Steve');
    expect(d.isOnline).toBe(false);
    expect(d.health).toBeNull();
    expect(d.position).toBeNull();
    expect(d.gameMode).toBeNull();
    expect(d.inventory).toBeNull();
    expect(d.events).toEqual([]);
    expect(d.sessions).toEqual([]);
    expect(d.totalPlayTime).toBe(0);
  });

  it('世界出生点缓存传播到详情（离线可用）', async () => {
    instance.isRunning = false;
    instance._worldSpawn = { x: 8, y: 70, z: -12 };
    const d = await instance.getPlayerDetails('Steve');
    expect(d.spawnPoint).toEqual({ x: 8, y: 70, z: -12 });
  });

  it('服务器运行但 RCON 未连接：直接返回基本详情不触发 RCON', async () => {
    instance.isRunning = true; // 无 server.properties，getter 判定 RCON 未连接
    const spy = vi.spyOn(instance, 'sendCommandWithResponse');
    const d = await instance.getPlayerDetails('Steve');
    expect(d.isOnline).toBe(false);
    expect(d.health).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('RCON 全部命令失败（reject 被吞）：字段保持 null 正常返回', async () => {
    instance.isRunning = true;
    instance.players.set('Steve', { joinTime: Date.now() });
    Object.defineProperty(instance, 'isRconConnected', { value: true, configurable: true });
    vi.spyOn(instance, 'sendCommandWithResponse').mockRejectedValue(new Error('ECONNREFUSED'));
    const d = await instance.getPlayerDetails('Steve');
    expect(d.health).toBeNull();
    expect(d.position).toBeNull();
    // 查不到就留 null：编造一个 20 会与真实 health 组成错误比例，
    // 而前端对 null 已有「--」兜底
    expect(d.maxHealth).toBeNull();
    expect(d.inventory).toBeNull();
    expect(d.inventoryIssue).toBe('failed');
    expect(d).not.toHaveProperty('isBurning');
    expect(d).not.toHaveProperty('isFrozen');
  });

  it('attribute 查询链异常（reject）降级：外层 catch 返回已采集详情', async () => {
    mockRconData(instance);
    // maxHealth 属性查询抛出未捕获异常 → 外层 catch → 降级返回
    const orig = instance.sendCommandWithResponse.getMockImplementation();
    vi.spyOn(instance, 'sendCommandWithResponse').mockImplementation(async (cmd) => {
      if (cmd.startsWith('attribute ') && cmd.includes('max_health')) {
        throw new Error('rcon stream broken');
      }
      return orig(cmd);
    });
    const d = await instance.getPlayerDetails('Steve');
    // catch 降级：仍返回已装配的基础详情对象
    expect(d.name).toBe('Steve');
    expect(d.isOnline).toBe(true);
  });

  it('RCON 成功：全字段解析（坐标/血量/饥饿/等级/模式/维度/复活点）', async () => {
    mockRconData(instance);
    instance.players.set('Steve', { joinTime: Date.now() - 60000 });
    const d = await instance.getPlayerDetails('Steve');
    expect(d.isOnline).toBe(true);
    expect(d.position).toEqual({ x: 100.5, y: 64, z: -50.25 });
    expect(d.health).toBe(18.5);
    expect(d.maxHealth).toBe(20);
    expect(d.armor).toBe(8.5);
    expect(d.hunger).toBe(17);
    expect(d.xpLevel).toBe(42);
    expect(d.gameMode).toBe('creative');
    expect(d.dimension).toBe('nether');
    expect(d.respawnPoint).toEqual({ x: 100, y: 64, z: -50, dimension: 'minecraft:overworld' });
  });

  it('首次详情读取坐标时跨界，不把旧坐标写给新维度', async () => {
    const send = mockRconData(instance);
    const original = send.getMockImplementation();
    let after = false;
    send.mockImplementation(async (cmd) => {
      if (cmd.endsWith(' Pos')) after = true;
      if (cmd.endsWith(' Dimension') && after)
        return 'Steve has the following entity data: "minecraft:the_end"';
      return original(cmd);
    });
    expect(await instance.getPlayerDetails('Steve')).toMatchObject({
      position: null,
      dimension: 'end',
    });
  });

  it('维度判定：the_end 与 overworld 分支', async () => {
    mockRconData(instance, { Dimension: 'minecraft:the_end' });
    expect((await instance.getPlayerDetails('Steve')).dimension).toBe('end');

    mockRconData(instance, { Dimension: 'minecraft:overworld' });
    expect((await instance.getPlayerDetails('Steve')).dimension).toBe('overworld');
  });

  it('非 data get 成功输出（错误文本）不被误解析', async () => {
    mockRconData(instance, {
      Pos: 'No entity was found',
      Health: 'No entity was found',
      playerGameType: 'No entity was found',
    });
    const d = await instance.getPlayerDetails('Steve');
    expect(d.position).toBeNull();
    expect(d.health).toBeNull();
    expect(d.gameMode).toBeNull();
  });

  it('未知模式不代入生存', async () => {
    mockRconData(instance, { playerGameType: '9' });
    expect((await instance.getPlayerDetails('Steve')).gameMode).toBeNull();
  });

  it('旧版复活点合并同一玩家的 SpawnX/Y/Z 与 SpawnDimension', async () => {
    mockRconData(instance, {
      'respawn.pos': null,
      SpawnX: '120',
      SpawnY: '71',
      SpawnZ: '-88',
      SpawnDimension: '"minecraft:the_nether"',
    });
    expect((await instance.getPlayerDetails('Steve')).respawnPoint).toEqual({
      x: 120,
      y: 71,
      z: -88,
      dimension: 'minecraft:the_nether',
    });
  });

  it.each(['[100, 64, -50]', '[100.0d, 64.0d, -50.0d]'])(
    '新格式复活点将坐标 %s 与目的维度配对',
    async (pos) => {
      mockRconData(instance, { 'respawn.pos': pos });
      expect((await instance.getPlayerDetails('Steve')).respawnPoint).toEqual({
        x: 100,
        y: 64,
        z: -50,
        dimension: 'minecraft:overworld',
      });
    },
  );

  it('精简复活点只查自身坐标与目的维度，保留自定义资源名', async () => {
    const send = mockRconData(instance, { 'respawn.dimension': '"example:sky/one"' });
    expect(await instance.getPlayerRespawn('Steve')).toEqual({
      respawnKnown: true,
      respawnPoint: { x: 100, y: 64, z: -50, dimension: 'example:sky/one' },
    });
    expect(send.mock.calls.map(([cmd]) => cmd)).toEqual([
      'data get entity Steve respawn.pos',
      'data get entity Steve respawn.dimension',
    ]);
  });

  it.each([
    ['respawn.dimension', 'Found no elements matching respawn.dimension'],
    ['respawn.dimension', 'Alex has the following entity data: "minecraft:the_nether"'],
    ['respawn.dimension', 'Steve has the following entity data: "minecraft:the_end'],
    ['SpawnDimension', 'No entity was found'],
    ['SpawnDimension', 'Steve has the following entity data: "the_nether"'],
    ['SpawnDimension', 'Alex has the following entity data: "minecraft:overworld"'],
  ])('复活点 %s 回执 %s 不能证明目的维度', async (field, response) => {
    const legacy = { 'respawn.pos': null, SpawnX: '0', SpawnY: '71', SpawnZ: '-88' };
    const send = mockRconData(instance, field === 'SpawnDimension' ? legacy : {});
    const read = send.getMockImplementation();
    send.mockImplementation(async (cmd) => (cmd.endsWith(` ${field}`) ? response : read(cmd)));
    expect(await instance.getPlayerRespawn('Steve')).toEqual({
      respawnKnown: false,
      respawnPoint: null,
    });
  });

  it('复活点维度查询期间同名重连，丢弃旧会话的整组目的地', async () => {
    const send = mockRconData(instance);
    const read = send.getMockImplementation();
    send.mockImplementation(async (cmd) => {
      if (cmd.endsWith(' respawn.dimension')) instance.players.set('Steve', { joinTime: 42 });
      return read(cmd);
    });
    expect(await instance.getPlayerRespawn('Steve')).toBeNull();
  });

  it.each([
    ['"example:moon"', 'example:moon'],
    ['"minecraft:the_end_islands"', 'minecraft:the_end_islands'],
    ['No entity was found', null],
  ])('维度 %s 只映射原版三界，自定义保留资源名', async (Dimension, expected) => {
    mockRconData(instance, { Dimension });
    expect((await instance.getPlayerDetails('Steve')).dimension).toBe(expected);
  });

  it('拒收其他玩家的实体详情和拼接的维度回执', async () => {
    const send = mockRconData(instance);
    const read = send.getMockImplementation();
    send.mockImplementation(async (cmd) => {
      const result = await read(cmd);
      return cmd.endsWith(' Dimension')
        ? `Alex has the following entity data: "example:moon"${result}`
        : result?.replace(/^Steve /, 'Alex ');
    });
    const details = await instance.getPlayerDetails('Steve');
    expect(details).toMatchObject({
      health: null,
      gameMode: null,
      position: null,
      dimension: null,
      respawnPoint: null,
      inventory: null,
    });
  });

  it('同名重连中止在途详情，不把旧数据写入新会话', async () => {
    const send = mockRconData(instance);
    const pending = instance.getPlayerDetails('Steve');
    const rejoined = { joinTime: instance.players.get('Steve').joinTime };
    instance.players.set('Steve', rejoined);
    expect(await pending).toBeNull();
    expect(rejoined).not.toHaveProperty('_cachedDetails');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('先到的有效补读取 1 号读数，下一次详情不重复采样', async () => {
    const send = mockRconData(instance);
    const first = await instance.getPlayerDetails('Steve');
    expect(first.statsVersion).toBe(1);
    send.mockClear();
    const second = await instance.getPlayerDetails('Steve');
    expect(second).toMatchObject({ sessionId: first.sessionId, statsVersion: 1, health: 18.5 });
    expect(send.mock.calls.some(([cmd]) => cmd.endsWith(' Dimension'))).toBe(false);
  });

  it('查证无复活点时只发两条实体命令，不把下线回执当未设置', async () => {
    const send = mockRconData(instance);
    send
      .mockResolvedValueOnce('Found no elements matching respawn')
      .mockResolvedValueOnce('Found no elements matching SpawnX');
    expect(await instance.getPlayerRespawn('Steve')).toEqual({
      respawnKnown: true,
      respawnPoint: null,
    });
    expect(send.mock.calls.map(([cmd]) => cmd)).toEqual([
      'data get entity Steve respawn.pos',
      'data get entity Steve SpawnX',
    ]);
    send.mockResolvedValue('No entity was found');
    expect(await instance.getPlayerRespawn('Steve')).toEqual({
      respawnKnown: false,
      respawnPoint: null,
    });
  });

  it('切换实例运行轮次后停止背包后续查询，旧详情不再写缓存', async () => {
    const send = mockRconData(instance);
    const read = send.getMockImplementation();
    send.mockImplementation(async (cmd) => {
      if (cmd.endsWith(' Inventory')) instance.startTime = 12345;
      return read(cmd);
    });
    expect(await instance.getPlayerDetails('Steve')).toBeNull();
    expect(send.mock.calls.at(-1)[0]).toBe('data get entity Steve Inventory');
    expect(instance.players.get('Steve')).not.toHaveProperty('_cachedDetails');
  });

  it('详情在途出现新采样：读数与版本一起更新，缓存不能被较早回执覆盖', async () => {
    mockRconData(instance);
    const player = instance.players.get('Steve');
    const pending = instance.getPlayerDetails('Steve');
    const snapshot = {
      health: 3,
      armor: 0,
      position: null,
      dimension: 'end',
      gameMode: 'survival',
    };
    player.statsVersion = 1;
    player._cachedDetails = { ...snapshot };
    const details = await pending;
    expect(details).toMatchObject({ ...snapshot, statsVersion: 1 });
    expect(player._cachedDetails).toMatchObject(snapshot);
    expect(player._cachedDetails).not.toHaveProperty('inventory');
  });

  it('两个详情交错时，先发后回的读数不能覆盖已完成的新读数', async () => {
    const send = mockRconData(instance, { foodLevel: '6' });
    const read = send.getMockImplementation();
    const gate = Promise.withResolvers();
    const reached = Promise.withResolvers();
    let first = true;
    send.mockImplementation(async (cmd) => {
      if (first && cmd.endsWith(' Inventory')) {
        first = false;
        reached.resolve();
        await gate.promise;
      }
      if (!first && cmd.endsWith(' foodLevel')) return 'Steve has the following entity data: 19';
      if (!first && cmd.endsWith(' Dimension'))
        return 'Steve has the following entity data: "minecraft:the_end"';
      return read(cmd);
    });
    const pending = instance.getPlayerDetails('Steve');
    await reached.promise;
    const newest = await instance.getPlayerDetails('Steve');
    gate.resolve();
    await pending;
    expect(newest).toMatchObject({ statsVersion: 2, dimension: 'end', hunger: 19 });
    expect(instance.players.get('Steve')._cachedDetails).toMatchObject({
      dimension: 'end',
      hunger: 19,
    });
  });

  it.each([
    ['8s', '0', true, false],
    ['-20s', '140', false, true],
  ])('按本次样本判定 Fire=%s、TicksFrozen=%s', async (Fire, TicksFrozen, isBurning, isFrozen) => {
    const send = mockRconData(instance, { Fire, TicksFrozen });
    const d = await instance.getPlayerDetails('Steve');
    expect(d).toMatchObject({ isBurning, isFrozen });
    const commands = send.mock.calls.map(([cmd]) => cmd);
    expect(commands.filter((cmd) => / (Fire|TicksFrozen)$/.test(cmd))).toHaveLength(2);
    expect(commands).not.toContain('data get entity Steve');
  });

  it('无效行为样本不沿用上次状态或把错误里的数字当 tick', async () => {
    mockRconData(instance, { Fire: '1s: error', TicksFrozen: null });
    instance.players.get('Steve')._cachedDetails = { isBurning: true, isFrozen: true };
    const d = await instance.getPlayerDetails('Steve');
    expect(d).not.toHaveProperty('isBurning');
    expect(d).not.toHaveProperty('isFrozen');
  });

  it.each([
    [null, null, true],
    [new Error('timeout'), null, false],
    [null, new Error('timeout'), false],
    ['[I; 4, 5, 6', null, false],
    [null, '4', false],
  ])('复活点 %s、旧版 X=%s：未设置与未知不能混淆', async (pos, x, known) => {
    mockRconData(instance, { 'respawn.pos': pos, SpawnX: x });
    const details = await instance.getPlayerDetails('Steve');
    expect(details).toMatchObject({ respawnPoint: null, respawnKnown: known });
  });

  it('详情复用已完成的采样，不重复查坐标、生命、护甲、模式和维度', async () => {
    const send = mockRconData(instance);
    const player = instance.players.get('Steve');
    player.statsVersion = 3;
    player._cachedDetails = {
      health: 0,
      armor: 0,
      isSleeping: true,
      position: { x: 1, y: 2, z: 3 },
      gameMode: 'spectator',
      dimension: 'example:moon',
    };
    const snapshot = structuredClone(player._cachedDetails);
    const details = await instance.getPlayerDetails('Steve');
    expect(details).toMatchObject({ ...snapshot, statsVersion: 3, respawnKnown: true });
    const repeated = send.mock.calls.filter(([cmd]) =>
      / (Pos|Health|Dimension|playerGameType)$|[.:]armor /.test(cmd),
    );
    expect(repeated).toEqual([]);
    expect(player._cachedDetails).not.toHaveProperty('inventory');
    instance._savePlayerData('Steve', player);
    const saved = instance._loadPlayerData('Steve');
    expect(saved).toMatchObject({ ...snapshot, respawnPoint: details.respawnPoint });
    expect(saved).not.toHaveProperty('statsVersion');
    expect(saved).not.toHaveProperty('sessionId');
  });

  it('离线详情保留本地快照与影子档案的最后读数，不标为在线会话', async () => {
    const saved = {
      gameMode: 'adventure',
      health: 0,
      dimension: 'example:cave',
      respawnPoint: { x: 1, y: 2, z: 3 },
    };
    vi.spyOn(instance, '_loadPlayerData').mockReturnValue(saved);
    const inventory = instance._buildInventoryResult([], [], 'snapshot');
    vi.spyOn(instance, '_loadInventoryFromDat').mockReturnValue(inventory);
    const details = await instance.getPlayerDetails('Steve');
    expect(details).toMatchObject({
      ...saved,
      inventory,
      sessionId: null,
      statsVersion: 0,
      respawnKnown: false,
    });
  });

  it('完整双空列表是实时空背包，可以替换有物品的快照', async () => {
    mockRconData(instance);
    const snapshot = instance._buildInventoryResult([{ id: 'stone', slot: 0 }], [], 'snapshot');
    vi.spyOn(instance, '_loadInventoryFromDat').mockReturnValue(snapshot);
    const d = await instance.getPlayerDetails('Steve');
    expect(d.inventory).toMatchObject({ source: 'realtime', partial: false });
    expect(d.inventory.quickbar[0]).toBeNull();
    expect(d).not.toHaveProperty('inventoryIssue');
  });

  it.each([
    ['26.3', 'Found no elements matching equipment', true],
    ['26.3', 'Found no elements matching equipment.x', false],
    ['unknown', 'Found no elements matching equipment', false],
  ])('独立装备区：%s 回执 %s 能否证明空装备：%s', async (version, response, empty) => {
    instance.mcVersion = version;
    const send = mockRconData(instance);
    const read = send.getMockImplementation();
    send.mockImplementation(async (cmd) => (cmd.endsWith(' equipment') ? response : read(cmd)));
    const details = await instance.getPlayerDetails('Steve');
    if (!empty) {
      expect(details).toMatchObject({ inventory: null, inventoryIssue: 'incomplete' });
      return;
    }
    expect(details.inventory).toEqual(instance._buildInventoryResult([], [], 'realtime'));
    expect(details).not.toHaveProperty('inventoryIssue');
  });

  it.each([
    ['Inventory', null, 'incomplete'],
    ['EnderItems', null, 'incomplete'],
    ['EnderItems', new Error('timeout'), 'failed'],
    ['Inventory', '[{id:"minecraft:diamond",components:{foo:[]', 'truncated'],
    ['equipment', '{head:{id:"minecraft:diamond_helmet"}', 'truncated'],
    ['equipment', new Error('timeout'), 'failed'],
  ])('%s 读取异常 %s 时整份保留存档，标记 %s', async (key, response, inventoryIssue) => {
    instance.mcVersion = '26.2';
    mockRconData(instance, {
      Inventory: '[{id:"minecraft:diamond",Slot:1b}]',
      EnderItems: '[{id:"minecraft:apple",Slot:5b}]',
      [key]: response,
    });
    const snapshot = instance._buildInventoryResult([{ id: 'stone', slot: 0 }], [], 'snapshot');
    const expected = structuredClone(snapshot);
    vi.spyOn(instance, '_loadInventoryFromDat').mockReturnValue(snapshot);
    const d = await instance.getPlayerDetails('Steve');
    expect(d.inventory).toEqual(expected);
    expect(d.inventoryIssue).toBe(inventoryIssue);
    expect(d.health).toBe(18.5);
  });

  it('无存档且实时缺区时不提供部分背包', async () => {
    mockRconData(instance, { Inventory: '[{id:"minecraft:stone",Slot:1b}]', EnderItems: null });
    const d = await instance.getPlayerDetails('Steve');
    expect(d).toMatchObject({ inventory: null, inventoryIssue: 'incomplete' });
  });

  it('玩家离线时不发实体查询，快照缺失不等于读失败', async () => {
    const send = mockRconData(instance);
    instance.players.clear();
    const d = await instance.getPlayerDetails('Steve');
    expect(send).not.toHaveBeenCalled();
    expect(d.inventory).toBeNull();
    expect(d).not.toHaveProperty('inventoryIssue');
  });
});
