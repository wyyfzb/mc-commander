import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// panel-update.sh 是 root oneshot 单元的执行体，不能直接跑；按部署脚本的测试惯例
// 做静态断言，锁住「先停面板再动运行中的文件」这一不可回退的顺序约束。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const script = readFileSync(path.resolve(__dirname, '../src/services/panel-update.sh'), 'utf8');

describe('panel-update.sh 停机顺序', () => {
  it('换代码/重建依赖之前先停面板：运行中的进程不能失去自己的模块', () => {
    const stopAt = script.search(/systemctl stop \S+/);
    const rmAt = script.indexOf('for entry in src public mc-schemas; do');
    const ciAt = script.indexOf('npm ci --omit=dev');
    expect(stopAt).toBeGreaterThan(-1);
    expect(rmAt).toBeGreaterThan(-1);
    expect(ciAt).toBeGreaterThan(-1);
    expect(stopAt).toBeLessThan(rmAt);
    expect(stopAt).toBeLessThan(ciAt);
  });

  it('停不下来就中止并走回退，不能继续删文件', () => {
    const start = script.indexOf('# 5. 停面板');
    const end = script.indexOf('for entry in src public mc-schemas; do');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const block = script.slice(start, end);
    expect(block).toContain('systemctl stop');
    expect(block).toContain('restore_and_exit 1');
  });

  it('npm ci 带 --ignore-scripts：better-sqlite3 的 prebuild 不能再触发 node-gyp', () => {
    const ciLines = script.split('\n').filter((line) => line.includes('npm ci --omit=dev'));
    expect(ciLines.length).toBeGreaterThan(0);
    for (const line of ciLines) expect(line).toContain('--ignore-scripts');
  });
});
