#!/usr/bin/env bash
# 仅在 GitHub 官方托管 Linux Runner 根目录可用空间不足 32GiB 时清理既定 3 个预装大目录；
# 可用空间 >= 32GiB 时直接早退省去 ~72s 清理耗时；严禁在本机或生产服务器执行删除。
set -Eeuo pipefail

MIN_FREE_KIB=33554432 # 32 GiB

if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_ENVIRONMENT:-}" != github-hosted || "${RUNNER_OS:-}" != Linux || "$(uname -s)" != Linux ]]; then
  echo "[prepare-frame-runner-disk] skip: non-GitHub-hosted or non-Linux environment" >&2
  exit 0
fi

df_out=""
if df_out="$(df -Pk / 2>&1)"; then
  avail_kib="$(printf '%s\n' "$df_out" | awk 'NR==2 {print $4}')"
else
  avail_kib=""
fi

if [[ "$avail_kib" =~ ^[0-9]+$ ]]; then
  avail_gib="$(( avail_kib / 1048576 ))"
  if (( avail_kib >= MIN_FREE_KIB )); then
    echo "[prepare-frame-runner-disk] root free ${avail_kib} KiB (~${avail_gib} GiB) >= ${MIN_FREE_KIB} KiB (32 GiB); skipping cleanup"
    exit 0
  fi
  echo "[prepare-frame-runner-disk] root free ${avail_kib} KiB (~${avail_gib} GiB) < ${MIN_FREE_KIB} KiB (32 GiB); reclaiming preinstalled runner directories"
else
  echo "[prepare-frame-runner-disk] WARNING: unreadable 'df -Pk /' reading (avail=${avail_kib:-<empty>}); falling back to GitHub-hosted runner cleanup" >&2
  printf '%s\n' "$df_out" >&2
fi

df -h / || true
sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc
df -h / || true
