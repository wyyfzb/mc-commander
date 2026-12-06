import { Router } from 'express';
import { getServerVersion } from '../utils/version.js';
import { createStatusRoutes } from './status.js';
import { createPlayerRoutes } from './players.js';
import { createBackupRoutes } from './backups.js';
import { createTaskRoutes } from './tasks.js';
import { createFileRoutes } from './files.js';
import { createServerJarRoutes } from './server-jar.js';
import { createKeyRoutes } from './keys.js';
import {
  createMachineCredentialRoutes,
  createMachineCredentialSelfRoutes,
} from './machine_credentials.js';
import { createMetricsRoutes } from './metrics.js';
import { createAuditRoutes } from './audit.js';
import { createWebhookRoutes } from './webhooks.js';
import { createUpgradeRoutes } from './upgrade.js';
import { createPluginRoutes } from './plugins.js';
import { createPerfRoutes } from './perf.js';
import { createAuthRoutes } from './auth.js';
import { createHttpsRoutes } from './https.js';
import { createPanelRoutes, readPanelUpdateBlock, readPanelVersionBlock } from './panel.js';
import { createPreferenceRoutes } from './preferences.js';
import { createNotificationRoutes } from './notifications.js';
import { success } from '../utils/response.js';
import { validatedSuccess } from '../middleware/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import config, { OFFICIAL_UPDATE_REPO } from '../config.js';
import { notFoundHandler } from '../middleware/error_handler.js';
import { requireAdminRole } from '../middleware/auth.js';
import {
  compareVersions,
  panelUpdateTagSchema,
  updateCheckResultSchema,
} from '@mc-commander/schemas';

const SERVER_VERSION = getServerVersion();

/** API v1 挂载点（唯一事实源：setupRoutes 挂载与路由表枚举测试共用，防前缀漂移） */
export const API_V1_MOUNT = '/api/v1';

const GITHUB = 'https://github.com';
const GITEE = 'https://gitee.com';

async function probeRelease(host, repoPath) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const base = `${host}/${repoPath}/releases`;
    const response = await fetch(`${base}/latest`, { redirect: 'manual', signal: ctrl.signal });
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !location) return null;
    const prefix = `${base}/tag/`;
    const url = new URL(location, host).href;
    if (!url.startsWith(prefix)) return null;
    const tag = panelUpdateTagSchema.safeParse(url.slice(prefix.length));
    return tag.success ? tag.data.slice(1) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 组装 /api/v1 路由表。导出供路由表枚举测试复用**同一个**组装入口——测试自建一份
 * 路由表就失去了「新增端点自动纳入覆盖」的意义。
 *
 * 角色门挂在 v1Router 上且早于全部子 router：默认要求 admin，只放行白名单内的
 * 只读请求。逐 router / 逐端点加守卫必漏（12 个子 router 各自新增端点时无人补守卫），
 * 而挂在聚合层 + 路由表枚举测试可让新端点自动落入「默认拒绝」。
 */
/**
 * @param {{ enabled: boolean, disabledReason: string|null }} tlsState
 *   由启动流程判定的 TLS 监听状态：路由只转发，不自行推导（服务端没在听 TLS
 *   却对外说 enabled，会把用户引到一个打不开的地址上）
 */
