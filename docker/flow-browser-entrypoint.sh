#!/bin/sh
set -eu

# 隔离 Flow 浏览器容器入口：强制非 root、0700 单账号持久 profile 与跨容器单持有 flock 互斥。
# 常驻 daemon 持续运行同一个原生 Chromium（正常 sandbox、无 CDP），Mac/SSH/VNC 断开不影响它；
# 人工接入只经 Xvnc 的 Unix socket（零 TCP 监听）+ 一次性 VncAuth 口令，由 vnc-attach/vnc-detach 轮换。
# Cookie 等凭据由会话 D-Bus 上的 gnome-keyring（Secret Service）加密；密钥环口令来自卷外宿主机密文件，绝不退回 basic。

export STUDIOWRIGHT_HOME="${STUDIOWRIGHT_HOME:-/var/lib/frame-flow}"
export FLOW_PROFILE="${FLOW_PROFILE:-cloud-1}"
export ULTRA_MEDIA_STATE_DIR="${ULTRA_MEDIA_STATE_DIR:-${STUDIOWRIGHT_HOME}/state}"
export HOME="${HOME:-${STUDIOWRIGHT_HOME}/home}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-${STUDIOWRIGHT_HOME}/xdg/config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-${STUDIOWRIGHT_HOME}/cache}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/flow-browser}"
export DISPLAY="${DISPLAY:-:99}"

PROFILE_DIR="${STUDIOWRIGHT_HOME}/profiles/${FLOW_PROFILE}"
LOCK_FILE="${STUDIOWRIGHT_HOME}/.${FLOW_PROFILE}.container.lock"
VNC_DIR="${FLOW_VNC_DIR:-/run/flow-vnc}"
VNC_SOCKET="${VNC_DIR}/vnc.sock"
VNC_PASS_FILE="${XDG_RUNTIME_DIR}/vnc.passwd"
FLOW_API_SOCKET="${FLOW_BROWSER_API_SOCKET:-/run/frame-flow-api/flow.sock}"
FLOW_API_SOCKET_MODE="${FLOW_BROWSER_API_SOCKET_MODE:-0666}"
FLOW_API_DIR="$(dirname "${FLOW_API_SOCKET}")"
KEYRING_SECRET_FILE="${FLOW_KEYRING_SECRET_FILE:-/run/secrets/flow-keyring}"
DBUS_SOCKET="${XDG_RUNTIME_DIR}/bus"
STOP_TIMEOUT="${FLOW_BROWSER_STOP_TIMEOUT:-15}"
DEFAULT_START_URLS="https://flow.google.com/ https://www.flowmusic.app/"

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
    "${XDG_RUNTIME_DIR}" \
    "${VNC_DIR}"; do
    mkdir -p "${dir}"
    chmod 0700 "${dir}"
  done

  mkdir -p "${FLOW_API_DIR}"
  if ! chmod 0755 "${FLOW_API_DIR}" 2>/dev/null; then
    _api_mode="$(stat -c '%a' "${FLOW_API_DIR}" 2>/dev/null || stat -f '%Lp' "${FLOW_API_DIR}" 2>/dev/null || true)"
    if [ "${_api_mode}" != "755" ] || [ ! -w "${FLOW_API_DIR}" ]; then
      echo "[flow-browser] ${FLOW_API_DIR} must be mode 0755 and writable by uid=$(id -u) (mode=${_api_mode:-unknown}); run 'sudo bash scripts/flow_browser_login.sh init-host'." >&2
      exit 1
    fi
  fi

  # 统一 Chromium 默认下载目录到持久卷 downloads（若旧卷已有目录则原样保留，绝不覆盖用户历史文件）。
  if [ ! -e "${HOME}/Downloads" ] && [ ! -L "${HOME}/Downloads" ]; then
    ln -s "${STUDIOWRIGHT_HOME}/downloads" "${HOME}/Downloads"
  fi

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
  # 在持久卷上对单账号 profile 持非阻塞排他锁，防止两个容器并发破坏 Chromium 锁文件。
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

# 实时检查 profile 是否存在非空常规 Chromium 会话文件（调用时必须保持 globbing 开启，即 set +f）。
has_saved_session() {
  _hss_profile_dir="${1:-${PROFILE_DIR}}"
  for _hss_file in "${_hss_profile_dir}/Default/Sessions"/Session_*; do
    if [ -f "${_hss_file}" ] && [ -s "${_hss_file}" ]; then
      return 0
    fi
  done
  return 1
}

