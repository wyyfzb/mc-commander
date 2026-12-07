#!/usr/bin/env node
/**
 * 发布载荷组装器（staging）——产物组成的**唯一声明处**。
 *
 * 为什么必须是白名单：排除清单默认放行，仓库里新增的开发文件会自动随包发出；
 * 而白名单是默认拒绝，未登记的文件一律 fail-closed。发布包是「可运行运行时的安装载荷」，
 * 判据是「谁消费它」——① 运行时进程 ② 安装过程 ③ 目标机运维者，三者都解释不了的就不进。
 *
 * 用法（发布流程与本地直传打包共用同一份实现）：
 *   node tools/deploy/stage-payload.mjs --out <目录> [--source worktree|head]
 *
 * 前置：依赖已安装（根 `npm ci`）。前端与契约包产物由本脚本现场构建（不信任既有 dist）。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SCHEMAS_WORKSPACE = 'apps/schemas'
const SERVER_WORKSPACE = 'apps/server'
const schemasName = JSON.parse(
  fs.readFileSync(path.join(REPO, SCHEMAS_WORKSPACE, 'package.json'), 'utf8'),
).name

/**
 * 载荷白名单：产物里允许出现的**全部**路径。
 * 判据是「谁消费它」——① 运行时进程 ② 安装过程 ③ 目标机运维者；三者都解释不了的就不进。
 *   - `.env.example`：安装脚本据此生成 `.env`（只能带模板，绝不能带真 `.env`）
 *   - `package.json`：运行时版本单一来源（utils/version.js 等读它）+ 安装依赖声明
 *   - `package-lock.json`：由仓库根锁投影，保留生产依赖的实际解析结果
 *   - `src/**`：运行时全部代码（入口 `src/index.js`，也可 `npm start`）
 *   - `public/**`：前端构建产物（面板 UI + PWA，安装时不再构建）
 *   - `mc-schemas/package.json`：随包交付的契约包清单
 *   - `mc-schemas/dist/index.js`：契约包的运行时入口
 */
export const PAYLOAD = {
  serverFiles: ['.env.example', 'package.json'],
  serverDirs: ['src'],
  publicDir: 'public',
  publicFrom: 'apps/web/dist',
  schemasFiles: ['package.json', 'dist/index.js'],
  generatedFiles: ['package-lock.json'],
  schemasDirName: 'mc-schemas',
}

const exactFiles = [
  ...PAYLOAD.serverFiles,
  ...PAYLOAD.generatedFiles,
  ...PAYLOAD.schemasFiles.map((file) => `${PAYLOAD.schemasDirName}/${file}`),
]
const trees = [...PAYLOAD.serverDirs, PAYLOAD.publicDir]
const excludedSegments = new Set([
  '',
  '.',
  '..',
  '.env',
  '.npmrc',
  'var',
  'node_modules',
  'tests',
  'coverage',
])

export const requiredInstallHelpers = [
  'src/services/panel-update.sh',
  'src/services/panel-removal.sh',
  'src/services/panel-migrate-data.sh',
]

export const requiredPayloadFiles = [
  ...exactFiles,
  ...requiredInstallHelpers,
  'src/index.js',
  `${PAYLOAD.publicDir}/index.html`,
]

export function isPayloadPath(rel, directory = false) {
  if (
    /[\\:]/.test(rel) ||
    Array.from(rel).some((character) => character < ' ' || character === '\x7f') ||
    rel.split('/').some((part) => excludedSegments.has(part)) ||
    rel.endsWith('.tsbuildinfo') ||
    rel.endsWith('/package-lock.json')
  )
    return false
  return directory
    ? trees.some((root) => rel === root || rel.startsWith(`${root}/`)) ||
        exactFiles.some((file) => file.startsWith(`${rel}/`))
    : exactFiles.includes(rel) || trees.some((root) => rel.startsWith(`${root}/`))
}
/**
 * 服务端对契约包的导入必须都能在构建出的 dist 上解析成功，否则装入用户机后模块链接
 * 就失败（`does not provide an export named ...`），面板进程起不来——这条只在运行时暴露。
 *
 * 判定方式是**真实模块链接**，不是正则文本匹配：Node 自己解析 import/export，
 * 覆盖 `import {}`、`import D, {}`、`export {} from`、注释里的假 import 等全部形态。
 * 在子进程里跑并把 dist 的真实导出喂进去，链接失败即报错，报错里带缺失的名字。
 */
