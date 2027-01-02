import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { EventEmitter } from 'events';

// ---------- BackupService 编排层错误路径防护网 ----------
// 与 flow.test.js（真实文件系统 + 真实快照命令的主流程集成）互补：
// 本文件专注错误分支与平台/工具分支——spawn 子进程行为全部 mock（平台无关，
// 不依赖 rsync 安装），文件操作保持真实（断言回滚/清理的真实落盘结果）。
// spawn mock 采用 importOriginal 语义级替换（范式）：仅替换 spawn 导出，
// 其余 child_process 能力保持原实现。

vi.mock('../src/db/backup.model.js', () => ({
  BackupModel: {
    findAll: vi.fn(() => ({ total: 0, backups: [] })),
    create: vi.fn(),
    update: vi.fn(),
    findByIdWithPath: vi.fn(),
    delete: vi.fn(() => true),
    resetStaleInProgress: vi.fn(),
  },
}));

vi.mock('../src/db/scheduled_task.model.js', () => ({
  ScheduledTaskModel: {
    updateLastRunStatus: vi.fn(),
  },
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn: vi.fn() };
});

import config from '../src/config.js';
import {
  BackupService,
  getBackupService,
  sanitizeFileName,
  estimateDirSize,
  inFlightBackupOps,
  requestCancelBackup,
} from '../src/services/backup.service.js';
import { ScheduledTaskModel } from '../src/db/scheduled_task.model.js';
import { BackupModel as MockBackupModel } from '../src/db/backup.model.js';
import { spawn as mockSpawn } from 'child_process';
import { ErrorCodes, AppError } from '../src/utils/response.js';
import { asInstance } from './helpers/msmp-instance.js';