# 若历史未关闭标签导致 Default/Sessions 膨胀超过阈值（默认 2 MiB），启动前仅清除标签快照，
# 绝对不动 Default/Cookies 与 gnome-keyring，避免重启后恢复几十个重度 WebGL/AXTree 标签撑爆内存。
prune_bloated_chromium_sessions() {
  _pbcs_profile_dir="${1:-${PROFILE_DIR}}"
  _pbcs_max_bytes="${FLOW_BROWSER_MAX_SESSION_BYTES:-2097152}"
  case "${_pbcs_max_bytes}" in
    ""|*[!0-9]*) _pbcs_max_bytes=2097152 ;;
  esac
  [ "${_pbcs_max_bytes}" -gt 0 ] || return 0
  _pbcs_dir="${_pbcs_profile_dir}/Default/Sessions"
  [ -d "${_pbcs_dir}" ] || return 0
  _pbcs_total=0
  for _pbcs_file in "${_pbcs_dir}"/Session_* "${_pbcs_dir}"/Tabs_*; do
    if [ -f "${_pbcs_file}" ] && [ ! -L "${_pbcs_file}" ]; then
      _pbcs_size="$(wc -c < "${_pbcs_file}" 2>/dev/null || echo 0)"
      _pbcs_size="${_pbcs_size#"${_pbcs_size%%[! ]*}"}"
      case "${_pbcs_size}" in
        ""|*[!0-9]*) _pbcs_size=0 ;;
      esac
      _pbcs_total=$((_pbcs_total + _pbcs_size))
    fi
  done
  if [ "${_pbcs_total}" -gt "${_pbcs_max_bytes}" ]; then
    rm -f "${_pbcs_dir}"/Session_* "${_pbcs_dir}"/Tabs_* 2>/dev/null || true
    echo "[flow-browser] pruned bloated session snapshot (${_pbcs_total}B > ${_pbcs_max_bytes}B); launching clean default tabs with cookies intact"
  fi
  return 0
}

# 按已存会话、FLOW_BROWSER_START_URLS 显式设置状态及 LAUNCH_COUNT 决策本次 Chromium 位置 URL，设置 LAUNCH_MODE 与 LAUNCH_URLS。
select_chromium_launch_urls() {
  _scl_count="${LAUNCH_COUNT:-0}"
  _scl_has_session=0
  if has_saved_session "${PROFILE_DIR}"; then
    _scl_has_session=1
  fi

  _scl_explicit_set=0
  _scl_explicit_urls=""
  _scl_explicit_trimmed=""
  if [ "${FLOW_BROWSER_START_URLS+set}" = "set" ]; then
    _scl_explicit_set=1
    _scl_explicit_urls="${FLOW_BROWSER_START_URLS}"
    _scl_explicit_trimmed="$(printf '%s' "${_scl_explicit_urls}" | tr -d '[:space:]')"
  fi

  # 场景 3：容器内循环重拉且已有会话时，无论是否设置 FLOW_BROWSER_START_URLS 均纯恢复，禁止重复追加标签。
  if [ "${_scl_count}" -ge 1 ] && [ "${_scl_has_session}" -eq 1 ]; then
    LAUNCH_MODE="restore-session-relaunch"
    LAUNCH_URLS=""
    return 0
  fi

  # 场景 6：显式设为空串或纯空白时纯恢复不传位置 URL（含 LAUNCH_COUNT >= 1 且无已存会话时按显式值）。
  if [ "${_scl_explicit_set}" -eq 1 ] && [ -z "${_scl_explicit_trimmed}" ]; then
    LAUNCH_MODE="restore-session-empty-urls"
    LAUNCH_URLS=""
    return 0
  fi

  # 场景 4 / 5 / 7（显式非空）
  if [ "${_scl_explicit_set}" -eq 1 ]; then
    if [ "${_scl_has_session}" -eq 1 ]; then
      LAUNCH_MODE="restore-session+explicit-urls"
    else
      LAUNCH_MODE="initial-explicit-urls"
    fi
    LAUNCH_URLS="${_scl_explicit_urls}"
    return 0
  fi

  # 场景 2（生产默认 unset + 有已存会话）与场景 1 / 7（生产默认 unset + 无已存会话）
  if [ "${_scl_has_session}" -eq 1 ]; then
    LAUNCH_MODE="restore-session"
    LAUNCH_URLS=""
  else
    LAUNCH_MODE="initial-default-urls"
    LAUNCH_URLS="${DEFAULT_START_URLS}"
  fi
  return 0
}

