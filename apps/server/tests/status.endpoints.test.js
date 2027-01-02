import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// /proc/stat 受控内容与 fs 真实实现引用（vi.hoisted 保证 mock 工厂提升后可用）
const __state = vi.hoisted(() => ({ procStatContent: null, actualFs: null }));

// ── Mock 隔离：SQLite 模型（InstanceModel + DELETE 依赖的 BackupModel）──
vi.mock('../src/db/index.js', () => ({
  getDb: vi.fn(),
  InstanceModel: {
    update: vi.fn(),
    delete: vi.fn(),
  },
  BackupModel: {
    deleteByInstance: vi.fn(),
    resetStaleInProgress: vi.fn(),
    findAll: vi.fn(),
  },
}));

vi.mock('../src/db/backup.model.js', async () => ({
  BackupModel: (await import('../src/db/index.js')).BackupModel,
}));

// recordAudit 捕获审计断言；AuditActions 保留真实枚举值
vi.mock('../src/utils/audit.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, recordAudit: vi.fn() };
});

// 备份快照清点替身：路由级用例只关心「清单空/非空」两态与回报内容；真实磁盘
// 行为（实例目录真删、备份目录与内容真留）由 instance-delete.safety.test.js
// 在系统临时目录里取证，避免用例读到工作区的真实 backups/servers
vi.mock('../src/services/backup-snapshot.service.js', () => ({
  listInstanceSnapshotDirs: vi.fn(() => []),
}));

// os：接管 5 个采样函数（spread actual 保留其余导出）
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    default: {
      ...actual.default,
      totalmem: vi.fn(),
      freemem: vi.fn(),
      cpus: vi.fn(),
      loadavg: vi.fn(),
      uptime: vi.fn(),
    },
  };
});

// fs：接管磁盘采样/文件存在与写入/删除相关函数（spread actual 保留其余导出）；
// readFileSync 仅 /proc/stat 路径受控（CPU 差分采样），其余转发真实实现
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal();
  __state.actualFs = actual.default;
  return {
    ...actual,
    default: {
      ...actual.default,
      statfsSync: vi.fn(),
      existsSync: vi.fn(),
      rmSync: vi.fn(),
      writeFileSync: vi.fn(),
      // 原子写（utils/fs-utils.js atomicWriteFile）由 writeFileSync(临时文件) +
      // renameSync(目标) 两步组成，两半都接管才能完整观测写入动作
      renameSync: vi.fn(),
      statSync: vi.fn(),
      readFileSync: vi.fn(),
    },
  };
});

import { createStatusRoutes } from '../src/routes/status.js';
import { MCServerInstance } from '../src/services/mc_server.js';
import { InstanceModel, BackupModel } from '../src/db/index.js';
import { recordAudit, AuditActions } from '../src/utils/audit.js';
import { listInstanceSnapshotDirs } from '../src/services/backup-snapshot.service.js';
import { errorHandler } from '../src/middleware/error_handler.js';
import { AppError, ErrorCodes } from '../src/utils/response.js';
import config from '../src/config.js';
import { __configureLogger, __resetLogger } from '../src/utils/logger.js';
import { panelErrorsSchema } from '@mc-commander/schemas';
import { crashArtifactHistorySchema, gamerulesResponseSchema } from '@mc-commander/schemas';
import { asInstance } from './helpers/msmp-instance.js';

const GB = 1024 * 1024 * 1024;
const INSTANCE_PATH = '/tmp/mc-test-s1';
const EULA_PATH = path.join(INSTANCE_PATH, 'eula.txt');

// statfsSync 采样样例：bsize 4096 × blocks 2621440 = 10GB，bfree 决定使用率
function statfsSample(bfree) {
  return { bsize: 4096, blocks: 2621440, bfree };
}

// world 端点共用实例 mock（properties 值均为 properties 文件文本字符串）
function makeWorldInstance(overrides = {}) {
  return {
    id: 's1',
    properties: {
      'level-name': 'survival-world',
      'level-type': 'minecraft:normal',
      difficulty: 'peaceful',
      'view-distance': '12',
      'simulation-distance': '8',
      'max-players': '30',
      'spawn-protection': '10',
      'max-world-size': '29999984',
      'allow-flight': 'false',
      hardcore: 'false',
      pvp: 'true',
      'white-list': 'false',
    },
    isRunning: true,
    isRconConnected: true,
    sendCommandWithResponse: vi.fn().mockResolvedValue('The game time is 24000 tick(s)'),
    readDifficulty: vi.fn().mockResolvedValue('hard'),
    _readSeedFromLevelDat: vi.fn().mockReturnValue('1234567890abcdef'),
    _getWorldSize: vi.fn().mockReturnValue(1.5),
    _readGameTypeFromLevelDat: vi.fn().mockReturnValue(null),
    _getLastSaveTime: vi.fn().mockReturnValue(null),
    players: new Map(),
    ...overrides,
  };
}

