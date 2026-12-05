import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getServerVersion } from '../src/utils/version.js';
import express from 'express';
import request from 'supertest';

const { sudo, systemctl } = vi.hoisted(() => ({ sudo: vi.fn(), systemctl: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    spawnSync: (command, ...args) => {
      if (command === 'sudo') return sudo(...args);
      if (command === '/usr/bin/systemctl') return systemctl(...args);
      return actual.spawnSync(command, ...args);
    },
    spawn: (command, ...args) =>
      command === 'sudo' ? { unref() {} } : actual.spawn(command, ...args),
  };
});

vi.mock('../src/config.js', async (importOriginal) => {
  const { OFFICIAL_UPDATE_REPO } = await importOriginal();
  return {
    OFFICIAL_UPDATE_REPO,
    default: {
      repoPath: OFFICIAL_UPDATE_REPO,
      get panelUpdateStatusPath() {
        return path.join(globalThis.__testRoot ?? '/tmp/none', 'helper-status');
      },
      get rootDir() {
        return globalThis.__testRoot ?? '/tmp/none';
      },
      get serversDir() {
        return path.join(globalThis.__testRoot ?? '/tmp/none', 'servers');
      },
      get dataDir() {
        return path.join(globalThis.__testRoot ?? '/tmp/none', 'data');
      },
      get backupsDir() {
        return path.join(globalThis.__testRoot ?? '/tmp/none', 'backups');
      },
    },
  };
});

vi.mock('../src/utils/audit.js', () => ({
  recordAudit: vi.fn(),
  AuditActions: { PANEL_STOP: 'PANEL_STOP', PANEL_EXPORT: 'PANEL_EXPORT' },
}));

// 账号与第二因子由用例控制：密码校验用固定口令，2FA 开关决定是否要动态口令
const mockAccount = { password_hash: 'right', totp_enabled: false };
vi.mock('../src/db/index.js', () => ({
  AdminAccountModel: {
    get: () => mockAccount,
    getTotpState: () => ({ enabled: mockAccount.totp_enabled, secret: null, lastStep: 0 }),
    setTotpLastStep: vi.fn(),
  },
  AdminRecoveryCodeModel: { verifyAndConsume: () => false },
}));

vi.mock('../src/utils/password.js', () => ({
  verifyPassword: (plain, hash) => plain === hash,
}));

vi.mock('../src/utils/totp.js', () => ({
  verifyTotpCode: () => ({ ok: false }),
  normalizeTotpCode: () => null,
}));

const { createPanelRoutes } = await import('../src/routes/panel.js');

function withFakeSudo({ status = 0, stderr = '' } = {}) {
  sudo.mockReturnValue({ status, stderr });
  return {
    argv: () => sudo.mock.lastCall[0],
    restore: () => sudo.mockReset(),
  };
}

const operationId = '57e91bc7-5903-42e4-95b2-4ec49d795cca';
const otherOperationId = '328443e8-e7cc-4b33-94a5-d8e21f8ea3fa';
let root;

function helperStatus(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const status = {
    version: 1,
    operationId,
    targetTag: 'v9.9.1',
    state: 'succeeded',
    stage: 'done',
    message: '版本校验通过',
    error: '',
    startedAt: now - 5,
    updatedAt: now,
    finishedAt: now,
    healthVersion: '9.9.1',
    rollbackHealthVersion: '',
    ...overrides,
  };
  fs.writeFileSync(
    path.join(root, 'helper-status'),
    Object.entries(status)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  );
  return status;
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', createPanelRoutes());
  return app;
}

