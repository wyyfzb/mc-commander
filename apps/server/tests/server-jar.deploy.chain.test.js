/**
 * server-jar 部署主链行为补测
 *
 * 覆盖 routes/server-jar.js 六个主链函数（经公共路由触发，SUT 真实 import）：
 * - getPaperVersions/getPaperBuild/getPaperDownload（Paper API v3 三段发现链）
 * - downloadWithProgress（进度节流 / 体积上限 / 摘要校验 / 断流清理）
 * - generateServerProperties（RCON 端口偏移与随机密码契约）
 * - runFirstLaunch（退出码/错误/60s 超时进程树终止）
 *
 * mock 边界（对齐 范式 仅替身外部依赖 importOriginal 保留语义）：
 * - utils/http-client：HTTP 层替身（httpJson 按 URL 注册表返回；httpStream 注入可控字节流）
 * - 上游 HTTP：vanilla/purpur/forge 的构建解析由 httpJson 替身按夹具合成
 * - child_process：假 java/forge 进程（importOriginal 保留 spawnSync）
 * - java-detector / db / config.serversDir（tmp 目录）：隔离宿主环境
 * - jar-download-guard / audit / validateBody：真实 import，语义原样
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import os from 'node:os';
import path from 'node:path';
import { GAME_PORT_START, GAME_PORT_COUNT } from '@mc-commander/schemas';
import express from 'express';
import request from 'supertest';

const testState = vi.hoisted(() => ({
  serversDir: null,
  spawnBehavior: 'exit0',
  runtimeSpawnError: null,
  onFirstLaunch: null,
  latestBuild: {},
  mcCoreVersions: [],
  mcCoreThrow: false,
  dbCreateError: null,
  dbInstances: new Map(),
  runtimeChildren: new Set(),
}));

const httpState = vi.hoisted(() => ({ jsonTable: {}, streamImpl: null }));

vi.mock('../src/db/index.js', () => ({
  InstanceModel: {
    create: vi.fn(({ type, ...fields }) => {
      if (testState.dbCreateError) throw testState.dbCreateError;
      testState.dbInstances.set(fields.id, { ...fields, modLoader: type });
      return fields.id;
    }),
    getAll: vi.fn(() => [...testState.dbInstances.values()]),
    getById: vi.fn((id) => testState.dbInstances.get(id)),
    migrateFromJson: vi.fn((config, serverPath) => {
      if (testState.dbInstances.has(config.id)) return false;
      testState.dbInstances.set(config.id, { ...config, serverPath, modLoader: config.type });
      return true;
    }),
    delete: vi.fn((id) => testState.dbInstances.delete(id)),
    addUptime: vi.fn(),
    update: vi.fn(),
  },
  AuditLogModel: { create: vi.fn() },
  CommandHistoryModel: {},
}));

vi.mock('../src/config.js', () => ({ default: { serversDir: null } }));

vi.mock('../src/services/port-allocator.js', async (importOriginal) => ({
  ...(await importOriginal()),
  probeBindable: vi.fn(async () => true),
}));

vi.mock('../src/utils/java-detector.js', () => ({
  getRecommendedJavaVersion: vi.fn(() => '21'),
  findJavaPath: vi.fn(() => '/usr/bin/java'),
}));

// 面板自供 Java：本组只验证部署主链，不触达真实运行时下载
vi.mock('../src/services/java-runtime.service.js', () => ({
  ensureJavaRuntime: vi.fn(async () => 'java'),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  const events = await import('node:events');
  return {
    ...actual,
    // 假 java/forge 进程：按 testState.spawnBehavior 决定退出/报错/挂起
    spawn: vi.fn((_command, _args, options) => {
      const proc = new events.EventEmitter();
      proc.stdout = new events.EventEmitter();
      proc.stderr = new events.EventEmitter();
      proc.pid = 42424;
      proc.kill = vi.fn();
      if (options.stdio) {
        proc.stdin = new events.EventEmitter();
        proc.stdin.write = vi.fn();
        const spawnError = testState.runtimeSpawnError;
        if (spawnError) {
          proc.pid = undefined;
          process.nextTick(() => proc.emit('error', spawnError));
        } else {
          testState.runtimeChildren.add(proc);
          process.nextTick(() => proc.emit('spawn'));
        }
        return proc;
      }
      const exit = (code) => {
        proc.emit('exit', code);
        proc.emit('close', code);
      };
      if (testState.spawnBehavior === 'exit0') queueMicrotask(() => exit(0));
      if (testState.spawnBehavior === 'exit1-with-logs') {
        fs.mkdirSync(path.join(options.cwd, 'logs'));
        queueMicrotask(() => exit(1));
      }
      if (testState.spawnBehavior === 'error') {
        proc.pid = undefined;
        queueMicrotask(() => proc.emit('error', new Error('spawn java ENOENT')));
      }
      testState.onFirstLaunch?.(proc);
      return proc;
    }),
  };
});

vi.mock('../src/utils/http-client.js', async () => {
  const streamMod = await import('node:stream');
  // 按 URL 子串命中注册表；未命中即抛错（URL 形状漂移时给出可定位的失败，而非静默 undefined）
  const findJsonOrNull = (url) => {
    const keys = Object.keys(httpState.jsonTable).sort((a, b) => b.length - a.length);
    for (const k of keys) if (url.includes(k)) return httpState.jsonTable[k];
    return null;
  };
  // vanilla 构建解析已改走 Piston manifest（与升级共用一份实现，见 services/vanilla-manifest.js）。
  // 夹具接缝仍是 testState.latestBuild —— 由它**合成** Piston 形状的响应：
  // 逐条改写 30 多处夹具等于把「谁提供下载地址」这件事在测试里散成 30 份，改一处就漏一处。
  const VANILLA_VERSION = '1.21.4';
  const pistonManifest = {
    latest: { release: VANILLA_VERSION },
    versions: [
      {
        id: VANILLA_VERSION,
        type: 'release',
        url: 'https://piston-meta.mojang.com/v1/packages/uat/1.21.4.json',
      },
    ],
  };
  // Piston 对 server jar 给的就是 sha1 ⇒ 夹具里原有的 hash 直接当作 sha1（旧路径按 hashType 分流）
  const pistonDetail = () => {
    const art = testState.latestBuild?.downloads?.application;
    return art ? { downloads: { server: { url: art.url, sha1: art.hash } } } : { downloads: {} };
  };
  // httpJson 契约：直接返回解析后的值（Promisified），值为 Error 实例时 reject
  const httpJson = vi.fn((url) => {
    const u = String(url);
    // **先查夹具表**：用例可以自己提供 manifest（如版本列表那几个用例），
    // 合成层只在该 URL 没有夹具时兜底 —— 顺序反了会把用例自己的夹具顶掉。
    const entry = findJsonOrNull(u);
    if (entry !== null) {
      return entry instanceof Error ? Promise.reject(entry) : Promise.resolve(entry);
    }
    if (u.includes('version_manifest_v2.json')) return Promise.resolve(pistonManifest);
    if (u.includes('/v1/packages/uat/')) return Promise.resolve(pistonDetail());
    // forge 的构建号在 promotions 里（没有构建详情接口）——同样由合成层兜底
    // purpur：摘要只在 /latest 的顶层 md5（下载直链不带摘要）——夹具的 hash 即当作它
    if (u.includes('api.purpurmc.org') && u.includes('/latest')) {
      const art = testState.latestBuild?.downloads?.application;
      return Promise.resolve({
        build: testState.purpurBuild === undefined ? 2416 : testState.purpurBuild,
        md5: art?.hash,
      });
    }
    // fabric loader 缺省值取上游最新稳定版：列表由新到旧，须跳过 unstable
    if (u.includes('/v2/versions/loader')) {
      return Promise.resolve([
        { version: '0.20.2', stable: false },
        { version: '0.20.1', stable: true },
      ]);
    }
    if (u.includes('promotions_slim')) {
      return Promise.resolve({
        promos: { '1.21.4-recommended': '51.0.0', '1.21.4-latest': '51.0.0' },
      });
    }
    throw new Error(`unexpected json url: ${url}`);
  });
  const httpStream = vi.fn((url) => httpState.streamImpl(url, streamMod));
  // 三个具名导出必须齐全：SUT 用 ESM 具名导入，缺一个即模块解析期整体失败
  return { httpJson, httpStream, httpPost: vi.fn() };
});

const { createServerJarRoutes } = await import('../src/routes/server-jar.js');
const { ensureJavaRuntime } = await import('../src/services/java-runtime.service.js');
const { InstanceModel, AuditLogModel } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/middleware/error_handler.js');
const { default: config } = await import('../src/config.js');
const { MCServerManager, MCServerInstance } = await import('../src/services/mc_server.js');
const instanceIds = await import('../src/utils/instance-id.js');
const { probeBindable, rconPortFor } = await import('../src/services/port-allocator.js');

/** 注入假 jar 字节流的默认下载实现（可被单个用例覆写 httpState.streamImpl） */
function defaultStreamImpl(jarBytes) {
  return (url, streamMod) => {
    const pt = new streamMod.PassThrough();
    queueMicrotask(() => {
      pt.emit('downloadProgress', {
        // percent 与 transferred/total 自洽（半程），忠实 httpStream 的产出形状
        percent: 0.5,
        transferred: jarBytes.length / 2,
        total: jarBytes.length,
      });
      pt.write(jarBytes);
      pt.end();
    });
    return pt;
  };
}

