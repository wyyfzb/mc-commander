import { z } from 'zod'

// 原版三界使用短名；其他维度保留完整资源标识。
export const playerDimensionSchema = z.union([
  z.enum(['overworld', 'nether', 'end']),
  z.string().regex(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/),
])
export const playerGameModeSchema = z.enum(['survival', 'creative', 'adventure', 'spectator'])
export const weatherTypeSchema = z.enum(['clear', 'rain', 'thunder'])

export const spawnPointSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
  dimension: z.string().optional(),
})

export const playerPositionSchema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
})

export const playerEventSchema = z.object({
  type: z.string(),
  message: z.string(),
  count: z.number().int().positive().optional(),
  // epoch 毫秒（output-parser 的产出与 playerdata 持久化形态；消费端 new Date(n) 归一）
  timestamp: z.number(),
})

export const playerSessionSchema = z.object({
  // epoch 毫秒（本仓时刻表示的统一口径：与顶层 joinTime / events.timestamp 一致）
  start: z.number(),
  end: z.number().nullable(),
  duration: z.number(),
})

export const playerStatsSchema = z.object({
  totalOnline: z.number(),
  loginCount: z.number(),
  offlineSince: z.number(),
  deathCount: z.number(),
  achievementCount: z.number(),
  sleepCount: z.number(),
})

export const playerPotionEffectSchema = z.object({
  id: z.string(),
  name: z.string(),
  level: z.number(),
  durationSeconds: z.number(),
  isBeneficial: z.boolean(),
})

export const ipHistoryEntrySchema = z.object({
  ip: z.string(),
  lastSeen: z.string(),
  count: z.number(),
})

export const inventoryItemSchema = z.object({
  id: z.string(),
  count: z.number(),
  slot: z.number(),
  durability: z.number().nullable(),
  enchanted: z.boolean(),
  customName: z.string().nullable(),
})

const equipmentSchema = z.object({
  helmet: inventoryItemSchema.nullable(),
  chestplate: inventoryItemSchema.nullable(),
  leggings: inventoryItemSchema.nullable(),
  boots: inventoryItemSchema.nullable(),
  offhand: inventoryItemSchema.nullable(),
})

export const playerInventorySchema = z.object({
  quickbar: z.array(inventoryItemSchema.nullable()),
  main: z.array(inventoryItemSchema.nullable()),
  equipment: equipmentSchema,
  enderChest: z.array(inventoryItemSchema.nullable()),
  source: z.enum(['snapshot', 'realtime']),
  partial: z.boolean(),
})

/** 当前读取的异常与可用快照并存，不能由快照的完整性反推实时读取结果。 */
const inventoryIssueSchema = z.enum(['incomplete', 'truncated', 'failed']).optional()

/** 玩家列表项（在线/离线超集） */
export const playerSchema = z.object({
  name: z.string(),
  uuid: z.string(),
  isOnline: z.boolean(),
  // 只在同一会话内比较采样序号；离线为 null、0。
  sessionId: z.string().min(1).nullable(),
  statsVersion: z.number().int().nonnegative(),
  ip: z.string(),
  joinTime: z.number().nullable(),
  // 离线玩家无进行中会话 → null（服务端两分支装配均产出该字段）
  onlineTime: z.number().nullable(),
  totalPlayTime: z.number(),
  isOp: z.boolean(),
  /**
   * 满员时是否免排队（`ops.json` 的 `bypassesPlayerLimit`）：为真时该 OP 在满员服务器上仍可进入。
   * 可选是因为它只对「已设为 OP 且显式打开」的玩家为真；非 OP、旧文件缺该键、以及既有前端夹具
   * 都不携带它，调用方须按「非真即未开启」处理。
   */
  bypassesPlayerLimit: z.boolean().optional(),
  isWhitelisted: z.boolean(),
  isBanned: z.boolean(),
  banExpiresAt: z.number().nullable(),
  isIpBanned: z.boolean(),
  ipBanExpiresAt: z.number().nullable(),
  isFakePlayer: z.boolean(),
  lastSeen: z.string().nullable(),
  health: z.number().nullable(),
  maxHealth: z.number().nullable(),
  hunger: z.number().nullable(),
  xpLevel: z.number().nullable(),
  spawnPoint: spawnPointSchema.nullable(),
  respawnPoint: spawnPointSchema.nullable(),
  // 只有本次查证未设置个人复活点，才能按世界出生点传送。
  respawnKnown: z.boolean(),
  position: playerPositionSchema.nullable(),
  gameMode: playerGameModeSchema.nullable(),
  dimension: playerDimensionSchema.nullable(),
  armor: z.number().nullable(),
  xpProgress: z.number().nullable(),
  ping: z.number().nullable(),
  isSleeping: z.boolean(),
  isAfk: z.boolean(),
  isFlying: z.boolean(),
  isSneaking: z.boolean(),
  isSprinting: z.boolean(),
  isBurning: z.boolean().optional(),
  isFrozen: z.boolean().optional(),
  potionEffects: z.array(playerPotionEffectSchema).optional(),
  ipHistory: z.array(ipHistoryEntrySchema).optional(),
  inventory: playerInventorySchema.nullable(),
  inventoryIssue: inventoryIssueSchema,
  events: z.array(playerEventSchema),
  sessions: z.array(playerSessionSchema),
  stats: playerStatsSchema,
})

