import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// ── 模块级共享状态与桩对象 ─────────────────────────────────────
// 全部依赖在下方 vi.mock 为桩：避免 import index.js 时产生真实副作用
// （真实数据库初始化 / 端口监听 / MC 子进程等）。
// 注意：vi.mock 的路径相对于本测试文件，因此源码模块需用 ../ 前缀。
/** 配置桩用的临时根目录：惰性创建（vi.mock 工厂在被测模块首次导入时才执行） */
function mockCfgRoot() {
  if (!h.tmpDir) {
    /* 被测模块的日志在用例结束后仍会往这里写（定时器还活着），删了会被重建 ⇒ 用唯一目录，
       并在开跑前收掉自己 10 分钟前的旧目录，避免逐次运行在 /tmp 里堆积 */
    const root = os.tmpdir();
    const now = Date.now();
    for (const name of fs.readdirSync(root)) {
      if (!name.startsWith('mc-cfg-security-') || name === 'mc-cfg-security-') continue;
      const full = path.join(root, name);
      try {
        if (now - fs.statSync(full).mtimeMs > 10 * 60_000)
          fs.rmSync(full, { recursive: true, force: true });
      } catch {
        /* 并发运行中的目录可能刚被清掉：忽略 */
      }
    }
    h.tmpDir = fs.mkdtempSync(path.join(root, 'mc-cfg-security-'));
  }
  return h.tmpDir;
}
const h = vi.hoisted(() => {
  const appUse = vi.fn();
  const app = { use: appUse, set: vi.fn(), get: vi.fn() };
  const serverOn = vi.fn();
  const server = {
    listen: vi.fn((port, host, cb) => typeof cb === 'function' && cb()),
    on: serverOn,
    close: vi.fn((cb) => typeof cb === 'function' && cb()),
  };
  // SHA-256('mock-strong-key-0123456789abcdef') 预计算
  return {
    apiKeyHash: '98f5a7bec05d6145e649c6edd8f8d27f380d0da515a86ab4f77c5f0f50b56bf6',
    app,
    server,
    serverOn,
    appUse,
    // helmet 需要读调用参数（CSP 指令）：具名 spy 暴露给用例
    helmet: vi.fn(() => 'helmet-middleware'),
    wsOpts: null,
    tmpDir: null,
  };
});

afterAll(() => {
  if (h.tmpDir) fs.rmSync(h.tmpDir, { recursive: true, force: true });
});

