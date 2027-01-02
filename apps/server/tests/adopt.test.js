/**
 * 孤儿进程接管域测试（根修）
 * - pid 文件写/读/删（spawn 后落盘、exit 清理的线索文件）
 * - adoptFromPidFile：活 pid 接管（运行态恢复 + 当前状态快照）/ 死 pid 清残留
 * - 看门狗：接管进程死亡后的状态收敛（_manualStop 区分 stopped/crash）
 * - 接管实例命令通道语义：无 RCON 时 sendCommand 如实拒绝
 */
import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

vi.mock('../src/config.js', async () => {
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-adopt-test-'));
  return {
    default: {
      port: 0,
      serversDir: path.join(tmpRoot, 'servers'),
      dataDir: path.join(tmpRoot, 'data'),
      backupsDir: path.join(tmpRoot, 'backups'),
      logLevel: 'info',
      rateLimit: { windowMs: 60000, max: 100 },
      autoStartDelayMs: 2000,
      crashLoop: { windowMs: 300000, maxCrashes: 5 },
    },
  };
});

import {
  PID_FILE_NAME,
  _withPidFileArg,
  _readPidFile,
  _removePidFile,
  _startAdoptWatchdog,
  _stopAdoptWatchdog,
  adoptOrphanInstances,
} from '../src/services/mc-server/adopt.js';
import { MCServerInstance } from '../src/services/mc_server.js';

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-adopt-fixture-'));
const DEAD_PID = 999999;

// 活体用真实子进程，且 cwd 就是实例目录：身份判据取的是 /proc/<pid>/cwd，
// 只有真的「在该目录下跑的进程」才算本实例的进程（用测试进程自身会绕过这条判据）
const children = [];
function spawnFakeServer(cwd) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd,
    stdio: 'ignore',
  });
  children.push(child);
  return child.pid;
}

function makeInstance(name) {
  const serverPath = path.join(tmpBase, name);
  fs.mkdirSync(serverPath, { recursive: true });
  // 裸原型实例（同 level-dat.test 模式）：验证 Object.assign 挂载后的 this 绑定
  const inst = Object.create(MCServerInstance.prototype);
  inst.id = name;
  inst.serverPath = serverPath;
  inst.jarFile = 'server.jar';
  inst.properties = {};
  inst.isRunning = false;
  inst.adopted = false;
  inst.adoptedPid = null;
  inst._adoptTimer = null;
  inst._logTailTimer = null;
  inst._logTailState = null;
  inst.process = null;
  inst.logBuffer = [];
  inst.players = new Map();
  inst.startTime = null;
  inst._manualStop = false;
  inst._statsTimer = null;
  inst._rconClient = null;
  return inst;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(MCServerInstance.prototype, '_detectPublicIp').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
  }
  _stopAdoptWatchdog.call({ _adoptTimer: null });
  // SIGKILL 之后句柄不是立刻释放：Windows 上仍在被占用的目录 rmSync 会抛
  // EPERM/EBUSY（Linux 上 unlink 已打开的文件不报错）。这属于收尾失败，
  // 不该让整份测试报红——重试一次，仍不行就留个临时目录（tmp 会被系统回收）。
  try {
    fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* 临时目录留给系统回收 */
  }
});

