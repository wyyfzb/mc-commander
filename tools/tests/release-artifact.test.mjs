import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  projectRuntimeLock,
  runtimePackageJson,
  runtimeServerPackageJson,
} from '../deploy/stage-payload.mjs'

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

describe('发布载荷的运行时版本声明', () => {
  it('.nvmrc 是完整三段版本，并写入运行期 package.json 的 engines.node', () => {
    const version = fs.readFileSync(new URL('../../.nvmrc', import.meta.url), 'utf8').trim()
    expect(version).toMatch(/^\d+\.\d+\.\d+$/)
    const packaged = runtimeServerPackageJson(sourceServer, vendor.name, version)
    expect(packaged.engines.node).toBe(`>=${version}`)
  })
})