random_vnc_password() {
  python3 -c 'import secrets; print(secrets.token_urlsafe(9)[:8])'
}

# Xvnc 每次认证都重新读取口令文件；原子替换即可轮换一次性口令。
write_vnc_password() {
  tmp="${VNC_PASS_FILE}.tmp.$$"
  printf '%s\n' "$1" | vncpasswd -f > "${tmp}"
  chmod 0600 "${tmp}"
  mv -f "${tmp}" "${VNC_PASS_FILE}"
}

# 进程存在且不是僵尸（子进程尚未被 wait 回收时 kill -0 仍会成功）；纯 POSIX 读取避免守护循环高频 fork。
process_alive() {
  _pa_status="${2:-/proc/$1/status}"
  [ -r "${_pa_status}" ] || return 1
  while IFS= read -r _pa_line; do
    case "${_pa_line}" in
      State:*)
        _pa_val="${_pa_line#State:}"
        while :; do
          case "${_pa_val}" in
            " "*|"	"*) _pa_val="${_pa_val#?}" ;;
            *) break ;;
          esac
        done
        case "${_pa_val}" in
          ""|Z*) return 1 ;;
          *) return 0 ;;
        esac
        ;;
    esac
  done < "${_pa_status}"
  return 1
}

wait_until() {
  # $1 次数（每次 0.25s），其余为探测命令
  tries="$1"; shift
  i=0
  while [ "${i}" -lt "${tries}" ]; do
    if "$@" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
    i=$((i + 1))
  done
  return 1
}