describe('pid 文件与启动参数注入', () => {
  it('_withPidFileArg 插在 -jar <path> 之后（应用参数位置），不破坏 nogui', () => {
    const inst = makeInstance('pid-arg');
    const args = inst._withPidFileArg(['-Xmx2G', '-jar', '/srv/a/server.jar', 'nogui']);
    expect(args).toEqual([
      '-Xmx2G',
      '-jar',
      '/srv/a/server.jar',
      '--pidFile',
      path.join(inst.serverPath, PID_FILE_NAME),
      'nogui',
    ]);
  });

  it('无 -jar（Fabric/Forge 的 @argfile 形态）时追加在末尾', () => {
    const inst = makeInstance('pid-arg-file');
    const args = inst._withPidFileArg(['-Xmx2G', '@user_jvm_args.txt', '@libraries/unix_args.txt']);
    expect(args.slice(-2)).toEqual(['--pidFile', path.join(inst.serverPath, PID_FILE_NAME)]);
  });

  it('用户已指定 --pidFile 时不覆盖', () => {
    const inst = makeInstance('pid-arg-user');
    const args = ['-jar', '/srv/b/server.jar', '--pidFile', '/tmp/mine.pid'];
    expect(inst._withPidFileArg(args)).toBe(args);
  });

  it('_readPidFile 解析服务端写出的纯数字（含尾随换行），非法内容返回 null', () => {
    const inst = makeInstance('pid-read');
    const pidPath = path.join(inst.serverPath, PID_FILE_NAME);
    fs.writeFileSync(pidPath, '12345\n');
    expect(inst._readPidFile()).toBe(12345);
    fs.writeFileSync(pidPath, 'not-a-pid');
    expect(inst._readPidFile()).toBeNull();
    fs.unlinkSync(pidPath);
    expect(inst._readPidFile()).toBeNull();
  });

  it('_removePidFile 幂等（不存在不抛）', () => {
    const inst = makeInstance('pid-remove');
    expect(() => inst._removePidFile()).not.toThrow();
    fs.writeFileSync(path.join(inst.serverPath, PID_FILE_NAME), '12345');
    inst._removePidFile();
    expect(fs.existsSync(path.join(inst.serverPath, PID_FILE_NAME))).toBe(false);
  });
});

