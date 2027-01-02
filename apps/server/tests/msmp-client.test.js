/**
 * MSMP 客户端域测试。
 *
 * 对端用本仓既有的 `ws` 起一个**真实** WebSocket 服务端（不是 mock）：客户端要处理的
 * 恰恰是握手、401、错误响应、超时这些线上行为，把它们 mock 掉等于把被测对象一起换了。
 * 数据全部为虚构占位（Steve/Alex、TEST-NET 网段）。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { WebSocketServer } from 'ws';

vi.mock('../src/config.js', async () => {
  const fs = await import('fs');
  const os = await import('os');
  const path = await import('path');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-msmp-test-'));
  return {
    default: {
      port: 0,
      serversDir: path.join(tmpRoot, 'servers'),
      dataDir: path.join(tmpRoot, 'data'),
      backupsDir: path.join(tmpRoot, 'backups'),
      logLevel: 'error',
      rateLimit: { windowMs: 60000, max: 100 },
      autoStartDelayMs: 2000,
      crashLoop: { windowMs: 300000, maxCrashes: 5 },
    },
  };
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { MCServerInstance } from '../src/services/mc_server.js';
import { _msmpRequest } from '../src/services/mc-server/msmp-client.js';
import { logger } from '../src/utils/logger.js';

const SECRET = 'A'.repeat(40);

/**
 * 裸原型实例：验证 Object.assign 挂载后的 this 绑定，不经 constructor 副作用。
 * 给真实临时目录 + server.properties：端点解析会**重读文件**（MC 会把自己生成的
 * 密钥写回），没有文件就测不出这条路径。
 */
function makeInstance(overrides = {}) {
  const inst = Object.create(MCServerInstance.prototype);
  inst.id = 'msmp-test';
  inst.isRunning = true;
  inst.process = { pid: 4321 };
  inst.startTime = Date.now() - 15_000;
  inst.logBuffer = [];
  inst.serverPath = fs.mkdtempSync(path.join(os.tmpdir(), 'msmp-client-'));
  inst.properties = {
    'management-server-enabled': 'true',
    'management-server-host': '127.0.0.1',
    'management-server-port': '0',
    'management-server-secret': SECRET,
    'management-server-tls-enabled': 'false',
    ...overrides,
  };
  return inst;
}

/** 起一个真实 MSMP 服务端桩；onMessage 自行决定如何回应 */
async function startStub(onMessage, { requireAuth = true } = {}) {
  const seen = { auth: null };
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    verifyClient: (info, cb) => {
      if (!requireAuth || info.req.headers.authorization === `Bearer ${SECRET}`) return cb(true);
      // 认证失败必须是 HTTP 401（协议如此），不是 WS close
      cb(false, 401, 'Unauthorized');
    },
  });
  await new Promise((resolve) => wss.once('listening', resolve));
  wss.on('connection', (socket, req) => {
    seen.auth = req.headers.authorization;
    socket.on('message', (data) => onMessage(JSON.parse(data.toString()), socket));
  });
  return {
    port: wss.address().port,
    seen,
    close: () => new Promise((resolve) => wss.close(resolve)),
  };
}

/** 把桩端口写进 properties，返回实例 */
function instFor(port) {
  return makeInstance({ 'management-server-port': String(port) });
}

const listen = (port, thread = 'ServerMain', host = '127.0.0.1') =>
  `[01:12:42] [${thread}/INFO]: Json-RPC Management connection listening on ${host}:${port}`;

function adoptedInstance(log) {
  const inst = makeInstance();
  inst.process = null;
  inst.adopted = true;
  inst.adoptedPid = 4321;
  inst._procStartTimeMs = () => inst.startTime;
  fs.mkdirSync(path.join(inst.serverPath, 'logs'));
  fs.writeFileSync(inst._logTailPath(), log);
  return inst;
}

describe('_msmpResolveEndpoint 端点解析', () => {
  it('未开启 MSMP → null（不产生任何网络开销）', () => {
    const inst = makeInstance({ 'management-server-enabled': 'false' });
    expect(inst._msmpResolveEndpoint()).toBeNull();
  });

  it('缺密钥 → null（无凭据连不上，早退省一次握手）', () => {
    expect(makeInstance({ 'management-server-secret': '' })._msmpResolveEndpoint()).toBeNull();
  });

  it('固定端口 → 直接给出端点', () => {
    const inst = makeInstance({ 'management-server-port': '25585' });
    expect(inst._msmpResolveEndpoint()).toMatchObject({ port: 25585, tls: false });
  });

  it('tls-enabled=true → 端点标 tls（决定 ws/wss）', () => {
    const inst = makeInstance({
      'management-server-port': '25585',
      'management-server-tls-enabled': 'true',
    });
    expect(inst._msmpResolveEndpoint()).toMatchObject({ tls: true });
  });

  it('port=0（默认随机）+ 日志里有播报行 → 取实际端口', () => {
    const inst = makeInstance();
    inst._ingestLogText(listen(25585, 'Server thread'));
    expect(inst._msmpResolveEndpoint()).toMatchObject({ port: 25585 });
  });

  it('port=0 且日志里没有播报行 → null（随机端口无从预知）', () => {
    expect(makeInstance()._msmpResolveEndpoint()).toBeNull();
  });
});

