/**
 * 推送通道（MSMP）自动配置。
 *
 * 面板不提供开关：用户要的是「状态变化及时到达」这个结果，MSMP 只是实现，30 秒轮询是兜底。
 * 把实现摊到用户面前（开关 + 监听/凭据字段 + 手改警告）对零代码用户是纯噪音，且关闭后再开启
 * 还要他记住「必须一次写对三项」这个面板自己才该知道的约束。
 *
 * 三项**一次写入 server.properties 后即持久**；启动前只做核对，健康时一个字节都不写。
 * 需要核对而不是只写一次，是因为文件有多个独立写入方：MC 自己生成的默认文件把 `enabled` 写成
 * false、备份恢复会把旧快照的 server.properties 带回来、面板外的文件编辑与版本升级都会让已写好的
 * 组合失效。启动前是唯一同时看得到「本次要运行的实际文件」与「实例版本」的时点。
 *
 * 核对发生在**启动前**而不是运行中，服务器本次启动即读到，于是「运行中改动要重启才生效」这条
 * 实现细节根本不必进入界面；失败时 `_ensureMsmpConfiguredSafe` 只记日志不挡启动，推送面不可用
 * 则由 RCON / 30 秒轮询兜底。
 *
 * 三项必须**一次性**写成自洽组合（`saveProperties` 内部是 atomicWriteFile，故一次调用即原子
 * 落盘）。实测（MC 26.3，逐字复现）：
 *
 * | 配置 | 结果 |
 * | --- | --- |
 * | 只写 `enabled=true`（TLS 默认 true、keystore 默认空） | 启动崩：`IllegalStateException: Failed to configure TLS for the server management protocol` / `IllegalArgumentException: TLS is enabled but keystore is not configured` |
 * | secret 非 40 位字母数字 | 启动崩：`IllegalStateException: Invalid management server secret, must be 40 alphanumeric characters` |
 *
 * 监听面口径（同样来自实测）：
 * - `host` **不写**：MC 默认 `localhost` ⇒ 仅 loopback 监听（`ss` 实测 `[::ffff:127.0.0.1]:port`）。
 *   这是主要防护面，**绝不能**替用户改成 `0.0.0.0`。
 * - `allowed-origins` **不写**：实测它**不拦截**带任意 `Origin` 的 WS 握手
 *   （设成具体值后，`Origin: http://evil.example` 照常成功）⇒ 写它反而像有防护，属误导。
 *   真实防护＝loopback + 服务端随机端口 + 面板生成的 40 位 secret。
 * - `port` **不写**：用户显式配过端口时尊重它；未配时服务端随机分配。
 */
import crypto from 'crypto';
import { reloadProperties } from './instance-properties.service.js';
import { compareVersions, MSMP_MIN_MC_VERSION } from '@mc-commander/schemas';
import { logger } from '../utils/logger.js';

/** MC 对 `management-server-secret` 的硬要求（实测：非此形态直接崩在启动期） */
const SECRET_LENGTH = 40;
const SECRET_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/**
 * 拒绝采样上界：248 = 62 × 4。直接用 `byte % 62` 会让前 8 个字符概率偏高，
 * 而这是一个**凭据**——偏置会实打实降低熵。
 */
const SECRET_REJECT_ABOVE = 248;
/** MC 对 `management-server-host` 的默认值（未写该键时） */
const DEFAULT_MSMP_HOST = 'localhost';

/** 生成 40 位字母数字 secret（拒绝采样，无取模偏置） */
export function generateMsmpSecret(length = SECRET_LENGTH) {
  const out = [];
  while (out.length < length) {
    for (const byte of crypto.randomBytes((length - out.length) * 2)) {
      if (byte >= SECRET_REJECT_ABOVE) continue;
      out.push(SECRET_CHARSET[byte % SECRET_CHARSET.length]);
      if (out.length === length) break;
    }
  }
  return out.join('');
}

/** secret 是否满足 MC 的要求：恰好 40 位、纯字母数字 */
export function isValidMsmpSecret(value) {
  return typeof value === 'string' && /^[A-Za-z0-9]{40}$/.test(value);
}

