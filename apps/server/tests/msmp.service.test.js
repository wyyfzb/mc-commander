/**
 * 推送通道（MSMP）自动配置。
 *
 * 承重点：**三项必须一起写**。实测（MC 26.3）只写 `enabled=true` 而 TLS 保持默认 true
 * 会让服务器**再也起不来**（`TLS is enabled but keystore is not configured`），
 * secret 非 40 位字母数字同样直接崩。故这一层的价值不在"写对键名"，而在
 * **写出的组合是不是自洽的**——本文件的断言都围绕组合。
 *
 * 另一条承重：`host` / `allowed-origins` / `port` **不写**。前者是主要防护面（MC 默认
 * localhost 即仅 loopback），后者实测不拦截任意 Origin，写了反而像有防护。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';

vi.mock('../src/services/instance-properties.service.js', async (orig) => {
  const actual = await orig();
  return { ...actual, reloadProperties: vi.fn() };
});

// 打桩后的 reloadProperties：用于构造「内存缓存与磁盘不一致」的场景
const { reloadProperties } = await import('../src/services/instance-properties.service.js');

const { ensureMsmpConfigured, generateMsmpSecret, isValidMsmpSecret, readPushChannelState } =
  await import('../src/services/msmp.service.js');

/** 最小实例替身：properties 是读写的唯一事实源，saveProperties 是唯一的落盘口 */
function makeInstance(props = {}, { isRunning = false, mcVersion = '26.3' } = {}) {
  const instance = {
    id: 'i1',
    serverPath: '/tmp/does-not-matter',
    isRunning,
    mcVersion,
    properties: { ...props },
    saveProperties: vi.fn(function (updates) {
      this.properties = { ...this.properties, ...updates };
    }),
  };
  return instance;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('generateMsmpSecret', () => {
  it('恰好 40 位、纯字母数字，且通过 isValidMsmpSecret', () => {
    for (let i = 0; i < 50; i++) {
      const s = generateMsmpSecret();
      expect(s).toHaveLength(40);
      expect(s).toMatch(/^[A-Za-z0-9]{40}$/);
      expect(isValidMsmpSecret(s)).toBe(true);
    }
  });

  it('每次生成都不同（凭据不能重复）', () => {
    const set = new Set(Array.from({ length: 200 }, () => generateMsmpSecret()));
    expect(set.size).toBe(200);
  });

  it('拒绝采样：≥248 的字节被跳过，不作为字符消费（确定性断言，不靠统计）', () => {
    // 统计「首位字符分布」的断言不承重：去掉拒绝采样后比率只到约 1.21，照样全绿。
    // 直接钉住「拒绝」这一行为本身。
    const rejected = 250; // 250 % 62 === 2（'C'）；若被消费，输出首位会是 'C'
    const valid = Array.from({ length: 40 }, (_, i) => i); // 0..39 → 全部 <248
    const spy = vi.spyOn(crypto, 'randomBytes').mockImplementation((n) => {
      const out = Buffer.alloc(n);
      // 第一次调用先给一个应被拒绝的字节，其余给合法字节
      const source = [rejected, ...valid, ...valid];
      for (let i = 0; i < n; i++) out[i] = source[i % source.length];
      return out;
    });
    try {
      const CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      const secret = generateMsmpSecret();
      // 期望值＝合法字节 0..39 直接映射（被拒的 250 不参与）
      const expected = valid.map((b) => CHARSET[b % CHARSET.length]).join('');
      expect(secret).toBe(expected);
      // 被消费时的样子：250 % 62 === 2 → 首位 'C' 且整体右移一位。钉住这个分叉
      expect(secret[0]).toBe('A');
      expect(secret[0]).not.toBe(CHARSET[250 % CHARSET.length]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('isValidMsmpSecret', () => {
  it.each([
    ['39 位', 'a'.repeat(39)],
    ['41 位', 'a'.repeat(41)],
    ['含连字符', 'a'.repeat(39) + '-'],
    ['含下划线', 'a'.repeat(39) + '_'],
    ['空串', ''],
    ['非字符串', 12345],
    ['null', null],
  ])('拒绝：%s', (_label, v) => {
    expect(isValidMsmpSecret(v)).toBe(false);
  });

  it('接受：40 位字母数字', () => {
    expect(isValidMsmpSecret('aB3'.repeat(13) + 'x')).toBe(true);
  });
});

describe('readPushChannelState', () => {
  it('键缺失时按 MC 的默认读：未启用、TLS 视为 true、host=localhost、port=0', () => {
    const state = readPushChannelState(makeInstance({}));
    expect(state).toEqual({
      enabled: false,
      tlsEnabled: true,
      host: 'localhost',
      port: 0,
      secretConfigured: false,
    });
  });

  it('读磁盘现值（enabled/port/host/secret 合法性）', () => {
    const state = readPushChannelState(
      makeInstance({
        'management-server-enabled': 'true',
        'management-server-tls-enabled': 'false',
        'management-server-host': '0.0.0.0',
        'management-server-port': '25585',
        'management-server-secret': 'a'.repeat(40),
      }),
    );
    expect(state).toEqual({
      enabled: true,
      tlsEnabled: false,
      host: '0.0.0.0',
      port: 25585,
      secretConfigured: true,
    });
  });

  it('secret 形态不合法时 secretConfigured 为 false（否则开启后会带着坏 secret 崩）', () => {
    expect(
      readPushChannelState(makeInstance({ 'management-server-secret': 'a'.repeat(39) }))
        .secretConfigured,
    ).toBe(false);
  });

  it('port 非数字时不抛出，回落 0', () => {
    expect(readPushChannelState(makeInstance({ 'management-server-port': 'abc' })).port).toBe(0);
  });
});

// 面板没有开关：用户要的是「状态变化及时到达」这个结果，MSMP 只是实现 ⇒ 启动前自动配好。
// 版本不够不写（往用户文件里塞无用键没有收益），其余情况一律补成「开着且能启动」。
describe('ensureMsmpConfigured：启动前自动配置', () => {
  it('键缺失且版本支持 → 一次写三项（自洽组合）', () => {
    const inst = makeInstance({}, { mcVersion: '26.3' });
    const r = ensureMsmpConfigured(inst);

    expect(inst.saveProperties).toHaveBeenCalledTimes(1);
    const written = inst.saveProperties.mock.calls[0][0];
    expect(Object.keys(written).sort()).toEqual([
      'management-server-enabled',
      'management-server-secret',
      'management-server-tls-enabled',
    ]);
    expect(written['management-server-enabled']).toBe('true');
    expect(written['management-server-tls-enabled']).toBe('false');
    expect(isValidMsmpSecret(written['management-server-secret'])).toBe(true);
    expect(r.enabled).toBe(true);
  });

  it('已开启且配置自洽 → 幂等跳过，不重写文件', () => {
    const inst = makeInstance({
      'management-server-enabled': 'true',
      'management-server-secret': generateMsmpSecret(),
      'management-server-tls-enabled': 'false',
    });
    expect(ensureMsmpConfigured(inst)).toBeNull();
    expect(inst.saveProperties).not.toHaveBeenCalled();
  });

  it('enabled=false（MC 首启默认值或手改）→ 仍改回开启：面板没有关闭入口，留着无法恢复', () => {
    const inst = makeInstance({
      'management-server-enabled': 'false',
      'management-server-secret': generateMsmpSecret(),
      'management-server-tls-enabled': 'false',
    });
    const r = ensureMsmpConfigured(inst);

    expect(inst.saveProperties).toHaveBeenCalledTimes(1);
    expect(inst.saveProperties.mock.calls[0][0]).toEqual({
      'management-server-enabled': 'true',
      'management-server-tls-enabled': 'false',
    });
    expect(r.enabled).toBe(true);
  });

  it('版本低于最低要求 → 不写（那两项对老版本没有意义）', () => {
    const inst = makeInstance({}, { mcVersion: '1.21.4' });
    expect(ensureMsmpConfigured(inst)).toBeNull();
    expect(inst.saveProperties).not.toHaveBeenCalled();
  });

  it('版本未知 → 不写（宁可不配置，也不塞无用键）', () => {
    const inst = makeInstance({}, { mcVersion: null });
    expect(ensureMsmpConfigured(inst)).toBeNull();
    expect(inst.saveProperties).not.toHaveBeenCalled();
  });

  it('恰好等于最低版本 → 写（边界含等号）', () => {
    const inst = makeInstance({}, { mcVersion: '1.21.9' });
    expect(ensureMsmpConfigured(inst)?.enabled).toBe(true);
  });

  it('已有合法 secret 时复用（不轮换——轮换会打断用户已有的 MSMP 客户端）', () => {
    const existing = 'b'.repeat(40);
    const inst = makeInstance({
      'management-server-enabled': 'false',
      'management-server-secret': existing,
    });
    const r = ensureMsmpConfigured(inst);

    expect(inst.saveProperties.mock.calls[0][0]['management-server-secret']).toBeUndefined();
    expect(inst.properties['management-server-secret']).toBe(existing);
    expect(r.secretGenerated).toBe(false);
  });

  it('已有坏 secret（39 位）时替换为合法值', () => {
    const inst = makeInstance({
      'management-server-enabled': 'true',
      'management-server-secret': 'c'.repeat(39),
      'management-server-tls-enabled': 'false',
    });
    const r = ensureMsmpConfigured(inst);

    expect(
      isValidMsmpSecret(inst.saveProperties.mock.calls[0][0]['management-server-secret']),
    ).toBe(true);
    expect(r.secretGenerated).toBe(true);
  });

  it('enabled=true + TLS 开（键缺失即默认开）+ 无 keystore ⇒ 关 TLS 并补 secret', () => {
    const inst = makeInstance({ 'management-server-enabled': 'true' });
    const r = ensureMsmpConfigured(inst);

    expect(inst.saveProperties).toHaveBeenCalledTimes(1);
    const written = inst.saveProperties.mock.calls[0][0];
    expect(written['management-server-tls-enabled']).toBe('false');
    expect(isValidMsmpSecret(written['management-server-secret'])).toBe(true);
    expect(written['management-server-enabled']).toBe('true');
    expect(r.enabled).toBe(true);
  });

  it('enabled=true + TLS 开但**配了 keystore** ⇒ 尊重用户的 TLS，一个字都不动', () => {
    const inst = makeInstance({
      'management-server-enabled': 'true',
      'management-server-secret': generateMsmpSecret(),
      'management-server-tls-enabled': 'true',
      'management-server-tls-keystore': '/path/to/keystore.jks',
    });
    expect(ensureMsmpConfigured(inst)).toBeNull();
    expect(inst.saveProperties).not.toHaveBeenCalled();
  });

  it('绝不写 host / allowed-origins / port：用户设置原样保留', () => {
    const inst = makeInstance({
      'management-server-host': '0.0.0.0',
      'management-server-port': '25585',
    });
    ensureMsmpConfigured(inst);

    const written = inst.saveProperties.mock.calls[0][0];
    expect(written).not.toHaveProperty('management-server-host');
    expect(written).not.toHaveProperty('management-server-allowed-origins');
    expect(written).not.toHaveProperty('management-server-port');
    expect(inst.properties['management-server-host']).toBe('0.0.0.0');
    expect(inst.properties['management-server-port']).toBe('25585');
  });

  it('判断前重读磁盘：缓存说没有 key、磁盘已是 false ⇒ 以磁盘为准改回开启', () => {
    const inst = makeInstance({});
    reloadProperties.mockImplementationOnce((target) => {
      target.properties['management-server-enabled'] = 'false';
    });
    expect(ensureMsmpConfigured(inst)?.enabled).toBe(true);
    expect(inst.saveProperties.mock.calls[0][0]).toEqual({
      'management-server-enabled': 'true',
      'management-server-secret': expect.any(String),
      'management-server-tls-enabled': 'false',
    });
  });

  it('版本不支持 ⇒ 即便 enabled=true 也不修（那两项对老版本没有意义）', () => {
    const inst = makeInstance({ 'management-server-enabled': 'true' }, { mcVersion: '1.21.4' });
    expect(ensureMsmpConfigured(inst)).toBeNull();
    expect(inst.saveProperties).not.toHaveBeenCalled();
  });
});

// MC 侧的布尔读法是 Boolean.valueOf（大小写不敏感，javap 实证）⇒ 写 TRUE/True 时 MC 是开着的。
// 面板若按严格小写比较，会长期视为「未开启」并把用户的合法配置重写一遍。
describe('管理协议布尔值的大小写口径（与 MC 一致）', () => {
  it('readPushChannelState：enabled=TRUE / True 都算开启', () => {
    expect(
      readPushChannelState(makeInstance({ 'management-server-enabled': 'TRUE' })).enabled,
    ).toBe(true);
    expect(
      readPushChannelState(makeInstance({ 'management-server-enabled': 'True' })).enabled,
    ).toBe(true);
  });

  it('readPushChannelState：tls-enabled=FALSE 算关闭（键缺失才是默认 true）', () => {
    expect(
      readPushChannelState(makeInstance({ 'management-server-tls-enabled': 'FALSE' })).tlsEnabled,
    ).toBe(false);
    expect(readPushChannelState(makeInstance({})).tlsEnabled).toBe(true);
  });

  it('ensureMsmpConfigured：enabled=TRUE（MC 认它开着）且配置自洽 ⇒ 不再改', () => {
    const inst = makeInstance({
      'management-server-enabled': 'TRUE',
      'management-server-secret': generateMsmpSecret(),
      'management-server-tls-enabled': 'false',
    });
    expect(ensureMsmpConfigured(inst)).toBeNull();
    expect(inst.saveProperties).not.toHaveBeenCalled();
  });
});
