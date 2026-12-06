import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock(import('node:fs'), async (original) => {
  const fs = await original()
  return { ...fs, existsSync: vi.fn(fs.existsSync) }
})

const repo = new URL('../../', import.meta.url)
const localCheck = new URL('tools/ci/local-check.sh', repo)
const releaseSandbox = new URL('tools/deploy/release-sandbox.sh', repo)
const serverRequire = createRequire(new URL('apps/server/package.json', repo))
const { load: parseYaml } = serverRequire('js-yaml')
const bash = process.env.BASH_BIN || 'bash'

function runBash(args, options = {}) {
  const result = spawnSync(bash, ['--noprofile', '--norc', ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    ...options,
    env: { ...process.env, BASH_ENV: '', ...options.env },
  })
  if (result.error) throw result.error
  return result
}

// 限制 PATH 防止替身未命中时执行真实安装、构建或联网审计。
const substitutes = String.raw`
FIXTURE_DIRNAME=$(command -v dirname) || exit 90
FIXTURE_MKDIR=$(command -v mkdir) || exit 90
PATH="$FIXTURE_ROOT/empty-path"
dirname() { "$FIXTURE_DIRNAME" "$@"; }
mkdir() { "$FIXTURE_MKDIR" "$@"; }
record() {
  [[ "$PWD" -ef "$FIXTURE_ROOT" ]] || { printf '%s\n' '检查未在仓库根执行' >&2; return 90; }
  printf '%s\n' "$*" >> "$FIXTURE_ROOT/calls"
}
npm() {
  if [ "$*" = 'run test:e2e' ]; then
    record "CI=$CI E2E_SERVER=$E2E_SERVER npm $*" || return
  else
    record "npm $*" || return
  fi
  if [ "$1" = ci ]; then
    mkdir -p node_modules
  elif [ "$*" = 'run build -w apps/schemas' ] && [ "$WRITE_DIST" = 1 ]; then
    mkdir -p apps/schemas/dist && : > apps/schemas/dist/index.js
  fi
}
npx() { record "npx $*"; }
node() {
  case "$1" in
    -e) record 'node SQLite' && "$FIXTURE_NODE" "$@" ;;
    tools/ci/audit-production.mjs) record "node $*" && return "$AUDIT_EXIT" ;;
    *) record "意外调用 node $*"; return 91 ;;
  esac
}
source ./local-check.sh "$@"
`

