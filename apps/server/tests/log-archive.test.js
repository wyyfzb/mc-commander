/**
 * 归档日志搜索测试：只读 logs/*.log.gz、按行匹配、资源上限如实回报。
 *
 * 承重点：文件名白名单（目录里的其它文件不读）、大小写不敏感、行号从 1 起、
 * 损坏归档跳过而不中断其余文件、命中达到 limit 时 truncated=true。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { searchLogArchives } from '../src/services/mc-server/log-archive.js';
import { ErrorCodes } from '../src/utils/response.js';

let tmpDir;
let logsDir;

function makeInstance(stub = {}) {
  const instance = { serverPath: tmpDir, ...stub };
  Object.assign(instance, { searchLogArchives });
  return instance;
}

function writeArchive(name, text) {
  fs.writeFileSync(path.join(logsDir, name), zlib.gzipSync(Buffer.from(text, 'utf8')));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-log-archive-'));
  logsDir = path.join(tmpDir, 'logs');
  fs.mkdirSync(logsDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('归档日志搜索', () => {
  it('按行子串匹配（大小写不敏感），给出文件名与从 1 起的行号', () => {
    writeArchive(
      '2026-12-01-1.log.gz',
      ['[INFO] 启动完成', '[ERROR] Unknown item minecraft:foo', '[INFO] 玩家 Steve 加入'].join(
        '\n',
      ),
    );
    const instance = makeInstance();

    const result = instance.searchLogArchives('unknown ITEM');

    expect(result.scannedFiles).toBe(1);
    expect(result.matches).toEqual([
      {
        file: '2026-12-01-1.log.gz',
        line: 2,
        text: '[ERROR] Unknown item minecraft:foo',
      },
    ]);
    expect(result.truncated).toBe(false);
  });

  it('只认 yyyy-MM-dd-<n>.log.gz；latest.log 与目录里的其它文件不读', () => {
    fs.writeFileSync(path.join(logsDir, 'latest.log'), '[ERROR] Unknown item');
    fs.writeFileSync(path.join(logsDir, 'notes.txt'), '[ERROR] Unknown item');
    writeArchive('2026-12-01-1.log.gz', '[ERROR] Unknown item');

    const result = makeInstance().searchLogArchives('Unknown item');

    expect(result.scannedFiles).toBe(1);
    expect(result.matches.map((m) => m.file)).toEqual(['2026-12-01-1.log.gz']);
  });

  it('命中达到 limit ⇒ truncated=true（界面不能把当前结果当全集）', () => {
    writeArchive('2026-12-01-1.log.gz', ['hit 1', 'hit 2', 'hit 3'].join('\n'));

    const result = makeInstance().searchLogArchives('hit', { limit: 2 });

    expect(result.matches).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it('没有归档 ⇒ scannedFiles=0（不是搜索失败）', () => {
    const result = makeInstance().searchLogArchives('anything');

    expect(result).toEqual({ query: 'anything', scannedFiles: 0, matches: [], truncated: false });
  });

  it('损坏的 .gz 跳过，其余归档照常搜索', () => {
    fs.writeFileSync(path.join(logsDir, '2026-12-02-1.log.gz'), 'not gzip');
    writeArchive('2026-12-01-1.log.gz', '[ERROR] boom');

    const result = makeInstance().searchLogArchives('boom');

    expect(result.scannedFiles).toBe(1);
    expect(result.matches[0].file).toBe('2026-12-01-1.log.gz');
  });

  it('搜索词不足 2 字符 → VALIDATION_ERROR', () => {
    expect(() => makeInstance().searchLogArchives('a')).toThrow(
      expect.objectContaining({ code: ErrorCodes.VALIDATION_ERROR.code }),
    );
  });
});
