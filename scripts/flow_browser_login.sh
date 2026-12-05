#!/usr/bin/env bash
set -euo pipefail

# 私有人工接入常驻 Flow 浏览器与宿主机密钥环幂等初始化助手（无公网暴露、无公共 CDP、保留正常 sandbox）。
# 常驻容器一直运行同一个 Chromium；本脚本只做宿主机密钥初始化或 VNC 接入/断开，绝不停止或重启远端 Chromium，也不触碰持久 profile。
# 用法（在服务器上运行）：
#   sudo bash scripts/flow_browser_login.sh init-host   # 安全幂等初始化卷外 keyring.secret（已存在则保留原密钥不覆盖）
#   bash scripts/flow_browser_login.sh attach           # 轮换一次性 VNC 口令，打印本机 15901/15902 SSH Unix socket 转发命令
#   bash scripts/flow_browser_login.sh detach           # 作废一次性口令并断开查看器；远端 Chromium 保持运行

FLOW_BROWSER_CONTAINER="${FLOW_BROWSER_CONTAINER:-frame_flow_browser}"
FLOW_VNC_LOCAL_PORT="${FLOW_VNC_LOCAL_PORT:-15901}"
FLOW_KEYRING_SECRET_FILE="${FLOW_KEYRING_SECRET_FILE:-/etc/frame-flow-browser/keyring.secret}"
FLOW_BROWSER_API_VOLUME="${FLOW_BROWSER_API_VOLUME:-frame_flow_browser_api}"
FLOW_CONTAINER_UID="${FLOW_CONTAINER_UID:-1002}"
FLOW_CONTAINER_GID="${FLOW_CONTAINER_GID:-1002}"

case "${FLOW_VNC_LOCAL_PORT}" in
  ''|*[!0-9]*)
    echo "[flow-login] FLOW_VNC_LOCAL_PORT must be numeric (got: ${FLOW_VNC_LOCAL_PORT})" >&2
    exit 2
    ;;
esac

init_host_secret() {
  if [ -L "${FLOW_KEYRING_SECRET_FILE}" ] || [ -d "${FLOW_KEYRING_SECRET_FILE}" ]; then
    echo "[flow-login] refusing '${FLOW_KEYRING_SECRET_FILE}': target is a directory or symlink (fix manually; never auto-deleting)." >&2
    exit 2
  fi
  if [ -f "${FLOW_KEYRING_SECRET_FILE}" ]; then
    if [ ! -s "${FLOW_KEYRING_SECRET_FILE}" ]; then
      echo "[flow-login] refusing '${FLOW_KEYRING_SECRET_FILE}': existing file is empty (fix manually; never overwriting)." >&2
      exit 2
    fi
    if [ "$(id -u)" -eq 0 ]; then
      chown "${FLOW_CONTAINER_UID}:${FLOW_CONTAINER_GID}" "${FLOW_KEYRING_SECRET_FILE}"
      chmod 0400 "${FLOW_KEYRING_SECRET_FILE}"
    fi
    echo "keyring_secret_status=preserved path=${FLOW_KEYRING_SECRET_FILE}"
    return 0
  fi

  if [ "$(id -u)" -ne 0 ]; then
    echo "[flow-login] creating '${FLOW_KEYRING_SECRET_FILE}' owned by ${FLOW_CONTAINER_UID}:${FLOW_CONTAINER_GID} requires root." >&2
    exit 1
  fi
  if ! command -v openssl >/dev/null 2>&1; then
    echo "[flow-login] openssl is required to generate keyring secret." >&2
    exit 1
  fi

  parent_dir="$(dirname "${FLOW_KEYRING_SECRET_FILE}")"
  install -d -m 0755 "${parent_dir}"
  umask 077
  tmp_file="${parent_dir}/.keyring.secret.tmp.$$"
  trap 'rm -f "${tmp_file}"' EXIT INT TERM
  openssl rand -base64 32 | tr -d '\r\n' > "${tmp_file}"
  printf '\n' >> "${tmp_file}"
  chown "${FLOW_CONTAINER_UID}:${FLOW_CONTAINER_GID}" "${tmp_file}"
  chmod 0400 "${tmp_file}"
  if ln "${tmp_file}" "${FLOW_KEYRING_SECRET_FILE}" 2>/dev/null; then
    rm -f "${tmp_file}"
    trap - EXIT INT TERM
    echo "keyring_secret_status=initialized path=${FLOW_KEYRING_SECRET_FILE}"
    return 0
  fi
  rm -f "${tmp_file}"
  trap - EXIT INT TERM
  if [ -f "${FLOW_KEYRING_SECRET_FILE}" ] && [ -s "${FLOW_KEYRING_SECRET_FILE}" ]; then
    echo "keyring_secret_status=preserved path=${FLOW_KEYRING_SECRET_FILE}"
    return 0
  fi
  echo "[flow-login] failed to atomically initialize '${FLOW_KEYRING_SECRET_FILE}'." >&2
  exit 1
}

