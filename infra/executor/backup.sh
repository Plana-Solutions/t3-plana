#!/usr/bin/env bash
# Upstream supports no online backup: copy /app/data only while Executor is stopped.
set -euo pipefail
: "${EXECUTOR_UNIT:?}" "${DATA_DIR:?}" "${HEALTH_URL:?}" "${AGE_RECIPIENT:?}"
: "${R2_URL:?}" "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"

if ! command -v age >/dev/null || ! command -v zstd >/dev/null; then
  apt-get -o DPkg::Lock::Timeout=300 update -q
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q age zstd
fi

umask 077
stage=/var/lib/executor-backup
mkdir -p "$stage/pending"
exec 9>"$stage/backup.lock"
flock -n 9 || { echo "Another Executor backup is running" >&2; exit 1; }

# Only completed encrypted archives enter pending. An interrupted write stays out of retries.
name="executor-$(date -u +%Y%m%dT%H%M%SZ).tar.zst.age"
archive="$stage/pending/$name"
[[ ! -e "$archive" ]] || { echo "Backup $name already pending" >&2; exit 1; }
scratch="$stage/incomplete"
has_data() {
  mountpoint -q "$DATA_DIR" &&
    find "${DATA_DIR%/}" -path "${DATA_DIR%/}/lost+found" -prune -o -type f -size +0c -print -quit | grep -q .
}
has_data || { echo "Executor volume is missing or empty" >&2; exit 1; }

trap 'systemctl start "$EXECUTOR_UNIT"; rm -f "$scratch"' EXIT
trap 'exit 1' INT TERM
stopped=$(date +%s.%N)
systemctl stop "$EXECUTOR_UNIT"
has_data || { echo "Executor volume became empty after shutdown" >&2; exit 1; }
tar -C "$DATA_DIR" --exclude=./lost+found -cf - . | zstd -q -T0 | age -r "$AGE_RECIPIENT" >"$scratch"
test -s "$scratch"
mv "$scratch" "$archive"
systemctl start "$EXECUTOR_UNIT"
trap - EXIT
echo "Executor was stopped $(awk -v a="$stopped" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }') s"

# A lost PUT response can leave the key locked in R2. Never replace it or discard the
# local ciphertext on a conflict unless the remote object matches byte for byte.
r2() {
  printf 'user = "%s:%s"\n' "$R2_ACCESS_KEY_ID" "$R2_SECRET_ACCESS_KEY" |
    curl -fsS --max-time 900 --aws-sigv4 "aws:amz:auto:s3" -K - "$@"
}
upload() {
  local file=$1 url="$R2_URL/${1##*/}"
  if r2 --retry 3 -H 'If-None-Match: *' --upload-file "$file" -o /dev/null -w '%{http_code}' "$url" | grep -qx 200 ||
      r2 "$url" | cmp -s "$file" -; then
    echo "Verified upload of ${file##*/}"
    rm -f "$file"
  else
    echo "Unconfirmed upload, retained $file" >&2
    return 1
  fi
}

# A stale retry must not block today's copy. Retry one older archive per run to bound network time.
upload "$archive"
shopt -s nullglob
for pending in "$stage"/pending/executor-*.tar.zst.age; do
  upload "$pending"
  break
done
curl -sf -o /dev/null --max-time 2 --retry 120 --retry-delay 1 --retry-max-time 120 --retry-all-errors "$HEALTH_URL" ||
  { echo "Executor is not healthy after the backup" >&2; exit 1; }