secret_service_unlocked() {
  # 先向总线查询 org.freedesktop.secrets 是否已由上面带 --unlock 密码的进程注册，避免触发无密码 D-Bus 自动激活。
  owner="$(dbus-send --session --dest=org.freedesktop.DBus --print-reply=literal \
    /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets)" || return 1
  case "${owner}" in
    *true*) ;;
    *) return 1 ;;
  esac
  collection="$(dbus-send --session --print-reply=literal --dest=org.freedesktop.secrets \
    /org/freedesktop/secrets org.freedesktop.Secret.Service.ReadAlias string:default)" || return 1
  collection="$(printf '%s' "${collection}" | tr -d '[:space:]')"
  case "${collection}" in
    /org/freedesktop/secrets/collection/*) ;;
    *) return 1 ;;
  esac
  locked="$(dbus-send --session --print-reply=literal --dest=org.freedesktop.secrets "${collection}" \
    org.freedesktop.DBus.Properties.Get string:org.freedesktop.Secret.Collection string:Locked)" || return 1
  case "${locked}" in
    *false*) SECRET_COLLECTION="${collection}"; return 0 ;;
  esac
  return 1
}

# 周期性裁剪 /tmp 侧车日志（超 16 MiB 时原地保留末尾 1 MiB），避免 tmpfs 长期运行被打满；
# 所有后台日志均以 >>（O_APPEND）打开，原地覆盖写入可保持已有 fd 继续从文件尾追加。
trim_tmp_logs() {
  max_bytes="${FLOW_TMP_LOG_MAX_BYTES:-16777216}"
  keep_bytes="${FLOW_TMP_LOG_KEEP_BYTES:-1048576}"
  for log_file in /tmp/xvnc.log /tmp/openbox.log /tmp/dbus.log /tmp/keyring.log /tmp/flow-api.log; do
    [ -f "${log_file}" ] || continue
    size="$(wc -c < "${log_file}" 2>/dev/null || printf '0')"
    size="$(printf '%s' "${size}" | tr -d '[:space:]')"
    case "${size}" in
      ''|*[!0-9]*) continue ;;
    esac
    if [ "${size}" -gt "${max_bytes}" ]; then
      tmp_trim="${log_file}.trim.$$"
      if tail -c "${keep_bytes}" "${log_file}" > "${tmp_trim}" 2>/dev/null; then
        cat "${tmp_trim}" > "${log_file}" 2>/dev/null || : > "${log_file}"
      else
        : > "${log_file}"
      fi
      rm -f "${tmp_trim}"
    fi
  done
}

STOPPING=0
CHROME_PID=""
XVNC_PID=""
WM_PID=""
DBUS_PID=""
KEYRING_PID=""
API_PID=""

stop_helpers() {
  for pid in "${API_PID}" "${KEYRING_PID}" "${DBUS_PID}" "${WM_PID}" "${XVNC_PID}"; do
    if [ -n "${pid}" ]; then
      kill -TERM "${pid}" 2>/dev/null || true
    fi
  done
  for pid in "${API_PID}" "${KEYRING_PID}" "${DBUS_PID}" "${WM_PID}" "${XVNC_PID}"; do
    if [ -n "${pid}" ]; then
      wait "${pid}" 2>/dev/null || true
    fi
  done
  rm -f "${VNC_PASS_FILE}" "${VNC_SOCKET}" "${FLOW_API_SOCKET}"
}

# 先停止本机 UDS 入口，再向 Chromium 主进程发 SIGHUP（触发上游 chrome::AttemptExit 正常刷盘退出）并等待 NetworkService/StorageService 全部退出；
# 严禁向 Chromium 发 SIGTERM（Linux Chromium 将 SIGTERM 路由到 SessionEnding 快退，跳过未满 30s 周期的 SQLite Cookie 刷盘）。
# 若超时被迫强杀（FORCED_KILL），明确报错并返回非零退出码，绝不伪报优雅退出。
graceful_shutdown() {
  if [ -n "${API_PID}" ]; then
    kill -TERM "${API_PID}" 2>/dev/null || true
    wait "${API_PID}" 2>/dev/null || true
    API_PID=""
  fi
  rm -f "${FLOW_API_SOCKET}"
  close_rc=0
  close_json="$(python3 /opt/frame-flow/scripts/flow_browser_p0.py graceful-close-browser --profile "${FLOW_PROFILE}" --timeout "${STOP_TIMEOUT}" 2>&1)" || close_rc=$?
  if [ -n "${CHROME_PID}" ]; then
    wait "${CHROME_PID}" 2>/dev/null || true
  fi
  if [ "${close_rc}" -eq 0 ]; then
    echo "[flow-browser] chromium exited gracefully via SIGHUP: ${close_json}"
    stop_helpers
    return 0
  fi
  echo "[flow-browser] ERROR chromium required FORCED_KILL or unclean exit (rc=${close_rc}): ${close_json}" >&2
  stop_helpers
  return 1
}

run_daemon() {
  prepare_dirs
  acquire_profile_lock
  BROWSER_BIN="$(resolve_browser_bin)"
  cleanup_stale_chrome_locks

  # 每次常驻启动先清理持久卷旧缓存再重建 0700 目录，避免磁盘膨胀并节省 RAM tmpfs。
  if [ -d "${XDG_CACHE_HOME}" ]; then
    for _cache_entry in "${XDG_CACHE_HOME}"/* "${XDG_CACHE_HOME}"/.[!.]* "${XDG_CACHE_HOME}"/..?*; do
      if [ -e "${_cache_entry}" ] || [ -L "${_cache_entry}" ]; then
        rm -rf -- "${_cache_entry}"
      fi
    done
  fi
  mkdir -p "${XDG_CACHE_HOME}"
  chmod 0700 "${XDG_CACHE_HOME}"

  if [ -d "${KEYRING_SECRET_FILE}" ] || [ ! -f "${KEYRING_SECRET_FILE}" ] || [ ! -r "${KEYRING_SECRET_FILE}" ] || [ ! -s "${KEYRING_SECRET_FILE}" ]; then
    echo "[flow-browser] keyring secret ${KEYRING_SECRET_FILE} is missing, a directory, unreadable or empty; run 'bash scripts/flow_browser_login.sh init-host' first (no basic password store fallback)." >&2
    exit 1
  fi

  trap 'STOPPING=1' TERM INT

  display_num="${DISPLAY#:}"
  display_num="${display_num%%.*}"
  rm -f "/tmp/.X${display_num}-lock" "/tmp/.X11-unix/X${display_num}" "${VNC_SOCKET}"

  for _log_file in /tmp/xvnc.log /tmp/openbox.log /tmp/dbus.log /tmp/keyring.log /tmp/flow-api.log; do
    : > "${_log_file}"
  done

  # 未 attach 时口令为无人知晓的随机值；RFB 只在 Unix socket 上（-rfbport -1 关闭 TCP，X11 -nolisten tcp）。
  # -rfbunixmode 取十进制，384 即 0600。
  write_vnc_password "$(random_vnc_password)"
  setsid Xvnc "${DISPLAY}" \
    -geometry "${FLOW_XVNC_GEOMETRY:-1440x900}" \
    -depth 24 \
    -nolisten tcp \
    -rfbport -1 \
    -rfbunixpath "${VNC_SOCKET}" \
    -rfbunixmode 384 \
    -rfbauth "${VNC_PASS_FILE}" \
    -SecurityTypes VncAuth \
    -AlwaysShared=0 \
    -desktop "frame-flow-browser" >>/tmp/xvnc.log 2>&1 &
  XVNC_PID=$!
  if ! wait_until 40 xdpyinfo -display "${DISPLAY}"; then
    echo "[flow-browser] Xvnc ${DISPLAY} failed to become ready:" >&2
    cat /tmp/xvnc.log >&2 || true
    stop_helpers
    exit 1
  fi

  setsid openbox >>/tmp/openbox.log 2>&1 &
  WM_PID=$!

  setsid dbus-daemon --session --address="unix:path=${DBUS_SOCKET}" --nofork --nopidfile >>/tmp/dbus.log 2>&1 &
  DBUS_PID=$!
  export DBUS_SESSION_BUS_ADDRESS="unix:path=${DBUS_SOCKET}"
  if ! wait_until 40 dbus-send --session --dest=org.freedesktop.DBus --print-reply / org.freedesktop.DBus.GetId; then
    echo "[flow-browser] session D-Bus failed to start:" >&2
    cat /tmp/dbus.log >&2 || true
    stop_helpers
    exit 1
  fi

  # 口令只经 stdin 交给 gnome-keyring：解锁卷内 login 密钥环，首次运行时以该口令新建（加密落盘于 ${HOME}/.local/share/keyrings）。
  tr -d '\r\n' < "${KEYRING_SECRET_FILE}" | setsid gnome-keyring-daemon --foreground --unlock --components=secrets >>/tmp/keyring.log 2>&1 &
  KEYRING_PID=$!
  SECRET_COLLECTION=""
  if ! wait_until 60 secret_service_unlocked; then
    echo "[flow-browser] Secret Service (gnome-keyring) is not unlocked; refusing to launch Chromium." >&2
    cat /tmp/keyring.log >&2 || true
    stop_helpers
    exit 1
  fi
  echo "[flow-browser] secret service ready collection=${SECRET_COLLECTION} locked=false"

  export GTK_MODULES="gail:atk-bridge"
  export GNOME_ACCESSIBILITY="1"
  export NO_AT_BRIDGE="0"

  # 以单一包模块路径加载本机受限 UDS HTTP/JSON 服务（0 TCP 端口，共享 scripts.flow_browser_contract 避免类身份分裂）。
  PYTHONPATH=/opt/frame-flow:/opt/frame-flow/scripts setsid python3 -c 'import sys; from scripts import flow_browser_api; raise SystemExit(flow_browser_api.main(sys.argv[1:]))' \
    serve \
    --socket "${FLOW_API_SOCKET}" \
    --socket-mode "${FLOW_API_SOCKET_MODE}" \
    --state-dir "${ULTRA_MEDIA_STATE_DIR}" \
    --profile "${FLOW_PROFILE}" >>/tmp/flow-api.log 2>&1 &
  API_PID=$!
  if ! wait_until 40 test -S "${FLOW_API_SOCKET}"; then
    echo "[flow-browser] UDS API server failed to bind ${FLOW_API_SOCKET}:" >&2
    cat /tmp/flow-api.log >&2 || true
    stop_helpers
    exit 1
  fi

  echo "[flow-browser] daemon ready uid=$(id -u) profile=${FLOW_PROFILE} browser=${BROWSER_BIN} display=${DISPLAY} vnc_socket=${VNC_SOCKET} api_socket=${FLOW_API_SOCKET} (0 TCP listeners)"

  LAUNCH_COUNT=0
  # 同一 Chromium 常驻；只有窗口被关闭或异常退出时才在 3 秒后重新拉起，容器停止时优雅退出。
  while [ "${STOPPING}" -eq 0 ]; do
    for pid in "${XVNC_PID}" "${DBUS_PID}" "${KEYRING_PID}" "${API_PID}"; do
      if ! process_alive "${pid}"; then
        echo "[flow-browser] helper pid=${pid} exited; stopping container for restart" >&2
        graceful_shutdown
        exit 1
      fi
    done
    cleanup_stale_chrome_locks
    prune_bloated_chromium_sessions "${PROFILE_DIR}"
    LAUNCH_MODE=""
    LAUNCH_URLS=""
    select_chromium_launch_urls
    set -- \
      "--user-data-dir=${PROFILE_DIR}" \
      --no-first-run \
      --no-default-browser-check \
      --password-store=gnome-libsecret \
      --restore-last-session \
      --force-renderer-accessibility \
      --renderer-process-limit=4 \
      --disk-cache-size=33554432 \
      --media-cache-size=16777216 \
      --disable-extensions \
      --disable-background-networking \
      --disable-component-update \
      --disable-sync \
      --metrics-recording-only \
      --no-pings
    if [ -n "${LAUNCH_URLS}" ]; then
      set -f
      # shellcheck disable=SC2086
      set -- "$@" ${LAUNCH_URLS}
      set +f
    fi
    setsid "${BROWSER_BIN}" "$@" &
    CHROME_PID=$!
    echo "[flow-browser] chromium started pid=${CHROME_PID} mode=${LAUNCH_MODE} launch_count=${LAUNCH_COUNT}"
    LAUNCH_COUNT=$((LAUNCH_COUNT + 1))
    LOG_TRIM_TICK=0
    trim_tmp_logs
    while [ "${STOPPING}" -eq 0 ] && process_alive "${CHROME_PID}"; do
      for pid in "${XVNC_PID}" "${DBUS_PID}" "${KEYRING_PID}" "${API_PID}"; do
        if ! process_alive "${pid}"; then
          echo "[flow-browser] helper pid=${pid} exited while chromium running; stopping container" >&2
          graceful_shutdown
          exit 1
        fi
      done
      LOG_TRIM_TICK=$(( (LOG_TRIM_TICK + 1) % 30 ))
      if [ "${LOG_TRIM_TICK}" -eq 0 ]; then
        trim_tmp_logs
      fi
      sleep 2 &
      SLEEP_PID=$!
      wait "${SLEEP_PID}" 2>/dev/null || true
    done
    if [ "${STOPPING}" -eq 0 ]; then
      wait "${CHROME_PID}" 2>/dev/null || true
      echo "[flow-browser] chromium pid=${CHROME_PID} exited; relaunching in 3s"
      CHROME_PID=""
      sleep 3
    fi
  done
  graceful_shutdown || exit 1
  exit 0
}

run_vnc_attach() {
  if [ ! -S "${VNC_SOCKET}" ]; then
    echo "[flow-browser] VNC unix socket ${VNC_SOCKET} is not ready; is the daemon running?" >&2
    exit 1
  fi
  pass="$(random_vnc_password)"
  write_vnc_password "${pass}"
  echo "FLOW_VNC_ONE_TIME_PASSWORD=${pass}"
}

run_vnc_detach() {
  write_vnc_password "$(random_vnc_password)"
  # 断开当前已认证的查看器；daemon 与 Chromium 不受影响。
  vncconfig -display "${DISPLAY}" -disconnect
  echo "[flow-browser] VNC detached: password rotated to an unknown value and viewers disconnected"
}

main() {
  if [ "$(id -u)" -eq 0 ]; then
    echo "[flow-browser] refusing to run as root (expected UID 1002)" >&2
    exit 1
  fi

  umask 077

  MODE="${1:-daemon}"
  case "${MODE}" in
    daemon) run_daemon ;;
    vnc-attach) run_vnc_attach ;;
    vnc-detach) run_vnc_detach ;;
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
}

if [ "${FLOW_BROWSER_SOURCE_ONLY:-0}" != "1" ]; then
  main "$@"
fi