ensure_api_volume_ownership() {
  if ! command -v docker >/dev/null 2>&1; then
    return 0
  fi
  local api_mount
  api_mount="$(docker volume inspect -f '{{.Mountpoint}}' "${FLOW_BROWSER_API_VOLUME}" 2>/dev/null || true)"
  if [ -z "${api_mount}" ] || [ ! -d "${api_mount}" ]; then
    return 0
  fi
  if [ "$(id -u)" -eq 0 ]; then
    chown "${FLOW_CONTAINER_UID}:${FLOW_CONTAINER_GID}" "${api_mount}"
    chmod 0755 "${api_mount}"
    echo "api_volume_status=aligned volume=${FLOW_BROWSER_API_VOLUME} owner=${FLOW_CONTAINER_UID}:${FLOW_CONTAINER_GID} mode=0755"
  else
    echo "[flow-login] hint: run as root if Docker volume '${FLOW_BROWSER_API_VOLUME}' (${api_mount}) needs chown ${FLOW_CONTAINER_UID}:${FLOW_CONTAINER_GID} && chmod 0755."
  fi
}

action="${1:-attach}"
case "${action}" in
  init-host)
    init_host_secret
    ensure_api_volume_ownership
    exit 0
    ;;
  https://*|http://*)
    # 兼容旧版双击脚本直接传入官方 Flow URL 的调用方式：只接入常驻窗口，不重启容器。
    action="attach"
    ;;
  attach|detach)
    shift || true
    ;;
  *)
    echo "usage: $0 [init-host|attach|detach]" >&2
    exit 2
    ;;
esac

if ! command -v docker >/dev/null 2>&1; then
  echo "[flow-login] docker CLI not found on host." >&2
  exit 1
fi

if [ "$(docker inspect -f '{{.State.Running}}' "${FLOW_BROWSER_CONTAINER}" 2>/dev/null || echo false)" != "true" ]; then
  echo "[flow-login] ${FLOW_BROWSER_CONTAINER} is not running; initialize host secret and start compose service first." >&2
  exit 1
fi

case "${action}" in
  attach)
    socket_dir="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/run/flow-vnc"}}{{.Source}}{{end}}{{end}}' "${FLOW_BROWSER_CONTAINER}")"
    if [ -z "${socket_dir}" ]; then
      echo "[flow-login] ${FLOW_BROWSER_CONTAINER} has no /run/flow-vnc volume; redeploy with docker/flow-browser.compose.yml." >&2
      exit 1
    fi
    remote_sock="${socket_dir}/vnc.sock"
    password_line="$(docker exec "${FLOW_BROWSER_CONTAINER}" /opt/frame-flow/entrypoint.sh vnc-attach)"
    echo "[flow-login] remote VNC socket: ${remote_sock}"
    echo "[flow-login] one-time VNC password (valid until detach or next attach): ${password_line#FLOW_VNC_ONE_TIME_PASSWORD=}"
    echo "[flow-login] on your Mac (uses 15901, or set FLOW_VNC_LOCAL_PORT=15902 if 15901 is busy):"
    echo "  ssh -N -o ControlMaster=no -o ControlPath=none -o ExitOnForwardFailure=yes -L 127.0.0.1:${FLOW_VNC_LOCAL_PORT}:${remote_sock} <user>@<server>"
    echo "  open vnc://127.0.0.1:${FLOW_VNC_LOCAL_PORT}"
    echo "[flow-login] closing Mac Screen Sharing or SSH leaves the server Chromium running; run '$0 detach' when finished."
    ;;
  detach)
    docker exec "${FLOW_BROWSER_CONTAINER}" /opt/frame-flow/entrypoint.sh vnc-detach
    ;;
esac