describe('Status Routes · 端点缺口收口', () => {
  let app;
  let mockManager;

  beforeEach(() => {
    // resetAllMocks：清实现（防降级用例的 throw 实现泄漏到后续用例），随后统一重设
    vi.resetAllMocks();
    __state.procStatContent = null;
    if (!__state.actualFs) throw new Error('fs actual not captured');

    os.totalmem.mockReturnValue(8 * GB);
    os.freemem.mockReturnValue(2 * GB);
    os.cpus.mockReturnValue([{}, {}, {}, {}]);
    os.loadavg.mockReturnValue([2.0, 1.0, 0.5]);
    os.uptime.mockReturnValue(7200);

    // fs mock 实现逐用例重置（clearAllMocks 不清实现，防用例间泄漏）
    fs.existsSync.mockImplementation(() => false);
    fs.rmSync.mockImplementation(() => {});
    fs.writeFileSync.mockImplementation(() => {});
    fs.statSync.mockImplementation((p, ...rest) => __state.actualFs.statSync(p, ...rest));
    fs.readFileSync.mockImplementation((p, ...rest) => {
      if (p === '/proc/stat' && __state.procStatContent !== null) {
        return __state.procStatContent;
      }
      return __state.actualFs.readFileSync(p, ...rest);
    });
    fs.statfsSync.mockImplementation((dir) => {
      if (dir === config.serversDir) return statfsSample(1048576); // 60%
      if (dir === config.dataDir) return statfsSample(524288); // 80%
      if (dir === config.backupsDir) return statfsSample(2359296); // 10%
      throw new Error('unexpected statfs path');
    });

    // BackupModel.findAll 默认空集（无进行中备份）——DELETE 互斥检查放行；
    // 备份互斥用例按需覆盖为分状态计数
    BackupModel.findAll.mockReturnValue({ backups: [], total: 0 });
    // 备份清单默认空（resetAllMocks 会清实现，逐用例重设）
    listInstanceSnapshotDirs.mockReturnValue([]);

    app = express();
    app.use(express.json());
    mockManager = {
      instances: new Map(),
      getAllInstances: vi.fn(),
      getInstance: vi.fn(),
    };
    app.use('/api', createStatusRoutes(mockManager));
    app.use(errorHandler); // 与生产一致：路由内部错误经全局 errorHandler 统一处理
  });

  // ── GET /system-stats：云服务器系统级资源占用（独立轮询端点）──
  describe('GET /api/system-stats', () => {
    // 本 describe 覆盖 Linux /proc/stat 语义（其他平台回退 loadavg 估算）。
    // 固定 platform 使任意宿主都能覆盖目标分支；CI 在 Linux 上真跑同一路径。
    let origPlatform;
    beforeEach(() => {
      origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', origPlatform);
    });

    it('成功：九字段精确断言（CPU 冷采样为 0 + 内存换算 + 磁盘三目录聚合降序 + 告警阈值下发）', async () => {
      __state.procStatContent = 'cpu  100 0 100 500 0 0 0 0 0 0';
      const res = await request(app).get('/api/system-stats');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.data).toEqual({
        cpuUsage: 0, // 首次采样无基准，返回 0
        memoryUsage: 6,
        totalMemory: 8,
        memoryPercent: 75,
        cpuCores: 4,
        loadAvg: [2.0, 1.0, 0.5],
        uptime: 7200,
        diskUsage: {
          // primary = 使用率最高者；all.sort 原地降序排列
          primary: { mountpoint: config.dataDir, totalGB: 10, usedGB: 8, percent: 80 },
          all: [
            { mountpoint: config.dataDir, totalGB: 10, usedGB: 8, percent: 80 },
            { mountpoint: config.serversDir, totalGB: 10, usedGB: 6, percent: 60 },
            { mountpoint: config.backupsDir, totalGB: 10, usedGB: 1, percent: 10 },
          ],
        },
        // 阈值随读数下发：前端据此判磁盘告警，不另写一份数字
        diskAlert: { warningPercent: 85, errorPercent: 95 },
        memoryAlert: { warningPercent: 90 },
      });
    });

    it('CPU 差分采样：两次请求间 /proc/stat 读数递增 → 按差分计算使用率', async () => {
      __state.procStatContent = 'cpu  100 0 100 500 0 0 0 0 0 0';
      await request(app).get('/api/system-stats'); // 建立采样基准
      __state.procStatContent = 'cpu  200 0 100 500 0 0 0 0 0 0';
      const res = await request(app).get('/api/system-stats');

      // totalDiff=100（user +100）、idleDiff=0 → usage=(100-0)/100*100=100
      expect(res.status).toBe(200);
      expect(res.body.data.cpuUsage).toBe(100);
    });

    it('/proc/stat 无 cpu 行 → 回退 loadavg/核心数近似估算', async () => {
      __state.procStatContent = 'intr 123456 0 0';
      const res = await request(app).get('/api/system-stats');

      // cores=4、loadavg[0]=2.0 → min(100, round((2.0/4)*100*10)/10)=50
      expect(res.status).toBe(200);
      expect(res.body.data.cpuUsage).toBe(50);
    });

    it('CPU 采样异常兜底：/proc/stat 读取抛错 → 返回 0 不中断响应', async () => {
      fs.readFileSync.mockImplementation((p) => {
        if (p === '/proc/stat') throw new Error('procfs unavailable');
        return __state.actualFs.readFileSync(p);
      });

      const res = await request(app).get('/api/system-stats');

      expect(res.status).toBe(200);
      expect(res.body.data.cpuUsage).toBe(0);
    });

    it('磁盘 10s 缓存窗口：第二次请求命中缓存，不再触发 statfsSync', async () => {
      await request(app).get('/api/system-stats');
      const callsAfterFirst = fs.statfsSync.mock.calls.length;

      const res = await request(app).get('/api/system-stats');
      expect(fs.statfsSync.mock.calls.length).toBe(callsAfterFirst);
      expect(res.body.data.diskUsage.primary.percent).toBe(80);
    });

    it('缓存过期 + statfsSync 全部异常 → diskUsage 降级 {primary:null, all:[]}', async () => {
      await request(app).get('/api/system-stats'); // 填充缓存

      // 前推 11s 打破 10s 缓存窗口，避免改模块内部状态
      const realNow = Date.now();
      const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 11000);
      try {
        fs.statfsSync.mockImplementation(() => {
          throw new Error('statfs unavailable');
        });
        const res = await request(app).get('/api/system-stats');
        expect(res.status).toBe(200);
        expect(res.body.data.diskUsage).toEqual({ primary: null, all: [] });
      } finally {
        spy.mockRestore();
      }
    });
  });

  // ── POST /instances/:id/stop：实例停止（整段缺口）──
  describe('POST /api/instances/:id/stop', () => {
    it('成功：stop 调用 + DB 状态同步 stopped + INSTANCE_STOP 审计', async () => {
      const instance = { id: 's1', stop: vi.fn() };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).post('/api/instances/s1/stop');

      expect(res.status).toBe(200);
      expect(res.body.data).toBeNull();
      expect(res.body.message).toBe('Server stopped');
      expect(instance.stop).toHaveBeenCalledTimes(1);
      expect(InstanceModel.update).toHaveBeenCalledWith('s1', { status: 'stopped' });
      expect(recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: 's1', action: AuditActions.INSTANCE_STOP }),
      );
    });

    it('404：实例不存在', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).post('/api/instances/s1/stop');

      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
      expect(InstanceModel.update).not.toHaveBeenCalled();
    });

    it('DB 状态同步失败降级：update 抛错仅警告，停止流程不受阻', async () => {
      const instance = { id: 's1', stop: vi.fn() };
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      InstanceModel.update.mockImplementation(() => {
        throw new Error('db down');
      });

      const res = await request(app).post('/api/instances/s1/stop');

      expect(res.status).toBe(200);
      expect(instance.stop).toHaveBeenCalledTimes(1);
      expect(recordAudit).toHaveBeenCalled();
    });
  });

  // ── POST /instances/:id/start 分支补口 ──
  describe('POST /api/instances/:id/start（分支补口）', () => {
    it('404：实例不存在', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).post('/api/instances/s1/start');

      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });

    it('EULA 未接受：eula.txt 不存在 → 403 EULA_NOT_ACCEPTED，不调用 start', async () => {
      const instance = { id: 's1', start: vi.fn(), serverPath: INSTANCE_PATH };
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      // existsSync 默认 false → eula.txt 不存在

      const res = await request(app).post('/api/instances/s1/start');

      expect(res.status).toBe(403);
      expect(res.body.code).toBe(40000);
      expect(res.body.message).toBe('EULA_NOT_ACCEPTED');
      expect(instance.start).not.toHaveBeenCalled();
    });

    it('DB 状态同步失败降级：EULA 已同意、update 抛错 → 仍 200 启动', async () => {
      const instance = { id: 's1', start: vi.fn(), serverPath: INSTANCE_PATH };
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      fs.existsSync.mockImplementation((p) => p === EULA_PATH);
      fs.readFileSync.mockImplementation((p) =>
        p === EULA_PATH ? 'eula=true\n' : __state.actualFs.readFileSync(p),
      );
      InstanceModel.update.mockImplementation(() => {
        throw new Error('db down');
      });

      const res = await request(app).post('/api/instances/s1/start');

      expect(res.status).toBe(200);
      expect(res.body.message).toBe('Server starting');
      expect(instance.start).toHaveBeenCalledTimes(1);
      expect(recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: 's1', action: AuditActions.INSTANCE_START }),
      );
    });
  });

  // ── POST /instances/:id/restart：实例重启（整段缺口）──
  describe('POST /api/instances/:id/restart', () => {
    it('成功：restart 调用 + INSTANCE_RESTART 审计 + Server restarting', async () => {
      const instance = { id: 's1', restart: vi.fn() };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).post('/api/instances/s1/restart');

      expect(res.status).toBe(200);
      expect(res.body.data).toBeNull();
      expect(res.body.message).toBe('Server restarting');
      expect(instance.restart).toHaveBeenCalledTimes(1);
      expect(recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: 's1', action: AuditActions.INSTANCE_RESTART }),
      );
    });

    it('旧进程退出未确认：返回 409，不记成功审计', async () => {
      const restart = vi.fn().mockRejectedValue(new AppError(ErrorCodes.INSTANCE_STOP_UNCONFIRMED));
      mockManager.getInstance.mockReturnValue(asInstance({ id: 's1', restart }));
      // 单独附加处理器，避免路由遗漏 await 时以未处理拒绝掩盖 HTTP 断言。
      const originalRestart = restart.getMockImplementation();
      restart.mockImplementation(() => {
        const result = originalRestart();
        result.catch(() => {});
        return result;
      });

      const res = await request(app).post('/api/instances/s1/restart');

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(40923);
      expect(recordAudit).not.toHaveBeenCalled();
    });

    it('404：实例不存在', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).post('/api/instances/s1/restart');

      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
      expect(recordAudit).not.toHaveBeenCalled();
    });
  });

  // ── POST /instances/:id/command 分支补口 ──
  describe('POST /api/instances/:id/command（分支补口）', () => {
    it('404：实例不存在（命令非空校验通过后）', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).post('/api/instances/s1/command').send({ command: 'list' });

      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });

    it('命令无可写通道时返回未送达，不依赖 RCON 配置位', async () => {
      const instance = {
        id: 's1',
        isRunning: true,
        isRconConnected: true,
        sendCommand: vi.fn().mockRejectedValue(new AppError(ErrorCodes.COMMAND_NOT_SENT)),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).post('/api/instances/s1/command').send({ command: 'say hi' });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe(50304);
    });

    it('RCON 连接正常时 sendCommand 抛错 → 重新抛出经全局 errorHandler 500', async () => {
      const instance = {
        id: 's1',
        isRunning: true,
        isRconConnected: true,
        sendCommand: vi.fn().mockRejectedValue(new Error('boom')),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).post('/api/instances/s1/command').send({ command: 'say hi' });

      expect(res.status).toBe(500);
      expect(res.body.message).toBe('Internal Server Error');
    });

    it('省略 source → 以 undefined 透传（sendCommand 自身默认 api，行为不变）', async () => {
      const instance = {
        id: 's1',
        isRunning: true,
        isRconConnected: true,
        sendCommand: vi.fn().mockResolvedValue('ok'),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      await request(app).post('/api/instances/s1/command').send({ command: 'list' });

      expect(instance.sendCommand).toHaveBeenCalledWith('list', { source: undefined });
    });

    it('source=replay → 透传给 sendCommand（命令史据此可辨认「重发」）', async () => {
      const instance = {
        id: 's1',
        isRunning: true,
        isRconConnected: true,
        sendCommand: vi.fn().mockResolvedValue('ok'),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app)
        .post('/api/instances/s1/command')
        .send({ command: 'list', source: 'replay' });

      expect(res.status).toBe(200);
      expect(instance.sendCommand).toHaveBeenCalledWith('list', { source: 'replay' });
    });

    it('source 只接受白名单：伪造 scheduler/rcon 被 400 拒绝（否则审计来源可冒充）', async () => {
      const instance = {
        id: 's1',
        isRunning: true,
        isRconConnected: true,
        sendCommand: vi.fn().mockResolvedValue('ok'),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app)
        .post('/api/instances/s1/command')
        .send({ command: 'list', source: 'scheduler' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe(40000);
      expect(instance.sendCommand).not.toHaveBeenCalled();
    });
  });

  // ── 404 边界统一收口 ──
  describe('GET 端点 404 边界', () => {
    it('GET /instances/:id/logs：实例不存在 → 404', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).get('/api/instances/s1/logs');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });

    it('GET /instances/:id/properties：实例不存在 → 404', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).get('/api/instances/s1/properties');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });
  });

  // ── PUT /instances/:id/properties 分支补口 ──
  describe('PUT /api/instances/:id/properties（分支补口）', () => {
    it('404：实例不存在', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).put('/api/instances/s1/properties').send({ motd: 'hello' });

      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });

    it('saveProperties 非函数 → 500 版本过旧提示（不触发写入）', async () => {
      mockManager.getInstance.mockReturnValue({ id: 's1', properties: {} });
      const res = await request(app).put('/api/instances/s1/properties').send({ motd: 'hello' });

      expect(res.status).toBe(500);
      expect(res.body.code).toBe(50000);
      expect(res.body.message).toContain('服务端版本过旧');
    });

    it('空载荷 {} → 200 且不落盘（面板「没有改动就保存」走的就是这条，不得报错）', async () => {
      const instance = {
        id: 's1',
        properties: { motd: 'old' },
        isRunning: false,
        saveProperties: vi.fn(),
        _loadProperties: vi.fn().mockReturnValue({ motd: 'old' }),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).put('/api/instances/s1/properties').send({});

      expect(res.status).toBe(200);
      expect(res.body.data.restartRequired).toEqual([]);
      expect(instance.saveProperties).not.toHaveBeenCalled();
    });

    it('非标量值 400：object 值视为校验失败整体拒绝，不落盘部分修改', async () => {
      const instance = {
        id: 's1',
        properties: {},
        isRunning: false,
        saveProperties: vi.fn(),
        _loadProperties: vi.fn().mockReturnValue(null),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app)
        .put('/api/instances/s1/properties')
        .send({ motd: { evil: true } });

      expect(res.status).toBe(400);
      expect(res.body.message).toContain('motd');
      expect(instance.saveProperties).not.toHaveBeenCalled();
    });

    it('_loadProperties 刷新缓存基线：磁盘最新值并入 instance.properties 后再 diff', async () => {
      const instance = {
        id: 's1',
        properties: { motd: 'old' },
        isRunning: false,
        saveProperties: vi.fn(),
        _loadProperties: vi.fn().mockReturnValue({ 'level-name': 'fresh-world' }),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).put('/api/instances/s1/properties').send({ motd: 'new' });

      expect(res.status).toBe(200);
      // 磁盘最新值并入缓存基线（游戏内命令写回不被陈旧缓存掩盖）
      expect(instance.properties['level-name']).toBe('fresh-world');
      expect(instance.saveProperties).toHaveBeenCalledWith({ motd: 'new' });
    });

    it('运行中四 runtime 属性依序下发：white-list/enforce-whitelist/difficulty/gamemode 命令构造', async () => {
      const instance = {
        id: 's1',
        properties: { 'white-list': 'false', difficulty: 'peaceful' },
        isRunning: true,
        saveProperties: vi.fn(),
        sendCommand: vi.fn().mockResolvedValue('ok'),
        _loadProperties: vi.fn().mockReturnValue(null),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).put('/api/instances/s1/properties').send({
        'white-list': 'true',
        'enforce-whitelist': 'true',
        difficulty: 'hard',
        gamemode: 'creative',
      });

      expect(res.status).toBe(200);
      expect(res.body.data.restartRequired).toEqual([]);
      expect(instance.sendCommand.mock.calls.map((c) => c[0])).toEqual([
        'whitelist on',
        'whitelist enforce on',
        'difficulty hard',
        'defaultgamemode creative',
      ]);
    });

    it('MSMP 可用时运行期属性走结构化 setter：命令通道零调用，且不计入需重启', async () => {
      const instance = {
        id: 's1',
        properties: { difficulty: 'peaceful', 'view-distance': '10' },
        isRunning: true,
        saveProperties: vi.fn(),
        sendCommand: vi.fn().mockResolvedValue('ok'),
        _loadProperties: vi.fn().mockReturnValue(null),
        _msmpRequest: vi.fn(async (method) => (method.endsWith('view_distance/set') ? 7 : 'hard')),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).put('/api/instances/s1/properties').send({
        difficulty: 'hard',
        'view-distance': '7',
      });

      expect(res.status).toBe(200);
      expect(res.body.data.restartRequired).toEqual([]);
      expect(instance._msmpRequest.mock.calls.map((c) => c[0])).toEqual([
        'minecraft:serversettings/difficulty/set',
        'minecraft:serversettings/view_distance/set',
      ]);
      expect(instance.sendCommand).not.toHaveBeenCalled();
    });

    it('命令下发失败降级：runtime 命令抛错仅警告，保存与响应不受阻', async () => {
      const instance = {
        id: 's1',
        properties: { difficulty: 'peaceful' },
        isRunning: true,
        saveProperties: vi.fn(),
        sendCommand: vi.fn().mockRejectedValue(new Error('rcon down')),
        _loadProperties: vi.fn().mockReturnValue(null),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app)
        .put('/api/instances/s1/properties')
        .send({ difficulty: 'hard', motd: 'updated' });

      expect(res.status).toBe(200);
      // motd 无结构化 setter：运行中实例需重启生效；difficulty 的通道全部失败，
      // 也如实列入（只看「表里有没有这个键」，失败也会报「无需重启」）
      expect(res.body.data.restartRequired).toEqual(['difficulty', 'motd']);
      expect(instance.saveProperties).toHaveBeenCalled();
    });
  });

  // ── PUT /instances/:id 字段同步 ──
  describe('PUT /api/instances/:id（字段同步补口）', () => {
    it('javaPath null 清除 + 内存字段同步：javaPath/maxMemory/minMemory/jvmArgs/autoRestart', async () => {
      const instance = {
        id: 's1',
        serverPath: INSTANCE_PATH,
        javaPath: 'java',
        maxMemory: '4G',
        minMemory: '2G',
        jarFile: null,
        autoRestart: false,
        autoStart: false,
        jvmArgs: null,
        toStatus: () => ({ id: 's1' }),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app)
        .put('/api/instances/s1')
        .send({
          javaPath: null,
          maxMemory: '8G',
          minMemory: '1G',
          jvmArgs: ['-Xmx8G'],
          autoRestart: true,
        });

      expect(res.status).toBe(200);
      // 内存运行实例字段同步（下次 start() 生效）
      expect(instance.javaPath).toBe('java');
      expect(instance.maxMemory).toBe('8G');
      expect(instance.minMemory).toBe('1G');
      expect(instance.jvmArgs).toEqual(['-Xmx8G']);
      expect(instance.autoRestart).toBe(true);
      expect(InstanceModel.update).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ javaPath: 'java', maxMemory: '8G', minMemory: '1G' }),
      );
    });

    it('开启自动重启偏好时保留熔断和崩溃次数', async () => {
      const detect = vi
        .spyOn(MCServerInstance.prototype, '_detectPublicIp')
        .mockResolvedValue(undefined);
      try {
        mockManager.getInstance.mockReturnValue(
          new MCServerInstance({
            id: 's1',
            name: '测试实例',
            serverPath: INSTANCE_PATH,
            autoStart: true,
            autoRestart: false,
            circuitBreakerCrashCount: 5,
          }),
        );

        const res = await request(app).put('/api/instances/s1').send({ autoRestart: true });

        expect(res.status).toBe(200);
        expect(InstanceModel.update).toHaveBeenCalledExactlyOnceWith('s1', { autoRestart: true });
        expect(res.body.data).toMatchObject({
          autoStart: true,
          autoRestart: true,
          circuitBreakerTripped: true,
          consecutiveCrashes: 5,
        });
      } finally {
        detect.mockRestore();
      }
    });

    it('设置端点不接受单独的复位字段，也不写入设置或审计', async () => {
      mockManager.getInstance.mockReturnValue(asInstance({ id: 's1' }));

      const res = await request(app).put('/api/instances/s1').send({ resetCircuitBreaker: true });

      expect(res.status).toBe(400);
      expect(InstanceModel.update).not.toHaveBeenCalled();
      expect(recordAudit).not.toHaveBeenCalled();
    });

    it('javaPath 指向目录（非文件）→ 400 拒绝，不落库', async () => {
      const instance = {
        id: 's1',
        serverPath: INSTANCE_PATH,
        javaPath: 'java',
        toStatus: () => ({ id: 's1' }),
      };
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      fs.statSync.mockImplementation(() => ({ isFile: () => false }));

      const res = await request(app)
        .put('/api/instances/s1')
        .send({ javaPath: '/tmp/mc-test-dir' });

      expect(res.status).toBe(400);
      expect(res.body.message).toContain('javaPath');
      expect(InstanceModel.update).not.toHaveBeenCalled();
    });
  });

  // ── DELETE /instances/:id：卸载实例（整段缺口）──
  describe('DELETE /api/instances/:id', () => {
    const backupDir = path.join(config.backupsDir, 's1');
    const NAME = '演示实例';

    /** 卸载请求：破坏性端点要求实例名确认，除 404 用例外的调用都要带上 */
    const uninstall = (body = { confirmName: NAME }) =>
      request(app).delete('/api/instances/s1').send(body);

    const makeInstance = (overrides = {}) => ({
      id: 's1',
      name: NAME,
      serverPath: INSTANCE_PATH,
      isRunning: false,
      cancelRestart: vi.fn(),
      process: null,
      ...overrides,
    });

    it('404：实例不存在（先于确认校验，无 body 也不进 400 分支）', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).delete('/api/instances/s1');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
      expect(InstanceModel.delete).not.toHaveBeenCalled();
    });

    it('未运行实例卸载成功：定时器取消 + 实例目录删除 + 备份目录保留 + 备份 DB 清理 + 内存移除 + 实例 DB 删除 + 双阶段审计', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation((p) => p === INSTANCE_PATH || p === backupDir);

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(200);
      expect(res.body.message).toBe('Instance deleted');
      expect(instance.cancelRestart).toHaveBeenCalledTimes(1);
      expect(fs.rmSync).toHaveBeenCalledTimes(1);
      expect(fs.rmSync).toHaveBeenCalledWith(INSTANCE_PATH, { recursive: true, force: true });
      // 备份目录按设计保留：它是实例数据的事实副本，磁盘回收交给保留期孤儿清扫
      expect(fs.rmSync).not.toHaveBeenCalledWith(backupDir, expect.anything());
      expect(BackupModel.deleteByInstance).toHaveBeenCalledWith('s1');
      expect(mockManager.instances.size).toBe(0);
      expect(InstanceModel.delete).toHaveBeenCalledWith('s1');
      expect(recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: 's1', action: AuditActions.INSTANCE_DELETE }),
      );
      expect(res.body.data).toEqual({ retainedBackupCount: 0, retainedBackupNames: [] });
    });

    it('确认校验：confirmName 缺失/类型不对/与实例名不匹配 → 400 且零副作用', async () => {
      for (const body of [
        {},
        { confirmName: 42 },
        { confirmName: '别的名字' },
        { confirmName: '  演示实例  x' },
      ]) {
        vi.clearAllMocks();
        const instance = makeInstance();
        mockManager.getInstance.mockReturnValue(asInstance(instance));

        const res = await uninstall(body);

        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.body.code).toBe(40016);
        expect(instance.cancelRestart).not.toHaveBeenCalled();
        expect(fs.rmSync).not.toHaveBeenCalled();
        expect(BackupModel.deleteByInstance).not.toHaveBeenCalled();
        expect(InstanceModel.delete).not.toHaveBeenCalled();
        expect(recordAudit).not.toHaveBeenCalled();
      }
    });

    it('确认校验：首尾空白被归一化（" 演示实例 " 放行）', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation(() => false);

      const res = await uninstall({ confirmName: '  演示实例  ', acknowledgeIrreversible: true });

      expect(res.status).toBe(200);
      expect(InstanceModel.delete).toHaveBeenCalledWith('s1');
    });

    it('零备份清单：仅确认不够 → 409，且不停机/不删文件/不改 DB/不写审计', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await uninstall();

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(40914);
      expect(instance.cancelRestart).not.toHaveBeenCalled();
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(BackupModel.deleteByInstance).not.toHaveBeenCalled();
      expect(InstanceModel.delete).not.toHaveBeenCalled();
      expect(recordAudit).not.toHaveBeenCalled();
    });

    it('零备份清单 + acknowledgeIrreversible:true → 放行，响应回报 0 份保留', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation(() => false);

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ retainedBackupCount: 0, retainedBackupNames: [] });
      expect(InstanceModel.delete).toHaveBeenCalledWith('s1');
    });

    it('清单非空：确认即可放行，响应回报保留的快照目录名', async () => {
      listInstanceSnapshotDirs.mockReturnValue(['每日备份-2026-09-01T04-00-00-000Z']);
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation((p) => p === INSTANCE_PATH);

      const res = await uninstall();

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        retainedBackupCount: 1,
        retainedBackupNames: ['每日备份-2026-09-01T04-00-00-000Z'],
      });
      // 清单非空时无需要求 acknowledgeIrreversible
      expect(InstanceModel.delete).toHaveBeenCalledWith('s1');
    });

    it('审计先于文件操作：意图记录落盘时实例目录仍在，删除后补结果记录', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      // 意图审计写入时刻的真实盘面：实例目录尚未删除
      fs.existsSync.mockImplementation((p) => p === INSTANCE_PATH);
      let dirPresentDuringIntentAudit = null;
      recordAudit.mockImplementation((entry) => {
        if (entry.detail?.phase === 'intent') {
          dirPresentDuringIntentAudit = fs.existsSync(INSTANCE_PATH);
        }
      });

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(200);
      expect(dirPresentDuringIntentAudit).toBe(true);
      const phases = recordAudit.mock.calls.map(([entry]) => entry.detail?.phase);
      expect(phases).toEqual(['intent', 'completed']);
      // 审计 detail 不含任何凭据字段
      for (const [entry] of recordAudit.mock.calls) {
        expect(Object.keys(entry.detail).sort()).not.toContain('apiKey');
        expect(JSON.stringify(entry.detail)).not.toMatch(/key|secret|token|password/i);
      }
    });

    it('运行中实例：stopGracefully 后进程未退出 → 等待 exit 事件（立即触发）再清理', async () => {
      const proc = {
        exitCode: null,
        signalCode: null,
        once: vi.fn((_ev, cb) => {
          instance.isRunning = false;
          cb();
        }),
      };
      const instance = makeInstance({
        isRunning: true,
        stopGracefully: vi.fn().mockResolvedValue(),
        process: proc,
      });
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation(() => false);

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(200);
      expect(instance.stopGracefully).toHaveBeenCalledTimes(1);
      expect(proc.once).toHaveBeenCalledWith('exit', expect.any(Function));
      // 目录存在性不再前置于删除：rmSync 照常调用（force 容忍 ENOENT），
      // 备份 DB 清理与实例移除照常
      expect(fs.rmSync).toHaveBeenCalledWith(INSTANCE_PATH, { recursive: true, force: true });
      expect(BackupModel.deleteByInstance).toHaveBeenCalledWith('s1');
      expect(mockManager.instances.size).toBe(0);
    });

    it('停机未确认：拒绝删除仍在运行的实例', async () => {
      const instance = makeInstance({
        isRunning: true,
        stopGracefully: vi.fn().mockRejectedValue(new Error('stop timeout')),
      });
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation(() => false);

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(409);
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(BackupModel.deleteByInstance).not.toHaveBeenCalled();
      expect(InstanceModel.delete).not.toHaveBeenCalled();
    });

    it('DB 删除失败降级：实例目录已清理后 DB 删除抛错仅警告，仍返回成功', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation((p) => p === INSTANCE_PATH);
      InstanceModel.delete.mockImplementation(() => {
        throw new Error('db down');
      });

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(200);
      expect(mockManager.instances.size).toBe(0);
      expect(recordAudit).toHaveBeenCalled();
    });

    // ── 备份互斥：creating/restoring 进行中拒绝卸载，防恢复竞争数据事故 ──
    it('restoring 记录存在 → 409 拒绝：不触碰实例目录/快照目录/任何 DB 记录', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation((p) => p === INSTANCE_PATH || p === backupDir);
      BackupModel.findAll.mockImplementation(({ status }) => ({
        backups: [],
        total: status === 'restoring' ? 1 : 0,
      }));

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(40901);
      expect(res.body.message).toBe('备份进行中，请等待完成后再删除实例');
      // 拒绝为纯前置检查：目录/快照/DB/内存/审计零触碰
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(BackupModel.deleteByInstance).not.toHaveBeenCalled();
      expect(InstanceModel.delete).not.toHaveBeenCalled();
      expect(mockManager.instances.size).toBe(1);
      expect(recordAudit).not.toHaveBeenCalled();
    });

    it('creating 记录存在 → 409 拒绝（在线备份中卸载同被拦下）', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      BackupModel.findAll.mockImplementation(({ status }) => ({
        backups: [],
        total: status === 'creating' ? 1 : 0,
      }));

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe(40901);
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(BackupModel.deleteByInstance).not.toHaveBeenCalled();
      expect(InstanceModel.delete).not.toHaveBeenCalled();
    });

    it('卡死记录先经 resetStaleInProgress 按语义重置，重置后无进行中记录 → 正常卸载（三清回归）', async () => {
      const instance = makeInstance();
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      fs.existsSync.mockImplementation((p) => p === INSTANCE_PATH || p === backupDir);
      BackupModel.resetStaleInProgress.mockReturnValue(1);
      // findAll 默认 total=0：stale 重置后互斥放行

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(200);
      expect(BackupModel.resetStaleInProgress).toHaveBeenCalledWith({
        maxAgeMs: config.backupInProgressTimeoutMs,
        instanceId: 's1',
      });
      expect(fs.rmSync).toHaveBeenCalledWith(INSTANCE_PATH, { recursive: true, force: true });
      expect(BackupModel.deleteByInstance).toHaveBeenCalledWith('s1');
      expect(InstanceModel.delete).toHaveBeenCalledWith('s1');
    });

    it('停机等待期间出现备份操作：拒绝删除', async () => {
      let backupStarted = false;
      const instance = makeInstance({
        isRunning: true,
        stopGracefully: vi.fn(async () => {
          instance.isRunning = false;
          backupStarted = true;
        }),
      });
      mockManager.getInstance.mockReturnValue(asInstance(instance));
      mockManager.instances.set('s1', instance);
      BackupModel.findAll.mockImplementation(({ status }) => ({
        backups: [],
        total: backupStarted && status === 'restoring' ? 1 : 0,
      }));

      const res = await uninstall({ confirmName: NAME, acknowledgeIrreversible: true });

      expect(res.status).toBe(409);
      expect(instance.stopGracefully).toHaveBeenCalledTimes(1);
      expect(instance.cancelRestart).toHaveBeenCalledTimes(1);
      expect(fs.rmSync).not.toHaveBeenCalled();
      expect(BackupModel.deleteByInstance).not.toHaveBeenCalled();
    });
  });

  // ── POST /instances/:id/eula：EULA 确认写入（整段缺口）──
  describe('POST /api/instances/:id/eula', () => {
    it('404：实例不存在', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).post('/api/instances/s1/eula').send({ agreed: true });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });

    it('agreed 非 boolean → 400，不写文件', async () => {
      const instance = { id: 's1', serverPath: INSTANCE_PATH };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).post('/api/instances/s1/eula').send({ agreed: 'yes' });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('agreed must be a boolean');
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it('agreed=true：写入 eula=true 内容，返回 EULA accepted', async () => {
      const instance = { id: 's1', serverPath: INSTANCE_PATH };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).post('/api/instances/s1/eula').send({ agreed: true });

      expect(res.status).toBe(200);
      expect(res.body.message).toBe('EULA accepted');
      // 原子写契约：先写同目录唯一临时文件，再 rename 覆盖 eula.txt（半截内容不落盘）
      const [tmpPath, written] = fs.writeFileSync.mock.calls[0];
      expect(tmpPath.startsWith(`${EULA_PATH}.`)).toBe(true);
      expect(tmpPath.endsWith('.tmp')).toBe(true);
      expect(written).toContain('eula=true');
      expect(fs.renameSync).toHaveBeenCalledWith(tmpPath, EULA_PATH);
    });

    it('agreed=false：写入 eula=false 内容，返回 EULA declined', async () => {
      const instance = { id: 's1', serverPath: INSTANCE_PATH };
      mockManager.getInstance.mockReturnValue(asInstance(instance));

      const res = await request(app).post('/api/instances/s1/eula').send({ agreed: false });

      expect(res.status).toBe(200);
      expect(res.body.message).toBe('EULA declined');
      // 原子写契约：先写同目录唯一临时文件，再 rename 覆盖 eula.txt（半截内容不落盘）
      const [tmpPath, written] = fs.writeFileSync.mock.calls[0];
      expect(tmpPath.startsWith(`${EULA_PATH}.`)).toBe(true);
      expect(tmpPath.endsWith('.tmp')).toBe(true);
      expect(written).toContain('eula=false');
      expect(fs.renameSync).toHaveBeenCalledWith(tmpPath, EULA_PATH);
    });
  });

  // ── GET /instances/:id/world：世界信息（分支补口）──
  describe('GET /api/instances/:id/world', () => {
    it('404：实例不存在', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).get('/api/instances/s1/world');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });

    it.each([
      ['MC 26.x 格式', 'The game time is 24000 tick(s)', 1],
      ['MC 26.1 早期格式', 'Timeline minecraft:gametime is at 48000 tick(s)', 2],
      ['旧版格式', 'The time is 72000', 3],
      ['错误位置数字', 'Unknown command: position is 72000', null],
      ['昼夜时刻不是世界年龄', 'Timeline minecraft:day is at 13000 tick(s)', null],
    ])('gameDays 解析·%s：%s → %s', async (_label, rconReply, days) => {
      mockManager.getInstance.mockReturnValue(
        makeWorldInstance({
          sendCommandWithResponse: vi.fn().mockResolvedValue(rconReply),
        }),
      );

      const res = await request(app).get('/api/instances/s1/world');

      expect(res.status).toBe(200);
      expect(res.body.data.gameDays).toBe(days);
    });

    it('维度统计只计已确认的原版三界，未知和自定义仍计入在线总数', async () => {
      mockManager.getInstance.mockReturnValue(
        makeWorldInstance({
          players: new Map([
            ['Steve', { _cachedDetails: { dimension: 'nether' } }],
            ['Alex', { _cachedDetails: { dimension: 'end' } }],
            ['Bob', undefined],
            ['Sam', { _cachedDetails: { dimension: 'example:moon' } }],
            ['Eve', { _cachedDetails: { dimension: 'overworld' } }],
          ]),
        }),
      );

      const res = await request(app).get('/api/instances/s1/world');

      expect(res.status).toBe(200);
      const dims = res.body.data.dimensions;
      expect(dims.map((d) => d.playerCount)).toEqual([1, 1, 1]);
      expect(res.body.data.onlinePlayers).toBe(5);
      // 运行时难度优先（readDifficulty 覆盖文件值 peaceful）
      expect(res.body.data.difficulty).toBe('hard');
    });

    it('世界设置标注实际来源，管理配置不能代替最近的默认模式存档', async () => {
      const instance = makeWorldInstance({
        properties: { difficulty: 'easy', gamemode: 'survival' },
        _readGameTypeFromLevelDat: () => 'creative',
      });
      mockManager.getInstance.mockReturnValue(instance);
      const read = async () => (await request(app).get('/api/instances/s1/world')).body.data;
      const first = await read();
      instance.readDifficulty.mockResolvedValue(null);
      instance._readDifficultyFromLevelDat = () => 'normal';
      instance._readGameTypeFromLevelDat = () => null;
      const saved = await read();
      instance._readDifficultyFromLevelDat = () => null;
      expect([first, saved, await read()]).toMatchObject([
        {
          difficulty: 'hard',
          difficultySource: 'live',
          gameMode: 'creative',
          gameModeSource: 'save',
        },
        {
          difficulty: 'normal',
          difficultySource: 'save',
          gameMode: 'survival',
          gameModeSource: 'config',
        },
        { difficulty: 'easy', difficultySource: 'config' },
      ]);
    });

    it('RCON 断连 gameDays=null + readDifficulty 异常兜底文件值', async () => {
      mockManager.getInstance.mockReturnValue(
        makeWorldInstance({
          isRconConnected: false,
          readDifficulty: vi.fn().mockRejectedValue(new Error('rcon down')),
        }),
      );

      const res = await request(app).get('/api/instances/s1/world');

      expect(res.status).toBe(200);
      expect(res.body.data.gameDays).toBeNull();
      expect(res.body.data.difficulty).toBe('peaceful');
    });
  });

  // ── GET /instances/:id/gamerules：规则当前值（读链路的接线与出参契约）──
  // 三态与通道择优的承重用例在 gamerule-reader.test.js（那里用假 RCON 连接跑真实收包路径）；
  // 这里只钉接线：实例查找、契约、以及「实例没在跑」不是错误。
  describe('GET /api/instances/:id/gamerules', () => {
    it('404：实例不存在', async () => {
      mockManager.getInstance.mockReturnValue(asInstance(undefined));
      const res = await request(app).get('/api/instances/s1/gamerules');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe(40401);
    });

    it('未运行 → 200 且 source=none（不是 500，也不是空规则表的「没有规则」）', async () => {
      mockManager.getInstance.mockReturnValue(
        asInstance({
          id: 's1',
          isRunning: false,
          isRconConnected: false,
          _msmpRequest: vi.fn(async () => null),
          sendCommandWithResponse: vi.fn(),
        }),
      );

      const res = await request(app).get('/api/instances/s1/gamerules');

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ source: 'none', rules: [] });
      expect(res.body.data.rules).toEqual([]);
    });

    it('出参过契约：MSMP 一次取全时 source=msmp、条目三态齐备', async () => {
      mockManager.getInstance.mockReturnValue(
        asInstance({
          id: 's1',
          isRunning: true,
          isRconConnected: true,
          _msmpRequest: vi.fn(async () => [
            { key: 'minecraft:pvp', type: 'boolean', value: false },
            { key: 'minecraft:random_tick_speed', type: 'integer', value: 3 },
          ]),
          sendCommandWithResponse: vi.fn(),
        }),
      );

      const res = await request(app).get('/api/instances/s1/gamerules');

      expect(res.status).toBe(200);
      expect(res.body.data.source).toBe('msmp');
      expect(res.body.data.rules).toEqual([
        { name: 'pvp', status: 'current', type: 'boolean', value: 'false' },
        { name: 'random_tick_speed', status: 'current', type: 'integer', value: '3' },
      ]);
      // 契约自校验：validatedSuccess 只记不一致日志、不拦响应，漂移必须在这里转红
      expect(gamerulesResponseSchema.safeParse(res.body.data).success).toBe(true);
    });

    // 「名单查询失败」与「两通道都不可用」必须能分辨：前者通道是通的，界面该提示重试，
    // 而不是让用户去查连接。故出参带 rosterFailed，而不是把 source 降级成 none。
    it('名单查询失败 → 200 且 rosterFailed=true、source 仍是 rcon', async () => {
      mockManager.getInstance.mockReturnValue(
        asInstance({
          id: 's1',
          isRunning: true,
          isRconConnected: true,
          _msmpRequest: vi.fn(async () => null),
          _rconCommandCollect: vi.fn(async () => {
            throw new Error('RCON command channel busy');
          }),
          _fetchGameruleRoster: vi.fn(async () => {
            throw new Error('RCON command channel busy');
          }),
          sendCommandWithResponse: vi.fn(),
        }),
      );

      const res = await request(app).get('/api/instances/s1/gamerules');

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ source: 'rcon', rules: [], rosterFailed: true });
      expect(gamerulesResponseSchema.safeParse(res.body.data).success).toBe(true);
    });
  });
});

