#!/usr/bin/env bash
set -euo pipefail

readonly image=docker.io/library/node:24.23.0-bookworm@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc
readonly asset=mc-commander-server.tar.gz sums=SHA256SUMS.txt
fail() { printf '发布隔离：%s\n' "$*" >&2; exit 1; }

[[ $# -ge 5 ]] || fail '用法：release-sandbox.sh build|smoke 仓库 SHA tag 产物目录 [tar摘要 摘要文件摘要]'
mode="$1" repo="$2" sha="$3" tag="$4" dir="$5"
[[ "$repo" =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]] || fail '不是 GitHub 仓库名'
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fail '源码必须固定到完整提交 SHA'
[[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail '不是稳定版本 tag'

regular() {
  [[ -f "$1" && ! -L "$1" && -s "$1" && "$(stat -c %h -- "$1")" == 1 ]]
}

scratch=$(mktemp -d)
resume_commands=''
resume_logs() {
  if [[ -n "$resume_commands" ]]; then
    printf '\n::%s::\n' "$resume_commands"
    resume_commands=''
  fi
}
cleanup() {
  resume_logs
  rm -rf -- "$scratch"
}
trap cleanup EXIT
umask 077
scratch=$(realpath -e -- "$scratch")

case "$mode" in
  build)
    [[ $# -eq 5 && ! -e "$dir" && ! -L "$dir" ]] || fail '组包需要尚不存在的产物目录'
    shared="$scratch/$asset"
    : > "$shared"
    mount="type=bind,source=$shared,target=/output.tar.gz"
    ;;
  smoke)
    [[ $# -eq 7 && "$6" =~ ^[0-9a-f]{64}$ && "$7" =~ ^[0-9a-f]{64}$ ]] || fail '冒烟要求两项 SHA-256'
    [[ -d "$dir" && ! -L "$dir" ]] || fail '产物目录不存在或为链接'
    if ! regular "$dir/$asset" || ! regular "$dir/$sums"; then
      fail '产物必须是两份独立常规文件'
    fi
    shared="$scratch/input"
    mkdir -- "$shared"
    cp -- "$dir/$asset" "$dir/$sums" "$shared/"
    printf '%s  %s\n' "$6" "$shared/$asset" "$7" "$shared/$sums" | sha256sum --strict -c -
    mount="type=bind,source=$shared,target=/input,readonly"
    ;;
  *) fail '仅支持组包和冒烟' ;;
esac
[[ "$shared" != *[,$'\r\n"']* ]] || fail 'Docker 挂载路径含有无效字符'

IFS= read -r -d '' program <<'CONTAINER' || :
mode="$1" repo="$2" sha="$3" tag="$4"
mkdir -- "$HOME" "$TMPDIR" source
cd source
git init -q
git fetch --no-tags --depth=1 "https://github.com/$repo.git" "$sha"
git checkout -q --detach FETCH_HEAD
[[ "$(git rev-parse --verify HEAD)" == "$sha" ]]

if [[ "$mode" == build ]]; then
  TAG="$tag" node <<'JS'
const fs = require('node:fs');
for (const name of ['server', 'web', 'schemas']) {
  const file = `apps/${name}/package.json`;
  const { version } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (`v${version}` !== process.env.TAG) {
    throw new Error(`${file} 的 version ${version} 与 tag ${process.env.TAG} 不一致`);
  }
}
JS
  npm ci --ignore-scripts --no-audit --no-fund
  stage=$(mktemp -d)
  node tools/deploy/stage-payload.mjs --out "$stage"
  out=/output.tar.gz
  tar -czf "$out" --exclude=node_modules --exclude=var --exclude=.env -C "$stage" .
  paths=$(tar -tzf "$out")
  if grep -E '(^|/)(node_modules|var|\.env|tests|coverage)(/|$)|tsbuildinfo' <<< "$paths"; then
    printf '%s\n' '发布包包含未授权路径。' >&2
    exit 1
  fi
else
  node tools/deploy/release-smoke.mjs /input/mc-commander-server.tar.gz /input/SHA256SUMS.txt "$tag"
fi
CONTAINER

# 容器日志是数据；禁止其中的文本成为 GitHub runner 命令。
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  IFS= read -r resume_commands < /proc/sys/kernel/random/uuid
  printf '::stop-commands::%s\n' "$resume_commands"
fi
# 只传公开源码标识和一个产物挂载；GitHub 凭据、缓存和宿主工作区不进入容器。
uid=$(id -u)
[[ "$uid" != 0 ]] || fail '发布隔离必须由非 root 账号运行'
# Docker 客户端配置可自动注入代理凭据；隔离执行不读取调用者的配置。
mkdir -- "$scratch/docker-config"
docker --config "$scratch/docker-config" run --rm --init --user "$uid:$(id -g)" --read-only --cap-drop ALL \
  --security-opt no-new-privileges --network bridge --pids-limit 512 \
  --tmpfs /work:rw,exec,nosuid,nodev,size=4g,mode=1777 \
  --workdir /work --mount "$mount" \
  --env HOME=/work/home --env TMPDIR=/work/tmp --env NPM_CONFIG_CACHE=/work/npm-cache \
  --env GIT_TERMINAL_PROMPT=0 --env CI=true \
  --entrypoint /bin/bash "$image" --noprofile --norc -euo pipefail -c "$program" release "$mode" "$repo" "$sha" "$tag" 2>&1
resume_logs

if [[ "$mode" == build ]]; then
  regular "$shared" || fail '容器未产出有效的压缩包文件'
  mkdir -- "$dir"
  cp -- "$shared" "$dir/$asset"
fi
