#!/usr/bin/env node
/**
 * 首屏与路由首访 JS 体积门禁（gzip 口径）+ 字体资产体积门禁（原字节口径）
 *
 * 为什么需要：路由级懒加载后，重依赖一旦被高频路由静态引用就会整块计入该路由
 * 首访体积（exceljs ~900KB 曾因此挂在玩家页），本门禁是体积回归的唯一拦截点。
 *
 * 口径：index.html 引用的入口闭包 + 各路由 chunk 的静态导入闭包，逐文件 gzip 求和。
 * 动态 import() 不计入（按需加载正是要保护的语义）；gzip 取 zlib level 9 最紧压缩，
 * 只要本地与 CI 同口径即可用于回归判定，不代表线上实际传输字节。
 *
 * 字体资产：字体是已压缩二进制，gzip 收益甚微且不走 JS 导入闭包，故**按原字节**独立求和
 * （dist 下递归收集 .ttf/.woff/.woff2/.otf/.eot，按扩展名而非目录收集，避免资产挪目录即失明）。
 * 必须独立求和：只统计 .js 会让字体/静态资产落在预算之外——D1 字体交付（NotoSansSC 子集 3.6MB）
 * 落地后门禁给不出任何信号。
 *
 * 闭包之外的两类（路由闭包原理上看不见，须另设判据）：
 * ① 编辑器 worker 白名单：只有通用 editor worker 与 json 语言服务 worker 被装配过，出现别的
 *    worker 即说明 Monaco 被整包引入（ts/css/html 三套语言服务及其 worker 曾这样进产物：8.5MB，
 *    且不进任何路由闭包，上面的预算毫无信号）；
 * ② dist 全量 JS（gzip 合计）：兜住只被动态 import 引用的 chunk 与 worker——它们是真实下载字节，
 *    但不属于任何路由首访闭包。
 * 仍不在本门禁内的静态资产：图片/图标/favicon（本仓 dist 下仅 pwa-icon/pwa-maskable/favicon
 * 三个 svg，随源码而非随依赖增长，无回归面）——缺口显式声明于此，不靠「看不见」蒙过。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { resolveWebRoot } from './lib/web-root.mjs'

const distDir = path.join(resolveWebRoot(), 'dist')
const assetsDir = path.join(distDir, 'assets')

// 预算 = 当前实测值 + 约 8% 余量，取整到 5KB
//
// 三条路由的预算互相独立，判据是「增长落在哪一层」：**同步齐涨**说明增量在共享 vendor
// （每个路由都要付的固定成本），只有单条涨才说明是该路由自己的代码。
const BUDGETS = [
  { label: '首屏（index.html 引用闭包）', entry: null, limitKb: 300 },
  // 玩家页 383.91：给予物品工作台（目录 + 发放清单 + 197 条贴图 URL 表）计入本路由闭包，
  // 贴图本体走 assets/ 独立文件、不计入 JS。首屏 280.33、审计页 311.41 与该改动前持平，
  // 即增量确实只在玩家页，没有被共享依赖（如命令面板）带进首屏。
  { label: '玩家页路由首访', entry: /^players-page-[\w-]+\.js$/, limitKb: 415 },
  // 审计页 315.58：全局横幅的版本比对与自动重载（reload 模块 + health 查询）计入所有路由的
  // 共享闭包，增量落在共享层而非审计页自身；预算取实测 +5KB 余量。
  { label: '审计页路由首访', entry: /^audit-page-[\w-]+\.js$/, limitKb: 320 },
]

// 字体资产预算（原字节，见头注释口径）= 当前实测 + 约 8% 余量，取整到 5KB
const FONT_EXTENSIONS = new Set(['.ttf', '.woff', '.woff2', '.otf', '.eot'])
const FONT_BUDGET = { label: '字体资产（dist 全量）', limitKb: 2545 }

// dist 全量 JS 预算（gzip 合计，见头注释②）= 当前实测 + 约 8% 余量，取整到 5KB
const ALL_JS_BUDGET = { label: '全部 JS（dist 全量）', limitKb: 2190 }

// 编辑器 worker 白名单（见头注释①）：文件名而非体积，出现白名单外的 worker 即失败
const WORKER_ALLOWLIST = [/^editor\.worker-[\w-]+\.js$/, /^json\.worker-[\w-]+\.js$/]

const VERBOSE = process.argv.includes('--verbose')
const gzipCache = new Map()

/** dist 下按扩展名递归收集字体资产（不绑定 assets/ 目录，资产挪位置也不会静默漏计） */
function collectFontAssets(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectFontAssets(full))
    else if (FONT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push({ file: path.relative(distDir, full), kb: readFileSync(full).length / 1024 })
    }
  }
  return out.sort((a, b) => b.kb - a.kb)
}