/** 读磁盘真实状态（不读内存缓存：文件可能被游戏内命令或 files 路由改过） */
export function readPushChannelState(instance) {
  reloadProperties(instance);
  const props = instance.properties ?? {};
  return {
    // MC 读布尔走 Boolean.valueOf（大小写不敏感，javap 实证）：写 TRUE/True 时 MC 是开着的，
    // 严格比较会让面板长期报「未开启」这个与事实相反的假状态
    enabled: String(props['management-server-enabled']).toLowerCase() === 'true',
    // MC 的默认是 true，故「键不存在」要按 true 读，否则界面会在键缺失时报「未启用 TLS」
    tlsEnabled: String(props['management-server-tls-enabled']).toLowerCase() !== 'false',
    host: props['management-server-host'] || DEFAULT_MSMP_HOST,
    port: Number.parseInt(props['management-server-port'] ?? '0', 10) || 0,
    secretConfigured: isValidMsmpSecret(props['management-server-secret']),
  };
}

/**
 * 版本是否支持这条通道（MC >= MSMP_MIN_MC_VERSION）。
 *
 * 版本未知或读不懂一律按**不支持**：宁可不配置，也不往用户文件里塞无用键。
 * 比较复用契约包的唯一一份解析器——面板与服务端不能对同一串版本号得出不同结论。
 */
function isMsmpSupportedVersion(version) {
  const cmp = compareVersions(version, MSMP_MIN_MC_VERSION);
  return cmp !== null && cmp >= 0;
}

/**
 * 写出一份自洽的「开启」组合：enabled=true + 合法 secret + 不依赖缺失 keystore 的 TLS。
 *
 * 已有合法 secret 时复用（轮换会打断用户已有的 MSMP 客户端）；用户已配好 keystore 且显式开了
 * TLS 时尊重其配置，只补 enabled/secret。
 */
function writePushChannelConfig(instance) {
  const state = readPushChannelState(instance);
  const updates = { 'management-server-enabled': 'true' };
  let secretGenerated = false;

  if (!state.secretConfigured) {
    updates['management-server-secret'] = generateMsmpSecret();
    secretGenerated = true;
  }
  const keystoreConfigured = Boolean(instance.properties?.['management-server-tls-keystore']);
  if (!(state.tlsEnabled && keystoreConfigured)) {
    updates['management-server-tls-enabled'] = 'false';
  }
  instance.saveProperties(updates);
  return { secretGenerated };
}

/**
 * 启动前自动补齐推送配置（幂等；返回写入结果或 null）。
 *
 * **每次都保证「开着且能启动」**，而不只是补缺失键：`enabled=false` 既可能来自 MC 首次运行
 * 写入的默认值，也可能来自面板之外的手改。面板没有关闭入口，保留它只会让用户永远退回
 * 30 秒轮询，且他在面板里没有任何恢复手段。版本不支持时不写（那两项对老版本没有意义）。
 */
export function ensureMsmpConfigured(instance) {
  // 判断前重读磁盘：内存缓存是构造时快照，面板运行期间文件可能被面板之外改过
  if (instance) reloadProperties(instance);
  const props = instance?.properties ?? {};
  if (!isMsmpSupportedVersion(instance?.mcVersion)) return null;

  const state = readPushChannelState(instance);
  const keystoreConfigured = Boolean(props['management-server-tls-keystore']);
  // 「TLS 开 + keystore 空」是那组必崩组合；secret 非法/缺失同样会让服务端启动即退出
  const healthy =
    state.enabled && state.secretConfigured && !(state.tlsEnabled && !keystoreConfigured);
  if (healthy) return null;

  const wasEnabled = state.enabled;
  const result = writePushChannelConfig(instance);
  if (wasEnabled) {
    logger.warn(
      `[${instance.id}] 实时推送配置处于「必崩组合」，已按自洽三项修正（否则服务器启动即退出）`,
    );
  } else {
    logger.info(`[${instance.id}] 已自动开启实时推送（management-server-* 三项），本次启动即生效`);
  }
  return { enabled: true, ...result };
}
