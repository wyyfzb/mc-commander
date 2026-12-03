/**
 * 服务器/部署域 API 函数（对照服务端 routes/server-jar.js + status.js 契约）
 * config 由调用方从 useConnectionStore 传入（与 src/api/players.ts 同模式）。
 */
import { apiDelete, apiGet, apiPost, apiPut, type ConnectionConfig } from './client'
import type {
  DeployCancelResponse,
  DeployRequest,
  DeployResult,
  DeployStatusResponse,
  InstanceDeleteRequestBody,
  InstanceDeleteResponse,
  InstanceStatus,
  InstanceUpdatePayload,
  ServerPing,
  ThreadDump,
  LogSearchResponse,
  UpgradeRequest,
  UpgradeStartResponse,
  UpgradeCancelResponse,
  VersionsResponse,
} from './types'

const INSTANCE_LIFECYCLE_TIMEOUT_MS = 20_000

export const INSTANCE_RESTART_SPAWNED = '新进程已启动，游戏就绪状态待确认'

/** 重启回执只确认新进程已启动，游戏就绪由服务器状态另行确认。 */
export function apiRestartInstance(config: ConnectionConfig, instanceId: string) {
  return apiPost<null>(
    `/api/v1/instances/${encodeURIComponent(instanceId)}/restart`,
    config,
    undefined,
    { timeoutMs: INSTANCE_LIFECYCLE_TIMEOUT_MS },
  )
}

export function apiStopInstance(config: ConnectionConfig, instanceId: string) {
  return apiPost<null>(
    `/api/v1/instances/${encodeURIComponent(instanceId)}/stop`,
    config,
    undefined,
    { timeoutMs: INSTANCE_LIFECYCLE_TIMEOUT_MS },
  )
}

/** 存档回执确认存档已写入磁盘。 */
export function apiSaveInstance(config: ConnectionConfig, instanceId: string) {
  return apiPost<null>(`/api/v1/instances/${encodeURIComponent(instanceId)}/save`, config)
}

/** 服务端版本列表（GET /versions?type=；fabric 额外返回 loaders） */
export function apiGetServerVersions(config: ConnectionConfig, type: string) {
  return apiGet<VersionsResponse>(`/api/v1/versions?type=${encodeURIComponent(type)}`, config)
}

/** 实测玩家能否连进服务器（POST /instances/:id/reachability）；探测含 4s 超时，故放宽到 30s */
export function apiCheckReachability(config: ConnectionConfig, instanceId: string) {
  return apiPost<{ state: string | null }>(
    `/api/v1/instances/${encodeURIComponent(instanceId)}/reachability`,
    config,
    {},
    { timeoutMs: 30_000 },
  )
}

/** 用 Server List Ping 读一次服务器自述（POST /instances/:id/server-ping）；服务端 3s 超时 */
export function apiPingServer(config: ConnectionConfig, instanceId: string) {
  return apiPost<ServerPing>(
    `/api/v1/instances/${encodeURIComponent(instanceId)}/server-ping`,
    config,
    {},
    { timeoutMs: 10_000 },
  )
}

/**
 * 请求一次线程转储（POST /instances/:id/thread-dump）。
 * 服务端自己等日志收尾，最多约 5s；前端超时留到 10s，避免先把请求判死。
 */
export function apiThreadDump(config: ConnectionConfig, instanceId: string) {
  return apiPost<ThreadDump>(
    `/api/v1/instances/${encodeURIComponent(instanceId)}/thread-dump`,
    config,
    {},
    { timeoutMs: 10_000 },
  )
}

/**
 * 在归档日志（logs/*.log.gz）里搜历史行（GET /instances/:id/log-search）。
 * 只读本机文件，不上传；结果按命中行数截断，`truncated` 表示还有没返回的。
 */
export function apiSearchLogs(config: ConnectionConfig, instanceId: string, q: string, limit = 50) {
  const params = new URLSearchParams({ q, limit: String(limit) })
  return apiGet<LogSearchResponse>(
    `/api/v1/instances/${encodeURIComponent(instanceId)}/log-search?${params}`,
    config,
  )
}

/** 部署新服务器（POST /instances/deploy）；同步长请求（jar 下载数分钟），超时放大到 10 分钟 */
export function apiDeployInstance(config: ConnectionConfig, payload: DeployRequest) {
  return apiPost<DeployResult>('/api/v1/instances/deploy', config, payload, {
    timeoutMs: 10 * 60_000,
  })
}

/** 部署进度兜底查询（GET /instances/deploy/status）；无部署/已终态返回空态 { deploying: false }
 *  extraQuery 供 e2e mock 切换场景（真实服务端忽略未知查询参数） */
export function apiGetDeployStatus(
  config: ConnectionConfig,
  signal?: AbortSignal,
  extraQuery = '',
) {
  return apiGet<DeployStatusResponse>(
    `/api/v1/instances/deploy/status${extraQuery}`,
    config,
    signal,
  )
}

/** 取消注册前的部署：服务端按 instanceId 中断任务、清理未完成的服务器目录。 */
export function apiCancelDeploy(config: ConnectionConfig, instanceId: string) {
  return apiPost<DeployCancelResponse>('/api/v1/instances/deploy/cancel', config, { instanceId })
}

/** 卸载服务器（DELETE /instances/:id；危险操作的服务器名确认由服务端强制，
 *  confirmName 必须是该服务器名；服务器没有任何备份时服务端回 409，
 *  需带 acknowledgeIrreversible 重发） */
export function apiUninstallInstance(
  config: ConnectionConfig,
  instanceId: string,
  payload: InstanceDeleteRequestBody,
) {
  return apiDelete<InstanceDeleteResponse>(`/api/v1/instances/${instanceId}`, config, {
    body: payload,
  })
}

/** 更新服务器配置（PUT /instances/:id）。 */
export function apiUpdateInstance(
  config: ConnectionConfig,
  instanceId: string,
  payload: InstanceUpdatePayload,
) {
  return apiPut<InstanceStatus>(`/api/v1/instances/${instanceId}`, config, payload)
}

/** 服务器版本升级（POST /instances/:id/upgrade；202 异步，WS 推送进度） */
export function apiUpgradeInstance(
  config: ConnectionConfig,
  instanceId: string,
  payload: UpgradeRequest,
) {
  return apiPost<UpgradeStartResponse>(`/api/v1/instances/${instanceId}/upgrade`, config, payload)
}

/** 取消在途升级（POST /instances/:id/upgrade/cancel）：中断备份等待/下载/首启校验；
 *  替换之后的取消由服务端回滚到旧版本，实际结果以 upgradeProgress 终态事件为准 */
export function apiCancelUpgrade(config: ConnectionConfig, instanceId: string) {
  return apiPost<UpgradeCancelResponse>(
    `/api/v1/instances/${instanceId}/upgrade/cancel`,
    config,
    {},
  )
}

/** 查询升级状态（GET /instances/:id/upgrade/status） */
export function apiGetUpgradeStatus(config: ConnectionConfig, instanceId: string) {
  return apiGet<{
    upgrading: boolean
    instanceId?: string
    stage?: string
    percent?: number
    detail?: string
  }>(`/api/v1/instances/${instanceId}/upgrade/status`, config)
}
