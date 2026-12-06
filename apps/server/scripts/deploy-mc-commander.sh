#!/usr/bin/env bash
# MC_Commander 一键部署脚本
#
# 用法（远程两步命令，推荐先下载再执行，便于审查脚本内容）:
#   curl -fsSL -o /tmp/deploy-mc-commander.sh https://raw.githubusercontent.com/wyyfzb/mc-commander/<tag>/apps/server/scripts/deploy-mc-commander.sh
#   sudo VERSION=<tag> bash /tmp/deploy-mc-commander.sh
#
# 用法（本地执行）:
#   sudo bash deploy-mc-commander.sh
#
# 卸载:
#   sudo bash deploy-mc-commander.sh --uninstall         移除面板（保留 var/ 下的数据）
#   sudo bash deploy-mc-commander.sh --uninstall --purge 连数据一起删（需确认，--yes 可跳过）
#   bash deploy-mc-commander.sh --help                   查看全部用法
#
# 环境变量覆盖:
#   MC_COMMANDER_DIR=/opt/mc-commander  安装目录
#   VERSION=latest                      发布版本：latest（默认）取最新发布版，或 v0.6.0 这类具体 tag。
#                                       旧名 BRANCH 仍作兼容别名生效
#   PACKAGE_URL=xxx                     后端代码包下载地址（tar.gz），默认取 Gitee Release 资产（国内链路）
#   SOURCE_PREFERENCE=github            tar 直接走 GitHub；摘要始终从 GitHub 取
#   ALLOW_SOURCE_FALLBACK=0             禁用主源失败后的自动换源
#   SHA256SUMS_URL=xxx                  自定义 PACKAGE_URL 时需同时显式设置摘要地址
#   NODE_VERSION=v22.23.4               指定要装的 Node.js 版本（默认动态取 22 线最新）
#
# 官方发布包以 GitHub 固定 tag 的 SHA256SUMS 为权威；Gitee 只提供 tar 字节。
# root helper 只取自按官方摘要验证的发布归档，不从在线安装目录复制。
set -euo pipefail
# 函数内的失败也要走到失败兜底：没有它，install_java 之类的函数里出错会静默退出
set -o errtrace
umask 022
unset NODE_OPTIONS NODE_PATH TAR_OPTIONS CDPATH

# 失败兜底：set -e 会让脚本在任何一步失败时立刻退出，而默认什么也不说。
# 这里回放 log 打过的最近几行，用户对着自己刚看到的输出就能知道卡在哪，
# 不必读源码；LOG_LINES 只留最近几行，安装全程的日志不驻留内存。
LOG_LINES=()
LOG_LINES_MAX=200
ERR_SHOWN=0

