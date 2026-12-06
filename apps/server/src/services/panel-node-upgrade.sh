#!/usr/bin/env bash
readonly MCS_NODE_CAPABILITIES=upgrade-disabled-v1

printf '%s\n' '[panel-node] 一键 Node.js 升级已停用：尚未在 systemd 下验证面板依赖的低权限探测与回退。请通过原安装渠道升级 Node.js。' >&2
exit 1