function runLocal(
  args,
  { cached = true, wrongRead = false, writeDist = true, auditExit = 0 } = {},
) {
  const temp = new URL('.ai/temp/', repo)
  mkdirSync(temp, { recursive: true })
  const root = mkdtempSync(fileURLToPath(new URL('ci-gates-fixture-', temp)))
  try {
    const script = join(root, 'tools', 'ci', 'local-check.sh')
    const log = join(root, 'calls')
    mkdirSync(dirname(script), { recursive: true })
    copyFileSync(localCheck, script)
    writeFileSync(log, '')
    if (cached) mkdirSync(join(root, 'node_modules'))
    if (wrongRead) {
      const override = join(root, 'node_modules', 'better-sqlite3')
      mkdirSync(override, { recursive: true })
      writeFileSync(
        join(override, 'index.js'),
        `const Database = require(${JSON.stringify(serverRequire.resolve('better-sqlite3'))});
         module.exports = class extends Database {
           prepare(sql) {
             const statement = super.prepare(sql);
             if (sql.trimStart().toLowerCase().startsWith('select ')) statement.get = () => ({ a: 2 });
             return statement;
           }
         };`,
      )
    }
    const result = runBash(['-c', substitutes, 'local-check', ...args], {
      cwd: dirname(script),
      env: {
        FIXTURE_ROOT: root.replaceAll('\\', '/'),
        FIXTURE_NODE: process.execPath.replaceAll('\\', '/'),
        WRITE_DIST: writeDist ? '1' : '0',
        AUDIT_EXIT: String(auditExit),
        CI: '',
        E2E_SERVER: '',
      },
    })
    return { ...result, calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const nativeProbe = 'node SQLite'
const repoChecks = [
  'npm run format:check',
  'npm run check:layout',
  'npm run lint:tools',
  'npm run typecheck',
  'npm run test:tools',
  'node tools/ci/audit-production.mjs',
]
const schemaBuild = 'npm run build -w apps/schemas'
const packageChecks = (workspace, test = 'test') => [
  `npm run lint -w apps/${workspace}`,
  `npm run ${test} -w apps/${workspace}`,
]
const webFast = [
  'npm run lint -w apps/web',
  'npm exec -w apps/web -- tsc -b --noEmit',
  'npm run check:design-tokens',
  'npm run check:contrast',
  'npm run test -w apps/web',
]

function expectSuccess(result) {
  expect(result.status, result.stderr || result.stdout).toBe(0)
}

describe('本机检查入口', () => {
  it.each([
    ['默认模式', []],
    ['显式快速模式', ['--fast']],
  ])('%s只运行直接反馈门禁', (_, args) => {
    const result = runLocal(args)
    expectSuccess(result)
    expect(result.calls).toEqual([
      nativeProbe,
      ...repoChecks,
      ...packageChecks('schemas'),
      schemaBuild,
      ...packageChecks('server'),
      ...webFast,
    ])
  })

  it.each([false, true])(
    '完整模式重新按锁安装，再跑覆盖率、构建、体积和 preview E2E（已有依赖：%s）',
    (cached) => {
      const result = runLocal(['--parity'], { cached })
      expectSuccess(result)
      expect(result.calls).toEqual([
        'npm ci --no-audit --no-fund --ignore-scripts',
        nativeProbe,
        ...repoChecks,
        ...packageChecks('schemas', 'test:coverage'),
        schemaBuild,
        ...packageChecks('server', 'test:coverage'),
        'npm run lint -w apps/web',
        'npm run check:design-tokens',
        'npm run check:contrast',
        'npm run test:coverage -w apps/web',
        'npm run build -w apps/web',
        'npm run check:size',
        'CI=true E2E_SERVER=preview npm run test:e2e',
      ])
    },
  )

  it('跳过契约包检查时仍先生成服务端消费的入口，且前端门禁不受影响', () => {
    const result = runLocal(['--skip-schemas'])
    expectSuccess(result)
    expect(result.calls).toEqual([
      nativeProbe,
      ...repoChecks,
      schemaBuild,
      ...packageChecks('server'),
      ...webFast,
    ])
  })

  it.each(['--skip-web', '--skip-frontend'])('%s 不跳过工具链、契约包和服务端门禁', (flag) => {
    const result = runLocal(['--parity', flag])
    expectSuccess(result)
    expect(result.calls).toEqual([
      'npm ci --no-audit --no-fund --ignore-scripts',
      nativeProbe,
      ...repoChecks,
      ...packageChecks('schemas', 'test:coverage'),
      schemaBuild,
      ...packageChecks('server', 'test:coverage'),
    ])
  })

  it('构建返回成功但未产出契约入口时，不运行消费方', () => {
    const result = runLocal(['--skip-schemas'], { writeDist: false })
    expect(result.status, result.stderr).toBe(1)
    expect(result.calls).toEqual([nativeProbe, ...repoChecks, schemaBuild])
    expect(result.stderr).toContain('dist/index.js')
  })

  it('依赖目录存在时仍校验 SQLite 读回值，异常时停止后续门禁', () => {
    const result = runLocal([], { wrongRead: true })
    expect(result.status, result.stderr).toBe(1)
    expect(result.calls).toEqual([nativeProbe])
    expect(result.stderr).toContain('Error: 读写结果不符')
  })

  it('生产审计未判定时保留退出状态且不进入包级检查', () => {
    const result = runLocal(['--skip-web'], { auditExit: 2 })
    expect(result.status, result.stderr).toBe(2)
    expect(result.calls).toEqual([nativeProbe, ...repoChecks])
  })

  it.each([
    ['未知选项', ['--unknown']],
    ['互斥模式', ['--fast', '--parity']],
  ])('%s 在启动任何门禁前拒绝', (_, args) => {
    const result = runLocal(args)
    expect(result.status, result.stderr).toBe(2)
    expect(result.calls).toEqual([])
  })
})

/** @param {{ ci?: string, server?: string, channel?: string, mockPort?: string, devPort?: string }} options */
async function loadPlaywright({ ci, server, channel, mockPort, devPort } = {}) {
  vi.stubEnv('CI', ci)
  vi.stubEnv('E2E_SERVER', server)
  vi.stubEnv('PLAYWRIGHT_CHANNEL', channel)
  vi.stubEnv('MOCK_PORT', mockPort)
  vi.stubEnv('DEV_PORT', devPort)
  vi.resetModules()
  return (await import('../e2e/playwright.config')).default
}

describe('Playwright 门禁配置', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.mocked(existsSync).mockReset()
  })

  it('CI 固定使用内置 Chromium，拒绝 .only 和端口复用，并保留首败及重试转绿证据', async () => {
    vi.mocked(existsSync).mockReturnValue(true)
    const config = await loadPlaywright({
      ci: 'true',
      server: 'preview',
      channel: 'chrome',
      mockPort: '6198',
      devPort: '6199',
    })
    const e2eDir = join(import.meta.dirname, '..', 'e2e')
    const webDir = join(import.meta.dirname, '..', '..', 'apps', 'web')
    expect(config).toMatchObject({
      testDir: e2eDir,
      outputDir: join(e2eDir, 'test-results'),
      forbidOnly: true,
      failOnFlakyTests: true,
      workers: 2,
      retries: 2,
      use: {
        baseURL: 'http://localhost:6199',
        trace: 'retain-on-failure-and-retries',
        screenshot: 'on-first-failure',
        video: 'retain-on-failure-and-retries',
      },
    })
    expect(config.projects).toEqual([
      { name: 'chromium', use: { browserName: 'chromium', channel: undefined } },
    ])
    expect(config.reporter).toEqual(
      expect.arrayContaining([
        ['html', expect.objectContaining({ outputFolder: join(e2eDir, 'playwright-report') })],
        ['json', { outputFile: join(e2eDir, 'test-results', 'results.json') }],
      ]),
    )
    expect(config.webServer).toMatchObject([
      {
        command: 'node mock-server.mjs',
        cwd: e2eDir,
        url: 'http://localhost:6198/api/v1/overview',
        env: { MOCK_PORT: '6198' },
        reuseExistingServer: false,
      },
      {
        command: 'npm run preview -- --port 6199 --strictPort',
        cwd: webDir,
        url: 'http://localhost:6199',
        env: { VITE_PROXY_TARGET: 'http://localhost:6198' },
        reuseExistingServer: false,
      },
    ])
  })

  it('本地默认运行 dev，允许显式浏览器和复用，失败时不重试', async () => {
    vi.mocked(existsSync).mockReturnValue(true)
    const config = await loadPlaywright({ channel: 'msedge' })
    expect(config).toMatchObject({ forbidOnly: false, retries: 0 })
    expect(config.projects?.[0].use?.channel).toBe('msedge')
    expect(config.webServer).toMatchObject([
      { reuseExistingServer: true },
      { command: 'npm run dev -- --port 5199 --strictPort', reuseExistingServer: true },
    ])
  })

  it.each([
    {
      name: '本地同时有 Chrome 与 Edge 时选 Chrome',
      browsers: ['/usr/bin/google-chrome', '/usr/bin/microsoft-edge'],
      channel: 'chrome',
    },
    { name: '本地只有 Edge 时选 Edge', browsers: ['/usr/bin/microsoft-edge'], channel: 'msedge' },
    { name: '本地无系统浏览器时使用内置 Chromium', browsers: [], channel: undefined },
    {
      name: 'CI 不回退到已安装的系统浏览器',
      browsers: ['/usr/bin/google-chrome'],
      channel: undefined,
      ci: 'true',
    },
  ])('$name', async ({ browsers, channel, ci }) => {
    vi.mocked(existsSync).mockImplementation((file) => browsers.some((path) => path === file))
    const config = await loadPlaywright({ ci })
    expect(config.projects?.[0].use?.channel).toBe(channel)
  })
})

