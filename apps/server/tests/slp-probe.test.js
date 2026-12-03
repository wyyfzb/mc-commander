/**
 * Server List Ping 探测。
 *
 * 承重点：这是 RCON/MSMP 之外的免配置降级通道，解析错一个字节就会把「服务器正常」
 * 报成「探测失败」；失败态还必须能分开（refused / timeout / invalid），否则排障页
 * 只能给一句无从行动的「连不上」。
 */
import net from 'node:net';
import { describe, it, expect, afterEach } from 'vitest';
import {
  encodeVarInt,
  flattenMotd,
  stripFormattingCodes,
  probeServerListPing,
} from '../src/services/mc-server/slp-probe.js';

const servers = [];
const sockets = new Set();

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      handler(socket);
    });
    servers.push(server);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map(closeServer));
});

/** 构造一个标准状态响应包（packet id 0x00 + JSON 字符串） */
function statusPacket(payload) {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const body = Buffer.concat([Buffer.from([0x00]), encodeVarInt(json.length), json]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

describe('SLP 探测', () => {
  it('读到版本、MOTD、在线数与玩家采样，并给出延迟', async () => {
    const port = await listen((socket) => {
      const chunks = [];
      socket.on('data', (chunk) => {
        chunks.push(chunk);
        const total = Buffer.concat(chunks);
        // handshake + status request 都到齐后再回包
        if (total.length >= 18) {
          socket.end(
            statusPacket({
              version: { name: 'Paper 1.21.4', protocol: 769 },
              players: {
                online: 2,
                max: 20,
                sample: [
                  { id: '11111111-1111-1111-1111-111111111111', name: 'Steve' },
                  { id: '22222222-2222-2222-2222-222222222222', name: 'Alex' },
                  { name: 42 },
                ],
              },
              description: { text: '§a欢迎', extra: [{ text: ' · ' }, { text: '测试服' }] },
            }),
          );
        }
      });
    });

    const result = await probeServerListPing({ port });
    expect(result.state).toBe('ok');
    expect(result.version).toEqual({ name: 'Paper 1.21.4', protocol: 769 });
    expect(result.players).toEqual({
      online: 2,
      max: 20,
      sample: [
        { id: '11111111-1111-1111-1111-111111111111', name: 'Steve' },
        { id: '22222222-2222-2222-2222-222222222222', name: 'Alex' },
      ],
    });
    expect(result.motd).toBe('欢迎 · 测试服');
    expect(result.latencyMs).toBeTypeOf('number');
  });

  it('端口拒绝连接时报 refused，不抛异常', async () => {
    const port = await listen(() => {});
    const server = servers.pop();
    await closeServer(server);
    const result = await probeServerListPing({ port });
    expect(result.state).toBe('refused');
    expect(result.version).toBeNull();
    expect(result.error).toBeTruthy();
  });

  it('连上但一直不回包时报 timeout', async () => {
    const port = await listen(() => {});
    const result = await probeServerListPing({ port, timeoutMs: 120 });
    expect(result.state).toBe('timeout');
  });

  it('回包不是 MC 状态 JSON 时报 invalid', async () => {
    const port = await listen((socket) => {
      socket.once('data', () => {
        // 合法包框、但 packet id 与内容都不是状态响应
        const body = Buffer.concat([Buffer.from([0x7f]), Buffer.from('nope')]);
        socket.end(Buffer.concat([encodeVarInt(body.length), body]));
      });
    });
    const result = await probeServerListPing({ port });
    expect(result.state).toBe('invalid');
  });

  it('端口非法时直接返回 invalid，不发起连接', async () => {
    expect((await probeServerListPing({ port: 0 })).state).toBe('invalid');
    expect((await probeServerListPing({ port: 70000 })).state).toBe('invalid');
  });
});

describe('MOTD 归一化', () => {
  it('字符串、对象、数组三种形态都压成纯文本', () => {
    expect(flattenMotd('hello')).toBe('hello');
    expect(flattenMotd({ text: 'A', extra: [{ text: 'B' }, { text: 'C' }] })).toBe('ABC');
    expect(flattenMotd([{ text: 'A' }, 'B'])).toBe('AB');
    expect(flattenMotd({ translate: 'multiplayer.status', with: ['x'] })).toBe(
      'multiplayer.statusx',
    );
  });

  it('剥掉 § 颜色/格式码', () => {
    expect(stripFormattingCodes('§a绿§l粗§r')).toBe('绿粗');
  });
});
