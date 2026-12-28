import Database from 'better-sqlite3';
import path from 'path';
import config from '../config.js';
import { ensureDir } from '../utils/fs-utils.js';
import { logger } from '../utils/logger.js';

let db = null;

export function initDatabase() {
  const dbPath = path.join(config.dataDir || './var/data', 'mc_commander.db');

  // mkdir recursive 幂等，不做 existsSync 预检
  ensureDir(path.dirname(dbPath));

  db = new Database(dbPath);

  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  createTables();

  logger.info(`Database initialized at ${dbPath}`);
  return db;
}

function createTables() {
  // 实例表
  db.exec(`
    CREATE TABLE IF NOT EXISTS instances (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      status TEXT DEFAULT 'stopped',
      jar_file TEXT,
      java_path TEXT DEFAULT 'java',
      max_memory TEXT DEFAULT '2G',
      min_memory TEXT DEFAULT '1G',
      start_command TEXT,
      server_path TEXT,
      mc_version TEXT,
      mod_loader TEXT DEFAULT 'Vanilla',
      port INTEGER DEFAULT 25565,
      auto_start INTEGER DEFAULT 0,
      auto_restart INTEGER DEFAULT 1,
      total_uptime INTEGER DEFAULT 0,
      jvm_args TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 迁移：为已有数据库添加 total_uptime 字段（SQLite ALTER TABLE 兼容）
  try {
    db.prepare('SELECT total_uptime FROM instances LIMIT 1').get();
  } catch {
    db.exec('ALTER TABLE instances ADD COLUMN total_uptime INTEGER DEFAULT 0');
    logger.info('Migration: added total_uptime column to instances table');
  }

  // 迁移：实例意外停止自动重启默认开启（新功能，用 user_version 标记一次性执行）
  const userVersion = db.pragma('user_version', { simple: true });
  if (userVersion < 1) {
    db.exec('UPDATE instances SET auto_restart = 1 WHERE auto_restart = 0');
    db.pragma('user_version = 1');
    logger.info('Migration: enabled auto_restart for all instances (default on)');
  }

  // 迁移：jvm_args 结构化启动参数列（实例级 jvmArgs 持久化，
  // 替代自由 startCommand 写入面；JSON 数组文本存储）
  if (userVersion < 2) {
    try {
      db.prepare('SELECT jvm_args FROM instances LIMIT 1').get();
    } catch {
      db.exec('ALTER TABLE instances ADD COLUMN jvm_args TEXT');
    }
    db.pragma('user_version = 2');
    logger.info('Migration: added jvm_args column to instances table');
  }

  // 备份表
  db.exec(`
    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      type TEXT DEFAULT 'manual',
      size INTEGER DEFAULT 0,
      status TEXT DEFAULT 'creating',
      file_path TEXT,
      world_name TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (instance_id) REFERENCES instances(id) ON DELETE CASCADE
    )
  `);

  // 迁移：backups 表增加 updated_at 列（v3）——恢复互斥状态机（status='restoring'）
  // 的卡死清理需要"状态最后变更时间"：creating 的年龄可用 created_at 判断，
  // 但 restoring 可能发生在很久以前创建的备份上（创建时间≠状态变更时间），
  // 必须用 updated_at 判断恢复是否卡死（超过阈值 → 重置回 completed）
  if (userVersion < 3) {
    try {
      db.prepare('SELECT updated_at FROM backups LIMIT 1').get();
    } catch {
      db.exec('ALTER TABLE backups ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP');
    }
    db.pragma('user_version = 3');
    logger.info('Migration: added updated_at column to backups table');
  }

  // 定时任务表
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      cron_expression TEXT NOT NULL,
      command TEXT,
      is_enabled INTEGER DEFAULT 1,
      last_run_at TEXT,
      next_run_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (instance_id) REFERENCES instances(id) ON DELETE CASCADE
    )
  `);

  // 迁移：scheduled_tasks 表增加 last_run_status 列（v5）——最近一次触发结果
  // （never/success/failed/skipped）落库，失败/跳过对用户可见；
  // 列默认值 never 兜底新增行，存量行补列后同样得到 never
  if (userVersion < 5) {
    try {
      db.prepare('SELECT last_run_status FROM scheduled_tasks LIMIT 1').get();
    } catch {
      db.exec("ALTER TABLE scheduled_tasks ADD COLUMN last_run_status TEXT DEFAULT 'never'");
    }
    db.pragma('user_version = 5');
    logger.info('Migration: added last_run_status column to scheduled_tasks table');
  }

  // 迁移 v6：审计日志 + 命令历史（append-only 双表）
  if (userVersion < 6) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id TEXT,
        action TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        detail TEXT,
        source TEXT DEFAULT 'api',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS command_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id TEXT NOT NULL,
        command TEXT NOT NULL,
        source TEXT DEFAULT 'api',
        success INTEGER DEFAULT 1,
        response TEXT,
        duration_ms INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_audit_instance ON audit_logs(instance_id);
      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);
      CREATE INDEX IF NOT EXISTS idx_cmd_instance ON command_history(instance_id);
      CREATE INDEX IF NOT EXISTS idx_cmd_created ON command_history(created_at);
    `);
    db.pragma('user_version = 6');
    logger.info('Migration: added audit_logs and command_history tables');
  }

  // 迁移 v7：Webhook 外部通知 + 投递日志
  if (userVersion < 7) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS webhooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT,
        events TEXT DEFAULT '[]',
        instance_id TEXT,
        is_enabled INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (instance_id) REFERENCES instances(id) ON DELETE CASCADE
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        webhook_id INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        instance_id TEXT,
        payload TEXT,
        status TEXT DEFAULT 'pending',
        response_status INTEGER,
        response_body TEXT,
        duration_ms INTEGER,
        attempts INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_webhooks_enabled ON webhooks(is_enabled);
      CREATE INDEX IF NOT EXISTS idx_webhooks_instance ON webhooks(instance_id);
      CREATE INDEX IF NOT EXISTS idx_deliveries_webhook ON webhook_deliveries(webhook_id);
      CREATE INDEX IF NOT EXISTS idx_deliveries_created ON webhook_deliveries(created_at);
    `);
    db.pragma('user_version = 7');
    logger.info('Migration: added webhooks and webhook_deliveries tables');
  }

  // 临时封禁表（服务端自实现 tempban：原版 ban 立即生效 + 到期自动 pardon）
  db.exec(`
    CREATE TABLE IF NOT EXISTS temp_bans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT NOT NULL,
      target_type TEXT NOT NULL DEFAULT 'player',
      target TEXT NOT NULL,
      reason TEXT,
      expires_at INTEGER NOT NULL,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (instance_id) REFERENCES instances(id) ON DELETE CASCADE
    )
  `);

  // 通知事件日志表（广播前落库：断线补齐 + 投递审计）。
  // 高频事件（log/status 快照/performance/tps）不落库，仅通知类事件落库
  db.exec(`
    CREATE TABLE IF NOT EXISTS notification_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT,
      type TEXT NOT NULL,
      data TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // v8：audit_logs.instance_id 放宽为可空——全局动作（API Key 轮换、管理员
  // 登录/登出/改密等）没有实例上下文，原 NOT NULL 约束导致这些审计写入
  // 失败且被 recordAudit 静默吞掉（仅 warn），审计链路存在盲区。
  // SQLite 无法直接改列约束：重建表 + 复制 + 原名替换；新库由上方 v6 建表
  // 语句直接可空，此处仅在检测到 notnull 标记时执行重建。
  if (userVersion < 8) {
    const auditInstanceId = db
      .prepare('PRAGMA table_info(audit_logs)')
      .all()
      .find((c) => c.name === 'instance_id');
    if (auditInstanceId?.notnull) {
      db.exec(`
        CREATE TABLE audit_logs_v8 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          instance_id TEXT,
          action TEXT NOT NULL,
          target_type TEXT,
          target_id TEXT,
          detail TEXT,
          source TEXT DEFAULT 'api',
          created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO audit_logs_v8 (id, instance_id, action, target_type, target_id, detail, source, created_at)
          SELECT id, instance_id, action, target_type, target_id, detail, source, created_at FROM audit_logs;
        DROP TABLE audit_logs;
        ALTER TABLE audit_logs_v8 RENAME TO audit_logs;
      `);
      logger.info('Migration: relaxed audit_logs.instance_id to nullable (global actions audit)');
    }
    db.pragma('user_version = 8');
  }

  // 迁移：scheduled_tasks 表增加 last_run_error 列（v9）
  // 定时任务失败原因落库，前端可展示无需翻服务端日志
  if (userVersion < 9) {
    try {
      db.exec(`ALTER TABLE scheduled_tasks ADD COLUMN last_run_error TEXT`);
    } catch (e) {
      if (!e.message.includes('duplicate column')) throw e;
    }
    db.pragma('user_version = 9');
  }

  // 迁移 v10：定时任务执行历史（append-only）。scheduled_tasks 的 last_run_*
  // 三列是覆盖写单槽：上次失败原因在下一次执行时被覆盖，无法回答「过去 N 天
  // 失败几次、原因是什么」。历史表按任务倒序供排障时间线查询；
  // 行数上界由模型层保留策略保证（每任务最近 50 条，见 task_run_history.model.js）
  if (userVersion < 10) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_run_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        run_at TEXT DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL,
        error TEXT,
        duration_ms INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_task_history_task ON task_run_history(task_id, id);
    `);
    db.pragma('user_version = 10');
    logger.info('Migration: added task_run_history table');
  }

  // 迁移 v11：webhooks 渠道预设。generic=项目通用格式（X-MC-Signature 签名头），
  // 其余为国内平台特化格式（飞书/钉钉/企微群机器人、Server酱/PushPlus 个人推送）——
  // 各平台签名协议与消息体互不兼容（详见 webhook.service.js _buildPlatformRequest）。
  // 存量行按 URL 域名推断归属：飞书/Lark URL 直接落 feishu（该批 webhook 的
  // secret 已是飞书签名密钥），确保迁移后 generic 成为纯「用户显式选择」语义
  if (userVersion < 11) {
    try {
      db.exec(`ALTER TABLE webhooks ADD COLUMN platform TEXT NOT NULL DEFAULT 'generic'`);
    } catch (e) {
      if (!e.message.includes('duplicate column')) throw e;
    }
    db.exec(`
      UPDATE webhooks SET platform = 'feishu'
      WHERE url LIKE '%open.feishu.cn/%' OR url LIKE '%open.larksuite.com/%'
    `);
    db.pragma('user_version = 11');
    logger.info('Migration: added webhooks.platform column');
  }

  // 管理员账号（安全主线：单管理员密码登录）。单行表 id 恒为 1；
  // totp_secret 等两因素列由下方迁移 v12 补齐，语义见该处注释
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_account (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_hash TEXT NOT NULL,
      totp_secret TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 管理员会话：仅存令牌 SHA-256 摘要（数据库泄露不等于会话泄露）；
  // 滑动续期（expires_at 每次认证触达刷新）；踢单设备 = 删除对应行
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_agent TEXT,
      ip TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
      expires_at TEXT NOT NULL
    )
  `);

  // 迁移 v12：TOTP 两步验证（挂在管理员账号上）。
  //
  // 列语义拆分：totp_secret 是「候选密钥」（enroll 即写入但**不生效**），
  // totp_enabled 才是启用位——挂靠必须经一次动态口令校验（confirm）才置位，
  // 否则误扫二维码/看错 secret 会把管理员永久锁在门外。
  // totp_last_step 记录「最后一次被接受的步长」，供重放防护拒绝任何 ≤ 它的码
  // （仅靠 30s 漂移窗，同一个码在 ±30s 内可重复使用）。
  //
  // 幂等：逐列 ALTER，duplicate column 视为已迁移（与 v9/v11 同款写法），
  // 对 user_version=11 的存量库执行不报错；restore codes 表用 IF NOT EXISTS。
  // 本块置于 admin_account 建表之后——存量库的 admin_account 早于本迁移存在，
  // 新库则由上方 CREATE TABLE IF NOT EXISTS 先建好再补齐列。
  if (userVersion < 12) {
    for (const ddl of [
      `ALTER TABLE admin_account ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE admin_account ADD COLUMN totp_confirmed_at TEXT`,
      `ALTER TABLE admin_account ADD COLUMN totp_last_step INTEGER`,
    ]) {
      try {
        db.exec(ddl);
      } catch (e) {
        if (!e.message.includes('duplicate column')) throw e;
      }
    }
    // 一次性恢复码：只存 SHA-256 摘要，used_at 置位即作废（明文仅在生成响应里出现一次）
    db.exec(`
      CREATE TABLE IF NOT EXISTS admin_recovery_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code_hash TEXT NOT NULL UNIQUE,
        used_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_admin_recovery_codes_unused ON admin_recovery_codes(used_at);
    `);
    db.pragma('user_version = 12');
    logger.info('Migration: added TOTP two-factor columns and admin_recovery_codes table');
  }

  if (userVersion < 13) {
    // 归档挂载标记：非空 = 本行是「挂载归档快照」登记的索引（快照位于原归档实例的
    // 目录下，不属于本行的 instance_id）。restoreBackup 的归属校验凭它区分两类行：
    // 常规行仍必须位于 backupsDir/<instance_id>/，挂载行的基准放宽到它声明的归档目录。
    try {
      db.exec(`ALTER TABLE backups ADD COLUMN source_archive_id TEXT`);
    } catch (e) {
      if (!e.message.includes('duplicate column')) throw e;
    }
    // file_path 唯一：一份磁盘快照只允许有一条索引行。两条行指向同一目录时，删除
    // 其中一条的 rm -rf 会连带毁掉另一条的数据（并发挂载正是这样造出重复行的）。
    // 部分索引（WHERE 非空）让「尚无路径」的 creating/失败记录不受约束
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_backups_file_path
        ON backups(file_path) WHERE file_path IS NOT NULL
    `);
    db.pragma('user_version = 13');
    logger.info('Migration: added backups.source_archive_id and unique index on file_path');
  }

  // 迁移 v14：分钟级主机指标历史（metrics 采样器每 60s 写一行，24h 保留期）。
  // 数据面供 GET /api/v1/metrics 消费（分钟级指标历史）
  if (userVersion < 14) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS metrics_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        captured_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        cpu_usage REAL,
        memory_used_gb REAL,
        memory_total_gb REAL,
        memory_percent REAL,
        players_online INTEGER NOT NULL DEFAULT 0
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_metrics_history_captured ON metrics_history(captured_at)`,
    );
    db.pragma('user_version = 14');
    logger.info('Migration: added metrics_history table');
  }

  // 迁移 v15：机器凭据台账（可作用域化的多 Key 体系，一期只发放只读作用域）。
  //
  // 只把 Key 存成 .env 里的哈希就没有台账、没有 scope、没有启停与吊销，也无法分辨
  // 「哪个调用方」，回答不了「这条审计是谁干的」。本表补的正是这层身份。
  //
  // - token_hash 唯一：同一摘要只允许一条（并发轮换不会造出两行指向同一凭据）
  // - scopes 存逗号分隔字符串（`resource:action` 扁平命名；一期全部只读）。
  //   不建关联表：作用域是**凭据自身的属性**、数量小，且判定发生在每个请求的热路径上，
  //   一次主键查找比一次 join 更省
  // - revoked_at 保留行而不删：吊销后仍要能回答「这把 Key 曾经是谁」，删行会丢审计线索
  // - is_enabled 与 revoked_at 分离：停用是**可恢复**的（保留摘要），吊销是不可逆的
  if (userVersion < 15) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS machine_credentials (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT '',
        is_enabled INTEGER NOT NULL DEFAULT 1,
        revoked_at TEXT,
        last_used_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // 不再另建 token_hash 索引：`UNIQUE` 已生成 sqlite_autoindex，热路径的等值查找
    // 走的就是它（EXPLAIN QUERY PLAN 实测 SEARCH … USING INDEX sqlite_autoindex_…）。
    // 另建一份只增加写入开销与库体积，查询计划不会用它
    db.pragma('user_version = 15');
    logger.info('Migration: added machine_credentials table');
  }

  // 迁移 v16：面板级偏好（跨设备一致的配置）。
  //
  // 这些数据不属于任何一台设备——命令预设、礼包、快捷传送点是服主对这台服务器的
  // 配置，换设备/换浏览器后应看到同一份。存本机的只剩三类：凭据（同步等于扩大
  // 泄漏面）、设备显示习惯、会话态。
  //
  // 键值表而非每类一表：访问方式只有「整份读、整份写」，没有关联查询与按实例
  // 过滤的需求；value 存 JSON，新增一类预设不必再动表结构。
  if (userVersion < 16) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS panel_preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    db.pragma('user_version = 16');
    logger.info('Migration: added panel_preferences table');
  }

  if (userVersion < 17) {
    db.transaction(() => {
      const columns = db.pragma('table_info(instances)');
      if (!columns.some(({ name }) => name === 'circuit_breaker_crash_count')) {
        db.exec(
          'ALTER TABLE instances ADD COLUMN circuit_breaker_crash_count INTEGER NOT NULL DEFAULT 0',
        );
      }
      db.pragma('user_version = 17');
    })();
  }

  if (userVersion < 18) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        instance_id TEXT,
        category TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT,
        group_key TEXT NOT NULL,
        remind INTEGER NOT NULL,
        correlation_id TEXT,
        actor TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        read_at TEXT
      )
    `);
    db.pragma('user_version = 18');
    logger.info('Migration: added notifications table');
  }

  // 迁移 v19：收件箱事实区分「目录口径的事故/告警」与「用户偏好要点的提醒」。
  // 分诊的「异常」视图必须独立于偏好：用户把提醒调成只记录后，历史事故仍应可筛出。
  if (userVersion < 19) {
    try {
      db.exec('ALTER TABLE notifications ADD COLUMN anomaly INTEGER NOT NULL DEFAULT 0');
    } catch (e) {
      if (!e.message.includes('duplicate column')) throw e;
    }
    db.pragma('user_version = 19');
    logger.info('Migration: added notifications.anomaly column');
  }

  // 迁移 v20：批量标读的撤销按批次令牌精确回滚。库里时间戳只有秒级精度，
  // 同一秒内的单独标读与后续批次无法靠时间比较区分。
  if (userVersion < 20) {
    try {
      db.exec('ALTER TABLE notifications ADD COLUMN read_batch TEXT');
    } catch (e) {
      if (!e.message.includes('duplicate column')) throw e;
    }
    db.pragma('user_version = 20');
    logger.info('Migration: added notifications.read_batch column');
  }

  if (userVersion < 21) {
    if (!db.pragma('table_info(notifications)').some((column) => column.name === 'game_event')) {
      db.exec('ALTER TABLE notifications ADD COLUMN game_event TEXT');
    }
    db.pragma('user_version = 21');
  }

  // 创建索引
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);

    CREATE INDEX IF NOT EXISTS idx_backups_instance_id ON backups(instance_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_instance_id ON scheduled_tasks(instance_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_enabled ON scheduled_tasks(is_enabled);
    CREATE INDEX IF NOT EXISTS idx_temp_bans_active ON temp_bans(is_active);
    CREATE INDEX IF NOT EXISTS idx_temp_bans_instance ON temp_bans(instance_id);
    CREATE INDEX IF NOT EXISTS idx_notification_events_instance ON notification_events(instance_id);
    CREATE INDEX IF NOT EXISTS idx_notifications_reminders ON notifications(instance_id,anomaly) WHERE read_at IS NULL AND remind=1;
    CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_instance_created ON notifications(instance_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_read ON notifications(read_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_group ON notifications(group_key, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_anomaly ON notifications(anomaly, id DESC);
  `);
}

export function getDb() {
  if (!db) {
    throw new Error('Database not initialized. Call initDatabase() first.');
  }
  return db;
}

export default { initDatabase, getDb };