export function findUnlinkableContractImports(files, distFile) {
  const payload = JSON.stringify({ files, distFile, schemasName })
  const script = `
    import vm from 'node:vm'
    import { readFileSync } from 'node:fs'
    import { pathToFileURL } from 'node:url'
    // process.argv = [node, runner.mjs, payload.json]
    const { files, distFile, schemasName } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
    ;(async () => {
      // 真导出：直接 import 构建好的 dist，导出集合以运行时为准
      const ns = await import(pathToFileURL(distFile).href)
      // 导出集合原样照搬，default 也留着：服务端若用默认导入而 dist 没有 default，
      // 那本来就是装到用户机上会崩的写法，不该被判定器放过
      const synthetic = new vm.SyntheticModule(
        Object.keys(ns),
        function () {
          for (const k of this.names) this.setExport(k, ns[k])
        },
        { identifier: schemasName },
      )
      await synthetic.link(() => {})
      // 非契约来源一律放行：抛错会让整个文件被跳过，于是「文件里还有一处真契约缺失」
      // 就永远看不见了（文件里几乎总有其它 import）。放行意味着**只判契约包**，
      // 其它来源的名字由 Node 自己报，不在本自检的判定面内。
      // 名字来源：链接报错会逐个点名缺哪个导出，补上再试，直到这个来源不再报错。
      const known = new Map()
      const missingExport = /^The requested module '([^']+)' does not provide an export named '([^']+)'$/
      const bad = []
      for (const f of files) {
        for (;;) {
          const stubs = new Map()
          try {
            // SourceTextModule 链接失败后不能复用；同一轮的同名导入必须共用一个模块。
            const mod = new vm.SourceTextModule(f.code, { identifier: f.rel })
            await mod.link((spec) => {
              if (spec === schemasName) return synthetic
              if (!stubs.has(spec)) {
                stubs.set(spec, new vm.SyntheticModule([...(known.get(spec) ?? [])], () => {}, { identifier: spec }))
              }
              return stubs.get(spec)
            })
            break
          } catch (err) {
            const reason = String(err && err.message)
            const [, spec, name] = reason.match(missingExport) ?? []
            if (!spec || !stubs.has(spec) || known.get(spec)?.has(name)) {
              bad.push({ rel: f.rel, reason })
              break
            }
            if (!known.has(spec)) known.set(spec, new Set())
            known.get(spec).add(name)
          }
        }
      }
      process.stdout.write(JSON.stringify(bad))
    })().catch((e) => {
      process.stderr.write(String(e && e.stack || e))
      process.exit(1)
    })
  `
  // 载荷可达 10 MB 级，命令行会撞 E2BIG ⇒ 脚本与数据都走临时文件
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-link-'))
  try {
    const runner = path.join(dir, 'link.mjs')
    const data = path.join(dir, 'payload.json')
    fs.writeFileSync(runner, `${script}\n`)
    fs.writeFileSync(data, payload)
    const out = execFileSync(process.execPath, ['--experimental-vm-modules', runner, data], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    })
    return JSON.parse(out)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export function findViolations(relPaths) {
  return relPaths.filter((rel) => !isPayloadPath(rel))
}

export function runtimeServerPackageJson(pkg, vendorName, nodeVersion) {
  const { scripts, devDependencies: _devDependencies, ...runtime } = pkg
  if (runtime.dependencies?.[vendorName] !== '*') {
    throw new Error('服务端与契约包必须通过 workspace 链接')
  }
  if (!scripts?.start) throw new Error('服务端缺少 npm start 入口')
  const engines = nodeVersion
    ? { ...(runtime.engines ?? {}), node: `>=${nodeVersion}` }
    : runtime.engines
  return {
    ...runtime,
    ...(engines ? { engines } : {}),
    // README 的手动启动入口与 systemd 的直接入口指向同一个文件。
    scripts: { start: scripts.start },
    dependencies: { ...runtime.dependencies, [vendorName]: `file:./${PAYLOAD.schemasDirName}` },
  }
}

const dependencyFields = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
]

/** 契约包随载荷保留运行期依赖，删除指向未交付源码的 types 入口。 */
export function runtimePackageJson(pkg) {
  const keep = [
    'name',
    'version',
    'description',
    'type',
    'main',
    'license',
    'engines',
    ...dependencyFields,
  ]
  const out = Object.fromEntries(
    keep.filter((key) => pkg[key] !== undefined).map((key) => [key, pkg[key]]),
  )
  // exports 只留运行期入口：types 指向 src/，而 src/ 不进产物，留着就是死指针
  out.exports = { '.': { default: pkg.main ?? './dist/index.js' } }
  return out
}

