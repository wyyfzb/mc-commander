/**
 * 世界/属性域 API 函数（对照服务端 routes/status.js 契约）
 * config 由调用方从 useConnectionStore 传入（与 src/api/players.ts 同模式）。
 */
import { apiGet, apiPost, apiPut, type ConnectionConfig } from './client'
import type {
  GamerulesResponse,
  GameruleSetResponse,
  ServerProperties,
  UpdatePropertiesResponse,
  WorldInfo,
  WorldRollbackInfo,
  WorldRollbackResponse,
} from './types'

const base = (instanceId: string) => `/api/v1/instances/${instanceId}`

/** 世界信息（GET /instances/:id/world） */
export function apiGetWorld(config: ConnectionConfig, instanceId: string) {
  return apiGet<WorldInfo>(`${base(instanceId)}/world`, config)
}

/**
 * 上一代存档回退可用性（GET /instances/:id/world-rollback）。
 * 只读 level.dat 系三个文件的 stat，不读 NBT、不动文件。
 */
export function apiGetWorldRollback(
  config: ConnectionConfig,
  instanceId: string,
  signal?: AbortSignal,
) {
  return apiGet<WorldRollbackInfo>(`${base(instanceId)}/world-rollback`, config, signal)
}

/**
 * 用 level.dat_old 覆盖 level.dat（POST /instances/:id/world-rollback）。
 * 请求体带 confirm:true 是服务端要求的破坏性动作确认，不是前端弹窗的替代。
 */
export function apiRollbackWorld(config: ConnectionConfig, instanceId: string) {
  return apiPost<WorldRollbackResponse>(`${base(instanceId)}/world-rollback`, config, {
    confirm: true,
  })
}

/**
 * 游戏规则当前值（GET /instances/:id/gamerules）
 *
 * 名单与取值都来自服务器自述（MSMP 结构化优先，RCON 名单 + 逐条读值兜底），前端不参与解析。
 * `source: 'none'` 是「两条通道都不可用」——此时 `rules` 为空，调用方必须按「未读取」呈现，
 * 不能回退任何默认值。
 */
export function apiGetGamerules(
  config: ConnectionConfig,
  instanceId: string,
  signal?: AbortSignal,
) {
  return apiGet<GamerulesResponse>(`${base(instanceId)}/gamerules`, config, signal)
}

/**
 * 写一条游戏规则（PUT /instances/:id/gamerules/:name）
 *
 * 与读同一套类型口径：客户端只交规则名与字符串值，类型由服务端按服务器自述判定。
 * 返回值带实际写入通道（msmp / rcon），供界面在通道降级时如实说明。
 */
export function apiSetGamerule(
  config: ConnectionConfig,
  instanceId: string,
  name: string,
  value: string,
) {
  return apiPut<GameruleSetResponse>(
    `${base(instanceId)}/gamerules/${encodeURIComponent(name)}`,
    config,
    { value },
  )
}

/**
 * server.properties（GET /instances/:id/properties）
 * 敏感键以 "********" 占位符返回；difficulty/gamemode 为运行中真实值覆盖。
 */
export function apiGetProperties(config: ConnectionConfig, instanceId: string) {
  return apiGet<ServerProperties>(`${base(instanceId)}/properties`, config)
}

/**
 * 更新 server.properties（PUT /instances/:id/properties）
 * 响应 data={restartRequired: string[]}：需重启生效的属性键列表；
 * 部分属性（white-list/difficulty/gamemode 等）运行中下发命令即时生效。
 */
export function apiUpdateProperties(
  config: ConnectionConfig,
  instanceId: string,
  props: ServerProperties,
) {
  return apiPut<UpdatePropertiesResponse>(`${base(instanceId)}/properties`, config, props)
}