const PAPER_URL = 'https://fill.papermc.io/v3';
const JAR_BYTES = Buffer.from('fake-paper-server-jar-payload');
const JAR_SHA256 = crypto.createHash('sha256').update(JAR_BYTES).digest('hex');

/** 组装真实部署路由和实例管理器，保留注册、运行态与事件转发。 */
function buildApp() {
  const app = express();
  const manager = new MCServerManager();
  vi.spyOn(manager, 'emit');
  app.use(express.json());
  app.use('/api', createServerJarRoutes(manager));
  app.use(errorHandler);
  return { app, manager };
}

/** 从审计 mock 调用中取本次部署 instanceId（部署链路最早落库点） */
function lastDeployInstanceId() {
  expect(AuditLogModel.create).toHaveBeenCalled();
  return AuditLogModel.create.mock.calls[0][0].instanceId;
}

beforeEach(() => {
  vi.clearAllMocks();
  testState.spawnBehavior = 'exit0';
  testState.runtimeSpawnError = null;
  testState.onFirstLaunch = null;
  testState.latestBuild = {};
  testState.mcCoreVersions = [];
  testState.mcCoreThrow = false;
  testState.dbCreateError = null;
  testState.dbInstances.clear();
  config.serversDir = testState.serversDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'mcs-deploy-chain-'),
  );
  httpState.jsonTable = {};
  httpState.streamImpl = defaultStreamImpl(JAR_BYTES);
  ensureJavaRuntime.mockResolvedValue('java');
  vi.spyOn(MCServerInstance.prototype, '_detectPublicIp').mockResolvedValue(undefined);
});

afterEach(() => {
  for (const child of testState.runtimeChildren) child.emit('exit', 0);
  testState.runtimeChildren.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(testState.serversDir, { recursive: true, force: true });
});

describe('GET /versions 多核心版本分发', () => {
  it('paper：v3 versions 对象形态——版本组展平 + 预发布过滤 + slice(0,30)', async () => {
    // 34 个条目混入 2 个预发布：验证展平/过滤/截断三段逻辑
    const groupA = Array.from({ length: 20 }, (_, i) => `1.21.${i}`);
    const groupB = [...Array.from({ length: 14 }, (_, i) => `1.20.${i}`), '26.x-pre1', '1.19-rc1'];
    httpState.jsonTable = { 'projects/paper': { project: 'paper', versions: { groupA, groupB } } };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=paper');

    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('paper');
    const versions = res.body.data.versions;
    expect(versions).toHaveLength(30); // 32 个正式版截断到 30
    expect(versions.every((v) => !v.includes('-'))).toBe(true);
    expect(versions[0]).toBe('1.21.0'); // 展平顺序 = 版本组声明顺序
  });

  it('paper：versions 为数组形态（非版本组对象）——直通过滤', async () => {
    httpState.jsonTable = {
      'projects/paper': { project: 'paper', versions: ['1.21.4', '26.x-pre1', '1.21.3'] },
    };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=paper');

    expect(res.status).toBe(200);
    expect(res.body.data.versions).toEqual(['1.21.4', '1.21.3']);
  });

  it('paper：上游请求失败 → 502 SERVER_ERROR', async () => {
    httpState.jsonTable = { 'projects/paper': new Error('connect ETIMEDOUT') };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=paper');

    expect(res.status).toBe(502);
    expect(res.body.status).toBe('error');
    expect(res.body.code).toBe(50000);
    expect(res.body.message).toContain('Failed to fetch versions');
  });

  it('vanilla：Mojang manifest 仅保留 release 且截断 30', async () => {
    httpState.jsonTable = {
      version_manifest_v2: {
        versions: [
          ...Array.from({ length: 32 }, (_, i) => ({ id: `1.21.${i}`, type: 'release' })),
          { id: '26x_snapshot', type: 'snapshot' },
        ],
      },
    };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=vanilla');

    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('vanilla');
    expect(res.body.data.versions).toHaveLength(30);
    expect(res.body.data.versions).not.toContain('26x_snapshot');
  });

  it('fabric：上游 game 列表 + loader stable 过滤截断 10', async () => {
    httpState.jsonTable = {
      // 上游真实形态：`[{ version, stable }]`（快照/rc 也在列表里，stable=false）
      'versions/game': [
        { version: '26.4-snapshot-1', stable: false },
        { version: '1.21.4', stable: true },
        { version: '1.21.3', stable: true },
        { version: '1.21.1', stable: true },
      ],
      'versions/loader': [
        ...Array.from({ length: 12 }, (_, i) => ({ version: `0.16.${i}`, stable: true })),
        { version: '0.17.0-beta', stable: false },
      ],
    };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=fabric');

    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('fabric');
    expect(res.body.data.versions).toEqual(['1.21.4', '1.21.3', '1.21.1']);
    expect(res.body.data.loaders).toHaveLength(10); // 12 个 stable 截断到 10
    expect(res.body.data.loaders.every((v) => v !== '0.17.0-beta')).toBe(true);
  });

  it('fabric：loader 上游失败 → loaders 空数组兜底（版本列表不受影响）', async () => {
    httpState.jsonTable = {
      'versions/game': [{ version: '1.21.4', stable: true }],
      'versions/loader': new Error('loader api down'),
    };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=fabric');

    expect(res.status).toBe(200);
    expect(res.body.data.versions).toEqual(['1.21.4']);
    expect(res.body.data.loaders).toEqual([]);
  });

  it('forge：promotions 去重 + 保留 26.x + 倒序截断 30', async () => {
    httpState.jsonTable = {
      promotions_slim: {
        promos: {
          '1.21.4-latest': '51.0.0',
          '1.21.4-recommended': '51.0.0', // 与 latest 同版本 → 去重
          '1.20.1-recommended': '47.2.0',
          // MC 26.x 起主版本号不再是 1：按 1.x 前缀过滤会把这些整批丢掉，
          // 用户在 Forge 下拉里选不到 26.3（部署与升级同走本端点）
          '26.3-recommended': '66.1.0',
          '26.2-latest': '65.0.1',
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=forge');

    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe('forge');
    // 源码语义：promos 键名倒序（字典序）输出。上游把版本按升序写在前面、
    // 26.x 追加在末尾（实测真实响应最后 8 个键即 26.1…26.3），故反向后 26.x 在前
    expect(res.body.data.versions).toEqual(['26.2', '26.3', '1.20.1', '1.21.4']);
    // 断言意图而不只是全量相等：26.x 必须在列，否则「能在 26.3 上用 Forge」不可达
    expect(res.body.data.versions).toContain('26.3');
  });

  it('forge：非版本号形态的 promos 键被丢弃（不把脏键塞进版本下拉）', async () => {
    httpState.jsonTable = {
      promotions_slim: {
        promos: {
          '1.21.4-latest': '51.0.0',
          'not-a-version-latest': '1.0',
          '26.3-recommended': '66.1.0',
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=forge');

    expect(res.status).toBe(200);
    expect(res.body.data.versions).toEqual(['26.3', '1.21.4']);
  });

  it('未知 type：如实 400（不再透传给库「什么都能答」）', async () => {
    const { app } = buildApp();

    const res = await request(app).get('/api/versions?type=quilt');

    expect(res.status).toBe(400);
  });
});

/* 磁盘余量预检：磁盘满时服务端不是干净报错——jar 写一半、世界生成到一半、
   save 被截断（世界损坏的第一大诱因）。必须在 mkdir 之前拒绝，不放任何东西落盘。 */
describe('POST /instances/deploy · 磁盘余量预检', () => {
  it('余量不足时拒绝部署，且不创建实例目录', async () => {
    const statfsSpy = vi.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 1 });
    try {
      const { app } = buildApp();
      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'Disk Probe Server' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(res.body)).toContain('磁盘剩余空间不足');
      // 关键：拒绝发生在 mkdir 之前，实例目录不该存在
      const entries = fs.existsSync(testState.serversDir)
        ? fs.readdirSync(testState.serversDir)
        : [];
      expect(entries).toEqual([]);
    } finally {
      statfsSpy.mockRestore();
    }
  });
});

/* mcVersion 会被插值进上游 URL 路径（paper/purpur/forge 各自一种拼法），
   schema 只管类型与必填，形态白名单在路由层——与升级路由同一正则。 */
describe('POST /instances/deploy · mcVersion 形态白名单', () => {
  it.each([
    ['路径穿越', '../../etc'],
    ['斜杠', '1.21.4/../../x'],
    ['反斜杠', '1.21.4\\..'],
    ['空白', '1.21.4 '],
    ['URL 特殊字符', '1.21.4?x=1'],
    ['协议前缀', 'https://evil.test/1.21.4'],
  ])('%s 形态：400，且不创建实例目录、不查上游', async (_label, mcVersion) => {
    const { app, manager } = buildApp();
    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion, instanceName: 'Bad Version Server' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('Invalid mcVersion');
    // 拒绝发生在分配端口、登记部署、查上游之前：目录没建、注册表空、无进度事件
    const entries = fs.existsSync(testState.serversDir) ? fs.readdirSync(testState.serversDir) : [];
    expect(entries).toEqual([]);
    expect(manager.activeDeploys.size).toBe(0);
    expect(manager.emit).not.toHaveBeenCalled();
  });

  it('点分数字形态照常放行（1.21 / 1.21.4 / 265）', async () => {
    for (const mcVersion of ['1.21', '1.21.4', '265']) {
      const { app } = buildApp();
      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'paper', mcVersion, instanceName: 'Good Version Server' });
      // 上游夹具未就绪时是 502，此处只断言「没有被白名单拦下」
      expect(res.status).not.toBe(400);
    }
  });
});

describe('POST /instances/deploy · loaderVersion 形态白名单', () => {
  it.each([
    ['路径穿越', '../../evil'],
    ['斜杠', '0.16.14/../../x'],
    ['主机形态', 'evil.test'],
    ['用户信息前缀', 'x@evil.test'],
    ['查询串', '0.16.14?y=1'],
    ['协议前缀', 'https://evil.test/0.16.14'],
    ['空白', '0.16.14 '],
  ])('%s 形态：400，且不创建实例目录、不查上游', async (_label, loaderVersion) => {
    const { app, manager } = buildApp();
    const res = await request(app).post('/api/instances/deploy').send({
      type: 'fabric',
      mcVersion: '1.21.4',
      loaderVersion,
      instanceName: 'Bad Loader Server',
    });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('Invalid loaderVersion');
    const entries = fs.existsSync(testState.serversDir) ? fs.readdirSync(testState.serversDir) : [];
    expect(entries).toEqual([]);
    expect(manager.activeDeploys.size).toBe(0);
    expect(manager.emit).not.toHaveBeenCalled();
  });

  it('上游三种真实形态照常放行（0.20.1 / 0.3.7.111 / 0.10.6+build.214）', async () => {
    for (const loaderVersion of ['0.20.1', '0.3.7.111', '0.10.6+build.214']) {
      const { app } = buildApp();
      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'fabric', mcVersion: '1.21.4', loaderVersion, instanceName: 'Good Loader' });
      // 上游夹具未就绪时是 502，此处只断言「没有被白名单拦下」
      expect(res.status).not.toBe(400);
    }
  });
});