/**
 * lock 里所有 `resolved` 必须落在公共 registry 上。
 *
 * 判据是「用户机上能不能解析到」：打包机的 npm registry 是可变的（可能指向内网镜像），
 * 而 `npm ci` 严格按 lock 的 `resolved` 取包，不匹配用户配置的 registry 时不会替换。
 * 内网域名在用户机上不存在 ⇒ 装不上。故这里 fail-closed，而不是信任生成参数。
 */
export function findForeignResolved(lockText, allowedHost = 'registry.npmjs.org') {
  // 按条目判，不用全文正则抓 resolved：判据要的是「这一条是不是本地链接」，只有
  // 条目级才看得见 link 标志。
  //
  // 本地链接条目形如 {"resolved": "mc-schemas", "link": true}——指向产物内的 vendor
  // 目录，装机时随包就在盘上，不经 registry。它的 resolved 是裸相对路径、解析不出
  // host，按 host 比对会判成外域而中止打包。
  //
  // 解析成对象再遍历：lock 条目里可以出现嵌套对象（engines / dependencies 等），
  // 用 `[^{}]` 圈范围的正则会在嵌套时整体匹配失败，把带嵌套对象的坏条目静默漏掉。
  let lock
  try {
    lock = JSON.parse(lockText)
  } catch {
    return ['package-lock.json 不是合法 JSON']
  }
  if (!lock?.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) {
    return ['package-lock.json 缺少有效的 packages']
  }
  const bad = []
  for (const [name, entry] of Object.entries(lock.packages)) {
    const resolved = entry?.resolved
    if (entry?.link === true) {
      if (resolved !== PAYLOAD.schemasDirName) bad.push(`${name}: ${resolved}`)
      continue
    }
    if (resolved === undefined) continue
    try {
      const url = new URL(resolved)
      if (url.protocol === 'https:' && url.host === allowedHost && !url.username && !url.password)
        continue
    } catch {
      // npm 的本地路径不含 registry，只有随包契约链接例外。
    }
    bad.push(`${name}: ${resolved}`)
  }
  return bad
}

function nestedPackage(from, name) {
  return `${from ? `${from}/` : ''}node_modules/${name}`
}

function resolveLocked(packages, from, name) {
  for (let base = from; ; ) {
    const key = nestedPackage(base, name)
    const item = packages[key]
    if (item) return item.link ? item.resolved : key
    if (!base) return undefined
    const nested = base.lastIndexOf('/node_modules/')
    base =
      nested !== -1
        ? base.slice(0, nested)
        : base.startsWith('node_modules/')
          ? ''
          : path.posix.dirname(base)
    if (base === '.') base = ''
  }
}

function productionEdges(pkg) {
  const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = pkg
  return Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies }).map(
    (name) => ({
      name,
      optional: Boolean(
        optionalDependencies?.[name] ||
          (!dependencies?.[name] && peerDependenciesMeta?.[name]?.optional),
      ),
      peer: Boolean(
        peerDependencies?.[name] && !dependencies?.[name] && !optionalDependencies?.[name],
      ),
    }),
  )
}