on_error() {
  local rc=$? i start
  # err 已经给出专门解释的失败，不再叠一套通用文案
  [ "$ERR_SHOWN" -eq 1 ] && return 0
  {
    echo ""
    echo "═══════════════════════════════════════════════════"
    echo "  安装中断：这一步没有成功"
    echo "═══════════════════════════════════════════════════"
    echo ""
    echo "最后几行进度："
    start=$((${#LOG_LINES[@]} > 3 ? ${#LOG_LINES[@]} - 3 : 0))
    for ((i = start; i < ${#LOG_LINES[@]}; i++)); do
      echo "  · ${LOG_LINES[$i]}"
    done
    echo ""
    echo "出错位置：$BASH_COMMAND（退出码 $rc）"
    echo ""
    echo "修好上面的问题后，重新运行同一条部署命令即可接着装："
    echo "配置与数据不会被覆盖。"
  } >&2
}
trap on_error ERR

# 禁止 apt/debconf 在安装过程中弹出交互式配置界面（如 needrestart 服务重启提示）
# 对非 Debian 系统无影响
export DEBIAN_FRONTEND=noninteractive
# 让 needrestart 自动重启使用旧库的服务，不再提示 "Which services should be restarted?"
export NEEDRESTART_MODE=a

# 归一化到规范形态：/opt/x/ 与 /opt/x 是同一条路径，但单元里写的是哪一种取决于
# 当次调用，而卸载要拿 WorkingDirectory 与它逐字比对、安装互斥也靠同一比对。
# 带尾斜杠时不归一化会让卸载静默跳过停服务/删单元/删用户却照删代码——
# 服务仍 enabled 且 Restart=always，每 3 秒拉起一个没有 node_modules 的进程。
MC_COMMANDER_DIR="${MC_COMMANDER_DIR:-/opt/mc-commander}"
while [ "${MC_COMMANDER_DIR}" != "/" ] && [ "${MC_COMMANDER_DIR%/}" != "$MC_COMMANDER_DIR" ]; do
  MC_COMMANDER_DIR="${MC_COMMANDER_DIR%/}"
done
[ -n "$MC_COMMANDER_DIR" ] || MC_COMMANDER_DIR="/"

# root 执行的删除脚本必须与面板可写目录分离：装一份只读副本，单元只认它
REMOVAL_LIB_DIR="/usr/local/lib/mc-commander"
REMOVAL_SCRIPT="$REMOVAL_LIB_DIR/panel-removal.sh"
UPDATE_SCRIPT="$REMOVAL_LIB_DIR/panel-update.sh"
MIGRATE_SCRIPT="$REMOVAL_LIB_DIR/panel-migrate-data.sh"
NODE_UPGRADE_SCRIPT="$REMOVAL_LIB_DIR/panel-node-upgrade.sh"
# 安装清单：记录「本项目在系统上加了什么」。卸载要靠它精确回滚——
# 没有它就只能猜，而猜错的后果是删掉用户原有的 Java 或留下几百 MB 残留。
MANIFEST="$MC_COMMANDER_DIR/.install-manifest"
MANIFEST_STAGING="$(mktemp -t mc-commander-manifest.XXXXXX)"
MANIFEST_READY=0
PANEL_UNIT=mc-commander.service
UPDATE_UNIT=mc-commander-update.service
NODE_UPGRADE_UNIT=mc-commander-node.service
SYSTEMD_UNIT="/etc/systemd/system/$PANEL_UNIT"
INSTALL_PENDING="$REMOVAL_LIB_DIR/install-pending"
JAVA25_MISSING=0
STAGING_ROOT=""
on_exit() {
  local rc=$?
  trap - EXIT TERM INT
  rm -f -- "$MANIFEST_STAGING"
  if [ -n "$STAGING_ROOT" ]; then rm -rf -- "$STAGING_ROOT"; fi
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# 记录一条安装痕迹；key 是类别，值逐行追加。
# 装包发生在安装目录创建之前，故先落临时文件，目录就绪后再并入——
# 早于目录创建的记录不能丢，那正是最需要回滚的那批系统包。
record_change() {
  # set -u 下必须给默认值：安装早期就有调用点，漏传会把整个安装打断
  local key="${1:-}" value="${2:-}"
  [ -n "$key" ] || return 0
  local line="$key	$value"
  if [ "$MANIFEST_READY" -eq 1 ]; then
    # 重装会对同一项重复记录，去重后清单才是「有哪些改动」而不是「改了几次」
    grep -qxF "$line" "$MANIFEST" 2>/dev/null || echo "$line" >> "$MANIFEST"
  else
    grep -qxF "$line" "$MANIFEST_STAGING" 2>/dev/null || echo "$line" >> "$MANIFEST_STAGING"
  fi
}

# 包是否已安装：按实际包管理器判断，不用别家的工具探测
pkg_installed() {
  case "$PKG_MANAGER" in
    apt) dpkg -s "$1" &>/dev/null 2>&1 ;;
    yum | dnf) rpm -q "$1" &>/dev/null 2>&1 ;;
    apk) apk info -e "$1" &>/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

# 装包前记下「装之前有没有」：已存在的不能算本项目的，卸载时跳过
install_pkg_recorded() {
  local existed=""
  for pkg in "$@"; do
    # 判据必须跟着 PKG_MANAGER 走：Alpine 上没有 dpkg/rpm，恒假会让每个包都被记成
    # 「本项目装的」，卸载时 apk del 把用户原本就有的包一起删掉
    if pkg_installed "$pkg"; then
      existed="$existed $pkg"
    fi
  done
  # 返回值必须如实反映装包结果：调用点写的是 `install_pkg_recorded x || warn ...`，
  # 而 `cmd || handler` 的左侧会抑制 set -e 对整个函数的生效。若这里恒返回 0，
  # 那些告警与 JAVA25_MISSING=1 全是死代码——Java 25 装不上时用户得不到任何提示，
  # 部署 MC 26.x 实例起不来还找不到原因。
  local rc=0
  install_pkg "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then
    for pkg in "$@"; do
      record_change "pkg-failed" "$pkg"
    done
    return "$rc"
  fi
  for pkg in "$@"; do
    case " $existed " in
      *" $pkg "*) record_change "pkg-preexisting" "$pkg" ;;
      *) record_change "pkg-installed" "$pkg" ;;
    esac
  done
}
# VERSION：latest（默认）总是装最新发布版，零维护；指定具体 tag（v0.6.0）则做可复现安装。
# BRANCH 是该变量的旧名，保留为兼容别名——既有 BRANCH=v1.2.0 形式的调用不能被打断。
VERSION="${VERSION:-${BRANCH:-latest}}"
# 资产名固定不含 tag：releases/latest/download/<asset> 无法预知 tag，名字不固定就用不了 latest
ASSET_NAME="mc-commander-server.tar.gz"

AUTHORITY_REPO=wyyfzb/mc-commander
SOURCE_PREFERENCE="${SOURCE_PREFERENCE:-gitee}"
ALLOW_SOURCE_FALLBACK="${ALLOW_SOURCE_FALLBACK:-1}"
[ "${ALLOW_GITEE_FALLBACK:-}" = 0 ] && SOURCE_PREFERENCE=github
PROBE_TIMEOUT="${PROBE_TIMEOUT:-12}"

log()  {
  LOG_LINES+=("$*")
  # 只保留最近若干行：安装全程可能上百行，失败时用不到更早的
  [ "${#LOG_LINES[@]}" -gt "$LOG_LINES_MAX" ] && LOG_LINES=("${LOG_LINES[@]:1}")
  echo "[$(date '+%H:%M:%S')] $*"
}
warn() { echo "[WARN] $*"; }

# 软件源与密钥的合法落点：清单可被写坏，只有这几个目录下的文件允许删。
# 可注入是为了让用例在沙箱里验证同一条判定（生产环境不需要改它）
REPO_FILE_ROOTS="${REPO_FILE_ROOTS:-/etc/apt/sources.list.d /etc/yum.repos.d /usr/share/keyrings}"

# 前缀匹配挡不住 <root>/../../etc/shadow，故显式拒绝上跳段
repo_file_allowed() {
  case "$1" in ''|*/../*|*/..|../*|..) return 1 ;; esac
  local root
  for root in $REPO_FILE_ROOTS; do
    case "$1" in "$root"/*) return 0 ;; esac
  done
  return 1
}
err()  { ERR_SHOWN=1; echo "[ERROR] $*" >&2; }

resolve_release() {
  local loc attempt
  RESOLVED_TAG="$VERSION"
  if [ "$VERSION" = latest ]; then
    RESOLVED_TAG=""
    for attempt in 1 2 3; do
      loc=$(curl -q -fsSL --proto '=https' --proto-redir '=https' -r 0-0 --max-time "$PROBE_TIMEOUT" \
        -o /dev/null -w '%{url_effective}' "https://github.com/$AUTHORITY_REPO/releases/latest" 2>/dev/null) || loc=""
      if [[ "$loc" = "https://github.com/$AUTHORITY_REPO/releases/tag/"* ]] &&
         [[ "${loc##*/}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        RESOLVED_TAG="${loc##*/}"
        break
      fi
      sleep 2
    done
  fi
  if ! [[ "$RESOLVED_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    err "无法确定官方发布版本。请显式指定版本：sudo VERSION=vX.Y.Z bash deploy-mc-commander.sh"
    return 1
  fi
  log "目标版本：$RESOLVED_TAG"
  RELEASE_BASE="https://github.com/$AUTHORITY_REPO/releases/download/$RESOLVED_TAG"
}

# ─────────────────────────── 卸载子命令 ───────────────────────────
# 安装会产生 4 类系统级副作用，用户想「干净重来/彻底不装了」时无从下手：
#   ① 安装目录（默认 /opt/mc-commander）  ② 专用系统用户 mc-commander
#   ③ /etc/systemd/system/mc-commander.service  ④ 已 enable 的符号链接
# 默认**保留**数据（var/servers/ 是玩家的世界，删掉不可恢复）：只停服务、
# 卸 systemd、删目录里的代码，数据目录原样留下并打印位置。
# 要连数据一起删，必须显式 --purge 且交互确认（或 --yes 跳过确认）。
uninstall_usage() {
  cat <<'USAGE'
用法：
  sudo bash deploy-mc-commander.sh                 安装 / 升级（默认，取最新发布版）
  sudo bash deploy-mc-commander.sh --bootstrap-update  为已有 systemd 安装启用事务更新（不替换运行中的面板）
  sudo bash deploy-mc-commander.sh --uninstall     卸载（保留数据）
  sudo bash deploy-mc-commander.sh --help          显示本帮助

安装 / 升级常用环境变量（详见脚本头部注释）：
  MC_COMMANDER_DIR=/opt/mc-commander   安装目录
  VERSION=latest | v0.6.0              发布版本（latest 取最新；指定 tag 可复现安装）
  --install-archive <archive> <sha> <tag>  首装：校验操作者提供的归档，root helper 仍取自官方发布
  PACKAGE_URL=… / SHA256SUMS_URL=…     自定义代码包与其摘要地址

卸载选项（--uninstall 之后）：
  --purge            连安装目录一起删除（含所有世界存档，不可恢复）
  --yes              跳过交互确认（配合 --purge 做自动化；请自行确认目录无误）

卸载默认只做「移除面板本身」，Minecraft 实例目录与备份一律保留。
USAGE
}

# 数据目录的唯一口径：以安装目录 .env 里实际生效的值为准。
#
# 服务端把相对路径锚定包根解析（不是 cwd），故这里同样拼安装目录；用户换大盘、
# 挂到独立分区时会把它指到别处。按 var/ 硬编码的后果是「停错了目录里的实例」与
# 「把真实存档报成空目录」——卸载时据此说「数据已保留」，用户可能不去备份就重装系统。
resolve_data_dir() {
  local key="$1" fallback="$2" value
  value=$(sed -n "s/^${key}=//p" "$MC_COMMANDER_DIR/.env" 2>/dev/null | tail -1)
  value="${value%\"}"
  value="${value#\"}"
  [ -n "$value" ] || value="$fallback"
  case "$value" in
    /*) printf '%s\n' "$value" ;;
    *) printf '%s\n' "$MC_COMMANDER_DIR/${value#./}" ;;
  esac
}

# 停掉仍在运行的 MC 实例（按各实例目录下的 pid 文件，逐个验活后 TERM→KILL）。
#
# 实例是 detached 进程，面板停了它们还在跑。删目录前必须让它们先退出：
# 世界存档正在被写入时被 rm -rf，进程不会自己发现，玩家看到区块加载失败，
# 而存档已经找不回来了。
stop_running_instances() {
  local servers_dir
  servers_dir=$(resolve_data_dir SERVERS_DIR ./var/servers)
  [ -d "$servers_dir" ] || return 0

  local pidfile pid found=0
  while IFS= read -r pidfile; do
    [ -f "$pidfile" ] || continue
    # pid 文件由服务端按官方 --pidFile 写出，内容是纯数字（无 JSON 包装）
    pid=$(tr -d '[:space:]' < "$pidfile")
    case "$pid" in '' | *[!0-9]*) continue ;; esac
    # pid 可能已被复用给别的进程：只对「命令行里带这个实例目录」的进程下手
    # /proc/PID 可能刚消失（进程恰在此刻退出）：先判存在再读，
    # 否则重定向本身的报错会漏到 stderr，看起来像卸载失败
    if [ ! -r "/proc/$pid/cmdline" ] ||
      ! tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$(dirname "$pidfile")"; then
      continue
    fi
    found=1
    log "停止仍在运行的实例进程（pid $pid，$(basename "$(dirname "$pidfile")")）..."
    kill -TERM "$pid" 2>/dev/null || true
  done < <(find "$servers_dir" -maxdepth 2 -name '.mc-commander-pid' 2>/dev/null)

  [ "$found" -eq 1 ] || return 0

  # 给 JVM 存档时间（MC 关服要落盘区块），超时再强杀
  local waited=0
  while [ "$waited" -lt 30 ]; do
    local alive=0
    while IFS= read -r pidfile; do
      [ -f "$pidfile" ] || continue
      pid=$(tr -d '[:space:]' < "$pidfile")
      case "$pid" in '' | *[!0-9]*) continue ;; esac
      [ -r "/proc/$pid/cmdline" ] &&
        tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$(dirname "$pidfile")" && alive=1
    done < <(find "$servers_dir" -maxdepth 2 -name '.mc-commander-pid' 2>/dev/null)
    [ "$alive" -eq 0 ] && break
    sleep 2
    waited=$((waited + 2))
  done

  while IFS= read -r pidfile; do
    [ -f "$pidfile" ] || continue
    # pid 文件由服务端按官方 --pidFile 写出，内容是纯数字（无 JSON 包装）
    pid=$(tr -d '[:space:]' < "$pidfile")
    case "$pid" in '' | *[!0-9]*) continue ;; esac
    if [ -r "/proc/$pid/cmdline" ] &&
      tr '\0' ' ' < "/proc/$pid/cmdline" | grep -qF "$(dirname "$pidfile")"; then
      warn "实例进程 $pid 未在 30 秒内退出，强制结束"
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done < <(find "$servers_dir" -maxdepth 2 -name '.mc-commander-pid' 2>/dev/null)
  log "实例进程已全部停止"
}

# 清掉没有 pidfile 的孤儿实例进程。
#
# pidfile 由面板写入，手工起过、或面板异常退出时留下的实例没有它，
# 上面按 pidfile 停实例就覆盖不到。它们继续以 mc-commander 用户运行：
# 用户删不掉、端口仍被占、存档仍在被写。
stop_orphan_instances() {
  local servers_dir="$1"
  [ -d "$servers_dir" ] || return 0
  local pids
  pids=$(instance_java_pids "$servers_dir")
  [ -n "$pids" ] || return 0
  log "停止无 pidfile 的实例进程..."
  echo "$pids" | xargs -r kill -TERM 2>/dev/null || true
  local waited=0
  while [ "$waited" -lt 30 ]; do
    pids=$(instance_java_pids "$servers_dir")
    [ -z "$pids" ] && return 0
    sleep 2
    waited=$((waited + 2))
  done
  pids=$(instance_java_pids "$servers_dir")
  [ -n "$pids" ] && echo "$pids" | xargs -r kill -KILL 2>/dev/null || true
  return 0
}

# 找出「正在跑某个实例 jar」的 java 进程 pid。
#
# 判据必须是「可执行文件是 java，且命令行里带着实例目录下的 jar」：只按路径子串匹配
# 会误杀 tail -f 日志、rsync 备份该目录这类无关进程，而按 server.jar 写死名字又会
# 漏掉面板自己生成的 server-<版本>.jar 与 forge-<版本>.jar。
instance_java_pids() {
  local servers_dir="$1" pid exe args
  for pid in $(pgrep -f "$servers_dir/[^/]*/[^/]*\.jar" 2>/dev/null || true); do
    # /proc/PID 可能刚消失：先判可读再读，避免重定向报错漏到 stderr
    [ -r "/proc/$pid/cmdline" ] || continue
    exe=$(readlink "/proc/$pid/exe" 2>/dev/null || true)
    case "${exe##*/}" in
      java) ;;
      *) continue ;;
    esac
    args=$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)
    case "$args" in
      *"$servers_dir"/*.jar*) printf '%s\n' "$pid" ;;
    esac
  done
}

do_uninstall() {
  local purge=0 assume_yes=0
  shift # 丢掉 --uninstall 本身
  while [ $# -gt 0 ]; do
    case "$1" in
      --purge) purge=1 ;;
      --yes|-y) assume_yes=1 ;;
      -h|--help) uninstall_usage; return 0 ;;
      *)
        err "未知选项：$1"
        uninstall_usage
        return 2
        ;;
    esac
    shift
  done

  if [ "$(id -u)" -ne 0 ]; then
    err "卸载需要 root（要停服务、删 systemd 单元与专用用户）"
    err "请用：sudo bash $0 --uninstall"
    return 1
  fi

  # 危险路径已由入口处的共用校验挡掉（安装与卸载同一套判据，含 realpath 归一）

  log "卸载 MC_Commander（安装目录：$MC_COMMANDER_DIR）"

  # 0. 先停掉仍在运行的服务器实例。
  #
  # 实例是 detached 进程，**不随面板服务停止**：只停面板时它们继续跑、继续写存档、
  # 继续对外提供服务。用户看到「面板已卸载」，玩家却还能连进来。而且这些进程以
  # mc-commander 用户运行，留着它们会让下一步的 userdel 必然失败。
  # 先停实例再动服务与用户，顺序不能反。
  local servers_dir
  servers_dir=$(resolve_data_dir SERVERS_DIR ./var/servers)
  if [ -d "$servers_dir" ]; then
    # 不做「有没有 jar」的前置计数：面板自己生成的 jar 名是 server-<版本>.jar
    # 或 forge-<版本>.jar，按 server.jar 数会数到 0 而整段跳过，实例继续写存档。
    # 两个停止函数各自按 pidfile / 进程命令行逐个验活，目录空时本就空转。
    log "停止运行中的服务器实例..."
    stop_running_instances
    # pidfile 覆盖不到的（手工起过、面板异常退出留下的）单独清一遍
    stop_orphan_instances "$servers_dir"
  fi

  # 1. 停服务并禁止开机自启（先停再删单元，否则 systemd 可能残留 failed 状态）
  #
  # systemd 单元与专用用户都是**按名字全局唯一**的，而安装目录是可覆盖的：
  # 拿另一个 MC_COMMANDER_DIR 跑 --uninstall 时，/etc/systemd/system/mc-commander.service
  # 指向的可能是**另一份安装**。故先核对单元的 WorkingDirectory 是否就是本次要卸的目录，
  # 不一致就只卸目录内容、不动全局的服务与用户（否则会误伤同一个机器上的另一套部署）。
  local unit_path=/etc/systemd/system/mc-commander.service
  local unit_matches=0
  # 单元存在但指向别的安装目录 ⇒ 那套部署还认领这个全局唯一的用户，本次不动它
  local unit_owned_by_other=0
  if [ -f "$unit_path" ]; then
    local unit_dir
    unit_dir=$(sed -n 's/^[[:space:]]*WorkingDirectory=//p' "$unit_path" | head -1)
    if [ "$unit_dir" = "$MC_COMMANDER_DIR" ]; then
      unit_matches=1
    else
      unit_owned_by_other=1
      warn "发现已存在的 mc-commander.service 指向 $unit_dir（不是本次的 $MC_COMMANDER_DIR）"
      warn "将保留该服务与用户 mc-commander，只卸载 $MC_COMMANDER_DIR 里的内容"
    fi
  fi

  if [ "$unit_matches" -eq 1 ] && command -v systemctl &>/dev/null; then
    log "停止并禁用 systemd 服务..."
    systemctl stop "$PANEL_UNIT" 2>/dev/null || true
    systemctl disable "$PANEL_UNIT" 2>/dev/null || true
    rm -f "$unit_path" \
          /etc/systemd/system/mc-commander-removal.service \
          /etc/systemd/system/mc-commander-removal-keep.service \
          /etc/systemd/system/mc-commander-update.service \
          /etc/systemd/system/mc-commander-migrate.service \
          /etc/systemd/system/mc-commander-node.service
    rm -rf "$REMOVAL_LIB_DIR"
    rm -f /etc/sudoers.d/mc-commander
    systemctl daemon-reload 2>/dev/null || true
    systemctl reset-failed "$PANEL_UNIT" 2>/dev/null || true
    log "已删除 /etc/systemd/system/mc-commander.service"
  elif [ "$unit_matches" -eq 0 ] && [ ! -f "$unit_path" ]; then
    log "未发现 systemd 服务（可能当初以 pm2 或 nohup 部署）"
  fi

  # 1b. 非 systemd 托管的部署：pm2 与 nohup 起的进程不会随单元删除而退出。
  #
  # 安装有三条分支（systemd / pm2 / nohup），卸载只管 systemd 时，pm2 起的进程会
  # 一直跑、nohup 起的进程也还在，用户以为卸完了，机器上却仍有一个占着端口的
  # node 进程，且没有任何界面能停它。判据取进程命令行而非「装过什么」——
  # 用户可能后来换了托管方式。
  if [ "$unit_owned_by_other" -eq 0 ] && command -v pm2 &>/dev/null; then
    if pm2 describe mc-commander &>/dev/null; then
      log "停止并移除 pm2 进程 mc-commander..."
      pm2 stop mc-commander &>/dev/null || true
      pm2 delete mc-commander &>/dev/null || true
      pm2 save &>/dev/null || true
    fi
  fi
  # nohup 分支没有进程管理器，只能按「命令行里是本安装目录的 src/index.js」找。
  # 模式里只放路径字面量：路径含 . 时按正则解释会匹配到别的进程
  local nohup_pids
  nohup_pids=$(pgrep -f -- "$MC_COMMANDER_DIR/src/index.js" 2>/dev/null || true)
  if [ -n "$nohup_pids" ]; then
    log "停止 nohup 方式启动的面板进程..."
    echo "$nohup_pids" | xargs -r kill -TERM 2>/dev/null || true
    sleep 1
    echo "$nohup_pids" | xargs -r kill -KILL 2>/dev/null || true
  fi
  # 这两种方式留下的运行期文件在安装目录里：--purge 会随目录删掉，非 purge 时
  # 单独清掉，否则「保留数据」的目录里会留一份陈旧的日志与 pid
  if [ "$purge" -eq 0 ]; then
    rm -f "$MC_COMMANDER_DIR/server.log" "$MC_COMMANDER_DIR/server.pid" 2>/dev/null || true
  fi

  # 2. 删除专用用户。
  #
  # 判据是「这台机器上还有没有另一份安装认领这个用户」，不是「本次有没有见到单元」：
  # 上一次卸载删掉单元后 userdel 可能因实例还占着而失败，重跑时单元已不在，
  # 若还要求见到单元就再也不会尝试删用户，机器上永远留着一个删不掉的系统用户。
  # 用户的家目录就是安装目录，故只有「单元存在且指向别的目录」才算被别的部署占用。
  if [ "${unit_owned_by_other:-0}" -eq 0 ] && id -u mc-commander &>/dev/null; then
    # 实例已在上一步停掉，仍失败多半是还有残留进程（手工起过的实例、残留子进程）
    if userdel mc-commander 2>/dev/null; then
      log "已删除系统用户 mc-commander"
    else
      warn "未能删除系统用户 mc-commander（仍有进程以它运行）"
      warn "查看占用：ps -u mc-commander"
      warn "停掉后再删：sudo pkill -u mc-commander && sudo userdel mc-commander"
      warn "处理完重跑同一条卸载命令即可，不必先手动删单元"
    fi
  fi

  # 清单是安装目录里的文件，--purge 的 rm -rf 会连它一起删掉，故回滚必须读这份内存副本。
  local manifest_lines=""
  [ -f "$MANIFEST" ] && manifest_lines=$(cat "$MANIFEST")

  # 3. 目录处理：默认保留数据，--purge 才整体删除
  #
  # 运行中的 MC 实例不会随面板停止（面板停机不停实例，实例是 detached 进程）。
  # 直接 rm -rf 会把正在写的世界存档从底下抽走：进程继续跑、文件已消失，
  # 玩家看到的是区块加载失败，而存档已经救不回来。故删之前必须先把实例停干净。
  if [ "$purge" -eq 1 ]; then
    stop_running_instances

    if [ "$assume_yes" -ne 1 ]; then
      echo ""
      warn "即将永久删除：$MC_COMMANDER_DIR"
      warn "其中 $servers_dir 下的每个实例都是**完整的 Minecraft 世界存档**，删掉无法恢复。"
      printf "确认删除请输入 yes："
      read -r answer
      if [ "$answer" != "yes" ]; then
        log "已取消（未删除任何数据）"
        return 0
      fi
    fi
    rm -rf "$MC_COMMANDER_DIR"
    log "已删除安装目录（含全部世界存档）"
  else
    # 只删面板自己的代码与依赖，保留三个数据目录。
    # 清单必须覆盖安装时铺下的**全部**条目：漏一项就留下几十 MB 与含凭据的 .env，
    # 用户按「已卸载」理解、实际机器上还躺着一份能用的部署
    log "保留数据目录（servers/ data/ backups/，位置以 .env 为准）"
    for item in src public mc-schemas node_modules package.json package-lock.json .env.example; do
      [ -e "$MC_COMMANDER_DIR/$item" ] && rm -rf "${MC_COMMANDER_DIR:?}/$item"
    done

    # .env 里有 API Key 摘要与可能仍在生效的 SETUP_TOKEN，不静默删（用户可能想留档），
    # 但必须说清它还在、还敏感
    if [ -e "$MC_COMMANDER_DIR/.env" ]; then
      warn "保留 $MC_COMMANDER_DIR/.env（含 API Key 摘要与初始化令牌）"
      warn "不再需要请手动删除：sudo rm -f $MC_COMMANDER_DIR/.env"
    fi

    if [ -d "$MC_COMMANDER_DIR" ]; then
      echo ""
      # 逐项核实是否真有内容：只按目录存在与否就说「数据仍然保留」，
      # 在空目录上等于告诉用户「你的存档还在」——他可能因此不去备份就重装系统。
      # 路径取 .env 实际生效值：数据目录可以被用户改到别的分区，按 var/ 报会指错地方。
      local kept=0
      local kept_lines=""
      local d
      for d in "$(resolve_data_dir SERVERS_DIR ./var/servers)" \
        "$(resolve_data_dir DATA_DIR ./var/data)" \
        "$(resolve_data_dir BACKUPS_DIR ./var/backups)"; do
        if [ -d "$d" ]; then
          local n
          n=$(find "$d" -type f 2>/dev/null | wc -l)
          if [ "$n" -gt 0 ]; then
            kept=1
            kept_lines="$kept_lines"$'\n'"  - $d（$n 个文件）"
          fi
        fi
      done
      if [ "$kept" -eq 1 ]; then
        log "面板已卸载。以下数据**仍然保留**："
        echo "$kept_lines"
        log "确认不再需要时，可手动删除：sudo rm -rf $MC_COMMANDER_DIR"
      else
        log "面板已卸载。$MC_COMMANDER_DIR 下已没有实例或备份数据，无需另外备份。"
        log "残留的只有程序文件与配置，可手动删除：sudo rm -rf $MC_COMMANDER_DIR"
      fi
    fi
  fi

  # 4. 按安装清单回滚系统改动。
  #
  # 只动清单里记过的条目：用户机器原有的 Java/Node 不能碰（他别的程序要用），
  # 本项目没加过的东西也不能碰。没有清单时退化为「只做确定安全的那几项」。
  if [ -n "$manifest_lines" ]; then
    log "回滚安装时记录的系统改动..."

    # 4a. 防火墙：只撤本项目加的那条规则
    # 清单在面板可写目录内，值会被拼进本脚本的 root 命令：只接受 1-65535 的端口号，
    # 其余一律跳过（端口段不是数字时那些命令也撤不掉任何真规则）
    while IFS=$'\t' read -r key value; do
      case "$key" in
        firewall-ufw|firewall-firewalld|firewall-iptables)
          if ! [[ "$value" =~ ^[0-9]{1,5}$ ]] || [ "$value" -lt 1 ] || [ "$value" -gt 65535 ]; then
            warn "  忽略非法防火墙端口：${value:0:40}"
            continue
          fi
          ;;
      esac
      case "$key" in
        firewall-ufw)
          if command -v ufw &>/dev/null; then
            ufw delete allow "$value"/tcp >/dev/null 2>&1 && log "  已撤销 ufw 规则 $value/tcp"
          fi
          ;;
        firewall-firewalld)
          if command -v firewall-cmd &>/dev/null; then
            firewall-cmd --permanent --remove-port="$value"/tcp >/dev/null 2>&1
            firewall-cmd --reload >/dev/null 2>&1
            log "  已撤销 firewalld 规则 $value/tcp"
          fi
          ;;
        firewall-iptables)
          if command -v iptables &>/dev/null; then
            iptables -D INPUT -p tcp --dport "$value" -j ACCEPT >/dev/null 2>&1 &&
              log "  已撤销 iptables 规则 $value/tcp"
          fi
          ;;
      esac
    done <<< "$manifest_lines"

    # 4b. 系统包：只卸「装之前不存在」的那些
    # 清单在面板可写的安装目录内，包名拼成字符串再裸展开，一个空格就多出一个包管理器参数
    local pkgs=()
    while IFS=$'\t' read -r key value; do
      [ "$key" = "pkg-installed" ] || continue
      # 以 - 开头的值会被当成选项，-o DPkg::Pre-Invoke::=<命令> 足以在本脚本的 root 权限下执行任意命令
      if [[ "$value" =~ ^[a-zA-Z0-9][a-zA-Z0-9+._-]*$ ]]; then
        pkgs+=("$value")
      else
        # 截断再回显：清单可被写坏，原样回显一个超长值会把终端刷屏
        warn "  忽略非法包名：${value:0:40}"
      fi
    done <<< "$manifest_lines"
    # 按命令探测而不是读 $PKG_MANAGER：卸载在安装流程之前分派，那时该变量还没赋值，
    # 依赖它会让这一段恒不执行——脚本报「已卸载」而系统包全在
    if [ "${#pkgs[@]}" -gt 0 ]; then
      log "  卸载安装时新增的系统包：${pkgs[*]}"
      if command -v apt-get &>/dev/null; then
        apt-get remove -y --purge "${pkgs[@]}" >/dev/null 2>&1 ||
          warn "  部分系统包卸载失败，可手动处理：apt-get remove --purge ${pkgs[*]}"
      elif command -v dnf &>/dev/null; then
        dnf remove -y "${pkgs[@]}" >/dev/null 2>&1 ||
          warn "  部分系统包卸载失败，可手动处理：dnf remove ${pkgs[*]}"
      elif command -v yum &>/dev/null; then
        yum remove -y "${pkgs[@]}" >/dev/null 2>&1 ||
          warn "  部分系统包卸载失败，可手动处理：yum remove ${pkgs[*]}"
      elif command -v apk &>/dev/null; then
        apk del "${pkgs[@]}" >/dev/null 2>&1 ||
          warn "  部分系统包卸载失败，可手动处理：apk del ${pkgs[*]}"
      fi
    fi

    # 4c. 软件源与密钥文件：安装时新增的 corretto 源不在卸载后清理，会一直留在
    # apt/yum 的源列表里；清单可被写坏，故只认这几个目录下的源文件
    while IFS=$'\t' read -r key value; do
      [ "$key" = "repo-file" ] || continue
      if repo_file_allowed "$value"; then
        [ -f "$value" ] && rm -f "$value" && log "  已移除软件源文件 ${value##*/}"
      else
        warn "  忽略清单外路径的软件源记录：${value:0:60}"
      fi
    done <<< "$manifest_lines"

    # 4d. Node 软链：只在它们指向本项目装的 /opt/node-* 时才删
    while IFS=$'\t' read -r key value; do
      if [ "$key" = "node-symlink" ]; then
        local target
        target=$(readlink -f "$value" 2>/dev/null || true)
        case "$target" in
          /opt/node-*)
            rm -f "$value" && log "  已移除软链 $value"
            ;;
        esac
      fi
    done <<< "$manifest_lines"
  elif [ "$purge" -eq 1 ]; then
    warn "未找到安装清单，跳过系统包与防火墙回滚（无法判断哪些是本项目装的）"
  fi

  # 5. 清理面板运行期在 /tmp 建的东西
  #
  # 面板把日志缓冲与上传暂存放在 Node 的 os.tmpdir()（不是安装目录），按安装目录
  # 清一遍是清不到的。这些目录含实例日志片段与用户上传的文件，留着既不干净，/tmp
  # 默认 1777 也可能被同机其他用户读到。os.tmpdir() 读 TMPDIR，脚本以 root 跑时通常为空
  local tmp_root="${TMPDIR:-/tmp}"
  local tmp_leftover=0
  for d in "$tmp_root/mc-commander-logs" \
           "$tmp_root/mc-commander-uploads" \
           "$tmp_root/hsperfdata_mc-commander"; do
    [ -e "$d" ] || continue
    rm -rf "$d" 2>/dev/null || tmp_leftover=1
  done
  [ "$tmp_leftover" -eq 1 ] && warn "部分临时目录未能删除（可能被其他进程占用）：mc-commander-logs / mc-commander-uploads"

  # 6. 收尾校验：逐项确认真的清干净了，不说「卸载完成」了事
  local leftover=""
  [ -f /etc/systemd/system/mc-commander.service ] && leftover="$leftover"$'\n'"  - systemd 单元仍在"
  id -u mc-commander &>/dev/null && leftover="$leftover"$'\n'"  - 用户 mc-commander 仍在"
  [ "$purge" -eq 1 ] && [ -d "$MC_COMMANDER_DIR" ] && leftover="$leftover"$'\n'"  - 安装目录仍在"

  echo ""
  if [ -n "$leftover" ]; then
    warn "卸载完成，但以下项目未能自动清理："
    echo "$leftover"
    warn "请按上面的提示手动处理后再确认卸载干净。"
  else
    log "卸载完成，系统已无本项目残留。"
  fi
  return 0
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  uninstall_usage
  exit 0