describe('POST /instances/deploy · 实例所有权', () => {
  const id = 'vanilla-00000001';

  beforeEach(() => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
  });

  it('部署并启动新实例时，保留运行中实例的对象、进程句柄和日志转发', async () => {
    const serverPath = path.join(testState.serversDir, id);
    fs.mkdirSync(serverPath);
    fs.writeFileSync(path.join(serverPath, 'server.jar'), JAR_BYTES);
    fs.writeFileSync(path.join(serverPath, 'eula.txt'), 'eula=true\n');
    testState.dbInstances.set(id, {
      id,
      name: '正在运行的实例',
      jarFile: 'server.jar',
      serverPath,
      port: 25567,
    });
    const { app, manager } = buildApp();
    const running = manager.getInstance(id);
    running.start();
    const child = running.process;
    vi.spyOn(instanceIds, 'generateInstanceId').mockReturnValueOnce('vanilla-00000002');
    const onLog = vi.fn();
    manager.on('instance:log', onLog);

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: '新实例',
      eula: true,
    });

    expect(res.status).toBe(200);
    const deployed = manager.getInstance(res.body.data.id);
    expect(deployed).toMatchObject({ name: '新实例', modLoader: 'vanilla', isRunning: true });
    expect(deployed.process).not.toBe(child);
    expect(manager.getInstance(id) === running, '新部署不得替换运行中的实例').toBe(true);
    expect(manager.getRunningInstances().map((instance) => instance.id)).toEqual([
      id,
      res.body.data.id,
    ]);
    expect(manager.getInstance(id).process).toBe(child);
    child.stdout.emit('data', Buffer.from('仍由面板接收的日志\n'));
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: id, text: '仍由面板接收的日志' }),
    );
  });

  it('分配端口同时避开 DB 旧端口与磁盘上的实时 server-port', async () => {
    const existingId = 'vanilla-00000003';
    const existingPath = path.join(testState.serversDir, existingId);
    fs.mkdirSync(existingPath);
    fs.writeFileSync(
      path.join(existingPath, 'server.properties'),
      `server-port=${GAME_PORT_START + 1}\n`,
    );
    testState.dbInstances.set(existingId, {
      id: existingId,
      name: '端口已漂移的实例',
      serverPath: existingPath,
      port: GAME_PORT_START,
    });
    const { app, manager } = buildApp();
    expect(manager.getInstance(existingId).properties['server-port']).toBe(
      String(GAME_PORT_START + 1),
    );
    vi.spyOn(instanceIds, 'generateInstanceId').mockReturnValueOnce('vanilla-00000002');

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: '端口对账部署',
    });

    expect(res.status).toBe(200);
    const deployedId = res.body.data.id;
    // DB 记 25567、磁盘实时为 25568：两个都占用，新实例只能拿 25569
    expect(InstanceModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ id: deployedId, port: GAME_PORT_START + 2 }),
    );
    expect(
      fs.readFileSync(path.join(testState.serversDir, deployedId, 'server.properties'), 'utf8'),
    ).toContain(`server-port=${GAME_PORT_START + 2}`);
  });

  it('部署跳过已占用的游戏端口、RCON 端口和停机实例的新配置端口', async () => {
    const existingPath = path.join(testState.serversDir, id);
    fs.mkdirSync(existingPath);
    testState.dbInstances.set(id, { id, name: '停机实例', serverPath: existingPath });
    const { app } = buildApp();
    fs.writeFileSync(
      path.join(existingPath, 'server.properties'),
      `server-port=${GAME_PORT_START + 2}\nrcon.port=${rconPortFor(GAME_PORT_START + 3)}\n`,
    );
    const busy = new Set([GAME_PORT_START, rconPortFor(GAME_PORT_START + 1)]);
    probeBindable.mockImplementation(async (port) => !busy.has(port));
    try {
      const res = await request(app).post('/api/instances/deploy').send({
        type: 'vanilla',
        mcVersion: '1.21.4',
        instanceName: '可用端口对',
      });
      expect(res.status).toBe(200);
      expect(InstanceModel.getById(res.body.data.id)?.port).toBe(GAME_PORT_START + 4);
    } finally {
      probeBindable.mockResolvedValue(true);
    }
  });

  it('DB 的 serverPath 过期时，按同名磁盘目录恢复实例', () => {
    const existingId = 'vanilla-00000004';
    const actualPath = path.join(testState.serversDir, existingId);
    fs.mkdirSync(actualPath);
    fs.writeFileSync(
      path.join(actualPath, 'instance.json'),
      JSON.stringify({ id: existingId, name: '磁盘旧配置', type: 'paper' }),
    );
    testState.dbInstances.set(existingId, {
      id: existingId,
      name: '数据库配置',
      serverPath: path.join(testState.serversDir, '已搬走的旧目录'),
      port: GAME_PORT_START + 4,
    });

    const { manager } = buildApp();
    const instance = manager.getInstance(existingId);

    expect(instance.serverPath).toBe(actualPath);
    // 目录名只修正路径，配置仍以 DB 为准
    expect(instance.name).toBe('数据库配置');
    expect(InstanceModel.migrateFromJson).not.toHaveBeenCalled();
  });

  it('磁盘存在同 ID 副本时，实例仍使用有效的 DB 路径', () => {
    const serverPath = path.join(testState.serversDir, id);
    const copyPath = path.join(testState.serversDir, '副本');
    fs.mkdirSync(serverPath);
    fs.mkdirSync(copyPath);
    fs.writeFileSync(path.join(copyPath, 'instance.json'), JSON.stringify({ id, name: '副本' }));
    testState.dbInstances.set(id, { id, name: '已登记', serverPath });

    expect(new MCServerManager().getInstance(id)?.serverPath).toBe(serverPath);
  });

  it('DB 路径指向另一个实例时，改用唯一匹配该 ID 的目录', () => {
    const wrongPath = path.join(testState.serversDir, 'vanilla-00000009');
    const actualPath = path.join(testState.serversDir, id);
    for (const [directory, instanceId] of [
      [wrongPath, 'vanilla-00000009'],
      [actualPath, id],
    ]) {
      fs.mkdirSync(directory);
      fs.writeFileSync(
        path.join(directory, 'instance.json'),
        JSON.stringify({ id: instanceId, name: instanceId }),
      );
    }
    testState.dbInstances.set(id, { id, name: '已登记', serverPath: wrongPath });

    expect(new MCServerManager().getInstance(id)?.serverPath).toBe(actualPath);
  });

  it('只剩 DB 记录时不重建已删除的实例目录', () => {
    const serverPath = path.join(testState.serversDir, id);
    testState.dbInstances.set(id, { id, name: '已删除', serverPath });

    expect(new MCServerManager().getInstance(id)).toBeUndefined();
    expect(fs.existsSync(serverPath)).toBe(false);
  });

  it('没有 DB 记录且存在同 ID 的多个目录时不猜测归属', () => {
    for (const dir of [id, '副本']) {
      const target = path.join(testState.serversDir, dir);
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'instance.json'), JSON.stringify({ id, name: dir }));
    }

    expect(new MCServerManager().getInstance(id)).toBeUndefined();
    expect(InstanceModel.migrateFromJson).not.toHaveBeenCalled();
  });

  it('失败清理时目录删不掉：移除 instance.json，并在 502 响应中报告清理异常', async () => {
    const deployedId = 'vanilla-00000006';
    vi.spyOn(instanceIds, 'generateInstanceId').mockReturnValueOnce(deployedId);
    const { app, manager } = buildApp();
    vi.spyOn(manager, 'createInstance').mockImplementationOnce(() => {
      throw new Error('register failed');
    });
    const instancePath = path.join(testState.serversDir, deployedId);
    const actualRmSync = fs.rmSync.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (path.resolve(String(target)) === path.resolve(instancePath)) {
        const err = new Error('EPERM: operation not permitted');
        err.code = 'EPERM';
        throw err;
      }
      return actualRmSync(target, options);
    });

    try {
      const res = await request(app).post('/api/instances/deploy').send({
        type: 'vanilla',
        mcVersion: '1.21.4',
        instanceName: '清理失败部署',
      });

      expect(res.status).toBe(502);
      expect(res.body.message).toContain('register failed');
      expect(res.body.details?.cleanup).toContain('实例目录未能删除');
      // 目录可能因句柄占用删不掉，但恢复入口必须移除——否则重启会把它迁移成幽灵实例
      expect(fs.existsSync(instancePath)).toBe(true);
      expect(fs.existsSync(path.join(instancePath, 'instance.json'))).toBe(false);
      expect(InstanceModel.delete).toHaveBeenCalledWith(deployedId);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it('生成的 ID 已被磁盘目录占用时，不接管或清理该目录', async () => {
    vi.spyOn(instanceIds, 'generateInstanceId').mockReturnValue(id);
    const serverPath = path.join(testState.serversDir, id);
    fs.mkdirSync(serverPath);
    fs.writeFileSync(path.join(serverPath, 'server.jar'), '既有实例文件');
    const { app, manager } = buildApp();

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: '重名目录部署',
    });

    expect(res.status).toBe(409);
    expect(fs.readFileSync(path.join(serverPath, 'server.jar'), 'utf8')).toBe('既有实例文件');
    expect(InstanceModel.create).not.toHaveBeenCalled();
    expect(manager.getInstance(id)).toBeUndefined();
    expect(manager.emit).not.toHaveBeenCalled();
  });

  it('拒绝用同一 ID 重新注册实例', () => {
    const { manager } = buildApp();
    const instance = manager.createInstance({ id, name: '已登记', jarFile: 'server.jar' });

    expect(() => manager.createInstance({ id, name: '待创建', jarFile: 'server.jar' })).toThrow(
      expect.objectContaining({ code: 40919 }),
    );
    expect(manager.getInstance(id)).toBe(instance);
  });

  it('DB 已占用 ID 时，部署在取得目录前拒绝', async () => {
    const { app } = buildApp();
    testState.dbInstances.set(id, { id, name: '已登记' });
    vi.spyOn(instanceIds, 'generateInstanceId').mockReturnValue(id);

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: '待创建',
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe(40919);
    expect(AuditLogModel.create).not.toHaveBeenCalled();
    expect(fs.readdirSync(testState.serversDir)).toEqual([]);
  });

  it('游戏端口段已分配完时，报告冲突而不留下半成品', async () => {
    const { app } = buildApp();
    InstanceModel.getAll.mockReturnValueOnce(
      Array.from({ length: GAME_PORT_COUNT }, (_, i) => ({
        id: `occupied-${i}`,
        port: GAME_PORT_START + i,
      })),
    );

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: '无空闲端口',
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe(40920);
    expect(res.body.message).toContain('请先卸载不用的实例');
    expect(InstanceModel.create).not.toHaveBeenCalled();
    expect(fs.readdirSync(testState.serversDir)).toEqual([]);
  });
});

