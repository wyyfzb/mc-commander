import { isSafePlayerName } from '../../utils/player-utils.js';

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
  const stats = mc._loadPlayerRealStats(player.name, uuid);
  const deaths = stats && (stats.deaths ?? 0);
  if (Number.isSafeInteger(deaths) && deaths >= 0) stateOf(player).accounted = deaths;
}

export function reconcileDeaths(mc, player) {
  const state = sessions.get(player);
  if (state?.accounted == null) return;
  const total = mc._loadPlayerRealStats(player.name, player.uuid)?.deaths;
  // 保存可能落后于日志。只补累计计数超过已知死亡的部分，不倒退、不推断重生。
  if (!Number.isSafeInteger(total) || total <= state.accounted) return;
  const count = total - state.accounted;
  state.accounted = total;
  mc._addPlayerEvent(player.name, 'death', `存档补录 ${count} 次死亡，具体时间未知`);
  mc.emit('playerDeath', { name: player.name, source: 'save', count });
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
  mc._addPlayerEvent(name, 'death', cause);
  mc.emit('playerDeath', { name, cause, ...(killer ? { killer } : {}) });
  const player = mc.players.get(name);
  if (!player || !isSafePlayerName(name)) return;
  const state = stateOf(player);
  if (state.accounted != null) state.accounted++;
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
  const dimension = dimensionText?.match(
    /^(\S+) has the following entity data:\s*"([a-z0-9_.-]+:[a-z0-9_./-]+)"\s*$/,
  );
  if (dimension && dimension[1] === name) {
    const from = state.dimension;
    const to = dimension[2];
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