/** 玩家列表（在线 + 离线混合，非分页信封） */
export const playerListSchema = z.array(playerSchema)

/** 单人详情沿用名单结构，额外填充物品栏和复活点读数。 */
export const playerDetailsResponseSchema = playerSchema

/** 封禁操作响应（临时封禁返回到期时间，永久/未传时长为 null） */
export const banResponseBodySchema = z.object({
  expiresAt: z.number().nullable(),
})

/** 封禁记录 */
export const banRecordSchema = z.object({
  targetType: z.enum(['player', 'ip']),
  target: z.string(),
  reason: z.string(),
  isActive: z.boolean(),
  isPermanent: z.boolean(),
  expiresAt: z.number().nullable(),
  /**
   * 是否**由到期结束**（已过期，而非有人解封）。只有官方封禁文件里的条目判得准——
   * 解封会把条目从文件里删掉，故「文件里还在但到期时间已过」只可能是到期；
   * 面板自己的临时封禁记录无法区分「提前解封」与「到期」，一律 false（按已解封展示）。
   */
  expired: z.boolean(),
  // 原版封禁文件的 created 字段可缺省（旧版/手工编辑的封禁文件）
  createdAt: z.string().nullable(),
  /**
   * 「谁封的」——原版封禁条目的 `source`（控制台/RCON 下发写 `Server`/`Rcon`，游戏内 OP 写其名字）。
   * 可选：旧版或手工编辑的封禁文件可能没有该字段；面板自实现的临时封禁记录也只从对应原版条目取，
   * 取不到时为 null，界面按「未知」处理而不是猜一个来源。
   */
  source: z.string().nullable().optional(),
})

/** 封禁记录列表（生效中在前 + 历史，非分页信封） */
export const banRecordListSchema = z.array(banRecordSchema)

/** 封禁请求体 */
export const banRequestBodySchema = z.object({
  reason: z.string().optional(),
  duration: z.string().nullable().optional(),
  ip: z.string().optional(),
})

// 类型导出
export type SpawnPoint = z.infer<typeof spawnPointSchema>
export type PlayerPosition = z.infer<typeof playerPositionSchema>
export type PlayerDimension = z.infer<typeof playerDimensionSchema>
export type PlayerGameMode = z.infer<typeof playerGameModeSchema>
export type WeatherType = z.infer<typeof weatherTypeSchema>
export type PlayerEvent = z.infer<typeof playerEventSchema>
export type PlayerSession = z.infer<typeof playerSessionSchema>
export type PlayerStats = z.infer<typeof playerStatsSchema>
export type PlayerPotionEffect = z.infer<typeof playerPotionEffectSchema>
export type IpHistoryEntry = z.infer<typeof ipHistoryEntrySchema>
export type InventoryItem = z.infer<typeof inventoryItemSchema>
export type PlayerInventory = z.infer<typeof playerInventorySchema>
export type Player = z.infer<typeof playerSchema>
export type PlayerList = z.infer<typeof playerListSchema>
export type PlayerDetailsResponse = z.infer<typeof playerDetailsResponseSchema>
export type BanResponseBody = z.infer<typeof banResponseBodySchema>
export type BanRecord = z.infer<typeof banRecordSchema>
export type BanRecordList = z.infer<typeof banRecordListSchema>
export type BanRequestBody = z.infer<typeof banRequestBodySchema>
