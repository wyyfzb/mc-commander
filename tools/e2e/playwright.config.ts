import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { defineConfig } from '@playwright/test'

/**
 * Playwright 配置
 * E2E 数据源由同目录的 mock-server.mjs 提供，Vite 从 apps/web 启动。
 * 调试截图：设 E2E_SHOT=1 输出到 test-results/shots/（默认关闭）
 * 端口可用 MOCK_PORT/DEV_PORT 环境变量覆盖；CI 固定使用 Playwright 内置 chromium，
 * 本地才允许通过 PLAYWRIGHT_CHANNEL 或系统 Chrome/Edge 选择调试浏览器。
 *
 * 位置约定：本配置住 tools/e2e/（工具链），被测前端在 apps/web/——两者不同层。
 * 因此 testDir 与 webServer 的 cwd 必须分别显式给出，不能靠配置所在目录推。
 */
const E2E_DIR = import.meta.dirname
const WEB_DIR = resolve(E2E_DIR, '..', '..', 'apps', 'web')

const MOCK_PORT = Number(process.env.MOCK_PORT) || 5198
const DEV_PORT = Number(process.env.DEV_PORT) || 5199
const IS_CI = Boolean(process.env.CI)
const USE_PREVIEW = process.env.E2E_SERVER === 'preview'

// 显式标注：不标则元组被推成 (string | string[])[][]，解构出的 channel 可能是数组
const CHANNEL_CANDIDATES: [string, string[]][] = [
  [
    'chrome',
    [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
    ],
  ],
  [
    'msedge',
    [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      '/usr/bin/microsoft-edge',
    ],
  ],
]

function resolveChannel(): string | undefined {
  if (IS_CI) return undefined
  if (process.env.PLAYWRIGHT_CHANNEL) return process.env.PLAYWRIGHT_CHANNEL
  for (const [channel, paths] of CHANNEL_CANDIDATES) {
    if (paths.some((p) => existsSync(p))) return channel
  }
  return undefined
}

export default defineConfig({
  testDir: E2E_DIR,
  outputDir: join(E2E_DIR, 'test-results'),
  fullyParallel: false,
  // 完整门禁要录制首败与重试；同时录制过多上下文会挤压页面加载与清理。
  workers: IS_CI ? 2 : undefined,
  retries: IS_CI ? 2 : 0,
  failOnFlakyTests: IS_CI,
  forbidOnly: IS_CI,
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: join(E2E_DIR, 'playwright-report') }],
    ['json', { outputFile: join(E2E_DIR, 'test-results', 'results.json') }],
  ],
  // dev 下首访路由触发 chunk 编译，大块资源会超过默认的 5s。
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://localhost:${DEV_PORT}`,
    // 首败与重试转绿都保留 trace，便于比对两次执行。
    trace: IS_CI ? 'retain-on-failure-and-retries' : 'on-first-retry',
    screenshot: IS_CI ? 'on-first-failure' : 'off',
    video: IS_CI ? 'retain-on-failure-and-retries' : 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { browserName: 'chromium', channel: resolveChannel() },
    },
  ],
  webServer: [
    {
      command: 'node mock-server.mjs',
      cwd: E2E_DIR,
      url: `http://localhost:${MOCK_PORT}/api/v1/overview`,
      reuseExistingServer: !IS_CI,
      timeout: 30_000,
      env: { MOCK_PORT: String(MOCK_PORT) },
    },
    {
      command: `npm run ${USE_PREVIEW ? 'preview' : 'dev'} -- --port ${DEV_PORT} --strictPort`,
      cwd: WEB_DIR,
      url: `http://localhost:${DEV_PORT}`,
      reuseExistingServer: !IS_CI,
      timeout: USE_PREVIEW ? 30_000 : 60_000,
      env: { VITE_PROXY_TARGET: `http://localhost:${MOCK_PORT}` },
    },
  ],
})
