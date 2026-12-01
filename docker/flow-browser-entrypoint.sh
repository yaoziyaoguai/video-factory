#!/bin/sh
set -eu

# 隔离 Flow 浏览器容器入口：强制非 root、0700 单账号持久 profile 与跨容器单持有 flock 互斥。
# 绝不启用公共 CDP、公网 VNC 或绕地区代理；保留浏览器正常 sandbox（不静默追加 --no-sandbox）。
if [ "$(id -u)" -eq 0 ]; then
  echo "[flow-browser] refusing to run as root (expected UID 1002)" >&2
  exit 1
fi

umask 077

export STUDIOWRIGHT_HOME="${STUDIOWRIGHT_HOME:-/var/lib/frame-flow}"
export FLOW_PROFILE="${FLOW_PROFILE:-cloud-1}"
export ULTRA_MEDIA_STATE_DIR="${ULTRA_MEDIA_STATE_DIR:-${STUDIOWRIGHT_HOME}/state}"
export HOME="${HOME:-${STUDIOWRIGHT_HOME}/home}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-${STUDIOWRIGHT_HOME}/xdg/config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-/tmp/flow-browser-cache}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/flow-browser}"

PROFILE_DIR="${STUDIOWRIGHT_HOME}/profiles/${FLOW_PROFILE}"
LOCK_FILE="${STUDIOWRIGHT_HOME}/.${FLOW_PROFILE}.container.lock"

prepare_dirs() {
  for dir in \
    "${STUDIOWRIGHT_HOME}" \
    "${STUDIOWRIGHT_HOME}/profiles" \
    "${PROFILE_DIR}" \
    "${STUDIOWRIGHT_HOME}/downloads" \
    "${ULTRA_MEDIA_STATE_DIR}" \
    "${HOME}" \
    "${STUDIOWRIGHT_HOME}/xdg" \
    "${XDG_CONFIG_HOME}" \
    "${XDG_CACHE_HOME}" \
    "${XDG_RUNTIME_DIR}"; do
    mkdir -p "${dir}"
    chmod 0700 "${dir}"
  done

  # 实证验证 tmpfs 运行时目录对 1002 实际可写，避免 root 属主 tmpfs 静默遮挡镜像层 chown。
  probe_file="${XDG_RUNTIME_DIR}/.write-check.$$"
  : > "${probe_file}"
  rm -f "${probe_file}"
}

resolve_browser_bin() {
  if [ -n "${FLOW_BROWSER_BIN:-}" ]; then
    if [ -x "${FLOW_BROWSER_BIN}" ]; then
      printf '%s\n' "${FLOW_BROWSER_BIN}"
      return 0
    fi
    echo "[flow-browser] FLOW_BROWSER_BIN is not executable: ${FLOW_BROWSER_BIN}" >&2
    return 1
  fi

  case "${FLOW_BROWSER_CHANNEL:-chromium}" in
    chrome) candidates="google-chrome-stable google-chrome" ;;
    chromium) candidates="chromium chromium-browser google-chrome-stable google-chrome" ;;
    *)
      echo "[flow-browser] unsupported FLOW_BROWSER_CHANNEL: ${FLOW_BROWSER_CHANNEL}" >&2
      return 1
      ;;
  esac

  for name in ${candidates}; do
    found="$(command -v "${name}" 2>/dev/null || true)"
    if [ -n "${found}" ] && [ -x "${found}" ]; then
      printf '%s\n' "${found}"
      return 0
    fi
  done
  echo "[flow-browser] no supported browser found for channel=${FLOW_BROWSER_CHANNEL:-chromium}" >&2
  return 1
}

acquire_profile_lock() {
  # 在持久卷上对单账号 profile 持非阻塞排他锁，防止登录容器与常态容器并发破坏 Chromium 锁文件。
  exec 9>"${LOCK_FILE}"
  chmod 0600 "${LOCK_FILE}"
  if ! flock -n 9; then
    echo "[flow-browser] profile '${FLOW_PROFILE}' is locked by another running container (${LOCK_FILE}); stop it first." >&2
    exit 1
  fi
}

cleanup_stale_chrome_locks() {
  if pgrep -f -- "user-data-dir=${PROFILE_DIR}" >/dev/null 2>&1; then
    return 0
  fi
  rm -f \
    "${PROFILE_DIR}/SingletonLock" \
    "${PROFILE_DIR}/SingletonSocket" \
    "${PROFILE_DIR}/SingletonCookie"
}