describe('POST /instances/deploy · Paper 主链', () => {
  function setPaperChain({ builds = null, noDownloads = false, badSha = false } = {}) {
    let build;
    if (builds === null) {
      build = {
        id: 42,
        channel: 'STABLE',
        downloads: noDownloads
          ? {}
          : {
              'server:default': {
                name: 'paper-1.21.4-42.jar',
                url: `${PAPER_URL}/projects/paper/versions/1.21.4/builds/42/downloads/paper-1.21.4-42.jar`,
                checksums: { sha256: badSha ? 'deadbeef'.repeat(8) : JAR_SHA256 },
              },
            },
      };
      httpState.jsonTable = {
        'projects/paper/versions': { builds: [build] },
      };
    } else {
      httpState.jsonTable = { 'projects/paper/versions': { builds } };
    }
  }

  it('paper 全链成功：STABLE 构建选择 + checksums.sha256 校验通过 + 实例落盘/入库/complete 事件', async () => {
    // builds 混入更高 id 的非稳定通道：验证 channel 过滤优先于 id 排序
    setPaperChain({
      builds: [
        { id: 43, channel: 'SNAPSHOT', downloads: {} },
        {
          id: 42,
          channel: 'STABLE',
          downloads: {
            'server:default': {
              name: 'paper-1.21.4-42.jar',
              url: `${PAPER_URL}/d/42`,
              checksums: { sha256: JAR_SHA256 },
            },
          },
        },
        { id: 41, channel: 'STABLE', downloads: {} },
      ],
    });
    const { app, manager } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'Paper Chain Server', eula: true });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    const instanceId = res.body.data.id;
    expect(instanceId).toMatch(/^paper-[0-9a-f]{8}$/);
    expect(res.body.data).toMatchObject({
      type: 'paper',
      mcVersion: '1.21.4',
      maxMemory: '2G',
      javaVersion: '21',
    });

    const instancePath = `${testState.serversDir}/${instanceId}`;
    expect(fs.readFileSync(`${instancePath}/server.jar`)).toEqual(JAR_BYTES);
    expect(fs.readFileSync(`${instancePath}/eula.txt`, 'utf8')).toBe('eula=true\n');
    expect(fs.existsSync(`${instancePath}/instance.json`)).toBe(true);
    expect(InstanceModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: instanceId,
        name: 'Paper Chain Server',
        type: 'paper',
        mcVersion: '1.21.4',
      }),
    );

    const stages = manager.emit.mock.calls.map(([, evt]) => evt.stage);
    expect(stages[0]).toBe('download'); // 受理即入注册表的首事件
    expect(stages).toContain('download_complete');
    expect(stages).toContain('first_launch');
    expect(stages[stages.length - 1]).toBe('complete');
    // 终态（complete）只推送不写回：注册表不留残留（WS 补发只针对进行中）
    expect(manager.activeDeploys.get(instanceId)).toBeUndefined();
    expect(manager.activeDeploys.size).toBe(0);
  });

  it('paper：无可用构建（builds 空）→ 502 No Paper build found + 实例目录清理 + error 事件', async () => {
    setPaperChain({ builds: [] });
    const { app, manager } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'No Build Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('Deployment failed: No Paper build found for 1.21.4');
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false); // 失败路径清理
    const errEvt = manager.emit.mock.calls.map(([, evt]) => evt).find((e) => e.stage === 'error');
    expect(errEvt).toMatchObject({ stage: 'error', instanceId });
    // error 终态同样只推送不写回：注册表不留残留
    expect(manager.activeDeploys.get(instanceId)).toBeUndefined();
  });

  it('paper：build 无 downloads 字段 → 502（v2 拼接回退已随上游 sunset 移除，不得静默降级）', async () => {
    setPaperChain({ noDownloads: true });
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'No Download Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('No Paper build download');
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false);
  });

  it('paper：落盘摘要与上游 checksums.sha256 不符 → 502 integrity + 残留清理（fail-closed）', async () => {
    setPaperChain({ badSha: true });
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'Corrupt Jar Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('Download integrity check failed');
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false);
  });

  it('paper：下载体积超过 512MB 上限 → 即刻断流 + 502 exceeds size limit + 清理', async () => {
    setPaperChain(); // 正常 sha（校验不应到达——超限先中断）
    const overLimit = 512 * 1024 * 1024 + 1;
    httpState.streamImpl = (url, streamMod) => {
      const pt = new streamMod.PassThrough();
      queueMicrotask(() => {
        pt.emit('downloadProgress', { percent: 1.0, transferred: overLimit, total: overLimit });
      });
      return pt;
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'Oversize Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('exceeds size limit');
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false);
  });
});

