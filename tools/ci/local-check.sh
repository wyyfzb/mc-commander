#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

MODE=
SKIP_WEB=0
SKIP_SCHEMAS=0
for arg in "$@"; do
  case "$arg" in
    --fast|--parity)
      if [ -n "$MODE" ] && [ "$MODE" != "$arg" ]; then
        printf '%s\n' '--fast 与 --parity 不能同时使用' >&2
        exit 2
      fi
      MODE="$arg"
      ;;
    --skip-web|--skip-frontend) SKIP_WEB=1 ;;
    --skip-schemas) SKIP_SCHEMAS=1 ;;
    *) printf '未知参数: %s\n' "$arg" >&2; exit 2 ;;
  esac
done
MODE="${MODE:---fast}"
TEST_SCRIPT=test
if [ "$MODE" = --parity ]; then
  TEST_SCRIPT=test:coverage
fi

printf '=== 本地检查（%s）===\n' "$MODE"
if [ "$MODE" = --parity ] || [ ! -d node_modules ]; then
  npm ci --no-audit --no-fund --ignore-scripts
fi

# 跳过安装脚本后，缓存命中也要确认 better-sqlite3 的预编译产物能读写。
node -e "
  const D = require('better-sqlite3');
  const db = new D(':memory:');
  db.exec('create table t(a)');
  db.prepare('insert into t values(1)').run();
  if (db.prepare('select a from t').get().a !== 1) throw new Error('读写结果不符');
  db.close();
  console.log('原生模块校验通过：better-sqlite3 预编译产物可加载');
"

printf '%s\n' '=== 仓库与工具链检查 ==='
npm run format:check
npm run check:layout
npm run lint:tools
npm run typecheck
npm run test:tools
node tools/ci/audit-production.mjs

printf '%s\n' '=== 共享契约包 ==='
if [ "$SKIP_SCHEMAS" -eq 0 ]; then
  npm run lint -w apps/schemas
  npm run "$TEST_SCRIPT" -w apps/schemas
else
  printf '%s\n' '已跳过契约包 lint 与测试（--skip-schemas）'
fi
# 服务端消费 dist/index.js，跳过契约包测试也必须构建。
npm run build -w apps/schemas
if [ ! -f apps/schemas/dist/index.js ]; then
  printf '%s\n' '错误：apps/schemas 构建未产出 dist/index.js' >&2
  exit 1
fi

printf '%s\n' '=== 服务端检查 ==='
npm run lint -w apps/server
npm run "$TEST_SCRIPT" -w apps/server

if [ "$SKIP_WEB" -eq 0 ]; then
  printf '%s\n' '=== 前端检查 ==='
  npm run lint -w apps/web
  if [ "$MODE" = --fast ]; then
    # 必须带 -b 才会展开 solution tsconfig 的 references。
    npm exec -w apps/web -- tsc -b --noEmit
  fi
  npm run check:design-tokens
  npm run check:contrast
  npm run "$TEST_SCRIPT" -w apps/web
  if [ "$MODE" = --parity ]; then
    npm run build -w apps/web
    npm run check:size
    CI=true E2E_SERVER=preview npm run test:e2e
  fi
else
  printf '%s\n' '已跳过前端检查（--skip-web）'
fi

printf '%s\n' '=== 所选本地检查通过 ==='
