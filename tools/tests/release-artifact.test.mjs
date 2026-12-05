import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  checkArchiveDigest,
  checkArchiveEntries,
  checkArchiveStructure,
  checkInstallHelpers,
} from '../deploy/release-smoke.mjs'
import {
  projectRuntimeLock,
  runtimePackageJson,
  runtimeServerPackageJson,
} from '../deploy/stage-payload.mjs'

const required = [
  '.env.example',
  'package.json',
  'package-lock.json',
  'src/index.js',
  'src/services/panel-update.sh',
  'src/services/panel-removal.sh',
  'src/services/panel-migrate-data.sh',
  'src/services/panel-node-upgrade.sh',
  'public/index.html',
  'mc-schemas/package.json',
  'mc-schemas/dist/index.js',
]
const regular = required.map(() => '-')

function pack(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-artifact-test-'))
  try {
    for (const filename of files) {
      const file = path.join(dir, filename)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, '')
    }
    return execFileSync('tar', ['-czf', '-', '-C', dir, '.'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const sumsFor = (bytes) =>
  `${createHash('sha256').update(bytes).digest('hex')}  mc-commander-server.tar.gz\n`

describe('最终归档', () => {
  it('接受有真实摘要和完整结构的 tar.gz', () => {
    const bytes = pack(required)
    expect(() => checkArchiveDigest(bytes, sumsFor(bytes))).not.toThrow()
    expect(() => checkArchiveStructure(bytes)).not.toThrow()
  })

  it('拒绝不同内容的摘要或未指向发布资产的摘要', () => {
    const bytes = Buffer.from('验收样本')
    expect(() => checkArchiveDigest(bytes, sumsFor(Buffer.from('另一份样本')))).toThrow(/不匹配/)
    expect(() => checkArchiveDigest(bytes, sumsFor(bytes).replace('server', 'other'))).toThrow(
      /不匹配/,
    )
  })

  it('匹配摘要也不能放过缺少契约运行入口的 tar.gz', () => {
    const bytes = pack(required.filter((name) => name !== 'mc-schemas/dist/index.js'))
    checkArchiveDigest(bytes, sumsFor(bytes))
    expect(() => checkArchiveStructure(bytes)).toThrow('归档缺少文件：mc-schemas/dist/index.js')
  })

  it.each([
    ['public/coverage/report.html', '-', /不在载荷白名单内/],
    ['notes/', 'd', /不在载荷白名单内/],
    ['public/asset.js', 'l', /不是常规文件或目录/],
    ['public/asset.js', 'h', /不是常规文件或目录/],
    ['./src/index.js', '-', /归档成员重复/],
    ['src/index.js/metadata.json', '-', /父路径不是目录/],
  ])('拒绝不符合归档结构的成员 %s（%s）', (name, type, reason) => {
    expect(() => checkArchiveEntries([...required, name], [...regular, type])).toThrow(reason)
  })

  it.each([
    'panel-update.sh',
    'panel-removal.sh',
    'panel-migrate-data.sh',
    'panel-node-upgrade.sh',
  ])('归档缺少首装 helper %s 时阻断', (name) => {
    const missing = `src/services/${name}`
    const bytes = pack(required.filter((file) => file !== missing))
    expect(() => checkArchiveStructure(bytes)).toThrow(`归档缺少文件：${missing}`)
  })

  it('目录不能充当必需文件', () => {
    const types = regular.map((type, i) => (required[i] === 'public/index.html' ? 'd' : type))
    expect(() => checkArchiveEntries(required, types)).toThrow('归档缺少文件：public/index.html')
  })
})

describe('首装入口冒烟', () => {
  const updater = 'src/services/panel-update.sh'
  const updaterSource = fs.readFileSync(
    new URL(`../../apps/server/${updater}`, import.meta.url),
    'utf8',
  )

  it.each([
    { name: '使用归档内 updater 找到所有模块入口', entry: '真实字节', error: null },
    { name: '首页引用不存在的模块时阻断', entry: null, error: /--public-entries/ },
    { name: '缺少事务启动保护时阻断', entry: '真实字节', error: /缺少事务启动保护/ },
    { name: '首装脚本无法解析时阻断', entry: '真实字节', error: /-n.*panel-removal/ },
  ])('$name', ({ entry, error }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-helper-test-'))
    try {
      const write = (file, bytes) => {
        const location = path.join(dir, file)
        fs.mkdirSync(path.dirname(location), { recursive: true })
        fs.writeFileSync(location, bytes)
      }
      for (const file of required.filter((file) => file.startsWith('src/services/'))) {
        if (file === updater) {
          write(
            file,
            error?.source.includes('事务启动保护')
              ? updaterSource.replace(/^readonly MCS_UPDATE_CAPABILITIES=.*\n/m, '')
              : updaterSource,
          )
        } else {
          write(
            file,
            file.endsWith('panel-removal.sh') && error?.source.includes('panel-removal')
              ? 'if true; then\n'
              : 'exit 0\n',
          )
        }
      }
      write(
        'public/index.html',
        '<script type="module" src="/assets/one.js"></script><script type="module" src="/assets/two.js"></script>',
      )
      write('public/assets/one.js', 'export {}')
      if (entry !== null) write('public/assets/two.js', entry)
      if (error) expect(() => checkInstallHelpers(dir, dir)).toThrow(error)
      else expect(checkInstallHelpers(dir, dir)).toEqual(['/assets/one.js', '/assets/two.js'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

const read = (file) =>
  JSON.parse(fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'))
const rootLock = read('package-lock.json')
const sourceServer = read('apps/server/package.json')
const sourceVendor = read('apps/schemas/package.json')
const vendor = runtimePackageJson(sourceVendor)
const server = runtimeServerPackageJson(sourceServer, vendor.name)

function dependencyPath(packages, from, name) {
  for (let base = from; ; base = path.posix.dirname(base)) {
    const key = path.posix.join(base, 'node_modules', name)
    if (path.posix.basename(base) !== 'node_modules' && Object.hasOwn(packages, key)) return key
    if (base === '.') throw new Error(`${from} 无法解析 ${name}`)
  }
}

function resolveChain(packages, from, names) {
  return names.map((name) => {
    from = dependencyPath(packages, from, name)
    const { version, resolved, integrity } = packages[from]
    return { version, resolved, integrity }
  })
}

describe('根锁的运行期投影', () => {
  it('保留手动启动、契约链接及其生产依赖，不带开发依赖', () => {
    const { packages } = projectRuntimeLock(rootLock, server, vendor)
    expect(server.scripts).toEqual({ start: sourceServer.scripts.start })
    expect(server.devDependencies).toBeUndefined()
    expect(packages[''].dependencies[vendor.name]).toBe('file:./mc-schemas')
    expect(packages[`node_modules/${vendor.name}`]).toEqual({ resolved: 'mc-schemas', link: true })
    expect(packages['mc-schemas'].dependencies).toEqual(sourceVendor.dependencies)
    expect(packages['node_modules/vitest']).toBeUndefined()
    expect(Object.keys(packages).some((key) => key.startsWith('apps/'))).toBe(false)
  })

  it('按消费方保留 Express 与 Multer 的同名依赖及各自的完整性摘要', () => {
    const { packages } = projectRuntimeLock(rootLock, server, vendor)
    const branches = ['express', 'multer'].map((parent) => {
      const chain = [parent, 'type-is', 'mime-types', 'mime-db']
      const workspace = resolveChain(rootLock.packages, 'apps/server', chain)
      expect(resolveChain(packages, '.', chain)).toEqual(workspace)
      return workspace.slice(1).map(({ version }) => version)
    })
    for (const [i, resolved] of branches[0].entries()) expect(resolved).not.toBe(branches[1][i])
  })

  it('清单不能在根锁不变时改变直接依赖约束', () => {
    const drifted = { ...server, dependencies: { ...server.dependencies, express: '*' } }
    expect(() => projectRuntimeLock(rootLock, drifted, vendor)).toThrow(
      /载荷清单与 workspace 锁不一致/,
    )
  })

  it('workspace 的直接依赖优先占根层，公共传递依赖保留各自解析', () => {
    const name = 'fixture-shared'
    const parent = 'fixture-parent'
    const pinned = (pkg, version) => ({
      version,
      resolved: `https://registry.npmjs.org/${pkg}/-/${pkg}-${version}.tgz`,
      integrity: 'fixture',
    })
    const direct = pinned(name, '2.0.0')
    const transitive = pinned(name, '1.0.0')
    const fixture = {
      lockfileVersion: 3,
      packages: {
        'apps/server': {
          name: server.name,
          version: server.version,
          dependencies: { [vendor.name]: '*', [name]: '^2.0.0', [parent]: '^1.0.0' },
        },
        'apps/schemas': vendor,
        [`node_modules/${vendor.name}`]: { resolved: 'apps/schemas', link: true },
        [`apps/server/node_modules/${name}`]: direct,
        [`node_modules/${name}`]: transitive,
        [`node_modules/${parent}`]: {
          ...pinned(parent, '1.0.0'),
          dependencies: { [name]: '^1.0.0' },
        },
        'node_modules/zod': rootLock.packages['node_modules/zod'],
      },
    }
    const manifest = {
      ...server,
      dependencies: {
        ...fixture.packages['apps/server'].dependencies,
        [vendor.name]: 'file:./mc-schemas',
      },
    }
    const { packages } = projectRuntimeLock(fixture, manifest, vendor)
    expect(packages[dependencyPath(packages, '.', name)]).toEqual(direct)
    expect(packages[dependencyPath(packages, `node_modules/${parent}`, name)]).toEqual(transitive)
  })
})