describe('_msmpPortFromLog 端口播报行', () => {
  it('多行 stdout 里的绑定在日志滚出后仍可用，重启后旧进程的端口立即失效', () => {
    const inst = makeInstance();
    inst._ingestLogText(
      `[01:12:41] [ServerMain/INFO]: Starting json RPC server on 127.0.0.1:0\n${listen(22222)}\n`,
    );
    for (let i = 0; i < 1000; i++) inst._ingestLogText('[01:15:34] [Server thread/INFO]: Tick');
    expect.soft(inst._msmpResolveEndpoint()?.port).toBe(22222);
    inst.process = { pid: 5432 };
    expect.soft(inst._msmpResolveEndpoint()).toBeNull();
    inst._ingestLogText(listen(33333));
    expect.soft(inst._msmpResolveEndpoint()?.port).toBe(33333);
  });

  it('绑到 0.0.0.0 同样能取到端口', () => {
    const inst = makeInstance({ 'management-server-host': '0.0.0.0' });
    inst._ingestLogText(listen(8080, 'Server thread', '0.0.0.0'));
    expect(inst._msmpPortFromLog()).toBe(8080);
  });

  it.each([
    '[01:12:41] [ServerMain/INFO]: Starting json RPC server on 127.0.0.1:12345',
    `[01:12:41] [Server thread/INFO]: <Steve> ${listen(25585)}`,
    `[01:12:41] [Server thread/INFO]: [Rcon: ${listen(25585)}]`,
    JSON.stringify({ thr: 'Server thread', lvl: 'INFO', msg: `<Steve> hello\n${listen(25585)}` }),
    listen(25585, 'Async Chat Thread'),
    listen(25585, 'ServerMain', 'other.invalid'),
    listen(65536),
    listen(0),
    `${listen(4000)} text`,
  ])('未确认监听的文本不提供端口：%s', (text) => {
    const inst = makeInstance();
    inst._ingestLogText(text);
    expect(inst._msmpResolveEndpoint()).toBeNull();
  });

  it('命令和 stderr 不参与管理端口识别', () => {
    const inst = makeInstance();
    inst._ingestLogText(listen(32123), 'stderr');
    inst._ingestLogText(listen(42123), 'command');
    expect(inst._msmpPortFromLog()).toBeNull();
  });

  it('接管只从本轮最新日志头部补读端口，不重放玩家事件或依赖终端尾部', () => {
    const header = '[01:12:41] [ServerMain/INFO]: Starting json RPC server on 127.0.0.1:0';
    const tail = '[01:22:00] [Server thread/INFO]: Steve joined the game\n'.repeat(42000);
    const inst = adoptedInstance(`${header}\r\n${listen(23456)}\r\n${tail}`);
    inst._loadLogBufferFromLatestLog();
    inst._parseOutput = vi.fn();
    const read = vi.spyOn(fs, 'readSync');
    try {
      expect.soft(inst._msmpResolveEndpoint()?.port).toBe(23456);
      expect.soft(inst._msmpResolveEndpoint()?.port).toBe(23456);
      expect.soft(read).toHaveBeenCalledTimes(1);
      expect.soft(read.mock.calls[0]?.[3] ?? Infinity).toBeLessThanOrEqual(128 * 1024);
      expect.soft(inst._parseOutput).not.toHaveBeenCalled();
      inst.adoptedPid++;
      inst._procStartTimeMs = () => null;
      expect.soft(inst._msmpResolveEndpoint()).toBeNull();
    } finally {
      read.mockRestore();
    }
  });

  it.each(['无进程时间', '早于本轮', '仅有尾部', '半行', '不在读取上限内'])(
    '接管丢弃未证实的绑定：%s',
    (kind) => {
      const prefix = kind === '不在读取上限内' ? 'x'.repeat(128 * 1024) + '\n' : '';
      const line = kind === '仅有尾部' ? '' : listen(22222);
      const inst = adoptedInstance(prefix + line + (kind === '半行' ? '' : '\n'));
      if (kind === '无进程时间') inst._procStartTimeMs = () => null;
      if (kind === '早于本轮') inst.startTime = fs.statSync(inst._logTailPath()).birthtimeMs + 1;
      inst.logBuffer = [{ type: 'stdout', text: listen(22222) }];
      expect(inst._msmpResolveEndpointResult()).toEqual({ endpoint: null, reason: 'no-port' });
    },
  );

  it('无播报行 → null', () => {
    const inst = makeInstance();
    inst.logBuffer = [
      { text: '[01:00:00] [Server thread/INFO]: Done (10.3s)! For help, type "help"' },
    ];
    expect(inst._msmpPortFromLog()).toBeNull();
  });
});