function gzipKb(file) {
  if (!gzipCache.has(file)) {
    const raw = readFileSync(path.join(assetsDir, file))
    gzipCache.set(file, zlib.gzipSync(raw, { level: 9 }).length / 1024)
  }
  return gzipCache.get(file)
}

/** 静态导入说明符（`from"./x.js"` / 副作用导入 `import"./x.js"`）；动态 import("./x.js") 带括号，天然不匹配 */
const STATIC_IMPORT_RE = /(?:from|import)\s*["']\.\/([^"']+)["']/g

function staticImports(file) {
  const code = readFileSync(path.join(assetsDir, file), 'utf8')
  const names = new Set()
  for (const match of code.matchAll(STATIC_IMPORT_RE)) names.add(match[1])
  return [...names].filter((name) => name.endsWith('.js') && existsSync(path.join(assetsDir, name)))
}

/** 入口闭包：BFS 展开静态导入；动态导入不入队 */
function closure(entries) {
  const seen = new Set()
  const queue = [...entries]
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file) || !existsSync(path.join(assetsDir, file))) continue
    seen.add(file)
    queue.push(...staticImports(file))
  }
  return [...seen].sort((a, b) => gzipKb(b) - gzipKb(a))
}

/** index.html 里的 module 脚本与 modulepreload（样式表/图标不计，CSS 另有设计 token 守门） */
function firstScreenEntries() {
  const html = readFileSync(path.join(distDir, 'index.html'), 'utf8')
  const refs = new Set()
  for (const match of html.matchAll(/<script[^>]+src="([^"]+)"/g)) refs.add(match[1])
  for (const match of html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="([^"]+)"/g))
    refs.add(match[1])
  return [...refs].filter((ref) => ref.endsWith('.js')).map((ref) => path.basename(ref))
}

function resolveEntry(budget) {
  if (budget.entry === null) return firstScreenEntries()
  const matched = readdirSync(assetsDir).filter((name) => budget.entry.test(name))
  if (matched.length === 0) {
    console.error(
      `✗ 未找到匹配 ${budget.entry} 的路由 chunk——构建产物命名已变更，请同步本脚本预算配置`,
    )
    process.exit(1)
  }
  return matched
}

if (!existsSync(path.join(distDir, 'index.html'))) {
  console.error(`✗ 未找到 ${path.join(distDir, 'index.html')}——请先执行 npm run build`)
  process.exit(1)
}

let failed = false
console.log('体积门禁（JS：gzip 口径 · zlib level 9；字体：原字节）')

for (const budget of BUDGETS) {
  const files = closure(resolveEntry(budget))
  const total = files.reduce((sum, file) => sum + gzipKb(file), 0)
  const over = total > budget.limitKb
  failed ||= over
  const mark = over ? '✗ 超预算' : '✓'
  console.log(
    `  ${mark} ${budget.label.padEnd(26, ' ')} ${String(files.length).padStart(3)} 文件  ` +
      `${total.toFixed(2).padStart(8)} KB / 预算 ${budget.limitKb.toFixed(2)} KB`,
  )
  if (VERBOSE || over) {
    for (const file of files.slice(0, over ? 10 : 5)) {
      console.log(`      ${file.padEnd(44, ' ')} ${gzipKb(file).toFixed(2).padStart(8)} KB`)
    }
  }
}