export function createApiV1Router(serverManager, taskScheduler, tlsState) {
  const v1Router = Router();
  v1Router.use(requireAdminRole);

  v1Router.use('/', createStatusRoutes(serverManager));
  v1Router.use('/', createPlayerRoutes(serverManager));
  v1Router.use('/', createBackupRoutes(serverManager));
  v1Router.use('/', createTaskRoutes(serverManager, taskScheduler));
  v1Router.use('/', createFileRoutes(serverManager));
  v1Router.use('/', createServerJarRoutes(serverManager));
  v1Router.use('/', createKeyRoutes());
  v1Router.use('/', createMachineCredentialRoutes());
  v1Router.use('/', createMachineCredentialSelfRoutes());
  v1Router.use('/', createMetricsRoutes());
  v1Router.use('/', createAuditRoutes());
  v1Router.use('/', createWebhookRoutes());
  v1Router.use('/', createUpgradeRoutes(serverManager));
  v1Router.use('/', createPluginRoutes(serverManager));
  v1Router.use('/', createPerfRoutes(serverManager));
  v1Router.use('/', createAuthRoutes());
  v1Router.use('/', createHttpsRoutes(tlsState));
  v1Router.use('/', createPanelRoutes());
  v1Router.use('/', createPreferenceRoutes());
  v1Router.use('/', createNotificationRoutes());

  // GitHub 决定最新版本；只有镜像与权威版本相同，才优先提供镜像的下载页。
  v1Router.get(
    '/check-update',
    asyncHandler(async (_req, res) => {
      res.set('Cache-Control', 'no-store');
      const current = SERVER_VERSION;
      const { repoPath } = config;
      let updateBlocked = readPanelVersionBlock();
      const [official, mirror] = updateBlocked
        ? [null, null]
        : await Promise.all([probeRelease(GITHUB, repoPath), probeRelease(GITEE, repoPath)]);
      // 外部查询期间也可能开始更新，返回前以事务状态为准。
      updateBlocked ??= readPanelVersionBlock();
      if (updateBlocked) {
        return res.json(
          validatedSuccess(updateCheckResultSchema, {
            current,
            latest: null,
            hasUpdate: false,
            updateBlocked,
          }),
        );
      }
      const version = official ?? mirror;
      const host = version === mirror ? GITEE : GITHUB;
      res.json(
        validatedSuccess(updateCheckResultSchema, {
          current,
          latest: version,
          hasUpdate: official !== null && (compareVersions(official, current) ?? 0) > 0,
          ...(version === null && { offline: true }),
          ...(official === null && mirror !== null && { mirrorOnly: true }),
          ...(repoPath !== OFFICIAL_UPDATE_REPO && { manualOnly: true }),
          ...(version !== null && { url: `${host}/${repoPath}/releases/tag/v${version}` }),
        }),
      );
    }),
  );

  v1Router.get('/', (req, res) => {
    res.json(
      success({
        version: 'v1',
        endpoints: [
          '/overview',
          '/instances',
          '/instances/:id',
          '/instances/:id/start',
          '/instances/:id/stop',
          '/instances/:id/restart',
          '/instances/:id/command',
          '/instances/:id/save',
          '/instances/:id/logs',
          '/instances/:id/properties',
          '/instances/:id/world',
          '/instances/:id/players',
          '/instances/:id/backups',
          '/instances/:id/tasks',
          '/instances/:id/files/mkdir',
          '/instances/:id/files/rename',
          '/instances/:id/files/upload',
          '/webhooks',
          '/webhooks/:id',
          '/webhooks/:id/test',
          '/webhooks/:id/deliveries',
          '/instances/:id/upgrade',
          '/instances/:id/upgrade/status',
          '/check-update',
        ],
      }),
    );
  });

  return v1Router;
}

export function setupRoutes(app, serverManager, taskScheduler, tlsState) {
  // 轻量健康检查：仅返回存活与版本（信息暴露收口：未认证的 /health
  // 不再暴露 instanceCount/nodeVersion/uptime 运行细节；check-update 依赖的
  // version 保留），不调用 getAllInstances()。/health 挂在 app 上而非常规
  // /api 前缀下，故不经认证、也不受角色门管辖（既有公开语义保持不变）
  app.get('/health', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (readPanelUpdateBlock()) res.set('X-Panel-Reload-Blocked', '1');
    // 允许跨源读取：设置页的「这台设备信不信面板证书」检测要从 http 页面打
    // https 端点，同主机不同协议即跨源，而 helmet 默认的 CORP=同源会让已受信的
    // 响应被浏览器丢弃——检测就会把「证书装好了」误报成「还没生效」。
    // 只放开 CORP 不放开 CORS：no-cors 探测只需响应不被拦，响应体仍是不可读的
    // 不透明内容，故这里不新增任何信息暴露面
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.json(
      success({
        status: 'ok',
        version: SERVER_VERSION,
      }),
    );
  });

  app.use(API_V1_MOUNT, createApiV1Router(serverManager, taskScheduler, tlsState));

  app.use(notFoundHandler);
}
