/**
 * 玩家管理 API 函数（对照服务端 routes/players.js 契约）
 * 操作类端点全部实时落地命令；给予/传送/gamemode/clear/tell 等走通用 command 端点。
 */
import type { CommandResponse, InstanceCommandRequestBody } from '@mc-commander/schemas'
import { apiDelete, apiGet, apiPost, type ConnectionConfig } from './client'
import type { BanRequestBody, Player } from './types'

const base = (instanceId: string) => `/api/v1/instances/${instanceId}`

type PlayerRespawn = Pick<
  Player,
  | 'name'
  | 'isOnline'
  | 'sessionId'
  | 'statsVersion'
  | 'respawnKnown'
  | 'respawnPoint'
  | 'spawnPoint'
>

export function apiPlayerRespawn(config: ConnectionConfig, instanceId: string, name: string) {
  return apiGet<PlayerRespawn>(
    `${base(encodeURIComponent(instanceId))}/players/${encodeURIComponent(name)}/details?fields=respawn`,
    config,
  )
}

/** 设置 OP（POST /players/:player/op → op <name>） */
export function apiOpPlayer(config: ConnectionConfig, instanceId: string, playerName: string) {
  return apiPost<null>(`${base(instanceId)}/players/${playerName}/op`, config)
}

/** 取消 OP（DELETE /players/:player/op → deop <name>） */
export function apiDeopPlayer(config: ConnectionConfig, instanceId: string, playerName: string) {
  return apiDelete<null>(`${base(instanceId)}/players/${playerName}/op`, config)
}

/** 踢出（POST /players/:player/kick {reason?} → kick <name> <reason>；reason 消毒由服务端处理） */
export function apiKickPlayer(
  config: ConnectionConfig,
  instanceId: string,
  playerName: string,
  reason?: string,
) {
  return apiPost<null>(`${base(instanceId)}/players/${playerName}/kick`, config, { reason })
}

/**
 * 封禁（POST /players/:player/ban {reason?, duration?, ip?}）
 * duration 为 s/m/h/d/w/mo 语法（如 "1h"）；缺省=永久。响应 data={expiresAt: number|null}
 */
export function apiBanPlayer(
  config: ConnectionConfig,
  instanceId: string,
  playerName: string,
  body: BanRequestBody,
) {
  return apiPost<{ expiresAt: number | null }>(
    `${base(instanceId)}/players/${playerName}/ban`,
    config,
    body,
  )
}

/** 解封（按玩家名，POST /players/:player/pardon → pardon <name>） */
export function apiPardonPlayer(config: ConnectionConfig, instanceId: string, playerName: string) {
  return apiPost<null>(`${base(instanceId)}/players/${playerName}/pardon`, config)
}

/** 解封（按目标+类型，POST /players/bans/:target/pardon {targetType:'player'|'ip'}） */
export function apiPardonBan(
  config: ConnectionConfig,
  instanceId: string,
  target: string,
  targetType: 'player' | 'ip',
) {
  return apiPost<null>(`${base(instanceId)}/players/bans/${target}/pardon`, config, { targetType })
}

/** 加入白名单（POST /players/:player/whitelist/add → whitelist add <name>） */
export function apiAddWhitelist(config: ConnectionConfig, instanceId: string, playerName: string) {
  return apiPost<null>(`${base(instanceId)}/players/${playerName}/whitelist/add`, config)
}

/** 移除白名单（DELETE /players/:player/whitelist → whitelist remove <name>） */
export function apiRemoveWhitelist(
  config: ConnectionConfig,
  instanceId: string,
  playerName: string,
) {
  return apiDelete<null>(`${base(instanceId)}/players/${playerName}/whitelist`, config)
}

export const COMMAND_DELIVERED_WITHOUT_RESPONSE = '命令已投递，未确认游戏执行'
export const COMMAND_EMPTY_RESPONSE = '游戏已响应，未返回文字'

export function commandResponseText(response: CommandResponse) {
  return response === null
    ? COMMAND_DELIVERED_WITHOUT_RESPONSE
    : response.trim() || COMMAND_EMPTY_RESPONSE
}

/** 字符串（含空串）是游戏回执；null 仅表示 stdin 投递已确认。 */
export function apiSendCommand(
  config: ConnectionConfig,
  instanceId: string,
  command: string,
  source?: InstanceCommandRequestBody['source'],
  options?: Pick<InstanceCommandRequestBody, 'requireResponse'>,
): Promise<CommandResponse> {
  return apiPost<CommandResponse>(`${base(encodeURIComponent(instanceId))}/command`, config, {
    command,
    ...(source ? { source } : {}),
    ...options,
  })
}
