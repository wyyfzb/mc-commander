/**
 * 线程转储域：用 JVM 官方的 Ctrl+Break / SIGQUIT 让服务端把全部线程栈打到 stdout。
 *
 * 为什么不是 jstack/jcmd：部署产物装的是 `openjdk-*-jre-headless`，`bin/` 里没有
 * `jstack`/`jcmd`（实测只有 java/jpackage/keytool/rmiregistry）。SIGQUIT 不需要额外工具，
 * JVM 收到后会把线程转储写进自己的标准输出，面板已有的 stdout 日志链直接就能收到。
 *
 * pid 优先取服务端自己写的 `--pidFile`（那是 JVM 自己的 pid）：Forge/NeoForge 的启动脚本
 * 会再 fork 一个 java 进程，`this.process.pid` 可能是外层脚本，信号发给它无效。
 *
 * 三态不可合并：`collected` 是拿到了转储；`requested` 是信号发出但日志里没等到输出
 * （服务端可能完全卡死，或 Windows 隐藏控制台收不到 Ctrl+Break）；`unsupported` 是连
 * pid 或信号都拿不到。后两态给不同的下一步提示，不能都报成「已生成」。
 */
import { AppError, ErrorCodes } from '../../utils/response.js';

const THREAD_DUMP_MARKER = 'Full thread dump';
const THREAD_DUMP_TIMEOUT_MS = 5000;
/** 转储是多行连续输出；以「日志不再增长」为收尾，不按整段超时等 */
const THREAD_DUMP_IDLE_MS = 300;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 默认信号：POSIX 的 SIGQUIT 就是 Ctrl+\；Windows 用 SIGBREAK 对应 Ctrl+Break */
function signalProcess(pid) {
  const signal = process.platform === 'win32' ? 'SIGBREAK' : 'SIGQUIT';
  try {
    process.kill(pid, signal);
    return { signal };
  } catch (error) {
    return { error };
  }
}

/** JVM 的 pid：pidFile 优先（服务端自己写），其次才是面板直接 spawn 的子进程 */
export function _resolveJavaPid() {
  if (typeof this._readPidFile === 'function') {
    const pid = this._readPidFile();
    if (pid) return pid;
  }
  const direct = this.process?.pid ?? (this.adopted ? this.adoptedPid : null);
  return Number.isInteger(direct) && direct > 1 ? direct : null;
}

/** 等日志里出现转储标记，再等输出停顿后把它整段取回；超时返回 null */
async function collectThreadDump(instance, startIndex, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let markerIndex = -1;
  let lastLength = -1;
  let idleSince = 0;
  while (Date.now() < deadline) {
    const buffer = instance.logBuffer ?? [];
    if (markerIndex < 0) {
      for (let i = Math.min(startIndex, buffer.length); i < buffer.length; i++) {
        if (String(buffer[i]?.text ?? '').includes(THREAD_DUMP_MARKER)) {
          markerIndex = i;
          idleSince = Date.now();
          break;
        }
      }
    }
    if (markerIndex >= 0) {
      if (buffer.length !== lastLength) {
        lastLength = buffer.length;
        idleSince = Date.now();
      } else if (Date.now() - idleSince >= THREAD_DUMP_IDLE_MS) {
        const lines = buffer.slice(markerIndex).map((entry) => String(entry?.text ?? ''));
        while (lines.length > 0 && lines.at(-1) === '') lines.pop();
        return lines;
      }
    }
    await delay(80);
  }
  return null;
}

/**
 * 请求一次线程转储。
 *
 * @param {{signal?: (pid: number) => {signal?: string, error?: Error}, timeoutMs?: number}} options
 *   测试可注入 `signal`；生产走默认实现。
 * @returns {Promise<{state: 'collected'|'requested'|'unsupported', pid: number|null, lines: string[], checkedAt: string, message?: string}>}
 */
export async function requestThreadDump({
  signal = signalProcess,
  timeoutMs = THREAD_DUMP_TIMEOUT_MS,
} = {}) {
  const checkedAt = new Date().toISOString();
  if (!this.isRunning) {
    throw new AppError(ErrorCodes.INSTANCE_NOT_RUNNING, '服务器未运行，无法生成线程转储');
  }
  const pid = this._resolveJavaPid();
  if (!pid) {
    return {
      state: 'unsupported',
      pid: null,
      lines: [],
      checkedAt,
      message: '找不到实例的 Java 进程 PID，无法发送线程转储信号',
    };
  }

  const startIndex = this.logBuffer?.length ?? 0;
  const result = signal(pid);
  if (result?.error) {
    return {
      state: 'unsupported',
      pid,
      lines: [],
      checkedAt,
      message: `无法发送线程转储信号：${result.error.message}`,
    };
  }

  const lines = await collectThreadDump(this, startIndex, timeoutMs);
  if (lines) return { state: 'collected', pid, lines, checkedAt };
  return {
    state: 'requested',
    pid,
    lines: [],
    checkedAt,
    message:
      '已发送线程转储信号，但未在日志中看到输出；请查看控制台日志（Windows 隐藏控制台可能收不到 Ctrl+Break）',
  };
}