fi

# 0. root 权限检查
#
# 必须在这里判死，不能降级继续：跳过 systemd 之后每一步都要 root——
# apt-get update 报 Permission denied、mkdir /opt/mc-commander 报 Permission denied、
# useradd 失败。用户看到的是一串权限错误，而不是「请用 sudo 重跑」这一句。
if [ "$(id -u)" -ne 0 ]; then
  err "需要 root 权限：安装要写 /opt、装系统包、注册 systemd 服务。"
  err "请改用：sudo bash $0 $*"
  exit 1
fi

# 安装路径写入 systemd 单元；所有上级目录必须不可由面板替换。
validate_install_dir() {
  local parent mode
  [[ "$MC_COMMANDER_DIR" =~ ^(/[a-zA-Z0-9._-]+)+$ ]] &&
    [ "$(realpath -m -- "$MC_COMMANDER_DIR")" = "$MC_COMMANDER_DIR" ] || {
    err "安装目录必须是无符号链接的规范绝对路径：$MC_COMMANDER_DIR"
    return 1
  }
  case "$MC_COMMANDER_DIR" in
    /usr|/usr/local|/usr/local/lib|"$REMOVAL_LIB_DIR"|"$REMOVAL_LIB_DIR"/*|/etc|/var|/opt|/home|/root|/bin|/sbin|/lib|/lib64|/boot|/srv|/tmp)
      err "拒绝在系统目录上安装：$MC_COMMANDER_DIR"; return 1 ;;
  esac
  parent="${MC_COMMANDER_DIR%/*}"
  while [ -n "$parent" ]; do
    if [ -e "$parent" ]; then
      mode=$(stat -c '%u %a' -- "$parent") || return 1
      if [ "${mode%% *}" != 0 ] || (( (8#${mode#* } & 022) != 0 )); then
        err "安装目录的上级必须由 root 管理：$parent"
        return 1
      fi
    fi
    parent="${parent%/*}"
  done
}

prepare_trusted_dir() {
  [ ! -L "$REMOVAL_LIB_DIR" ] || return 1
  if [ ! -e "$REMOVAL_LIB_DIR" ]; then
    install -d -o root -g root -m 0755 "$REMOVAL_LIB_DIR" || return 1
  fi
  [ -d "$REMOVAL_LIB_DIR" ] && [ "$(stat -c '%u:%a' -- "$REMOVAL_LIB_DIR")" = 0:755 ]
}

write_update_unit() {
  cat > "$1" <<EOF
[Unit]
Description=MC Commander self update
After=network.target

[Service]
Type=oneshot
User=root
Environment=MC_COMMANDER_DIR=$MC_COMMANDER_DIR
ExecStart=/bin/bash $UPDATE_SCRIPT
ExecStopPost=/bin/bash $UPDATE_SCRIPT --recover-request
KillMode=control-group
TimeoutStartSec=900s
TimeoutStopSec=300s
EOF
}

DOWNLOAD_RETRIES="${DOWNLOAD_RETRIES:-5}"
download_with_resume() {
  local url="$1" out="$2" label="${3:-文件}" i=0
  for i in $(seq 1 "$DOWNLOAD_RETRIES"); do
    if curl -q -fSL --proto '=https' --proto-redir '=https' -C - \
        --connect-timeout 15 --retry 2 --retry-all-errors \
        --speed-limit 1024 --speed-time 60 \
        --progress-bar \
        -o "$out" "$url"; then
      echo "" # 进度条不换行，补一个
      return 0
    fi
    if [ "$i" -lt "$DOWNLOAD_RETRIES" ]; then
      local have=0
      [ -f "$out" ] && have=$(stat -c %s "$out" 2>/dev/null || echo 0)
      warn "$label 下载中断，1 秒后从 $((have / 1024)) KB 处续传（第 $((i + 1))/$DOWNLOAD_RETRIES 次）"
      sleep 1
    fi
  done
  return 1
}

validate_archive_paths() {
  local item
  LC_ALL=C tar --quoting-style=escape -tvzf "$TMP_TGZ" > "$STAGING_ROOT/archive-types" || return 1
  LC_ALL=C awk 'substr($0,1,1) !~ /^[-d]$/ {exit 1}' "$STAGING_ROOT/archive-types" || return 1
  LC_ALL=C tar --quoting-style=escape -tzf "$TMP_TGZ" > "$STAGING_ROOT/archive-paths" || return 1
  while IFS= read -r item; do
    item="${item#./}"
    [ -z "$item" ] && continue
    case "$item" in
      /*|*\*|..|../*|*/../*|*/..|./*|*/./*|*/.|*//*) return 1 ;;
    esac
    case "$item" in
      src|src/*|public|public/*|mc-schemas|mc-schemas/*|package.json|package-lock.json|.env.example) ;;
      *) return 1 ;;
    esac
  done < "$STAGING_ROOT/archive-paths"
}

download_release() {
  local package_url sums_url PKG_BASENAME got
  if [ -n "${PACKAGE_URL:-}${SHA256SUMS_URL:-}" ]; then
    if [ -z "${PACKAGE_URL:-}" ] || [ -z "${SHA256SUMS_URL:-}" ]; then
      err '自定义包需同时显式指定 PACKAGE_URL 和 SHA256SUMS_URL'
      return 1
    fi
    package_url="$PACKAGE_URL"
    sums_url="$SHA256SUMS_URL"
    RESOLVED_TAG="$VERSION"
  else
    resolve_release || return 1
    package_url="$RELEASE_BASE/$ASSET_NAME"
    sums_url="$RELEASE_BASE/SHA256SUMS.txt"
  fi
  PKG_BASENAME=$(basename -- "$package_url") || return 1
  if ! download_with_resume "$sums_url" "$TMP_SUMS" '摘要文件'; then
    err "SHA256SUMS.txt 下载失败：$sums_url"
    return 1
  fi
  EXPECTED_SHA256=$(awk -v f="$PKG_BASENAME" '$2 == f || $2 == "*" f {print $1; exit}' "$TMP_SUMS") || return 1
  if ! [[ "$EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
    err "SHA256SUMS.txt 中未找到 $PKG_BASENAME 的有效摘要条目"
    return 1
  fi

  if [ -z "${PACKAGE_URL:-}" ] && [ "$SOURCE_PREFERENCE" = gitee ]; then
    if download_with_resume "https://gitee.com/$AUTHORITY_REPO/releases/download/$RESOLVED_TAG/$ASSET_NAME" "$TMP_TGZ" 'Gitee 代码包'; then
      got=$(sha256sum -- "$TMP_TGZ") || return 1
      if [ "${got%% *}" = "$EXPECTED_SHA256" ]; then return 0; fi
    fi
    if [ "$ALLOW_SOURCE_FALLBACK" != 1 ]; then
      err 'Gitee 代码包下载失败或与 GitHub 权威摘要不符，未允许切换包来源'
      return 1
    fi
    warn 'Gitee 代码包下载失败或与 GitHub 权威摘要不符，改从 GitHub 获取代码包'
    rm -f -- "$TMP_TGZ" || return 1
  fi
  download_with_resume "$package_url" "$TMP_TGZ" '代码包' || { err "代码包下载失败：$package_url"; return 1; }
  got=$(sha256sum -- "$TMP_TGZ") || return 1
  [ "${got%% *}" = "$EXPECTED_SHA256" ] || { err '代码包 sha256 校验失败'; return 1; }
}

# 根信任来自固定官方 tag 的 SHA-256；自定义包与离线包都不提供 root 代码。
stage_trusted_helpers() {
  local out="$1" archive="$2" wanted="$3" helper
  shift 3
  if [ -z "$archive" ]; then
    local PACKAGE_URL='' SHA256SUMS_URL='' VERSION="$wanted" SOURCE_PREFERENCE=github
    local STAGING_ROOT="$out" TMP_TGZ="$out/authority.tar.gz" TMP_SUMS="$out/authority.SHA256SUMS.txt"
    local RESOLVED_TAG RELEASE_BASE EXPECTED_SHA256
    download_release && validate_archive_paths || return 1
    archive="$TMP_TGZ"
  fi
  for helper in "$@"; do
    tar -xOzf "$archive" -- "./src/services/$helper" > "$out/$helper" || return 1
    [ -s "$out/$helper" ] && bash -n "$out/$helper" || return 1
  done
  if ! guard_capable "$out/panel-update.sh"; then
    err '该官方发布不带事务启动保护；请选择支持事务更新的已发布版本'
    return 1
  fi
  node_upgrade_disabled "$out/panel-node-upgrade.sh" || { err '官方归档未阻断一键 Node.js 升级'; return 1; }
}

guard_capable() {
  grep -qxF 'readonly MCS_UPDATE_CAPABILITIES=boot-gate-and-public-v1' "$1"
}

node_upgrade_disabled() {
  grep -qxF 'readonly MCS_NODE_CAPABILITIES=upgrade-disabled-v1' "$1"
}

write_panel_guard() {
  local tmp="$1" guard="ExecStartPre=+/bin/bash $UPDATE_SCRIPT --check-start"
  awk -v guard="$guard" '
    $0 == "[Service]" {print; print guard; installed=1; next}
    $0 != guard {print}
    END {if (!installed) exit 1}
  ' "$SYSTEMD_UNIT" > "$tmp"
}

install_text_file() {
  local source="$1" dest="$2" mode="$3" tmp
  tmp=$(mktemp "${dest%/*}/.mcs.XXXXXX") || return 1
  if ! install -o root -g root -m "$mode" -- "$source" "$tmp" || ! mv -fT -- "$tmp" "$dest"; then
    rm -f -- "$tmp"
    return 1
  fi
}

write_panel_sudoers() {
  cat > "$1" <<EOF
mc-commander ALL=(root) NOPASSWD: /usr/bin/systemctl start --no-block mc-commander-removal.service, /usr/bin/systemctl start --no-block mc-commander-removal-keep.service, /usr/bin/systemctl stop mc-commander.service, /usr/bin/systemctl start --no-block mc-commander-update.service, /usr/bin/systemctl start --no-block mc-commander-migrate.service, /usr/bin/systemctl start --no-block mc-commander-node.service
EOF
}

bootstrap_update() (
  local tmp state unit
  exec 9>>"$REMOVAL_LIB_DIR/update.lock" || return 1
  flock -n 9 || { err '面板维护锁不可用'; return 1; }
  if [ -e "$INSTALL_PENDING" ] || [ -e "$REMOVAL_LIB_DIR/update-transaction" ]; then
    err "首装未完成或有待恢复事务；请先完成首装或用受信 helper 执行 --recover"
    return 1
  fi
  tmp=$(mktemp -d "$REMOVAL_LIB_DIR/bootstrap.XXXXXX") || return 1
  trap 'rm -rf -- "$tmp"' EXIT
  stage_trusted_helpers "$tmp" "${1:-}" "${2:-$VERSION}" panel-update.sh panel-node-upgrade.sh || return 1
  write_panel_guard "$tmp/panel.service" || return 1
  write_update_unit "$tmp/$UPDATE_UNIT" || return 1
  write_panel_sudoers "$tmp/sudoers" || return 1
  chmod 0755 "$tmp/panel-update.sh" "$tmp/panel-node-upgrade.sh" || return 1
  for unit in "$UPDATE_UNIT" "$NODE_UPGRADE_UNIT"; do
    state=$(systemctl show -p LoadState -p ActiveState "$unit" 2>/dev/null) || true
    if ! grep -qx 'LoadState=not-found' <<< "$state" && ! grep -qxE 'ActiveState=(inactive|failed)' <<< "$state"; then
      err "无法确认 $unit 已停止"
      return 1
    fi
  done
  mv -fT -- "$tmp/panel-node-upgrade.sh" "$NODE_UPGRADE_SCRIPT" || return 1
  mv -fT -- "$tmp/panel-update.sh" "$UPDATE_SCRIPT" || return 1
  install_text_file "$tmp/$UPDATE_UNIT" "/etc/systemd/system/$UPDATE_UNIT" 0644 || return 1
  install_text_file "$tmp/panel.service" "$SYSTEMD_UNIT" 0644 || return 1
  install_text_file "$tmp/sudoers" /etc/sudoers.d/mc-commander 0440 || return 1
  sync -f -- "$REMOVAL_LIB_DIR" "$SYSTEMD_UNIT" &&
    systemctl daemon-reload &&
    [[ "$(systemctl show -p ExecStartPre --value "$PANEL_UNIT")" = *"$UPDATE_SCRIPT --check-start"* ]] &&
    [[ "$(systemctl show -p ExecStopPost --value "$UPDATE_UNIT")" = *"$UPDATE_SCRIPT --recover-request"* ]]
)

validate_install_dir
if [ "${1:-}" = --uninstall ]; then
  do_uninstall "$@"
  exit $?
fi
prepare_trusted_dir || { err "受信 helper 目录权限不正确"; exit 1; }
exec 8>"$REMOVAL_LIB_DIR/install.lock"
flock -n 8 || { err "已有公开安装器正在执行"; exit 1; }
EXISTING_DIR=""
RESUMING_INSTALL=0
if [ -f "$INSTALL_PENDING" ]; then
  [ "$(< "$INSTALL_PENDING")" = "$MC_COMMANDER_DIR" ] || {
    err "另一目录有未完成的首次安装"; exit 1;
  }
  RESUMING_INSTALL=1
fi
if [ -f "$SYSTEMD_UNIT" ]; then
  # 首装可能在写单元后、daemon-reload 前中断，内存中的 unit 尚不可见。
  EXISTING_DIR=$(systemctl show -p WorkingDirectory --value "$PANEL_UNIT") || EXISTING_DIR=""
  if [ -z "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 1 ] &&
     [ "$(awk -F= '$1 == "WorkingDirectory" {print $2; exit}' "$SYSTEMD_UNIT")" = "$MC_COMMANDER_DIR" ]; then
    systemctl daemon-reload
    EXISTING_DIR=$(systemctl show -p WorkingDirectory --value "$PANEL_UNIT")
  fi
  if [ "$EXISTING_DIR" != "$MC_COMMANDER_DIR" ]; then
    err "系统中的 $PANEL_UNIT 指向 ${EXISTING_DIR:-未知目录}，与本次安装目录不符"
    exit 1
  fi
fi
if [ "${1:-}" = --bootstrap-update ]; then
  [ "$#" -eq 1 ] && [ -n "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 0 ] || {
    err "bootstrap 需要已完成安装的 systemd 面板"; exit 1;
  }
  prepare_trusted_dir && bootstrap_update || { err "更新组件 bootstrap 未完成"; exit 1; }
  log "事务更新组件已就绪；未替换在线面板"
  exit 0
fi
LOCAL_ARCHIVE=""
if [ "${SKIP_DOWNLOAD:-0}" = 1 ]; then
  err '不接受展开的目录；首次安装请用 --install-archive <archive> <sha> <tag>'
  exit 2
fi
if [ "${1:-}" = --install-archive ]; then
  [ "$#" -eq 4 ] && { [ -z "$EXISTING_DIR" ] || [ "$RESUMING_INSTALL" -eq 1 ]; } &&
    [ -z "${PACKAGE_URL:-}${SHA256SUMS_URL:-}" ] && [[ "$3" =~ ^[a-f0-9]{64}$ && "$4" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    err '首次安装归档用法：--install-archive <归档绝对路径> <SHA-256> <vX.Y.Z>；已有面板请用 --apply-archive'
    exit 2
  }
  LOCAL_ARCHIVE="$2" LOCAL_SHA="$3" LOCAL_TAG="$4"
elif [ "$#" -ne 0 ]; then
  err "未知安装选项：$1"; exit 2
fi
RESUME_UNIT=""
if [ "$RESUMING_INSTALL" -eq 1 ]; then
  RESUME_UNIT="$EXISTING_DIR"
  EXISTING_DIR=""
fi
if [ -z "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 0 ] && [ -d "$MC_COMMANDER_DIR" ] &&
   { [ -e "$MC_COMMANDER_DIR/node_modules" ] || [ -L "$MC_COMMANDER_DIR/.env" ] ||
     [ "$(stat -c %u -- "$MC_COMMANDER_DIR")" != 0 ] ||
     (( (8#$(stat -c %a -- "$MC_COMMANDER_DIR") & 022) != 0 )); }; then
  err "无法确认现有面板由 systemd 托管，拒绝替换在线文件"
  exit 1
fi
if ! command -v systemctl &>/dev/null || ! systemctl show -p Version --value >/dev/null; then
  err "公开安装器需要 systemd 托管面板；未改动安装目录"
  exit 1
fi

if [ -z "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 0 ]; then
# 1. 检测系统包管理器
log "检测系统环境..."
if command -v apt-get &>/dev/null; then
  PKG_MANAGER="apt"
elif command -v yum &>/dev/null; then
  PKG_MANAGER="yum"
elif command -v apk &>/dev/null; then
  PKG_MANAGER="apk"
elif command -v dnf &>/dev/null; then
  PKG_MANAGER="dnf"
else
  err "不支持的系统包管理器，请手动安装 Java 17/21/25 和 Node.js 24+ 后重试。"
  exit 1
fi
log "系统包管理器: $PKG_MANAGER"

# 包管理器更新（确保软件包索引是最新的）。失败只警告：已装的包不需要索引，
# 真装不上时随后的 install 会失败并给出更准确的解释；这里中止等于把
# 「源暂时不可达」放大成「装不了」
case "$PKG_MANAGER" in
  apt) apt-get update || warn "软件包索引更新失败，继续尝试安装（已安装的包不受影响）" ;;
  yum) yum makecache || warn "软件包索引更新失败，继续尝试安装" ;;
  dnf) dnf makecache || warn "软件包索引更新失败，继续尝试安装" ;;
  # apk add --no-cache 自带索引，但索引过期时会报 package not found 而不是自动重取
  apk) apk update || warn "软件包索引更新失败，继续尝试安装" ;;
esac
fi

install_pkg() {
  case "$PKG_MANAGER" in
    apt) apt-get install -y "$@" ;;
    yum) yum install -y "$@" ;;
    apk) apk add --no-cache "$@" ;;
    dnf) dnf install -y "$@" ;;
  esac
}

# 带「停滞检测 + 断点续传」的下载：跨境/弱网链路上，连接建立后可能长时间零字节
# （实测本机到 GitHub：ESTAB 但 2.5 分钟无增长，且不会自行失败）。
# --connect-timeout 只约束建连阶段，救不了这种挂起，故必须叠加：
#   --speed-limit/--speed-time  60s 内均速低于 1KB/s 即中止（比 --max-time 精准，不误杀慢但活着的下载）
#   -C -                        保留已下载字节续传，避免每次重试都从 0 开始
#   --retry-all-errors          让「读中断」也计入重试（默认只重试部分错误）
# 返回非 0 表示耗尽重试仍失败。

# 公网 IP 探测：优先国内服务，其次国外，最后云厂商元数据。
# 全部失败则从本地网卡筛非私有地址，仍无则返回空串。
#
# 只探测一次并复用（写进 .env 的 PUBLIC_IP + 完成横幅共用同一个值）：
# 服务端原本自己再探一遍，且用的源与这里不同 ⇒ 同一台机器两个组件可能给出
# **互相矛盾**的公网 IP（多网卡或出口 NAT 池时必然如此）。
# 写进 .env 后服务端优先读它（mc_server.js 的 PUBLIC_IP 分支），不确定性消失。
get_public_ip() {
  local ip=""
  # 先问云厂商：元数据里的 public-ipv4 是**入站地址**（别人怎么连进来），
  # 而出口探测拿到的是**出站地址**（我从哪个 IP 出去）——NAT 出口池下两者不等，
  # 实测同一台机器出口探测在 4 个 IP 间轮换、全部入站不可达。故权威源必须排在前面。
  ip=$(curl -sf --connect-timeout 2 http://metadata.tencentyun.com/latest/meta-data/public-ipv4 2>/dev/null) || ip=""
  [ -n "$ip" ] && echo "$ip metadata" && return
  ip=$(curl -sf --connect-timeout 2 http://100.100.100.200/latest/meta-data/eipv4 2>/dev/null) || ip=""
  [ -n "$ip" ] && echo "$ip metadata" && return
  # 元数据为空说明这台机器没有弹性公网 IP：下面的出口探测只能给出「我从哪出去」，
  # 那是出站地址，入站通常不可达。故标记为 egress，横幅据此说清而不是当成面板地址。
  ip=$(curl -sf --connect-timeout 3 https://myip.ipip.net 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -1) && echo "$ip egress" && return
  ip=$(curl -sf --connect-timeout 3 https://ip.sb 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -1) && echo "$ip egress" && return
  ip=$(curl -sf --connect-timeout 3 https://ifconfig.me 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -1) && echo "$ip egress" && return
  ip=$(curl -sf --connect-timeout 3 https://icanhazip.com 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+' | head -1) && echo "$ip egress" && return
  ip=$(curl -sf --connect-timeout 3 https://api.ipify.org 2>/dev/null) || ip=""
  [ -n "$ip" ] && echo "$ip egress" && return
  ip=$(curl -sf --connect-timeout 3 https://ident.me 2>/dev/null) || ip=""
  [ -n "$ip" ] && echo "$ip egress" && return
  # 从本地网卡 IP 中筛选：逐个排除私网/保留段，取第一个公网 IP
  # （判据与 is_private_ip 同源，不再内联第二份排除正则）
  local candidate
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    if ! is_private_ip "$candidate"; then
      echo "$candidate nic"
      return
    fi
  done < <(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$')
  echo ""
}

# 是否为私网/保留 IPv4（与服务端 utils/url-guard.js 的 PRIVATE_IPV4_RANGES **逐段对应**）。
#
# 为什么不能各写一份：这里与服务端判的是同一件事（「这个地址能不能发给玩家」），
# 而两侧曾各写一份正则——脚本这份漏了 100.64.0.0/10(CGNAT)、198.18.0.0/15、
# 192.0.0.0/24、192.88.99.0/24 与三段 TEST-NET ⇒ 实测 100.64.0.1 在脚本侧被判为「公网」，
# 写进 .env 后面板按 public 展示，CGNAT 出口下的用户看不到「内网地址」警示。
#
# 段表（两侧必须一致，security.deploy.test.js 有比对守卫）：
#   0/8  10/8  100.64/10  127/8  169.254/16  172.16/12  192.0.0/24
#   192.0.2/24  192.88.99/24  192.168/16  198.18/15  198.51.100/24
#   203.0.113/24  224/3（组播+保留）
PRIVATE_IPV4_RE='^(0\.|10\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.0\.0\.|192\.0\.2\.|192\.88\.99\.|192\.168\.|198\.1[89]\.|198\.51\.100\.|203\.0\.113\.|2(2[4-9]|[3-9][0-9])\.)'
is_private_ip() {
  echo "$1" | grep -qE "$PRIVATE_IPV4_RE"
}

# 2. 安装基础工具（curl、tar、rsync、openssl）
# rsync 为备份功能依赖（目录快照 + --link-dest 硬链接增量，缺失时备份降级失败）
# openssl 为内置 HTTPS 依赖（面板启动时自签 CA 与服务端证书）：多数发行版已预装，
# 缺它时面板仍能起、只是没有 HTTPS，故这里装不上也只告警不中止
if [ -z "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 0 ]; then
for tool in curl tar rsync openssl; do
  if ! command -v "$tool" &>/dev/null; then
    log "安装 $tool..."
    install_pkg_recorded "$tool" || warn "$tool 安装失败，相关功能将不可用"
  fi
done
fi

# 3. 安装多版本 Java（17/21/25）以兼容不同 MC 版本
# Java 17 → MC 1.17 - 1.20.4
# Java 21 → MC 1.20.5 - 1.21.11
# Java 25 → MC 26.1+（新版本格式）
# 1.16.5 及以下需 Java 8（极少用户使用，按需在客户端提示手动安装）
# 部署时由 java-detector.js 按 MC 版本自动选择启动路径

# 检测已安装的 Java 主版本号（无 java 命令时返回 0）
get_installed_java_major() {
  if ! command -v java &>/dev/null; then
    echo 0
    return
  fi
  java -version 2>&1 | head -1 | sed 's/[^0-9.]//g' | cut -d. -f1 | grep -E '^[0-9]+$' || echo 0
}

# 判断指定主版本号是否已存在（在 PATH 或 /usr/lib/jvm 下）
java_major_exists() {
  local want="$1"
  # 优先看 /usr/lib/jvm 下的目录（更可靠，避免 PATH 指向单一版本）
  if ls -d /usr/lib/jvm/java-${want}-* 2>/dev/null | grep -q .; then
    return 0
  fi
  if ls -d /usr/lib/jvm/jdk-${want}* 2>/dev/null | grep -q .; then
    return 0
  fi
  return 1
}

# 配置 Amazon Corretto 仓库（Java 25 在部分发行版官方源不存在）
# 源配置与密钥都记进安装清单：它们落在 /etc 与 /usr/share，卸载时不在安装目录里，
# 不记就永远留在用户机器上（源仍可被 apt/yum 读到，密钥仍被信任）。
setup_corretto_repo() {
  case "$PKG_MANAGER" in
    apt)
      if [ ! -f /usr/share/keyrings/corretto-keyring.gpg ]; then
        log "添加 Amazon Corretto 仓库..."
        # 仓库配置失败不该拖垮整个安装：Java 25 只影响 MC 26.x，面板本身不依赖它
        if ! wget -qO- https://apt.corretto.aws/corretto.key | gpg --dearmor -o /usr/share/keyrings/corretto-keyring.gpg; then
          warn "Corretto 仓库密钥获取失败，跳过 Java 25 安装"
          return 1
        fi
        record_change "repo-file" "/usr/share/keyrings/corretto-keyring.gpg"
        echo "deb [signed-by=/usr/share/keyrings/corretto-keyring.gpg] https://apt.corretto.aws stable main" > /etc/apt/sources.list.d/corretto.list
        record_change "repo-file" "/etc/apt/sources.list.d/corretto.list"
        apt-get update || true
      fi
      ;;
    yum|dnf)
      if [ ! -f /etc/yum.repos.d/corretto.repo ]; then
        log "添加 Amazon Corretto 仓库..."
        curl -fsSL https://yum.corretto.aws/corretto.repo -o /etc/yum.repos.d/corretto.repo
        record_change "repo-file" "/etc/yum.repos.d/corretto.repo"
      fi
      ;;
  esac
}

install_java() {
  local need_17=0 need_21=0 need_25=0
  # 装不上时置 1：缺 Java 25 只影响 MC 26.x，面板照常可用，故不中断安装
  JAVA25_MISSING=0
  java_major_exists 17 || need_17=1
  java_major_exists 21 || need_21=1
  java_major_exists 25 || need_25=1

  # 三版本都已存在，跳过
  if [ "$need_17" -eq 0 ] && [ "$need_21" -eq 0 ] && [ "$need_25" -eq 0 ]; then
    log "Java 17/21/25 均已安装，跳过"
    return
  fi

  case "$PKG_MANAGER" in
    apt)
      # Java 17 / 21 优先使用发行版自带 openjdk
      local pkgs=()
      [ "$need_17" -eq 1 ] && pkgs+=(openjdk-17-jre-headless)
      [ "$need_21" -eq 1 ] && pkgs+=(openjdk-21-jre-headless)
      if [ "${#pkgs[@]}" -gt 0 ]; then
        log "安装 OpenJDK: ${pkgs[*]}"
        install_pkg_recorded "${pkgs[@]}" || warn "OpenJDK 安装失败（部分发行版可能缺少对应版本），将尝试 Amazon Corretto"
      fi
      # Java 25 使用 Amazon Corretto JDK（Corretto 仓库不提供 JRE-headless 变体，
      # 且 PaperMC 官方建议不使用 headless 变体以避免缺少 GUI 依赖）
      if [ "$need_25" -eq 1 ]; then
        if setup_corretto_repo; then
          install_pkg_recorded java-25-amazon-corretto-jdk || JAVA25_MISSING=1
        else
          JAVA25_MISSING=1
        fi
      fi
      ;;
    yum|dnf)
      local pkgs=()
      [ "$need_17" -eq 1 ] && pkgs+=(java-17-openjdk-headless)
      [ "$need_21" -eq 1 ] && pkgs+=(java-21-openjdk-headless)
      if [ "${#pkgs[@]}" -gt 0 ]; then
        log "安装 OpenJDK: ${pkgs[*]}"
        install_pkg_recorded "${pkgs[@]}" || warn "OpenJDK 安装失败，将尝试 Amazon Corretto"
      fi
      if [ "$need_25" -eq 1 ]; then
        if setup_corretto_repo; then
          install_pkg_recorded java-25-amazon-corretto-devel || JAVA25_MISSING=1
        else
          JAVA25_MISSING=1
        fi
      fi
      ;;
    apk)
      # Alpine 官方源已提供 openjdk17/21/25
      local pkgs=()
      [ "$need_17" -eq 1 ] && pkgs+=(openjdk17-jre-headless)
      [ "$need_21" -eq 1 ] && pkgs+=(openjdk21-jre-headless)
      [ "$need_25" -eq 1 ] && pkgs+=(openjdk25-jre-headless)
      if [ "${#pkgs[@]}" -gt 0 ]; then
        log "安装 OpenJDK: ${pkgs[*]}"
        install_pkg_recorded "${pkgs[@]}"
      fi
      ;;
  esac

  if [ "$JAVA25_MISSING" -eq 1 ]; then
    warn "Java 25 未能安装：面板可以正常使用，但 MC 26.x 及更新版本的实例将无法启动"
  fi
  # 打印已安装 Java 列表（便于排查）
  log "已安装 Java 版本："
  for v in 17 21 25; do
    if java_major_exists "$v"; then
      local p=$(ls -d /usr/lib/jvm/java-${v}-* 2>/dev/null | head -1)
      [ -z "$p" ] && p=$(ls -d /usr/lib/jvm/jdk-${v}* 2>/dev/null | head -1)
      log "  Java $v → ${p:-PATH}"
    fi
  done
}
if [ -z "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 0 ]; then
  log "检查并安装 Java 17/21/25（覆盖 MC 1.17+ 所有版本）..."
  install_java
fi

# 4. 安装 Node.js 24+
# 安全策略：不使用第三方 nodesource 的 curl|bash 引导脚本（root 直接执行未校验代码风险高）。
# 优先使用发行版官方源安装；若发行版源版本不足 22，改用 Node.js 官方二进制 tarball，
# 下载前先取官方 SHASUMS256.txt，对包做 sha256 强校验后再解压。
NODE_REQUIRED_MAJOR=24
# 已知安全兜底：解析不到该线最新版时用它，避免回落到一个已知带漏洞的版本
NODE_FALLBACK_VERSION="v24.22.2"

# 版本号大小比较（1 表示 $1 < $2）。用 sort -V 而不是逐段算术：
# 主版本跨线后段数可能不一致，算术比较会在空段上炸。
version_lt() {
  [ "$1" = "$2" ] && return 1
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$1" ]
}

# 取当前 Node 大版本线的最新版：官方 index.json 按版本降序，首条即最新。
# 动态取而不是写死补丁号——写死的版本在下一次安全发布后就成了「新装用户拿到带漏洞的运行时」。
resolve_latest_node() {
  local major idx
  major="$NODE_REQUIRED_MAJOR"
  idx=$(curl -fsSL --max-time "$PROBE_TIMEOUT" "https://nodejs.org/dist/index.json" 2>/dev/null) || return 1
  printf '%s' "$idx" | grep -o "\"version\":\"v${major}\.[0-9]*\.[0-9]*\"" | head -1 |
    sed 's/.*"\(v[^"]*\)".*/\1/'
}