describe('部署注册表终态语义', () => {
  function setPaperChain({ badSha = false } = {}) {
    httpState.jsonTable = {
      'projects/paper/versions': {
        builds: [
          {
            id: 42,
            channel: 'STABLE',
            downloads: {
              'server:default': {
                name: 'paper-1.21.4-42.jar',
                url: `${PAPER_URL}/d/42`,
                checksums: { sha256: badSha ? 'deadbeef'.repeat(8) : JAR_SHA256 },
              },
            },
          },
        ],
      },
    };
  }

  it('进行中阶段注册表随 stage 同步更新，终态不再写回（写入轨迹断言）', async () => {
    setPaperChain();
    const { app, manager } = buildApp();

    // 包装注册表 set 记录写入轨迹：终态 delete 后 Map 已清空，事后回放
    // emit.mock.calls 无法还原「事件发射时点」的注册表中间态，只有写入侧
    // 轨迹能证明 trackDeployProgress 的逐阶段写回行为
    const setTrace = [];
    const origSet = manager.activeDeploys.set.bind(manager.activeDeploys);
    manager.activeDeploys.set = (k, v) => {
      setTrace.push({ instanceId: k, ...v });
      return origSet(k, v);
    };

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'paper',
      mcVersion: '1.21.4',
      instanceName: 'Registry Life Server',
      eula: true,
    });
    expect(res.status).toBe(200);
    const instanceId = res.body.data.id;

    // 进行中阶段照常写注册表（受理 download → 进度 download → download_complete → first_launch）
    const stages = setTrace.map((t) => t.stage);
    expect(stages[0]).toBe('download');
    expect(stages).toContain('download_complete');
    expect(stages).toContain('first_launch');
    expect(setTrace.every((t) => t.instanceId === instanceId)).toBe(true);
    const progressEntry = setTrace.find((t) => t.stage === 'download' && t.percent > 0);
    expect(progressEntry).toMatchObject({ stage: 'download', percent: 0.5 });
    // 终态 complete 事件已发射，但从未触发 set（注册表只承载进行中阶段）
    expect(manager.emit.mock.calls.map(([, evt]) => evt.stage)).toContain('complete');
    expect(stages).not.toContain('complete');
    expect(stages).not.toContain('error');
    expect(manager.activeDeploys.size).toBe(0);
  });

  it('complete 终态后注册表为空：WS 连接建立补发零条终态事件（注册表消费语义）', async () => {
    setPaperChain();
    const { app, manager } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'Snapshot Server', eula: true });
    expect(res.status).toBe(200);
    const instanceId = res.body.data.id;

    // websocket.js 连接建立时遍历 activeDeploys.values() 补发——终态后注册表为空，
    // 等价于新连接不对已完成部署补发历史终态；进行中快照结构含完整 meta 归属
    expect(manager.activeDeploys.size).toBe(0);
    const inFlightEvt = manager.emit.mock.calls
      .map(([, evt]) => evt)
      .find((e) => e.stage === 'first_launch');
    expect(inFlightEvt).toMatchObject({
      instanceId,
      instanceName: 'Snapshot Server',
      type: 'paper',
      mcVersion: '1.21.4',
    });
  });

  it('sha 校验失败 → error 终态事件发射时点注册表已清空（失败路径 delete 先于 emit）', async () => {
    setPaperChain({ badSha: true });
    const { app, manager } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'paper', mcVersion: '1.21.4', instanceName: 'Sha Fail Server' });
    expect(res.status).toBe(502);
    const instanceId = lastDeployInstanceId();

    // download 首事件已写入 entry（受理即入注册表），sha 校验失败进入 catch：
    // :580 delete 先清 entry，:581 error 终态只推送不写回——发射时点注册表必为空
    const downloadEvt = manager.emit.mock.calls
      .map(([, evt]) => evt)
      .find((e) => e.stage === 'download');
    expect(downloadEvt).toMatchObject({ instanceId });
    expect(manager.emit.mock.calls.find(([, evt]) => evt.stage === 'error')).toBeTruthy();
    expect(manager.activeDeploys.get(instanceId)).toBeUndefined();
    expect(manager.activeDeploys.size).toBe(0);
  });
});

