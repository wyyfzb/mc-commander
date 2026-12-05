import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  findForeignResolved,
  isPayloadPath,
  PAYLOAD,
  projectRuntimeLock,
  requiredInstallHelpers,
  requiredPayloadFiles,
  runtimePackageJson,
  runtimeServerPackageJson,
} from './stage-payload.mjs'

const assetName = 'mc-commander-server.tar.gz'
const repo = fileURLToPath(new URL('../../', import.meta.url))

export function checkArchiveDigest(bytes, sums) {
  const hit = /^([a-f0-9]{64}) [ *]mc-commander-server\.tar\.gz\r?\n?$/.exec(sums)
  if (!hit || hit[0] !== sums || createHash('sha256').update(bytes).digest('hex') !== hit[1]) {
    throw new Error('最终压缩包与 SHA256SUMS.txt 不匹配')
  }
}

/** npm 在解包后才创建契约包链接，归档成员只能是目录或常规文件。 */
export function checkArchiveEntries(names, types) {
  const entries = new Map()
  if (names.length !== types.length) throw new Error('无法核对归档成员类型')
  for (const [i, raw] of names.entries()) {
    const type = types[i]
    const directory = type === 'd'
    if (!directory && type !== '-') throw new Error(`归档成员不是常规文件或目录：${raw}`)
    const root = directory && (raw === '.' || raw === './')
    const relative = raw.replace(/^\.\//, '')
    const name = root ? '' : directory ? relative.replace(/\/$/, '') : relative
    if (!root && !isPayloadPath(name, directory))
      throw new Error(`归档成员不在载荷白名单内：${raw}`)
    if (entries.has(name)) throw new Error(`归档成员重复：${raw}`)
    entries.set(name, type)
  }
  for (const name of entries.keys()) {
    for (
      let parent = path.posix.dirname(name);
      parent !== '.';
      parent = path.posix.dirname(parent)
    ) {
      if (entries.get(parent) === '-') throw new Error(`归档成员的父路径不是目录：${name}`)
    }
  }
  for (const required of requiredPayloadFiles) {
    if (entries.get(required) !== '-') throw new Error(`归档缺少文件：${required}`)
  }
}

export function checkArchiveStructure(bytes) {
  const list = (format) =>
    execFileSync('tar', [format, '-'], {
      input: bytes,
      encoding: 'utf8',
      env: tarEnvironment(),
    })
      .replace(/\r?\n$/, '')
      .split(/\r?\n/)
  checkArchiveEntries(
    list('-tzf'),
    list('-tvzf').map((line) => line[0]),
  )
}

function tarEnvironment() {
  const { TAR_OPTIONS: _tarOptions, ...env } = process.env
  return { ...env, LC_ALL: 'C' }
}

function checkRuntimeLock(dir, tag) {
  const read = (root, filename) => JSON.parse(fs.readFileSync(path.join(root, filename), 'utf8'))
  const server = read(dir, 'package.json')
  const vendor = read(dir, `${PAYLOAD.schemasDirName}/package.json`)
  const lock = read(dir, 'package-lock.json')
  if (server.version !== tag.slice(1) || vendor.version !== server.version) {
    throw new Error('归档版本与发布 tag 不一致')
  }
  const sourceVendor = runtimePackageJson(read(repo, 'apps/schemas/package.json'))
  const sourceServer = runtimeServerPackageJson(
    read(repo, 'apps/server/package.json'),
    sourceVendor.name,
  )
  if (!isDeepStrictEqual(server, sourceServer) || !isDeepStrictEqual(vendor, sourceVendor)) {
    throw new Error('归档清单与同一提交生成的运行清单不一致')
  }
  const rootLock = read(repo, 'package-lock.json')
  if (!isDeepStrictEqual(lock, projectRuntimeLock(rootLock, sourceServer, sourceVendor))) {
    throw new Error('归档依赖锁与同一提交的生产依赖不一致')
  }
  const foreign = findForeignResolved(JSON.stringify(lock))
  if (foreign.length) throw new Error(`归档依赖来源不受支持：${foreign.join('、')}`)
}

async function getPort() {
  const socket = createServer()
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(0, '127.0.0.1', () => resolve(undefined))
  })
  const address = socket.address()
  await new Promise((resolve) => socket.close(() => resolve(undefined)))
  if (!address || typeof address === 'string') throw new Error('无法分配回环端口')
  return address.port
}