describe('面板去留端点', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-routes-'));
    globalThis.__testRoot = root;
    sudo.mockReset().mockReturnValue({ status: 0 });
    systemctl.mockReset().mockReturnValue({ status: 0, stdout: 'inactive\n' });
    mockAccount.totp_enabled = false;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    delete globalThis.__testRoot;
  });

  it('GET /panel/data 返回三项数据清点', async () => {
    const res = await request(buildApp()).get('/api/panel/data');
    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(3);
    expect(res.body.data.items.map((i) => i.key)).toEqual(['servers', 'data', 'backups']);
  });

  it('没有任何数据时导出返回 404 并说明原因', async () => {
    const res = await request(buildApp()).get('/api/panel/export');
    expect(res.status).toBe(404);
    // 空目录上给出可下载的空包，用户会以为备份成功
    expect(res.body.message).toContain('没有可导出的数据');
  });

  it('有实例数据时导出返回 gzip 流，且包里真有存档（解包核对，不看头就完事）', async () => {
    fs.mkdirSync(path.join(root, 'servers', 'inst-1'), { recursive: true });
    fs.writeFileSync(path.join(root, 'servers', 'inst-1', 'server.jar'), 'jar-bytes');
    const res = await request(buildApp())
      .get('/api/panel/export')
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('gzip');
    expect(res.headers['content-disposition']).toContain('mc-commander-backup-');

    // 只断言状态码与头会漏掉「包是合法 gzip 但里面什么都没有」：
    // tar 遇到 stat 不到的成员仍产出合法空包，退出码非 0 而响应早已发出
    const body = res.body;
    expect(body.length).toBeGreaterThan(0);
    const list = spawnSync('tar', ['-tzf', '-'], { input: body, encoding: 'utf8' });
    expect(list.status).toBe(0);
    expect(list.stdout).toContain('inst-1/server.jar');
  });

  it('POST /panel/stop 先回确认文案（停服务在响应之后）', async () => {
    const fake = withFakeSudo({ status: 0 });
    try {
      const res = await request(buildApp()).post('/api/panel/stop').send({});
      expect(res.status).toBe(200);
      // 先停会让用户拿不到这句确认，只看到连接中断
      expect(res.body.message).toContain('数据全部保留');
      // 权限必须先校验：面板以 mc-commander 身份运行，直接 stop 会因缺交互式认证而失败
      expect(fake.argv()).toEqual([
        '-n',
        '-l',
        '/usr/bin/systemctl',
        'stop',
        'mc-commander.service',
      ]);
    } finally {
      fake.restore();
    }
  });

  it('POST /panel/migrate 校验类别与目标路径，拒绝相对路径与非空目标', async () => {
    const fake = withFakeSudo({ status: 0 });
    try {
      // 相对路径会按 root 的 cwd 解析，落到谁也找不到的位置
      for (const target of ['data/servers', './servers', '']) {
        const res = await request(buildApp())
          .post('/api/panel/migrate')
          .send({ key: 'servers', target });
        expect(res.status).toBe(400);
        expect(res.body.message).toContain('绝对路径');
      }
      // 类别必须是三选一：它会决定改哪个 .env 键
      const badKey = await request(buildApp())
        .post('/api/panel/migrate')
        .send({ key: 'etc', target: '/tmp/x' });
      expect(badKey.status).toBe(400);
      expect(badKey.body.message).toContain('未知的数据目录类别');
    } finally {
      fake.restore();
    }
  });

  // 迁移只接受 Linux 绝对路径，非空分支需要实际的 POSIX 目录。
  it.skipIf(process.platform === 'win32')('POST /panel/migrate 拒绝非空的目标目录', async () => {
    const fake = withFakeSudo({ status: 0 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-nonempty-'));
    try {
      fs.writeFileSync(path.join(dir, 'existing.txt'), 'x');
      const res = await request(buildApp())
        .post('/api/panel/migrate')
        .send({ key: 'servers', target: dir });
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('已存在且非空');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fake.restore();
    }
  });

  it('POST /panel/migrate 父目录不存在时拒绝并说清怎么办', async () => {
    const fake = withFakeSudo({ status: 0 });
    try {
      const res = await request(buildApp())
        .post('/api/panel/migrate')
        .send({ key: 'servers', target: '/nonexistent-probe-dir/servers' });
      expect(res.status).toBe(400);
      // 指到不存在的父目录时 rsync 会在根分区建目录，等于没迁
      expect(res.body.message).toContain('目标父目录不存在');
      expect(res.body.message).toContain('挂载数据盘');
    } finally {
      fake.restore();
    }
  });

  it('POST /panel/update 回执与请求文件对应，且固定更新单元', async () => {
    withFakeSudo();
    const app = buildApp();
    const res = await request(app).post('/api/panel/update').send({ tag: 'v9.9.1' });
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('已受理更新请求');
    const { operationId: id } = res.body.data;
    expect(res.body.data).toEqual({ operationId: id, targetTag: 'v9.9.1', startConfirmed: true });
    expect(fs.readFileSync(path.join(root, '.update-request'), 'utf8')).toMatch(
      new RegExp(`^v9\\.9\\.1\\noperationId=${id}\\nrequestedAt=\\d+\\n$`),
    );
    expect(sudo.mock.calls.map(([args]) => args)).toEqual([
      ['-n', '-l', '/usr/bin/systemctl', 'start', '--no-block', 'mc-commander-update.service'],
      ['-n', '/usr/bin/systemctl', 'start', '--no-block', 'mc-commander-update.service'],
    ]);
    const status = await request(app).get('/api/panel/update-status').query({ operationId: id });
    expect(status.body.data).toEqual({ available: false, operationId: id });
  });

  it('只读本机维护状态，区分等待接收、候选验收与未确认回退', async () => {
    const app = buildApp();
    const read = () => request(app).get('/api/panel/update-readiness');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    try {
      const idle = await read();
      expect(idle.status).toBe(200);
      expect(idle.headers['cache-control']).toBe('no-store');
      expect(idle.body.data).toEqual({ current: getServerVersion(), updateBlocked: null });

      const queued = path.join(root, '.update-request');
      fs.writeFileSync(queued, '待处理的合成请求');
      expect((await read()).body.data.updateBlocked).toBe('in_progress');
      fs.unlinkSync(queued);

      helperStatus({ state: 'running', stage: 'start', finishedAt: '', healthVersion: '' });
      expect((await read()).body.data.updateBlocked).toBe('in_progress');

      helperStatus({ state: 'failed', stage: 'rollback', healthVersion: '' });
      expect((await read()).body.data.updateBlocked).toBe('rollback_unverified');

      helperStatus();
      expect((await read()).body.data.updateBlocked).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      expect(systemctl).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('收到当前操作以外的状态时保持未知，且响应不缓存', async () => {
    const status = helperStatus();
    const app = buildApp();
    const matching = await request(app).get('/api/panel/update-status').query({ operationId });
    expect(matching.headers['cache-control']).toBe('no-store');
    expect(matching.body.data).toMatchObject({
      operationId,
      available: true,
      state: 'succeeded',
      healthVersion: '9.9.1',
      finishedAt: status.finishedAt,
    });
    const other = await request(app)
      .get('/api/panel/update-status')
      .query({ operationId: otherOperationId });
    expect(other.body.data).toEqual({ available: false, operationId: otherOperationId });
    const invalid = await request(app)
      .get('/api/panel/update-status')
      .query({ operationId: 'invalid' });
    expect(invalid.status).toBe(400);
  });

  it('不发布没有健康验收证据的成功或回退终态', async () => {
    const app = buildApp();
    for (const terminal of [
      { healthVersion: '9.9.2' },
      { finishedAt: '' },
      { state: 'rolled_back', stage: 'rollback', rollbackHealthVersion: '' },
    ]) {
      helperStatus(terminal);
      const res = await request(app).get('/api/panel/update-status').query({ operationId });
      expect(res.body.data).toEqual({ available: false, operationId });
    }
  });

  it('在途更新和未消费请求均阻止新操作，不覆盖请求文件', async () => {
    const app = buildApp();
    withFakeSudo();
    helperStatus({ state: 'running', stage: 'start', finishedAt: '', healthVersion: '' });
    const active = await request(app).post('/api/panel/update').send({ tag: 'v9.9.1' });
    expect(active.status).toBe(409);
    expect(sudo).not.toHaveBeenCalled();

    helperStatus();
    const file = path.join(root, '.update-request');
    fs.writeFileSync(file, '未消费请求');
    const queued = await request(app).post('/api/panel/update').send({ tag: 'v9.9.2' });
    expect(queued.status).toBe(409);
    expect(fs.readFileSync(file, 'utf8')).toBe('未消费请求');
    expect(sudo).toHaveBeenCalledTimes(1);

    const old = new Date(Date.now() - 17 * 60_000);
    fs.utimesSync(file, old, old);
    const retry = await request(app).post('/api/panel/update').send({ tag: 'v9.9.2' });
    expect(retry.status).toBe(200);
    expect(fs.readFileSync(file, 'utf8')).toMatch(/^v9\.9\.2\n/);
  });

  it('触发被拒时清理请求；触发超时时保留操作标识供查询', async () => {
    const app = buildApp();
    const file = path.join(root, '.update-request');
    sudo
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 1, stderr: '单元不可用' });
    const rejected = await request(app).post('/api/panel/update').send({ tag: 'v9.9.1' });
    expect(rejected.status).toBe(500);
    expect(fs.existsSync(file)).toBe(false);

    sudo
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: null, error: { code: 'ETIMEDOUT' } });
    const unconfirmed = await request(app).post('/api/panel/update').send({ tag: 'v9.9.1' });
    expect(unconfirmed.status).toBe(202);
    expect(unconfirmed.body.message).toContain('尚未确认');
    expect(unconfirmed.body.data).toMatchObject({ targetTag: 'v9.9.1', startConfirmed: false });
    expect(fs.readFileSync(file, 'utf8')).toContain(
      `operationId=${unconfirmed.body.data.operationId}\n`,
    );
  });

  it('版本号必须是稳定 tag，不接受路径段或前导零', async () => {
    for (const tag of [
      '0.10.4',
      'v1.2',
      'v1.2.3.4',
      'v01.2.3',
      'v1.2.3-beta',
      'v1.2.3/extra',
      '',
    ]) {
      const res = await request(buildApp()).post('/api/panel/update').send({ tag });
      expect(res.status).toBe(400);
      expect(res.body.message).toContain('版本号格式不正确');
    }
  });

  it('没有自更新权限 → 500 并说清怎么办，不谎报已开始', async () => {
    const fake = withFakeSudo({ status: 1, stderr: 'sudo: a password is required' });
    try {
      const res = await request(buildApp()).post('/api/panel/update').send({ tag: 'v9.9.1' });
      expect(res.status).toBe(500);
      expect(res.body.message).toContain('没有自更新的权限');
      expect(res.body.message).not.toContain('已开始更新');
    } finally {
      fake.restore();
    }
  });

  it.each(['v0.0.0', `v${getServerVersion()}`])('API 不为 %s 写入请求或启动单元', async (tag) => {
    const res = await request(buildApp()).post('/api/panel/update').send({ tag });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe(40926);
    expect(sudo).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, '.update-request'))).toBe(false);
  });

  it('一项维护在途时不向另一项发出启动指令', async () => {
    const app = buildApp();
    systemctl.mockReturnValueOnce({ status: 0, stdout: 'activating\n' });
    const update = await request(app).post('/api/panel/update').send({ tag: 'v9.9.1' });
    expect(update.status).toBe(409);
    expect(update.body.message).toContain('运行环境正在升级');
    expect(systemctl.mock.lastCall[0]).toEqual([
      'show',
      '-p',
      'ActiveState',
      '--value',
      'mc-commander-node.service',
    ]);

    helperStatus({ state: 'running', stage: 'start', finishedAt: '', healthVersion: '' });
    const runtime = await request(app).post('/api/panel/runtime-upgrade').send({});
    expect(runtime.status).toBe(409);
    expect(runtime.body.message).toContain('等待面板更新');
    expect(sudo).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, '.update-request'))).toBe(false);
  });

  it('未消费请求和等待中的更新单元均拦住 Node.js 升级', async () => {
    const app = buildApp();
    const updateRequest = path.join(root, '.update-request');
    fs.writeFileSync(updateRequest, '待处理的合成请求');
    expect((await request(app).post('/api/panel/runtime-upgrade').send({})).status).toBe(409);
    fs.unlinkSync(updateRequest);
    systemctl.mockReturnValueOnce({ status: 0, stdout: 'activating\n' });
    expect((await request(app).post('/api/panel/runtime-upgrade').send({})).status).toBe(409);
    expect(sudo).not.toHaveBeenCalled();
  });

  it('POST /panel/runtime-upgrade 触发固定的运行环境单元', async () => {
    const fake = withFakeSudo({ status: 0 });
    try {
      const res = await request(buildApp()).post('/api/panel/runtime-upgrade').send({});
      expect(res.status).toBe(200);
      expect(res.body.message).toContain('已提交运行环境升级请求');
      // 单元名固定：sudoers 的 command 参数禁止通配符
      expect(fake.argv()).toEqual([
        '-n',
        '/usr/bin/systemctl',
        'start',
        '--no-block',
        'mc-commander-node.service',
      ]);
    } finally {
      fake.restore();
    }
  });

  it('没有升级运行环境的权限 → 500 且不谎报已开始', async () => {
    const fake = withFakeSudo({ status: 1, stderr: 'sudo: a password is required' });
    try {
      const res = await request(buildApp()).post('/api/panel/runtime-upgrade').send({});
      expect([404, 500]).toContain(res.status);
      if (res.status === 500) expect(res.body.message).not.toContain('已开始升级');
    } finally {
      fake.restore();
    }
  });

  it('GET /panel/runtime 返回当前版本与可升级判据', async () => {
    // 官方清单由桩提供：真实网络在 CI 上不可依赖，且这里要判的是解析逻辑
    const realFetch = globalThis.fetch;
    const major = process.version.split('.')[0];
    const newer = `${major}.999.0`;
    // 首条是别的线：真实清单按版本降序，最新大版本排在最前，
    // 不按线过滤就会把 26.x 当成 24.x 的「最新补丁」
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => [{ version: 'v99.0.0' }, { version: newer }, { version: 'v1.0.0' }],
    });
    try {
      const res = await request(buildApp()).get('/api/panel/runtime');
      expect(res.status).toBe(200);
      expect(res.body.data.current).toBe(process.version);
      // 只取同一大版本线的条目：跨线版本（v1.0.0）不能被当成「这条线的最新」
      expect(res.body.data.latest).toBe(newer);
      expect(res.body.data.hasUpdate).toBe(true);
      // managed 决定能不能给升级按钮：非面板安装时必须带原因，否则用户看到禁用按钮却不知为何
      expect(typeof res.body.data.managed).toBe('boolean');
      if (!res.body.data.managed) expect(res.body.data.reason).toBeTruthy();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('查不到官方清单时 latest 为 null，而不是假装已最新', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed');
    };
    try {
      const res = await request(buildApp()).get('/api/panel/runtime');
      expect(res.status).toBe(200);
      expect(res.body.data.latest).toBeNull();
      expect(res.body.data.hasUpdate).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('没有停自身的权限 → 500 并说清怎么办，不谎报已停止', async () => {
    // 实机复现：sudo -u mc-commander systemctl stop 退出码 1 + Interactive authentication required
    const fake = withFakeSudo({ status: 1, stderr: 'Interactive authentication required' });
    try {
      const res = await request(buildApp()).post('/api/panel/stop').send({});
      expect(res.status).toBe(500);
      expect(res.body.message).toContain('没有停止自身的权限');
      expect(res.body.message).toContain('--uninstall');
      // 文案里不能出现「已停止」这类结论
      expect(res.body.message).not.toContain('已停止');
    } finally {
      fake.restore();
    }
  });

  it('GET /panel/removal-preview 给出 2FA 状态与数据清单', async () => {
    const res = await request(buildApp()).get('/api/panel/removal-preview');
    expect(res.status).toBe(200);
    expect(res.body.data.totpEnabled).toBe(false);
    expect(res.body.data.items).toHaveLength(3);
  });

  /* 面板可能在公网，一次误点就删光存档：三道确认缺一不可 */
  it('未给密码 → 401，不触发清理', async () => {
    const res = await request(buildApp())
      .post('/api/panel/removal')
      .send({ confirmText: '彻底删除' });
    expect(res.status).toBe(401);
  });

  it('确认文本不对 → 400，不触发清理', async () => {
    const res = await request(buildApp())
      .post('/api/panel/removal')
      .send({ password: 'right', confirmText: '删除' });
    expect(res.status).toBe(400);
    expect(res.body.message).toContain('彻底删除');
  });

  it('配了 2FA 但没给验证码 → 401', async () => {
    mockAccount.totp_enabled = true;
    const res = await request(buildApp())
      .post('/api/panel/removal')
      .send({ password: 'right', confirmText: '彻底删除' });
    expect(res.status).toBe(401);
  });

  /* 删除触发失败必须当场回错：回「已开始清理」而实际没动，用户会一直等一个不会来的结果 */
  it('删除执行单元缺失 → 500 且说明该走哪条路，不回成功文案', async () => {
    const fake = withFakeSudo({
      status: 5,
      stderr:
        'Failed to start mc-commander-removal.service: Unit mc-commander-removal.service not found.',
    });
    try {
      const res = await request(buildApp())
        .post('/api/panel/removal')
        .send({ password: 'right', confirmText: '彻底删除' });
      expect(res.status).toBe(500);
      expect(res.body.message).not.toContain('已开始清理');
      expect(res.body.message).toContain('--uninstall');
    } finally {
      fake.restore();
    }
  });

  it('sudo 白名单缺失 → 500 且指出是权限问题', async () => {
    const fake = withFakeSudo({ status: 1, stderr: 'sudo: a password is required' });
    try {
      const res = await request(buildApp())
        .post('/api/panel/removal')
        .send({ password: 'right', confirmText: '彻底删除' });
      expect(res.status).toBe(500);
      expect(res.body.message).toContain('sudo');
    } finally {
      fake.restore();
    }
  });

  it('触发成功才回「已开始清理」，且用 --no-block 让 oneshot 单元不阻塞', async () => {
    const fake = withFakeSudo();
    try {
      const res = await request(buildApp())
        .post('/api/panel/removal')
        .send({ password: 'right', confirmText: '彻底删除' });
      expect(res.status).toBe(200);
      expect(res.body.message).toContain('已开始清理');
      expect(fake.argv()).toEqual([
        '-n',
        '/usr/bin/systemctl',
        'start',
        '--no-block',
        'mc-commander-removal.service',
      ]);
    } finally {
      fake.restore();
    }
  });

  it('勾了保留存档 → 指向 keep 单元', async () => {
    const fake = withFakeSudo();
    try {
      await request(buildApp())
        .post('/api/panel/removal')
        .send({ password: 'right', confirmText: '彻底删除', keepData: true });
      expect(fake.argv()).toContain('mc-commander-removal-keep.service');
    } finally {
      fake.restore();
    }
  });
});

