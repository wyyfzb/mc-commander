import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

// ── Mock 隔离：子进程 / RCON / SQLite 模型 ──
// spawnSync 要给出**真实形状**的返回：java 探测用它跑 `java -version` 并读 stdout/stderr，
// 返回 undefined 会让「枚举宿主 Java」直接抛 TypeError——那会掩盖自愈逻辑本身的行为，
// 测试就变成在验证 mock 写错。
vi.mock('child_process', () => {
  const spawn = vi.fn();
  const spawnSync = vi.fn((cmd) => {
    // 只回报「这是一条 Java 命令」，版本号固定 21：自愈要能从中挑出可用路径
    if (String(cmd).endsWith('java')) {
      return { status: 0, stdout: '', stderr: 'openjdk version "21.0.1" 2023-10-17\n' };
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  const exec = vi.fn(() => '');
  return { spawn, spawnSync, exec, default: { spawn, spawnSync, exec } };
});

vi.mock('rcon-client', () => {
  // 生产代码使用 `new Rcon(config)` 手动建连（先注册 error 再 connect），
  // 故 mock 必须是可 new 的构造函数；connect 静态方法保留仅供断言兼容。
  const Rcon = vi.fn();
  Rcon.connect = vi.fn();
  return { Rcon };
});

// ── Java 自愈的候选来源必须可控 ──
// `getAllJavaVersions()` 会扫 /usr/lib/jvm、C:/Program Files/Java、JAVA_HOME 与 PATH：
// 让真实实现参与，用例的成败就取决于**跑测试的机器装没装满足要求的 Java**——
// 本机没装 Java 17 时自愈找不到替代路径，直接抛「本机没有可用版本」，与自愈逻辑无关。
// 这里把它固定成一个假候选，自愈的「选谁 / 写不写库」才成为被测对象本身。
// 候选必须在磁盘上真实存在：自愈会用 `_isValidJavaExecutable` 过滤（其中含 existsSync），
// 只给一个不存在的路径会被当成下一个坏候选而继续报「没有可用版本」。
vi.mock('../src/utils/java-detector.js', async (importOriginal) => {
  const actual = await importOriginal();
  const pathMod = await import('node:path');
  const osMod = await import('node:os');
  const fsMod = await import('node:fs');
  const binDir = pathMod.join(osMod.tmpdir(), 'mcs-test-fake-jre', 'bin');
  fsMod.mkdirSync(binDir, { recursive: true });
  const fake = pathMod.join(binDir, 'java');
  if (!fsMod.existsSync(fake)) fsMod.writeFileSync(fake, '');
  return { ...actual, getAllJavaVersions: vi.fn(() => [{ version: '21', path: fake }]) };
});

vi.mock('../src/db/index.js', () => ({
  InstanceModel: {
    getAll: vi.fn(() => []),
    getById: vi.fn(() => null),
    migrateFromJson: vi.fn(),
    addUptime: vi.fn(),
    getTotalUptime: vi.fn(() => 0),
    update: vi.fn(),
  },
}));

import { spawn } from 'child_process';
import { Rcon } from 'rcon-client';
import { InstanceModel } from '../src/db/index.js';
import { shadowProfilePath } from '../src/utils/player-utils.js';
import { MCServerInstance, MCServerManager } from '../src/services/mc_server.js';
import * as backupService from '../src/services/backup.service.js';

// 构造一个模拟的 java 子进程（stdout/stderr/stdin/exit 均可控）
function makeFakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write: vi.fn() };
  proc.pid = 12345;
  proc.kill = vi.fn();
  return proc;
}

// 构造一个模拟的 rcon-client 客户端
// 注意：真实 rcon-client 4.x 没有 connected getter（值为 undefined），
// 连接建立后 socket 非空、close 事件触发时 socket 置 null。
// fake 必须模拟该行为（socket 属性），不能提供 connected，否则会掩盖连接复用 bug。
// connect 方法对应生产代码 `new Rcon(config)` 后调用的 client.connect()。
function makeFakeRconClient(overrides = {}) {
  return {
    socket: {},
    send: vi.fn().mockResolvedValue(''),
    on: vi.fn(),
    end: vi.fn().mockResolvedValue(),
    connect: vi.fn().mockResolvedValue(),
    ...overrides,
  };
}

// vitest 4：构造函数 mock 不再支持 mockReturnValue；
// 用可构造函数返回实例（new 语义：构造器返回对象时该对象即实例）
function mockRconReturns(client) {
  Rcon.mockImplementation(function () {
    return client;
  });
}

describe('MCServerInstance lifecycle / RCON / stats timers', () => {
  let tmpDir;
  let lastProc;
  /**
   * 剥掉面板注入的运行时参数（堆转储 / pidFile）——本组用例只验证用户参数如何拼装，
   * 注入项在 security.mc-server 与 crash-artifacts 里另有专门用例。
   */
  function stripPanelArgs(args, dir) {
    const dumpPath = `-XX:HeapDumpPath=${path.join(dir, 'dumps')}`;
    const pidPath = path.join(dir, '.mc-commander-pid');
    const out = [];
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      if (a === '-XX:+HeapDumpOnOutOfMemoryError' || a === dumpPath) continue;
      if (a === '--pidFile' && String(args[i + 1]) === pidPath) {
        i++;
        continue;
      }
      out.push(a);
    }
    return out;
  }

  function createInstance(overrides = {}) {
    return new MCServerInstance({
      id: 'test-lifecycle',
      name: 'Lifecycle Test',
      javaPath: 'java',
      jarFile: 'server.jar',
      maxMemory: '2G',
      minMemory: '1G',
      serverPath: tmpDir,
      ...overrides,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-lifecycle-'));
    fs.writeFileSync(path.join(tmpDir, 'eula.txt'), 'eula=true\n');
    fs.writeFileSync(path.join(tmpDir, 'server.jar'), '');
    // 阻断公网 IP 探测的真实网络请求
    vi.spyOn(MCServerInstance.prototype, '_detectPublicIp').mockResolvedValue(undefined);
    lastProc = null;
    spawn.mockReset();
    spawn.mockImplementation(() => {
      lastProc = makeFakeProcess();
      return lastProc;
    });
    Rcon.mockReset();
    // 默认：new Rcon(config) 返回标准 fake client（connect 立即 resolve）。
    // 需要定制 send 返回/连接失败/连接挂起的测试再单独 mockRconReturns 覆盖。
    mockRconReturns(makeFakeRconClient());
    Rcon.connect.mockReset();
    InstanceModel.addUptime.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ══════════════════════════════════════════
  // 进程生命周期：start
  // ══════════════════════════════════════════
  describe('start', () => {
    it('spawns java process with memory args and marks instance running', () => {
      const instance = createInstance();
      const statusEvents = [];
      instance.on('status', (e) => statusEvents.push(e));

      instance.start();

      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0][0]).toBe('java');
      expect(stripPanelArgs(spawn.mock.calls[0][1], tmpDir)).toEqual([
        '-Xmx2G',
        '-Xms1G',
        '-jar',
        path.join(tmpDir, 'server.jar'),
        'nogui',
      ]);
      expect(instance.isRunning).toBe(true);
      expect(instance.startTime).not.toBeNull();
      expect(statusEvents).toContainEqual({ event: 'started' });
    });

    it('进程存活与 Minecraft 就绪独立：等待当次 stdout 的 Done，退出后清除就绪', async () => {
      const instance = createInstance();
      const events = [];
      instance.on('status', ({ event }) => events.push(event));
      expect(instance.toStatus().startupState).toBe('stopped');

      instance.start();
      const child = instance.process;
      const done = '[12:00:00] [Server thread/INFO]: Done (2.345s)! For help, type "help"\n';
      child.stdout.emit('data', Buffer.from(`[12:00:00] [Server thread/INFO]: <Steve> ${done}`));
      child.stderr.emit('data', Buffer.from(done));
      expect(instance.toStatus()).toMatchObject({ isRunning: true, startupState: 'starting' });
      expect(events).not.toContain('ready');
      await expect(instance.sendCommand('say hello')).rejects.toMatchObject({ code: 40922 });
      expect(child.stdin.write).not.toHaveBeenCalled();

      child.stdout.emit('data', Buffer.from(done.slice(0, 40)));
      expect(instance.toStatus().startupState).toBe('starting');
      child.stdout.emit('data', Buffer.from(done.slice(40)));
      expect(instance.toStatus().startupState).toBe('ready');
      child.stdout.emit('data', Buffer.from(done));
      expect(events.filter((event) => event === 'ready')).toHaveLength(1);

      child.emit('exit', 0);
      expect(instance.toStatus().startupState).toBe('stopped');
      instance.start();
      child.stdout.emit('data', Buffer.from(done));
      expect(instance.toStatus().startupState).toBe('starting');
    });

    it('当前实例的 MSMP 启动通知确认就绪，与随后到达的 Done 去重', () => {
      const instance = createInstance();
      const events = [];
      instance.on('status', ({ event }) => events.push(event));
      instance.start();
      instance._msmpNotifHandleMessage(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'minecraft:notification/server/started',
        }),
      );
      expect(instance.startupState).toBe('ready');
      instance.process.stdout.emit('data', Buffer.from('Done (2.3s)! For help, type "help"\n'));
      expect(events).toEqual(['started', 'ready']);
    });

    it('启动前自动补齐实时推送配置：本次启动即生效，用户零交互', () => {
      // 端到端走编排（不是直接调服务层）：证明这个阶段真的挂在 start() 上——
      // 漏挂时单测全绿而功能不存在，这条断言就是为那一刻准备的
      const instance = createInstance({ mcVersion: '26.3' });
      instance.start();

      const props = fs.readFileSync(path.join(tmpDir, 'server.properties'), 'utf-8');
      expect(props).toMatch(/^management-server-enabled=true$/m);
      expect(props).toMatch(/^management-server-tls-enabled=false$/m);
      // secret 必须是 40 位字母数字，否则服务器启动即崩
      expect(props).toMatch(/^management-server-secret=[A-Za-z0-9]{40}$/m);
    });

    it('用户手改关闭过（键存在且为 false）→ 启动前改回开启，面板没有关闭入口', () => {
      fs.writeFileSync(path.join(tmpDir, 'server.properties'), 'management-server-enabled=false\n');
      const instance = createInstance({ mcVersion: '26.3' });
      instance.start();

      const props = fs.readFileSync(path.join(tmpDir, 'server.properties'), 'utf-8');
      expect(props).toMatch(/^management-server-enabled=true$/m);
      expect(props).toMatch(/^management-server-tls-enabled=false$/m);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('server.properties 缺失时启动：按完整模板恢复，而不是只落本次提交的键', () => {
      const instance = createInstance({ mcVersion: '26.3', port: 25567 });
      expect(fs.existsSync(path.join(tmpDir, 'server.properties'))).toBe(false);

      instance.start();

      const props = fs.readFileSync(path.join(tmpDir, 'server.properties'), 'utf-8');
      // 面板运行依赖的键必须回来：缺 server-port 会让 MC 占 25565（多实例撞端口），
      // 缺 enable-rcon/rcon.password 会让面板从此连不上这个实例
      expect(props).toMatch(/^server-port=25567$/m);
      expect(props).toMatch(/^query.port=25567$/m);
      expect(props).toMatch(/^enable-rcon=true$/m);
      expect(props).toMatch(/^rcon\.port=\d+$/m);
      expect(props).toMatch(/^rcon\.password=[0-9a-f]{16}$/m);
      expect(props).toMatch(/^management-server-enabled=true$/m);
    });

    it('老版本实例（无 MSMP 配置阶段）文件缺失时，启动也会恢复模板', () => {
      const instance = createInstance({ mcVersion: '1.20.4', port: 25569 });

      instance.start();

      const props = fs.readFileSync(path.join(tmpDir, 'server.properties'), 'utf-8');
      expect(props).toMatch(/^server-port=25569$/m);
      expect(props).toMatch(/^enable-rcon=true$/m);
      // 版本不支持 MSMP 时不应写 management-server-*，否则只是往文件里塞无用键
      expect(props).not.toMatch(/^management-server-/m);
    });

    it('server.properties 存在但为空：同样按完整模板重建', () => {
      fs.writeFileSync(path.join(tmpDir, 'server.properties'), '');
      const instance = createInstance({ port: 25568 });

      instance.saveProperties({ motd: '恢复测试' });

      const props = fs.readFileSync(path.join(tmpDir, 'server.properties'), 'utf-8');
      expect(props).toMatch(/^server-port=25568$/m);
      expect(props).toMatch(/^enable-rcon=true$/m);
      expect(props).toMatch(/^motd=恢复测试$/m);
    });

    it('server.properties 读失败（非 ENOENT）：报错且不覆盖原文件', () => {
      const instance = createInstance();
      const propsPath = path.join(tmpDir, 'server.properties');
      const original = 'server-port=25567\nenable-rcon=true\nrcon.password=keepme\n';
      fs.writeFileSync(propsPath, original);
      const realRead = fs.readFileSync;
      const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
        if (target === propsPath) {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return realRead(target, ...args);
      });

      expect(() => instance.saveProperties({ motd: 'should-not-write' })).toThrow('EACCES');
      readSpy.mockRestore();

      // 一次读失败不能变成整份配置被「本次提交的少数键」替换
      expect(fs.readFileSync(propsPath, 'utf-8')).toBe(original);
    });

    it('补齐失败（写不进去）不挡启动：轮询兜底，实例照常拉起', () => {
      // 先放一份已有配置：本用例测的是「MSMP 补齐失败」，不是「整份文件缺失且写不进去」
      fs.writeFileSync(path.join(tmpDir, 'server.properties'), 'server-port=25565\n');
      const instance = createInstance({ mcVersion: '26.3' });
      vi.spyOn(instance, 'saveProperties').mockImplementation(() => {
        throw new Error('EACCES: permission denied');
      });

      expect(() => instance.start()).not.toThrow();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(instance.isRunning).toBe(true);
    });

    it('uses custom start command when provided', () => {
      const instance = createInstance();
      instance.start('java -Xmx4G -jar custom.jar nogui');

      expect(spawn.mock.calls[0][0]).toBe('java');
      expect(stripPanelArgs(spawn.mock.calls[0][1], tmpDir)).toEqual([
        '-Xmx4G',
        '-jar',
        'custom.jar',
        'nogui',
      ]);
    });

    /* 实例存的是绝对路径 Java 时会随 JDK 一起消失（面板自供运行时换档、系统包升级删旧目录）。
       不自愈的话，用户看到的是「非法 javaPath…（仅允许 java 可执行文件，拒绝 bash/python/sh 等）」
       ——他从没填过 bash，那句话把他引向一个不存在的问题。 */
    it('javaPath 指向已不存在的路径 ⇒ 启动前自愈到可用 Java，并写回库', () => {
      const stale = path.join(tmpDir, 'gone-jre', '21', 'bin', 'java');
      const instance = createInstance({ javaPath: stale, mcVersion: '1.20.4' });

      instance.start();

      expect(instance.javaPath).not.toBe(stale);
      expect(path.basename(instance.javaPath)).toMatch(/^java$/);
      // 写回库：不写则面板重启后又是坏路径，用户每次启动都要重新触发一次自愈
      expect(InstanceModel.update).toHaveBeenCalledWith(
        instance.id,
        expect.objectContaining({ javaPath: instance.javaPath }),
      );
      // 真正被 spawn 的是新路径，不是旧路径
      const spawnedCmd = spawn.mock.calls.at(-1)[0];
      expect(spawnedCmd).toBe(instance.javaPath);
    });

    it('javaPath 是裸命令名 java 时不动它（走 PATH，存在性无法预检）', () => {
      const instance = createInstance({ javaPath: 'java' });
      instance.start();
      // 判据是「有没有发生过自愈」：裸命令名一律不动，且**不许写库**
      expect(instance.javaPath).toBe('java');
      expect(InstanceModel.update).not.toHaveBeenCalled();
      expect(spawn.mock.calls.at(-1)[0]).toBe('java');
    });

    it('javaPath 仍然有效时不自愈（不能把用户显式选的 Java 换掉）', () => {
      // 真实存在且文件名合规的路径形态：临时目录里造一个名为 java 的文件
      const bin = path.join(tmpDir, 'jre', 'bin');
      fs.mkdirSync(bin, { recursive: true });
      const good = path.join(bin, 'java');
      fs.writeFileSync(good, '#!/bin/sh\n');
      fs.chmodSync(good, 0o755);
      const instance = createInstance({ javaPath: good });

      instance.start();

      expect(instance.javaPath).toBe(good);
      expect(InstanceModel.update).not.toHaveBeenCalled();
      expect(spawn.mock.calls.at(-1)[0]).toBe(good);
    });

    /* 「路径消失」与「填了别的可执行文件」是两回事：前者该悄悄修好，
       后者是配置错误，报「仅允许 java 可执行文件，拒绝 bash」才是准确的那句话。 */
    it('javaPath 填的是别的可执行命令名（bash）⇒ 不静默改写，照旧报非法 javaPath', () => {
      const instance = createInstance({ javaPath: 'bash' });
      expect(() => instance.start()).toThrow(/非法 javaPath: bash/);
      expect(instance.javaPath).toBe('bash');
      expect(InstanceModel.update).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    /* 宿主没有任何满足要求的 Java 时**不能**退而求其次挑一个能跑的：低版本 JVM 加载
       高版本 class 必抛 UnsupportedClassVersionError，用户看到的是看不懂的堆栈，
       且会误判成「服务端坏了」而不是「缺 Java」。启动前就说清缺哪个才是有用的出口。 */
    it('本机没有满足要求的 Java ⇒ 抛可操作错误（说清缺哪个），不猜一个必崩的版本', () => {
      const stale = path.join(tmpDir, 'gone-jre', '25', 'bin', 'java');
      // jar 声明要 25，而宿主 mock 只回报 21 ⇒ 无候选满足
      const instance = createInstance({ javaPath: stale, mcVersion: '26.3' });

      expect(() => instance.start()).toThrow(/需要 Java 25/);
      // 文案必须给动作，且指出当前配置已失效（否则用户不知道为什么要动它）
      expect(() => instance.start()).toThrow(/已失效/);
      expect(() => instance.start()).toThrow(/请先安装 Java 25/);
      // 不得静默改写成某个更低版本
      expect(instance.javaPath).toBe(stale);
      expect(InstanceModel.update).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    it('spawn error（javaPath 不存在等）不崩溃且置实例错误态', () => {
      const instance = createInstance();
      const statusEvents = [];
      instance.on('status', (e) => statusEvents.push(e));
      const logs = [];
      instance.on('log', (l) => logs.push(l));

      instance.start();
      expect(instance.isRunning).toBe(true);

      // 模拟 spawn 失败：可执行文件不存在时 child_process 会 emit 'error'
      // 而非 'exit'。修复前无 error 监听 → EventEmitter 抛未捕获异常
      // （unhandled 'error' event 使整个服务端进程崩溃）。
      expect(() => lastProc.emit('error', new Error('spawn java ENOENT'))).not.toThrow();

      expect(instance.isRunning).toBe(false);
      expect(instance.process).toBeNull();
      expect(statusEvents).toContainEqual(expect.objectContaining({ event: 'crash' }));
      expect(logs.some((l) => l.text.includes('启动失败'))).toBe(true);
    });

    it('uses instance startCommand when start() called without args（启动参数不同步回归测试）', () => {
      const instance = createInstance({
        startCommand: 'java -Xmx3G -XX:+UseG1GC -jar server.jar nogui',
      });
      // restart/自动重启/任务调度器均调用 start() 不传参，应使用实例配置的 startCommand
      instance.start();

      expect(spawn.mock.calls[0][0]).toBe('java');
      expect(stripPanelArgs(spawn.mock.calls[0][1], tmpDir)).toEqual([
        '-Xmx3G',
        '-XX:+UseG1GC',
        '-jar',
        'server.jar',
        'nogui',
      ]);
    });

    it('throws when server is already running', () => {
      const instance = createInstance();
      instance.start();
      expect(() => instance.start()).toThrow('Server is already running');
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('throws EULA_NOT_ACCEPTED when eula.txt is missing', () => {
      fs.unlinkSync(path.join(tmpDir, 'eula.txt'));
      const instance = createInstance();
      expect(() => instance.start()).toThrow('EULA_NOT_ACCEPTED');
      expect(spawn).not.toHaveBeenCalled();
    });

    it('throws EULA_NOT_ACCEPTED when eula.txt is not accepted', () => {
      fs.writeFileSync(path.join(tmpDir, 'eula.txt'), 'eula=false\n');
      const instance = createInstance();
      expect(() => instance.start()).toThrow('EULA_NOT_ACCEPTED');
    });

    it('throws when jar file does not exist', () => {
      fs.unlinkSync(path.join(tmpDir, 'server.jar'));
      const instance = createInstance();
      expect(() => instance.start()).toThrow('Jar file not found');
    });

    it('pipes stdout into log buffer and parses player events', () => {
      const instance = createInstance();
      instance.start();

      lastProc.stdout.emit(
        'data',
        Buffer.from('[12:00:00] [Server thread/INFO]: Steve joined the game\n'),
      );

      expect(instance.logBuffer.length).toBe(1);
      expect(instance.players.has('Steve')).toBe(true);
    });
  });

  // ══════════════════════════════════════════
  // 进程生命周期：stop / kill / exit
  // ══════════════════════════════════════════
  describe('备份与生命周期互斥', () => {
    it('同一实例的备份租约阻止启动、停止、重启和强杀', () => {
      const instance = createInstance();
      const active = vi.spyOn(backupService, 'isBackupInProgress').mockReturnValue(true);
      expect(() => instance.start()).toThrow(expect.objectContaining({ code: 40901 }));
      expect(spawn).not.toHaveBeenCalled();

      active.mockReturnValue(false);
      instance.start();
      active.mockReturnValue(true);
      expect(() => instance.stop()).toThrow(expect.objectContaining({ code: 40901 }));
      expect(() => instance.restart()).toThrow(expect.objectContaining({ code: 40901 }));
      expect(() => instance.kill()).toThrow(expect.objectContaining({ code: 40901 }));
      expect(lastProc.stdin.write).not.toHaveBeenCalled();
      expect(lastProc.kill).not.toHaveBeenCalled();
    });
  });

  describe('stop', () => {
    it('sends stop command to process stdin', async () => {
      const instance = createInstance();
      instance.start();
      const stopping = instance.stop();
      expect(lastProc.stdin.write).toHaveBeenCalledWith('stop\n');
      lastProc.emit('exit', 0);
      await stopping;
    });

    it('启动卡住时停止命令失败，终止当次进程后才确认退出', async () => {
      const instance = createInstance();
      instance.start();
      const child = lastProc;
      child.stdin.write.mockImplementation(() => {
        throw new Error('控制台未就绪');
      });
      const kill = child.kill;
      const stopped = vi.fn();
      const result = instance.stop().then(stopped);
      await vi.advanceTimersByTimeAsync(8000);
      expect(kill).toHaveBeenCalledOnce();
      expect(stopped).not.toHaveBeenCalled();
      child.emit('exit', null);
      await result;
      expect(instance.startupState).toBe('stopped');
      expect(stopped).toHaveBeenCalledOnce();
    });

    it('启动中的进程在终止后仍存活，停止请求返回未确认', async () => {
      const instance = createInstance();
      instance.start();
      const result = instance.stop().catch((err) => err);
      await vi.advanceTimersByTimeAsync(10000);
      expect(await result).toMatchObject({ code: 40923 });
      expect(instance.startupState).toBe('starting');
    });

    it('未确认退出后补发停机期间收到的就绪事件', async () => {
      const instance = createInstance();
      const events = [];
      instance.on('status', ({ event }) => events.push(event));
      instance.start();
      const child = lastProc;
      const result = expect(instance.stop()).rejects.toMatchObject({ code: 40923 });
      child.stdout.emit('data', Buffer.from('Done (2.3s)! For help, type "help"\n'));
      expect(events).toEqual(['started']);

      await vi.advanceTimersByTimeAsync(10000);
      await result;
      expect(instance.startupState).toBe('ready');
      expect(events).toEqual(['started', 'ready']);
      child.emit('exit', 1);
      expect(events.at(-1)).toBe('crash');
    });

    it('停止没有进程且没有待启动请求的实例时返回实例未运行', () => {
      const instance = createInstance();
      expect(() => instance.stop()).toThrow(expect.objectContaining({ code: 40002 }));
    });

    it('cleans up state on process exit', () => {
      const instance = createInstance();
      instance.start();
      instance.players.set('Alice', {
        name: 'Alice',
        joinTime: Date.now() - 60000,
        totalPlayTime: 0,
      });

      const statusEvents = [];
      instance.on('status', (e) => statusEvents.push(e));

      lastProc.emit('exit', 0);

      expect(instance.isRunning).toBe(false);
      expect(instance.process).toBeNull();
      expect(instance.players.size).toBe(0);
      expect(statusEvents).toContainEqual({ event: 'stopped', code: 0 });
      // 在线玩家数据已持久化（累加在线时长）
      const saved = JSON.parse(
        fs.readFileSync(shadowProfilePath({ serverPath: tmpDir, playerName: 'Alice' }), 'utf-8'),
      );
      expect(saved.totalPlayTime).toBe(60);
      // 累计运行时长写入数据库
      expect(InstanceModel.addUptime).toHaveBeenCalledWith('test-lifecycle', expect.any(Number));
    });

    it('kill sends SIGKILL and cleans up rcon', () => {
      const instance = createInstance();
      instance.start();
      const proc = lastProc;
      const client = makeFakeRconClient();
      instance._rconClient = client;

      instance.kill();

      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(client.end).toHaveBeenCalled();
      expect(instance._rconClient).toBeNull();
    });
  });

  describe('restart', () => {
    it('普通进程超过三秒才退出，退出后仍启动且等待新进程 spawn', async () => {
      const instance = createInstance();
      instance.start();
      const child = lastProc;
      child.stdout.emit('data', Buffer.from('Done (2.3s)! For help, type "help"\n'));
      const complete = vi.fn();
      const result = Promise.resolve(instance.restart()).then(complete);
      await vi.advanceTimersByTimeAsync(4000);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(complete).not.toHaveBeenCalled();
      child.emit('exit', 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(complete).not.toHaveBeenCalled();
      lastProc.emit('spawn');
      await result;
      expect(instance.startupState).toBe('starting');
    });

    it('旧进程退出未确认，重启失败且不启动新进程', async () => {
      const instance = createInstance();
      instance.start();
      const result = Promise.resolve(instance.restart()).catch((err) => err);
      await vi.advanceTimersByTimeAsync(10000);
      expect(await result).toMatchObject({ code: 40923 });
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('新进程无法 spawn 时拒绝重启请求', async () => {
      const instance = createInstance();
      const result = Promise.resolve(instance.restart()).catch((err) => err);
      await vi.advanceTimersByTimeAsync(0);
      lastProc.emit('error', new Error('spawn java ENOENT'));
      expect(await result).toMatchObject({ message: 'spawn java ENOENT' });
      expect(instance.isRunning).toBe(false);
    });

    it('并发重启复用同一次停机；后到的停止取消重启', async () => {
      const instance = createInstance();
      instance.start();
      const child = lastProc;
      const first = instance.restart();
      const second = instance.restart();
      const results = Promise.allSettled([first, second]);
      expect(second).toBe(first);
      const stopping = instance.stop();
      expect(child.stdin.write).toHaveBeenCalledExactlyOnceWith('stop\n');
      child.emit('exit', 0);
      await stopping;
      expect(await results).toEqual(
        Array(2).fill({
          status: 'rejected',
          reason: expect.objectContaining({ code: 40915 }),
        }),
      );
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('停服后的待启动重启可被强杀取消', async () => {
      const instance = createInstance();
      const result = instance.restart().catch((err) => err);
      instance.kill();
      expect(await result).toMatchObject({ code: 40915 });
      expect(spawn).not.toHaveBeenCalled();
    });

    it('启动卡住时重启强杀旧进程，等待退出后才拉起新进程', async () => {
      const instance = createInstance();
      instance.start();
      const child = lastProc;
      const result = instance.restart();
      expect(child.stdin.write).toHaveBeenCalledExactlyOnceWith('stop\n');
      await vi.advanceTimersByTimeAsync(8000);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(spawn).toHaveBeenCalledTimes(1);
      child.emit('exit', null, 'SIGKILL');
      await vi.advanceTimersByTimeAsync(0);
      lastProc.emit('spawn');
      await result;
      expect(lastProc).not.toBe(child);
    });

    it('已就绪的实例在管理通道挂起时有界返回，不强杀可能正在存档的进程', async () => {
      const instance = createInstance();
      instance.start();
      const child = lastProc;
      child.stdout.emit('data', Buffer.from('Done (2.3s)! For help, type "help"\n'));
      vi.spyOn(instance, 'stopServer').mockImplementation(() => new Promise(() => {}));
      const complete = vi.fn();
      const result = instance
        .restart()
        .catch((err) => err)
        .then(complete);
      await vi.advanceTimersByTimeAsync(8000);
      expect(complete).toHaveBeenCalledWith(expect.objectContaining({ code: 40923 }));
      expect(child.kill).not.toHaveBeenCalled();
      await result;
      expect(instance.startupState).toBe('ready');
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('接管进程由看门狗确认退出后才重启', async () => {
      const instance = createInstance();
      instance.adopted = true;
      instance.adoptedPid = 12345;
      instance.isRunning = true;
      const isAlive = vi.spyOn(instance, '_isPidAlive').mockReturnValue(true);
      vi.spyOn(instance, 'stopServer').mockResolvedValue('msmp');
      instance._startAdoptWatchdog();
      const result = instance.restart();
      await vi.advanceTimersByTimeAsync(4000);
      isAlive.mockReturnValue(false);
      expect(spawn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(instance.adopted).toBe(false);
      expect(spawn).toHaveBeenCalledTimes(1);
      lastProc.emit('spawn');
      await result;
    });

    it('旧代管理通道迟迟未返回，退出后不得向新代下发停止', async () => {
      const instance = createInstance();
      instance.start();
      lastProc.stdout.emit('data', Buffer.from('Done (2.3s)! For help, type "help"\n'));
      const request = Promise.withResolvers();
      const msmp = vi
        .spyOn(instance, '_msmpRequest')
        .mockImplementation((method) =>
          method === 'minecraft:server/stop' ? request.promise : Promise.resolve(null),
        );
      const child = lastProc;
      const result = instance.restart();
      await vi.advanceTimersByTimeAsync(4000);
      expect(msmp).toHaveBeenCalledWith('minecraft:server/stop', [], expect.any(Number), {
        canSend: expect.any(Function),
      });
      const { canSend } = msmp.mock.calls.find(([method]) => method === 'minecraft:server/stop')[3];
      expect(canSend()).toBe(true);
      child.emit('exit', 0);
      await vi.advanceTimersByTimeAsync(0);
      lastProc.emit('spawn');
      await result;
      const send = vi.spyOn(instance, 'sendCommand');
      expect(canSend()).toBe(false);
      request.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(send).not.toHaveBeenCalledWith('stop', expect.anything());
      expect(lastProc.stdin.write).not.toHaveBeenCalledWith('stop\n', expect.any(Function));
    });
  });

  // ══════════════════════════════════════════
  // RCON 通信与超时处理
  // ══════════════════════════════════════════
  describe('RCON communication', () => {
    function createRconInstance() {
      const instance = createInstance();
      instance.isRunning = true;
      instance.process = makeFakeProcess();
      instance._startupReady = true;
      instance.properties = {
        'enable-rcon': 'true',
        'rcon.password': 'secret',
        'rcon.port': '25575',
      };
      return instance;
    }

    it('控制台背压不等于写入失败，只有写回调能确认投递', async () => {
      const instance = createRconInstance();
      instance.properties = {};
      const write = instance.process.stdin.write.mockReturnValue(false);
      const result = instance.sendCommand('say hello');
      expect(write).toHaveBeenCalledWith('say hello\n', expect.any(Function));
      write.mock.calls[0][1]();
      await expect(result).resolves.toBeNull();
    });

    it('写管道失败不能返回已投递，需要游戏回执时不能走管道', async () => {
      const instance = createRconInstance();
      instance.properties = {};
      instance._weather = 'clear';
      const write = instance.process.stdin.write.mockImplementation((_, done) =>
        done(new Error('EPIPE')),
      );
      await expect(instance.sendCommand('weather rain')).rejects.toMatchObject({ code: 50304 });
      expect(instance._weather).toBe('clear');
      await expect(instance.sendCommand('list', { requireResponse: true })).rejects.toMatchObject({
        code: 50302,
      });
      expect(write).toHaveBeenCalledTimes(1);
    });

    it('没有控制台回声时用游戏回执同步时钟和天气，重复日志不重复广播', async () => {
      const instance = createRconInstance();
      const weather = vi.fn();
      const performance = vi.fn();
      instance.on('weatherUpdate', weather);
      instance.on('performanceUpdate', performance);
      const thunder = 'Set the weather to rain and thunder';
      const noon = 'Set minecraft:overworld to time marker minecraft:noon';
      const replies = {
        'weather thunder': thunder,
        'time set noon': noon,
        'time query gametime': 'The game time is 324576 tick(s)',
      };
      vi.spyOn(instance, '_rconSend').mockImplementation(async (command) => replies[command]);
      await instance.sendCommand('weather thunder', { requireResponse: true });
      await instance.sendCommand('time set noon', { requireResponse: true });
      expect(weather).toHaveBeenCalledWith({ weather: 'thunder' });
      expect(performance).toHaveBeenCalledWith(expect.objectContaining({ worldTime: 6000 }));
      instance._parseOutput(`[Rcon: ${thunder}]\n[Rcon: ${noon}]`);
      expect(weather).toHaveBeenCalledTimes(1);
      expect(performance).toHaveBeenCalledTimes(1);
    });

    it('RCON 已写入但没有收到回执时不改用 stdin 重发', async () => {
      const instance = createRconInstance();
      mockRconReturns(
        makeFakeRconClient({
          send: vi.fn().mockRejectedValue(new Error('Timeout for packet id 5')),
        }),
      );
      await expect(instance.sendCommand('say hello')).rejects.toMatchObject({ code: 50305 });
      expect(instance.process.stdin.write).not.toHaveBeenCalled();
    });

    it('RCON 排队超时后不会再写入旧命令', async () => {
      const instance = createRconInstance();
      const waiting = Promise.withResolvers();
      const queue = { add: (generate) => waiting.promise.then(generate) };
      const sendPacket = vi.fn().mockResolvedValue('Saved the game');
      mockRconReturns(makeFakeRconClient({ sendQueue: queue, send: () => queue.add(sendPacket) }));
      const failure = expect(
        instance.sendCommandWithResponse('save-off', { timeout: 50 }),
      ).rejects.toThrow('Command timeout');
      await vi.advanceTimersByTimeAsync(50);
      await failure;
      waiting.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(sendPacket).not.toHaveBeenCalled();
    });

    it('sends command via rcon-client when connected', async () => {
      const instance = createRconInstance();
      const client = makeFakeRconClient({
        send: vi.fn().mockResolvedValue('There are 0 of a max of 20 players online'),
      });
      mockRconReturns(client);

      const result = await instance.sendCommandWithResponse('list');

      expect(result).toBe('There are 0 of a max of 20 players online');
      expect(Rcon).toHaveBeenCalledWith(
        expect.objectContaining({
          host: '127.0.0.1',
          port: 25575,
          password: 'secret',
          timeout: 5000,
        }),
      );
      expect(client.send).toHaveBeenCalledWith('list');
    });

    it('strips leading slash before sending via rcon', async () => {
      const instance = createRconInstance();
      const client = makeFakeRconClient();
      mockRconReturns(client);

      await instance.sendCommandWithResponse('/say hello');
      expect(client.send).toHaveBeenCalledWith('say hello');
    });

    it('rejects when rcon connect times out and allows retry', async () => {
      const instance = createRconInstance();
      // new Rcon 返回连接失败的 client（connect reject）
      mockRconReturns(
        makeFakeRconClient({
          connect: vi.fn().mockRejectedValue(new Error('Connection timeout')),
        }),
      );

      await expect(instance.sendCommandWithResponse('list')).rejects.toThrow('Connection timeout');
      // 连接失败后清理 in-flight 状态，下次调用可重连
      expect(instance._rconConnecting).toBeNull();
      expect(instance._rconClient).toBeNull();

      const client = makeFakeRconClient({ send: vi.fn().mockResolvedValue('ok') });
      mockRconReturns(client);
      await expect(instance.sendCommandWithResponse('list')).resolves.toBe('ok');
    });

    it('rejects when rcon send times out', async () => {
      const instance = createRconInstance();
      const client = makeFakeRconClient({
        send: vi.fn().mockRejectedValue(new Error('Timeout for packet id 5')),
      });
      mockRconReturns(client);

      await expect(instance.sendCommandWithResponse('list')).rejects.toThrow(
        'Timeout for packet id 5',
      );
    });

    it('reuses in-flight connection promise for concurrent calls', async () => {
      const instance = createRconInstance();
      let resolveConnect;
      // new Rcon 返回 connect 挂起（等待 resolveConnect）的 client
      mockRconReturns(
        makeFakeRconClient({
          connect: vi.fn(
            () =>
              new Promise((res) => {
                resolveConnect = res;
              }),
          ),
        }),
      );

      const p1 = instance._rconEnsureConnected();
      const p2 = instance._rconEnsureConnected();
      expect(Rcon).toHaveBeenCalledTimes(1);

      resolveConnect();
      await Promise.all([p1, p2]);
      expect(instance._rconClient).not.toBeNull();
    });

    it('clears client reference when connection ends unexpectedly', async () => {
      const instance = createRconInstance();
      const handlers = {};
      const client = makeFakeRconClient({
        on: vi.fn((event, fn) => {
          handlers[event] = fn;
        }),
      });
      mockRconReturns(client);

      await instance._rconEnsureConnected();
      expect(instance._rconClient).toBe(client);

      handlers.end();
      expect(instance._rconClient).toBeNull();
    });

    it('reuses established rcon connection across calls（连接泄漏回归测试）', async () => {
      const instance = createRconInstance();
      const client = makeFakeRconClient();
      mockRconReturns(client);

      // 首次建立连接
      await instance._rconEnsureConnected();
      // 后续多次调用必须复用同一连接，不得新建（修复前 connected 为 undefined 导致每次新建）
      await instance._rconEnsureConnected();
      await instance._rconEnsureConnected();
      await instance._rconEnsureConnected();
      await instance.sendCommandWithResponse('list');

      expect(Rcon).toHaveBeenCalledTimes(1);
      expect(client.send).toHaveBeenCalledWith('list');
    });

    it('registers error handler before connecting（MC 崩溃防 node 进程崩溃回归测试）', async () => {
      const instance = createRconInstance();
      const order = [];
      const client = makeFakeRconClient({
        on: vi.fn((event) => {
          order.push(`on:${event}`);
        }),
        connect: vi.fn(async () => {
          order.push('connect');
        }),
      });
      mockRconReturns(client);

      await instance._rconEnsureConnected();

      // on('error') 必须先于 connect() 注册。否则 MC 崩溃导致连接期间
      // socket ECONNRESET 会触发 "Unhandled 'error' event"，使整个 node 进程崩溃，
      // 自动重启 setTimeout 随之丢失。
      expect(order.indexOf('on:error')).toBeLessThan(order.indexOf('connect'));
    });

    it('rejects immediately when server is not running', async () => {
      const instance = createInstance();
      await expect(instance.sendCommandWithResponse('list')).rejects.toThrow(
        'Server is not running',
      );
    });

    it('records user commands to log stream as "> command"（终端命令回显）', async () => {
      const instance = createRconInstance();
      const client = makeFakeRconClient();
      mockRconReturns(client);
      const logEvents = [];
      instance.on('log', (e) => logEvents.push(e));

      await instance.sendCommand('say hello');

      expect(logEvents.some((e) => e.type === 'command' && e.text === '> say hello')).toBe(true);
      expect(client.send).toHaveBeenCalledWith('say hello');
    });

    it('filters RCON noise but keeps [Rcon: feedback in terminal logs', () => {
      const instance = createInstance();
      instance.start();
      const logEvents = [];
      instance.on('log', (e) => logEvents.push(e));

      lastProc.stdout.emit(
        'data',
        Buffer.from(
          '[01:00:00] [RCON Listener #1/INFO]: Thread RCON Listener started\n' +
            '[01:00:01] [Server thread/INFO]: [Rcon: Teleported Steve to 100, 64, 100]\n' +
            '[01:00:02] [Server thread/INFO]: Normal log line\n',
        ),
      );

      const texts = logEvents.map((e) => e.text);
      expect(texts.some((t) => t.includes('Teleported Steve'))).toBe(true);
      expect(texts.some((t) => t.includes('Thread RCON Listener started'))).toBe(false);
      expect(texts.some((t) => t.includes('Normal log line'))).toBe(true);
    });
  });

  describe('无第二通道时的命令回执（RCON 未连接）', () => {
    function createStdinInstance() {
      const instance = createInstance();
      instance.isRunning = true;
      instance.process = makeFakeProcess();
      instance.properties = {}; // RCON 未启用
      return instance;
    }

    it('RCON 未连接：立即明确报错，不写 stdin、不留挂起 Promise、不空等超时', async () => {
      const instance = createStdinInstance();

      const promise = instance.sendCommandWithResponse('list', { timeout: 5000 });
      const expectation = expect(promise).rejects.toThrow(
        'Command response unavailable: RCON is not connected',
      );

      // 曾经这里会往 stdin 写一条需要配套 Mod 的自造协议行（那个 Mod 不存在）
      expect(instance.process.stdin.write).not.toHaveBeenCalled();
      expect(instance._commandResponsePromises).toBeUndefined();

      await expectation;
      // 不挂计时器：错误是即刻给出的，不是等出来的
      expect(vi.getTimerCount()).toBe(0);
    });

    it('该错误与「命令超时」可区分（调用方据此判因，不必猜）', async () => {
      const instance = createStdinInstance();
      const err = await instance.sendCommandWithResponse('list').catch((e) => e);
      expect(err.message).not.toContain('Command timeout');
    });
  });

  // ══════════════════════════════════════════
  // 定时采集的启停
  // ══════════════════════════════════════════
  describe('stats collection timers', () => {
    it('creates all collection timers on start', async () => {
      const instance = createInstance();
      instance.start();
      // 世界状态采集首轮立即执行（启动即采集），完成后才经 _scheduleWorldState
      // 续链（递归 setTimeout 串行化），故首轮完成（微任务）后才有下一轮定时器句柄
      await vi.advanceTimersByTimeAsync(0);

      expect(instance._statsTimer).not.toBeNull();
      expect(instance._msptTimer).not.toBeNull();
      expect(instance._playerStatsTimer).not.toBeNull();
      expect(instance._worldStateTimer).not.toBeNull();
      expect(instance._saveTimer).not.toBeNull();
    });

    it('新一轮运行复位采集告警位（否则上一轮的告警位会让新进程首个失败静默）', () => {
      const instance = createInstance();
      instance._win32StatsError = true; // 上一轮持续失败留下的状态
      instance._initializeRuntimeState();
      expect(instance._win32StatsError).toBe(false);
    });

    it('invokes collectors on their schedules', async () => {
      const instance = createInstance();
      const statsSpy = vi.spyOn(instance, '_collectStats').mockImplementation(() => {});
      const msptSpy = vi.spyOn(instance, '_collectMspt').mockResolvedValue();
      const playerSpy = vi.spyOn(instance, '_collectPlayerStats').mockResolvedValue();
      const worldSpy = vi.spyOn(instance, '_collectWorldState').mockResolvedValue();

      instance._startStatsCollection();
      // 启动时立即触发一次统计与世界状态采集
      expect(statsSpy).toHaveBeenCalledTimes(1);
      expect(worldSpy).toHaveBeenCalledTimes(1);

      // 玩家状态采集为递归 setTimeout 串行化（异步），用 advanceTimersByTimeAsync
      // 让微任务（回调 await 完成 → 续链）在时间推进间 flush
      await vi.advanceTimersByTimeAsync(5000);
      expect(statsSpy).toHaveBeenCalledTimes(2);
      // 玩家状态采集间隔为 5s，t=5s 时已调用 1 次
      expect(playerSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5000); // t=10s
      expect(playerSpy).toHaveBeenCalledTimes(2);
      expect(worldSpy).toHaveBeenCalledTimes(2);
      expect(msptSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(20000); // t=30s
      expect(msptSpy).toHaveBeenCalledTimes(1);
    });

    it('玩家状态采集串行化：上一轮未完成（RCON 卡顿）不启动下一轮', async () => {
      const instance = createInstance();
      // 玩家在线 + RCON 已配置，使 _collectPlayerStats 进入 RCON 查询
      instance._parseOutput('[12:00:00] [Server thread/INFO]: Steve joined the game');
      instance.properties = {
        'enable-rcon': 'true',
        'rcon.password': 'secret',
        'rcon.port': '25575',
      };
      // 无关采集器 mock 掉（它们也走 _rconSend，会污染计数）
      vi.spyOn(instance, '_collectStats').mockImplementation(() => {});
      vi.spyOn(instance, '_collectWorldState').mockResolvedValue();
      vi.spyOn(instance, '_collectMspt').mockResolvedValue();
      // 在线名单对账同样走 _rconSend（`list`）；本用例只数玩家状态采集的调用
      vi.spyOn(instance, '_reconcilePlayers').mockResolvedValue();
      // RCON 查询挂起：模拟 RCON 卡顿（单轮执行时长 > 5s）
      let release;
      const gate = new Promise((res) => {
        release = res;
      });
      const sendSpy = vi.spyOn(instance, '_rconSend').mockImplementation(() => gate);

      instance.start(); // 内部置 isRunning=true 并启动采集调度
      // 第一轮在 5s 后触发
      await vi.advanceTimersByTimeAsync(5000);
      expect(sendSpy).toHaveBeenCalled();
      const callsAfterFirstRound = sendSpy.mock.calls.length;

      // 推进 10s（两个间隔）：修复前 setInterval 无视未完成的回调继续发新一轮
      // （多轮 RCON 查询并发压向服务器）；修复后递归 setTimeout 等待本轮完成
      await vi.advanceTimersByTimeAsync(10000);
      expect(sendSpy.mock.calls.length).toBe(callsAfterFirstRound);

      // 释放 RCON 查询：本轮完成后调度下一轮
      release();
      await vi.advanceTimersByTimeAsync(5000);
      expect(sendSpy.mock.calls.length).toBeGreaterThan(callsAfterFirstRound);

      sendSpy.mockRestore();
      instance._stopStatsCollection();
    });

    it('stops all timers and prevents further collection', () => {
      const instance = createInstance();
      const statsSpy = vi.spyOn(instance, '_collectStats').mockImplementation(() => {});
      vi.spyOn(instance, '_collectMspt').mockResolvedValue();
      vi.spyOn(instance, '_collectPlayerStats').mockResolvedValue();
      vi.spyOn(instance, '_collectWorldState').mockResolvedValue();

      instance._startStatsCollection();
      instance._stopStatsCollection();

      expect(instance._statsTimer).toBeNull();
      expect(instance._msptTimer).toBeNull();
      expect(instance._playerStatsTimer).toBeNull();
      expect(instance._worldStateTimer).toBeNull();

      vi.advanceTimersByTime(60000);
      expect(statsSpy).toHaveBeenCalledTimes(1); // 仅启动时的立即触发
    });

    it('restarting collection does not leak previous timers', () => {
      const instance = createInstance();
      vi.spyOn(instance, '_collectStats').mockImplementation(() => {});
      vi.spyOn(instance, '_collectWorldState').mockResolvedValue();

      instance._startStatsCollection();
      instance._startStatsCollection();

      // 两次启动只保留一组定时器（4 个：统计 interval + MSPT/玩家状态/在线名单
      // 对账三条递归 setTimeout；世界状态首轮立即执行，在途首轮为 promise 而非
      // 定时器，续链句柄在首轮完成后才创建，且 stop 代际 epoch 会作废旧链续链）
      expect(vi.getTimerCount()).toBe(4);
      instance._stopStatsCollection();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears all timers when process exits', () => {
      const instance = createInstance();
      instance.start();
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      lastProc.emit('exit', 0);

      expect(instance._statsTimer).toBeNull();
      expect(instance._msptTimer).toBeNull();
      expect(instance._saveTimer).toBeNull();
      expect(instance._playerStatsTimer).toBeNull();
      expect(instance._worldStateTimer).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('collects mspt via rcon only when connected', async () => {
      const instance = createInstance();
      const sendSpy = vi.spyOn(instance, '_rconSend').mockResolvedValue('');

      // 未连接 RCON：跳过
      await instance._collectMspt();
      expect(sendSpy).not.toHaveBeenCalled();

      // 已连接 RCON：发送 tick query 或 tps
      instance.isRunning = true;
      instance.properties = { 'enable-rcon': 'true', 'rcon.password': 'x' };
      await instance._collectMspt();
      expect(sendSpy).toHaveBeenCalledWith(expect.stringMatching(/^(tick query|tps)$/));
    });

    it('collects mspt by parsing tick query rcon response', async () => {
      const instance = createInstance();
      instance.isRunning = true;
      instance.properties = { 'enable-rcon': 'true', 'rcon.password': 'x' };
      vi.spyOn(instance, '_rconSend').mockResolvedValue(
        'Server tick times (avg/min/max): 1.0/1.0/2.0 ms, mean: 15.25 ms, median: 15.0 ms',
      );

      await instance._collectMspt();

      expect(instance._mspt).toBeCloseTo(15.25, 2);
    });

    it('falls back to tps command when tick query unavailable', async () => {
      const instance = createInstance();
      instance.isRunning = true;
      instance.properties = { 'enable-rcon': 'true', 'rcon.password': 'x' };
      const sendSpy = vi.spyOn(instance, '_rconSend');
      sendSpy.mockResolvedValueOnce('Unknown or incomplete command'); // 无 tick 命令
      sendSpy.mockResolvedValueOnce('TPS from last 5s, 1m, 5m: 10.0, 12.0, 15.0');

      await instance._collectMspt();

      expect(sendSpy).toHaveBeenNthCalledWith(1, 'tick query');
      expect(sendSpy).toHaveBeenNthCalledWith(2, 'tps');
      expect(instance.tps).toBe(10);
      expect(instance._mspt).toBe(0);
    });

    it('does not crash when mspt commands unavailable (vanilla old)', async () => {
      const instance = createInstance();
      instance.isRunning = true;
      instance.properties = { 'enable-rcon': 'true', 'rcon.password': 'x' };
      vi.spyOn(instance, '_rconSend').mockResolvedValue('Unknown or incomplete command');

      await expect(instance._collectMspt()).resolves.toBeUndefined();
      expect(instance._mspt).toBe(0);
    });
  });

  // ══════════════════════════════════════════
  // 入睡统计采集：_collectPlayerStats
  // ══════════════════════════════════════════
  describe('player stats / sleeping detection', () => {
    function createPlayerInstance() {
      const instance = createInstance();
      instance.isRunning = true;
      instance.process = makeFakeProcess();
      instance.properties = {
        'enable-rcon': 'true',
        'rcon.password': 'secret',
        'rcon.port': '25575',
      };
      return instance;
    }

    it('clears sleeping count and emits when no players online', async () => {
      const instance = createPlayerInstance();
      instance._sleepingPlayers = 2; // 残留计数
      const perfSpy = vi.spyOn(instance, '_emitPerformance');

      await instance._collectPlayerStats();

      expect(instance._sleepingPlayers).toBe(0);
      expect(perfSpy).toHaveBeenCalledTimes(1);
    });

    it('does not emit when sleeping count already zero and no players', async () => {
      const instance = createPlayerInstance();
      instance._sleepingPlayers = 0;
      const perfSpy = vi.spyOn(instance, '_emitPerformance');

      await instance._collectPlayerStats();

      expect(perfSpy).not.toHaveBeenCalled();
    });

    it('skips collection when RCON disabled', async () => {
      const instance = createPlayerInstance();
      instance.properties = { 'enable-rcon': 'false' };
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      const sendSpy = vi.spyOn(instance, '_rconSend');

      await instance._collectPlayerStats();

      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('skips collection when RCON connect fails', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      vi.spyOn(instance, '_rconEnsureConnected').mockRejectedValue(new Error('connect failed'));
      const sendSpy = vi.spyOn(instance, '_rconSend');
      const consoleSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true); // logger.warn 走 stderr

      await instance._collectPlayerStats();

      expect(sendSpy).not.toHaveBeenCalled();
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('RCON connect failed'));
      consoleSpy.mockRestore();
    });

    it('detects sleeping player when SleepTimer > 0', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      Rcon.connect.mockResolvedValue(makeFakeRconClient());
      vi.spyOn(instance, '_rconSend')
        .mockResolvedValueOnce('Steve has the following entity data: 20.0f') // Health
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: [1.0d, 64.0d, 2.0d]') // Pos
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: 100'); // SleepTimer
      const statsSpy = vi.fn();
      instance.on('playerStatsUpdate', statsSpy);

      await instance._collectPlayerStats();

      expect(instance._sleepingPlayers).toBe(1);
      expect(statsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          players: [expect.objectContaining({ name: 'Steve', isSleeping: true })],
        }),
      );
    });

    it('detects awake player when SleepTimer = 0', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      Rcon.connect.mockResolvedValue(makeFakeRconClient());
      vi.spyOn(instance, '_rconSend')
        .mockResolvedValueOnce('Steve has the following entity data: 20.0f')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: [1.0d, 64.0d, 2.0d]')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: 0');

      await instance._collectPlayerStats();

      expect(instance._sleepingPlayers).toBe(0);
    });

    it('emits performanceUpdate when sleeping count changes', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      instance._sleepingPlayers = 0;
      Rcon.connect.mockResolvedValue(makeFakeRconClient());
      vi.spyOn(instance, '_rconSend')
        .mockResolvedValueOnce('Steve has the following entity data: 20.0f')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: [1.0d, 64.0d, 2.0d]')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: 100');
      const perfSpy = vi.fn();
      instance.on('performanceUpdate', perfSpy);

      await instance._collectPlayerStats();

      expect(instance._sleepingPlayers).toBe(1);
      expect(perfSpy).toHaveBeenCalledWith(expect.objectContaining({ sleepingPlayers: 1 }));
    });

    it('does not emit performanceUpdate when sleeping count unchanged', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      instance._sleepingPlayers = 1;
      Rcon.connect.mockResolvedValue(makeFakeRconClient());
      vi.spyOn(instance, '_rconSend')
        .mockResolvedValueOnce('Steve has the following entity data: 20.0f')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: [1.0d, 64.0d, 2.0d]')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: 100');
      const perfSpy = vi.fn();
      instance.on('performanceUpdate', perfSpy);

      await instance._collectPlayerStats();

      expect(instance._sleepingPlayers).toBe(1);
      expect(perfSpy).not.toHaveBeenCalled();
    });

    it('handles MC 26.x short suffix format (e.g. "100s")', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      Rcon.connect.mockResolvedValue(makeFakeRconClient());
      // MC 26.x+ 可能返回带类型后缀的 NBT 格式
      vi.spyOn(instance, '_rconSend')
        .mockResolvedValueOnce('Steve has the following entity data: 20.0f')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: [1.0d, 64.0d, 2.0d]')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: 100s');

      await instance._collectPlayerStats();

      expect(instance._sleepingPlayers).toBe(1);
    });

    it('skips individual player when RCON query fails', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      instance.players.set('Alex', { name: 'Alex', joinTime: Date.now(), totalPlayTime: 0 });
      Rcon.connect.mockResolvedValue(makeFakeRconClient());
      const consoleSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true); // logger.warn 走 stderr
      vi.spyOn(instance, '_rconSend').mockImplementation(async (cmd) => {
        if (cmd === 'data get entity Steve SleepTimer') throw new Error('RCON timeout');
        if (cmd === 'data get entity Alex SleepTimer')
          return 'Alex has the following entity data: 100';
        return '';
      });

      await instance._collectPlayerStats();

      // Alex 入睡，Steve 未计入
      expect(instance._sleepingPlayers).toBe(1);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('SleepTimer query failed for Steve'),
      );
      consoleSpy.mockRestore();
    });

    it('handles player with no SleepTimer field gracefully', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      Rcon.connect.mockResolvedValue(makeFakeRconClient());
      // 某些情况下服务器返回错误（字段不存在）
      vi.spyOn(instance, '_rconSend')
        .mockResolvedValueOnce('Steve has the following entity data: 20.0f')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve has the following entity data: [1.0d, 64.0d, 2.0d]')
        .mockResolvedValueOnce('Steve has the following entity data: "minecraft:overworld"')
        .mockResolvedValueOnce('Steve does not have the following entity data: SleepTimer');

      await instance._collectPlayerStats();

      expect(instance._sleepingPlayers).toBe(0);
    });

    it('queries RCON commands in serial (no concurrent calls)', async () => {
      const instance = createPlayerInstance();
      instance.players.set('Steve', { name: 'Steve', joinTime: Date.now(), totalPlayTime: 0 });
      Rcon.connect.mockResolvedValue(makeFakeRconClient());

      const callOrder = [];
      vi.spyOn(instance, '_rconSend').mockImplementation((cmd) => {
        callOrder.push(cmd);
        // 模拟异步响应：/attribute 命令返回属性格式，其他返回实体数据格式
        if (cmd.startsWith('attribute ')) {
          return Promise.resolve(
            'Total value for attribute minecraft:generic.armor for Steve is 8.0',
          );
        }
        return Promise.resolve('Steve has the following entity data: 0');
      });

      await instance._collectPlayerStats();

      expect(callOrder).toEqual([
        'data get entity Steve Health',
        'data get entity Steve Dimension',
        'data get entity Steve Pos',
        'data get entity Steve Dimension',
        'data get entity Steve SleepTimer',
        'attribute Steve minecraft:generic.armor get',
        'data get entity Steve playerGameType',
      ]);
    });
  });

  // ══════════════════════════════════════════
  // 优雅停机：stopGracefully / stopAll
  // ══════════════════════════════════════════
  describe('graceful shutdown', () => {
    it('stopGracefully 等待 MC 收到 stop 命令后正常退出', async () => {
      const instance = createInstance();
      instance.start();
      expect(instance.isRunning).toBe(true);

      const stopPromise = instance.stopGracefully({ timeout: 10000 });
      // MC 收到 stop 命令后正常退出
      lastProc.emit('exit', 0);
      await stopPromise;

      expect(instance.isRunning).toBe(false);
    });

    it('stopGracefully 超时强杀后仍须确认退出', async () => {
      const instance = createInstance();
      instance.start();
      const child = lastProc;
      const stopPromise = instance.stopGracefully({ timeout: 100 }).catch((err) => err);
      await vi.advanceTimersByTimeAsync(100);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      await vi.advanceTimersByTimeAsync(2000);
      expect(await stopPromise).toMatchObject({ code: 40923 });
    });

    it('stopAll 等待所有运行中实例优雅停止（停机不丢玩家数据）', async () => {
      const manager = new MCServerManager();
      const instance = manager.createInstance({
        id: 'graceful-stop',
        name: 'Graceful',
        jarFile: 'server.jar',
        serverPath: tmpDir,
      });
      fs.writeFileSync(path.join(tmpDir, 'eula.txt'), 'eula=true\n');
      fs.writeFileSync(path.join(tmpDir, 'server.jar'), '');
      instance.start();
      expect(instance.isRunning).toBe(true);

      const stopPromise = manager.stopAll({ timeout: 10000 });
      lastProc.emit('exit', 0);
      await stopPromise;

      expect(instance.isRunning).toBe(false);
    });
  });
});