// ── 字体资产（原字节口径，独立于 JS 闭包）──
const fontAssets = collectFontAssets(distDir)
const fontTotalKb = fontAssets.reduce((sum, asset) => sum + asset.kb, 0)
const fontOver = fontTotalKb > FONT_BUDGET.limitKb
failed ||= fontOver
console.log(
  `  ${fontOver ? '✗ 超预算' : '✓'} ${FONT_BUDGET.label.padEnd(26, ' ')} ` +
    `${String(fontAssets.length).padStart(3)} 文件  ${fontTotalKb.toFixed(2).padStart(8)} KB / 预算 ${FONT_BUDGET.limitKb.toFixed(2)} KB`,
)
if (fontAssets.length === 0) {
  console.log('      ⚠ 未发现字体资产：若字体改为内联/远程加载，请同步本脚本口径（见头注释）')
} else if (VERBOSE || fontOver) {
  for (const asset of fontAssets.slice(0, fontOver ? 10 : 5)) {
    console.log(`      ${asset.file.padEnd(44, ' ')} ${asset.kb.toFixed(2).padStart(8)} KB`)
  }
}

// ── 编辑器 worker 白名单（文件名判据，见头注释①）──
const workerFiles = readdirSync(assetsDir).filter((name) => name.includes('.worker-'))
const extraWorkers = workerFiles.filter((name) => !WORKER_ALLOWLIST.some((re) => re.test(name)))
failed ||= extraWorkers.length > 0
console.log(
  `  ${extraWorkers.length > 0 ? '✗ 白名单外' : '✓'} ${'编辑器 worker 集合'.padEnd(26, ' ')} ` +
    `${String(workerFiles.length).padStart(3)} 文件  ` +
    (extraWorkers.length > 0 ? extraWorkers.join(' / ') : '仅 editor + json'),
)
for (const name of extraWorkers) {
  console.log(`      ${name} —— 疑似 Monaco 被整包引入（改为 editor.api + 需要的语言）`)
}

// ── dist 全量 JS（gzip 合计，见头注释②）──
const allJsFiles = readdirSync(assetsDir).filter((name) => name.endsWith('.js'))
const allJsKb = allJsFiles.reduce((sum, file) => sum + gzipKb(file), 0)
const allJsOver = allJsKb > ALL_JS_BUDGET.limitKb
failed ||= allJsOver
console.log(
  `  ${allJsOver ? '✗ 超预算' : '✓'} ${ALL_JS_BUDGET.label.padEnd(26, ' ')} ` +
    `${String(allJsFiles.length).padStart(3)} 文件  ` +
    `${allJsKb.toFixed(2).padStart(8)} KB / 预算 ${ALL_JS_BUDGET.limitKb.toFixed(2)} KB`,
)
if (VERBOSE || allJsOver) {
  const ranked = [...allJsFiles].sort((a, b) => gzipKb(b) - gzipKb(a))
  for (const file of ranked.slice(0, allJsOver ? 10 : 0)) {
    console.log(`      ${file.padEnd(44, ' ')} ${gzipKb(file).toFixed(2).padStart(8)} KB`)
  }
}

if (failed) {
  console.error(
    '\n✗ 体积超预算：JS 预算超支优先检查新增依赖是否被高频路由静态引用（改动态 import 按需加载）；' +
      '字体资产超支检查字体子集是否被放大/新增字重（改子集范围或按需加载）；' +
      '全部 JS 超支看是否新增了只被动态 import 的大 chunk；' +
      '白名单外 worker 见上方逐项提示（Monaco 按需引入的回归）。' +
      '确属必要增长时在 PR 中说明理由并上调对应预算。',
  )
  process.exit(1)
}

console.log('\n✓ 体积门禁通过')