// ── GET /system-errors：面板自身错误日志读取面 ──
// 这一面的价值是「用户能看到过去为什么失败」，故断言落在真实文件读回上，
// 而不是断言路由把入参回显了一遍。
describe('GET /api/system-errors', () => {
  let errDir;
  let errApp;

  beforeEach(() => {
    // 自建 app：本面的路由不依赖 serverManager，自足一份比借用外层作用域更清楚
    errApp = express();
    errApp.use(express.json());
    errApp.use(
      '/api',
      createStatusRoutes({ instances: new Map(), getAllInstances: vi.fn(), getInstance: vi.fn() }),
    );
    errApp.use(errorHandler);
    errDir = __state.actualFs.mkdtempSync(path.join(os.tmpdir(), 'mc-system-errors-'));
    // 本文件的 fs 替身把 statSync 收成了 vi.fn()（供磁盘采样用例摆布），
    // 读取面要真读文件 ⇒ 这一处转回真实实现
    fs.statSync.mockImplementation((...args) => __state.actualFs.statSync(...args));
    __configureLogger({ dir: errDir });
  });

  afterEach(() => {
    __resetLogger();
    __state.actualFs.rmSync(errDir, { recursive: true, force: true });
  });

  it('读回面板自身错误：最新在前，契约字段齐', async () => {
    __state.actualFs.writeFileSync(
      path.join(errDir, 'error.log'),
      '[2026-10-05T08:29:36.113Z] [ERROR] [UpgradeRoute] Upgrade failed for s1: Server crashed during startup verification\n' +
        '[2026-10-05T09:00:00.000Z] [ERROR] second-failure\n',
      'utf-8',
    );

    const res = await request(errApp).get('/api/system-errors');

    expect(res.status).toBe(200);
    expect(res.body.data.available).toBe(true);
    expect(res.body.data.entries.map((e) => e.message)).toEqual([
      'second-failure',
      '[UpgradeRoute] Upgrade failed for s1: Server crashed during startup verification',
    ]);
    expect(res.body.data.logFile).toBe(path.join(errDir, 'error.log'));
    expect(res.body.data.hasMore).toBe(false);
    // 契约自校验：validatedSuccess 只记不一致日志、不拦响应，漂移必须在这里转红
    expect(panelErrorsSchema.safeParse(res.body.data).success).toBe(true);
  });

  it('limit 生效：按请求条数返回最近几条', async () => {
    const lines = [];
    for (let i = 0; i < 5; i++) {
      lines.push(`[2026-10-05T09:00:0${i}.000Z] [ERROR] e${i}`);
    }
    __state.actualFs.writeFileSync(
      path.join(errDir, 'error.log'),
      lines.join('\n') + '\n',
      'utf-8',
    );

    const res = await request(errApp).get('/api/system-errors?limit=2');

    expect(res.status).toBe(200);
    expect(res.body.data.entries.map((e) => e.message)).toEqual(['e4', 'e3']);
    expect(res.body.data.hasMore).toBe(true);
  });

  it('日志文件不存在：available=false —— 空态，不是读取失败', async () => {
    const res = await request(errApp).get('/api/system-errors');

    expect(res.status).toBe(200);
    expect(res.body.data.available).toBe(false);
    expect(res.body.data.entries).toEqual([]);
  });

  it('limit 越界由契约回落 50（不接受把整档日志一次拉走）', async () => {
    const lines = [];
    for (let i = 0; i < 60; i++) {
      lines.push(`[2026-10-05T09:00:${String(i % 60).padStart(2, '0')}.000Z] [ERROR] e${i}`);
    }
    __state.actualFs.writeFileSync(
      path.join(errDir, 'error.log'),
      lines.join('\n') + '\n',
      'utf-8',
    );

    const res = await request(errApp).get('/api/system-errors?limit=9999');

    expect(res.status).toBe(200);
    expect(res.body.data.entries).toHaveLength(50);
    expect(res.body.data.hasMore).toBe(true);
    expect(res.body.data.entries[0].message).toBe('e59');
  });

  it('多行消息（堆栈）在响应里仍是一条', async () => {
    __state.actualFs.writeFileSync(
      path.join(errDir, 'error.log'),
      '[2026-10-05T09:00:00.000Z] [ERROR] boom\n  at a.b.C(D.java:1)\n  at d.e.F(G.java:2)\n',
      'utf-8',
    );

    const res = await request(errApp).get('/api/system-errors');

    expect(res.body.data.entries).toHaveLength(1);
    expect(res.body.data.entries[0].message).toBe(
      'boom\n  at a.b.C(D.java:1)\n  at d.e.F(G.java:2)',
    );
  });
});

