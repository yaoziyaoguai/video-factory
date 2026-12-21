#!/usr/bin/env bash
# 镜像归档打包与校验导入：
#   bash scripts/frame-image-archive.sh pack <归档路径> <镜像tag1> <tag2> [baseTag]
#   bash scripts/frame-image-archive.sh load <归档路径> <小写64位sha256>
set -Eeuo pipefail

_PACK_TMP=""
trap 'if [[ -n "${_PACK_TMP:-}" ]]; then rm -f -- "$_PACK_TMP"; fi' EXIT

compute_sha256() {
  local out
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(sha256sum -- "$1" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    out="$(shasum -a 256 -- "$1" | awk '{print $1}')"
  else
    echo "[frame-image-archive] missing sha256sum or shasum" >&2
    return 1
  fi
  [[ "$out" =~ ^[0-9a-f]{64}$ ]] || { echo "[frame-image-archive] invalid sha256 output" >&2; return 1; }
  printf '%s\n' "$out"
}

check_path() {
  [[ -n "$1" && "$1" != -* && "$1" != */ && ! -d "$1" ]] || {
    echo "[frame-image-archive] invalid archive path: $1" >&2
    exit 1
  }
}

cmd="${1:-}"
shift || true

case "$cmd" in
  pack)
    [[ $# -ge 3 && $# -le 4 ]] || { echo "Usage: bash scripts/frame-image-archive.sh pack <archive> <tag1> <tag2> [baseTag]" >&2; exit 1; }
    archive="$1"; shift
    check_path "$archive"
    for tag in "$@"; do
      [[ -n "$tag" && "$tag" != -* ]] || { echo "[frame-image-archive] invalid image tag: $tag" >&2; exit 1; }
    done
    dir="$(dirname -- "$archive")"
    mkdir -p -- "$dir"
    # 同目录临时文件 + mv 原子替换，任一端失败即由 EXIT trap 清理，不留半成品。
    _PACK_TMP="$(mktemp "${dir}/.$(basename -- "$archive").tmp.XXXXXX")"
    started="$(date +%s)"
    docker save "$@" | zstd -T2 -3 > "$_PACK_TMP"
    [[ -s "$_PACK_TMP" ]] || { echo "[frame-image-archive] empty archive output" >&2; exit 1; }
    mv -f -- "$_PACK_TMP" "$archive"
    _PACK_TMP=""
    bytes="$(wc -c < "$archive" | tr -d '[:space:]')"
    printf '[frame-image-archive] pack ok: path=%s tags=%d bytes=%s elapsed=%ss\n' \
      "$archive" "$#" "$bytes" "$(( $(date +%s) - started ))"
    ;;
  load)
    [[ $# -eq 2 ]] || { echo "Usage: bash scripts/frame-image-archive.sh load <archive> <64-lower-hex-sha256>" >&2; exit 1; }
    archive="$1"; expected_sha="$2"
    check_path "$archive"
    [[ "$expected_sha" =~ ^[0-9a-f]{64}$ ]] || { echo "[frame-image-archive] invalid sha256: $expected_sha" >&2; exit 1; }
    [[ -f "$archive" && -r "$archive" && -s "$archive" ]] || { echo "[frame-image-archive] archive missing or empty: $archive" >&2; exit 1; }
    started="$(date +%s)"
    actual_sha="$(compute_sha256 "$archive")"
    [[ "$actual_sha" == "$expected_sha" ]] || {
      echo "[frame-image-archive] sha256 mismatch: expected=$expected_sha actual=$actual_sha" >&2
      exit 1
    }
    # 摘要匹配后才解压并导入 Docker，pipefail 保证 zstd 或 docker load 任一失败即阻断。
    zstd -dc < "$archive" | docker load
    bytes="$(wc -c < "$archive" | tr -d '[:space:]')"
    printf '[frame-image-archive] load ok: path=%s sha256=%s bytes=%s elapsed=%ss\n' \
      "$archive" "$actual_sha" "$bytes" "$(( $(date +%s) - started ))"
    ;;
  *)
    echo "Usage: bash scripts/frame-image-archive.sh <pack|load> ..." >&2
    exit 1
    ;;
esac