/** @param {RequestInit} options */
async function request(base, resource, options = {}, expectedStatus = 200) {
  const response = await fetch(`${base}${resource}`, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
  })
  if (response.status !== expectedStatus) {
    throw new Error(`${resource} 返回 HTTP ${response.status}，预期 ${expectedStatus}`)
  }
  return response
}

const sqliteProbe = `
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE smoke (value INTEGER)');
    db.prepare('INSERT INTO smoke VALUES (?)').run(1);
    if (db.prepare('SELECT value FROM smoke').get().value !== 1) throw new Error('SQLite 读写结果不符');
  } finally {
    db.close();
  }
`

function isolatedEnvironment(work) {
  const systemKeys = new Set([
    'path',
    'pathext',
    'home',
    'userprofile',
    'systemroot',
    'windir',
    'comspec',
  ])
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => systemKeys.has(key.toLowerCase())),
    ),
    TMPDIR: work,
    TEMP: work,
    TMP: work,
  }
}

export function checkInstallHelpers(dir, work) {
  const bash = process.env.BASH_BIN || 'bash'
  const options = { cwd: dir, env: isolatedEnvironment(work), timeout: 15_000 }
  for (const helper of requiredInstallHelpers) {
    const source = fs.readFileSync(path.join(dir, helper), 'utf8')
    if (!source.trim()) throw new Error(`首装 helper 为空：${helper}`)
    execFileSync(bash, ['-n', helper], options)
  }
  const updater = 'src/services/panel-update.sh'
  const source = fs.readFileSync(path.join(dir, updater), 'utf8')
  if (!source.split(/\r?\n/).includes('readonly MCS_UPDATE_CAPABILITIES=boot-gate-and-public-v1')) {
    throw new Error('面板更新 helper 缺少事务启动保护')
  }
  const entries = execFileSync(
    bash,
    [updater, '--public-entries', path.resolve(dir, PAYLOAD.publicDir)],
    {
      ...options,
      encoding: 'utf8',
    },
  )
  const paths = entries.trim().split(/\r?\n/)
  if (paths.some((entry) => !/^\/assets\/[\w.-]+\.js$/.test(entry))) {
    throw new Error('面板更新 helper 未返回有效的首页入口')
  }
  return paths
}

function checkSqlite(dir, work) {
  execFileSync(process.execPath, ['-e', sqliteProbe], {
    cwd: dir,
    env: isolatedEnvironment(work),
    stdio: 'inherit',
    timeout: 15_000,
  })
  console.log('最终产物 SQLite 读写通过')
}