// ── GET /instances/:id/crash-report[?file=]：单份完整解析面 ──
// 锁的是「file 透传到选取、缺省不带、非法长度被契约拦下」——文件名怎么被安全使用是
// crash-artifacts.js 的职责（白名单匹配，另有单测），这里只管接口把参数原样交下去。
describe('GET /api/instances/:id/crash-report', () => {
  let app;
  let manager;
  let getArtifact;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    getArtifact = vi.fn(() => null);
    manager = {
      instances: new Map(),
      getAllInstances: vi.fn(),
      getInstance: vi.fn(() => ({ getCrashArtifact: getArtifact })),
    };
    app.use('/api', createStatusRoutes(manager));
    app.use(errorHandler);
  });

  it('?file= 透传给选取（帮助页点开历史里任意一条）', async () => {
    const res = await request(app).get('/api/instances/s1/crash-report?file=hs_err_pid123.log');

    expect(res.status).toBe(200);
    expect(getArtifact).toHaveBeenCalledWith({ fileName: 'hs_err_pid123.log' });
    // 选取不到时 data 为 null：正常空态，不是错误信封
    expect(res.body.data).toBeNull();
  });

  it('不带 ?file= ⇒ 不传文件名（服务端取最新一份）', async () => {
    await request(app).get('/api/instances/s1/crash-report');
    expect(getArtifact).toHaveBeenCalledWith({ fileName: undefined });
  });

  it('file 超长被契约拦下（400），不进入选取', async () => {
    const res = await request(app).get(`/api/instances/s1/crash-report?file=${'a'.repeat(300)}`);
    expect(res.status).toBe(400);
    expect(getArtifact).not.toHaveBeenCalled();
  });
});