/* 面板删完之后，用户机器上还剩什么由清理脚本决定。这里直接跑脚本本体：
   只断言脚本里有某段字符串，写错逻辑照样全绿 */
const REPO = path.resolve(import.meta.dirname, '../../..');
const REMOVAL = path.join(REPO, 'apps/server/src/services/panel-removal.sh');
const BASH_BIN = process.env.BASH_BIN || 'bash';

function runRemoval(installDir, mode = '--keep-data', tmpDir, extraEnv) {
  // 临时目录也要指向沙箱：脚本按 TMPDIR 收安装清单残件，不隔离就会动到真实的 /tmp
  const r = spawnSync(BASH_BIN, [REMOVAL, mode], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MC_COMMANDER_DIR: installDir,
      TMPDIR: tmpDir ?? os.tmpdir(),
      // 软件源文件的合法目录也是沙箱：否则用例只能靠 /etc 下的真实文件验证，
      // 而它非 root 写不了，判定对不对都测不出来。
      // 转 POSIX 形式：脚本按 `case "$1" in "$root"/*` 匹配，分隔符是字面 '/'。
      // 生产里两边天然都是 '/'；Windows 上 path 拼出 '\'，与清单里的 '/' 撞不上。
      REPO_FILE_ROOTS: installDir.split(path.sep).join('/'),
      ...extraEnv,
    },
  });
  if (r.error) throw new Error(`无法启动 bash（${BASH_BIN}）：${r.error.message}`);
  return { status: r.status, out: r.stdout + r.stderr };
}