describe('_msmpRequest JSON-RPC 往返', () => {
  let stub;
  afterEach(async () => {
    await stub?.close();
    stub = null;
    vi.restoreAllMocks();
  });

  it('请求带 Bearer 认证头，返回 result 的裸值', async () => {
    let seenBody = null;
    stub = await startStub((msg, socket) => {
      seenBody = msg;
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'Steve' }] }));
    });
    const result = await instFor(stub.port)._msmpRequest('minecraft:players', []);
    expect(result).toEqual([{ name: 'Steve' }]);
    // 认证头是唯一可用的认证路径（subprotocol 路径受 origin 白名单门控，默认即关闭）
    expect(stub.seen.auth).toBe(`Bearer ${SECRET}`);
    expect(seenBody).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      method: 'minecraft:players',
      params: [],
    });
  });

  it('错误响应 → null（不把错误对象当数据）', async () => {
    stub = await startStub((msg, socket) => {
      socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
    });
    expect(await instFor(stub.port)._msmpRequest('minecraft:nope', [])).toBeNull();
  });

  it('错误响应 → 日志留住方法名、错误码与消息（调用方只见 null，排障全靠这条）', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    stub = await startStub((msg, socket) => {
      socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'Invalid params: unknown field' },
        }),
      );
    });
    const inst = instFor(stub.port);
    // 返回契约不变：调用方仍按「取不到」处理
    expect(await inst._msmpRequest('minecraft:players', [])).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const line = warnSpy.mock.calls[0][0];
    expect(line).toContain(inst.id);
    expect(line).toContain('minecraft:players');
    expect(line).toContain('-32602');
    expect(line).toContain('Invalid params: unknown field');
  });

  it('错误响应缺 message / 非对象 → 仍留一条可读日志，不抛给调用方', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    stub = await startStub((msg, socket) => {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32600 } }));
    });
    const inst = instFor(stub.port);
    expect(await inst._msmpRequest('minecraft:players', [])).toBeNull();
    const line = warnSpy.mock.calls[0][0];
    expect(line).toContain('-32600');
    expect(line).toContain('(无消息)');
  });

  it('认证失败（HTTP 401）→ null', async () => {
    stub = await startStub(() => {}, { requireAuth: true });
    const inst = makeInstance({
      'management-server-port': String(stub.port),
      'management-server-secret': 'WRONG'.repeat(8),
    });
    expect(await inst._msmpRequest('minecraft:players', [])).toBeNull();
  });

  it('服务端只发通知（无 id）→ 超时归 null，不误当响应', async () => {
    stub = await startStub((_msg, socket) => {
      socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'minecraft:notification/players/joined',
          params: [{ name: 'Alex' }],
        }),
      );
    });
    expect(await instFor(stub.port)._msmpRequest('minecraft:players', [], 300)).toBeNull();
  });

  it('服务端不回 → 超时归 null', async () => {
    stub = await startStub(() => {});
    expect(await instFor(stub.port)._msmpRequest('minecraft:players', [], 300)).toBeNull();
  });

  it('返回非法 JSON → null（不抛给调用方）', async () => {
    stub = await startStub((_msg, socket) => socket.send('{ not json'));
    expect(await instFor(stub.port)._msmpRequest('minecraft:players', [], 800)).toBeNull();
  });

  it('未开启 MSMP → 直接 null，不建连接', async () => {
    const inst = makeInstance({ 'management-server-enabled': 'false' });
    expect(await inst._msmpRequest('minecraft:players', [])).toBeNull();
  });

  it('未开启 MSMP 时即使端口可解析也不建连接（早退判据是开关，不是端口）', async () => {
    // 端口指向真实桩：若早退失效，这里会真的连上，seen.auth 即被赋值
    stub = await startStub(() => {});
    const inst = makeInstance({
      'management-server-enabled': 'false',
      'management-server-port': String(stub.port),
    });
    expect(await inst._msmpRequest('minecraft:players', [])).toBeNull();
    expect(stub.seen.auth).toBeNull();
  });
});