describe('POST /instances/deploy · 下载异常与核心回退', () => {
  it('httpStream 中途 error → 502 + 残留清理', async () => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
    httpState.streamImpl = (url, streamMod) => {
      const pt = new streamMod.PassThrough();
      queueMicrotask(() => pt.emit('error', new Error('socket hang up')));
      return pt;
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Stream Error Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('socket hang up');
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false);
  });

  it('上游响应指向非白名单域 → 502 Download host not allowed，且不留实例目录', async () => {
    // 部署路径的域断言必须真的接在链路上：只测守卫函数本身，删掉这处调用不会变红
    testState.latestBuild = {
      downloads: { application: { url: 'https://evil.example.com/jar/server.jar' } },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Poisoned Host Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('Download host not allowed: evil.example.com');
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false);
  });

  it('自定义类型（fabric/forge）的域按类型放行，不被 vanilla 的集合误伤', async () => {
    testState.latestBuild = {
      downloads: {
        application: { url: 'https://maven.minecraftforge.net/jar/forge-installer.jar' },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'forge', mcVersion: '1.21.4', instanceName: 'Forge Host Server' });

    // 域放行 ⇒ 不会因白名单被拒（后续可能因别的原因此失败，但错误信息不是域拒绝）
    expect(res.body.message || '').not.toContain('Download host not allowed');
  });

  it('vanilla：摘要只认 Piston 的 sha1 —— 不符即 502，不再有 hashType 回退放行', async () => {
    // 摘要只有一个来源：与升级共用 Piston 解析后的 `downloads.server.sha1`。按 hashType 在
    // `artifact.hash || build.sha256 || build.sha1` 之间回退会让「读到哪个字段」随上游形状
    // 漂移，认不出算法时还会**静默跳过校验**；给一个不相符的摘要必须**报错**而不是放行。
    const wrongSha1 = crypto.createHash('sha1').update('别的字节').digest('hex');
    testState.latestBuild = {
      downloads: {
        application: {
          url: 'https://piston-data.mojang.com/jar/server.jar',
          hash: wrongSha1,
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Vanilla Bad Sha1 Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/integrity check failed/);
  });

  it('vanilla：真实 hashType=sha1 → 按 sha1 算法校验通过', async () => {
    const jarSha1 = crypto.createHash('sha1').update(JAR_BYTES).digest('hex');
    testState.latestBuild = {
      downloads: {
        application: {
          url: 'https://piston-data.mojang.com/jar/server.jar',
          hash: jarSha1,
          hashType: 'sha1',
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Vanilla Sha1 Server' });

    expect(res.status).toBe(200);
    expect(fs.readFileSync(`${testState.serversDir}/${res.body.data.id}/server.jar`)).toEqual(
      JAR_BYTES,
    );
  });

  it('maxMemory 用 M 单位：最小堆按同一单位折算，不产生 NaNG', async () => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
    const { app } = buildApp();

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: 'MB Memory Server',
      maxMemory: '3072M',
    });

    expect(res.status).toBe(200);
    const config = JSON.parse(
      fs.readFileSync(`${testState.serversDir}/${res.body.data.id}/instance.json`, 'utf8'),
    );
    expect(config.maxMemory).toBe('3072M');
    expect(config.minMemory).toBe('1536M');
  });

  it('maxMemory 缺单位 → 400 且不落盘（避免创建永远起不来的实例）', async () => {
    const { app } = buildApp();

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: 'Bad Memory Server',
      maxMemory: '2.5',
    });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('Invalid maxMemory');
    expect(fs.readdirSync(testState.serversDir)).toHaveLength(0);
  });

  it('purpur：真实 hashType=md5 → 按 md5 校验通过（上游只给 md5）', async () => {
    const jarMd5 = crypto.createHash('md5').update(JAR_BYTES).digest('hex');
    testState.latestBuild = {
      downloads: {
        application: {
          url: 'https://api.purpurmc.org/jar/purpur.jar',
          hash: jarMd5,
          hashType: 'md5',
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'purpur', mcVersion: '1.21.4', instanceName: 'Purpur Md5 Server' });

    expect(res.status).toBe(200);
  });

  it('purpur：md5 不匹配 → 502（证明 md5 确实被校验，而非当作无摘要放行）', async () => {
    testState.latestBuild = {
      downloads: {
        application: {
          url: 'https://api.purpurmc.org/jar/purpur.jar',
          hash: 'f'.repeat(32),
          hashType: 'md5',
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'purpur', mcVersion: '1.21.4', instanceName: 'Purpur Md5 Mismatch' });

    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/integrity check failed/);
  });

  it('摘要不匹配 → 502 且清理残留（fail-closed，不静默落盘损坏 jar）', async () => {
    testState.latestBuild = {
      downloads: {
        application: {
          url: 'https://piston-data.mojang.com/jar/server.jar',
          // 故意给错的摘要：真实字节与之不符
          hash: crypto.createHash('sha256').update('different-payload').digest('hex'),
          hashType: 'sha256',
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Integrity Mismatch Server' });

    expect(res.status).toBe(502);
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false);
    expect(InstanceModel.create).not.toHaveBeenCalled();
  });

  it('上游未给 sha1 → 按无摘要处理并照常部署（判据是字段在不在，不是算法认不认）', async () => {
    // 「跳过校验」的判据是「Piston 有没有给 sha1」，不是「算法认不认」。
    // 这一支仍然必须存在：Piston 偶尔不给摘要时不能把部署卡死，但也不能拿别的字段顶替。
    testState.latestBuild = {
      downloads: {
        application: {
          url: 'https://piston-data.mojang.com/jar/server.jar',
          // 不给 hash ⇒ 合成的 Piston 详情里就没有 sha1
        },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'No Digest Server' });

    expect(res.status).toBe(200);
    expect(fs.readFileSync(`${testState.serversDir}/${res.body.data.id}/server.jar`)).toEqual(
      JAR_BYTES,
    );
  });

  it('fabric：core 失败 → 回退 meta.fabricmc 直链（loaderVersion 缺省取上游最新稳定版）下载成功', async () => {
    testState.mcCoreThrow = true;
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'fabric', mcVersion: '1.21.4', instanceName: 'Fabric Fallback Server' });

    expect(res.status).toBe(200);
    const { httpStream } = await import('../src/utils/http-client.js');
    expect(httpStream.mock.calls[0][0]).toBe(
      'https://meta.fabricmc.net/v2/versions/loader/1.21.4/0.20.1/1.0.1/server/jar',
    );
  });

  it('fabric：core 失败 + 显式 loaderVersion → 回退 URL 携带指定 loader', async () => {
    testState.mcCoreThrow = true;
    const { app } = buildApp();

    await request(app).post('/api/instances/deploy').send({
      type: 'fabric',
      mcVersion: '1.21.4',
      instanceName: 'Fabric Loader Server',
      loaderVersion: '0.16.14',
    });

    const { httpStream } = await import('../src/utils/http-client.js');
    expect(httpStream.mock.calls[0][0]).toContain('/0.16.14/');
  });

  it('purpur：/latest 未给 build → 退到 latest/download（有 build 时必须用具体构建号）', async () => {
    // 用具体构建号的原因是：查询到的摘要与实际下载的构建必须是同一个，
    // 否则中间发新构建时会拿旧摘要校验新文件、对正常文件报完整性失败。
    testState.purpurBuild = null;
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'purpur', mcVersion: '1.21.4', instanceName: 'Purpur Fallback Server' });

    expect(res.status).toBe(200);
    const { httpStream } = await import('../src/utils/http-client.js');
    expect(httpStream.mock.calls[0][0]).toBe(
      'https://api.purpurmc.org/v2/purpur/1.21.4/latest/download',
    );
    testState.purpurBuild = undefined;
  });

  it('purpur：/latest 给了 build → 用具体构建号下载（与摘要同源）', async () => {
    testState.purpurBuild = 2416;
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'purpur', mcVersion: '1.21.4', instanceName: 'Purpur Build Server' });

    expect(res.status).toBe(200);
    const { httpStream } = await import('../src/utils/http-client.js');
    expect(httpStream.mock.calls[0][0]).toBe(
      'https://api.purpurmc.org/v2/purpur/1.21.4/2416/download',
    );
  });

  it('forge：安装器退出后未产出入口 jar → 报可换版本的错误，不猜一个 jar', async () => {
    // forge-installer.jar 下载后 spawn --installServer 假进程 exit0，
    // 目录中除 installer 外无 forge-*.jar → 查找失败抛错
    testState.latestBuild = {
      downloads: {
        application: { url: 'https://maven.minecraftforge.net/jar/forge-installer.jar' },
      },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'forge', mcVersion: '1.21.4', instanceName: 'Forge Missing Jar Server' });

    expect(res.status).toBe(502);
    // 断言的是「给出路」而不是某句字面：用户必须能读到该换哪个版本，
    // 而不是「产物形态与预期不符」这种面板内部说法
    expect(res.body.message).toMatch(/较新的游戏版本/);
    const instanceId = lastDeployInstanceId();
    expect(fs.existsSync(`${testState.serversDir}/${instanceId}`)).toBe(false);
  });

  it('mkdirSync 失败 → 502 且不产生审计（受理前置失败）', async () => {
    const { app, manager } = buildApp();
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Mkdir Fail Server' });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('EACCES');
    expect(AuditLogModel.create).not.toHaveBeenCalled(); // 目录未建，流程未受理
    expect(manager.emit.mock.calls.map(([, evt]) => evt.stage)).toContain('error');
    expect(mkdirSpy).toHaveBeenCalled();
  });

  it('写库失败时实例仍可管理并保留端口，面板重启可从磁盘恢复记录', async () => {
    testState.dbCreateError = new Error('SQLITE_BUSY: database is locked');
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
    const { app, manager } = buildApp();
    const deploy = (instanceName) =>
      request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName });

    const first = await deploy('待恢复实例');
    expect(first.status).toBe(200);
    const { id } = first.body.data;
    expect(first.body.data.warnings.join()).toContain('实例未能写入数据库');
    expect(manager.getInstance(id).properties['server-port']).toBe('25567');
    expect(InstanceModel.getById(id)).toBeUndefined();

    testState.dbCreateError = null;
    const second = await deploy('另一实例');
    expect(second.status).toBe(200);
    expect(InstanceModel.getById(second.body.data.id).port).toBe(25568);

    const restartedManager = new MCServerManager();
    expect(restartedManager.getInstance(id).properties['server-port']).toBe('25567');
    expect(InstanceModel.getById(id).port).toBe(25567);
  });
});

