/**
 * 世界存档回退域测试：只回退 level.dat 元数据，且必须停机 + 先留安全副本。
 *
 * 承重点四条：
 * ① 运行中拒绝（运行中写 level.dat 会被下一次保存覆盖）；
 * ② 没有 level.dat_old 时不产生任何文件改动；
 * ③ 回退前把当前 level.dat 另存副本，回退后 level.dat 内容等于 level.dat_old；
 * ④ level.dat_old 留在原地（不是改名），退错了还能再选一次。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  getWorldRollbackInfo,
  restoreWorldLevelDatOld,
} from '../src/services/mc-server/world-rollback.js';
import { ErrorCodes } from '../src/utils/response.js';

let tmpDir;

function makeInstance(stub = {}) {
  const instance = {
    serverPath: tmpDir,
    isRunning: false,
    _getSafeLevelName: () => 'world',
    ...stub,
  };
  Object.assign(instance, { getWorldRollbackInfo, restoreWorldLevelDatOld });
  return instance;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-world-rollback-'));
  fs.mkdirSync(path.join(tmpDir, 'world'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('回退可用性', () => {
  it('三个文件各自报存在/大小/时间；有 level.dat_old 且已停机 ⇒ 可回退', () => {
    fs.writeFileSync(path.join(tmpDir, 'world', 'level.dat'), 'current');
    fs.writeFileSync(path.join(tmpDir, 'world', 'level.dat_old'), 'older');
    const instance = makeInstance();

    const info = instance.getWorldRollbackInfo();

    expect(info.levelDat.exists).toBe(true);
    expect(info.levelDat.sizeBytes).toBe(7);
    expect(info.levelDatOld.exists).toBe(true);
    expect(info.levelDatNew.exists).toBe(false);
    expect(info.restorable).toBe(true);
    expect(info.reason).toBeNull();
  });

  it('服务器运行中 ⇒ 不可回退，原因是 server_running', () => {
    fs.writeFileSync(path.join(tmpDir, 'world', 'level.dat_old'), 'older');
    const instance = makeInstance({ isRunning: true });

    expect(instance.getWorldRollbackInfo()).toMatchObject({
      restorable: false,
      reason: 'server_running',
    });
  });

  it('没有 level.dat_old ⇒ 不可回退，原因是 missing_level_dat_old', () => {
    const instance = makeInstance();

    expect(instance.getWorldRollbackInfo()).toMatchObject({
      restorable: false,
      reason: 'missing_level_dat_old',
    });
  });
});

describe('执行回退', () => {
  it('覆盖 level.dat；先留安全副本；level.dat_old 不消失', () => {
    const worldPath = path.join(tmpDir, 'world');
    fs.writeFileSync(path.join(worldPath, 'level.dat'), 'current');
    fs.writeFileSync(path.join(worldPath, 'level.dat_old'), 'older');
    const instance = makeInstance();

    const result = instance.restoreWorldLevelDatOld();

    expect(result.restored).toBe(true);
    expect(result.worldName).toBe('world');
    expect(result.safetyFile).toMatch(/^level\.dat\.before-rollback-/);
    expect(fs.readFileSync(path.join(worldPath, result.safetyFile), 'utf8')).toBe('current');
    expect(fs.readFileSync(path.join(worldPath, 'level.dat'), 'utf8')).toBe('older');
    expect(fs.readFileSync(path.join(worldPath, 'level.dat_old'), 'utf8')).toBe('older');
    expect(instance._seedCache).toBeUndefined();
    expect(instance._worldSizeDirty).toBe(true);
  });

  it('当前没有 level.dat 时也可回退（safetyFile 为 null）', () => {
    const worldPath = path.join(tmpDir, 'world');
    fs.writeFileSync(path.join(worldPath, 'level.dat_old'), 'older');
    const instance = makeInstance();

    const result = instance.restoreWorldLevelDatOld();

    expect(result.safetyFile).toBeNull();
    expect(fs.readFileSync(path.join(worldPath, 'level.dat'), 'utf8')).toBe('older');
  });

  it('运行中拒绝，且不碰任何文件', () => {
    const worldPath = path.join(tmpDir, 'world');
    fs.writeFileSync(path.join(worldPath, 'level.dat'), 'current');
    fs.writeFileSync(path.join(worldPath, 'level.dat_old'), 'older');
    const instance = makeInstance({ isRunning: true });

    expect(() => instance.restoreWorldLevelDatOld()).toThrow(
      expect.objectContaining({ code: ErrorCodes.INSTANCE_RUNNING.code }),
    );
    expect(fs.readFileSync(path.join(worldPath, 'level.dat'), 'utf8')).toBe('current');
    expect(fs.readdirSync(worldPath).sort()).toEqual(['level.dat', 'level.dat_old']);
  });

  it('没有 level.dat_old ⇒ 明确拒绝（不是悄悄复制一份空的）', () => {
    const worldPath = path.join(tmpDir, 'world');
    fs.writeFileSync(path.join(worldPath, 'level.dat'), 'current');
    const instance = makeInstance();

    expect(() => instance.restoreWorldLevelDatOld()).toThrow(
      expect.objectContaining({ code: ErrorCodes.WORLD_LEVEL_DAT_OLD_MISSING.code }),
    );
    expect(fs.readFileSync(path.join(worldPath, 'level.dat'), 'utf8')).toBe('current');
  });
});
