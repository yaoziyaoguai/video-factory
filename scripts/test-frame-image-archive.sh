#!/usr/bin/env bash
# scripts/frame-image-archive.sh 离线回归测试（临时假 docker + 真实 zstd，不污染工作树）。
set -Eeuo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ARCHIVE_SCRIPT="$SCRIPT_DIR/frame-image-archive.sh"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/frame-image-archive-test.XXXXXX")"
trap 'rm -rf -- "$TMP_ROOT"' EXIT

REAL_ZSTD="$(command -v zstd || true)"
[[ -n "$REAL_ZSTD" ]] || { echo "FAIL: real zstd is required" >&2; exit 1; }

calc_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum -- "$1" | awk '{print $1}'
  else shasum -a 256 -- "$1" | awk '{print $1}'
  fi
}
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }
assert_no_tmp() { [[ "$(find "$1" -maxdepth 1 -name '.*.tmp.*' | wc -l | tr -d '[:space:]')" == "0" ]] || fail "leftover tmp in $1"; }

bash -n "$ARCHIVE_SCRIPT"

# 构造真实 tar 载荷与临时假 docker
mkdir -p "$TMP_ROOT/payload/blobs" "$TMP_ROOT/bin"
printf 'manifest-v1\n' > "$TMP_ROOT/payload/manifest.json"
dd if=/dev/zero of="$TMP_ROOT/payload/blobs/layer.bin" bs=1024 count=64 2>/dev/null
printf 'layer-tail\n' >> "$TMP_ROOT/payload/blobs/layer.bin"
EXPECTED_TAR="$TMP_ROOT/expected.tar"
tar cf "$EXPECTED_TAR" -C "$TMP_ROOT/payload" .

export FAKE_DOCKER_LOG="$TMP_ROOT/docker.log"
export FAKE_DOCKER_TAR="$EXPECTED_TAR"
export FAKE_DOCKER_LOADED="$TMP_ROOT/loaded.tar"
install -m 700 /dev/stdin "$TMP_ROOT/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
case "${1:-}" in
  save) [[ "${FAKE_SAVE_FAIL:-0}" == "1" ]] && { printf 'partial'; exit 42; }; cat "$FAKE_DOCKER_TAR" ;;
  load) [[ "${FAKE_LOAD_FAIL:-0}" == "1" ]] && exit 43; cat > "$FAKE_DOCKER_LOADED" ;;
  *) exit 99 ;;
esac
EOF
TEST_PATH="$TMP_ROOT/bin:$PATH"

# 1) pack (2 tags) + 真实 zstd -T2 -3 + load 正常路径
W1="$TMP_ROOT/w1"; mkdir -p "$W1"; : > "$FAKE_DOCKER_LOG"
out="$(PATH="$TEST_PATH" bash "$ARCHIVE_SCRIPT" pack "$W1/frame-images.tar.zst" video-factory:release-dc0d1c0 frame-creative:release-dc0d1c0)"
[[ -s "$W1/frame-images.tar.zst" && "$out" == *"pack ok:"* && "$out" == *"bytes="* && "$out" == *"elapsed="* ]] || fail "pack 2-tag output"
assert_no_tmp "$W1"
[[ "$(cat "$FAKE_DOCKER_LOG")" == "save video-factory:release-dc0d1c0 frame-creative:release-dc0d1c0" ]] || fail "pack 2-tag docker args"
"$REAL_ZSTD" -t "$W1/frame-images.tar.zst" 2>/dev/null || fail "zstd -t"
"$REAL_ZSTD" -dc < "$W1/frame-images.tar.zst" > "$TMP_ROOT/unpacked.tar"
cmp -s "$EXPECTED_TAR" "$TMP_ROOT/unpacked.tar" || fail "unpacked tar mismatch"

sha="$(calc_sha256 "$W1/frame-images.tar.zst")"
: > "$FAKE_DOCKER_LOG"
lout="$(PATH="$TEST_PATH" bash "$ARCHIVE_SCRIPT" load "$W1/frame-images.tar.zst" "$sha")"
[[ "$lout" == *"load ok:"* && "$lout" == *"sha256=$sha"* && "$lout" == *"bytes="* && "$lout" == *"elapsed="* ]] || fail "load output"
[[ "$(cat "$FAKE_DOCKER_LOG")" == "load" ]] || fail "expected docker load call"
cmp -s "$EXPECTED_TAR" "$FAKE_DOCKER_LOADED" || fail "loaded tar mismatch"

# 2) pack (3 tags 含 baseTag)
W2="$TMP_ROOT/w2"; mkdir -p "$W2"; : > "$FAKE_DOCKER_LOG"
out3="$(PATH="$TEST_PATH" bash "$ARCHIVE_SCRIPT" pack "$W2/frame-images.tar.zst" video-factory:release-dc0d1c0 frame-creative:release-dc0d1c0 frame-base:0123456789abcdef)"
[[ -s "$W2/frame-images.tar.zst" && "$out3" == *"tags=3"* ]] || fail "pack 3-tag"
[[ "$(cat "$FAKE_DOCKER_LOG")" == "save video-factory:release-dc0d1c0 frame-creative:release-dc0d1c0 frame-base:0123456789abcdef" ]] || fail "pack 3-tag args"

