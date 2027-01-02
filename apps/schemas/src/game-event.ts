import { z } from 'zod'

/** 站内与外部订阅使用相同的游戏语义，渠道选择互不影响。 */
export const GAME_EVENTS = {
  join: { label: '玩家加入', webhook: 'player.join' },
  leave: { label: '玩家离开', webhook: 'player.leave' },
  death: { label: '玩家死亡', webhook: 'player.death' },
  revive: { label: '玩家重生', webhook: 'player.respawn' },
  achievement: { label: '进度、目标与挑战', webhook: 'player.achievement' },
  dimension: { label: '维度变化', webhook: 'player.dimension' },
  sleep: { label: '入睡与起床', webhook: 'player.sleep' },
  chat: { label: '公开聊天', webhook: 'player.chat' },
  nameList: { label: '名单与权限', webhook: 'instance.lists' },
  gamerule: { label: '游戏规则变化', webhook: 'instance.gamerule' },
  weatherChange: { label: '天气变化', webhook: 'instance.weather' },
} as const

export type GameEventType = keyof typeof GAME_EVENTS
export const GAME_EVENT_TYPES = Object.keys(GAME_EVENTS) as GameEventType[]
export const gameEventTypeSchema = z.enum(GAME_EVENT_TYPES)

const player = { name: z.string().min(1), uuid: z.string().optional() }
const source = z.enum(['log', 'msmp', 'sample', 'save'])
const location = z.object({ dimension: z.string(), x: z.number(), y: z.number(), z: z.number() })
export const gameEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('join'), source, ...player }),
  z.object({ type: z.literal('leave'), source, ...player }),
  z.discriminatedUnion('source', [
    z.object({
      type: z.literal('death'),
      source: z.literal('log'),
      ...player,
      cause: z.string().optional(),
      killer: z.string().optional(),
    }),
    z.object({
      type: z.literal('death'),
      source: z.enum(['save', 'sample']),
      ...player,
      count: z.number().int().positive(),
    }),
  ]),
  z.object({ type: z.literal('revive'), source, ...player, lastDeath: location.optional() }),
  z.object({
    type: z.literal('achievement'),
    source,
    ...player,
    advancement: z.string(),
    frame: z.enum(['task', 'goal', 'challenge']),
  }),
  z.object({ type: z.literal('dimension'), source, ...player, from: z.string(), to: z.string() }),
  z.object({ type: z.literal('sleep'), source, ...player, sleeping: z.boolean() }),
  z.object({ type: z.literal('chat'), source, ...player, message: z.string() }),
  z.object({
    type: z.literal('nameList'),
    source,
    list: z.enum(['allowlist', 'operators', 'bans', 'ipBans']),
    action: z.enum(['added', 'removed']),
    target: z.string().optional(),
  }),
  z.object({
    type: z.literal('gamerule'),
    source,
    key: z.string(),
    value: z.union([z.boolean(), z.number().int()]),
  }),
  z.object({
    type: z.literal('weatherChange'),
    source,
    weather: z.enum(['clear', 'rain', 'thunder']),
  }),
])
export type GameEvent = z.infer<typeof gameEventSchema>
