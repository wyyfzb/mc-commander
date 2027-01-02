import { z } from 'zod'

export const worldDimensionSchema = z.object({
  name: z.string(),
  icon: z.string(),
  playerCount: z.number(),
})

export const worldInfoSchema = z.object({
  name: z.string(),
  type: z.string(),
  seed: z.string(),
  sizeGB: z.number(),
  difficulty: z.string(),
  difficultySource: z.enum(['live', 'save', 'config', 'default']),
  gameMode: z.string(),
  gameModeSource: z.enum(['save', 'config', 'default']),
  viewDistance: z.number(),
  simulationDistance: z.number(),
  onlinePlayers: z.number(),
  maxPlayers: z.number(),
  spawnProtection: z.number(),
  maxWorldSize: z.number(),
  allowFlight: z.boolean(),
  hardcore: z.boolean(),
  pvp: z.boolean(),
  commandBlock: z.boolean(),
  generateStructures: z.boolean(),
  whiteList: z.boolean(),
  onlineMode: z.boolean(),
  lastSave: z.string().nullable(),
  gameDays: z.number().nullable(),
  dimensions: z.array(worldDimensionSchema),
})

/** server.properties 键值对（GET /properties 全量响应，值均为 properties 文件文本） */
export const serverPropertiesSchema = z.record(z.string(), z.string())

export type WorldDimension = z.infer<typeof worldDimensionSchema>
export type WorldInfo = z.infer<typeof worldInfoSchema>

/** server.properties 键值对 */
export type ServerProperties = Record<string, string>

export const updatePropertiesResponseSchema = z.object({
  restartRequired: z.array(z.string()),
})

export type UpdatePropertiesResponse = z.infer<typeof updatePropertiesResponseSchema>
export type ServerPropertiesMap = z.infer<typeof serverPropertiesSchema>

/**
 * 游戏规则快照：**名单由服务器自述**，面板不按版本猜。
 *
 * 三态必须分开：`missing`（该版本没有这条规则）与 `unreadable`（读失败）都不能在界面上
 * 显示成"默认值"——那会把"没读到"伪装成事实。只有 `current` 带得出值。
 * `name` 已剥掉 `minecraft:` 命名空间，可直接作为 `/gamerule` 的命令实参
 * （实测 1.21.11 与 26.3 都接受裸名）。
 */
export const gameruleEntrySchema = z.object({
  name: z.string(),
  status: z.enum(['current', 'missing', 'unreadable']),
  type: z.enum(['boolean', 'integer']).nullable(),
  value: z.string().nullable(),
})

/**
 * `source` 交代这份快照来自哪条通道：`msmp` 结构化一次取全、`rcon` 名单 + 逐条读值、
 * `none` 两通道都不可用（此时 `rules` 为空，前端保持"未读取"而不是"全是默认值"）。
 *
 * `rosterFailed` 把「通道不通」与「通道通、但这一问没答上来」分开，两种情况都是空 `rules`，
 * 但结论完全不同：前者该去查连接，后者该重试。只看 `rules` 为空会让界面把名单超时
 * 报成"两通道都不可用"——那是假结论。此时 `source` 仍是实际用到的通道（`rcon`）。
 */
export const gamerulesResponseSchema = z.object({
  source: z.enum(['msmp', 'rcon', 'none']),
  rules: z.array(gameruleEntrySchema),
  rosterFailed: z.boolean().optional(),
})

/** 写一条游戏规则。值保持字符串：类型由服务端从服务器自述的 type 判定，不让客户端决定 */
export const gameruleSetRequestBodySchema = z.object({
  value: z.string().trim().min(1).max(64),
})

export const gameruleSetResponseSchema = z.object({
  name: z.string(),
  value: z.string(),
  /** 实际写入通道：MSMP 结构化优先，取不到时退回命令 */
  channel: z.enum(['msmp', 'rcon']),
})

export type GameruleEntry = z.infer<typeof gameruleEntrySchema>
export type GamerulesResponse = z.infer<typeof gamerulesResponseSchema>
export type GameruleSetRequestBody = z.infer<typeof gameruleSetRequestBodySchema>
export type GameruleSetResponse = z.infer<typeof gameruleSetResponseSchema>

/**
 * 世界目录里三个 level.dat 系文件的只读信息。
 * `exists=false` 时 size/modifiedAt 为 null——「没有这个文件」与「有但空」必须分开。
 */
export const worldFileInfoSchema = z.object({
  exists: z.boolean(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  modifiedAt: z.string().nullable(),
})

/**
 * 上一代存档回退的可用性。
 *
 * `restorable` 只在「level.dat_old 存在且服务器已停止」时为 true；`reason` 交代
 * 不可回退的具体原因（`server_running` / `missing_level_dat_old`），前端据此给
 * 下一步动作，而不是把按钮灰掉却不说为什么。
 */
export const worldRollbackInfoSchema = z.object({
  levelDat: worldFileInfoSchema,
  levelDatOld: worldFileInfoSchema,
  levelDatNew: worldFileInfoSchema,
  restorable: z.boolean(),
  reason: z.enum(['server_running', 'missing_level_dat_old']).nullable(),
})
export type WorldRollbackInfo = z.infer<typeof worldRollbackInfoSchema>

/** 回退结果：`safetyFile` 是回退前对当前 level.dat 做的本地副本（没有 level.dat 时为 null） */
export const worldRollbackResponseSchema = z.object({
  restored: z.literal(true),
  /** 世界目录名（level-name）：安全副本就落在它下面，回执不必让用户自己猜 */
  worldName: z.string(),
  safetyFile: z.string().nullable(),
  restoredAt: z.string(),
})
export type WorldRollbackResponse = z.infer<typeof worldRollbackResponseSchema>

/** 回退请求必须显式确认：这是覆盖 level.dat 的破坏性写入，裸 POST 不应生效 */
export const worldRollbackRequestBodySchema = z.object({
  confirm: z.literal(true),
})
export type WorldRollbackRequestBody = z.infer<typeof worldRollbackRequestBodySchema>
