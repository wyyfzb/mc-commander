/**
 * 归档日志搜索域：在 `logs/*.log.gz` 里按子串找历史行。
 *
 * 为什么只读 `.log.gz`：`latest.log` 是当次运行、已有实时终端；归档文件才是「昨天/上周
 * 那次崩之前到底报了什么」的载体。MC 的分组日志按 `yyyy-MM-dd-<n>.log.gz` 轮转，
 * 这里只认这个形状，目录里的其它文件一律不看（也不接受路径）。
 *
 * 资源边界：只扫最近 20 个归档、单文件解压上限 20 MB、命中行数由调用方限制。
 * 归档日志是用户自己的服务器数据，搜索发生在本地，不外发。
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { AppError, ErrorCodes } from '../../utils/response.js';

/** 归档文件名的唯一合法形状；同时挡掉路径分隔符与 `..` */
const ARCHIVE_NAME_RE = /^\d{4}-\d{2}-\d{2}-\d+\.log\.gz$/;
/** 每次搜索最多扫多少个归档（按 mtime 从新到旧） */
const MAX_ARCHIVE_FILES = 20;
/** 单文件解压上限：日志行是 UTF-8，20 MB 足够覆盖正常归档 */
const MAX_DECOMPRESSED_BYTES = 20 * 1024 * 1024;
/** 单行展示上限：极长堆栈行截断，避免一条命中撑爆响应 */
const MAX_MATCH_LINE_CHARS = 4000;

/** 列出归档文件（只读目录直接子项；读不到目录按「没有归档」处理） */
function listArchives(serverPath) {
  const logsDir = path.join(serverPath, 'logs');
  let entries;
  try {
    entries = fs.readdirSync(logsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !ARCHIVE_NAME_RE.test(entry.name)) continue;
    const filePath = path.join(logsDir, entry.name);
    try {
      files.push({ name: entry.name, path: filePath, mtimeMs: fs.statSync(filePath).mtimeMs });
    } catch {
      // 单个文件 stat 失败（权限/刚被删）只跳过它，不影响其余归档
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 在归档日志里搜子串（大小写不敏感）。
 *
 * `truncated` 在两种情况下为 true：命中数达到 `limit`，或归档总数超过单次扫描上限。
 * 两者都意味着「还有没看到的结果」，界面不能把当前结果当成全集。
 *
 * @returns {{query: string, scannedFiles: number, matches: Array<{file: string, line: number, text: string}>, truncated: boolean}}
 */
export function searchLogArchives(query, { limit = 50 } = {}) {
  const q = String(query ?? '').trim();
  if (q.length < 2) {
    throw new AppError(ErrorCodes.VALIDATION_ERROR, '搜索词至少需要 2 个字符');
  }
  const needle = q.toLowerCase();
  const archives = listArchives(this.serverPath);
  const matches = [];
  let scannedFiles = 0;

  for (const archive of archives.slice(0, MAX_ARCHIVE_FILES)) {
    if (matches.length >= limit) break;
    let text;
    try {
      text = zlib
        .gunzipSync(fs.readFileSync(archive.path), { maxOutputLength: MAX_DECOMPRESSED_BYTES })
        .toString('utf8');
    } catch {
      // 损坏或解压后超限：跳过这一份，其余归档继续搜
      continue;
    }
    scannedFiles += 1;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].toLowerCase().includes(needle)) continue;
      const line = lines[i];
      matches.push({
        file: archive.name,
        line: i + 1,
        text: line.length > MAX_MATCH_LINE_CHARS ? `${line.slice(0, MAX_MATCH_LINE_CHARS)}…` : line,
      });
      if (matches.length >= limit) break;
    }
  }

  return {
    query: q,
    scannedFiles,
    matches,
    truncated: matches.length >= limit || archives.length > MAX_ARCHIVE_FILES,
  };
}