# 从 nodejs.org 下载官方二进制包并做 sha256 校验（发行版源的补丁线常年落后于安全发布，故一律走官方）
install_node_official() {
  local arch
  case "$(uname -m)" in
    x86_64|amd64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *)
      err "不支持的 CPU 架构: $(uname -m)，无法通过官方二进制包安装 Node.js"
      err "请手动安装 Node.js 24+ 后重试"
      exit 1
      ;;
  esac
  if ! command -v sha256sum &>/dev/null; then
    install_pkg_recorded coreutils
  fi
  local base="https://nodejs.org/dist/${NODE_VERSION}"
  local file="node-${NODE_VERSION}-linux-${arch}.tar.xz"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  log "下载 Node.js 官方二进制包 ${NODE_VERSION} (linux-${arch})..."
  # 先取官方校验文件（与包同目录、同通道）
  if ! download_with_resume "$base/SHASUMS256.txt" "$tmp_dir/SHASUMS256.txt" "Node.js 官方校验文件"; then
    err "无法获取 Node.js 官方校验文件（SHASUMS256.txt），已中止安装"
    rm -rf "$tmp_dir"
    exit 1
  fi
  local expected actual
  expected=$(awk -v f="$file" '$2 == f {print $1}' "$tmp_dir/SHASUMS256.txt")
  if [ -z "$expected" ]; then
    err "SHASUMS256.txt 中未找到 ${file} 的校验值，已中止安装"
    rm -rf "$tmp_dir"
    exit 1
  fi
  if ! download_with_resume "$base/$file" "$tmp_dir/$file" "Node.js 二进制包"; then
    err "Node.js 二进制包下载失败，已中止安装"
    rm -rf "$tmp_dir"
    exit 1
  fi
  # 强校验：sha256 必须与官方 SHASUMS256.txt 一致
  actual=$(sha256sum "$tmp_dir/$file" | awk '{print $1}')
  if [ "$actual" != "$expected" ]; then
    err "Node.js 二进制包 sha256 校验失败（预期 $expected，实际 $actual）"
    err "下载文件可能被篡改或损坏，已中止安装"
    rm -rf "$tmp_dir"
    exit 1
  fi
  log "Node.js 二进制包 sha256 校验通过"
  # 解压到 /opt 并建立软链（不污染 /usr/local 原有内容）
  tar -xJf "$tmp_dir/$file" -C /opt
  # 链接策略：指向 /opt/node-* 的是本脚本建的，升级时直接改指向；
  # 其他来源（用户自装、发行版包）一律不覆盖——那会改坏他的环境，且卸载时无从判断该不该删。
  local target="/opt/node-${NODE_VERSION}-linux-${arch}/bin"
  for bin in node npm npx; do
    link="/usr/local/bin/$bin"
    if [ -L "$link" ]; then
      case "$(readlink -f "$link" 2>/dev/null)" in
        /opt/node-v*/bin/*)
          ln -sfn "$target/$bin" "$link"
          ;;
        *)
          warn "/usr/local/bin/$bin 指向别处（$(readlink -f "$link" 2>/dev/null)），未覆盖"
          warn "如需使用新版 Node：把 $target 放到 PATH 前面，或删掉该链接后重跑"
          ;;
      esac
    elif [ ! -e "$link" ]; then
      ln -sfn "$target/$bin" "$link"
      record_change "node-symlink" "$link"
    else
      warn "/usr/local/bin/$bin 已存在且不是符号链接，未覆盖"
      warn "如需使用新版 Node：把 $target 放到 PATH 前面"
    fi
  done
  hash -r 2>/dev/null || true
  rm -rf "$tmp_dir"
  log "Node.js ${NODE_VERSION} 安装完成: $(node -v)"
}

# 目标版本：默认取 22 线最新，解析不到才用兜底常量。
# 判据是「不低于目标版本」而不是「主版本够大」——后者会放过 22.0.0 这类带已披露漏洞的版本。
if [ -z "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 0 ]; then
NODE_VERSION="${NODE_VERSION:-$(resolve_latest_node)}"
if [ -z "$NODE_VERSION" ]; then
  NODE_VERSION="$NODE_FALLBACK_VERSION"
  warn "无法解析 Node.js ${NODE_REQUIRED_MAJOR} 线最新版，改用兜底版本 $NODE_FALLBACK_VERSION"
fi
fi

# 确保 Node.js 达到目标版本：系统版本落后就装官方二进制包（含 sha256 校验）。
# 不走发行版源：发行版的 nodejs 包常年落后于安全发布，装不上「含修复的补丁版」。
ensure_node() {
  local cur="" cur_major=0 target_major=0
  target_major="${NODE_VERSION#v}"; target_major="${target_major%%.*}"
  if command -v node &>/dev/null; then
    cur=$(node -v)
    cur_major="${cur#v}"; cur_major="${cur_major%%.*}"
    if [ "$cur_major" -gt "$target_major" ]; then
      log "Node.js $cur 高于目标线 $NODE_VERSION，保持原样"
      return 0
    fi
    if [ "$cur_major" -eq "$target_major" ] && ! version_lt "$cur" "$NODE_VERSION"; then
      log "Node.js $cur 不低于 $NODE_VERSION，跳过"
      return 0
    fi
    log "Node.js $cur 低于 $NODE_VERSION，升级（旧补丁线含已披露漏洞）..."
  fi
  install_node_official
  # 重新定位命令：新装版本通常改了软链指向，旧路径不能继续用
  hash -r 2>/dev/null || true
  local final=""
  command -v node &>/dev/null && final=$(node -v)
  if [ -z "$final" ] || version_lt "$final" "$NODE_VERSION"; then
    err "Node.js 升级未生效（当前: ${final:-未安装}，目标: $NODE_VERSION）"
    err "若 /usr/local/bin/node 指向别处，请把它改为 /opt/node-${NODE_VERSION}-linux-*/bin/node 后重跑"
    exit 1
  fi
  log "Node.js 版本检查通过: $(node -v)"
}
if [ -z "$EXISTING_DIR" ] && [ "$RESUMING_INSTALL" -eq 0 ]; then ensure_node; fi

