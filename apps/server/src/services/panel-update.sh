#!/usr/bin/env bash
# 面板请求和操作者归档共用同一事务；只有安装器可以安装 root helper。
set -euo pipefail
readonly MCS_UPDATE_CAPABILITIES=boot-gate-and-public-v1
umask 077

TRUSTED_LIB_DIR="/usr/local/lib/mc-commander"
TRUSTED_SCRIPT="$TRUSTED_LIB_DIR/panel-update.sh"
ROOT="$TRUSTED_LIB_DIR/update-transaction"
STATUS_FILE="$TRUSTED_LIB_DIR/update-status"
START_TICKET=/run/mc-commander-update-start
INVOCATION="${INVOCATION_ID:-manual}"
CANDIDATE="$ROOT/candidate"
BACKUP="$ROOT/backup"
ARCHIVE="$ROOT/package.tar.gz"
PANEL=mc-commander.service
PANEL_USER=mc-commander
BUILDER=mc-commander-update-candidate.service
CODE=(src public mc-schemas package.json package-lock.json node_modules .env.example)
ASSET=mc-commander-server.tar.gz
AUTHORITY=https://github.com/wyyfzb/mc-commander/releases/download
MIRROR=https://gitee.com/wyyfzb/mc-commander/releases/download
MODE="${1:-request}"
REQUEST_MAX_AGE=900
STAGE=prepare
HEALTH=""
OLD_HEALTH=""