describe('generateServerProperties 落盘契约', () => {
  it('server-port 取自分配器首个空闲端口，rcon.port 落在独立段 + 16 位随机密码', async () => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Props Contract Server' });

    expect(res.status).toBe(200);
    const instanceId = res.body.data.id;
    const props = fs.readFileSync(
      `${testState.serversDir}/${instanceId}/server.properties`,
      'utf8',
    );

    // 首个实例拿段内第一个端口；rcon 在独立段，与 game 端口不重叠
    const gamePort = 25567;
    expect(props).toContain(`server-port=${gamePort}`);
    expect(props).toContain(`rcon.port=${35575}`);
    expect(props).toContain('enable-rcon=true');
    expect(props).toContain('online-mode=true');
    // 白名单默认值与 MC 26.3 上游默认一致（true），与其余键同源
    expect(props).toContain('white-list=true');
    const pwd = props.match(/^rcon\.password=([0-9a-f]+)$/m);
    expect(pwd).not.toBeNull();
    expect(pwd[1]).toHaveLength(16);
  });

  it('instance.json 与 eula.txt 契约（已同意 EULA 时部署产物可直接启动）', async () => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
    const { app } = buildApp();

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: 'Eula Contract Server',
      eula: true,
    });

    const instanceId = res.body.data.id;
    expect(fs.readFileSync(`${testState.serversDir}/${instanceId}/eula.txt`, 'utf8')).toBe(
      'eula=true\n',
    );
    const cfg = JSON.parse(
      fs.readFileSync(`${testState.serversDir}/${instanceId}/instance.json`, 'utf8'),
    );
    expect(cfg).toMatchObject({
      id: instanceId,
      name: 'Eula Contract Server',
      type: 'vanilla',
      jarFile: 'server.jar',
      maxMemory: '2G',
      minMemory: '1G',
      javaPath: 'java',
    });
  });

  it('未同意 EULA（字段缺省）：写 eula=false、跳过首启，部署仍成功', async () => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
    const { app, manager } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'No Consent Server' });

    expect(res.status).toBe(200);
    const instanceId = res.body.data.id;
    // 面板不得代替用户表达同意：未同意即 eula=false，且 MC 首启强制要求 true 故必须跳过
    expect(fs.readFileSync(`${testState.serversDir}/${instanceId}/eula.txt`, 'utf8')).toBe(
      'eula=false\n',
    );
    const stages = manager.emit.mock.calls.map(([, evt]) => evt.stage);
    expect(stages).not.toContain('first_launch');
    expect(stages[stages.length - 1]).toBe('complete');
  });

  it('未同意 EULA（显式 false）：同样写 eula=false 且不首启', async () => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
    const { app, manager } = buildApp();

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: 'Explicit Decline Server',
      eula: false,
    });

    expect(res.status).toBe(200);
    const instanceId = res.body.data.id;
    expect(fs.readFileSync(`${testState.serversDir}/${instanceId}/eula.txt`, 'utf8')).toBe(
      'eula=false\n',
    );
    expect(manager.emit.mock.calls.map(([, evt]) => evt.stage)).not.toContain('first_launch');
  });
});