function workflow(filename) {
  return parseYaml(readFileSync(new URL(`.github/workflows/${filename}`, repo), 'utf8'))
}

// 仅归一化可选表达式包裹和 YAML 折行，不求值 Actions 上下文。
const condition = (value) =>
  typeof value === 'string'
    ? value
        .trim()
        .replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
        .replace(/\s+/g, ' ')
        .trim()
    : value
const ci = workflow('ci.yml')

describe('CI 事件与 Draft 判定（静态验收）', () => {
  it('只接收 main push 和指定的 main PR 活动，Ready 和转回 Draft 都会重派', () => {
    expect(Object.keys(ci.on).sort()).toEqual(['pull_request', 'push'])
    expect(ci.on.push).toEqual({ branches: ['main'] })
    expect(ci.on.pull_request).toEqual({
      branches: ['main'],
      types: expect.arrayContaining([
        'opened',
        'reopened',
        'synchronize',
        'ready_for_review',
        'converted_to_draft',
      ]),
    })
    expect(ci.on.pull_request.types).toHaveLength(5)
  })

  it('同 PR 的事件互相取消，main push 按 SHA 分组且不取消运行中检查', () => {
    expect(ci.concurrency.group).toBe(
      "ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}",
    )
    expect(condition(ci.concurrency['cancel-in-progress'])).toBe(
      "github.event_name == 'pull_request'",
    )
  })

  it('Draft 的必需检查首步实际失败，其余重门禁只运行于 main push 或 Ready PR', () => {
    const { hygiene, ...heavyJobs } = ci.jobs
    expect(hygiene.name).toBe('仓库卫生（代码格式 + 密钥泄漏扫描）')
    expect(hygiene.if).toBeUndefined()
    expect(hygiene.needs).toBeUndefined()
    expect(hygiene['continue-on-error']).toBeUndefined()
    const [draft] = hygiene.steps
    expect(condition(draft.if)).toBe(
      "github.event_name == 'pull_request' && github.event.pull_request.draft",
    )
    expect(draft['continue-on-error']).toBeUndefined()
    const result = runBash(['-e', '-c', `PATH=/nonexistent\n${draft.run}`])
    expect(result.status, result.stderr).toBe(1)
    expect(result.stdout).toContain('Ready for review')
    expect(Object.keys(heavyJobs).sort()).toEqual([
      'dependency-audit',
      'schemas',
      'server',
      'web-check',
      'web-e2e',
    ])
    for (const [id, job] of Object.entries(heavyJobs)) {
      expect(condition(job.if), id).toBe(
        "github.event_name == 'push' || !github.event.pull_request.draft",
      )
    }
  })

  it('E2E 使用内置 chromium 跑 preview，且成功结束也留存 HTML 和原始证据', () => {
    const steps = ci.jobs['web-e2e'].steps
    expect(steps).toContainEqual({ run: 'npx playwright install chromium --with-deps' })
    const e2e = steps.findIndex((step) => step.run === 'npm run test:e2e')
    expect(e2e).toBeGreaterThan(-1)
    expect(steps[e2e].env?.E2E_SERVER).toBe('preview')
    const upload = steps
      .slice(e2e + 1)
      .find((step) => step.uses?.startsWith('actions/upload-artifact@'))
    expect(condition(upload?.if)).toBe('always()')
    expect(upload.with.path.trim().split(/\s+/).sort()).toEqual([
      'tools/e2e/playwright-report/',
      'tools/e2e/test-results/',
    ])
  })

  it('PR 标题仍由独立的 edited 判定，CodeQL 与发布入口仍有独立的 main push 契约', () => {
    expect(workflow('pr-title.yml').on.pull_request).toMatchObject({
      branches: ['main'],
      types: expect.arrayContaining(['edited']),
    })
    expect(workflow('codeql.yml').on.push).toEqual({ branches: ['main'] })
    expect(workflow('release-please.yml').on).toEqual({ push: { branches: ['main'] } })
  })
})

