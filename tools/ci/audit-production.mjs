import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** @param {unknown} value @returns {value is number} */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** @param {Pick<import('node:child_process').SpawnSyncReturns<string>, 'stdout' | 'status' | 'error' | 'signal'>} audit */
export function classifyAudit({ stdout, status, error, signal }) {
  if (error || signal || status === null) {
    return { code: 2, detail: error?.message ?? signal ?? 'npm audit 未正常退出' }
  }

  /** @type {{ error?: { code?: string }, metadata?: { vulnerabilities?: { high?: number, critical?: number } } } | null} */
  let report
  try {
    report = JSON.parse(stdout)
  } catch {
    return { code: 2, detail: 'npm audit 未返回可解析的 JSON' }
  }
  if (report?.error !== undefined) {
    return { code: 2, detail: `npm audit 返回错误报告（${report.error?.code ?? '未知错误'}）` }
  }

  const { high, critical } = report?.metadata?.vulnerabilities ?? {}
  if (!isCount(high) || !isCount(critical)) {
    return { code: 2, detail: 'npm audit 报告缺少有效的 high / critical 计数' }
  }
  const counts = `high=${high}，critical=${critical}`
  if (high > 0 || critical > 0) return { code: 1, detail: counts }
  if (status !== 0) return { code: 2, detail: `npm audit 退出码 ${status}，未给出 high+ 结论` }
  return { code: 0, detail: counts }
}

/** @param {string} cwd @param {string} [registry] */
export function runProductionAudit(cwd, registry = 'https://registry.npmjs.org') {
  const config = mkdtempSync(join(tmpdir(), 'mcc-audit-'))
  try {
    // offline 可无请求返回零告警；workspace、include 和 omit 也不能由本机 npm 配置缩小审计范围。
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)),
    )
    return spawnSync(
      'npm audit --offline=false --omit=dev --audit-level=high --json --fetch-retries=1 --fetch-timeout=30000',
      {
        cwd,
        env: {
          ...env,
          NPM_CONFIG_REGISTRY: registry,
          NPM_CONFIG_USERCONFIG: join(config, 'user.npmrc'),
          NPM_CONFIG_GLOBALCONFIG: join(config, 'global.npmrc'),
        },
        shell: true,
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    )
  } finally {
    rmSync(config, { recursive: true, force: true })
  }
}

function main() {
  if (process.argv.length > 3) {
    console.error('用法：node tools/ci/audit-production.mjs [<cwd>]')
    return 2
  }
  const audit = runProductionAudit(process.argv[2] ?? process.cwd())
  const { code, detail } = classifyAudit(audit)
  if (code === 0) {
    console.log(`生产依赖审计：通过（${detail}）`)
  } else {
    const outcome = code === 1 ? '发现 high+ 漏洞' : '未判定'
    console.error(`生产依赖审计：${outcome}（${detail}），门禁阻断`)
    if (code === 1) console.error('运行 npm audit --omit=dev 查看受影响依赖。')
    if (audit.stderr?.trim()) console.error(audit.stderr.trim())
  }
  return code
}

if (
  import.meta.main ??
  (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
) {
  process.exitCode = main()
}