warn() { printf '[panel-update] %s\n' "$*" >&2; }
fail() { warn "$*"; exit 1; }
is_tag() { [[ "$1" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; }
is_uuid() { [[ "$1" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; }

unset NODE_OPTIONS NODE_PATH BASH_ENV ENV TAR_OPTIONS CDPATH
# 归档冒烟可以低权限读取首页入口；root 不从安装目录加载脚本或命令。
if [[ "$EUID" -eq 0 || "$MODE" != --public-entries ]]; then
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  cd /
  [ "$EUID" -eq 0 ] || fail '面板更新需要 root'
fi
boot_id() { IFS= read -r BOOT_ID < /proc/sys/kernel/random/boot_id; }

process_start() {
  local line fields
  IFS= read -r line < "/proc/$1/stat" || return 1
  read -ra fields <<< "${line##*) }"
  [[ "${fields[19]:-}" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "${fields[19]}"
}

start_is_guarded() {
  [ -e "$TRUSTED_LIB_DIR/install-pending" ] || { [ -d "$ROOT/stopping" ] && [ ! -f "$ROOT/commit" ]; }
}

check_start() {
  local pid boot ticks
  if ! start_is_guarded; then return 0; fi
  if boot_id && [ -f "$START_TICKET" ] && read -r boot pid ticks < "$START_TICKET" &&
     [ "$boot" = "$BOOT_ID" ] && [[ "$pid" =~ ^[1-9][0-9]*$ && "$ticks" =~ ^[0-9]+$ ]] &&
     [ "$(process_start "$pid" 2>/dev/null)" = "$ticks" ]; then
    return 0
  fi
  if [ -e "$TRUSTED_LIB_DIR/install-pending" ]; then
    fail '首次安装尚未完成；请重新运行公开安装器'
  fi
  fail "更新未提交，拒绝启动不完整面板；请执行 sudo $TRUSTED_SCRIPT --recover"
}

start_unit() {
  local tmp ticks rc=0
  if start_is_guarded; then
    # 门票只在本次开机、同一 updater 进程内有效；面板单元的启动检查不取锁。
    boot_id && ticks=$(process_start "$$") || return 1
    tmp=$(mktemp "$START_TICKET.XXXXXX") || return 1
    if ! printf '%s %s %s\n' "$BOOT_ID" "$$" "$ticks" > "$tmp" || ! mv -fT -- "$tmp" "$START_TICKET"; then
      rm -f -- "$tmp"
      return 1
    fi
  fi
  systemctl reset-failed "$PANEL" 2>/dev/null || true
  systemctl start "$PANEL" || rc=$?
  rm -f -- "$START_TICKET" || return 1
  return "$rc"
}

public_entries() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = process.argv[1];
    try {
      const root = fs.realpathSync(dir);
      const index = path.join(root, "index.html");
      if (!fs.lstatSync(index).isFile()) process.exit(1);
      const html = fs.readFileSync(index, "utf8");
      const entries = [...html.matchAll(/<script\b[^>]*>/gi)]
        .filter(([tag]) => /\btype\s*=\s*["\x27]module["\x27]/i.test(tag))
        .map(([tag]) => /\bsrc\s*=\s*["\x27]([^"\x27]+)["\x27]/i.exec(tag)?.[1]);
      if (!entries.length || entries.length > 8) process.exit(1);
      for (const url of entries) {
        if (!/^\/assets\/[A-Za-z0-9._-]+\.js$/.test(url ?? "")) process.exit(1);
        const filepath = path.join(root, url.slice(1));
        if (fs.realpathSync(filepath) !== filepath) process.exit(1);
        const stat = fs.statSync(filepath);
        if (!stat.isFile() || !stat.size) process.exit(1);
      }
      process.stdout.write([...new Set(entries)].join("\n"));
    } catch { process.exit(1); }
  ' "$1"
}

probe_public() {
  local dir="$1" origin="$2" out="$3" entries="$4" url mime
  mime=$(curl -q -ksf --noproxy '*' --max-time 2 -o "$out" -w '%{http_code} %{content_type}' "$origin/") || return 1
  [[ "$mime" =~ ^200\ text/html($|\;) ]] && cmp -s -- "$dir/index.html" "$out" || return 1
  while IFS= read -r url; do
    mime=$(curl -q -ksf --noproxy '*' --max-time 2 -o "$out" -w '%{http_code} %{content_type}' "$origin$url") || return 1
    [[ "$mime" =~ ^200\ (application|text)/(javascript|ecmascript)($|\;) ]] && cmp -s -- "$dir$url" "$out" || return 1
  done <<< "$entries"
}

case "$MODE" in
  --capabilities) printf 'panel-update=%s\n' "$MCS_UPDATE_CAPABILITIES"; exit ;;
  --check-start) check_start; exit ;;
  --start-install) [ -f "$TRUSTED_LIB_DIR/install-pending" ] && start_unit; exit ;;
  --public-entries) [ "$#" -eq 2 ] && public_entries "$2"; exit ;;
  --probe-public)
    [ "$#" -eq 4 ] && entries=$(public_entries "$2") && probe_public "$2" "$3" "$4" "$entries"
    exit
    ;;
esac

[ ! -L "$TRUSTED_LIB_DIR" ] && [ "$(stat -c '%u:%a' -- "$TRUSTED_LIB_DIR")" = '0:755' ] ||
  fail 'root helper 目录必须是 root 所有的 0755 目录'
INSTALL_DIR="${MC_COMMANDER_DIR:-$(systemctl show -p WorkingDirectory --value "$PANEL")}"
[[ "$INSTALL_DIR" =~ ^(/[a-zA-Z0-9._-]+)+$ ]] && [ "$(realpath -e -- "$INSTALL_DIR")" = "$INSTALL_DIR" ] &&
  [ -d "$INSTALL_DIR" ] || fail '安装目录必须是无符号链接的规范绝对路径'
case "$INSTALL_DIR/" in
  "$TRUSTED_LIB_DIR/"*) fail '安装目录不得位于受信 helper 目录内' ;;
esac
case "$TRUSTED_LIB_DIR/" in
  "$INSTALL_DIR/"*) fail '安装目录不得包含受信 helper 目录' ;;
esac
[ "$(systemctl show -p WorkingDirectory --value "$PANEL")" = "$INSTALL_DIR" ] ||
  fail '安装目录与面板单元不匹配'
[ "$(systemctl show -p User --value "$PANEL")" = "$PANEL_USER" ] &&
  [ "$(systemctl show -p KillMode --value "$PANEL")" = process ] ||
  fail '面板单元必须降权运行且只停止面板主进程'
[[ "$(systemctl show -p ExecStartPre --value "$PANEL")" = *"$TRUSTED_SCRIPT --check-start"* ]] ||
  fail '缺少面板启动保护；请先运行公开安装器 --bootstrap-update'
