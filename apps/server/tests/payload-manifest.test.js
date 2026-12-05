import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  findViolations,
  PAYLOAD,
  runtimePackageJson,
} from '../../../tools/deploy/stage-payload.mjs';

const REPO = join(import.meta.dirname, '..', '..', '..');
const INSTALLER = readFileSync(join(REPO, 'apps/server/scripts/deploy-mc-commander.sh'), 'utf8');
const RELEASE_YML = readFileSync(join(REPO, '.github/workflows/release.yml'), 'utf8');

describe('发布载荷白名单', () => {
  it('合规载荷通过', () => {
    const ok = [
      '.env.example',
      'package.json',
      'package-lock.json',
      'src/index.js',
      'src/services/mc_server.js',
      'public/index.html',
      'mc-schemas/package.json',
      'mc-schemas/dist/index.js',
    ];
    expect(findViolations(ok)).toEqual([]);
  });

  it('未登记文件被判违规', () => {
    const bad = [
      'vitest.config.js',
      '.oxlintrc.json',
      'README.md',
      'start.sh',
      'start.bat',
      'scripts/deploy-mc-commander.sh',
      'tests/config.test.js',
      'node_modules/express/index.js',
      'var/data/mc_commander.db',
      'mc-schemas/src/index.ts',
      'mc-schemas/tsconfig.json',
      'mc-schemas/vitest.config.js',
    ];
    expect(findViolations(bad).sort()).toEqual([...bad].sort());
  });

  it('白名单本身不含开发与分发文件', () => {
    const declared = [...PAYLOAD.serverFiles, ...PAYLOAD.serverDirs, ...PAYLOAD.schemasFiles];
    for (const devOnly of [
      'tests',
      'scripts',
      'vitest.config.js',
      '.oxlintrc.json',
      'README.md',
      'start.sh',
      'start.bat',
      'src',
      'tsconfig.json',
    ]) {
      if (devOnly === 'src') expect(PAYLOAD.schemasFiles).not.toContain(devOnly);
      else expect(declared).not.toContain(devOnly);
    }
  });

  it('契约包清单收敛为运行期字段', () => {
    const runtime = runtimePackageJson({
      name: '@fixture/schemas',
      version: '9.9.9',
      main: './dist/index.js',
      exports: { '.': { types: './src/index.ts', default: './dist/index.js' } },
      devDependencies: { vitest: '5.0.4' },
      scripts: { build: 'rolldown' },
      files: ['dist'],
    });
    expect(runtime.devDependencies).toBeUndefined();
    expect(runtime.scripts).toBeUndefined();
    expect(runtime.files).toBeUndefined();
    expect(runtime.exports['.'].types).toBeUndefined();
    expect(runtime.exports['.'].default).toBe('./dist/index.js');
  });
});

describe('发布与安装接线', () => {
  it('发布流程调用载荷组装与最终归档冒烟', () => {
    expect(RELEASE_YML).toContain('node tools/deploy/stage-payload.mjs');
    expect(RELEASE_YML).toContain('node tools/deploy/release-smoke.mjs');
    expect(RELEASE_YML).not.toMatch(/tar -cf - -C apps\/server/);
  });

  it('安装脚本声明契约包的运行入口为必需文件', () => {
    expect(INSTALLER).toMatch(/^\s*for \w+ in [^\n]*mc-schemas\/dist\/index\.js\b[^\n]*; do$/m);
  });

  it('安装脚本按锁重建生产依赖且不执行依赖生命周期脚本', () => {
    expect(INSTALLER).toMatch(/^[ \t]*npm ci\b(?=[^\n]*--omit=dev\b)(?=[^\n]*--ignore-scripts\b)/m);
    expect(INSTALLER).not.toMatch(/^[ \t]*npm install\b[^\n]*--omit=dev\b/m);
  });
});