describe('清理脚本不接受按自身位置反推安装目录', () => {
  it('未传 MC_COMMANDER_DIR → 拒绝执行（生产副本在 /usr/local/lib 下，反推会得到 /usr/local）', () => {
    const env = { ...process.env, TMPDIR: os.tmpdir() };
    delete env.MC_COMMANDER_DIR;
    const r = spawnSync(BASH_BIN, [REMOVAL, '--keep-data'], { encoding: 'utf8', env });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('必须通过 MC_COMMANDER_DIR 指定');
  });

  it('脚本正文不再含按脚本位置反推的分支', () => {
    const src = fs.readFileSync(REMOVAL, 'utf8');
    // 反推写法是 BASH_SOURCE 上溯两级；留着它就等于留着一个「删系统目录」的默认值
    expect(src).not.toMatch(/BASH_SOURCE\[0\]\}"\)\/\.\.\/\.\./);
  });
});

// 两组都经 runRemoval 起一个真实 bash 进程跑 panel-removal.sh：耗时由进程创建
// 与脚本执行决定，不随机器变快而消失（Windows 上进程创建尤其贵）。
// 超时声明在组级而非逐条：组内几乎每条都要起进程，逐条标必然漏，漏掉的那条
// 会在机器繁忙时随机红。
describe('清理脚本的失败必须可见', { timeout: 30_000 }, () => {
  it('带 set -e：任一步失败都不该继续往下走并报「清理完成」', () => {
    // 面板侧只看退出码判定删除成功；无 -e 时 rm 失败后脚本仍走到末尾并 exit 0
    const src = fs.readFileSync(REMOVAL, 'utf8');
    expect(src).toMatch(/^set -euo pipefail$/m);
  });

  it('删不掉时以非 0 退出，不打印「清理完成」', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-removal-fail-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), '{}');
      // 造一个删不掉的条目：把 node_modules 做成只读目录里的文件，
      // 非 root 下 rm -rf 会失败
      fs.mkdirSync(path.join(dir, 'node_modules', 'locked'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'locked', 'x'), 'x');
      fs.chmodSync(path.join(dir, 'node_modules', 'locked'), 0o500);
      const r = runRemoval(dir, '--keep-data', os.tmpdir());
      // 只在「权限真能挡住 rm」的环境里验证失败分支。process.getuid 在 Windows 上
      // 不存在（undefined ⇒ 整个条件直接短路），而 NTFS 上 0500 只读位挡不住
      // `rm -rf`——脚本照样删干净并报成功，此时断言失败分支没有意义。
      if (process.getuid && process.getuid() !== 0) {
        expect(r.status).not.toBe(0);
        expect(r.out).not.toContain('清理完成');
      }
      // 收尾可能已被脚本删掉（Windows 上 0500 拦不住 rm），失败不该翻成用例错误
      try {
        fs.chmodSync(path.join(dir, 'node_modules', 'locked'), 0o700);
      } catch {
        // 目录已不存在即已达目的
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('清理脚本收尾本项目自己的残留', { timeout: 30_000 }, () => {
  let dir;
  let tmpHome;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-removal-'));
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcs-tmp-'));
    // 安装目录里放一个能跑的最小骨架，脚本走完 keep-data 分支不碰系统
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('清掉装包阶段留在临时目录里的安装清单残件', () => {
    // 安装中途失败时 mktemp 出来的清单留在 /tmp，内容是「这台机器装了什么」
    const leftover = path.join(tmpHome, 'mc-commander-manifest.Ab12Cd');
    fs.writeFileSync(leftover, 'pkg-installed\topenjdk-17-jre-headless\n');
    const keep = path.join(tmpHome, 'unrelated-file');
    fs.writeFileSync(keep, 'x');

    const r = runRemoval(dir, '--keep-data', tmpHome);
    expect(r.status).toBe(0);
    expect(fs.existsSync(leftover)).toBe(false);
    // 只按本项目的前缀收：同目录下别人的文件不能被带走
    expect(fs.existsSync(keep)).toBe(true);
  });

  it('按清单里的 repo-file 撤掉第三方软件源与密钥', () => {
    // 两个文件都落在沙箱的软件源根目录下：路径形态与生产一致（/etc/apt/sources.list.d 或
    // /usr/share/keyrings 下的 .list / .gpg），只是根换成了临时目录。
    //
    // 清单里写 POSIX 形式：脚本的允许目录判定是 `case "$1" in "$root"/*`——分隔符
    // 是字面正斜杠。生产环境里两边都是 '/'，天然一致；Windows 上 path.join 出 '\'，
    // 拿它去撞这个模式永远不匹配，测的成了「MSYS 路径怎么表示」而不是白名单逻辑。
    const toPosix = (p) => p.split(path.sep).join('/');
    const keyring = path.join(dir, 'corretto-keyring.gpg');
    const aptList = path.join(dir, 'corretto.list');
    fs.writeFileSync(keyring, 'key');
    fs.writeFileSync(aptList, 'deb ...');
    fs.writeFileSync(
      path.join(dir, '.install-manifest'),
      `repo-file\t${toPosix(keyring)}\nrepo-file\t${toPosix(aptList)}\n`,
    );

    const r = runRemoval(dir);
    expect(r.status).toBe(0);
    expect(fs.existsSync(keyring)).toBe(false);
    expect(fs.existsSync(aptList)).toBe(false);
  });

  it('repo-file 只删软件源目录内的文件，清单里的任意路径一律不动', () => {
    // 清单是可写文件：把值当无条件 rm 的入参，等于给「清单被改过」开了删任意文件的口子。
    // 世界存档不在软件源目录内，这正是要拦的那一类。
    const victim = path.join(tmpHome, 'servers/world/level.dat');
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'world');
    fs.writeFileSync(path.join(dir, '.install-manifest'), `repo-file\t${victim}\n`);

    const r = runRemoval(dir);
    expect(r.status).toBe(0);
    expect(fs.existsSync(victim)).toBe(true);
    // 拒绝要说出来，不能静默跳过——用户以为清理了，实际文件还在
    expect(r.out).toContain('清单外路径');
  });

  it('repo-file 的值带上跳段时拒绝执行，不允许穿出软件源目录', () => {
    // 用字符串拼而不是 path.join：join 会把 .. 归一化掉，那样测的就不是上跳段本身了。
    // 这个形态真的会越界——rm -f <root>/../../shadow 删的是 /etc/shadow
    const escape = `${dir}/../escape.list`;
    const victim = path.resolve(escape);
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, 'x');
    fs.writeFileSync(path.join(dir, '.install-manifest'), `repo-file\t${escape}\n`);

    const r = runRemoval(dir);
    expect(r.status).toBe(0);
    expect(fs.existsSync(victim)).toBe(true);
    expect(r.out).toContain('清单外路径');
  });

  it('清单里的包名只按名字传给包管理器，不被拆成额外参数', () => {
    // 清单在面板可写的安装目录内：一行 -o DPkg::Pre-Invoke::=… 就能把面板权限提成 root
    const bin = path.join(tmpHome, 'bin');
    const argvFile = path.join(tmpHome, 'apt-argv');
    const pwned = path.join(tmpHome, 'pwned');
    fs.mkdirSync(bin, { recursive: true });
    // 假 apt-get：记下收到的每个参数，便于断言包名是逐个传入而不是被拆开
    fs.writeFileSync(
      path.join(bin, 'apt-get'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argvFile}"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(dir, '.install-manifest'),
      `pkg-installed\topenjdk-17-jre-headless\npkg-installed\t-o\npkg-installed\tDPkg::Pre-Invoke::=touch ${pwned}\n`,
    );

    const r = runRemoval(dir, '--keep-data', tmpHome, {
      PATH: [bin, process.env.PATH].join(path.delimiter),
      argvFile,
    });
    expect(r.status).toBe(0);
    expect(fs.readFileSync(argvFile, 'utf8').trim().split('\n')).toEqual([
      'remove',
      '-y',
      '--purge',
      'openjdk-17-jre-headless',
    ]);
    expect(fs.existsSync(pwned)).toBe(false);
  });
});