parent="${INSTALL_DIR%/*}"
while [ -n "$parent" ]; do
  permission=$(stat -c '%u %a' -- "$parent") || fail '不能检查安装目录的上级'
  [ "${permission%% *}" = 0 ] && (( (8#${permission#* } & 022) == 0 )) ||
    fail "安装目录的上级必须由 root 管理：$parent"
  parent="${parent%/*}"
done

write_status() {
  local state="$1" message="${2//$'\n'/ }" error="${3:-}" finished="" now tmp
  now=$(date +%s) || return 1
  case "$state" in failed|rolled_back|succeeded) finished="$now" ;; esac
  tmp=$(mktemp "$TRUSTED_LIB_DIR/.update-status.XXXXXX") || return 1
  if ! {
    printf 'version=1\noperationId=%s\ntargetTag=%s\nstate=%s\nstage=%s\n' \
      "$OPERATION_ID" "$TARGET_TAG" "$state" "$STAGE"
    printf 'message=%s\nerror=%s\nstartedAt=%s\nupdatedAt=%s\nfinishedAt=%s\n' \
      "$message" "${error//$'\n'/ }" "$STARTED_AT" "$now" "$finished"
    printf 'healthVersion=%s\nrollbackHealthVersion=%s\n' "$HEALTH" "$OLD_HEALTH"
  } > "$tmp" || ! chmod 0644 "$tmp" || ! mv -fT -- "$tmp" "$STATUS_FILE"; then
    rm -f -- "$tmp"
    return 1
  fi
}

stage() {
  STAGE="$1"
  warn "$2"
  write_status running "$2" || warn '无法发布状态'
}

read_as_panel() {
  timeout 5 runuser -u "$PANEL_USER" -- dd if="$1" iflag=nonblock,count_bytes count="$2" status=none
}

request_stamp() {
  local request="$INSTALL_DIR/.update-request"
  [ ! -L "$request" ] && [ -f "$request" ] && stat -c '%Y:%d:%i' -- "$request"
}

read_request() {
  local file="$INSTALL_DIR/.update-request" request now stamp
  stamp=$(request_stamp) || return 1
  now=$(date +%s) || return 1
  (( now - ${stamp%%:*} < REQUEST_MAX_AGE )) || return 1
  request=$(read_as_panel "$file" 512) || return 1
  [ "$(request_stamp)" = "$stamp" ] || return 1
  TARGET_TAG=${request%%$'\n'*}
  OPERATION_ID=$(printf '%s\n' "$request" | awk -F= '$1 == "operationId" {print $2; exit}')
  STARTED_AT=$(printf '%s\n' "$request" | awk -F= '$1 == "requestedAt" {print $2; exit}')
  is_uuid "$OPERATION_ID" && is_tag "$TARGET_TAG" && [[ "$STARTED_AT" =~ ^[0-9]{1,12}$ ]] || return 1
  REQUEST_STAMP="$stamp"
}

consume_request() {
  local stamp="$1"
  # 先发布状态再释放请求占位；不删除后来的请求。
  if [ -n "$stamp" ] && [ "$(request_stamp)" = "$stamp" ]; then
    rm -f -- "$INSTALL_DIR/.update-request"
  fi
}

json_version() {
  node -e '
    try {
      const data = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const health = process.argv[1] === "health";
      if (health && (data.status !== "ok" || data.data?.status !== "ok")) process.exit(1);
      const v = health ? data.data.version : data.version;
      if (typeof v !== "string" || !/^\d+\.\d+\.\d+$/.test(v)) process.exit(1);
      process.stdout.write(v);
    } catch { process.exit(1); }
  ' "$1"
}

wait_health() {
  local version="$1" previous_pid="$2" public="$3" entries="$4" port body seen proto info pid deadline
  local budget="${READY_TIMEOUT:-60}"
  [[ "$budget" =~ ^[1-9][0-9]{0,2}$ ]] || budget=60
  deadline=$((SECONDS + budget))
  port=$(read_as_panel "$INSTALL_DIR/.env" 65536 2>/dev/null |
    awk '/^[[:space:]]*PORT[[:space:]]*=/ {sub(/^[^=]*=[[:space:]]*/, ""); sub(/[[:space:]#].*$/, ""); gsub(/[\047\042]/, ""); p=$0} END {print p}') || port=""
  [[ "$port" =~ ^[0-9]{1,5}$ ]] && (( 10#$port >= 1 && 10#$port <= 65535 )) || port=25566
  while (( SECONDS < deadline )); do
    for proto in http https; do
      # 本机 HTTPS 可能用自签证书，只探测回环地址且不跟随跳转。
      body=$(curl -q -ksf --noproxy '*' --max-time 2 "$proto://localhost:$port/health") || continue
      seen=$(printf '%s' "$body" | json_version health) || continue
      [ "$seen" = "$version" ] || continue
      info=$(systemctl show -p ActiveState -p MainPID "$PANEL") || continue
      [[ "$info" =~ (^|$'\n')MainPID=([1-9][0-9]*)($'\n'|$) ]] || continue
      pid="${BASH_REMATCH[2]}"
      if [[ "$info" =~ (^|$'\n')ActiveState=active($'\n'|$) ]] && [ "$pid" != "$previous_pid" ] &&
         probe_public "$public" "$proto://localhost:$port" "$ROOT/http-body" "$entries"; then
        HEALTH="$seen"
        return 0
      fi
    done
    sleep 1
  done
  return 1
}

stop_panel() {
  local info
  # stop 同步等待结束；还在停机、重启或有 MainPID 时均不能写在线目录。
  rm -f -- "$START_TICKET" || return 1
  systemctl stop "$PANEL" || return 1
  info=$(systemctl show -p ActiveState -p MainPID "$PANEL") || return 1
  [[ "$info" =~ (^|$'\n')ActiveState=(inactive|failed)($'\n'|$) ]] &&
    [[ "$info" =~ (^|$'\n')MainPID=0($'\n'|$) ]]
}

start_panel() {
  start_unit && wait_health "$@"
}

backup_code() {
  local entry
  mkdir -- "$BACKUP" || return 1
  for entry in "${CODE[@]}"; do
    if [ -e "$INSTALL_DIR/$entry" ] || [ -L "$INSTALL_DIR/$entry" ]; then
      cp -aT -- "$INSTALL_DIR/$entry" "$BACKUP/$entry" || return 1
    elif [ "$entry" != .env.example ]; then
      return 1
    fi
  done
  for entry in src public mc-schemas node_modules; do
    [ -d "$BACKUP/$entry" ] && [ ! -L "$BACKUP/$entry" ] || return 1
  done
  for entry in package.json package-lock.json; do
    [ -f "$BACKUP/$entry" ] && [ ! -L "$BACKUP/$entry" ] || return 1
  done
  public_entries "$BACKUP/public" > "$ROOT/old-entries" || return 1
  OLD_VERSION=$(json_version package < "$BACKUP/package.json") || return 1
  printf '%s\n' "$OLD_VERSION" > "$ROOT/old-version" || return 1
  stat -c '%u:%g %a' -- "$INSTALL_DIR" > "$ROOT/online-mode"
}

protect_online_dir() {
  # 同账号的 Minecraft 进程不会被停止；写回期间也不能由它替换顶层路径。
  chown -h -- 0 "$INSTALL_DIR" && chmod go-w -- "$INSTALL_DIR"
}

release_online_dir() {
  local owners mode
  read -r owners mode < "$ROOT/online-mode" || return 1
  [[ "$owners" =~ ^[0-9]+:[0-9]+$ && "$mode" =~ ^[0-7]{3,4}$ ]] || return 1
  chmod "0$mode" -- "$INSTALL_DIR" && chown -h -- "$owners" "$INSTALL_DIR"
}

restore_code() {
  local entry
  protect_online_dir || return 1
  # 先释放全部候选占用，避免磁盘满时先恢复大条目失败。
  for entry in "${CODE[@]}"; do
    rm -rf -- "$INSTALL_DIR/$entry" || return 1
  done
  for entry in "${CODE[@]}"; do
    if [ -e "$BACKUP/$entry" ] || [ -L "$BACKUP/$entry" ]; then
      cp -aT -- "$BACKUP/$entry" "$INSTALL_DIR/$entry" || return 1
    fi
  done
  release_online_dir && sync -f -- "$INSTALL_DIR"
}

retire_transaction() {
  # 先原子撤下活动事务。即使删除备份时被杀，也不会拿半份备份回滚。
  rm -rf -- "$TRUSTED_LIB_DIR/update-cleanup" || return 1
  mv -T -- "$ROOT" "$TRUSTED_LIB_DIR/update-cleanup" || return 1
  sync -f -- "$TRUSTED_LIB_DIR" || return 1
  rm -rf -- "$TRUSTED_LIB_DIR/update-cleanup" || warn '已撤下活动事务，但清理备份失败'
}

recover_transaction() {
  local reason="$1" old stamp saved
  [ -d "$ROOT" ] || return 0
  [ -f "$ROOT/install-dir" ] && [ "$(< "$ROOT/install-dir")" = "$INSTALL_DIR" ] || {
    warn '待恢复事务与当前面板目录不匹配，未触及在线文件'
    return 1
  }
  {
    IFS= read -r OPERATION_ID && IFS= read -r TARGET_TAG &&
      IFS= read -r STARTED_AT && IFS= read -r stamp
  } < "$ROOT/request" || return 1
  is_uuid "$OPERATION_ID" && is_tag "$TARGET_TAG" && [[ "$STARTED_AT" =~ ^[0-9]{1,12}$ ]] || return 1
  if [ -f "$ROOT/commit" ]; then
    STAGE=done
    HEALTH="${TARGET_TAG#v}"
    write_status succeeded "更新成功：当前版本 $HEALTH" || return 1
  elif [ -d "$ROOT/stopping" ]; then
    IFS= read -r old < "$ROOT/old-version" || return 1
    stage rollback '正在恢复旧版本'
    # 未开始替换时只恢复服务；已开始写时必须确认候选停止，才允许写回。
    if { [ ! -d "$ROOT/switching" ] || { stop_panel && restore_code; }; } && start_panel "$old" 0 "$BACKUP/public" "$(< "$ROOT/old-entries")"; then
      OLD_HEALTH="$HEALTH"
      HEALTH=""
      write_status rolled_back "$reason；已验证旧版本 $OLD_HEALTH" "$reason" || return 1
    else
      saved="恢复或旧版健康校验失败；已保留事务材料：$ROOT"
      write_status failed "$reason" "$saved" || true
      warn "$saved"
      return 1
    fi
  else
    if [ -d "$ROOT/building" ]; then
      # 候选构建可能还在独立 cgroup，先停止再回收候选目录。
      systemctl stop "$BUILDER" 2>/dev/null ||
        [ "$(systemctl show -p LoadState --value "$BUILDER")" = not-found ] || return 1
    fi
    write_status failed "$reason" '在线代码未切换' || return 1
  fi
  if [ -d "$ROOT/accepted" ]; then consume_request "$stamp" || return 1; fi
  retire_transaction
}

transaction_failed() {
  local rc=$?
  trap - EXIT TERM INT
  recover_transaction "更新中断或失败（阶段：$STAGE）" || warn '自动恢复未完成，请先检查保留的事务'
  exit "$rc"
}

validate_archive() {
  local item
  # 发布包只包含普通文件和目录。拒绝链接、特殊文件和白名单之外的顶层条目。
  LC_ALL=C tar --quoting-style=escape -tvzf "$ARCHIVE" > "$ROOT/archive-types" || return 1
  LC_ALL=C awk 'substr($0, 1, 1) !~ /^[-d]$/ {exit 1}' "$ROOT/archive-types" || return 1
  LC_ALL=C tar --quoting-style=escape -tzf "$ARCHIVE" > "$ROOT/archive-paths" || return 1
  while IFS= read -r item; do
    item="${item#./}"
    [ -z "$item" ] && continue
    case "$item" in
      /*|*\\*|..|../*|*/../*|*/..|./*|*/./*|*/.|*//*) return 1 ;;
    esac
    case "$item" in
      src|src/*|public|public/*|mc-schemas|mc-schemas/*|package.json|package-lock.json|.env.example) ;;
      *) return 1 ;;
    esac
  done < "$ROOT/archive-paths"
}

prepare_candidate() {
  local expected="$1" entry version seal
  stage verify '校验候选代码包 SHA-256'
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || fail '缺少有效的代码包 SHA-256'
  seal=$(sha256sum -- "$ARCHIVE") || fail '不能读取候选代码包'
  [ "${seal%% *}" = "$expected" ] || fail '代码包 SHA-256 不匹配'
  stage extract '检查归档结构并准备独立候选目录'
  validate_archive || fail '代码包结构不符合发布白名单'
  mkdir -- "$CANDIDATE"
  # GNU tar 的安全解包依赖 openat2，DynamicUser 的系统调用限制可能不提供它。
  # 校验摘要和路径/类型后才在 root 独占空目录解包；只开放候选挂载给构建单元。
  tar --no-same-owner --no-same-permissions --no-overwrite-dir -xzf "$ARCHIVE" -C "$CANDIDATE" ||
    fail '无法从已校验归档准备候选目录'
  for entry in package.json package-lock.json src/index.js mc-schemas/dist/index.js; do
    [ -f "$CANDIDATE/$entry" ] || fail "候选缺少 $entry"
  done
  public_entries "$CANDIDATE/public" > "$ROOT/new-entries" || fail '候选首页或声明的 JavaScript 入口不完整'
  chmod -R u+rwX,go+rX,a-s -- "$CANDIDATE"
  chmod 0777 -- "$CANDIDATE"
  # 指令文件走只读挂载，systemd 不会预展开其中的 shell 参数。
  cat > "$ROOT/build.sh" <<'BUILD'
cd /tmp/mcs-candidate
umask 022
# npm 按路径区分两层配置，不能让 userconfig 和 globalconfig 共用同一文件。
(umask 077; : > /tmp/mcs-user.npmrc; : > /tmp/mcs-global.npmrc)
npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  --userconfig=/tmp/mcs-user.npmrc --globalconfig=/tmp/mcs-global.npmrc \
  --registry=https://registry.npmjs.org
node -e 'const D=require("better-sqlite3");const db=new D(":memory:");db.exec("create table t(a)");db.prepare("insert into t values(1)").run();if(db.prepare("select a from t").get().a!==1)process.exit(1);db.close()'
BUILD
  chmod 0644 -- "$ROOT/build.sh"
  mkdir -- "$ROOT/building"
  stage install '在候选沙箱安装生产依赖并验证 SQLite 读写'
  # 动态账号只见挂载进沙箱的候选目录，不能访问在线安装目录。
  systemd-run --unit="$BUILDER" --wait --collect --quiet --pipe \
    -p 'DynamicUser=yes' -p 'NoNewPrivileges=yes' -p 'ProtectSystem=strict' -p 'ProtectHome=yes' \
    -p 'PrivateTmp=yes' -p 'PrivateDevices=yes' -p 'RestrictSUIDSGID=yes' -p 'KillMode=control-group' \
    -p 'RestrictNamespaces=yes' -p 'ProtectControlGroups=yes' -p 'RuntimeMaxSec=450s' \
    -p "InaccessiblePaths=$INSTALL_DIR" \
    -p "BindPaths=$CANDIDATE:/tmp/mcs-candidate" \
    -p "BindReadOnlyPaths=$ROOT/build.sh:/tmp/mcs-build.sh" \
    /usr/bin/env -i "PATH=$PATH" HOME=/tmp /bin/bash -eu /tmp/mcs-build.sh \
    </dev/null || fail '候选依赖安装或 SQLite 读写验证失败'
  rmdir -- "$ROOT/building"
  for entry in "${CODE[@]}"; do
    [ ! -L "$CANDIDATE/$entry" ] || fail "候选目录顶层条目不能是链接：$entry"
    case "$entry" in
      src|public|mc-schemas|node_modules) [ -d "$CANDIDATE/$entry" ] ;;
      .env.example) [ ! -e "$CANDIDATE/$entry" ] || [ -f "$CANDIDATE/$entry" ] ;;
      *) [ -f "$CANDIDATE/$entry" ] ;;
    esac || fail "候选目录缺少正常条目：$entry"
  done
  version=$(json_version package < "$CANDIDATE/package.json") || fail '无法读取候选版本'
  [ "$version" = "${TARGET_TAG#v}" ] || fail "候选版本 $version 与目标 $TARGET_TAG 不匹配"
  public_entries "$CANDIDATE/public" > "$ROOT/new-entries" || fail '候选首页或声明的 JavaScript 入口不完整'
  seal=$(find "$CANDIDATE" ! -type f ! -type d ! -type l -print -quit) || fail '无法验证候选条目类型'
  [ -z "$seal" ] || fail '候选不能含特殊文件'
  # 先移除特权位再交给面板用户，投放时不导入归档的扩展属性。
  chmod -R a-s -- "$CANDIDATE"
  chown -hR -P -- "$PANEL_USER:$PANEL_USER" "$CANDIDATE"
}

apply_candidate() {
  local entry previous_pid
  stage prepare '备份在线代码、lockfile 与依赖'
  backup_code || fail '备份不完整；未停止面板'
  previous_pid=$(systemctl show -p MainPID --value "$PANEL") || fail '无法读取旧面板主进程'
  [[ "$previous_pid" =~ ^[0-9]+$ ]] || fail '旧面板主进程状态无效'
  stage stop '停止当前面板'
  mkdir -- "$ROOT/stopping"
  sync -f -- "$ROOT"
  stop_panel || fail '无法确认面板已停止'
  stage switch '切换代码、lockfile 与依赖'
  mkdir -- "$ROOT/switching"
  sync -f -- "$ROOT"
  protect_online_dir || fail '无法保护在线目录的顶层写入'
  for entry in "${CODE[@]}"; do
    rm -rf -- "$INSTALL_DIR/$entry"
    if [ -e "$CANDIDATE/$entry" ]; then
      cp -aT --no-preserve=xattr -- "$CANDIDATE/$entry" "$INSTALL_DIR/$entry"
    fi
  done
  release_online_dir || fail '无法恢复在线目录权限'
  stage start '启动候选面板并验证版本'
  start_panel "${TARGET_TAG#v}" "$previous_pid" "$CANDIDATE/public" "$(< "$ROOT/new-entries")" ||
    fail '候选面板未通过版本、首页或 JavaScript 入口检查'
  sync -f -- "$INSTALL_DIR"
  : > "$ROOT/commit"
  sync -f -- "$ROOT"
  recover_transaction '更新完成'
}

check_archive_input() {
  local path="$1" sha="$2" tag="$3" owner
  [[ "$path" = /* && "$path" != *[$%[:cntrl:]]* ]] && [ "$(realpath -e -- "$path")" = "$path" ] &&
    [ -f "$path" ] || fail '请提供归档的规范绝对路径（普通文件，不接受链接或系统单元特殊字符）'
  owner=$(stat -c %u -- "$path") || fail '归档不可读取'
  [ "$owner" = 0 ] || [ "$owner" = "${OPERATOR_UID:-${SUDO_UID:-0}}" ] || fail '归档必须属于 root 或 sudo 调用者'
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] && is_tag "$tag" || fail '请提供独立核验的 SHA-256 与形如 v0.10.4 的 tag'
}

snapshot_archive() {
  # 以打开后的文件描述符核验类型与所有者；后续验证的是私有副本的字节。
  node -e '
    const fs = require("node:fs");
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(process.argv[1], O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.uid !== 0 && String(stat.uid) !== process.argv[2])) process.exit(1);
    fs.createReadStream("", { fd }).pipe(process.stdout);
  ' "$1" "${OPERATOR_UID:-0}" > "$ARCHIVE" || fail '无法创建属主与类型均通过检查的归档快照'
}

download() {
  curl -q -fSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time "$1" \
    --retry 2 --retry-max-time "$2" --speed-limit 1024 --speed-time 30 -o "$3" "$4"
}

matches_sha() {
  local digest
  digest=$(sha256sum -- "$ARCHIVE") && [ "${digest%% *}" = "$1" ]
}

case "$MODE" in
  --apply-archive)
    [ "$#" -eq 4 ] || fail '用法：panel-update.sh --apply-archive <archive> <sha> <tag>'
    check_archive_input "$2" "$3" "$4"
    # 独立单元的 ExecStopPost 不依赖终端或主进程存活。
    systemd-run --unit=mc-commander-update-archive.service --wait --collect --quiet --pipe \
      -p Type=oneshot -p TimeoutStartSec=900s -p TimeoutStopSec=300s -p KillMode=control-group \
      -p "ExecStopPost=/bin/bash $TRUSTED_SCRIPT --recover-archive" \
      --setenv="MC_COMMANDER_DIR=$INSTALL_DIR" --setenv="OPERATOR_UID=${SUDO_UID:-0}" \
      /bin/bash "$TRUSTED_SCRIPT" --archive-worker "$2" "$3" "$4"
    exit
    ;;
  --archive-worker) [ "$#" -eq 4 ] || fail '操作者归档参数不完整'; check_archive_input "$2" "$3" "$4" ;;
  --recover|--recover-request|--recover-archive) [ "$#" -eq 1 ] || fail '恢复入口不接受附加参数' ;;
  request) [ "$#" -eq 0 ] || fail '未知的面板更新选项' ;;
  *) fail '未知的面板更新选项' ;;
esac

exec 9>"$TRUSTED_LIB_DIR/update.lock"
case "$MODE" in
  --recover)
    flock -n 9 || fail '已有面板更新正在执行'
    recover_transaction '手动恢复未完成的更新'
    exit $?
    ;;
  --recover-request|--recover-archive)
    # 两个入口共用事务目录，回调只认领同一 systemd invocation 的事务。
    [[ "$INVOCATION" =~ ^[a-f0-9]{32}$ ]] || exit 0
    flock -w 15 9 || exit 0
    [ -f "$ROOT/invocation" ] && [ "$(< "$ROOT/invocation")" = "$INVOCATION" ] || exit 0
    recover_transaction '更新进程中断，执行独立恢复'
    exit $?
    ;;
esac
flock -n 9 || fail '已有面板更新正在执行'
[ ! -e "$TRUSTED_LIB_DIR/install-pending" ] || fail '首次安装尚未完成，请先重新运行安装器'
recover_transaction '发现中断的面板更新' || fail '上次更新尚未恢复，本次不继续'
STAGE=prepare
HEALTH=""
OLD_HEALTH=""
REQUEST_STAMP=""
if [ "$MODE" = --archive-worker ]; then
  if stamp=$(request_stamp) && (( $(date +%s) - ${stamp%%:*} < REQUEST_MAX_AGE )); then
    fail '面板已有待处理的更新请求'
  fi
  TARGET_TAG="$4"
  IFS= read -r OPERATION_ID < /proc/sys/kernel/random/uuid
  STARTED_AT=$(date +%s)
else
  read_request || fail '缺少有效的 UUID 更新请求，或请求已过期'
fi
BEGIN="$TRUSTED_LIB_DIR/update-begin"
rm -rf -- "$BEGIN"
mkdir -- "$BEGIN"
printf '%s\n' "$OPERATION_ID" "$TARGET_TAG" "$STARTED_AT" "$REQUEST_STAMP" > "$BEGIN/request"
printf '%s\n' "$INVOCATION" > "$BEGIN/invocation"
printf '%s\n' "$INSTALL_DIR" > "$BEGIN/install-dir"
mv -T -- "$BEGIN" "$ROOT"
trap transaction_failed EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
write_status running '已接收更新请求' || fail '无法以原子方式发布更新状态'
mkdir -- "$ROOT/accepted"
if [ "$MODE" = --archive-worker ]; then
  snapshot_archive "$2"
  EXPECTED_SHA="$3"
else
  consume_request "$REQUEST_STAMP"
  # 浏览器只能升级；同一把锁内重读磁盘版本，不能用上次查询的版本判断。
  current=$(read_as_panel "$INSTALL_DIR/package.json" 65536 | json_version package) &&
    is_tag "v$current" || fail '无法确认当前面板版本，未重启'
  latest=$(printf '%s\n' "$current" "${TARGET_TAG#v}" | LC_ALL=C sort -V | tail -n 1)
  if [ "$current" = "${TARGET_TAG#v}" ] || [ "$latest" != "${TARGET_TAG#v}" ]; then
    fail '目标版本不高于当前版本，未重启'
  fi
  stage download '下载权威 SHA-256 与候选代码包'
  base="$AUTHORITY/$TARGET_TAG"
  download 45 60 "$ROOT/SHA256SUMS.txt" "$base/SHA256SUMS.txt"
  EXPECTED_SHA=$(awk -v f="$ASSET" '$2 == f || $2 == "*" f {print $1; exit}' "$ROOT/SHA256SUMS.txt")
  [[ "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]] || fail '权威摘要缺少有效的代码包 SHA-256'
  if ! download 75 90 "$ARCHIVE" "$MIRROR/$TARGET_TAG/$ASSET" || ! matches_sha "$EXPECTED_SHA"; then
    warn '镜像下载失败或与权威摘要不符，改从 GitHub 下载'
    rm -f -- "$ARCHIVE"
    download 120 150 "$ARCHIVE" "$base/$ASSET"
  fi
fi
prepare_candidate "$EXPECTED_SHA"
apply_candidate
trap - EXIT TERM INT