const release = workflow('release.yml')
const releaseJobs = release.jobs

function releaseStep(job, name) {
  const step = releaseJobs[job].steps.find((step) => step.id === name || step.name === name)
  if (step?.shell !== 'bash' || typeof step.run !== 'string') {
    throw new Error(`未找到发布步骤的 Bash 脚本：${job}/${name}`)
  }
  return step.run
}

describe('发布流程的步骤与门禁', () => {
  it('全仓只有三处发布互斥组使用多项排队，且不取消运行中的任务', async () => {
    const { readdirSync } = await import('node:fs')
    const locks = new Map()
    for (const filename of readdirSync(new URL('.github/workflows/', repo))) {
      if (!/\.ya?ml$/.test(filename)) continue
      const { concurrency, jobs } = workflow(filename)
      const candidates = [
        [filename, concurrency],
        ...Object.entries(jobs).map(([id, job]) => [`${filename}#${id}`, job.concurrency]),
      ]
      for (const [path, lock] of candidates) {
        if (lock && Object.hasOwn(lock, 'queue')) locks.set(path, lock)
      }
    }
    const groups = {
      'release-please.yml#release-please': 'release-please',
      'release.yml': 'release-tag-${{ inputs.tag }}',
      'release.yml#promote': 'release-promote',
    }
    expect([...locks.keys()].sort()).toEqual(Object.keys(groups).sort())
    for (const [path, group] of Object.entries(groups)) {
      const lock = locks.get(path)
      expect(lock, path).toMatchObject({ group, queue: 'max' })
      expect([undefined, false], path).toContain(lock?.['cancel-in-progress'])
    }
  })

  it('从 draft 公开时标为预发布，且明确不设 latest', () => {
    const script = releaseStep('publish', '上传并回读 draft 资产，公开但不设为 latest')
    const patches = script.replace(/\\\n\s*/g, ' ').match(/^.*\bgh api --method PATCH\b.*$/gm)
    expect(patches).toHaveLength(1)
    const fields = [
      ...(patches?.[0] ?? '').matchAll(/\s(-[fF])\s+((?:draft|prerelease|make_latest)=\S+)/g),
    ]
    expect(fields.map(([, flag, value]) => `${flag} ${value}`).sort()).toEqual([
      '-F draft=false',
      '-F prerelease=true',
      '-f make_latest=false',
    ])
  })

  it('仅常规发布组包和公开，提升与镜像都要求公开校验成功', () => {
    const normal = 'inputs.sync_only != true && inputs.promote_only != true'
    expect(condition(releaseJobs.build.if)).toBe(normal)
    expect(condition(releaseJobs.publish.if)).toBe(normal)
    const promote = releaseJobs.promote
    expect(promote.needs).toEqual(expect.arrayContaining(['verify-public', 'recovery-smoke']))
    expect(condition(promote.if)).toBe(
      "!cancelled() && inputs.sync_only != true && needs.verify-public.result == 'success' && " +
        "((inputs.promote_only == true && needs.recovery-smoke.result == 'success') || " +
        "(inputs.promote_only != true && needs.recovery-smoke.result == 'skipped'))",
    )
    const mirror = releaseJobs['sync-gitee']
    expect(mirror.needs).toEqual(expect.arrayContaining(['verify-public', 'promote']))
    expect(condition(mirror.if)).toBe(
      `!cancelled() && github.repository == '${mirror.env.GITEE_REPO}' && needs.verify-public.result == 'success' && ` +
        "((inputs.sync_only == true && needs.promote.result == 'skipped') || " +
        "(inputs.sync_only != true && needs.promote.result == 'success'))",
    )
  })

  it.each([
    ['build', 'package', 'build', 'release-package'],
    ['smoke', '核验摘要并隔离运行压缩包冒烟', 'smoke', 'release-package'],
    ['recovery-smoke', '隔离复验公开原包，不重新组包', 'smoke', 'github-public'],
  ])('%s 只在隔离层执行目标 SHA，runner 检出工作流自身的提交', (id, name, mode, dir) => {
    const job = releaseJobs[id]
    expect(job.permissions).toEqual({ contents: 'read' })
    const checkout = job.steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'))
    expect(checkout.map(({ with: inputs }) => inputs)).toEqual([{ 'persist-credentials': false }])
    expect(job.steps.some(({ uses }) => /^actions\/(?:setup-node|cache)@/.test(uses ?? ''))).toBe(
      false,
    )
    const step = job.steps.find(({ id, name: label }) => (id ?? label) === name)
    expect(step.env.SHA).toBe('${{ needs.preflight.outputs.sha }}')
    expect(releaseStep(id, name)).toContain(
      `bash tools/deploy/release-sandbox.sh ${mode} "$GITHUB_REPOSITORY" "$SHA" "$TAG"`,
    )
    expect(releaseStep(id, name)).toContain(`$RUNNER_TEMP/${dir}`)
  })

  it('promote_only 提升前用公开验收的同一份产物复验 x64 与 arm64', () => {
    const smoke = releaseJobs['recovery-smoke']
    expect(condition(smoke.if)).toBe('inputs.promote_only == true')
    expect(smoke.needs).toContain('verify-public')
    expect(smoke.strategy.matrix.include.map(({ arch }) => arch).sort()).toEqual(['arm64', 'x64'])
    const download = smoke.steps.find(({ uses }) => uses?.startsWith('actions/download-artifact@'))
    expect(download?.with['artifact-ids']).toBe('${{ needs.verify-public.outputs.artifact_id }}')
  })
})