// 等待事件（fire-and-forget 流程以事件作为完成信号）
function waitForEvent(emitter, eventName, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timeout waiting for ${eventName}`)),
      timeoutMs,
    );
    emitter.on(eventName, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

// spawn mock 辅助：返回 EventEmitter，微任务中按指定方式结束
function spawnEmits(emitFn) {
  mockSpawn.mockImplementation(() => {
    const proc = new EventEmitter();
    queueMicrotask(() => emitFn(proc));
    return proc;
  });
}

// 快照链路收实例目录（不再按 id 自行拼）：这些用例只关心命令参数与平台分支，
// 目录本身不必真实存在
const INSTANCE_DIR = path.join(config.serversDir, 's1');

const realPlatform = process.platform;
function setPlatform(p) {
  Object.defineProperty(process, 'platform', { value: p, configurable: true });
}

// 默认 spawn 行为：close 0（成功）。各用例按需覆盖——vi.clearAllMocks 不清
// implementation，统一在 beforeEach 重设默认值防跨 describe 污染
function spawnSucceeds() {
  spawnEmits((proc) => proc.emit('close', 0));
}

afterEach(() => {
  vi.restoreAllMocks();
});

function createTestInstance(serversDir, instanceId = 's1') {
  const dir = path.join(serversDir, instanceId);
  fs.mkdirSync(path.join(dir, 'world'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'world', 'level.dat'), 'world-data');
  fs.writeFileSync(path.join(dir, 'server.properties'), 'level-name=world\n');
  fs.writeFileSync(path.join(dir, 'server.jar'), 'jar-data');
  return dir;
}

/** 目录树逐字节快照：相对路径 + sha256，用于断言「原目录未动」 */
function snapshotTree(dir) {
  const out = [];
  const walk = (cur) => {
    for (const entry of fs
      .readdirSync(cur, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else
        out.push([
          path.relative(dir, full),
          crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        ]);
    }
  };
  walk(dir);
  return out;
}

function makeManager(instanceStub = null) {
  const manager = new EventEmitter();
  manager.getInstance = vi.fn(() => instanceStub);
  return manager;
}

describe('spawnProcess 封装：退出码白名单与 ENOENT 转译', () => {
  let service;
  beforeEach(() => {
    vi.clearAllMocks();
    MockBackupModel.findAll.mockReturnValue({ total: 0, backups: [] });
    service = new BackupService(null);
  });

  it('退出码不在 okCodes：reject Exit code N（rsync 快照命令失败）', async () => {
    spawnEmits((proc) => proc.emit('close', 1));
    await expect(
      service._rsyncSnapshot('s1', INSTANCE_DIR, path.join(config.backupsDir, 's1', 'snap'), {}),
    ).rejects.toThrow('Exit code 1');
  });

  it('rsync exit 24（源文件传输中消失）容忍为成功（okCodes [0,24] 语义）', async () => {
    spawnEmits((proc) => proc.emit('close', 24));
    await expect(
      service._rsyncSnapshot('s1', INSTANCE_DIR, path.join(config.backupsDir, 's1', 'snap'), {}),
    ).resolves.toBeUndefined();
  });

  it('命令缺失：ENOENT 转译为可操作提示并保留 code（供降级分支判定）', async () => {
    spawnEmits((proc) =>
      proc.emit('error', Object.assign(new Error('spawn rsync ENOENT'), { code: 'ENOENT' })),
    );
    const err = await service
      ._rsyncSnapshot('s1', INSTANCE_DIR, path.join(config.backupsDir, 's1', 'snap'), {})
      .catch((e) => e);
    expect(err.message).toContain('Command not found: rsync');
    expect(err.code).toBe('ENOENT');
  });
});

describe('_createSnapshot 平台分支：win32 降级与 Linux 主路径', () => {
  let service;
  beforeEach(() => {
    vi.clearAllMocks();
    MockBackupModel.findAll.mockReturnValue({ total: 0, backups: [] });
    spawnSucceeds();
    service = new BackupService(null);
  });
  afterEach(() => setPlatform(realPlatform));

  it('win32：rsync 可用（MSYS2）直接使用，返回 rsync', async () => {
    setPlatform('win32');
    spawnEmits((proc) => proc.emit('close', 0));
    const tool = await service._createSnapshot('s1', INSTANCE_DIR, '/snap', {});
    expect(tool).toBe('rsync');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0][0]).toBe('rsync');
  });

  it('win32：rsync ENOENT 自动降级 robocopy 全量镜像（位标志 1 亦为成功）', async () => {
    setPlatform('win32');
    mockSpawn.mockImplementation((cmd) => {
      const proc = new EventEmitter();
      if (cmd === 'rsync') {
        queueMicrotask(() =>
          proc.emit('error', Object.assign(new Error('spawn rsync ENOENT'), { code: 'ENOENT' })),
        );
      } else {
        queueMicrotask(() => proc.emit('close', 1));
      }
      return proc;
    });
    const tool = await service._createSnapshot('s1', INSTANCE_DIR, '/snap', {});
    expect(tool).toBe('robocopy');
    const robocopyCall = mockSpawn.mock.calls.find((c) => c[0] === 'robocopy');
    expect(robocopyCall[1]).toContain('/MIR');
    // robocopy close 1（位标志：有文件复制）未报错 = okCodes 0-7 容忍语义生效
  });

  it('win32：rsync 命令执行失败（非 ENOENT）原样上抛，不降级', async () => {
    setPlatform('win32');
    spawnEmits((proc) => proc.emit('close', 23));
    await expect(service._createSnapshot('s1', INSTANCE_DIR, '/snap', {})).rejects.toThrow(
      'Exit code 23',
    );
    expect(mockSpawn.mock.calls.every((c) => c[0] === 'rsync')).toBe(true);
  });

  it('Linux：固定 rsync 主路径，不做降级探测', async () => {
    spawnEmits((proc) => proc.emit('close', 0));
    const tool = await service._createSnapshot('s1', INSTANCE_DIR, '/snap', {});
    expect(tool).toBe('rsync');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });
});

describe('_restoreFromSnapshot 平台分支：恢复降级路径', () => {
  let service;
  beforeEach(() => {
    vi.clearAllMocks();
    spawnSucceeds();
    service = new BackupService(null);
  });
  afterEach(() => setPlatform(realPlatform));

  it('win32：rsync ENOENT 降级 robocopy /MIR（镜像语义等价 --delete）', async () => {
    setPlatform('win32');
    mockSpawn.mockImplementation((cmd) => {
      const proc = new EventEmitter();
      if (cmd === 'rsync') {
        queueMicrotask(() =>
          proc.emit('error', Object.assign(new Error('spawn rsync ENOENT'), { code: 'ENOENT' })),
        );
      } else {
        queueMicrotask(() => proc.emit('close', 0));
      }
      return proc;
    });
    await expect(service._restoreFromSnapshot('/snap', '/inst', {})).resolves.toBeUndefined();
    const robocopyCall = mockSpawn.mock.calls.find((c) => c[0] === 'robocopy');
    expect(robocopyCall[1]).toContain('/MIR');
  });

  it('Linux：rsync -a --delete（--delete 仅恢复场景使用；无进度监听不加 --info）', async () => {
    spawnEmits((proc) => proc.emit('close', 0));
    await service._restoreFromSnapshot('/snap', '/inst', {});
    expect(mockSpawn.mock.calls[0][0]).toBe('rsync');
    expect(mockSpawn.mock.calls[0][1]).toEqual(['-a', '--delete', '/snap/', '/inst/']);
  });

  it('Linux：传 onStdout 时才加 --info=progress2（GNU rsync <3.1 不识别该参数，无监听不加）', async () => {
    spawnEmits((proc) => proc.emit('close', 0));
    await service._restoreFromSnapshot('/snap', '/inst', { onStdout: () => {} });
    expect(mockSpawn.mock.calls[0][1]).toEqual([
      '-a',
      '--delete',
      '--info=progress2',
      '/snap/',
      '/inst/',
    ]);
  });

  it('darwin：即使传 onStdout 也不加 --info=progress2（openrsync/rsync 2.6.9 不识别，传了恢复整体失败）', async () => {
    setPlatform('darwin');
    spawnEmits((proc) => proc.emit('close', 0));
    // 生产路径恒传进度解析器：参数门控必须按平台分支，不能只看 onStdout
    await service._restoreFromSnapshot('/snap', '/inst', { onStdout: () => {} });
    expect(mockSpawn.mock.calls[0][1]).toEqual(['-a', '--delete', '/snap/', '/inst/']);
  });

  it('win32：rsync 非 ENOENT 失败原样上抛（不降级 robocopy）', async () => {
    setPlatform('win32');
    spawnEmits((proc) => proc.emit('close', 5));
    await expect(service._restoreFromSnapshot('/snap', '/inst', {})).rejects.toThrow('Exit code 5');
    expect(mockSpawn.mock.calls.every((c) => c[0] === 'rsync')).toBe(true);
  });
});

describe('_verifySnapshot 完整性边界', () => {
  let service;
  let tmpRoot;
  beforeEach(() => {
    vi.clearAllMocks();
    service = new BackupService(null);
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-verify-'));
  });
  afterEach(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('快照目录不存在：明确报错（与 restoreBackup 同步段双保险）', async () => {
    await expect(service._verifySnapshot(path.join(tmpRoot, 'ghost'))).rejects.toThrow(
      'Snapshot directory not found',
    );
  });

  it('空快照目录：拒绝（空快照恢复会毁掉原世界）', async () => {
    const dir = path.join(tmpRoot, 'empty-snap');
    fs.mkdirSync(dir);
    await expect(service._verifySnapshot(dir)).rejects.toThrow('Snapshot is empty');
  });

  it('非空但无 level.dat：拒绝（备份可能损坏）', async () => {
    const dir = path.join(tmpRoot, 'no-world');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'server.properties'), 'x');
    await expect(service._verifySnapshot(dir)).rejects.toThrow('no level.dat');
  });
});

describe('在线备份保存屏障', () => {
  let tmpRoot;
  let instanceDir;
  let snapshotDir;
  let manager;
  let service;
  let copy;
  let complete;
  let failed;
  let instance;

  beforeEach(() => {
    vi.clearAllMocks();
    MockBackupModel.findAll.mockReturnValue({ total: 0, backups: [] });
    MockBackupModel.create.mockReturnValue({ id: 1, instanceId: 's1', name: 'x' });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-online-'));
    config.serversDir = path.join(tmpRoot, 'servers');
    config.backupsDir = path.join(tmpRoot, 'backups');
    instanceDir = createTestInstance(config.serversDir);
    snapshotDir = path.join(config.backupsDir, 's1', 'snap');
    instance = asInstance({
      serverPath: instanceDir,
      isRunning: true,
      process: {},
      startTime: 1,
      sendCommandWithResponse: vi.fn(
        async (command) =>
          ({
            'save-off': 'Automatic saving is now disabled',
            'save-all flush': 'Saving the game (this may take a moment!)Saved the game',
            'save-on': 'Automatic saving is now enabled',
          })[command],
      ),
      sendCommand: vi.fn(),
    });
    manager = makeManager(instance);
    service = new BackupService(manager);
    copy = vi.spyOn(service, '_createSnapshot').mockImplementation(async (_id, _source, target) => {
      fs.cpSync(instanceDir, target, { recursive: true });
    });
    complete = vi.fn();
    failed = vi.fn();
    manager.on('instance:backupComplete', complete);
    manager.on('instance:backupFailed', failed);
  });

  afterEach(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  function execute() {
    return service.executeBackup('s1', instanceDir, 1, snapshotDir, { taskId: 42 });
  }

  it.each(['MSMP + RCON', 'RCON'])(
    '%s 确认暂停和落盘后复制，确认恢复后才发布成功',
    async (channel) => {
      const resumed = Promise.withResolvers();
      const resuming = Promise.withResolvers();
      const history = [];
      const record = async (step) => {
        history.push(step);
        if (step === 'on') {
          resuming.resolve();
          await resumed.promise;
        }
      };
      if (channel === 'MSMP + RCON') {
        instance._msmpRequest.mockImplementation(async (method, [value]) => {
          if (method !== 'minecraft:serversettings/autosave/set') {
            throw new Error(`不应通过 MSMP 强制落盘：${method}`);
          }
          await record(value ? 'on' : 'off');
          return value;
        });
      }
      const responses = instance.sendCommandWithResponse.getMockImplementation();
      instance.sendCommandWithResponse.mockImplementation(async (command) => {
        await record({ 'save-off': 'off', 'save-all flush': 'flush', 'save-on': 'on' }[command]);
        return responses(command);
      });
      const copyToDir = copy.getMockImplementation();
      copy.mockImplementation(async (...args) => {
        history.push('copy');
        await copyToDir(...args);
      });

      const pending = execute();
      try {
        await Promise.race([resuming.promise, pending]);
        expect(history).toEqual(['off', 'flush', 'copy', 'on']);
        expect(fs.existsSync(snapshotDir)).toBe(false);
        expect(complete).not.toHaveBeenCalled();
        expect(MockBackupModel.update).not.toHaveBeenCalled();
        expect(ScheduledTaskModel.updateLastRunStatus).not.toHaveBeenCalled();
        expect(inFlightBackupOps()).toContainEqual({ instanceId: 's1', kind: 'create' });
        await expect(new BackupService(manager).createBackup('s1')).rejects.toMatchObject({
          code: ErrorCodes.BACKUP_IN_PROGRESS.code,
        });
        MockBackupModel.findByIdWithPath.mockReturnValue({
          status: 'completed',
          instance_id: 's1',
        });
        await expect(service.restoreBackup(2)).rejects.toMatchObject({
          code: ErrorCodes.RESTORE_IN_PROGRESS.code,
        });
      } finally {
        resumed.resolve();
        await pending;
      }
      expect(complete).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
      expect(ScheduledTaskModel.updateLastRunStatus).toHaveBeenCalledWith(
        42,
        'success',
        null,
        expect.any(Number),
      );
      expect(inFlightBackupOps()).toEqual([]);
      if (channel === 'MSMP + RCON') {
        expect(instance.sendCommandWithResponse).toHaveBeenCalledExactlyOnceWith('save-all flush', {
          timeout: 5000,
        });
      }
      expect(instance.sendCommand).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['暂停响应不确认', 'off', 'Saving is already turned on', '未确认自动保存已关闭'],
    ['暂停响应丢失', 'off', new Error('RCON timeout'), 'RCON timeout'],
    ['落盘只有开始提示', 'flush', 'Saving the game (this may take a moment!)', '未确认落盘'],
    ['落盘明确失败', 'flush', 'Saving failed', '未确认落盘'],
    ['恢复响应不确认', 'on', 'Saving is already turned off', '恢复自动保存失败'],
  ])('%s 不发布快照，并尝试恢复自动保存', async (_label, stage, response, message) => {
    const send = instance.sendCommandWithResponse;
    const responses = send.getMockImplementation();
    send.mockImplementation(async (command) => {
      if (command !== { off: 'save-off', flush: 'save-all flush', on: 'save-on' }[stage])
        return responses(command);
      if (response instanceof Error) throw response;
      return response;
    });

    await expect(execute()).rejects.toThrow(message);
    if (stage !== 'on') expect(copy).not.toHaveBeenCalled();
    if (stage === 'off')
      expect(send.mock.calls.map(([command]) => command)).toEqual(['save-off', 'save-on']);
    expect(send).toHaveBeenCalledWith('save-on', { timeout: 3000 });
    expect(complete).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        backupId: 1,
        phase: stage === 'on' ? 'save-on' : 'execution',
        error: expect.stringContaining(message),
      }),
    );
    expect(MockBackupModel.update).toHaveBeenCalledExactlyOnceWith(1, { status: 'failed' });
    expect(ScheduledTaskModel.updateLastRunStatus).toHaveBeenCalledWith(
      42,
      'failed',
      expect.stringContaining(message),
      expect.any(Number),
    );
    expect(fs.existsSync(snapshotDir)).toBe(false);
  });

  it('复制和恢复均失败时保留两个原因，只发送一个失败终态', async () => {
    vi.spyOn(instance, 'setAutoSave')
      .mockResolvedValueOnce('command')
      .mockRejectedValueOnce(new Error('RCON 断开'));
    copy.mockRejectedValueOnce(new Error('复制中断'));
    await expect(execute()).rejects.toThrow(/复制中断.*恢复自动保存失败.*RCON 断开/);
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ phase: 'save-on' }));
  });

  it('等待暂停确认时取消：不复制，恢复后才发布取消', async () => {
    const paused = Promise.withResolvers();
    const resumed = Promise.withResolvers();
    const resuming = Promise.withResolvers();
    const setAutoSave = vi.spyOn(instance, 'setAutoSave').mockImplementation(async (enabled) => {
      if (!enabled) return paused.promise;
      resuming.resolve();
      return resumed.promise;
    });
    const cancelled = vi.fn();
    manager.on('instance:backupCancelled', cancelled);
    const execution = execute();
    const pending = expect(execution).rejects.toMatchObject({ code: 'CANCELLED' });
    try {
      expect(requestCancelBackup('s1')).toEqual({ kind: 'create', backupId: 1 });
      expect(setAutoSave).toHaveBeenCalledWith(false);
      paused.resolve('command');
      await Promise.race([resuming.promise, execution.catch(() => {})]);
      expect(copy).not.toHaveBeenCalled();
      expect(cancelled).not.toHaveBeenCalled();
    } finally {
      paused.resolve('command');
      resumed.resolve('command');
      await pending;
    }
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('复制期间实例切换运行代次：不发布快照，不向新进程发恢复命令', async () => {
    copy.mockImplementationOnce(async () => {
      instance.process = {};
    });
    await expect(execute()).rejects.toThrow('运行状态发生变化');
    expect(instance.sendCommandWithResponse.mock.calls.map(([command]) => command)).toEqual([
      'save-off',
      'save-all flush',
    ]);
    expect(complete).not.toHaveBeenCalled();
  });

  it('磁盘扫描期间其他备份入口无法占用同一实例', async () => {
    const scanned = Promise.withResolvers();
    const scanning = Promise.withResolvers();
    const original = fs.promises.readdir.bind(fs.promises);
    vi.spyOn(fs.promises, 'readdir').mockImplementation(async (dir, ...args) => {
      if (dir === instanceDir) {
        scanning.resolve();
        await scanned.promise;
      }
      return original(dir, ...args);
    });
    const done = waitForEvent(manager, 'instance:backupComplete');
    const pending = service.createBackup('s1');
    try {
      await Promise.race([scanning.promise, pending]);
      expect(inFlightBackupOps()).toContainEqual({ instanceId: 's1', kind: 'create' });
      await expect(new BackupService(manager).createBackup('s1')).rejects.toMatchObject({
        code: ErrorCodes.BACKUP_IN_PROGRESS.code,
      });
      expect(MockBackupModel.create).not.toHaveBeenCalled();
    } finally {
      scanned.resolve();
      await pending;
      await done;
    }
    expect(MockBackupModel.create).toHaveBeenCalledOnce();
  });

  it('在线快照拒绝 rsync 源文件消失的退出码', async () => {
    spawnEmits((proc) => proc.emit('close', 24));
    await expect(
      service._rsyncSnapshot('s1', instanceDir, snapshotDir, { strict: true }),
    ).rejects.toThrow('Exit code 24');
  });
});

describe('executeRestore 安全网：后台竞态放弃与中段失败回滚', () => {
  let tmpRoot;
  let serversDir;
  let backupsDir;
  let manager;
  let service;

  beforeEach(() => {
    vi.clearAllMocks();
    MockBackupModel.findAll.mockReturnValue({ total: 0, backups: [] });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-restore-'));
    serversDir = path.join(tmpRoot, 'servers');
    backupsDir = path.join(tmpRoot, 'backups');
    fs.mkdirSync(serversDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    config.serversDir = serversDir;
    config.backupsDir = backupsDir;
    manager = makeManager();
    service = new BackupService(manager);
  });
  afterEach(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function goodSnapshot() {
    const snapshotDir = path.join(backupsDir, 's1', 'snap-good');
    fs.mkdirSync(path.join(snapshotDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(snapshotDir, 'world', 'level.dat'), 'SNAP-DATA');
    fs.writeFileSync(path.join(snapshotDir, 'server.properties'), 'level-name=world\n');
    return snapshotDir;
  }

  const backup = { id: 1, instance_id: 's1', name: '恢复源' };

  /* rename 不跨设备：实例目录不在 serversDir 下时（旧版目录名与 id 不同、
     或迁移过位置），暂存目录必须建在实例目录自己的父级，否则 EXDEV 失败、
     恢复根本走不下去 */
  it('实例目录在 serversDir 之外：暂存目录建在实例目录父级，恢复仍能完成', async () => {
    const elsewhere = path.join(tmpRoot, 'elsewhere');
    const externalDir = path.join(elsewhere, 'legacy-folder');
    fs.mkdirSync(path.join(externalDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'world', 'level.dat'), 'OLD');
    const snapshotDir = goodSnapshot();
    manager.getInstance = vi.fn(() => asInstance({ isRunning: false, isRconConnected: false }));
    vi.spyOn(service, '_restoreFromSnapshot').mockImplementation(async (_snap, target) => {
      fs.mkdirSync(path.join(target, 'world'), { recursive: true });
      fs.writeFileSync(path.join(target, 'world', 'level.dat'), 'RESTORED');
    });

    const renameTargets = [];
    const realRename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renameTargets.push(String(to));
      return realRename(from, to);
    });

    await service.executeRestore(1, backup, externalDir, snapshotDir, {});
    renameSpy.mockRestore();

    const staging = renameTargets.find((to) => to.includes('_pre_restore_'));
    expect(staging).toBeDefined();
    expect(path.dirname(staging)).toBe(elsewhere);
    expect(fs.readFileSync(path.join(externalDir, 'world', 'level.dat'), 'utf8')).toBe('RESTORED');
    expect(fs.readdirSync(elsewhere).filter((n) => n.includes('_pre_restore_'))).toEqual([]);
  });

  it('后台执行期间实例被启动：放弃恢复（pre_restore 未创建，原目录不受影响）', async () => {
    createTestInstance(serversDir);
    const snapshotDir = goodSnapshot();
    spawnSucceeds();
    // 后台执行期二次检查发现实例已被启动（同步段检查之后的竞态）
    manager.getInstance = vi.fn(() => asInstance({ isRunning: true, isRconConnected: false }));
    const failed = waitForEvent(manager, 'instance:restoreFailed');

    await expect(
      service.executeRestore(1, backup, path.join(serversDir, 's1'), snapshotDir, {}),
    ).rejects.toThrow('实例正在运行');
    await failed;

    // 二次运行检查发生在 rename 之前：原实例目录完好，无暂存残留
    expect(fs.readFileSync(path.join(serversDir, 's1', 'world', 'level.dat'), 'utf8')).toBe(
      'world-data',
    );
    expect(fs.readdirSync(serversDir).filter((n) => n.includes('_pre_restore_'))).toEqual([]);
    expect(MockBackupModel.update).toHaveBeenCalledWith(1, { status: 'completed' });
  });

  it('复制结果缺世界数据：删除半成品新目录 + pre_restore 原样回归（原世界不丢）', async () => {
    createTestInstance(serversDir);
    const snapshotDir = goodSnapshot();
    manager.getInstance = vi.fn(() => asInstance({ isRunning: false, isRconConnected: false }));
    // 模拟复制只写回部分文件（无 level.dat）：⑤ 校验失败触发完整回滚
    vi.spyOn(service, '_restoreFromSnapshot').mockImplementation(async () => {
      fs.mkdirSync(path.join(serversDir, 's1'), { recursive: true });
      fs.writeFileSync(path.join(serversDir, 's1', 'server.properties'), 'partial-copy');
    });
    const failed = waitForEvent(manager, 'instance:restoreFailed');

    await expect(
      service.executeRestore(1, backup, path.join(serversDir, 's1'), snapshotDir, {}),
    ).rejects.toThrow('no level.dat');
    await failed;

    // 回滚后：原实例目录（含原始世界数据）从 pre_restore rename 回来
    expect(fs.readFileSync(path.join(serversDir, 's1', 'world', 'level.dat'), 'utf8')).toBe(
      'world-data',
    );
    expect(fs.readFileSync(path.join(serversDir, 's1', 'server.properties'), 'utf8')).toBe(
      'level-name=world\n',
    );
    expect(fs.readdirSync(serversDir).filter((n) => n.includes('_pre_restore_'))).toEqual([]);
    expect(fs.existsSync(snapshotDir)).toBe(true); // 快照本身不受影响
    expect(MockBackupModel.update).toHaveBeenCalledWith(1, { status: 'completed' });
  });

  it('回滚中状态回写失败：不吞原错误（原恢复失败原因上抛）', async () => {
    createTestInstance(serversDir);
    const snapshotDir = goodSnapshot();
    manager.getInstance = vi.fn(() => asInstance({ isRunning: false, isRconConnected: false }));
    vi.spyOn(service, '_restoreFromSnapshot').mockImplementation(async () => {
      fs.mkdirSync(path.join(serversDir, 's1'), { recursive: true });
      fs.writeFileSync(path.join(serversDir, 's1', 'server.properties'), 'partial-copy');
    });
    MockBackupModel.update.mockImplementation(() => {
      throw new Error('db locked');
    });

    await expect(
      service.executeRestore(1, backup, path.join(serversDir, 's1'), snapshotDir, {}),
    ).rejects.toThrow('no level.dat');
    // 回滚的文件系统动作不受状态回写失败影响：原世界已还原
    expect(fs.readFileSync(path.join(serversDir, 's1', 'world', 'level.dat'), 'utf8')).toBe(
      'world-data',
    );
  });

  // 状态位复位回归守卫（审查 M1）：pre_restore 在步骤⑥被删掉之后，「回滚能力」已消失，
  // 此后（DB 回写/日志/事件派发）失败必须保留**已恢复成功**的实例目录。判据若是「本次
  // 是否换过目录」这个状态位而不复位，就会把一次成功的恢复反向销毁（删掉新目录 +
  // rename 已不存在的 pre_restore → 实例目录彻底消失）
  it('恢复已成功后置步骤（状态回写）失败：保留已恢复目录，不得反向销毁', async () => {
    createTestInstance(serversDir);
    const snapshotDir = goodSnapshot();
    manager.getInstance = vi.fn(() => asInstance({ isRunning: false, isRconConnected: false }));
    // 复制成功且带世界数据：⑤ 校验通过，流程走到 ⑥（删 pre_restore → 回写状态）
    vi.spyOn(service, '_restoreFromSnapshot').mockImplementation(async (_snap, target) => {
      fs.mkdirSync(path.join(target, 'world'), { recursive: true });
      fs.writeFileSync(path.join(target, 'world', 'level.dat'), 'RESTORED');
    });
    MockBackupModel.update.mockImplementation(() => {
      throw new Error('db locked');
    });
    const failed = waitForEvent(manager, 'instance:restoreFailed');

    await expect(
      service.executeRestore(1, backup, path.join(serversDir, 's1'), snapshotDir, {}),
    ).rejects.toThrow('db locked');
    await failed;

    // 已恢复的实例目录必须原样保留（内容是新世界，不是被回滚掉的旧数据）
    expect(fs.readFileSync(path.join(serversDir, 's1', 'world', 'level.dat'), 'utf8')).toBe(
      'RESTORED',
    );
    // 且没有把 pre_restore 又搬回来（旧目录在 ⑥ 已按设计删除）
    expect(fs.readdirSync(serversDir).filter((n) => n.includes('_pre_restore_'))).toEqual([]);
    expect(fs.existsSync(snapshotDir)).toBe(true);
  });

  it('_copyBackJarFiles：配置 jar 与扫描 *.jar 均复制回；单文件复制失败不中断', async () => {
    const preRestore = path.join(serversDir, 'pre');
    const newInstance = path.join(serversDir, 'new');
    fs.mkdirSync(preRestore, { recursive: true });
    fs.mkdirSync(newInstance, { recursive: true });
    fs.writeFileSync(path.join(preRestore, 'server.jar'), 'preferred');
    fs.writeFileSync(path.join(preRestore, 'other.jar'), 'scanned');
    fs.writeFileSync(path.join(preRestore, 'notes.txt'), 'not-jar');

    const realCopy = fs.copyFileSync.bind(fs);
    const copied = [];
    vi.spyOn(fs, 'copyFileSync').mockImplementation((src, dst) => {
      if (String(dst).endsWith('server.jar')) throw new Error('EBUSY: locked');
      copied.push(String(dst));
      return realCopy(src, dst);
    });
    service._copyBackJarFiles(preRestore, newInstance, 'server.jar');
    vi.restoreAllMocks();

    // 优先配置的 server.jar 复制失败：仅警告，扫描到的 other.jar 仍复制成功
    expect(fs.existsSync(path.join(newInstance, 'other.jar'))).toBe(true);
    expect(fs.existsSync(path.join(newInstance, 'notes.txt'))).toBe(false);
    expect(copied.some((d) => d.endsWith('other.jar'))).toBe(true);
  });

  it('_copyBackJarFiles：pre_restore 不可读时按配置 jarFile 兜底（不抛错）', () => {
    const newInstance = path.join(serversDir, 'new');
    fs.mkdirSync(newInstance, { recursive: true });
    expect(() =>
      service._copyBackJarFiles(path.join(serversDir, 'ghost-pre'), newInstance, 'server.jar'),
    ).not.toThrow();
    expect(fs.existsSync(path.join(newInstance, 'server.jar'))).toBe(false);
  });

  it('_hasLevelData：目录不可读返回 false（恢复结果校验据此走回滚）', () => {
    expect(service._hasLevelData(path.join(serversDir, 'ghost-inst'))).toBe(false);
  });
});

describe('createBackup / restoreBackup / deleteBackup 入口校验缺口收口', () => {
  let tmpRoot;
  let serversDir;
  let backupsDir;
  let manager;
  let service;

  beforeEach(() => {
    vi.clearAllMocks();
    // vi.restoreAllMocks 只恢复 spyOn，对 vi.fn 模块 mock 的 implementation 不清除
    // （前组「回滚中状态回写失败」的 update→throw 遗留会污染本组）——显式重置
    MockBackupModel.update.mockReset().mockImplementation((id, data) => ({ id, ...data }));
    MockBackupModel.findAll.mockReturnValue({ total: 0, backups: [] });
    MockBackupModel.create.mockReturnValue({ id: 1, instanceId: 's1', name: 'x' });
    MockBackupModel.findByIdWithPath.mockReturnValue(null);
    MockBackupModel.delete.mockReturnValue(true);
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-entry-'));
    serversDir = path.join(tmpRoot, 'servers');
    backupsDir = path.join(tmpRoot, 'backups');
    fs.mkdirSync(serversDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    config.serversDir = serversDir;
    config.backupsDir = backupsDir;
    manager = makeManager();
    service = new BackupService(manager);
  });
  afterEach(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('同实例已有 creating 中：互斥拒绝（BACKUP_IN_PROGRESS，覆盖调度器入口）', async () => {
    MockBackupModel.findAll.mockImplementation((q) =>
      q.status === 'creating' ? { total: 1, backups: [] } : { total: 0, backups: [] },
    );
    await expect(service.createBackup('s1', {})).rejects.toMatchObject({
      code: ErrorCodes.BACKUP_IN_PROGRESS.code,
    });
    expect(MockBackupModel.create).not.toHaveBeenCalled();
  });

  /* 快照源必须是实例目录本身：按 id 重拼会指向另一个目录，
     搬过位置的实例会备份到不存在的路径（或别的实例的旧数据） */
  it('实例目录在 serversDir 之外：快照源就是该目录，不按 id 重拼', async () => {
    const elsewhere = path.join(tmpRoot, 'elsewhere');
    const externalDir = path.join(elsewhere, 'legacy-folder');
    fs.mkdirSync(path.join(externalDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'world', 'level.dat'), 'EXTERNAL');
    manager.getInstance = vi.fn().mockReturnValue(
      asInstance({
        id: 's1',
        serverPath: externalDir,
        isRunning: false,
        isRconConnected: false,
        jarFile: 'server.jar',
      }),
    );
    spawnSucceeds();
    vi.spyOn(BackupService.prototype, '_verifySnapshot').mockResolvedValue();
    const done = waitForEvent(manager, 'instance:backupComplete');

    await service.createBackup('s1', {});
    await done;

    const rsyncCall = mockSpawn.mock.calls.find((c) => c[0] === 'rsync');
    expect(rsyncCall).toBeDefined();
    expect(rsyncCall[1].at(-2)).toBe(`${externalDir}/`);
  });

  it('实例未设置 serverPath 时，预估空间只接受实例根下的真实目录', async () => {
    const actual = createTestInstance(serversDir, 'other');
    fs.symlinkSync(
      actual,
      path.join(serversDir, 's1'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    manager.getInstance.mockReturnValue({ id: 's1' });
    vi.spyOn(service, 'executeBackup').mockResolvedValue();
    await expect(service.createBackup('s1')).rejects.toMatchObject({
      code: ErrorCodes.PATH_TRAVERSAL_DETECTED.code,
    });
  });

  it('statfs 不可用（罕见平台）：跳过磁盘预检不阻断备份（非 AppError 被吞）', async () => {
    createTestInstance(serversDir);
    manager.getInstance = vi.fn().mockReturnValue(
      asInstance({
        id: 's1',
        serverPath: path.join(serversDir, 's1'),
        isRunning: false,
        isRconConnected: false,
        jarFile: 'server.jar',
      }),
    );
    const statfsSpy = vi.spyOn(fs, 'statfsSync').mockImplementation(() => {
      throw new Error('statfs unsupported on this platform');
    });
    vi.spyOn(BackupService.prototype, '_createSnapshot').mockImplementation(
      async (_id, _instanceDir, dir) => {
        fs.mkdirSync(path.join(dir, 'world'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'world', 'level.dat'), 'x');
      },
    );
    const done = waitForEvent(manager, 'instance:backupComplete');
    try {
      await expect(service.createBackup('s1', {})).resolves.toBeTruthy();
      await done;
    } finally {
      statfsSpy.mockRestore();
    }
  });

  /* 实例目录的权威值是 serverPath：搬过目录的实例，serversDir/id 是一个不存在的空路径，
     拿它去预估大小恒得 0，磁盘预检就成了摆设。这里用一个只有 serverPath 才看得见的
     大世界把差异暴露出来——目录取错时预检放行，备份照做。 */
  it('磁盘预检按 serverPath 预估：serversDir/id 不存在时不能拿 0 当大小', async () => {
    const movedDir = path.join(tmpRoot, 'moved-s1');
    fs.mkdirSync(path.join(movedDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(movedDir, 'world', 'level.dat'), 'moved-world');
    fs.writeFileSync(path.join(movedDir, 'world', 'region.mca'), Buffer.alloc(2 * 1024 * 1024));
    manager.getInstance = vi.fn().mockReturnValue(
      asInstance({
        id: 's1',
        serverPath: movedDir,
        isRunning: false,
        isRconConnected: false,
        jarFile: 'server.jar',
      }),
    );
    const statfsSpy = vi
      .spyOn(fs, 'statfsSync')
      .mockReturnValue({ bavail: 1, bsize: 1024 * 1024, blocks: 1, bfree: 1, files: 1, ffree: 1 });

    try {
      await expect(service.createBackup('s1', {})).rejects.toThrow('磁盘剩余空间不足');
    } finally {
      statfsSpy.mockRestore();
    }
  });

  it('restoreBackup：备份不存在 → BACKUP_NOT_FOUND', async () => {
    MockBackupModel.findByIdWithPath.mockReturnValue(null);
    await expect(service.restoreBackup(404)).rejects.toMatchObject({
      code: ErrorCodes.BACKUP_NOT_FOUND.code,
    });
  });

  it('restoreBackup：实例目录不存在 → 明确报错（同步段拦截）', async () => {
    const snapshotDir = path.join(backupsDir, 'gone', 'snap');
    fs.mkdirSync(snapshotDir, { recursive: true });
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 2,
      instance_id: 'gone',
      status: 'completed',
      file_path: snapshotDir,
    });
    await expect(service.restoreBackup(2)).rejects.toThrow('Instance directory not found');
  });

  it('restoreBackup：file_path 指向文件而非目录 → 4xx（VALIDATION_ERROR，与下载侧同码）且原实例目录未动', async () => {
    const instanceDir = createTestInstance(serversDir);
    // 哨兵：恢复若在任何阶段触碰实例目录，下面的逐字节快照必然变化
    fs.writeFileSync(path.join(instanceDir, 'SENTINEL.txt'), 'DO-NOT-TOUCH');
    const before = snapshotTree(instanceDir);

    const filePath = path.join(backupsDir, 's1', 'not-a-dir');
    fs.mkdirSync(path.join(backupsDir, 's1'), { recursive: true });
    fs.writeFileSync(filePath, 'stray file bytes');
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 3,
      instance_id: 's1',
      status: 'completed',
      file_path: filePath,
    });

    const err = await service.restoreBackup(3).then(
      () => null,
      (e) => e,
    );
    // 钉住错误形状：4xx 语义的 AppError，不是普通 Error（500）
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe(ErrorCodes.VALIDATION_ERROR.code);
    expect(err.status).toBe(ErrorCodes.VALIDATION_ERROR.status);
    expect(err.message).toBe('Snapshot path is not a directory');
    // 同步段拦截：未置 restoring、未开后台恢复
    expect(MockBackupModel.update).not.toHaveBeenCalled();
    // 原实例目录逐字节未动（含 sentinel），且无 pre_restore 暂存残留
    expect(snapshotTree(instanceDir)).toEqual(before);
    expect(fs.readdirSync(serversDir).filter((n) => n.includes('_pre_restore_'))).toEqual([]);
  });

  it.each([
    ['null', null],
    ['empty string', ''],
    ['whitespace-only', '   '],
    ['non-string', 12345],
  ])(
    'restoreBackup：file_path 为 %s → BACKUP_NOT_FOUND（不被当作 cwd，也不抛普通 Error）',
    async (_label, filePath) => {
      createTestInstance(serversDir);
      MockBackupModel.findByIdWithPath.mockReturnValue({
        id: 4,
        instance_id: 's1',
        status: 'completed',
        file_path: filePath,
      });
      await expect(service.restoreBackup(4)).rejects.toMatchObject({
        code: ErrorCodes.BACKUP_NOT_FOUND.code,
      });
    },
  );

  it('restoreBackup：快照目录在磁盘上不存在 → BACKUP_NOT_FOUND（与下载侧同码，不再落 500）', async () => {
    const instanceDir = createTestInstance(serversDir);
    const before = snapshotTree(instanceDir);
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 5,
      instance_id: 's1',
      status: 'completed',
      file_path: path.join(service.backupsDir, 's1', 'ghost-snapshot'),
    });
    const err = await service.restoreBackup(5).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe(ErrorCodes.BACKUP_NOT_FOUND.code);
    expect(err.status).toBe(ErrorCodes.BACKUP_NOT_FOUND.status);
    expect(MockBackupModel.update).not.toHaveBeenCalled();
    expect(snapshotTree(instanceDir)).toEqual(before);
  });

  it('deleteBackup：备份不存在 → BACKUP_NOT_FOUND', async () => {
    MockBackupModel.findByIdWithPath.mockReturnValue(null);
    await expect(service.deleteBackup(404)).rejects.toMatchObject({
      code: ErrorCodes.BACKUP_NOT_FOUND.code,
    });
  });

  it('deleteBackup：creating 状态互斥（与 restoring 同一拒绝分支）', async () => {
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 5,
      instance_id: 's1',
      status: 'creating',
      file_path: null,
    });
    await expect(service.deleteBackup(5)).rejects.toMatchObject({
      code: ErrorCodes.BACKUP_IN_PROGRESS.code,
    });
    expect(MockBackupModel.delete).not.toHaveBeenCalled();
  });
});

// 快照归属校验：常规快照必须住在「本行实例」的备份子目录内；挂载来的
// 归档快照（source_archive_id 非空）住在**原归档实例**目录下，基准放宽到 backupsDir，
// 但仍被「一级目录 = 声明的归档 id」卡住。放宽是本轮修的关键：归档快照的实例 id
// 不复用，标注行却按常规基准校验时，跨实例挂载出来的条目一恢复就是 403
describe('restoreBackup 快照归属校验：常规行严格 / 挂载行放宽但不越界', () => {
  let tmpRoot;
  let serversDir;
  let backupsDir;
  let service;
  let executeSpy;

  const ARCHIVE_ID = 'paper-1a2b3c4d';

  /** 造一份可用快照（level.dat 位于 <world>/ 直接层）并返回路径 */
  function makeSnapshot(parentDir, name = 'snap-a', worldName = 'world') {
    const dir = path.join(parentDir, name);
    fs.mkdirSync(path.join(dir, worldName), { recursive: true });
    fs.writeFileSync(path.join(dir, worldName, 'level.dat'), 'archived-world');
    return dir;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    MockBackupModel.findAll.mockReturnValue({ total: 0, backups: [] });
    MockBackupModel.update.mockReset().mockImplementation((id, data) => ({ id, ...data }));
    MockBackupModel.resetStaleInProgress.mockReset();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-own-'));
    serversDir = path.join(tmpRoot, 'servers');
    backupsDir = path.join(tmpRoot, 'backups');
    fs.mkdirSync(serversDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });
    config.serversDir = serversDir;
    config.backupsDir = backupsDir;
    service = new BackupService(makeManager());
    // 同步段通过后 restoreBackup 会 fire-and-forget 后台恢复：本组只验归属门，
    // 替身后台执行，断言「放行 = 置 restoring 并进入后台」
    executeSpy = vi.spyOn(BackupService.prototype, 'executeRestore').mockResolvedValue(true);
  });
  afterEach(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('挂载行：快照位于原归档实例目录下 → 放行（跨实例挂载后一键恢复可达）', async () => {
    createTestInstance(serversDir, 'fabric-99999999');
    const snapshotDir = makeSnapshot(path.join(backupsDir, ARCHIVE_ID));
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 7,
      instance_id: 'fabric-99999999',
      status: 'completed',
      file_path: snapshotDir,
      source_archive_id: ARCHIVE_ID,
    });

    await expect(service.restoreBackup(7)).resolves.toBe(true);
    expect(MockBackupModel.update).toHaveBeenCalledWith(7, { status: 'restoring' });
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('挂载行：声明归档 id 与所在目录不一致（记录被改）→ 403 且不置 restoring', async () => {
    createTestInstance(serversDir, 'fabric-99999999');
    const snapshotDir = makeSnapshot(path.join(backupsDir, 'paper-9f9f9f9f'));
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 8,
      instance_id: 'fabric-99999999',
      status: 'completed',
      file_path: snapshotDir,
      source_archive_id: ARCHIVE_ID,
    });

    const err = await service.restoreBackup(8).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe(ErrorCodes.PATH_TRAVERSAL_DETECTED.code);
    expect(err.status).toBe(ErrorCodes.PATH_TRAVERSAL_DETECTED.status);
    expect(MockBackupModel.update).not.toHaveBeenCalled();
    expect(executeSpy).not.toHaveBeenCalled();
  });

  it('挂载行：file_path 指到 backupsDir 之外 → 403（放宽不等于放弃包含校验）', async () => {
    createTestInstance(serversDir, 'fabric-99999999');
    const outsideDir = path.join(tmpRoot, 'elsewhere', ARCHIVE_ID, 'snap-a');
    fs.mkdirSync(path.join(outsideDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'world', 'level.dat'), 'x');
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 9,
      instance_id: 'fabric-99999999',
      status: 'completed',
      file_path: outsideDir,
      source_archive_id: ARCHIVE_ID,
    });

    await expect(service.restoreBackup(9)).rejects.toMatchObject({
      code: ErrorCodes.PATH_TRAVERSAL_DETECTED.code,
    });
    expect(MockBackupModel.update).not.toHaveBeenCalled();
  });

  it('挂载行：file_path 指向归档目录本身（不是快照子目录）→ 403', async () => {
    createTestInstance(serversDir, 'fabric-99999999');
    const archiveDir = path.join(backupsDir, ARCHIVE_ID);
    makeSnapshot(archiveDir);
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 10,
      instance_id: 'fabric-99999999',
      status: 'completed',
      file_path: archiveDir,
      source_archive_id: ARCHIVE_ID,
    });

    await expect(service.restoreBackup(10)).rejects.toMatchObject({
      code: ErrorCodes.PATH_TRAVERSAL_DETECTED.code,
    });
    expect(MockBackupModel.update).not.toHaveBeenCalled();
  });

  it('常规行（无挂载标记）：指向另一个实例的快照目录 → 403（原判据不因本次放宽而松动）', async () => {
    createTestInstance(serversDir, 's1');
    const snapshotDir = makeSnapshot(path.join(backupsDir, 'paper-1a2b3c4d'));
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 11,
      instance_id: 's1',
      status: 'completed',
      file_path: snapshotDir,
      source_archive_id: null,
    });

    await expect(service.restoreBackup(11)).rejects.toMatchObject({
      code: ErrorCodes.PATH_TRAVERSAL_DETECTED.code,
    });
    expect(MockBackupModel.update).not.toHaveBeenCalled();
  });

  it('常规行：指向本实例备份子目录 → 照常放行（放宽分支不影响既有路径）', async () => {
    createTestInstance(serversDir, 's1');
    const snapshotDir = makeSnapshot(path.join(backupsDir, 's1'));
    MockBackupModel.findByIdWithPath.mockReturnValue({
      id: 12,
      instance_id: 's1',
      status: 'completed',
      file_path: snapshotDir,
      source_archive_id: null,
    });

    await expect(service.restoreBackup(12)).resolves.toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('cleanupOldBackups：时间上限与失败容忍', () => {
  let manager;
  let service;
  beforeEach(() => {
    vi.clearAllMocks();
    manager = makeManager();
    service = new BackupService(manager);
  });

  it('超过 maxAgeDays 的备份被清理（数量上限内仍按时间删除）', async () => {
    const backups = Array.from({ length: 3 }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (40 - i));
      return { id: i + 1, createdAt: d.toISOString() };
    });
    MockBackupModel.findAll.mockReturnValue({ total: 3, backups });
    const deleteSpy = vi.spyOn(service, 'deleteBackup').mockResolvedValue(true);

    const deleted = await service.cleanupOldBackups('s1', { maxBackups: 10, maxAgeDays: 30 });
    expect(deleted).toBe(3);
    expect(deleteSpy.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
  });

  it('单条删除失败：记日志继续（deletedCount 只计成功，不中断清理循环）', async () => {
    const backups = Array.from({ length: 3 }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (40 - i));
      return { id: i + 1, createdAt: d.toISOString() };
    });
    MockBackupModel.findAll.mockReturnValue({ total: 3, backups });
    const deleteSpy = vi
      .spyOn(service, 'deleteBackup')
      .mockRejectedValueOnce(new Error('rm failed'))
      .mockResolvedValue(true);

    const deleted = await service.cleanupOldBackups('s1', { maxBackups: 10, maxAgeDays: 30 });
    expect(deleted).toBe(2);
    expect(deleteSpy).toHaveBeenCalledTimes(3);
  });
});

describe('detectOrphanedPreRestoreDirs：崩溃残留检测', () => {
  let tmpRoot;
  let serversDir;
  beforeEach(() => {
    vi.clearAllMocks();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-orphan-'));
    serversDir = path.join(tmpRoot, 'servers');
    fs.mkdirSync(serversDir, { recursive: true });
    config.serversDir = serversDir;
  });
  afterEach(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('残留 pre_restore 目录检出并告警；正常实例目录不计入', () => {
    fs.mkdirSync(path.join(serversDir, 's1_pre_restore_2026-09-05T10-00-00-000Z'));
    fs.mkdirSync(path.join(serversDir, 's1'));
    const service = new BackupService(null);
    expect(service.detectOrphanedPreRestoreDirs()).toBe(1);
  });

  /* 暂存目录建在实例目录的父级，实例目录不一定在 serversDir 下
     （旧版目录名与实例 id 不同、或迁移过位置），只扫 serversDir 会漏 */
  it('实例目录在 serversDir 之外：暂存目录残留按实例目录父级检出', () => {
    const movedParent = path.join(tmpRoot, 'elsewhere');
    fs.mkdirSync(path.join(movedParent, 'legacy-folder'), { recursive: true });
    fs.mkdirSync(path.join(movedParent, 'legacy-folder_pre_restore_2026-09-05T10-00-00-000Z'));
    const manager = new EventEmitter();
    manager.instances = new Map([
      ['survival-1a2b3c4d', { serverPath: path.join(movedParent, 'legacy-folder') }],
    ]);
    const service = new BackupService(manager);
    expect(service.detectOrphanedPreRestoreDirs()).toBe(1);
  });

  it('无残留 / serversDir 不可读均返回 0', () => {
    const service = new BackupService(null);
    expect(service.detectOrphanedPreRestoreDirs()).toBe(0);
    config.serversDir = path.join(tmpRoot, 'ghost-servers');
    expect(service.detectOrphanedPreRestoreDirs()).toBe(0);
  });
});

describe('estimateDirSize 边界：目录缺失 / 排除清单 / 统计竞态', () => {
  let tmpRoot;
  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bu-size-'));
  });
  afterEach(() => {
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('目录不存在：返回 0（由后续备份/恢复路径报错）', async () => {
    await expect(estimateDirSize(path.join(tmpRoot, 'ghost'))).resolves.toBe(0);
  });

  it('排除清单：logs/pid/lock/hs_err/jarFile 不计入，世界数据计入', async () => {
    const dir = path.join(tmpRoot, 'inst');
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'logs', 'latest.log'), 'x'.repeat(100));
    fs.writeFileSync(path.join(dir, 'server.pid'), 'x'.repeat(10));
    fs.writeFileSync(path.join(dir, 'run.lock'), 'x'.repeat(10));
    fs.writeFileSync(path.join(dir, 'hs_err_pid1.log'), 'x'.repeat(10));
    fs.writeFileSync(path.join(dir, 'server.jar'), 'x'.repeat(50));
    fs.writeFileSync(path.join(dir, 'world', 'level.dat'), 'x'.repeat(70));
    const size = await estimateDirSize(dir, { jarFile: 'server.jar' });
    expect(size).toBe(70);
  });

  it('文件在统计间隙被删除（运行中实例竞态）：跳过不抛错', async () => {
    const dir = path.join(tmpRoot, 'inst');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.bin'), 'x'.repeat(30));
    const realStat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (p) => {
      if (String(p).endsWith('a.bin')) throw new Error('file vanished mid-scan');
      return realStat(p);
    });
    try {
      await expect(estimateDirSize(dir)).resolves.toBe(0);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('工具函数与单例', () => {
  it('sanitizeFileName：Windows 非法字符与控制字符替换，中文/Unicode 保留', () => {
    expect(sanitizeFileName('a<b>:"/d\\e|f?*g')).toBe('a_b____d_e_f__g');
    expect(sanitizeFileName('name\u0001with\u001fctrl')).toBe('name_with_ctrl');
    expect(sanitizeFileName('每日备份')).toBe('每日备份');
    expect(sanitizeFileName(42)).toBe('42');
  });

  it('getBackupService：模块级单例（多次调用同一实例）', () => {
    const a = getBackupService();
    const b = getBackupService();
    expect(a).toBe(b);
    expect(a).toBeInstanceOf(BackupService);
  });
});
