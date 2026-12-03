/**
 * 线程转储域测试：SIGQUIT 后从日志缓冲收齐整段输出。
 *
 * 承重点三条：
 * ① 标记之前的日志不算转储，避免把上一次崩溃/启动日志当成本次结果；
 * ② 标记之后等输出停顿再收尾，不能在收到第一行就截断；
 * ③ 拿不到 pid / 信号发不出去 / 日志一直不出现时，三态如实返回，不伪造成「已生成」。
 */
import { describe, it, expect, vi } from 'vitest';
import { _resolveJavaPid, requestThreadDump } from '../src/services/mc-server/thread-dump.js';
import { ErrorCodes } from '../src/utils/response.js';

function makeInstance(stub = {}) {
  const instance = {
    isRunning: true,
    logBuffer: [],
    _readPidFile: () => 4242,
    ...stub,
  };
  Object.assign(instance, { _resolveJavaPid, requestThreadDump });
  return instance;
}

function push(instance, text) {
  instance.logBuffer.push({ time: Date.now(), text, type: 'stdout' });
}

describe('线程转储：从日志里收齐整段', () => {
  it('只取标记之后的输出，并等输出停顿后整段返回', async () => {
    const instance = makeInstance();
    push(instance, '本次启动的旧日志');
    let dumpDone = false;
    const signal = vi.fn((pid) => {
      expect(pid).toBe(4242);
      setTimeout(() => {
        push(instance, 'Full thread dump OpenJDK 64-Bit Server VM:');
        push(instance, '"Server thread" #1 RUNNABLE');
        push(instance, '  at net.minecraft.server.MinecraftServer.tick');
      }, 30);
      setTimeout(() => {
        push(instance, 'JNI global refs: 42, weak refs: 0');
        dumpDone = true;
      }, 150);
      return { signal: 'SIGQUIT' };
    });

    const result = await instance.requestThreadDump({ signal, timeoutMs: 2000 });

    expect(dumpDone).toBe(true);
    expect(result.state).toBe('collected');
    expect(result.pid).toBe(4242);
    expect(result.lines[0]).toContain('Full thread dump');
    expect(result.lines.join('\n')).toContain('MinecraftServer.tick');
    expect(result.lines.join('\n')).toContain('JNI global refs');
    expect(result.lines.join('\n')).not.toContain('本次启动的旧日志');
  });

  it('信号发出但日志里一直没有转储 → requested（不是假的 collected）', async () => {
    const instance = makeInstance();

    const result = await instance.requestThreadDump({
      signal: () => ({ signal: 'SIGQUIT' }),
      timeoutMs: 150,
    });

    expect(result.state).toBe('requested');
    expect(result.lines).toEqual([]);
    expect(result.message).toContain('未在日志中看到输出');
  });

  it('找不到 pid → unsupported，连信号都不发', async () => {
    const instance = makeInstance({ _readPidFile: () => null });
    const signal = vi.fn();

    const result = await instance.requestThreadDump({ signal });

    expect(result.state).toBe('unsupported');
    expect(result.pid).toBeNull();
    expect(signal).not.toHaveBeenCalled();
  });

  it('信号系统调用失败（平台不支持 / 权限不足）→ unsupported + 原始原因', async () => {
    const instance = makeInstance();

    const result = await instance.requestThreadDump({
      signal: () => ({ error: new Error('kill EPERM') }),
    });

    expect(result.state).toBe('unsupported');
    expect(result.message).toContain('kill EPERM');
  });

  it('服务器未运行 → INSTANCE_NOT_RUNNING', async () => {
    const instance = makeInstance({ isRunning: false });

    await expect(instance.requestThreadDump()).rejects.toMatchObject({
      code: ErrorCodes.INSTANCE_NOT_RUNNING.code,
    });
  });

  it('pid 文件不可用时退回直接子进程 pid', () => {
    const instance = makeInstance({ _readPidFile: () => null, process: { pid: 777 } });
    expect(instance._resolveJavaPid()).toBe(777);
  });
});
