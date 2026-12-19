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
    expect(d.respawnPoint).toEqual({ x: 100, y: 64, z: -50 });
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

  it('复活点旧版兜底：respawn.pos 无效时读 SpawnX/Y/Z', async () => {
    mockRconData(instance, {
      'respawn.pos': 'No entity was found',
      SpawnX: '120',
      SpawnY: '71',
      SpawnZ: '-88',
    });
    expect((await instance.getPlayerDetails('Steve')).respawnPoint).toEqual({
      x: 120,
      y: 71,
      z: -88,
    });
  });

  it('respawn.pos 新旧格式坐标均解析（[I; x,y,z] 与 [x,y,z]）', async () => {
    mockRconData(instance, { 'respawn.pos': '[100, 64, -50]' });
    expect((await instance.getPlayerDetails('Steve')).respawnPoint).toEqual({
      x: 100,
      y: 64,
      z: -50,
    });

    mockRconData(instance, { 'respawn.pos': '[100.0d, 64.0d, -50.0d]' });
    expect((await instance.getPlayerDetails('Steve')).respawnPoint).toEqual({
      x: 100,
      y: 64,
      z: -50,
    });
  });

  it.each(['"example:moon"', '"minecraft:the_end_islands"', 'No entity was found'])(
    '未知维度 %s 不代入原版维度',
    async (Dimension) => {
      mockRconData(instance, { Dimension });
      expect((await instance.getPlayerDetails('Steve')).dimension).toBeNull();
    },
  );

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