const { hash } = await import('node:crypto')
const { ASSET, SUMS } = release.env
const tag = 'v0.2.0'
const tagObject = 'a'.repeat(40)
const githubRepo = 'fixtures/public-release'
const giteeRepo = 'fixtures/mirror-release'
const githubApi = 'https://api.example.invalid'
const githubSite = 'https://code.example.invalid'
const github = `repos/${githubRepo}`
const releaseTag = `${github}/releases/tags/${tag}`
const latest = `${githubApi}/${github}/releases/latest`
const tarBytes = 'release fixture\n'
const tarDigest = hash('sha256', tarBytes)
const sumsBytes = `${tarDigest}  ${ASSET}\n`
const sumsDigest = hash('sha256', sumsBytes)
const badSums = `z${sumsBytes.slice(1)}`

function runSandbox(mode, { sha = tagObject, sums = sumsBytes, exit = 0 } = {}) {
  const temp = new URL('.ai/temp/', repo)
  mkdirSync(temp, { recursive: true })
  const root = mkdtempSync(fileURLToPath(new URL('release-sandbox-fixture-', temp)))
  try {
    mkdirSync(join(root, 'tools', 'deploy'), { recursive: true })
    copyFileSync(releaseSandbox, join(root, 'tools', 'deploy', 'release-sandbox.sh'))
    const dir = join(root, 'release-package')
    if (mode === 'smoke') {
      mkdirSync(dir)
      writeFileSync(join(dir, ASSET), tarBytes)
      writeFileSync(join(dir, SUMS), sums)
    }
    const stub = String.raw`
      id() { case "$1" in -u) printf '1234\n';; -g) printf '1235\n';; *) return 91;; esac; }
      docker() {
        printf '%s\0' "$@" > "$PWD/docker-args"
        local mount='' file
        while (( $# )); do
          if [[ "$1" == --mount ]]; then mount=$2; break; fi
          shift
        done
        if [[ "$mount" =~ ^type=bind,source=(.+),target=/output[.]tar[.]gz$ ]]; then
          file=${'$'}{BASH_REMATCH[1]}
          printf 'release fixture\n' > "$file"
        fi
        return "$DOCKER_EXIT"
      }
      bash() ( source "$@" )
    `
    const step =
      mode === 'build'
        ? releaseStep('build', 'package')
        : releaseStep('smoke', '核验摘要并隔离运行压缩包冒烟')
    const result = runBash(['-euo', 'pipefail', '-c', `${stub}\n${step}`], {
      cwd: root,
      env: {
        DOCKER_EXIT: String(exit),
        GITHUB_ACTIONS: '',
        GITHUB_REPOSITORY: githubRepo,
        GITHUB_RUN_ID: '17',
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_OUTPUT: join(root, 'outputs').replaceAll('\\', '/'),
        RUNNER_TEMP: root.replaceAll('\\', '/'),
        SHA: sha,
        TAG: tag,
        ASSET,
        SUMS,
        TAR_DIGEST: tarDigest,
        SUMS_DIGEST: sumsDigest,
      },
    })
    const calls = join(root, 'docker-args')
    const output = join(dir, ASSET)
    const checksum = join(dir, SUMS)
    const outputs = join(root, 'outputs')
    return {
      ...result,
      docker: existsSync(calls) ? readFileSync(calls, 'utf8').split('\0').slice(0, -1) : [],
      tar: existsSync(output) ? readFileSync(output, 'utf8') : null,
      checksum: existsSync(checksum) ? readFileSync(checksum, 'utf8') : null,
      outputs: existsSync(outputs) ? readFileSync(outputs, 'utf8') : null,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('发布容器的输入和输出边界', () => {
  it.each(['build', 'smoke'])('%s 只传固定摘要镜像、公开标识和专用产物挂载', (mode) => {
    const result = runSandbox(mode)
    expectSuccess(result)
    expect(result.tar).toBe(tarBytes)
    expect(result.checksum).toBe(sumsBytes)
    if (mode === 'build') {
      expect(result.outputs).toBe(
        `artifact_name=release-17-1\ntar_digest=${tarDigest}\nsums_digest=${sumsDigest}\n`,
      )
    }
    const args = result.docker
    const opts = args.slice(0, args.indexOf('--entrypoint'))
    expect(opts.slice(0, 3)).toEqual(['--config', expect.stringMatching(/\/docker-config$/), 'run'])
    expect(opts[opts.indexOf('--user') + 1]).toMatch(/^[1-9]\d*:\d+$/)
    expect(opts).toEqual(
      expect.arrayContaining(['--read-only', '--cap-drop', 'ALL', 'no-new-privileges']),
    )
    expect(opts.filter((arg) => arg === '--mount')).toHaveLength(1)
    expect(opts[opts.indexOf('--mount') + 1]).toMatch(
      mode === 'build'
        ? /\/mc-commander-server\.tar\.gz,target=\/output\.tar\.gz$/
        : /\/input,target=\/input,readonly$/,
    )
    expect(opts.flatMap((arg, i) => (arg === '--env' ? [opts[i + 1]] : []))).toEqual([
      'HOME=/work/home',
      'TMPDIR=/work/tmp',
      'NPM_CONFIG_CACHE=/work/npm-cache',
      'GIT_TERMINAL_PROMPT=0',
      'CI=true',
    ])
    expect(args[args.indexOf('--entrypoint') + 2]).toMatch(
      /^docker\.io\/library\/node:[\w.-]+@sha256:[0-9a-f]{64}$/,
    )
    expect(args.at(-6)).toContain('[[ "$(git rev-parse --verify HEAD)" == "$sha" ]]')
    expect(args.slice(-5)).toEqual(['release', mode, githubRepo, tagObject, tag])
  })

  it('不会把分支名或摘要不符的原包送入容器', () => {
    for (const result of [
      runSandbox('build', { sha: 'main' }),
      runSandbox('smoke', { sums: badSums }),
    ]) {
      expect(result.status).toBe(1)
      expect(result.docker).toEqual([])
    }
  })

  it('容器失败即使写出文件也不交付', () => {
    const result = runSandbox('build', { exit: 8 })
    expect(result.status).toBe(8)
    expect(result.tar).toBeNull()
  })
})

const assets = [
  { name: ASSET, bytes: tarBytes, digest: tarDigest },
  { name: SUMS, bytes: sumsBytes, digest: sumsDigest },
].map(({ name, bytes, digest }) => ({
  name,
  size: Buffer.byteLength(bytes),
  digest: `sha256:${digest}`,
  state: 'uploaded',
  browser_download_url: `${githubSite}/${githubRepo}/releases/download/${tag}/${name}`,
}))
const prerelease = {
  id: 17,
  tag_name: tag,
  draft: false,
  prerelease: true,
  immutable: true,
  published_at: '2026-01-01T00:00:00Z',
  assets,
}
const stable = { ...prerelease, prerelease: false }

// PATH 仅开放本地文件工具；curl 和 gh 按顺序回放虚构响应，意外请求直接失败。
const releaseReplay = String.raw`
for tool in jq mkdir mktemp stat sha256sum cmp; do
  path=$(type -P "$tool") || { printf '缺少发布测试工具：%s\n' "$tool" >&2; exit 90; }
  printf -v "fixture_$tool" '%s' "$path"
done
PATH="$PWD/no-external-commands"
jq() { "$fixture_jq" -b "$@"; }
mkdir() { "$fixture_mkdir" "$@"; }
mktemp() { "$fixture_mktemp" "$@"; }
stat() { "$fixture_stat" "$@"; }
sha256sum() { "$fixture_sha256sum" "$@"; }
cmp() { "$fixture_cmp" "$@"; }
timeout() { shift; "$@"; }
sleep() { SECONDS=$((SECONDS + 5)); }
replay() {
  local key="$1" out="$2" format="$3" index expected status body=''
  IFS= read -r index < cursor
  index=$((index + 1))
  printf '%s\n' "$index" > cursor
  printf '%s\n' "$key" >> calls
  if [[ ! -f "reply-$index" ]]; then printf '意外请求：%s\n' "$key" >&2; return 91; fi
  {
    IFS= read -r expected
    IFS= read -r status
    IFS= read -r -d '' body || :
  } < "reply-$index"
  if [[ "$key" != "$expected" ]]; then
    printf '请求不符：%s；应为：%s\n' "$key" "$expected" >&2; return 91
  fi
  if [[ "$out" == - ]]; then printf '%s' "$body"; else printf '%s' "$body" > "$out"; fi
  if [[ -n "$format" ]]; then
    printf '%s' "$status"
    if [[ "$format" == *content-disposition* ]]; then printf '\tattachment;'; fi
  fi
}
gh() {
  [[ "$1" == api ]] || return 91
  shift
  local method=GET endpoint='' fields=''
  while (( $# )); do
    case "$1" in
      --method) method="$2"; shift ;;
      --paginate) ;;
      -F|-f) fields+=" $2"; shift ;;
      -*) return 91 ;;
      *) endpoint="$1" ;;
    esac
    shift
  done
  replay "gh $method $endpoint$fields" - ''
}
curl() {
  local method=GET url='' out=- format='' auth='' file=''
  while (( $# )); do
    case "$1" in
      -X) method="$2"; shift ;;
      -o) out="$2"; shift ;;
      -w) format="$2"; shift ;;
      -H) if [[ "$2" == [Aa]uthorization:* ]]; then auth='授权 '; fi; shift ;;
      -F) file=" $2"; shift ;;
      --max-time|--retry|--retry-delay|--retry-max-time|--proto-redir|--speed-limit|--speed-time)
        shift ;;
      http://*|https://*) url="$1" ;;
      -*) ;;
      *) return 91 ;;
    esac
    shift
  done
  replay "curl $auth$method $url$file" "$out" "$format"
}
`

/** @typedef {[request: string, body: unknown, status?: number]} ReleaseReply */

/** @param {ReleaseReply[]} replies */
function runRelease(script, replies, { env = {}, mirror = false } = {}) {
  const temp = new URL('.ai/temp/', repo)
  mkdirSync(temp, { recursive: true })
  const root = mkdtempSync(fileURLToPath(new URL('ci-release-fixture-', temp)))
  try {
    for (const name of ['calls', 'output']) writeFileSync(join(root, name), '')
    writeFileSync(join(root, 'cursor'), '0\n')
    for (const [i, [key, body, status = 200]] of replies.entries()) {
      writeFileSync(
        join(root, `reply-${i + 1}`),
        `${key}\n${status}\n${typeof body === 'string' ? body : JSON.stringify(body)}`,
      )
    }
    if (mirror) {
      mkdirSync(join(root, 'github-public'))
      writeFileSync(join(root, 'github-public', ASSET), tarBytes)
      writeFileSync(join(root, 'github-public', SUMS), sumsBytes)
    }
    const result = runBash(['-e', '-o', 'pipefail', '-c', `${releaseReplay}\n${script}`], {
      cwd: root,
      env: {
        ...release.env,
        TAG: tag,
        TAG_REF: `refs/tags/${tag}`,
        TAG_OBJECT: tagObject,
        SHA: tagObject,
        RELEASE_ID: String(prerelease.id),
        TAR_DIGEST: tarDigest,
        SUMS_DIGEST: sumsDigest,
        PROMOTE_ONLY: 'false',
        SYNC_ONLY: 'false',
        GITHUB_API_URL: githubApi,
        GITHUB_SERVER_URL: githubSite,
        GITHUB_REPOSITORY: githubRepo,
        GH_TOKEN: '',
        GITEE_REPO: giteeRepo,
        GITEE_TOKEN: 'fixture',
        RUNNER_TEMP: '.',
        TMPDIR: '.',
        GITHUB_OUTPUT: 'output',
        ...env,
      },
    })
    const lines = (name) =>
      readFileSync(join(root, name), 'utf8').trim().split('\n').filter(Boolean)
    return { ...result, calls: lines('calls'), outputs: lines('output') }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const windowsWithoutJq =
  process.platform === 'win32' &&
  process.env.GITHUB_ACTIONS !== 'true' &&
  runBash(['-c', 'type -P jq']).status !== 0

// 用真实 jq 执行发布过滤式；只有本机 Windows 缺 jq 时跳过 Bash 回放。
describe.skipIf(windowsWithoutJq)('发布流程的离线读写回放（需要 jq）', () => {
  const otherDigest = hash('sha256', badSums)
  it.each([
    { label: '两项通过', metadata: prerelease },
    { label: '尚未不可变', metadata: { ...prerelease, immutable: false }, lockedError: true },
    { label: '补镜像不接受预发布', metadata: prerelease, syncOnly: true, lockedError: true },
    {
      label: '摘要文件字节不符',
      metadata: {
        ...prerelease,
        assets: [assets[0], { ...assets[1], digest: `sha256:${otherDigest}` }],
      },
      expectedDigest: otherDigest,
    },
  ])('匿名验收：$label', ({ metadata, lockedError, syncOnly, expectedDigest }) => {
    /** @type {ReleaseReply[]} */
    const replies = [
      [`curl GET ${githubApi}/${releaseTag}`, metadata],
      [`curl GET ${assets[0].browser_download_url}`, tarBytes],
      [`curl GET ${assets[1].browser_download_url}`, sumsBytes],
    ]
    const result = runRelease(releaseStep('verify-public', 'github_public'), replies, {
      env: { SYNC_ONLY: String(!!syncOnly), SUMS_DIGEST: expectedDigest ?? sumsDigest },
    })
    const success = !lockedError && !expectedDigest
    expect(result.status, result.stderr || result.stdout).toBe(success ? 0 : 1)
    expect(result.calls).toEqual(replies.slice(0, lockedError ? 1 : 3).map(([request]) => request))
    if (lockedError) expect(result.stdout).toContain('尚未公开或未锁定')
    expect(result.outputs.sort()).toEqual(
      success
        ? [`release_id=${prerelease.id}`, `sums_digest=${sumsDigest}`, `tar_digest=${tarDigest}`]
        : [],
    )
  })

  const promoteScript = () => releaseStep('promote', '核对不可变 Release 身份并串行推进最新版')
  const candidateEndpoint = `${github}/releases/${prerelease.id}`
  /** @returns {ReleaseReply[]} */
  const candidateReads = (candidate) => [
    [
      `gh GET ${github}/git/ref/tags/${tag}`,
      { ref: `refs/tags/${tag}`, object: { sha: tagObject } },
    ],
    [`gh GET ${candidateEndpoint}`, candidate],
  ]

  it.each([
    { label: '不可变状态失效', candidate: { ...prerelease, immutable: false } },
    {
      label: '资产摘要不符',
      candidate: { ...prerelease, assets: [assets[0], { ...assets[1], digest: assets[0].digest }] },
    },
  ])('提升时不写入：$label', ({ candidate }) => {
    const replies = candidateReads(candidate)
    const result = runRelease(promoteScript(), replies)
    expect(result.status, result.stderr || result.stdout).toBe(1)
    expect(result.stdout).toContain('GitHub Release 不再匹配已验收的不可变资产')
    expect(result.calls).toEqual(replies.map(([request]) => request))
  })

  it.each([
    { label: '目标稳定版', after: stable, resultCode: 0 },
    { label: '其他 tag', after: { ...stable, tag_name: 'v0.1.0' }, resultCode: 1 },
    { label: '目标仍是预发布', after: prerelease, resultCode: 1 },
  ])('首次设置 latest 后匿名读回：$label', ({ after, resultCode }) => {
    /** @type {ReleaseReply[]} */
    const replies = [
      ...candidateReads(prerelease),
      [`curl GET ${latest}`, {}, 404],
      [`gh GET ${github}/releases?per_page=100`, [prerelease]],
      [`gh PATCH ${candidateEndpoint} prerelease=false make_latest=true`, stable],
      [`curl GET ${latest}`, after],
    ]
    const result = runRelease(promoteScript(), replies)
    expect(result.calls.slice(0, replies.length)).toEqual(replies.map(([request]) => request))
    expect(result.status, result.stderr || result.stdout).toBe(resultCode)
  })

  it('latest 短暂仍返回旧版本时继续重读，不误报失败', () => {
    const oldStable = { ...stable, id: 16, tag_name: 'v0.1.0' }
    /** @type {ReleaseReply[]} */
    const replies = [
      ...candidateReads(prerelease),
      [`curl GET ${latest}`, {}, 404],
      [`gh GET ${github}/releases?per_page=100`, [prerelease]],
      [`gh PATCH ${candidateEndpoint} prerelease=false make_latest=true`, stable],
      [`curl GET ${latest}`, oldStable],
      [`curl GET ${latest}`, stable],
    ]
    const result = runRelease(promoteScript(), replies)
    expect(result.calls).toEqual(replies.map(([request]) => request))
    expectSuccess(result)
  })

  it('同 tag 已是匹配的稳定 latest 时只读，不重复 PATCH', () => {
    /** @type {ReleaseReply[]} */
    const replies = [...candidateReads(stable), [`curl GET ${latest}`, stable]]
    const result = runRelease(promoteScript(), replies)
    expectSuccess(result)
    expect(result.calls).toEqual(replies.map(([request]) => request))
  })

  it.each([
    { label: '两项一致', finalSums: sumsBytes, resultCode: 0 },
    { label: '摘要文件不符', finalSums: badSums, resultCode: 1 },
  ])('Gitee 补传缺失附件后重新匿名读两项：$label', ({ finalSums, resultCode }) => {
    const api = `https://gitee.com/api/v5/repos/${giteeRepo}`
    const download = `https://gitee.com/${giteeRepo}/releases/download/${tag}`
    const attach = `${api}/releases/21/attach_files`
    const tarUrl = `${download}/${ASSET}`
    const sumsUrl = `${download}/${SUMS}`
    /** @type {ReleaseReply[]} */
    const replies = [
      [`curl 授权 GET ${api}`, {}],
      [`curl 授权 GET ${api}/releases/tags/${tag}`, { id: 21, tag_name: tag, prerelease: false }],
      [
        `curl 授权 GET ${attach}?per_page=100&page=1`,
        [{ id: 31, name: ASSET, size: assets[0].size, browser_download_url: tarUrl }],
      ],
      [`curl GET ${tarUrl}`, tarBytes],
      [`curl GET ${sumsUrl}`, '', 404],
      [`curl 授权 POST ${attach} file=@./github-public/${SUMS}`, '', 201],
      [`curl GET ${tarUrl}`, tarBytes],
      [`curl GET ${sumsUrl}`, finalSums],
    ]
    const result = runRelease(releaseStep('sync-gitee', '逐项核验并补齐 Gitee 公共附件'), replies, {
      mirror: true,
    })
    expect(result.calls).toEqual(replies.map(([request]) => request))
    expect(result.status, result.stderr || result.stdout).toBe(resultCode)
  })
})
