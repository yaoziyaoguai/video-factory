#!/usr/bin/env bash
set -euo pipefail

# 私有 SSH 环回可视登录与失效恢复入口（无公网暴露、无公共 CDP、无绕地区代理、保留 Chromium 正常 sandbox）。
# 用法（在客户端先建 SSH 隧道，再在服务器运行本脚本）：
#   1) 本地电脑：ssh -L 127.0.0.1:5901:127.0.0.1:5901 <user>@<server>
#   2) 服务器内：bash scripts/flow_browser_login.sh
#   3) 本地电脑：macOS 执行 `open vnc://127.0.0.1:5901`（或任意 VNC 客户端连 127.0.0.1:5901），输入屏幕打印的一次性口令。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

FLOW_BROWSER_IMAGE="${FLOW_BROWSER_IMAGE:-frame-flow-browser:p0}"
FLOW_BROWSER_CONTAINER="${FLOW_BROWSER_CONTAINER:-frame_flow_browser}"
FLOW_PROFILE_VOLUME="${FLOW_PROFILE_VOLUME:-frame_flow_browser_profile}"
FLOW_PROFILE="${FLOW_PROFILE:-cloud-1}"
FLOW_BROWSER_CHANNEL="${FLOW_BROWSER_CHANNEL:-chromium}"
FLOW_VNC_BIND_PORT="${FLOW_VNC_BIND_PORT:-5901}"
FLOW_SECCOMP_PROFILE="${FLOW_SECCOMP_PROFILE:-${REPO_ROOT}/docker/flow-browser-seccomp.json}"

case "${FLOW_VNC_BIND_PORT}" in
  ''|*[!0-9]*)
    echo "[flow-login] FLOW_VNC_BIND_PORT must be numeric (got: ${FLOW_VNC_BIND_PORT})" >&2
    exit 2
    ;;
esac

if ! command -v docker >/dev/null 2>&1; then
  echo "[flow-login] docker CLI not found on host." >&2
  exit 1
fi

DAEMON_WAS_RUNNING="0"
cleanup() {
  if [ "${DAEMON_WAS_RUNNING}" = "1" ]; then
    docker start "${FLOW_BROWSER_CONTAINER}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

# 先优雅停止常态容器以释放 cloud-1 profile 的单持有排他锁，杜绝双容器同时触碰同一账号 profile。
if [ "$(docker inspect -f '{{.State.Running}}' "${FLOW_BROWSER_CONTAINER}" 2>/dev/null || echo false)" = "true" ]; then
  DAEMON_WAS_RUNNING="1"
  echo "[flow-login] stopping ${FLOW_BROWSER_CONTAINER} before starting private login container..."
  docker stop --time 15 "${FLOW_BROWSER_CONTAINER}" >/dev/null
fi

if [ ! -f "${FLOW_SECCOMP_PROFILE}" ]; then
  echo "[flow-login] seccomp profile not found: ${FLOW_SECCOMP_PROFILE}" >&2
  exit 2
fi

echo "[flow-login] binding loopback-only 127.0.0.1:${FLOW_VNC_BIND_PORT} (never 0.0.0.0)."
echo "[flow-login] on your laptop, ensure SSH tunnel is active: ssh -L 127.0.0.1:${FLOW_VNC_BIND_PORT}:127.0.0.1:${FLOW_VNC_BIND_PORT} <user>@<server>"
echo "[flow-login] then connect via macOS Screen Sharing: open vnc://127.0.0.1:${FLOW_VNC_BIND_PORT}"

docker run --rm --init \
  --user "1002:1002" \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --security-opt "seccomp=${FLOW_SECCOMP_PROFILE}" \
  --ipc=private \
  --shm-size=512m \
  --memory=1536m \
  --cpus=1.5 \
  --pids-limit=512 \
  --tmpfs /tmp:rw,nosuid,nodev,size=256m,mode=1777 \
  --tmpfs /run/flow-browser:rw,nosuid,nodev,size=64m,mode=0700,uid=1002,gid=1002 \
  --mount "type=volume,src=${FLOW_PROFILE_VOLUME},dst=/var/lib/frame-flow" \
  -p "127.0.0.1:${FLOW_VNC_BIND_PORT}:5900" \
  -e "FLOW_PROFILE=${FLOW_PROFILE}" \
  -e "FLOW_BROWSER_CHANNEL=${FLOW_BROWSER_CHANNEL}" \
  "${FLOW_BROWSER_IMAGE}" \
  login "$@"
