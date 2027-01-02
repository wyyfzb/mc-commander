import { compareVersions } from '@mc-commander/schemas';
import { isSafePlayerName, parsePlayerDimension } from '../../utils/player-utils.js';

// 同名重连是新的会话。采样基线不能挂在详情缓存上，打开详情也会更新那份缓存。
const sessions = new WeakMap();
function stateOf(player) {
  if (!sessions.has(player)) sessions.set(player, {});
  return sessions.get(player);
}

// 名单对账只能证明目前在线，不能把接管前的死亡计入本次会话。
export function beginDeathTracking(mc, player) {
  const uuid = mc._getPlayerUuid(player.name);
  if (typeof uuid !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid))
    return;
  player.uuid = uuid;
  if (mc.adopted && !mc._runLevelName) return;
  const deaths = mc._loadPlayerRealStats(player.name, uuid, { missingAsZero: true })?.deaths;
  if (Number.isSafeInteger(deaths) && deaths >= 0) {
    const state = stateOf(player);
    state.uuid = uuid;
    state.accounted = deaths;
  }
}

export function accountedDeaths(player) {
  const state = sessions.get(player);
  return state?.uuid === player?.uuid ? state?.accounted : undefined;
}

// 日志、在线计数和存档共用一个累计水位；落盘可能滞后，核验在途也可能先收到日志。
function recordDeaths(mc, player, total, source) {
  const state = sessions.get(player);
  if (state?.accounted == null || state.uuid !== player.uuid) return;
  if (!Number.isSafeInteger(total) || total <= state.accounted) return;
  const count = total - state.accounted;
  state.accounted = total;
  const message = source === 'sample' ? '在线统计新增' : '存档补录';
  mc._addPlayerEvent(player.name, 'death', `${message} ${count} 次死亡，具体时间未知`, count);
  mc.emit('playerDeath', { name: player.name, source, count });
}

export function reconcileDeaths(mc, player) {
  if (accountedDeaths(player) == null) return;
  recordDeaths(mc, player, mc._loadPlayerRealStats(player.name, player.uuid)?.deaths, 'save');
}

// 规则每轮只读一次，不能把断线前的关闭状态带进下一轮。
async function silentDeathPredicate(mc) {
  const version = mc._getMcVersion();
  if ((compareVersions(version, '1.20.5') ?? -1) < 0) return null;
  const rule = await mc._readGameruleEntry(
    compareVersions(version, '1.21.11') < 0 ? 'showDeathMessages' : 'show_death_messages',
  );
  if (rule.status !== 'current' || rule.type !== 'boolean' || rule.value !== 'false') return null;

  // 26.2 的实体条件与 26.3 的谓词判别键是两次独立的格式变化。
  const key = compareVersions(version, '26.3') >= 0 ? 'type' : 'condition';
  const player =
    compareVersions(version, '26.2') >= 0
      ? '"minecraft:type_specific/player":{'
      : 'type_specific:{type:"minecraft:player",';
  return (value) =>
    `{${key}:"minecraft:entity_properties",entity:"this",predicate:{${player}stats:[{type:"minecraft:custom",stat:"minecraft:deaths",value:${value}}]}}}`;
}

export async function reconcileLiveDeaths(mc, player, epoch, probe = {}) {
  if (accountedDeaths(player) == null || !isSafePlayerName(player.name)) return;
  const sameRun = mc._currentRunGuard();
  const active = () => sameRun() && current(mc, player, epoch) && accountedDeaths(player) != null;
  if (!active()) return;
  const predicate = await (probe.deathPredicate ??= silentDeathPredicate(mc));
  if (!predicate || !active()) return;

  // 不满足条件可返回空串；只有互补的正反回执才能证明阈值。
  const check = async (value) => {
    const send = async (branch) => {
      if (!active()) return null;
      const command = `execute as ${player.name} ${branch} predicate ${predicate(value)}`;
      const reply = await mc._rconSend(command).catch(() => null);
      return typeof reply === 'string' ? reply.trim() : null;
    };
    const yes = await send('if');
    if (yes !== 'Test passed' && yes !== '') return null;
    const no = await send('unless');
    if (!active()) return null;
    if (yes === 'Test passed' && no === '') return true;
    if (yes === '' && no === 'Test passed') return false;
    return null;
  };

  // 从下一次死亡开始倍增、二分。最多八对；异常大差额留给存档核对。
  const start = accountedDeaths(player);
  let low = start;
  let high;
  for (let i = 0; i < 8; i++) {
    const min = high == null ? start + 2 ** i : Math.floor((low + high) / 2);
    if (min > 2147483647) return;
    const reached = await check(`{min:${min}}`);
    if (reached == null) return;
    if (reached) low = min;
    else high = min;
    if (high === low + 1) {
      if (low > start && (await check(low)) && active()) recordDeaths(mc, player, low, 'sample');
      return;
    }
  }
}