# 3) digest 失配 / 大写 / 非法：必须在调用 docker load 前阻断
upper_sha="$(printf '%s' "$sha" | tr 'a-f' 'A-F')"
for bad in "0000000000000000000000000000000000000000000000000000000000000000" "$upper_sha" "bad" "${sha:0:63}"; do
  : > "$FAKE_DOCKER_LOG"
  ! PATH="$TEST_PATH" bash "$ARCHIVE_SCRIPT" load "$W1/frame-images.tar.zst" "$bad" >/dev/null 2>&1 || fail "accepted bad digest: $bad"
  [[ ! -s "$FAKE_DOCKER_LOG" ]] || fail "docker called despite bad digest: $bad"
done

# 4) 坏包与截断包（摘要匹配但 zstd -dc 失败，docker load 返回 0，pipefail 必须阻断）
printf 'not-zstd\n' > "$TMP_ROOT/corrupt.tar.zst"
head -c 24 "$W1/frame-images.tar.zst" > "$TMP_ROOT/trunc.tar.zst"
for broken in "$TMP_ROOT/corrupt.tar.zst" "$TMP_ROOT/trunc.tar.zst"; do
  ! PATH="$TEST_PATH" bash "$ARCHIVE_SCRIPT" load "$broken" "$(calc_sha256 "$broken")" >/dev/null 2>&1 || fail "accepted broken archive: $broken"
done

# 5) 管道两端失败与原子性（docker save 失败 / zstd 失败 / docker load 失败）
W_FAIL="$TMP_ROOT/wfail"; mkdir -p "$W_FAIL"
printf 'keep-old' > "$W_FAIL/existing.tar.zst"
! PATH="$TEST_PATH" FAKE_SAVE_FAIL=1 bash "$ARCHIVE_SCRIPT" pack "$W_FAIL/existing.tar.zst" app:1 creative:1 >/dev/null 2>&1 || fail "pack save fail"
[[ "$(cat "$W_FAIL/existing.tar.zst")" == "keep-old" ]] || fail "existing archive clobbered"
! PATH="$TEST_PATH" FAKE_SAVE_FAIL=1 bash "$ARCHIVE_SCRIPT" pack "$W_FAIL/new.tar.zst" app:1 creative:1 >/dev/null 2>&1 || fail "pack fresh save fail"
[[ ! -e "$W_FAIL/new.tar.zst" ]] || fail "partial archive left"
assert_no_tmp "$W_FAIL"

mkdir -p "$TMP_ROOT/bad-zstd"
install -m 700 /dev/stdin "$TMP_ROOT/bad-zstd/zstd" <<'EOF'
#!/usr/bin/env bash
exit 44
EOF
! PATH="$TMP_ROOT/bad-zstd:$TEST_PATH" bash "$ARCHIVE_SCRIPT" pack "$W_FAIL/zfail.tar.zst" app:1 creative:1 >/dev/null 2>&1 || fail "pack zstd fail"
[[ ! -e "$W_FAIL/zfail.tar.zst" ]] || fail "zstd fail left archive"
assert_no_tmp "$W_FAIL"

! PATH="$TEST_PATH" FAKE_LOAD_FAIL=1 bash "$ARCHIVE_SCRIPT" load "$W1/frame-images.tar.zst" "$sha" >/dev/null 2>&1 || fail "load docker fail"

# 6) sha256sum / shasum 隔离兼容测试
for tool in sha256sum shasum; do
  command -v "$tool" >/dev/null 2>&1 || continue
  iso="$TMP_ROOT/iso-$tool"; mkdir -p "$iso"
  ln -s "$TMP_ROOT/bin/docker" "$iso/docker"
  ln -s "$REAL_ZSTD" "$iso/zstd"
  for bin in env bash cat awk wc tr date dirname basename mkdir mktemp mv rm "$tool"; do
    ln -s "$(command -v "$bin")" "$iso/$bin"
  done
  rm -f "$FAKE_DOCKER_LOADED"
  PATH="$iso" bash "$ARCHIVE_SCRIPT" load "$W1/frame-images.tar.zst" "$sha" >/dev/null
  cmp -s "$EXPECTED_TAR" "$FAKE_DOCKER_LOADED" || fail "$tool-only load mismatch"
done

# 7) 参数与空/缺失归档防护
: > "$TMP_ROOT/empty.tar.zst"
for bad_args in \
  "unknown" \
  "pack $W1/x.tar.zst only-one" \
  "pack $W1/x.tar.zst a b c d" \
  "pack $W1/x.tar.zst -bad b" \
  "load $TMP_ROOT/missing.tar.zst $sha" \
  "load $TMP_ROOT/empty.tar.zst e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"; do
  # shellcheck disable=SC2086
  ! PATH="$TEST_PATH" bash "$ARCHIVE_SCRIPT" $bad_args >/dev/null 2>&1 || fail "accepted bad args: $bad_args"
done

echo "PASS: all frame-image-archive tests passed."