// ── GET /instances/:id/crash-reports：崩溃产物历史面 ──
// 与 /crash-report（单份完整解析）分工不同，这里锁的是「透传 limit + 契约 + 实例不存在」。
describe('GET /api/instances/:id/crash-reports', () => {
  let histApp;
  let manager;
  let getHistory;

  beforeEach(() => {
    histApp = express();
    histApp.use(express.json());
    getHistory = vi.fn(() => ({
      items: [
        {
          kind: 'crash-report',
          fileName: 'crash-2026-10-05_01.10.36-server.txt',
          mtimeMs: 1759600000000,
          sizeBytes: 306,
          time: '2026-10-05 01:10:36',
          reason: 'Exception in server tick loop',
          detail: 'java.lang.RuntimeException: boom',
        },
      ],
      total: 1,
      hasMore: false,
    }));
    manager = {
      instances: new Map(),
      getAllInstances: vi.fn(),
      getInstance: vi.fn(() => ({ getCrashArtifactHistory: getHistory })),
    };
    histApp.use('/api', createStatusRoutes(manager));
    histApp.use(errorHandler);
  });

  it('返回历史并按 limit 透传（契约自校验）', async () => {
    const res = await request(histApp).get('/api/instances/s1/crash-reports?limit=5');

    expect(res.status).toBe(200);
    expect(getHistory).toHaveBeenCalledWith({ limit: 5 });
    expect(res.body.data.items[0].reason).toBe('Exception in server tick loop');
    expect(crashArtifactHistorySchema.safeParse(res.body.data).success).toBe(true);
  });

  it('limit 非法由契约回落 20', async () => {
    const res = await request(histApp).get('/api/instances/s1/crash-reports?limit=abc');
    expect(res.status).toBe(200);
    expect(getHistory).toHaveBeenCalledWith({ limit: 20 });
  });

  it('实例不存在：404 且不去碰产物', async () => {
    manager.getInstance.mockReturnValue(asInstance(null));
    const res = await request(histApp).get('/api/instances/nope/crash-reports');
    expect(res.status).toBe(404);
    expect(getHistory).not.toHaveBeenCalled();
  });
});