run_daemon() {
  prepare_dirs
  acquire_profile_lock
  BROWSER_BIN="$(resolve_browser_bin)"
  cleanup_stale_chrome_locks

  export DISPLAY="${DISPLAY:-:99}"
  display_num="${DISPLAY#:}"
  display_num="${display_num%%.*}"
  rm -f "/tmp/.X${display_num}-lock" "/tmp/.X11-unix/X${display_num}"

  # 常态容器不启 VNC、不监听任何 TCP 端口，仅保留本地 Unix Xvfb 供离线健康检查与按需操作。
  Xvfb "${DISPLAY}" -screen 0 "${FLOW_XVFB_SCREEN:-1440x900x24}" -nolisten tcp -noreset &
  XVFB_PID=$!
  trap 'kill "${XVFB_PID}" 2>/dev/null || true; wait "${XVFB_PID}" 2>/dev/null || true' TERM INT EXIT

  i=0
  while [ "${i}" -lt 40 ]; do
    if xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
      break
    fi
    if ! kill -0 "${XVFB_PID}" 2>/dev/null; then
      echo "[flow-browser] Xvfb exited prematurely" >&2
      exit 1
    fi
    sleep 0.25
    i=$((i + 1))
  done
  if ! xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
    echo "[flow-browser] Xvfb ${DISPLAY} failed to become ready" >&2
    exit 1
  fi

  echo "[flow-browser] daemon ready uid=$(id -u) profile=${FLOW_PROFILE} browser=${BROWSER_BIN} display=${DISPLAY} (0 TCP listeners)"
  wait "${XVFB_PID}"
}

run_login() {
  prepare_dirs
  acquire_profile_lock
  BROWSER_BIN="$(resolve_browser_bin)"
  cleanup_stale_chrome_locks

  export DISPLAY=":99"
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

  # 生成一次性随机 VNC 会话口令（0600 存放于私有 tmpfs，不落盘持久卷）；宿主机仅绑定 127.0.0.1 经 SSH -L 接入。
  VNC_PASS_FILE="${XDG_RUNTIME_DIR}/vnc.passwd"
  VNC_RAW_PASS="$(python3 -c 'import secrets; print(secrets.token_urlsafe(9)[:8])')"
  printf '%s\n' "${VNC_RAW_PASS}" | vncpasswd -f > "${VNC_PASS_FILE}"
  chmod 0600 "${VNC_PASS_FILE}"

  # X11 强制 -nolisten tcp；仅开 5900 RFB 并强制 VncAuth（由宿主机 -p 127.0.0.1:5901:5900 限环回 + SSH 隧道保护）。
  Xvnc "${DISPLAY}" \
    -geometry "${FLOW_LOGIN_GEOMETRY:-1440x900}" \
    -depth 24 \
    -nolisten tcp \
    -rfbport 5900 \
    -rfbauth "${VNC_PASS_FILE}" \
    -SecurityTypes VncAuth \
    -AlwaysShared=0 \
    -desktop "frame-flow-private-login" >/tmp/xvnc.log 2>&1 &
  XVNC_PID=$!
  WM_PID=""

  cleanup_login() {
    rm -f "${VNC_PASS_FILE}"
    if [ -n "${WM_PID}" ]; then
      kill "${WM_PID}" 2>/dev/null || true
    fi
    kill "${XVNC_PID}" 2>/dev/null || true
    wait "${XVNC_PID}" 2>/dev/null || true
  }
  trap cleanup_login TERM INT EXIT

  i=0
  while [ "${i}" -lt 40 ]; do
    if xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
      break
    fi
    if ! kill -0 "${XVNC_PID}" 2>/dev/null; then
      echo "[flow-browser] Xvnc failed to start:" >&2
      cat /tmp/xvnc.log >&2 || true
      exit 1
    fi
    sleep 0.25
    i=$((i + 1))
  done
  if ! xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
    echo "[flow-browser] Xvnc display ${DISPLAY} did not become ready" >&2
    exit 1
  fi

  openbox >/dev/null 2>&1 &
  WM_PID=$!

  echo "========================================================================"
  echo "[flow-browser] PRIVATE SSH LOGIN SESSION READY (no public exposure, no CDP)"
  echo "[flow-browser] One-time VNC password: ${VNC_RAW_PASS}"
  echo "[flow-browser] Profile: ${PROFILE_DIR} (mode 0700, single-owner flock held)"
  echo "[flow-browser] Close the Chromium window when login/verification finishes."
  echo "========================================================================"

  shift || true
  if [ "$#" -gt 0 ]; then
    set -- \
      "${BROWSER_BIN}" \
      "--user-data-dir=${PROFILE_DIR}" \
      "--no-first-run" \
      "--no-default-browser-check" \
      "--download-default-directory=${STUDIOWRIGHT_HOME}/downloads" \
      "$@"
  else
    set -- \
      "${BROWSER_BIN}" \
      "--user-data-dir=${PROFILE_DIR}" \
      "--no-first-run" \
      "--no-default-browser-check" \
      "--download-default-directory=${STUDIOWRIGHT_HOME}/downloads" \
      "https://flow.google.com/" \
      "https://www.flowmusic.app/"
  fi

  # 保留原生 Chromium sandbox，不传入 --remote-debugging-port 或自动化标志。
  "$@"
}

MODE="${1:-daemon}"
case "${MODE}" in
  daemon) run_daemon ;;
  login) run_login "$@" ;;
  exec)
    shift
    prepare_dirs
    exec "$@"
    ;;
  *)
    prepare_dirs
    exec "$@"
    ;;
esac