// 组级余量：本组每条都要起真实子进程并等它出现在 /proc（Linux）——进程启动与
// /proc 扫描的耗时由内核调度决定，不随机器变好而消失。其中带 linuxOnly 的两条
// 在 Windows 上从不执行，本地看不到它们是否逼近全局 5s 上限。
describe('adoptFromPidFile 接管', { timeout: 30_000 }, () => {
  it('接管以后只使用本轮启动确认的世界，缺少证据时不借配置目录补死亡差额', () => {
    vi.useFakeTimers();
    const read = (known) => {
      const inst = makeInstance(known ? 'level-witness' : 'level-unknown');
      inst._readPidFile = () => 4567;
      inst._isPidAlive = () => true;
      inst._procStartTimeMs = () => (known ? Date.now() - 60_000 : null);
      inst.properties = { 'level-name': 'future' };
      inst._pendingIps = new Map();
      inst.playerEvents = new Map();
      inst._startStatsCollection = vi.fn();
      inst._msmpNotifStart = vi.fn();
      inst._loadPlayerData = () => ({});
      inst._getPlayerUuid = () => '00000000-0000-4000-8000-000000000001';
      inst._loadPlayerRealStats = vi.fn(() => ({ deaths: 3 }));
      fs.mkdirSync(path.join(inst.serverPath, 'logs'));
      fs.writeFileSync(
        inst._logTailPath(),
        '[01:12:42] [Server thread/INFO]: Preparing level "active"\n',
      );
      inst.adoptFromPidFile();
      inst._registerPlayerJoin('Steve', 'msmp');
      inst._stopAdoptedLogTail();
      inst._stopAdoptWatchdog();
      clearInterval(inst._saveTimer);
      return [inst._getSafeLevelName(), inst._loadPlayerRealStats.mock.calls.length];
    };
    expect([read(true), read(false)]).toEqual([
      ['active', 1],
      ['future', 0],
    ]);
  });

  it('pid 文件指向本实例进程 → 恢复运行态和日志续读，只广播快照，不宣告开服', () => {
    const inst = makeInstance('adopt-alive');
    const pid = spawnFakeServer(inst.serverPath);
    fs.writeFileSync(path.join(inst.serverPath, PID_FILE_NAME), String(pid));
    const events = [];
    inst.on('status', (s) => events.push(s));

    const ok = inst.adoptFromPidFile();

    expect(ok).toBe(true);
    expect(inst.isRunning).toBe(true);
    expect(inst.adopted).toBe(true);
    expect(inst.adoptedPid).toBe(pid);
    expect(inst.process).toBeNull();
    // startTime 取进程自己的启动时刻（/proc），不是接管时刻：应 ≈ 现在且不晚于现在
    expect(inst.startTime).toBeLessThanOrEqual(Date.now());
    expect(inst.startTime).toBeGreaterThan(Date.now() - 60000);
    // 接管对用户无感：不向终端注入任何提示行（日志由 log-tail 续读 latest.log）
    expect(inst.logBuffer).toHaveLength(0);
    expect(inst._logTailTimer).not.toBeNull();
    expect(inst.startupState).toBe('unknown');
    inst._ingestLogText('[12:00:00] [Server thread/INFO]: Done (2.345s)! For help, type "help"');
    expect(inst.startupState).toBe('unknown');
    expect(events).toEqual([
      {
        status: 'running',
        isRunning: true,
        startupState: 'unknown',
        players: [],
        tps: null,
        msmpPush: false,
      },
    ]);
    inst._stopAdoptWatchdog();
    inst._stopAdoptedLogTail();
    inst._stopStatsCollection();
  });

  it('接管恢复世界基线、MSMP 与定时档案；看门狗确认退出后不再采集或重连', async () => {
    vi.useFakeTimers();
    const inst = new MCServerInstance({
      id: 'adopt-observers',
      name: 'adopt-observers',
      serverPath: path.join(tmpBase, 'adopt-observers'),
    });
    const since = Date.now() - 120_000;
    const bound = { text: 'Json-RPC Management connection listening on localhost:25585' };
    inst.logBuffer = [bound];
    inst._readPidFile = () => 12345;
    inst._isPidAlive = vi.fn(() => true);
    inst._procStartTimeMs = () => since;
    inst._readWeatherFromLevelDat = () => 'rain';
    inst._worldTime = 12000;
    inst._worldDay = 5;
    inst._weather = 'clear';
    inst._collectStats = vi.fn();
    inst._collectWorldState = vi.fn(async () => {});
    inst._collectPlayerStats = vi.fn(async () => {});
    inst._collectMspt = vi.fn(async () => {});
    inst._reconcilePlayers = vi.fn(async () => {});
    inst._savePlayerData = vi.fn();
    inst._msmpNotifConnect = vi.fn(() => inst._msmpNotifScheduleReconnect());
    const steve = { name: 'Steve' };

    inst.adoptFromPidFile();
    inst.adoptFromPidFile();
    inst.players.set(steve.name, steve);
    expect.soft(inst.startTime).toBe(since);
    expect.soft(inst.logBuffer).toEqual([bound]);
    expect.soft([inst._worldTime, inst._worldDay, inst._weather]).toEqual([null, null, 'rain']);
    expect.soft(inst._msmpNotifConnect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect.soft(inst._savePlayerData.mock.calls).toEqual([['Steve', steve]]);
    expect.soft(inst._msmpNotifConnect.mock.calls.length).toBeGreaterThan(1);

    inst._isPidAlive.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(inst.players.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 下面三条验证的是 /proc 身份核对：_isPidAlive 在 win32 上直接 return true
  // （没有 /proc 就没有 cwd/cmdline 可比对，只能退化为纯验活），
  // 于是「不是我的进程 → 不接管」永远不成立。这不是实现坏了，是这条判据本身
  // 依赖 Linux 才有的 /proc；无 pidFile 的兜底扫描同理不存在于 Windows。
  // oxlint-disable-next-line vitest/expect-expect -- 这一行只是在造用例别名，不是用例块
  const linuxOnly = it.skipIf(process.platform !== 'linux');

  linuxOnly(
    'pid 文件缺失但实例进程在跑 → /proc 兜底接管（覆盖服务端还没写出 pidFile 的窗口）',
    () => {
      const inst = makeInstance('adopt-procscan');
      const pid = spawnFakeServer(inst.serverPath);
      expect(fs.existsSync(path.join(inst.serverPath, PID_FILE_NAME))).toBe(false);

      expect(inst.adoptFromPidFile()).toBe(true);
      expect(inst.adoptedPid).toBe(pid);
      inst._stopAdoptWatchdog();
      inst._stopAdoptedLogTail();
      inst._stopStatsCollection();
    },
  );

  linuxOnly('pid 文件指向别的目录的进程 → 不接管（pid 复用/串实例的防线）', () => {
    const inst = makeInstance('adopt-foreign');
    // 子进程 cwd 是系统临时目录，不是本实例目录
    const pid = spawnFakeServer(os.tmpdir());
    fs.writeFileSync(path.join(inst.serverPath, PID_FILE_NAME), String(pid));

    expect(inst.adoptFromPidFile()).toBe(false);
    expect(inst.isRunning).toBe(false);
  });

  linuxOnly(
    '命令行里提到实例路径、但不在该目录运行的进程 → 不接管（rsync/tail 这类旁观进程）',
    () => {
      const inst = makeInstance('adopt-bystander');
      // cwd 在系统临时目录，只有 argv 里带了实例路径：只看命令行的判定会把它认成本实例进程
      const child = spawn(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)', path.join(inst.serverPath, 'logs', 'latest.log')],
        { cwd: os.tmpdir(), stdio: 'ignore' },
      );
      children.push(child);
      fs.writeFileSync(path.join(inst.serverPath, PID_FILE_NAME), String(child.pid));

      expect(inst.adoptFromPidFile()).toBe(false);
      expect(inst.isRunning).toBe(false);
    },
  );

  it('死 pid → 清残留 pid 文件并拒绝接管', () => {
    const inst = makeInstance('adopt-dead');
    fs.writeFileSync(path.join(inst.serverPath, PID_FILE_NAME), String(DEAD_PID));
    const ok = inst.adoptFromPidFile();
    expect(ok).toBe(false);
    expect(inst.isRunning).toBe(false);
    expect(fs.existsSync(path.join(inst.serverPath, PID_FILE_NAME))).toBe(false);
  });

  it('无 pid 文件且无进程 → 不接管', () => {
    const inst = makeInstance('adopt-none');
    expect(inst.adoptFromPidFile()).toBe(false);
  });

  it('adoptOrphanInstances 遍历真实例 Map（回归：getAllInstances 返回 toStatus 快照无原型方法）', () => {
    const inst = makeInstance('adopt-manager');
    const pid = spawnFakeServer(inst.serverPath);
    fs.writeFileSync(path.join(inst.serverPath, PID_FILE_NAME), String(pid));
    const manager = { instances: new Map([['adopt-manager', inst]]) };
    expect(adoptOrphanInstances(manager)).toBe(1);
    expect(inst.isRunning).toBe(true);
    inst._stopAdoptWatchdog();
    inst._stopAdoptedLogTail();
    inst._stopStatsCollection();
  });
});

describe('接管看门狗', () => {
  it('进程死亡后收敛运行态：残留清理 + 按 _manualStop 区分 stopped/crash', async () => {
    const inst = makeInstance('watchdog');
    const pid = spawnFakeServer(inst.serverPath);
    fs.writeFileSync(path.join(inst.serverPath, PID_FILE_NAME), String(pid));
    expect(inst.adoptFromPidFile()).toBe(true);
    inst._stopAdoptWatchdog();

    const events = [];
    inst.on('status', (s) => events.push(s));

    // 场景一：非手动停止 → crash 语义
    inst._startAdoptWatchdog(25);
    inst.adoptedPid = DEAD_PID; // 模拟活体消失（绕开真实进程不可自杀）
    await new Promise((r) => setTimeout(r, 120));
    expect(inst.isRunning).toBe(false);
    expect(inst.adopted).toBe(false);
    expect(inst.adoptedPid).toBeNull();
    expect(fs.existsSync(path.join(inst.serverPath, PID_FILE_NAME))).toBe(false);
    expect(events.at(-1).event).toBe('crash');

    // 场景二：手动停止 → stopped 语义
    inst.isRunning = true;
    inst.adopted = true;
    inst.adoptedPid = DEAD_PID;
    inst._manualStop = true;
    inst._startAdoptWatchdog(25);
    await new Promise((r) => setTimeout(r, 120));
    expect(inst.isRunning).toBe(false);
    expect(events.at(-1).event).toBe('stopped');
  });
});

describe('接管实例命令通道语义', () => {
  it('无 RCON 时 sendCommand 如实拒绝（不静默丢弃）', async () => {
    // 完整构造走真实 constructor（EventEmitter 状态与命令历史落库 finally 就绪）
    const inst = new MCServerInstance({
      id: 'adopt-cmd',
      name: 'adopt-cmd',
      javaPath: 'java',
      jarFile: 'server.jar',
      serverPath: path.join(tmpBase, 'adopt-cmd'),
    });
    inst.isRunning = true;
    inst.adopted = true;
    inst.adoptedPid = DEAD_PID;
    inst.process = null;

    await expect(inst.sendCommand('help')).rejects.toThrow(/接管实例无控制台管道/);
  });
});
