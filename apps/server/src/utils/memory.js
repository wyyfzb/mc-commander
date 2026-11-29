/**
 * JVM 堆参数串的解析与格式化。
 *
 * `-Xms`/`-Xmx` 只接受「整数 + 单位」，而部署与实例更新允许 G/M 两种单位；
 * 统一折算成 MB 计算，再由 formatMemoryMb 还原成 JVM 可解析的串。
 */
const MEMORY_PATTERN = /^(\d+(?:\.\d+)?)([GM])$/i;

/** 解析 `<数字>[G|M]` 为 MB；非法形态返回 null（调用方据此 fail-closed） */
export function parseMemoryMb(value) {
  const matched = MEMORY_PATTERN.exec(String(value ?? '').trim());
  if (!matched) return null;
  const amount = Number.parseFloat(matched[1]);
  return Math.round(matched[2].toUpperCase() === 'G' ? amount * 1024 : amount);
}

/** MB → JVM 内存串：整 GB 用 G，其余用 M（-Xms/-Xmx 不接受小数） */
export function formatMemoryMb(mb) {
  return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024}G` : `${mb}M`;
}