vi.mock('express', () => ({
  default: Object.assign(() => h.app, {
    json: vi.fn(() => 'express-json-middleware'),
    urlencoded: vi.fn(() => 'express-urlencoded-middleware'),
  }),
}));
vi.mock('http', () => ({ default: { createServer: () => h.server } }));
vi.mock('ws', () => ({
  WebSocketServer: class {
    constructor(options) {
      h.wsOpts = options;
    }
    // 停机路径会调 close：桩缺它会让 shutdown 抛错，把用例失败伪装成「关闭失败」
    close(cb) {
      if (typeof cb === 'function') cb();
    }
    handleUpgrade() {}
    emit() {}
    on() {}
  },
}));
vi.mock('../src/config.js', () => ({
  default: {
    get apiKeyHash() {
      return h.apiKeyHash;
    },
    // 启动播种会回填内存哈希（config 在生产里是普通对象，桩必须可写）
    set apiKeyHash(value) {
      h.apiKeyHash = value;
    },
    host: '127.0.0.1',
    setupToken: '',
    port: 1,
    /* 桩进临时目录（绝对路径）：相对伪路径（mock:/data）会被被测代码当成真实目录建出来，
       每跑一次测试就在包内落一个 mock: 目录（日志与备份累计到上百 MB） */
    get serversDir() {
      return path.join(mockCfgRoot(), 'servers');
    },
    get dataDir() {
      return path.join(mockCfgRoot(), 'data');
    },
    // .env 写回目标（启动播种用）：同样进临时目录，防止用例写到仓库 .env
    get envFilePath() {
      return path.join(mockCfgRoot(), '.env');
    },
    get backupsDir() {
      return path.join(mockCfgRoot(), 'backups');
    },
    get publicDir() {
      return path.join(mockCfgRoot(), 'public');
    },
    logLevel: 'info',
    rateLimit: { windowMs: 60000, max: 100 },
    // TLS 关闭：本文件断言的是明文链路的中间件装配顺序，开 TLS 会让
    // https.createServer 与 mux 进来，被测结构就不是这里要验的那个了
    tls: { enabled: false },
  },
}));
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: 'auth-middleware',
  authenticateWebSocket: vi.fn(),
}));
vi.mock('../src/middleware/rate_limit.js', () => ({
  rateLimit: vi.fn(() => 'rateLimit-middleware'),
  apiKeyRateLimit: vi.fn(() => 'apiKeyRateLimit-middleware'),
}));
vi.mock('../src/middleware/error_handler.js', () => ({
  errorHandler: 'error-handler',
}));
vi.mock('../src/middleware/cors.js', () => ({ default: vi.fn() }));
vi.mock('helmet', () => ({ default: h.helmet }));
vi.mock('../src/routes/index.js', () => ({ setupRoutes: vi.fn() }));
vi.mock('../src/services/mc_server.js', () => ({
  MCServerManager: class {
    stopAll = vi.fn(async () => {});
    on = vi.fn();
  },
}));
vi.mock('../src/services/task_scheduler.js', () => ({
  TaskScheduler: class {
    start = vi.fn();
    stop = vi.fn();
  },
}));
vi.mock('../src/websocket.js', () => ({
  // index.js 会消费返回值里的 startSystemStatsBroadcast（系统统计推送的接线点）：
  // 桩必须给出该函数及其 stop 句柄，否则启动代码在测试里直接抛错
  flushNotificationEvents: vi.fn(),
  setupWebSocket: vi.fn(() => ({ startSystemStatsBroadcast: vi.fn(() => vi.fn()) })),
}));
vi.mock('../src/services/webhook.service.js', () => ({ setupWebhookDispatch: vi.fn() }));
vi.mock('../src/db/index.js', () => ({
  initDatabase: vi.fn(),
  AdminAccountModel: { isConfigured: vi.fn(() => true) },
}));
// 启动播种的凭据写盘：本文件绝不触碰真实 .env（生成/写回都让桩可观测）
vi.mock('../src/utils/credentials.js', () => ({
  // 播种是「生成 + 写回」的单一入口（真实实现见 utils/credentials.js）：
  // 本文件只验证启动流程的处置（用返回值回填内存、失败即退出），
  // 生成/写回本身由 credentials.test.js 在真实文件系统上覆盖
  bootstrapApiKey: vi.fn(() => ({
    apiKey: 'mcck-mock-00000000-00000000-00000000',
    hash: 'a'.repeat(64),
  })),
  isPublicBind: vi.fn(() => false),
}));

// 满足哈希格式的 mock Hash（64 位 hex）
// SHA-256('mock-strong-key-0123456789abcdef') 预计算
const VALID_HASH = '98f5a7bec05d6145e649c6edd8f8d27f380d0da515a86ab4f77c5f0f50b56bf6';

import { bootstrapApiKey, isPublicBind } from '../src/utils/credentials.js';
import { AdminAccountModel } from '../src/db/index.js';

// 重新 import index.js 前复位：模块注册表 / use 记录
function resetAndImport() {
  vi.resetModules();
  h.appUse.mockClear();
  return import('../src/index.js');
}

describe('WebSocketServer maxPayload 与路径守卫', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('NODE_ENV', 'development');
    h.apiKeyHash = VALID_HASH;
  });

  it('WebSocketServer 构造应设置 maxPayload 为 1MB', async () => {
    await resetAndImport();
    expect(h.wsOpts).not.toBeNull();
    expect(h.wsOpts.maxPayload).toBe(1024 * 1024);
  });

  // 同一端口要同时接明文与 TLS，两个 server 都要能升级 WS，故 wss 走 noServer
  // 模式自行 handleUpgrade——此时路径不再由 wss 的 path 选项把关，必须由
  // upgrade 处理器自己做，否则任意路径都能建立 WS 连接
  it('WS 路径守卫挂在 server 的 upgrade 事件上（noServer 模式下 wss 不再自行按路径拒绝）', async () => {
    await resetAndImport();
    const upgradeCalls = h.serverOn.mock.calls.filter(([event]) => event === 'upgrade');
    expect(upgradeCalls).toHaveLength(1);
    expect(typeof upgradeCalls[0][1]).toBe('function');
  });
});

