import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// /health 不得触发实例状态扫描（getAllInstances 内部对每个实例
// 执行 toStatus()，含 RCON 探测等开销）。mock 掉全部子路由模块，
// 与并行修改的 A4/A5 文件解耦，仅验证 /health 自身行为。
vi.mock('../src/routes/status.js', () => ({
  createStatusRoutes: vi.fn(() => express.Router()),
}));
vi.mock('../src/routes/players.js', () => ({
  createPlayerRoutes: vi.fn(() => express.Router()),
}));
vi.mock('../src/routes/backups.js', () => ({
  createBackupRoutes: vi.fn(() => express.Router()),
}));
vi.mock('../src/routes/tasks.js', () => ({
  createTaskRoutes: vi.fn(() => express.Router()),
}));
vi.mock('../src/routes/files.js', () => ({
  createFileRoutes: vi.fn(() => express.Router()),
}));
vi.mock('../src/routes/server-jar.js', () => ({
  createServerJarRoutes: vi.fn(() => express.Router()),
}));

import fs from 'node:fs';
import { setupRoutes } from '../src/routes/index.js';
import config from '../src/config.js';

describe('GET /health', () => {
  let app;
  let mockManager;

  beforeEach(() => {
    app = express();
    mockManager = {
      instances: new Map([
        ['s1', {}],
        ['s2', {}],
      ]),
      getAllInstances: vi.fn(),
      getInstance: vi.fn(),
    };
  });

  it('should return status + version only（信息暴露收口）', async () => {
    setupRoutes(app, mockManager);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.version).toBeTruthy();

    // 信息暴露收口：以下字段不得再出现在未认证的 /health
    expect(res.body.data).not.toHaveProperty('instanceCount');
    expect(res.body.data).not.toHaveProperty('nodeVersion');
    expect(res.body.data).not.toHaveProperty('uptime');
  });

  it('候选未验收或恢复失败时禁止刷新，且健康检查不暴露操作身份', async () => {
    const readFile = fs.readFileSync;
    const now = Math.floor(Date.now() / 1000);
    let status = '';
    const read = vi
      .spyOn(fs, 'readFileSync')
      .mockImplementation((file, ...options) =>
        file === config.panelUpdateStatusPath
          ? `version=1\noperationId=57e91bc7-5903-42e4-95b2-4ec49d795cca\ntargetTag=v9.9.1\nstartedAt=${now}\nupdatedAt=${now}\n${status}`
          : readFile(file, ...options),
      );
    try {
      setupRoutes(app, mockManager);
      status = 'state=running\nstage=start\nfinishedAt=\n';
      const running = await request(app).get('/health');
      expect(running.headers['x-panel-reload-blocked']).toBe('1');
      expect(running.headers['cache-control']).toBe('no-store');
      expect(Object.keys(running.body.data).sort()).toEqual(['status', 'version']);

      status = `state=failed\nstage=rollback\nfinishedAt=${now}\n`;
      const recoveryFailed = await request(app).get('/health');
      expect(recoveryFailed.headers['x-panel-reload-blocked']).toBe('1');

      status = `state=rolled_back\nstage=rollback\nfinishedAt=${now}\nrollbackHealthVersion=9.9.0\n`;
      const recovered = await request(app).get('/health');
      expect(recovered.headers['x-panel-reload-blocked']).toBeUndefined();

      status = `state=succeeded\nstage=done\nfinishedAt=${now}\nhealthVersion=9.9.1\n`;
      const finished = await request(app).get('/health');
      expect(finished.headers['x-panel-reload-blocked']).toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it('should not call getAllInstances / toStatus scan', async () => {
    setupRoutes(app, mockManager);

    await request(app).get('/health');

    expect(mockManager.getAllInstances).not.toHaveBeenCalled();
  });

  it('should remain stable even if getAllInstances throws', async () => {
    // 即使 getAllInstances 抛错（模拟状态扫描失败），/health 也应正常返回
    mockManager.getAllInstances.mockImplementation(() => {
      throw new Error('toStatus scan failure');
    });
    setupRoutes(app, mockManager);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ok');
  });

  it('should work without serverManager', async () => {
    setupRoutes(app, undefined);

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.version).toBeTruthy();
    expect(res.body.data).not.toHaveProperty('instanceCount');
  });
});