/** 保留各条依赖边实际解析到的版本；只改独立载荷所需的 node_modules 布局。 */
export function projectRuntimeLock(workspaceLock, server, vendor) {
  const input = workspaceLock.packages
  if (
    workspaceLock.lockfileVersion !== 3 ||
    !input?.[SERVER_WORKSPACE] ||
    !input[SCHEMAS_WORKSPACE]
  ) {
    throw new Error('发布需要 npm workspace 的 v3 锁文件')
  }
  const vendorPath = PAYLOAD.schemasDirName
  const workspaceServer = input[SERVER_WORKSPACE]
  const workspaceVendor = input[SCHEMAS_WORKSPACE]
  const fileSpec = `file:./${vendorPath}`
  if (
    workspaceServer.dependencies?.[vendor.name] !== '*' ||
    server.dependencies?.[vendor.name] !== fileSpec ||
    input[nestedPackage('', vendor.name)]?.link !== true ||
    input[nestedPackage('', vendor.name)].resolved !== SCHEMAS_WORKSPACE ||
    resolveLocked(input, SERVER_WORKSPACE, vendor.name) !== SCHEMAS_WORKSPACE
  )
    throw new Error('载荷清单与 workspace 契约包链接不一致')
  const serverDeps = { ...workspaceServer.dependencies, [vendor.name]: fileSpec }
  for (const [runtime, locked, deps] of [
    [server, workspaceServer, serverDeps],
    [vendor, workspaceVendor, workspaceVendor.dependencies],
  ]) {
    if (
      runtime.name !== locked.name ||
      runtime.version !== locked.version ||
      !isDeepStrictEqual(runtime.dependencies, deps) ||
      dependencyFields.slice(1).some((key) => !isDeepStrictEqual(runtime[key], locked[key]))
    )
      throw new Error(`载荷清单与 workspace 锁不一致：${runtime.name}`)
  }

  const graph = new Map()
  function visit(key) {
    if (graph.has(key)) return
    if (!input[key]) throw new Error(`锁文件缺少依赖目标：${key}`)
    const edges = productionEdges(input[key]).flatMap(({ name, optional, peer }) => {
      const to = resolveLocked(input, key, name)
      if (!to && optional) return []
      if (!to) throw new Error(`锁文件缺少依赖：${key} → ${name}`)
      return [{ name, to, peer }]
    })
    graph.set(key, edges)
    for (const { to } of edges) visit(to)
  }
  visit(SERVER_WORKSPACE)

  const lockFields = ['name', 'version', 'license', 'engines', ...dependencyFields]
  const lockManifest = (pkg) =>
    Object.fromEntries(
      lockFields.filter((key) => Object.hasOwn(pkg, key)).map((key) => [key, pkg[key]]),
    )
  const packages = {
    '': lockManifest(server),
    [vendorPath]: lockManifest(vendor),
    [nestedPackage('', vendor.name)]: { resolved: vendorPath, link: true },
  }
  const origins = new Map([
    ['', SERVER_WORKSPACE],
    [vendorPath, SCHEMAS_WORKSPACE],
  ])
  function place(key, origin) {
    if (origins.has(key)) throw new Error(`发布依赖路径重复：${key}`)
    const { dev, devOptional, ...item } = input[origin]
    if (!item.version || !item.resolved || !item.integrity || item.link || dev) {
      throw new Error(`发布依赖没有已锁定的生产 tarball：${origin}`)
    }
    if (devOptional && item.optional) delete item.optional
    packages[key] = item
    origins.set(key, origin)
  }
  for (const { name, to } of graph.get(SERVER_WORKSPACE)) {
    if (to === SCHEMAS_WORKSPACE) continue
    place(nestedPackage('', name), to)
  }
  for (const key of graph.keys()) {
    if (key.startsWith('node_modules/') && !packages[key]) place(key, key)
  }
  for (const key of graph.keys()) {
    if (key === SERVER_WORKSPACE || key === SCHEMAS_WORKSPACE || key.startsWith('node_modules/'))
      continue
    const output = key.replace(/^(?:apps\/server|apps\/schemas)\//, '')
    if (!output.startsWith('node_modules/')) throw new Error(`发布未声明此 workspace 依赖：${key}`)
    if (!packages[output]) place(output, key)
  }

  // 直接依赖占根层；冲突版本下沉到请求它的包，不能覆盖直接依赖。
  for (const [from, origin] of origins) {
    for (const { name, to, peer } of graph.get(origin)) {
      if (origins.get(resolveLocked(packages, from, name)) === to) continue
      if (peer || from === '' || to === SCHEMAS_WORKSPACE || to === SERVER_WORKSPACE) {
        throw new Error(`无法保留依赖解析：${origin} → ${to}`)
      }
      place(nestedPackage(from, name), to)
    }
  }
  for (const [from, origin] of origins) {
    for (const { name, to } of graph.get(origin)) {
      if (origins.get(resolveLocked(packages, from, name)) !== to) {
        throw new Error(`发布依赖边与根锁文件不一致：${origin} → ${to}`)
      }
    }
  }
  return {
    name: server.name,
    version: server.version,
    lockfileVersion: 3,
    requires: true,
    packages,
  }
}

function assertPublicLock(dir) {
  const lockPath = path.join(dir, 'package-lock.json')
  const bad = findForeignResolved(fs.readFileSync(lockPath, 'utf8'))
  if (bad.length) {
    throw new Error(
      `载荷 lock 里有 ${bad.length} 条依赖指向非公共 registry（用户机上解析不到）：\n  ` +
        `${bad.slice(0, 5).join('\n  ')}${bad.length > 5 ? '\n  …' : ''}`,
    )
  }
}

function sh(cmd, args, opts = {}) {
  // Windows 上 npm 只有 .cmd 包装：Node 24 起 .cmd 必须经 shell 启动（否则 EINVAL）
  const viaShell = process.platform === 'win32' && cmd === 'npm'
  return execFileSync(cmd, args, {
    cwd: REPO,
    stdio: 'inherit',
    ...(viaShell ? { shell: true } : {}),
    ...opts,
  })
}

function copyInto(dest, src) {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name)
    const to = path.join(dest, entry.name)
    if (entry.isDirectory()) copyInto(to, from)
    else if (entry.isFile()) fs.copyFileSync(from, to)
    else throw new Error(`载荷源不是常规文件或目录：${from}`)
  }
}