describe('runFirstLaunch 首启行为', () => {
  beforeEach(() => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
  });

  it('首启退出码非 0，即使有 logs 目录也返回告警', async () => {
    testState.spawnBehavior = 'exit1-with-logs';
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Exit1 Server', eula: true });

    expect(res.status).toBe(200);
    expect(res.body.data.warnings).toEqual([expect.stringContaining('退出码 1')]);
  });

  it('首启 spawn 出错时把错误交给部署告警', async () => {
    testState.spawnBehavior = 'error';
    const { app } = buildApp();

    const res = await request(app).post('/api/instances/deploy').send({
      type: 'vanilla',
      mcVersion: '1.21.4',
      instanceName: 'Spawn Error Server',
      eula: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.data.warnings).toEqual([expect.stringContaining('spawn java ENOENT')]);
  });

  it('首启超时终止后未确认退出 → 失败且不注册实例', async () => {
    testState.spawnBehavior = 'hang';
    testState.onFirstLaunch = (proc) => {
      proc.pid = undefined;
    };
    const { app, manager } = buildApp();
    const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
    const pending = Promise.resolve(
      request(app).post('/api/instances/deploy').send({
        type: 'vanilla',
        mcVersion: '1.21.4',
        instanceName: 'Timeout Failure',
        eula: true,
      }),
    );

    let timeoutCall = null;
    for (let i = 0; i < 200 && !timeoutCall; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      timeoutCall = setTimeoutSpy.mock.calls.find(([, ms]) => ms === 60000) || null;
    }
    expect(timeoutCall).not.toBeNull();
    const callIdx = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 60000);
    clearTimeout(setTimeoutSpy.mock.results[callIdx].value);
    timeoutCall[0]();
    const confirmIdx = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 5000);
    expect(confirmIdx).toBeGreaterThanOrEqual(0);
    clearTimeout(setTimeoutSpy.mock.results[confirmIdx].value);
    setTimeoutSpy.mock.calls[confirmIdx][0]();

    const res = await pending;
    const deployedId = lastDeployInstanceId();
    const directory = path.join(testState.serversDir, deployedId);
    expect(res.status).toBe(502);
    expect(res.body.message).toContain('未确认进程退出');
    expect(manager.getInstance(deployedId)).toBeUndefined();
    expect(InstanceModel.create).not.toHaveBeenCalled();
    expect(fs.existsSync(directory)).toBe(true);
    expect(fs.existsSync(path.join(directory, 'instance.json'))).toBe(false);
  });

  it('首启 60s 超时 → 按进程组终止（kill(-pid, SIGKILL)）+ 单进程兜底 + 部署完成', async () => {
    // 进程树终止按 process.platform 分支：win32 走 taskkill /T，其他平台走 kill(-pid)。
    // 本用例断言的是后者，固定 platform 才能在任意宿主覆盖该分支（CI 在 Linux 真跑同一路径）。
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      testState.spawnBehavior = 'hang';
      const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);
      const { app } = buildApp();

      const setTimeoutSpy = vi.spyOn(global, 'setTimeout');
      const pending = request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Timeout Server', eula: true });
      // supertest Test 为惰性 thenable：Promise.resolve 触发 then → 立即发起请求
      const inflight = Promise.resolve(pending);

      // 轮询等待 runFirstLaunch 注册 60s 首启定时器（真实 IO 链在 tmp 目录毫秒级完成）
      let timeoutCall = null;
      for (let i = 0; i < 200 && !timeoutCall; i++) {
        await new Promise((r) => setTimeout(r, 5));
        timeoutCall = setTimeoutSpy.mock.calls.find(([, ms]) => ms === 60000) || null;
      }
      expect(timeoutCall, 'runFirstLaunch 应注册 60s 首启定时器').not.toBeNull();

      const callIdx = setTimeoutSpy.mock.calls.findIndex(([, ms]) => ms === 60000);
      clearTimeout(setTimeoutSpy.mock.results[callIdx].value);
      timeoutCall[0]();

      const { spawn } = await import('child_process');
      const firstProcess = spawn.mock.results[0].value;
      expect(killSpy).toHaveBeenCalledWith(-42424, 'SIGKILL');
      expect(firstProcess.kill).toHaveBeenCalledWith('SIGKILL');
      expect(InstanceModel.create).not.toHaveBeenCalled();
      firstProcess.emit('exit', null, 'SIGKILL');

      const res = await inflight;
      expect(res.status).toBe(200);
      expect(res.body.data.warnings).toContainEqual(expect.stringContaining('首次启动超时'));
    } finally {
      Object.defineProperty(process, 'platform', origPlatform);
    }
  });
  /* 勾了 EULA 就是「我要开服」，不是「我要生成世界」：首启只生成配置就退出，
     部署完停在「已停止」会让用户以为已经开好、去发地址，结果没人连得上 */
  describe('勾选 EULA 后部署完成即启动', () => {
    it('已同意 EULA：部署结束后实例进入运行态', async () => {
      testState.latestBuild = {
        downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
      };
      const { app, manager } = buildApp();

      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Auto Start', eula: true });

      expect(res.status).toBe(200);
      const inst = manager.getInstance(res.body.data.id);
      expect(inst.isRunning).toBe(true);
      expect(inst.process).not.toBeNull();
      expect(InstanceModel.update).toHaveBeenCalledWith(res.body.data.id, { status: 'running' });
    });

    it('未同意 EULA：不启动（不能替用户表达同意）', async () => {
      testState.latestBuild = {
        downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
      };
      const { app, manager } = buildApp();

      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'No Auto', eula: false });

      expect(res.status).toBe(200);
      const inst = manager.getInstance(res.body.data.id);
      expect(inst.isRunning).toBe(false);
      expect(inst.process).toBeNull();
    });

    it('自动启动失败不阻断部署（实例已建好，可手动点启动）', async () => {
      testState.latestBuild = {
        downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
      };
      const { app, manager } = buildApp();
      vi.spyOn(MCServerInstance.prototype, 'start').mockImplementationOnce(() => {
        throw new Error('测试启动失败');
      });

      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Boom', eula: true });

      expect(res.status).toBe(200);
      // 不阻断部署 ≠ 可以假装启动成功：用户必须知道要去手动点一次
      expect(res.body.data.started).toBe(false);
      expect(res.body.data.warnings.join()).toContain('未能自动启动');
      expect(res.body.data.warnings.join()).toContain('手动启动');
      expect(manager.getInstance(res.body.data.id).isRunning).toBe(false);
    });

    it('自动启动异步失败时不登记运行态，保留已部署实例', async () => {
      testState.runtimeSpawnError = new Error('spawn java ENOENT');
      const { app, manager } = buildApp();
      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: '启动失败', eula: true });

      expect(res.status).toBe(200);
      expect(res.body.data.started).toBe(false);
      expect(res.body.data.warnings).toContainEqual(expect.stringContaining('spawn java ENOENT'));
      expect(manager.getInstance(res.body.data.id)?.isRunning).toBe(false);
      expect(InstanceModel.update).not.toHaveBeenCalledWith(res.body.data.id, {
        status: 'running',
      });
    });

    it('启动成功时 started 为 true 且没有启动相关警告', async () => {
      testState.latestBuild = {
        downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
      };
      const { app } = buildApp();

      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'OK', eula: true });

      expect(res.status).toBe(200);
      expect(res.body.data.started).toBe(true);
      expect(res.body.data.warnings).toEqual([]);
    });

    it('未同意 EULA 时 started 为 false 且不编造启动警告（本来就没打算启动）', async () => {
      testState.latestBuild = {
        downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
      };
      const { app } = buildApp();

      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'NoEula', eula: false });

      expect(res.status).toBe(200);
      expect(res.body.data.started).toBe(false);
      expect(res.body.data.warnings).toEqual([]);
    });
  });
  /* 自动启动要等 JVM 起来（实测约 2 分钟）。排在 complete 之后会让进度条先消失、
     界面静默一两分钟，用户以为卡死 */
  describe('自动启动的进度阶段', () => {
    it('发出 starting 且排在 complete 之前', async () => {
      testState.latestBuild = {
        downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
      };
      const { app, manager } = buildApp();

      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Stage Order', eula: true });

      expect(res.status).toBe(200);
      const stages = manager.emit.mock.calls
        .filter((c) => c[0] === 'deployProgress')
        .map((c) => c[1].stage);
      const startingAt = stages.indexOf('starting');
      const completeAt = stages.indexOf('complete');
      expect(startingAt).toBeGreaterThanOrEqual(0);
      expect(completeAt).toBeGreaterThan(startingAt);
    });

    it('未同意 EULA 时不发 starting（不会启动，就没有启动阶段）', async () => {
      testState.latestBuild = {
        downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
      };
      const { app, manager } = buildApp();

      const res = await request(app)
        .post('/api/instances/deploy')
        .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'No Stage', eula: false });

      expect(res.status).toBe(200);
      const stages = manager.emit.mock.calls
        .filter((c) => c[0] === 'deployProgress')
        .map((c) => c[1].stage);
      expect(stages).not.toContain('starting');
      expect(stages).toContain('complete');
    });
  });
});

/* 面板自供 Java：缺目标 Java 时自动下载并落地（用户零操作） */
describe('POST /instances/deploy · 面板自供 Java', () => {
  beforeEach(() => {
    testState.latestBuild = {
      downloads: { application: { url: 'https://piston-data.mojang.com/jar/server.jar' } },
    };
  });

  it('缺 Java 时先补齐并推 prepare_java 进度，实例落地面板自供路径', async () => {
    const suppliedPath = '/home/steve/mc/var/jre/21/bin/java';
    ensureJavaRuntime.mockImplementation(async (_major, opts) => {
      opts.onProgress?.(0.5);
      return suppliedPath;
    });
    const { app, manager } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Java Supply', eula: false });

    expect(res.status).toBe(200);
    expect(ensureJavaRuntime).toHaveBeenCalledWith(
      '21',
      expect.objectContaining({ mcVersion: '1.21.4' }),
    );
    const prepare = manager.emit.mock.calls
      .filter((c) => c[0] === 'deployProgress')
      .map((c) => c[1])
      .filter((p) => p.stage === 'prepare_java');
    expect(prepare.length).toBeGreaterThan(0);
    expect(prepare[0].percent).toBe(0.5);
    expect(prepare[0].detail).toBe('正在准备 Java 21…');
    expect(InstanceModel.create.mock.calls[0][0].javaPath).toBe(suppliedPath);
    expect(res.body.data.javaVersion).toBe('21');
  });

  it('Java 主版本以 jar 内 version.json 为准（不按 MC 版本号猜）', async () => {
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip();
    zip.addFile(
      'version.json',
      Buffer.from(JSON.stringify({ id: '1.21.4', java_version: 25, protocol_version: 1 })),
    );
    httpState.streamImpl = defaultStreamImpl(zip.toBuffer());
    const { app } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Jar Authority', eula: false });

    expect(res.status).toBe(200);
    // 推荐表（mock 恒返 '21'）被 jar 的 java_version=25 覆盖
    expect(ensureJavaRuntime).toHaveBeenCalledWith(
      '25',
      expect.objectContaining({ mcVersion: '1.21.4' }),
    );
    expect(res.body.data.javaVersion).toBe('25');
  });

  it('自动补齐失败 → 部署失败并回报可操作中文提示，不静默回落系统 java', async () => {
    const message =
      '无法自动准备 Java 21：Mojang 未提供 linux/arm64 平台的官方运行时，本平台需自行安装 Java 21 后重试';
    ensureJavaRuntime.mockImplementation(async () => {
      throw new Error(message);
    });
    const { app, manager } = buildApp();

    const res = await request(app)
      .post('/api/instances/deploy')
      .send({ type: 'vanilla', mcVersion: '1.21.4', instanceName: 'Java Missing', eula: false });

    expect(res.status).toBe(502);
    expect(res.body.message).toContain('无法自动准备 Java 21');
    const events = manager.emit.mock.calls
      .filter((c) => c[0] === 'deployProgress')
      .map((c) => c[1]);
    expect(events.find((p) => p.stage === 'error').error).toContain('无法自动准备 Java 21');
    // 一个后续阶段都不该出现：失败即终态，不能假装继续
    expect(events.some((p) => ['first_launch', 'starting', 'complete'].includes(p.stage))).toBe(
      false,
    );
  });
});