export function reconcileSavedDeaths(mc) {
  for (const player of mc.players.values()) reconcileDeaths(mc, player);
}

const dimensions = {
  'minecraft:overworld': '主世界',
  'minecraft:the_nether': '下界',
  'minecraft:the_end': '末地',
};
export const dimensionName = (id) => dimensions[id] ?? id;

function lastDeathLocation(text) {
  const pos = text?.match(/\bpos:\s*\[I;\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\]/);
  const dimension = text?.match(/\bdimension:\s*"([a-z0-9_.-]+:[a-z0-9_./-]+)"/)?.[1];
  if (!pos || !dimension) return undefined;
  return { dimension, x: Number(pos[1]), y: Number(pos[2]), z: Number(pos[3]) };
}

export function confirmRespawn(mc, name, pending, lastDeath) {
  const player = mc.players.get(name);
  const state = player && stateOf(player);
  if (pending && state?.pending !== pending) return;
  if (state?.confirmed && !state.pending) return;
  if (state) {
    state.confirmed = true;
    state.pending = null;
    clearTimeout(state.timer);
  }
  const location = lastDeath
    ? `，最近死亡位置：${dimensionName(lastDeath.dimension)} ${lastDeath.x}, ${lastDeath.y}, ${lastDeath.z}`
    : '';
  mc._addPlayerEvent(name, 'respawn', `已重生${location}`);
  mc.emit('playerRespawn', { name, ...(pending ? { source: 'sample', lastDeath } : {}) });
}

export function markDeath(mc, name, cause, killer) {
  const player = mc.players.get(name);
  const state = player && stateOf(player);
  if (state?.accounted != null) state.accounted++;
  mc._addPlayerEvent(name, 'death', cause);
  mc.emit('playerDeath', { name, cause, ...(killer ? { killer } : {}) });
  if (!player || !isSafePlayerName(name)) return;
  const pending = Symbol();
  state.pending = pending;
  clearTimeout(state.timer);
  const epoch = mc._playerStatsEpoch;
  // 原版没有重生日志。快速重生先核对一次，仍在死亡画面则复用常规生命值采样。
  state.timer = setTimeout(async () => {
    if (!current(mc, player, epoch) || !mc.isRconConnected || state.pending !== pending) return;
    const text = await mc._rconSend(`data get entity ${name} Health`).catch(() => null);
    await observeHealth(mc, player, epoch, pending, readHealth(text, name));
  }, 650);
  state.timer.unref?.();
}

function current(mc, player, epoch) {
  return mc.isRunning && mc._playerStatsEpoch === epoch && mc.players.get(player.name) === player;
}
export function readHealth(text, name) {
  const m = text?.match(/^(\S+) has the following entity data:\s*(\d+(?:\.\d+)?)[fF]?\s*$/);
  return m && m[1] === name ? Number(m[2]) : null;
}
export const pendingDeath = (player) => stateOf(player).pending;
export async function observeHealth(mc, player, epoch, pending, health) {
  if (!pending || !(health > 0) || !current(mc, player, epoch)) return;
  const state = stateOf(player);
  if (state.pending !== pending || state.checking === pending) return;
  state.checking = pending;
  const point = await mc
    ._rconSend(`data get entity ${player.name} LastDeathLocation`)
    .catch(() => null);
  if (!current(mc, player, epoch)) return;
  confirmRespawn(
    mc,
    player.name,
    pending,
    point?.startsWith(`${player.name} has the following entity data:`)
      ? lastDeathLocation(point)
      : undefined,
  );
}

export function observePlayer(mc, player, dimensionText, sleeping) {
  const state = stateOf(player);
  const name = player.name;
  const to = parsePlayerDimension(dimensionText, name, { raw: true });
  if (to) {
    const from = state.dimension;
    state.dimension = to;
    if (from && from !== to) {
      mc._addPlayerEvent(
        name,
        'dimension',
        `${dimensionName(from)} → ${dimensionName(to)}（采样）`,
      );
      mc.emit('dimensionChange', { name, from, to });
    }
  }
  if (sleeping !== null) {
    if (state.sleeping !== undefined && state.sleeping !== sleeping) {
      mc._addPlayerEvent(name, sleeping ? 'sleep' : 'wake', sleeping ? '入睡' : '起床');
      mc.emit('playerSleep', { name, sleeping });
    }
    state.sleeping = sleeping;
  }
}