function walkRel(root, prefix = '') {
  const out = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(rel, ...walkRel(path.join(root, entry.name), rel))
    else out.push(rel)
  }
  return out
}

/** 发布载荷的 Node 版本来自仓库根 .nvmrc；写入 package.json 的 engines.node，旧版更新脚本也允许该文件。 */
function readNodeRuntimeVersion(source) {
  const raw =
    source === 'head'
      ? execFileSync('git', ['show', 'HEAD:.nvmrc'], { cwd: REPO, encoding: 'utf8' })
      : fs.readFileSync(path.join(REPO, '.nvmrc'), 'utf8')
  const value = raw.trim().replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+$/.test(value)) {
    throw new Error(`.nvmrc 必须是完整三段版本（如 X.Y.Z），当前为「${value || '(空)'}」`)
  }
  return value
}

function parseArgs(argv) {
  const out = { out: null, source: 'worktree' }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out.out = argv[++i]
    else if (argv[i] === '--source') out.source = argv[++i]
  }
  if (!out.out) throw new Error('缺少 --out <目录>')
  if (!['worktree', 'head'].includes(out.source)) throw new Error(`未知 --source：${out.source}`)
  return out
}

function main() {
  const parsed = parseArgs(process.argv.slice(2))
  const out = /** @type {string} */ (/** @type {unknown} */ (parsed.out))
  const { source } = parsed
  const nodeRuntimeVersion = readNodeRuntimeVersion(source)
  const staging = path.resolve(REPO, out)
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true })

  if (source === 'head') {
    // ① HEAD 必须已有本布局：否则后面 git archive 只会给出 pathspec 报错，读不出「该做什么」
    try {
      execFileSync('git', ['cat-file', '-e', 'HEAD:apps/server/package.json'], {
        cwd: REPO,
        stdio: 'ignore',
      })
    } catch {
      throw new Error(
        'HEAD 里没有 apps/server/package.json：布局改造尚未提交，head 模式不可用（改用默认的 --source worktree）',
      )
    }
    // ② 产物由工作区构建 ⇒ 前端与契约包源码必须与 HEAD 一致，否则发出的 bundle 不是 HEAD 的
    const dirty = execFileSync(
      'git',
      [
        'status',
        '--porcelain',
        '--',
        'apps/web',
        SCHEMAS_WORKSPACE,
        '.nvmrc',
        'package.json',
        'package-lock.json',
      ],
      { cwd: REPO, encoding: 'utf8' },
    )
      .split('\n')
      .filter((l) => l.trim() && !l.trimEnd().endsWith('.md'))
    if (dirty.length) {
      throw new Error(
        `--source head 但存在会影响构建的未提交改动（拦截，避免把工作区内容当成 HEAD 发出）：\n  ${dirty.join('\n  ')}`,
      )
    }
  }

  // ① 服务端：白名单逐项拷贝（不是「拷整包再删」——默认拒绝）
  const serverSrc = path.join(REPO, 'apps/server')
  if (source === 'head') {
    // 只发已提交的那份：白名单路径全部从 HEAD 取（避免发出未提交内容）
    const paths = [
      ...PAYLOAD.serverFiles.map((f) => `apps/server/${f}`),
      ...PAYLOAD.serverDirs.map((d) => `apps/server/${d}`),
    ]
    const archive = execFileSync('git', ['archive', 'HEAD', ...paths], {
      cwd: REPO,
      maxBuffer: 1 << 28,
    })
    execFileSync('tar', ['-x', '-C', staging, '--strip-components=2'], {
      cwd: REPO,
      input: archive,
      stdio: ['pipe', 'inherit', 'inherit'],
    })
  } else {
    for (const f of PAYLOAD.serverFiles) {
      fs.copyFileSync(path.join(serverSrc, f), path.join(staging, f))
    }
    for (const d of PAYLOAD.serverDirs) {
      copyInto(path.join(staging, d), path.join(serverSrc, d))
    }
  }

  // 前端产物现场构建后注入 public/，不复用既有 dist。
  sh('npm', ['run', 'build', '-w', 'apps/web'])
  copyInto(path.join(staging, PAYLOAD.publicDir), path.join(REPO, PAYLOAD.publicFrom))

  // ③ 契约包：现场构建 dist，再按白名单内联
  sh('npm', ['run', 'build', '-w', 'apps/schemas'])
  const schemasSrc = path.join(REPO, 'apps/schemas')
  const schemasOut = path.join(staging, PAYLOAD.schemasDirName)
  fs.mkdirSync(schemasOut, { recursive: true })
  const schemasManifest =
    source === 'head'
      ? execFileSync('git', ['show', 'HEAD:apps/schemas/package.json'], {
          cwd: REPO,
          encoding: 'utf8',
        })
      : fs.readFileSync(path.join(schemasSrc, 'package.json'), 'utf8')
  fs.writeFileSync(path.join(schemasOut, 'package.json'), schemasManifest)
  for (const f of PAYLOAD.schemasFiles) {
    if (f === 'package.json') continue // 上面已按来源写入
    const from = path.join(schemasSrc, f)
    fs.mkdirSync(path.dirname(path.join(schemasOut, f)), { recursive: true })
    fs.copyFileSync(from, path.join(schemasOut, f))
  }

  // ③b 契约导入自检：产物里每个源文件都必须能与 dist 完成模块链接
  const serverJs = walkRel(path.join(staging, 'src'))
    .filter((rel) => rel.endsWith('.js'))
    .map((rel) => ({
      rel: `src/${rel}`,
      code: fs.readFileSync(path.join(staging, 'src', rel), 'utf8'),
    }))
  const unlinkable = findUnlinkableContractImports(
    serverJs,
    path.join(schemasOut, 'dist', 'index.js'),
  )
  if (unlinkable.length) {
    throw new Error(
      `产物里服务端无法与契约包完成模块链接（装入用户机后启动即失败）：\n  ${unlinkable
        .map((m) => `${m.rel}: ${m.reason}`)
        .join('\n  ')}`,
    )
  }

  // ④ 依赖改写：workspace 链接 -> 产物内相对引用；契约包清单收敛为运行期字段
  const vendorPkgPath = path.join(schemasOut, 'package.json')
  const vendorPkg = runtimePackageJson(JSON.parse(fs.readFileSync(vendorPkgPath, 'utf8')))
  const pkgPath = path.join(staging, 'package.json')
  const pkg = runtimeServerPackageJson(
    JSON.parse(fs.readFileSync(pkgPath, 'utf8')),
    vendorPkg.name,
    nodeRuntimeVersion,
  )
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
  fs.writeFileSync(vendorPkgPath, `${JSON.stringify(vendorPkg, null, 2)}\n`)

  const rootLock =
    source === 'head'
      ? execFileSync('git', ['show', 'HEAD:package-lock.json'], { cwd: REPO, encoding: 'utf8' })
      : fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf8')
  const runtimeLock = projectRuntimeLock(JSON.parse(rootLock), pkg, vendorPkg)
  fs.writeFileSync(
    path.join(staging, 'package-lock.json'),
    `${JSON.stringify(runtimeLock, null, 2)}\n`,
  )
  assertPublicLock(staging)

  const files = new Set()
  let bytes = 0
  for (const rel of walkRel(staging)) {
    const entry = fs.lstatSync(path.join(staging, rel))
    if (!(entry.isFile() || entry.isDirectory()) || !isPayloadPath(rel, entry.isDirectory())) {
      throw new Error(`产物出现白名单外的条目：${rel}`)
    }
    if (entry.isFile()) {
      files.add(rel)
      bytes += entry.size
    }
  }
  for (const required of requiredPayloadFiles) {
    if (!files.has(required)) throw new Error(`产物缺少文件：${required}`)
  }
  console.log(
    `载荷组装完成（来源：${source}）：${files.size} 个文件 / ${(bytes / 1024 / 1024).toFixed(1)} MB`,
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
