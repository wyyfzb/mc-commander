import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { classifyAudit } from '../ci/audit-production.mjs'

/** @param {{ high?: number | string, critical?: number, moderate?: number }} counts */
function report(counts) {
  return JSON.stringify({ auditReportVersion: 2, metadata: { vulnerabilities: counts } })
}

/** @param {number} status @param {string} stdout */
function result(status, stdout) {
  return { status, stdout, signal: null }
}

describe('生产依赖审计三态', () => {
  it('仅有 moderate 且 npm 正常退出时通过', () => {
    expect(classifyAudit(result(0, report({ high: 0, critical: 0, moderate: 2 }))).code).toBe(0)
  })

  it.each([
    ['high', { high: 1, critical: 0 }],
    ['critical', { high: 0, critical: 1 }],
  ])('有效报告存在 %s 时判为 high+', (_, counts) => {
    expect(classifyAudit(result(1, report(counts))).code).toBe(1)
  })

  it.each([
    ['无响应', result(1, '')],
    ['截断的报告', result(0, '{"metadata":')],
    ['服务错误', result(1, '{"error":{"code":"E503"}}')],
    [
      '自相矛盾的报告',
      result(0, '{"error":{},"metadata":{"vulnerabilities":{"high":0,"critical":0}}}'),
    ],
    ['字段缺失', result(0, report({ high: 0 }))],
    ['非整数计数', result(0, report({ high: 0.5, critical: 0 }))],
    ['字符串计数', result(0, report({ high: '0', critical: 0 }))],
    ['计数为零但异常退出', result(1, report({ high: 0, critical: 0 }))],
    ['进程启动失败', { status: null, stdout: '', signal: null, error: new Error('ENOENT') }],
  ])('%s 时未判定，不伪报 high+ 或通过', (_, audit) => {
    expect(classifyAudit(audit).code).toBe(2)
  })
})

const run = promisify(execFile)
const tool = new URL('../ci/audit-production.mjs', import.meta.url)

function makeWorkspace(dir) {
  const manifest = (name, extra = {}) => ({ name, version: '1.0.0', ...extra })
  const app = manifest('fixture-app', {
    dependencies: { 'fixture-prod': '1.0.0' },
    optionalDependencies: { 'fixture-optional': '1.0.0' },
    devDependencies: { 'fixture-dev': '1.0.0' },
  })
  const root = manifest('fixture-root', { workspaces: ['packages/*'] })
  const write = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value))
  mkdirSync(join(dir, 'packages', 'app'), { recursive: true })
  write('package.json', root)
  write('packages/app/package.json', app)
  write('package-lock.json', {
    name: root.name,
    version: root.version,
    lockfileVersion: 3,
    packages: {
      '': root,
      'packages/app': app,
      'node_modules/fixture-app': { resolved: 'packages/app', link: true },
      'node_modules/fixture-prod': manifest('fixture-prod'),
      'node_modules/fixture-optional': manifest('fixture-optional', { optional: true }),
      'node_modules/fixture-dev': manifest('fixture-dev', { dev: true }),
    },
  })
  writeFileSync(join(dir, '.npmrc'), 'offline=true\n')
  writeFileSync(join(dir, 'local.npmrc'), 'workspaces=false\ninclude=dev\n')
}

async function auditAgainstRegistry(responseStatus) {
  const dir = mkdtempSync(join(tmpdir(), 'mcc-audit-test-'))
  /** @type {{ method: string | undefined, url: string | undefined, body: Buffer }[]} */
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push({
      method: request.method,
      url: request.url,
      body: gunzipSync(Buffer.concat(chunks)),
    })
    response.writeHead(responseStatus, { 'Content-Type': 'application/json' })
    response.end(responseStatus === 200 ? '{}' : '{"error":"审计服务拒绝请求"}')
  })
  try {
    makeWorkspace(dir)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('无法分配审计测试端口')
    const { stdout } = await run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { classifyAudit, runProductionAudit } from ${JSON.stringify(tool.href)};
         console.log(JSON.stringify(classifyAudit(runProductionAudit(...process.argv.slice(1)))));`,
        dir,
        `http://127.0.0.1:${address.port}`,
      ],
      {
        timeout: 15_000,
        env: {
          ...process.env,
          npm_config_userconfig: join(dir, 'local.npmrc'),
          NPM_CONFIG_OFFLINE: 'true',
          NPM_CONFIG_WORKSPACES: 'false',
          NPM_CONFIG_OMIT: 'optional',
          NPM_CONFIG_INCLUDE: 'dev',
        },
      },
    )
    return { result: JSON.parse(stdout), requests }
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('真实 npm 审计请求', () => {
  it('联网核对全部 workspace 的生产和可选依赖，不被本机配置裁列', async () => {
    const { result, requests } = await auditAgainstRegistry(200)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: '/-/npm/v1/security/advisories/bulk',
    })
    expect(JSON.parse(requests[0].body.toString())).toEqual({
      'fixture-prod': ['1.0.0'],
      'fixture-optional': ['1.0.0'],
    })
    expect(result.code).toBe(0)
  }, 20_000)

  it('审计源拒绝请求时不把零告警当通过', async () => {
    const { result, requests } = await auditAgainstRegistry(403)
    expect(requests).toHaveLength(1)
    expect(result.code).toBe(2)
  }, 20_000)
})