STAGING_ROOT=$(mktemp -d "$REMOVAL_LIB_DIR/install.XXXXXX")
CANDIDATE_DIR="$STAGING_ROOT/candidate"
TMP_TGZ="$STAGING_ROOT/package.tar.gz"
TMP_SUMS="$STAGING_ROOT/SHA256SUMS.txt"
mkdir -- "$CANDIDATE_DIR"
INSTALL_CODE=(src public mc-schemas package.json package-lock.json node_modules .env.example)

snapshot_install_archive() {
  local archive="$1" expected="$2" destination="$3" digest
  [[ "$archive" = /* ]] && [ "$(realpath -e -- "$archive")" = "$archive" ] && [ -f "$archive" ] || {
    err '本地归档必须是规范绝对路径上的普通文件'; return 1;
  }
  # 归档由已打开的描述符确认类型和属主；后续只解包校验过的私有副本。
  node -e '
    const fs = require("node:fs");
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(process.argv[1], O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (stat.uid !== 0 && String(stat.uid) !== process.argv[2])) process.exit(1);
    fs.createReadStream("", { fd }).pipe(process.stdout);
  ' "$archive" "${SUDO_UID:-0}" > "$destination" || { err '归档须是 root 或 sudo 调用者所有的普通文件'; return 1; }
  digest=$(sha256sum -- "$destination") || return 1
  [ "${digest%% *}" = "$expected" ] || { err '本地归档 SHA-256 不一致'; return 1; }
}

OFFICIAL_ARCHIVE=""
if [ -n "$LOCAL_ARCHIVE" ]; then
  snapshot_install_archive "$LOCAL_ARCHIVE" "$LOCAL_SHA" "$TMP_TGZ" || exit 1
  EXPECTED_SHA256="$LOCAL_SHA"
  RESOLVED_TAG="$LOCAL_TAG"
else
  if ! download_release; then
    err '首次安装可使用 --install-archive <archive> <sha> <tag>；已有安装可用受信 helper 的 --apply-archive。'
    exit 1
  fi
  [ -n "${PACKAGE_URL:-}" ] || OFFICIAL_ARCHIVE="$TMP_TGZ"
fi
GZ_MAGIC=$(head -c 2 "$TMP_TGZ" | od -An -tx1 | tr -d ' \n')
[ "$GZ_MAGIC" = 1f8b ] || { err '代码包不是 gzip 归档'; exit 1; }
validate_archive_paths || { err '代码包结构不符合发布白名单'; exit 1; }
tar --no-same-owner --no-same-permissions --no-overwrite-dir -xzf "$TMP_TGZ" -C "$CANDIDATE_DIR"

for must in package.json package-lock.json src/index.js mc-schemas/dist/index.js; do
  [ -f "$CANDIDATE_DIR/$must" ] && [ ! -L "$CANDIDATE_DIR/$must" ] || {
    err "候选代码不完整：缺少 $must"
    exit 1
  }
done
CANDIDATE_VERSION=$(node -e 'const v=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version;if(typeof v!=="string"||!/^\d+\.\d+\.\d+$/.test(v))process.exit(1);process.stdout.write(v)' "$CANDIDATE_DIR/package.json")
[ "$RESOLVED_TAG" = latest ] || [ "$RESOLVED_TAG" = "v$CANDIDATE_VERSION" ] || {
  err "代码包版本 $CANDIDATE_VERSION 与目标 $RESOLVED_TAG 不一致"
  exit 1
}

if [ -n "$EXISTING_DIR" ]; then
  if [ ! -x "$UPDATE_SCRIPT" ] || ! guard_capable "$UPDATE_SCRIPT" ||
     [ ! -x "$NODE_UPGRADE_SCRIPT" ] || ! node_upgrade_disabled "$NODE_UPGRADE_SCRIPT" ||
     ! grep -qF ' --recover-request' "/etc/systemd/system/$UPDATE_UNIT" 2>/dev/null ||
     [[ "$(systemctl show -p ExecStartPre --value "$PANEL_UNIT")" != *"$UPDATE_SCRIPT --check-start"* ]]; then
    bootstrap_update "$OFFICIAL_ARCHIVE" "$VERSION" || { err '更新组件 bootstrap 未完成'; exit 1; }
  fi
  SUDO_UID=0 "$UPDATE_SCRIPT" --apply-archive "$TMP_TGZ" "$EXPECTED_SHA256" "v$CANDIDATE_VERSION"
  exit 0
fi

stage_trusted_helpers "$STAGING_ROOT" "$OFFICIAL_ARCHIVE" "$VERSION" \
  panel-update.sh panel-removal.sh panel-migrate-data.sh panel-node-upgrade.sh || {
  err '无法验证可用的官方 root helper；未写入安装目录'
  exit 1
}
bash "$STAGING_ROOT/panel-update.sh" --public-entries "$CANDIDATE_DIR/public" >/dev/null || {
  err '候选首页或声明的 JavaScript 入口不完整；未写入安装目录'
  exit 1
}

# 初装的候选也不以 root 安装依赖或加载归档中提供的模块。
prepare_install_candidate() {
  local runtime_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  chmod -R u+rwX,go+rX "$CANDIDATE_DIR" && chmod 0777 "$CANDIDATE_DIR" &&
    systemd-run --wait --collect --quiet --pipe \
      -p DynamicUser=yes -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes \
      -p PrivateTmp=yes -p PrivateDevices=yes -p RestrictSUIDSGID=yes -p RestrictNamespaces=yes -p RuntimeMaxSec=450s \
      -p "BindPaths=$CANDIDATE_DIR:/tmp/mcs-candidate" -p WorkingDirectory=/tmp/mcs-candidate \
      /usr/bin/env -i "PATH=$runtime_path" HOME=/tmp /bin/bash -euc '
        # npm 按路径区分两层配置，不能让 userconfig 和 globalconfig 共用同一文件。
        (umask 077; : > /tmp/mcs-user.npmrc; : > /tmp/mcs-global.npmrc)
        npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
          --userconfig=/tmp/mcs-user.npmrc --globalconfig=/tmp/mcs-global.npmrc \
          --registry=https://registry.npmjs.org
        node -e '\''const D=require("better-sqlite3");const db=new D(":memory:");db.exec("create table t(a)");db.prepare("insert into t values(1)").run();if(db.prepare("select a from t").get().a!==1)process.exit(1);db.close()'\''
      ' </dev/null
}
if ! prepare_install_candidate; then
  err "候选 npm 安装或 SQLite 读写失败；未写入安装目录"
  exit 1
fi

if [ -n "$RESUME_UNIT" ]; then
  systemctl stop "$PANEL_UNIT"
  state=$(systemctl show -p ActiveState --value "$PANEL_UNIT")
  pid=$(systemctl show -p MainPID --value "$PANEL_UNIT")
  if [[ "$state" != inactive && "$state" != failed ]] || [ "$pid" != 0 ]; then
    err '不能确认未完成的面板已停止；未替换代码'
    exit 1
  fi
elif pgrep -f -- "$MC_COMMANDER_DIR/src/index.js" >/dev/null 2>&1; then
  err '发现未由 systemd 托管的面板，未替换代码'
  exit 1
fi
# 此标记由 root 保管；首装被中断后可识别并完成自己的安装。
if [ "$RESUMING_INSTALL" -eq 0 ]; then
  printf '%s\n' "$MC_COMMANDER_DIR" > "$STAGING_ROOT/pending"
  mv -T -- "$STAGING_ROOT/pending" "$INSTALL_PENDING"
  sync -f -- "$REMOVAL_LIB_DIR"
fi
mkdir -p "$MC_COMMANDER_DIR"
chown -h root:root -- "$MC_COMMANDER_DIR"
chmod 0755 -- "$MC_COMMANDER_DIR"
if [ -L "$MC_COMMANDER_DIR/.env" ] || [ -L "$MANIFEST" ] || [ -L "$MC_COMMANDER_DIR/var" ]; then
  err '拒绝写入有链接的配置、清单或运行目录'
  exit 1
fi
mkdir -p "$MC_COMMANDER_DIR/var"/{servers,data,backups}
if [ -s "$MANIFEST_STAGING" ]; then cat "$MANIFEST_STAGING" >> "$MANIFEST"; fi
touch "$MANIFEST"
MANIFEST_READY=1
for entry in "${INSTALL_CODE[@]}"; do
  if [ -e "$CANDIDATE_DIR/$entry" ]; then
    rm -rf -- "$MC_COMMANDER_DIR/$entry"
    cp -aT -- "$CANDIDATE_DIR/$entry" "$MC_COMMANDER_DIR/$entry"
  fi
done
cd "$MC_COMMANDER_DIR"
log "探测服务器地址..."
read -r PUBLIC_IP_DETECTED PUBLIC_IP_SOURCE <<<"$(get_public_ip)"
case "$PUBLIC_IP_SOURCE" in
  metadata|nic) ;;
  *) PUBLIC_IP_DETECTED="" ;;
esac

# 9. 生成/读取 .env 配置（API Key 首次部署自动生成，更新时保留原有Key）
# .env 只落 API_KEY_HASH（SHA-256 摘要）；明文既不落盘也不打印，需要时在面板里重新生成
# SETUP_TOKEN：首访设密所有权证明。未作废的令牌留在 .env 里，重跑脚本时读回并
# 再次展示——用户「装完把终端关了 / 没记住」是常态，重跑是他唯一会想到的动作，
# 而 sudo 读 .env 不是低代码用户做得到的事。设密成功即被服务端删除，故重跑不会
# 复活已用过的令牌。
SETUP_TOKEN=""
API_KEY=""
if [ ! -f .env ]; then
  log "首次部署，生成 API Key 和 .env 配置文件..."
  # 32 字节（256 位）CSPRNG：与文档对「自填 Key」的要求同一把尺子，
  # 也避免出现「要求部署方 32 字节、脚本自己发 16 字节」的不一致
  API_KEY=$(openssl rand -hex 32)
  # 一次性令牌：浏览器首访设密时需粘贴（服务端校验 Authorization: SetupToken <token>），
  # 设密成功立即作废（内存清空 + .env 移除，重启后同样失效）
  SETUP_TOKEN=$(openssl rand -hex 32)
  cat > .env <<EOF
API_KEY_HASH=$(printf '%s' "$API_KEY" | sha256sum | awk '{print $1}')
SETUP_TOKEN=$SETUP_TOKEN
# 脚本会开放 25566 并在完成横幅里给出公网访问地址，故显式对外监听：
# 服务端默认 127.0.0.1（仅本机），不写这一行会让「部署完成」的地址打不开
HOST=0.0.0.0
PORT=25566
SERVERS_DIR=./var/servers
DATA_DIR=./var/data
BACKUPS_DIR=./var/backups
LOG_LEVEL=info
RATE_LIMIT_WINDOW=60000
RATE_LIMIT_MAX=100
EOF
  # PUBLIC_IP 单独追加（仅探测成功时）：不确定的公网 IP 不如不写——
  # 写空值会让服务端以为「已显式配置」而短路掉整条探测链
  if [ -n "$PUBLIC_IP_DETECTED" ] && ! is_private_ip "$PUBLIC_IP_DETECTED"; then
    {
      echo "# 服务端展示给玩家的服务器地址用它（见 mc_server.js 的 PUBLIC_IP 分支）。"
      echo "# 云服务器换弹性 IP、或探测值不对时，改这里后重启面板即可。"
      echo "PUBLIC_IP=$PUBLIC_IP_DETECTED"
    } >> .env
  fi
  # 明文不入日志（日志会长期留存）：浏览器走会话鉴权用不到它，
  # 要接自动化工具的人在面板「连接与外观 → 面板连接」重新生成即可
  log "已生成 API Key（浏览器不需要；要接自动化工具时在面板里重新生成）"
  log "已生成一次性 SETUP_TOKEN（首访设密时需粘贴，用后作废）"
else
  log ".env 已存在，保留现有 API_KEY_HASH（不重新生成）..."
  # 令牌行只可能存在于「还没设过密」的机器上：设密成功时服务端会删掉它
  SETUP_TOKEN=$(sed -n 's/^SETUP_TOKEN=//p' .env | head -1)
  if [ -n "$SETUP_TOKEN" ]; then
    log "首访尚未设密，沿用 .env 里的 SETUP_TOKEN（完成横幅会再次展示）"
  fi
  # 补齐新版脚本才有的键：老 .env 缺 HOST 会让面板只监听 127.0.0.1，
  # 用户重装后「看起来装好了」却打不开——比报错更难查。只补缺的键，已有值一律不动。
  ENV_ADDED=""
  env_backfill() {
    local key="$1" value="$2"
    if ! grep -qE "^[[:space:]]*${key}=" .env; then
      printf '%s=%s\n' "$key" "$value" >> .env
      ENV_ADDED="${ENV_ADDED}${key} "
    fi
  }
  env_backfill HOST 0.0.0.0
  env_backfill PORT 25566
  env_backfill SERVERS_DIR ./var/servers
  env_backfill DATA_DIR ./var/data
  env_backfill BACKUPS_DIR ./var/backups
  env_backfill LOG_LEVEL info
  if [ -n "$ENV_ADDED" ]; then
    log "已补齐 .env 缺失的配置项：${ENV_ADDED}"
  fi
fi

# 9.5 开放防火墙端口（默认 25566）
#
# 端口只有一个事实源：.env 里的 PORT。用户改过端口后，就绪检查、防火墙放行、
# 完成横幅的地址都必须跟着变——写死 25566 会让「面板明明起来了」被判成
# 「部署未完成」，用户于是去修一个根本不存在的问题。
SERVER_PORT=$(sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' "$MC_COMMANDER_DIR/.env" 2>/dev/null | head -1)
SERVER_PORT="${SERVER_PORT:-25566}"
# 就绪等待预算（秒）：慢盘/低配机上首次启动可能超过 30 秒
READY_TIMEOUT="${READY_TIMEOUT:-30}"
# 防火墙状态记下来给完成横幅用：ufw 未启用时 `ufw allow` 照样返回 0 并打印
# 「Skipping adding existing rule」，据此说「已开放端口」是假的——端口从来没被拦过。
FIREWALL_STATE="unknown"
log "检查防火墙端口 $SERVER_PORT ..."
if command -v ufw &>/dev/null; then
  if ufw status 2>/dev/null | head -1 | grep -qi 'inactive'; then
    FIREWALL_STATE="ufw-inactive"
  elif ufw allow "$SERVER_PORT"/tcp >/dev/null 2>&1; then
    FIREWALL_STATE="opened-ufw"
    record_change "firewall-ufw" "$SERVER_PORT"
  else
    FIREWALL_STATE="failed"
  fi
elif command -v firewall-cmd &>/dev/null; then
  if firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --permanent --add-port="$SERVER_PORT"/tcp >/dev/null 2>&1
    firewall-cmd --reload >/dev/null 2>&1
    FIREWALL_STATE="opened-firewalld"
    record_change "firewall-firewalld" "$SERVER_PORT"
  else
    FIREWALL_STATE="firewalld-inactive"
  fi
elif command -v iptables &>/dev/null; then
  if iptables -I INPUT -p tcp --dport "$SERVER_PORT" -j ACCEPT >/dev/null 2>&1; then
    FIREWALL_STATE="opened-iptables"
    record_change "firewall-iptables" "$SERVER_PORT"
  else
    FIREWALL_STATE="failed"
  fi
else
  FIREWALL_STATE="none"
fi
# 注意：云服务器（阿里云/腾讯云/华为云等）还需在控制台安全组中手动放行 25566 端口

# 起服务前先确认端口能绑：占着的话 node 会 EADDRINUSE 退出，而 systemd 的
# Restart=always 会让它每 3 秒重试一次，就绪检查空等满 30 秒才报「未就绪」——
# 用户看到的是「面板坏了」，真因是「端口被别的程序占着」，两者处置完全不同。
# 位置选在停掉旧面板之后：升级时面板本就占着这个端口，提前查会把自己判成占用者。
#
# 要等一小段再下结论：旧进程收到 SIGTERM 后最多还要 3 秒才真正退出（它要关 WS 与
# 数据库，兜底定时器就是 3 秒），立刻判会把「正在正常退出」误报成「端口被占」。
check_port_free() {
  local port="$1" waited=0 line pid cmd
  command -v ss &>/dev/null || return 0
  while [ "$waited" -lt "${PORT_FREE_WAIT:-6}" ]; do
    line=$(ss -ltnp "sport = :$port" 2>/dev/null | tail -n +2 | head -1 || true)
    [ -n "$line" ] || return 0
    sleep 1
    waited=$((waited + 1))
  done
  pid=$(printf '%s' "$line" | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1 || true)
  cmd=$(printf '%s' "$line" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -1 || true)
  err "端口 $port 已被占用，面板起不来。"
  err "占用它的进程：${cmd:-未知}（PID ${pid:-未知}）"
  err "处置：先停掉该进程再重跑同一条安装命令。若它是上一版面板的残留，"
  err "用 sudo systemctl stop mc-commander 停掉；其它程序占用则改 .env 里的 PORT 后重跑。"
  return 1
}

# 10. 启动后端服务
log "启动 MC_Commander 后端..."
check_port_free "$SERVER_PORT"

if command -v systemctl &>/dev/null; then
  # 创建专用低权限运行用户（服务以 mc-commander 身份运行而非 root；25566 高位端口无需 root 权限）
  if ! id -u mc-commander &>/dev/null; then
    log "创建专用低权限用户 mc-commander..."
    # --system 创建系统用户；--shell nologin 禁止交互登录
    useradd --system --home-dir "$MC_COMMANDER_DIR" --shell "$(command -v nologin || echo /usr/sbin/nologin)" mc-commander
    record_change "user-created" "mc-commander"
  fi
  cat > "$STAGING_ROOT/$PANEL_UNIT" <<EOF
[Unit]
Description=MC_Commander Server
After=network.target
# 起不来时不要无限重试：默认 10 秒窗口内允许 5 次，而 3 秒间隔下永远够不着这个额度，
# 结果是每 3 秒重试一次、永不进入 failed，用户既看不到「它坏了」也等不到它自己好。
# 收紧到 5 分钟内 5 次，超出即停在 failed 并保留日志供排查。
# 必须留在 [Unit] 段：systemd 只在该段解析这两个键，写进 [Service] 会被当作未知键
# 静默忽略（日志仅一行 Unknown key name），限流形同未设。
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=simple
User=mc-commander
# 生产模式：启用 NODE_ENV 门控行为（严格错误掩码等），避免环境不一致
Environment=NODE_ENV=production
# 只向面板主进程发停止信号，不波及同 cgroup 的 MC 实例——面板停机不停实例，
# 实例由下次启动的 pid 文件接管。默认 control-group
# 会把实例一并 SIGTERM 杀掉，使该语义失效
KillMode=process
WorkingDirectory=$MC_COMMANDER_DIR
ExecStartPre=+/bin/bash $UPDATE_SCRIPT --check-start
ExecStart=$(command -v node) src/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
Alias=mc-commander.service
EOF
  # 彻底删除的执行单元：面板以 mc-commander 低权限运行，删不掉自己，
  # 故预置一个 root 权限、不自启、只能由面板触发的一次性单元。
  # 面板经 sudoers 白名单只允许 start 这一个单元，不能执行任意命令。
  #
  # 下载载荷只提供低权限运行的面板，root 副本从权威入口单独取得。
  install -o root -g root -m 0755 "$STAGING_ROOT/panel-removal.sh" "$REMOVAL_SCRIPT"
  record_change "removal-lib" "$REMOVAL_SCRIPT"
  install -o root -g root -m 0755 "$STAGING_ROOT/panel-update.sh" "$UPDATE_SCRIPT"
  record_change "update-lib" "$UPDATE_SCRIPT"
  install -o root -g root -m 0755 "$STAGING_ROOT/panel-migrate-data.sh" "$MIGRATE_SCRIPT"
  record_change "migrate-lib" "$MIGRATE_SCRIPT"
  install -o root -g root -m 0755 "$STAGING_ROOT/panel-node-upgrade.sh" "$NODE_UPGRADE_SCRIPT"
  record_change "node-upgrade-lib" "$NODE_UPGRADE_SCRIPT"
  cat > /etc/systemd/system/mc-commander-removal.service <<EOF
[Unit]
Description=MC Commander panel removal
After=network.target

[Service]
Type=oneshot
# 以 root 运行：清理要删专用用户与系统单元，低权限做不到。
# 该单元只能由面板经 sudoers 白名单触发，不接受其它调用路径。
User=root
Environment=MC_COMMANDER_DIR=$MC_COMMANDER_DIR
ExecStart=/bin/bash $REMOVAL_SCRIPT --purge
EOF
  record_change "systemd-unit" "/etc/systemd/system/mc-commander-removal.service"

  # 保留数据版本：面板上「保留存档」走这条
  cat > /etc/systemd/system/mc-commander-removal-keep.service <<EOF
[Unit]
Description=MC Commander panel removal (keep data)
After=network.target

[Service]
Type=oneshot
User=root
Environment=MC_COMMANDER_DIR=$MC_COMMANDER_DIR
ExecStart=/bin/bash $REMOVAL_SCRIPT --keep-data
EOF
  record_change "systemd-unit" "/etc/systemd/system/mc-commander-removal-keep.service"

  write_update_unit "/etc/systemd/system/$UPDATE_UNIT"
  record_change "systemd-unit" "/etc/systemd/system/$UPDATE_UNIT"

  # 数据目录迁移单元：固定名、参数从面板侧写好的文件读。
  #
  # 不用模板单元（@）：sudoers 的 command 参数禁止通配符，而模板单元只能靠通配符
  # 授权；实测写通配符会让整份 sudoers 文件被拒载（`wildcards are not allowed in
  # command arguments`），白名单里的停止/删除/更新/迁移一起失效。
  #
  # 参数经文件而非实参传递：实参同样要进 sudoers 白名单，而目标路径由用户输入，
  # 逐字匹配做不到。请求文件落在安装目录顶层（面板可写），由 root 侧脚本读完即删。
  cat > /etc/systemd/system/mc-commander-migrate.service <<EOF
[Unit]
Description=MC Commander data directory migration
After=network.target

[Service]
Type=oneshot
User=root
Environment=MC_COMMANDER_DIR=$MC_COMMANDER_DIR
Environment=MIGRATE_REQUEST=$MC_COMMANDER_DIR/.migrate-request
ExecStart=/bin/bash $MIGRATE_SCRIPT
# 搬 265MB 级目录 + 重启验证：给足 10 分钟
TimeoutStartSec=600
EOF
  record_change "systemd-unit" "/etc/systemd/system/mc-commander-migrate.service"

  # 运行环境升级单元：固定名，参数同样只经环境变量传。
  # 它只在面板自检发现 Node 补丁线落后时由用户点击触发，成功后面板在新版本上重启。
  cat > /etc/systemd/system/mc-commander-node.service <<EOF
[Unit]
Description=MC Commander runtime (Node.js) upgrade
After=network.target

[Service]
Type=oneshot
User=root
Environment=MC_COMMANDER_DIR=$MC_COMMANDER_DIR
ExecStart=/bin/bash $NODE_UPGRADE_SCRIPT
# 下载 30MB 级二进制 + 重启验证：给足 10 分钟
TimeoutStartSec=900
EOF
  record_change "systemd-unit" "/etc/systemd/system/mc-commander-node.service"

  # sudoers 白名单：只放行启动两个删除单元 + 停止面板自身，面板拿不到任何其它 root 能力。
  # 必须带 --no-block：sudoers 按完整参数序列匹配，面板用别的形态调用一律不匹配。
  # stop 必须显式授权：面板以 mc-commander 身份运行，systemctl stop 默认要交互式认证，
  # 面板内点「停用面板」会以退出码 1 失败（Interactive authentication required），
  # 而 API 早已回了成功——用户以为停了，实际还在跑。
  write_panel_sudoers /etc/sudoers.d/mc-commander
  chmod 440 /etc/sudoers.d/mc-commander
  record_change "sudoers" "/etc/sudoers.d/mc-commander"

  # 完整写好单元后才把安装目录交给低权限用户。
  for entry in "${INSTALL_CODE[@]}"; do
    [ ! -e "$MC_COMMANDER_DIR/$entry" ] || chmod -R a-s -- "$MC_COMMANDER_DIR/$entry"
  done
  chmod 600 -- "$MC_COMMANDER_DIR/.env"
  chown -hR -P -- mc-commander:mc-commander "$MC_COMMANDER_DIR"
  install_text_file "$STAGING_ROOT/$PANEL_UNIT" "$SYSTEMD_UNIT" 0644
  record_change "systemd-unit" "$SYSTEMD_UNIT"
  systemctl daemon-reload
  systemctl enable "$PANEL_UNIT"
  bash "$UPDATE_SCRIPT" --start-install
  log "已注册并启动 systemd 服务（专用低权限用户 mc-commander）"
fi

# 判断本次安装的面板是否真的在服务：成功返回 0，并把「端口实际答出的版本」写进 SEEN_VERSION。
# 只判 2xx 会把旧版本面板、或任何占住该端口的进程认成本次安装成功。
wait_until_ready() {
  local body seen deadline proto origin
  SEEN_VERSION=""
  RESPONDED=0
  SERVICE_STATE=""
  INSTALLED_VERSION="$CANDIDATE_VERSION"
  deadline=$((SECONDS + ${READY_TIMEOUT:-30}))
  while [ "$SECONDS" -lt "$deadline" ]; do
    for proto in http https; do
      origin="$proto://localhost:$SERVER_PORT"
      body=$(curl -q -ksf --noproxy '*' --max-time 2 "$origin/health") || continue
      RESPONDED=1
      seen=$(printf '%s' "$body" | node -e '
        try {
          const data=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
          if (data.status !== "ok" || data.data?.status !== "ok" || typeof data.data.version !== "string") process.exit(1);
          process.stdout.write(data.data.version);
        } catch { process.exit(1); }
      ') || continue
      SEEN_VERSION="$seen"
      [ "$seen" = "$INSTALLED_VERSION" ] || continue
      SERVICE_STATE=$(systemctl is-active mc-commander.service 2>/dev/null || true)
      if [ "$SERVICE_STATE" = active ] &&
         bash "$UPDATE_SCRIPT" --probe-public "$CANDIDATE_DIR/public" "$origin" "$STAGING_ROOT/http-body"; then
        return 0
      fi
    done
    sleep 1
  done
  return 1
}

# 11. 等待服务就绪（判据见 wait_until_ready）
log "等待服务启动..."
# 就绪失败必须阻断：继续走下去会打出「部署完成」横幅并退出 0，
# 而服务可能正在崩溃重启——用户会拿着一个打不开的地址去排查面板内部
if ! wait_until_ready; then
  echo ""
  echo "═══════════════════════════════════════════════════"
  echo "  部署未完成：面板没有在 $READY_TIMEOUT 秒内就绪"
  echo "═══════════════════════════════════════════════════"
  echo ""
  if [ "$RESPONDED" -eq 1 ] && [ -n "$SEEN_VERSION" ] && [ "$SEEN_VERSION" != "$INSTALLED_VERSION" ]; then
    echo "端口 $SERVER_PORT 上此刻响应的是 v$SEEN_VERSION，而本次安装的是 v${INSTALLED_VERSION:-未知}。"
    echo "说明该端口被另一个程序占着——通常是之前装过的旧版本面板还在运行。"
  elif [ "$RESPONDED" -eq 1 ] && [ -z "$SEEN_VERSION" ]; then
    echo "端口 $SERVER_PORT 上有程序应答，但读不出版本号，无法确认它就是本次安装的面板。"
  elif [ "$RESPONDED" -eq 1 ]; then
    echo "版本 v$SEEN_VERSION 已响应，但面板服务状态（${SERVICE_STATE:-未知}）或首页/JavaScript 入口校验不通过。"
  else
    echo "端口 $SERVER_PORT 上没有任何程序响应。"
  fi
  echo ""
  if command -v ss &>/dev/null; then
    PORT_LINE=$(ss -ltnp "sport = :$SERVER_PORT" 2>/dev/null | tail -n +2 | head -1 || true)
    if [ -n "$PORT_LINE" ]; then
      OWNER_PID=$(printf '%s' "$PORT_LINE" | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1 || true)
      OWNER_CMD=$(printf '%s' "$PORT_LINE" | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -1 || true)
      echo "占用端口的进程：${OWNER_CMD:-未知}（PID ${OWNER_PID:-未知}）"
    fi
  fi
  if command -v systemctl &>/dev/null; then
    SVC_STATE=$(systemctl is-active mc-commander.service 2>/dev/null || true)
    echo "面板服务状态：${SVC_STATE:-未知}"
  fi
  echo ""
  echo "下一步："
  if command -v systemctl &>/dev/null; then
    echo "  1. 让开端口：停掉上面那个占用的进程。面板服务每 3 秒重试一次，端口腾出来会自己起来"
  else
    echo "  1. 让开端口后手动启动：cd $MC_COMMANDER_DIR && node src/index.js"
  fi
  echo "  2. 排除上述问题后，可以重新运行部署命令。"
  if command -v journalctl &>/dev/null; then
    echo "  3. 需要更多线索时看日志：sudo journalctl -u mc-commander -n 50 --no-pager"
  else
    echo "  3. 需要更多线索时看日志：$MC_COMMANDER_DIR/server.log"
  fi
  # 只交付 SETUP_TOKEN：面板能起来后，API Key 在面板里随时可重新生成
  # （浏览器本来也用不到它），而令牌丢了就只能重跑脚本
  if [ -n "$SETUP_TOKEN" ]; then
    echo ""
    echo "SETUP_TOKEN 已生成，设密时仍需粘贴，请先保存："
    echo "  $SETUP_TOKEN"
  fi
  systemctl stop "$PANEL_UNIT" || warn "无法停止未就绪的面板；请检查单元状态"
  exit 1
fi
sync -f -- "$MC_COMMANDER_DIR" "$SYSTEMD_UNIT"
rm -f -- "$INSTALL_PENDING"
sync -f -- "$REMOVAL_LIB_DIR"
log "服务已就绪（端口 $SERVER_PORT，版本 $SEEN_VERSION）"
log "本次为首次安装，版本 v$SEEN_VERSION"

# 12. 输出部署信息
# 用户在自己电脑的浏览器里打开面板，故 localhost 对他无意义（那指向他自己的电脑）。
# 探测不到公网地址时宁可留空让他去控制台看，也不给一条他必然打不开的链接。
#
# PUBLIC_URL：部署方已知对外地址时（典型是前面挂了反向代理/域名）由他给出，
# 此时脚本探测到的 IP 与真实入口不是一回事，硬拼出来的链接必然打不开。
PANEL_URL=""
if [ -n "${PUBLIC_URL:-}" ]; then
  PANEL_URL="${PUBLIC_URL%/}/"
elif [ -n "${PUBLIC_IP_DETECTED:-}" ] && ! is_private_ip "$PUBLIC_IP_DETECTED"; then
  PANEL_URL="http://$PUBLIC_IP_DETECTED:$SERVER_PORT/"
fi

# 入站可达性：服务在本地能应答，不等于外面连得进来。云主机的安全组默认几乎都
# 不放行自定义端口，而那一层脚本碰不到——用户看到「部署完成」+ 一个打不开的地址，
# 只会怀疑是自己装坏了。
#
# 判据用「从本机连自己的公网 IP」：放行就通、没放行就超时（实测 000 / 5s 超时）。
# 这条在 NAT 型云主机上同样成立——内部访问公网 IP 会被平台绕回本机，故它与
# 外部真实入站同生共死，是唯一不依赖第三方服务的可靠探针。
REACHABLE="unknown"
if [ -n "${PUBLIC_URL:-}" ]; then
  # 用户自己给了对外地址，安全组是否放行只有他知道，脚本不猜
  REACHABLE="skipped"
elif [ -n "$PANEL_URL" ]; then
  if curl -sf -o /dev/null --connect-timeout 5 --max-time 8 "$PANEL_URL" 2>/dev/null; then
    REACHABLE="yes"
  else
    REACHABLE="no"
  fi
fi

echo ""
echo "╔═══════════════════════════════════════════════════╗"
echo "║          MC_Commander  部署完成！                 ║"
echo "╠═══════════════════════════════════════════════════╣"
echo "║                                                   ║"
if [ -n "$PANEL_URL" ]; then
echo "║  ① 在浏览器里打开这个地址                         ║"
# URL 是纯 ASCII，%-51s 按字节补齐与显示宽度一致
printf "║%-51s║\n" "     $PANEL_URL"
else
echo "║  ① 在浏览器里打开面板                             ║"
echo "║     地址是 http://<公网 IP>:$SERVER_PORT/                ║"
echo "║     公网 IP 在云服务器控制台 → 实例列表里看       ║"
echo "║     前面挂了反向代理或域名？重跑时给 PUBLIC_URL   ║"
fi
echo "║                                                   ║"
# 只承诺已经真的起来了的能力：TLS 起不来时服务端会退回纯明文（缺 openssl、
# 证书生成失败等），此时说「已支持加密访问」是空头承诺，用户按它去装证书
# 会装完发现还是 http
if curl -skf -o /dev/null --connect-timeout 3 --max-time 6 "https://localhost:$SERVER_PORT/health" 2>/dev/null; then
echo "║  面板已支持加密访问（https，同一端口）            ║"
echo "║  浏览器会提示证书不受信——这是自签证书的正常现象   ║"
echo "║  进面板后打开「登录与密码 → 传输加密」            ║"
echo "║  按提示装一次根证书，之后每台设备都走 https       ║"
else
echo "║  本机加密访问未能启动，本次只提供 http            ║"
echo "║  面板其余功能不受影响；原因见启动日志             ║"
echo "║  常见原因：系统缺少 openssl 命令                  ║"
fi
echo "║                                                   ║"
if [ -n "$SETUP_TOKEN" ]; then
echo "║  ② 首次进入要设管理员密码                         ║"
echo "║     把下面这串 SETUP_TOKEN 粘到设密页：           ║"
echo "║                                                   ║"
# 令牌不套边框：三击选行会连 ║ 一起复制（实测 70 字符），粘进设密页必然校验失败
echo "    $SETUP_TOKEN"
echo "║                                                   ║"
echo "║  这串没存下来？重新运行同一条安装命令即可再显示   ║"
echo "║                                                   ║"
fi
echo "║  ③ 想接自动化工具？进面板 →「连接与外观」         ║"
echo "║     的「面板连接」里生成 API Key，浏览器用不到它  ║"
echo "║                                                   ║"
if [ "${JAVA25_MISSING:-0}" -eq 1 ]; then
echo "╠═══════════════════════════════════════════════════╣"
echo "║                                                   ║"
echo "║  ⚠ 缺少 Java 25：MC 26.x 及更新版本的实例无法启动 ║"
echo "║    面板其余功能不受影响                           ║"
fi
echo "╠═══════════════════════════════════════════════════╣"
# 按实测的可达性说话，不按「本机防火墙开没开」猜：ufw 没开而安全组拦着时，
# 本机看着「没有拦截」，实际外面连不进来，用户会转而去怀疑面板本身
if [ "$REACHABLE" = "no" ]; then
echo "║  ✗ 从外面还连不进来                               ║"
echo "║    面板本身是好的（本机访问正常），卡在云平台。   ║"
echo "║    去云控制台找到这台机器，把下面的端口放行：     ║"
echo "║      端口 $SERVER_PORT · 协议 TCP · 来源 0.0.0.0/0       ║"
echo "║    腾讯云/阿里云轻量：控制台 →「防火墙」页        ║"
echo "║    ECS/CVM：控制台 →「安全组」→ 入方向 → 添加规则 ║"
echo "║    放行后刷新页面即可，不用重装                   ║"
elif [ "$REACHABLE" = "yes" ]; then
echo "║  ✓ 已确认可以从外网访问                           ║"
echo "║    端口对公网开放，建议只放行你自己的 IP          ║"
case "$FIREWALL_STATE" in
  opened-ufw|opened-firewalld|opened-iptables|ufw-inactive|firewalld-inactive|none) ;;
  *) echo "║    注意：本机防火墙规则可能未生效，留意拦截       ║" ;;
esac
else
case "$FIREWALL_STATE" in
  opened-ufw|opened-firewalld|opened-iptables)
    echo "║  本机防火墙已放行 $SERVER_PORT                           ║"
    echo "║  云服务器还需在控制台安全组放行该端口             ║"
    ;;
  ufw-inactive|firewalld-inactive|none)
    echo "║  本机未启用防火墙                                 ║"
    echo "║  云服务器还需在控制台安全组放行该端口             ║"
    ;;
  *)
    echo "║  ⚠ 端口放行可能未生效，访问不了时检查防火墙       ║"
    ;;
esac
fi
echo "╠═══════════════════════════════════════════════════╣"
echo "║  接下来：进面板 → 部署实例                        ║"
echo "╚═══════════════════════════════════════════════════╝"
echo ""
echo "常用命令："
if command -v systemctl &>/dev/null; then
  echo "  systemctl status  mc-commander    # 查看状态"
  echo "  systemctl restart mc-commander    # 重启服务"
  echo "  systemctl stop    mc-commander    # 停止服务"
  echo "  journalctl -u mc-commander -f     # 查看日志"
  echo "  服务以专用低权限用户 mc-commander 运行（非 root）；如需修改服务配置："
  echo "  sudo systemctl edit mc-commander  # 覆盖配置（如启动参数）"
else
  echo "  cd $MC_COMMANDER_DIR && node src/index.js   # 手动启动"
  echo "  提示：建议以非 root 的专用系统用户运行服务，避免高权限运行"
fi
echo ""