describe('限流中间件挂载顺序', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('NODE_ENV', 'development');
    h.apiKeyHash = VALID_HASH;
  });

  it('rateLimit 应先于 authMiddleware，apiKeyRateLimit 应在 authMiddleware 之后', async () => {
    await resetAndImport();
    const mounted = h.appUse.mock.calls.map(([p, mw]) => ({ path: p, mw }));
    const idxRate = mounted.findIndex((m) => m.mw === 'rateLimit-middleware');
    const idxAuth = mounted.findIndex((m) => m.mw === 'auth-middleware');
    const idxApiKey = mounted.findIndex((m) => m.mw === 'apiKeyRateLimit-middleware');

    // 三个中间件都必须已挂载，且挂在 /api/ 路径下
    expect(idxRate).toBeGreaterThanOrEqual(0);
    expect(idxAuth).toBeGreaterThanOrEqual(0);
    expect(idxApiKey).toBeGreaterThanOrEqual(0);
    expect(mounted[idxRate].path).toBe('/api/');
    expect(mounted[idxApiKey].path).toBe('/api/');

    // 关键顺序：IP 全局限流 → 认证 → 按 key 限流
    expect(idxAuth).toBeGreaterThan(idxRate);
    expect(idxApiKey).toBeGreaterThan(idxAuth);
  });
});

