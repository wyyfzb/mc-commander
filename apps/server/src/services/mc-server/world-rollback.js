/**
 * 世界存档回退域：用 MC 自己留下的 `level.dat_old` 回退上一代元数据。
 *
 * `level.dat_old` 是服务端每次保存时对上一份 `level.dat` 的完整副本（不是区块备份）。
 * 它能救的场景是「level.dat 被写坏 / 误改后起不来」：区块数据仍在，只把元数据退回上一次
 * 保存前的状态。界面上必须说清这个边界——把它说成「恢复备份」会让用户以为区块也回退了。
 *
 * 回退只允许在服务器停止时执行（运行中改文件会被下一次保存覆盖）；执行前先把当前
 * `level.dat` 复制一份 `level.dat.before-rollback-<时间>`，回退本身失误时还有一条退路。
 */
import fs from 'fs';
import path from 'path';
import { AppError, ErrorCodes } from '../../utils/response.js';

const LEVEL_DAT = 'level.dat';
const LEVEL_DAT_OLD = 'level.dat_old';
const LEVEL_DAT_NEW = 'level.dat_new';

/** 单个文件的只读信息；读不到（不存在/权限/不是普通文件）一律按不存在呈现 */
function fileInfo(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return { exists: false, sizeBytes: null, modifiedAt: null };
    return { exists: true, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString() };
  } catch {
    return { exists: false, sizeBytes: null, modifiedAt: null };
  }
}

/** 世界目录：level-name 已经过服务层白名单与路径边界校验 */
function worldPathFor(instance) {
  return path.join(instance.serverPath, instance._getSafeLevelName());
}

/**
 * 回退可用性。`restorable` 的两个条件（文件存在 + 服务器已停止）必须同时成立；
 * `reason` 只报第一个不满足的条件，让界面能直接说「先停服」还是「没有可回退文件」。
 */
export function getWorldRollbackInfo() {
  const worldPath = worldPathFor(this);
  const levelDat = fileInfo(path.join(worldPath, LEVEL_DAT));
  const levelDatOld = fileInfo(path.join(worldPath, LEVEL_DAT_OLD));
  const levelDatNew = fileInfo(path.join(worldPath, LEVEL_DAT_NEW));
  const reason = !levelDatOld.exists
    ? 'missing_level_dat_old'
    : this.isRunning
      ? 'server_running'
      : null;
  return { levelDat, levelDatOld, levelDatNew, restorable: reason === null, reason };
}

/**
 * 执行回退：带 `level.dat_old` 覆盖 `level.dat`。
 *
 * 复制而不是改名：`level.dat_old` 留在原地，用户发现退错了还能再选一次；改名会让这份
 * 唯一副本消失。当前 `level.dat` 先复制到 `level.dat.before-rollback-<时间>`，文件名固定
 * 前缀便于用户自己找到与清理。
 *
 * @returns {{restored: true, worldName: string, safetyFile: string|null, restoredAt: string}}
 */
export function restoreWorldLevelDatOld() {
  if (this.isRunning) {
    throw new AppError(ErrorCodes.INSTANCE_RUNNING, '请先停止服务器，再回退上一代存档');
  }
  const worldName = this._getSafeLevelName();
  const worldPath = path.join(this.serverPath, worldName);
  const levelDatPath = path.join(worldPath, LEVEL_DAT);
  const oldPath = path.join(worldPath, LEVEL_DAT_OLD);
  if (!fileInfo(oldPath).exists) {
    throw new AppError(ErrorCodes.WORLD_LEVEL_DAT_OLD_MISSING);
  }

  const restoredAt = new Date().toISOString();
  let safetyFile = null;
  if (fileInfo(levelDatPath).exists) {
    const stamp = restoredAt.replace(/[:.]/g, '-');
    safetyFile = `${LEVEL_DAT}.before-rollback-${stamp}`;
    fs.copyFileSync(levelDatPath, path.join(worldPath, safetyFile));
  }
  fs.copyFileSync(oldPath, levelDatPath);

  // 种子/上次存档时间是按 level.dat 元数据缓存的；回退后必须让它们重新读文件
  this._seedCache = undefined;
  this._worldSizeDirty = true;
  return { restored: true, worldName, safetyFile, restoredAt };
}