describe('_msmpFetchOnlinePlayers 名单解析', () => {
  let stub;
  afterEach(async () => {
    await stub?.close();
    stub = null;
    vi.restoreAllMocks();
  });

  const serve = (result) =>
    startStub((msg, socket) => {
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });

  it('取 id+name，返回 {names}', async () => {
    stub = await serve([
      { id: '853c80ef-3c37-49fd-aa49-938b674adae6', name: 'Steve' },
      { id: '11111111-2222-3333-4444-555555555555', name: 'Alex' },
    ]);
    expect(await instFor(stub.port)._msmpFetchOnlinePlayers()).toEqual({
      names: ['Steve', 'Alex'],
    });
  });

  it('空名单 → {names: []}（是合法答案，不是「取不到」）', async () => {
    stub = await serve([]);
    expect(await instFor(stub.port)._msmpFetchOnlinePlayers()).toEqual({ names: [] });
  });

  it('返回值不是数组 → null（协议变了不能当成空名单，否则会清空界面名单）', async () => {
    stub = await serve({ players: ['Steve'] });
    expect(await instFor(stub.port)._msmpFetchOnlinePlayers()).toBeNull();
  });

  it('条目缺 name / name 为空 → 跳过该条，其余照常返回', async () => {
    stub = await serve([{ id: 'aaa' }, { name: '' }, null, { id: 'bbb', name: 'Alex' }]);
    expect(await instFor(stub.port)._msmpFetchOnlinePlayers()).toEqual({ names: ['Alex'] });
  });

  it('实例已停 → null，不建连接', async () => {
    const inst = makeInstance({ 'management-server-port': '1' });
    inst.isRunning = false;
    expect(await inst._msmpFetchOnlinePlayers()).toBeNull();
  });
});

describe('_msmpResolveEndpoint 读运行时写回的文件', () => {
  it('构造时密钥为空 → 服务端生成后写回文件 → 重读即拿到密钥（今天这条必然连不上）', () => {
    const inst = makeInstance({ 'management-server-secret': '' });
    const propsPath = path.join(inst.serverPath, 'server.properties');
    expect(inst._msmpResolveEndpoint()).toBeNull();

    // 模拟 MC 启动时生成 secret 并写回 server.properties（内存缓存仍是空的）
    fs.writeFileSync(
      propsPath,
      [
        'management-server-enabled=true',
        'management-server-host=127.0.0.1',
        'management-server-port=25585',
        `management-server-secret=${SECRET}`,
      ].join('\n'),
    );

    expect(inst.properties['management-server-secret']).toBe('');
    expect(inst._msmpResolveEndpoint()).toEqual({
      host: '127.0.0.1',
      port: 25585,
      secret: SECRET,
      tls: false,
    });
  });

  it('未就绪的原因分开报：未开启 / 缺密钥 / 缺端口（调用方据此决定要不要等）', () => {
    expect(
      makeInstance({ 'management-server-enabled': 'false' })._msmpResolveEndpointResult(),
    ).toEqual({ endpoint: null, reason: 'disabled' });
    expect(makeInstance({ 'management-server-secret': '' })._msmpResolveEndpointResult()).toEqual({
      endpoint: null,
      reason: 'no-secret',
    });
    expect(makeInstance({ 'management-server-port': '0' })._msmpResolveEndpointResult()).toEqual({
      endpoint: null,
      reason: 'no-port',
    });
  });
});

describe('toStatus 的能力字段', () => {
  /** 全量构造（走 constructor 初始化，保证 _msmpAvailable 等状态真实存在） */
  const build = (over = {}) =>
    new MCServerInstance({
      id: 'msmp-cap',
      name: 'Test',
      javaPath: 'java',
      jarFile: 'server.jar',
      maxMemory: '1G',
      minMemory: '512M',
      serverPath: `/tmp/test-msmp-cap-${Date.now()}`,
      ...over,
    });

  it('capabilities 分报三条通道，初值 msmp/msmpPush=false（尚未实测到）', () => {
    const status = build().toStatus();
    expect(status.capabilities).toEqual({
      rcon: expect.any(Boolean),
      msmp: false,
      msmpPush: false,
    });
  });

  it('实例已停 → 两条 MSMP 通道都报 false（上一次运行的残留值不得外泄为当前状态）', () => {
    const inst = build();
    inst.isRunning = false;
    inst._msmpAvailable = true; // 上一次运行实测到过
    inst._msmpNotifConnected = true; // 上一次运行的常驻连接
    const { capabilities } = inst.toStatus();
    expect(capabilities.msmp).toBe(false);
    expect(capabilities.msmpPush).toBe(false);
  });

  it('运行中且实测到 MSMP → msmp 报 true', () => {
    const inst = build();
    inst.isRunning = true;
    inst._msmpAvailable = true;
    expect(inst.toStatus().capabilities.msmp).toBe(true);
  });
});