describe('同源部署的预检响应', () => {
  it('外部来源不获跨域授权，普通请求继续进入后续中间件', async () => {
    const { cors } = await vi.importActual('../src/middleware/cors.js');
    const middleware = cors({ origin: () => true, credentials: true });
    const res = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), end: vi.fn() };
    const next = vi.fn();
    for (const method of ['OPTIONS', 'GET'])
      middleware({ method, headers: { origin: 'https://example.org' } }, res, next);
    expect(
      res.setHeader.mock.calls.filter(([name]) =>
        ['Access-Control-Allow-Origin', 'Access-Control-Allow-Credentials'].includes(name),
      ),
    ).toEqual([]);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('安全响应头中间件（helmet）', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('NODE_ENV', 'development');
    h.apiKeyHash = VALID_HASH;
  });

  it('helmet 中间件应挂在根路径且先于 body 解析器', async () => {
    await resetAndImport();
    // 归一化：app.use(fn) 单参调用视为无路径中间件
    const mounted = h.appUse.mock.calls.map(([p, mw]) =>
      mw === undefined ? { path: undefined, mw: p } : { path: p, mw },
    );
    const idxHelmet = mounted.findIndex((m) => m.mw === 'helmet-middleware');
    const idxJson = mounted.findIndex((m) => m.mw === 'express-json-middleware');

    expect(idxHelmet).toBeGreaterThanOrEqual(0);
    expect(mounted[idxHelmet].path).toBeUndefined();
    expect(idxJson).toBeGreaterThan(idxHelmet);
  });

  /* CSP 的 script-src 只放行 'self' ⇒ 前端 index.html 里的**任何内联脚本都不会执行**
     （本地 vite 与 e2e 都不带 CSP，这类失效在测试里完全看不见）。
     判据放在服务端这边：三处必须同时成立才算一致——① CSP 的所有 script 指令都没有
     放开内联；② 前端 HTML 里没有无 src 的 <script>；③ 首帧外链脚本确实存在且被引用。 */
  it("CSP 只放行 script-src 'self'，前端无内联脚本且首帧脚本被引用", async () => {
    await resetAndImport();
    const directives = vi.mocked(h.helmet).mock.calls.at(-1)?.[0]
      ?.contentSecurityPolicy?.directives;
    // script-src-elem / script-src-attr 会覆盖 script-src 的同类校验：
    // 只查 script-src 会漏掉「另开一条指令放开内联」的放宽方式
    for (const key of ['scriptSrc', 'scriptSrcElem', 'scriptSrcAttr']) {
      const value = directives?.[key];
      if (value === undefined) continue; // 未声明时按 CSP 回落到 script-src
      expect(value, `${key} 不得放开内联/求值`).not.toContain("'unsafe-inline'");
      expect(value, `${key} 不得放开内联/求值`).not.toContain("'unsafe-eval'");
    }
    expect(directives?.scriptSrc).toEqual(["'self'"]);

    const webRoot = path.join(import.meta.dirname, '..', '..', 'web');
    const html = fs
      .readFileSync(path.join(webRoot, 'index.html'), 'utf-8')
      .replace(/<!--[\s\S]*?-->/g, ''); // 注释里的示例脚本不会执行
    // 无 src 的 <script>（含自闭合写法、大写标签、src = 带空格）＝内联脚本
    const inlineScripts = html.match(/<script(?![^>]*\bsrc\s*=)[^>]*>/gi) ?? [];
    expect(inlineScripts).toEqual([]);
    // 首帧脚本被删或改名时 CSP 仍合法，暗闪回归没有别处可拦
    expect(fs.existsSync(path.join(webRoot, 'public', 'theme-init.js'))).toBe(true);
    expect(html).toMatch(/<script[^>]*\bsrc=["']\/theme-init\.js["']/i);
  });
});

describe('API Key Hash 启动校验', () => {
  describe('公网监听的 SETUP_TOKEN 提示（附带）', () => {
    // 直接拦 stderr 落点（logger.warn 的出口）：vitest 的 resetModules 会让 logger 模块
    // 重新实例化，spy 旧实例收不到新实例的调用
    let warnSpy;
    const warnText = () =>
      warnSpy.mock.calls.map((c) => String(c[0])).join(String.fromCharCode(92) + 'n');

    beforeAll(() => {
      warnSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });
    afterAll(() => {
      warnSpy.mockRestore();
    });
    beforeEach(() => {
      warnSpy.mockClear();
      h.apiKeyHash = VALID_HASH;
      isPublicBind.mockReturnValue(true);
      AdminAccountModel.isConfigured.mockReturnValue(false);
      vi.stubEnv('NODE_ENV', 'development');
    });

    it('对外可达 + 尚未设密 + 未配置 token → 打告警（含修法）', async () => {
      await resetAndImport();
      const text = warnText();
      expect(text).toContain('对外可达');
      expect(text).toContain('SETUP_TOKEN');
      // 告警必须给出可执行修法（不是只报风险）
      expect(text).toContain('openssl rand -hex 32');
    });

    it('已设密 → 不打告警（setup 端点已不可达，没有抢注窗口）', async () => {
      AdminAccountModel.isConfigured.mockReturnValue(true);
      await resetAndImport();
      expect(warnText()).not.toContain('对外可达');
    });

    it('已配置 SETUP_TOKEN → 不打告警', async () => {
      const cfg = (await import('../src/config.js')).default;
      cfg.setupToken = 'configured-token';
      try {
        await resetAndImport();
        expect(warnText()).not.toContain('对外可达');
      } finally {
        cfg.setupToken = '';
      }
    });

    it('仅本机监听 → 不打告警（本机/可信网络部署的既有便利不被打扰）', async () => {
      isPublicBind.mockReturnValue(false);
      await resetAndImport();
      expect(warnText()).not.toContain('对外可达');
    });
  });

  describe('启动时哈希存在性校验', () => {
    let exitSpy;

    beforeAll(() => {
      exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
    });

    afterAll(() => {
      exitSpy.mockRestore();
      vi.unstubAllEnvs();
    });

    beforeEach(() => {
      exitSpy.mockClear();
      vi.unstubAllEnvs();
    });

    it('无 API Key Hash：服务端签发并写回 .env，不退出', async () => {
      h.apiKeyHash = '';
      bootstrapApiKey.mockClear();
      await resetAndImport();

      // 播种入口收到 .env 路径（写回目标由 config 决定，不写死仓库路径）
      expect(bootstrapApiKey).toHaveBeenCalledTimes(1);
      expect(String(bootstrapApiKey.mock.calls[0][0]).endsWith('.env')).toBe(true);
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('无 API Key Hash 且写回失败：横幅报错 + exit(1)（不留「每次重启换一把」的临时凭据）', async () => {
      h.apiKeyHash = '';
      bootstrapApiKey.mockImplementationOnce(() => {
        throw new Error('EACCES');
      });
      await resetAndImport();
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('有 API Key Hash 不退出', async () => {
      h.apiKeyHash = VALID_HASH;
      await resetAndImport();
      expect(exitSpy).not.toHaveBeenCalled();
    });
  });
});

describe('端口占用错误处理（EADDRINUSE）', () => {
  let exitSpy;
  let errorSpy;

  beforeAll(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
    errorSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true); // logger.error 走 stderr
  });

  afterAll(() => {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    exitSpy.mockClear();
    errorSpy.mockClear();
    h.serverOn.mockClear();
    vi.unstubAllEnvs();
    vi.stubEnv('NODE_ENV', 'development');
    h.apiKeyHash = VALID_HASH;
  });

  it('server.listen 前应注册 error 事件监听', async () => {
    await resetAndImport();
    expect(h.serverOn).toHaveBeenCalledWith('error', expect.any(Function));
  });

  it('EADDRINUSE 错误应输出友好提示并以 exit code 1 退出', async () => {
    await resetAndImport();
    const errorHandler = h.serverOn.mock.calls.find(([event]) => event === 'error')?.[1];
    expect(errorHandler).toBeDefined();

    const err = new Error('port in use');
    err.code = 'EADDRINUSE';
    errorHandler(err);

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('端口'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('.env'));
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('非 EADDRINUSE 错误应抛出（不吞掉）', async () => {
    await resetAndImport();
    const errorHandler = h.serverOn.mock.calls.find(([event]) => event === 'error')?.[1];
    expect(errorHandler).toBeDefined();

    const err = new Error('something else');
    expect(() => errorHandler(err)).toThrow('something else');
    expect(exitSpy).not.toHaveBeenCalled();
  });
});
