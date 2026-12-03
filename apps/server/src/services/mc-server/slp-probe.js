/**
 * Server List Ping（SLP）：走游戏端口的官方状态协议，零配置、全版本。
 *
 * 面板已有 RCON / MSMP 两条通道，但它们都可能不可用（未配置、版本不支持、被反代）。
 * SLP 是它们的**降级探测**：只要服务器在监听游戏端口，就能读到版本、协议号、MOTD、
 * 在线数与（未隐藏时的）玩家采样。它对命令执行零帮助，故不替代 RCON。
 *
 * 只连本机：host 由实例配置推导（server-ip 或回环），不接受请求参数，
 * 避免把面板变成任意地址的端口探测器。
 */

import net from 'node:net';

export const SLP_TIMEOUT_MS = 3000;
/** 状态回包上限：正常几百字节；超过它说明对面不是原版状态响应 */
const MAX_RESPONSE_BYTES = 64 * 1024;

const STATE_OK = 'ok';
const STATE_TIMEOUT = 'timeout';
const STATE_REFUSED = 'refused';
const STATE_INVALID = 'invalid';

class SlpError extends Error {
  constructor(state, message) {
    super(message);
    this.state = state;
  }
}

/** VarInt 编码（无符号 32 位；协议里的 -1 按补码写出） */
export function encodeVarInt(value) {
  let n = Number(value) >>> 0;
  const out = [];
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return Buffer.from(out);
}

/** VarInt 解码；数据不足返回 null（等待更多字节），畸形返回抛错 */
export function decodeVarInt(buf, offset = 0) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i += 1) {
    const index = offset + i;
    if (index >= buf.length) return null;
    const byte = buf[index];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, size: i + 1 };
    shift += 7;
  }
  throw new SlpError(STATE_INVALID, 'VarInt 超过 5 字节');
}

/** Minecraft 字符串：VarInt 字节长度 + UTF-8 内容 */
function encodeString(value) {
  const body = Buffer.from(String(value), 'utf8');
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function encodePacket(packetId, body) {
  const payload = Buffer.concat([encodeVarInt(packetId), body]);
  return Buffer.concat([encodeVarInt(payload.length), payload]);
}

/**
 * 状态 handshake + status request。
 *
 * protocolVersion 用 -1（未知）编码：状态查询不要求版本匹配，-1 是官方客户端的
 * 「我不关心」写法。serverAddress 只用于虚拟主机路由，本机探测填回环即可。
 */
function buildStatusRequest(port) {
  const handshakeBody = Buffer.concat([
    encodeVarInt(-1),
    encodeString('127.0.0.1'),
    Buffer.from([(port >> 8) & 0xff, port & 0xff]),
    encodeVarInt(1),
  ]);
  return Buffer.concat([
    encodePacket(0x00, handshakeBody),
    // 状态请求：长度 1、packet id 0x00
    Buffer.from([0x01, 0x00]),
  ]);
}

/** 从累积缓冲里取一个完整包；不完整返回 null */
function takePacket(buffer) {
  const length = decodeVarInt(buffer, 0);
  if (!length) return null;
  const headerBytes = length.size;
  const total = headerBytes + length.value;
  if (buffer.length < total) return null;
  return { packet: buffer.subarray(headerBytes, total), rest: buffer.subarray(total) };
}

/** 状态响应包：packet id 0x00 + JSON 字符串 */
function parseStatusPacket(packet) {
  const id = decodeVarInt(packet, 0);
  if (!id || id.value !== 0x00) {
    throw new SlpError(STATE_INVALID, '状态响应 packet id 不是 0x00');
  }
  const strLen = decodeVarInt(packet, id.size);
  if (!strLen) throw new SlpError(STATE_INVALID, '状态响应缺少 JSON 长度');
  const start = id.size + strLen.size;
  const end = start + strLen.value;
  if (end > packet.length) throw new SlpError(STATE_INVALID, '状态响应 JSON 被截断');
  const text = packet.subarray(start, end).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new SlpError(STATE_INVALID, '状态响应不是合法 JSON');
  }
}

/**
 * 把 chat component 压成纯文本。MOTD 可以是字符串、对象或数组；
 * 只取 text/translate/with/extra 这些原版状态响应里会出现的字段。
 */
export function flattenMotd(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(flattenMotd).join('');
  if (typeof value !== 'object') return String(value);
  const parts = [];
  if (typeof value.text === 'string') parts.push(value.text);
  if (typeof value.translate === 'string') parts.push(value.translate);
  if (Array.isArray(value.with)) parts.push(...value.with.map(flattenMotd));
  if (Array.isArray(value.extra)) parts.push(...value.extra.map(flattenMotd));
  return parts.join('');
}

/** 去掉 § 颜色/格式控制码；MOTD 是展示文本，不把控制码带进界面 */
export function stripFormattingCodes(text) {
  return String(text ?? '').replace(/§[0-9a-fk-or]/gi, '');
}

function normalizeSample(sample) {
  if (!Array.isArray(sample)) return [];
  return sample
    .filter((entry) => entry && typeof entry.name === 'string')
    .slice(0, 20)
    .map((entry) => ({
      id: typeof entry.id === 'string' ? entry.id : '',
      name: entry.name,
    }));
}

function okResult(json, latencyMs) {
  const version = json?.version;
  const players = json?.players;
  return {
    state: STATE_OK,
    latencyMs,
    version:
      version && typeof version.name === 'string' && typeof version.protocol === 'number'
        ? { name: version.name, protocol: version.protocol }
        : null,
    players:
      players && typeof players.online === 'number' && typeof players.max === 'number'
        ? {
            online: players.online,
            max: players.max,
            sample: normalizeSample(players.sample),
          }
        : null,
    motd: stripFormattingCodes(flattenMotd(json?.description)),
  };
}

function failure(state, message) {
  return { state, latencyMs: null, version: null, players: null, motd: '', error: message };
}

/**
 * 探测一次。永不抛：网络失败是这类探测的常态，调用方要的是可展示的结论。
 *
 * @param {{port: number, host?: string, timeoutMs?: number}} options
 * @returns {Promise<{state: string, latencyMs: number|null, version: object|null,
 *   players: object|null, motd: string, error?: string}>}
 */
export function probeServerListPing({ port, host = '127.0.0.1', timeoutMs = SLP_TIMEOUT_MS }) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(failure(STATE_INVALID, '服务器端口无效'));
  }
  return new Promise((resolve) => {
    let settled = false;
    let connectedAt = null;
    let buffer = Buffer.alloc(0);
    const socket = net.createConnection({ host, port });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      connectedAt = Date.now();
      socket.write(buildStatusRequest(port));
    });
    socket.once('timeout', () => finish(failure(STATE_TIMEOUT, '连接超时')));
    socket.once('error', (err) => {
      const refused = err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET';
      finish(
        failure(refused ? STATE_REFUSED : STATE_INVALID, refused ? '端口拒绝连接' : '连接失败'),
      );
    });
    socket.once('close', () => {
      if (!settled) finish(failure(STATE_INVALID, '连接被关闭'));
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_RESPONSE_BYTES) {
        finish(failure(STATE_INVALID, '状态响应过大'));
        return;
      }
      try {
        const taken = takePacket(buffer);
        if (!taken) return;
        const json = parseStatusPacket(taken.packet);
        finish(okResult(json, connectedAt == null ? null : Date.now() - connectedAt));
      } catch (err) {
        finish(failure(err?.state ?? STATE_INVALID, err?.message ?? '状态响应不可解析'));
      }
    });
  });
}