async function checkPanel(dir, work, expected, entries) {
  const port = await getPort()
  const base = `http://127.0.0.1:${port}`
  const apiKey = randomBytes(32).toString('hex')
  const output = path.join(work, 'panel.log')
  const log = fs.openSync(output, 'w', 0o600)
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: dir,
    stdio: ['ignore', log, log],
    env: {
      ...isolatedEnvironment(work),
      HOST: '127.0.0.1',
      PORT: String(port),
      NODE_ENV: 'production',
      TLS_ENABLED: 'false',
      PANEL_BACKUP_ENABLED: 'false',
      API_KEY_HASH: createHash('sha256').update(apiKey).digest('hex'),
      SETUP_TOKEN: randomBytes(32).toString('hex'),
    },
  })
  fs.closeSync(log)
  let launchError = ''
  child.once('error', (err) => {
    launchError = err.message
  })
  const exited = new Promise((resolve) => child.once('close', resolve))
  try {
    const deadline = Date.now() + 30_000
    let last = ''
    while (Date.now() < deadline) {
      if (launchError || child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`面板未能启动：${launchError || child.exitCode || child.signalCode}`)
      }
      try {
        const health = await (await request(base, '/health')).json()
        if (
          health.status !== 'ok' ||
          health.data?.status !== 'ok' ||
          health.data?.version !== expected
        ) {
          throw new Error(`面板未返回目标版本 ${expected}`)
        }
        const page = await request(base, '/')
        if (!page.headers.get('content-type')?.includes('text/html'))
          throw new Error('首页不是 HTML')
        const publicDir = path.join(dir, PAYLOAD.publicDir)
        if (
          !Buffer.from(await page.arrayBuffer()).equals(
            fs.readFileSync(path.join(publicDir, 'index.html')),
          )
        ) {
          throw new Error('首页内容与候选产物不一致')
        }
        for (const entry of entries) {
          const script = await request(base, entry)
          if (!/javascript|ecmascript/i.test(script.headers.get('content-type') ?? '')) {
            throw new Error('入口未返回 JavaScript')
          }
          if (
            !Buffer.from(await script.arrayBuffer()).equals(
              fs.readFileSync(path.join(publicDir, entry.slice(1))),
            )
          ) {
            throw new Error(`入口内容与候选产物不一致：${entry}`)
          }
        }
        const auth = await (await request(base, '/api/v1/auth/status')).json()
        if (
          auth.status !== 'ok' ||
          auth.data?.hasPassword !== false ||
          auth.data.setupTokenRequired !== true
        ) {
          throw new Error('首次访问未返回设密向导所需的认证状态')
        }
        const capabilitiesPath = '/api/v1/auth/capabilities'
        await (await request(base, capabilitiesPath, {}, 401)).body?.cancel()
        const capabilities = await (
          await request(base, capabilitiesPath, { headers: { 'X-API-Key': apiKey } })
        ).json()
        if (capabilities.status !== 'ok' || capabilities.data?.apiKeyEnabled !== true) {
          throw new Error('有效的 API Key 未能读取认证能力')
        }
        console.log(
          `最终产物冒烟通过：v${expected}、首页 HTML、入口 JavaScript 及认证（公开、未授权、已授权）`,
        )
        return
      } catch (error) {
        last = String(error)
        await delay(250)
      }
    }
    throw new Error(`30 秒内未通过面板检查：${last}`)
  } catch (error) {
    console.error(fs.readFileSync(output, 'utf8').slice(-8000))
    throw error
  } finally {
    child.kill('SIGTERM')
    await Promise.race([exited, delay(3000, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null && !launchError) child.kill('SIGKILL')
    await exited
  }
}

async function main(archive, sumsFile, tag) {
  if (
    !archive ||
    !sumsFile ||
    !/^v\d+\.\d+\.\d+$/.test(tag ?? '') ||
    path.basename(archive) !== assetName
  ) {
    throw new Error(
      `用法：node tools/deploy/release-smoke.mjs <${assetName}> <SHA256SUMS.txt> <tag>`,
    )
  }
  const work = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mcc-release-smoke-'))
  try {
    // 不能让 Node 从工作区上层补齐归档未安装的依赖。
    const relative = path.relative(fs.realpathSync(repo), work)
    if (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
      throw new Error('冒烟目录必须位于工作区外')
    }
    const bytes = fs.readFileSync(archive)
    checkArchiveDigest(bytes, fs.readFileSync(sumsFile, 'utf8'))
    checkArchiveStructure(bytes)
    const dir = path.join(work, 'unpacked')
    fs.mkdirSync(dir)
    execFileSync('tar', ['-xzf', '-', '--no-same-owner', '--no-same-permissions'], {
      input: bytes,
      cwd: dir,
      env: tarEnvironment(),
    })
    checkRuntimeLock(dir, tag)
    const entries = checkInstallHelpers(dir, work)
    const npmEnv = {
      ...isolatedEnvironment(work),
      NPM_CONFIG_USERCONFIG: path.join(work, 'user.npmrc'),
      NPM_CONFIG_GLOBALCONFIG: path.join(work, 'global.npmrc'),
      NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org',
    }
    execFileSync(process.execPath, [path.join(repo, 'tools/ci/audit-production.mjs'), dir], {
      env: npmEnv,
      stdio: 'inherit',
      timeout: 180_000,
    })
    execFileSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund', {
      cwd: dir,
      env: npmEnv,
      shell: true,
      stdio: 'inherit',
      timeout: 180_000,
    })
    checkSqlite(dir, work)
    await checkPanel(dir, work, tag.slice(1), entries)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

if (import.meta.main) await main(...process.argv.slice(2))
