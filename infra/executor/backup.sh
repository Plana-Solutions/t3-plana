#!/usr/bin/env bash
# Upstream supports no online backup: copy /app/data only while Executor is stopped.
set -euo pipefail
: "${EXECUTOR_UNIT:?}" "${DATA_DIR:?}" "${HEALTH_URL:?}" "${AGE_RECIPIENT:?}"
: "${R2_URL:?}" "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"

# R2 caps single-object PUT at 5 GiB; switch to S3 multipart above 4 GiB using 100 MiB parts.
MULTIPART_THRESHOLD="${R2_MULTIPART_THRESHOLD_BYTES:-4294967296}"
MULTIPART_PART_BYTES="${R2_MULTIPART_PART_BYTES:-104857600}"
if [ "$MULTIPART_PART_BYTES" -le 0 ]; then
  echo "Invalid R2_MULTIPART_PART_BYTES: $MULTIPART_PART_BYTES" >&2
  exit 1
fi

if ! command -v age >/dev/null || ! command -v zstd >/dev/null; then
  apt-get -o DPkg::Lock::Timeout=300 update -q
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q age zstd
fi

stage=/var/lib/executor-backup
scratch="$stage/tmp"
pending="$stage/pending"
mkdir -p "$scratch" "$pending"
find "$scratch" -mindepth 1 -delete
name="executor-$(date -u +%Y%m%dT%H%M%SZ).tar.zst.age"
TMP_ARCHIVE="$scratch/$name"
ARCHIVE="$pending/$name"
MULTIPART_UPLOAD_ID=""
MULTIPART_TARGET_NAME=""

r2_curl() {
  # Pass credentials via curl config on stdin so they never appear in process argv.
  printf 'user = "%s:%s"\n' "$R2_ACCESS_KEY_ID" "$R2_SECRET_ACCESS_KEY" | \
    curl -sS --fail-with-body --retry 3 --max-time 900 --aws-sigv4 "aws:amz:auto:s3" -K - "$@"
}

urlencode() {
  local LC_ALL=C i ch
  for ((i = 0; i < ${#1}; i++)); do
    ch="${1:i:1}"
    case "$ch" in
      [a-zA-Z0-9._~-]) printf '%s' "$ch" ;;
      *) printf '%%%02X' "'$ch" ;;
    esac
  done
}

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  printf '%s' "$s"
}

upload_multipart() {
  local file_path="$1"
  local obj_name="$2"
  local size="$3"
  local init_resp="$scratch/init.xml"
  local manifest="$scratch/complete.xml"
  local complete_resp="$scratch/complete-resp.xml"
  local part_file="$scratch/part"
  local part_headers="$scratch/part.headers"
  local head_headers="$scratch/head.headers"

  r2_curl -X POST -H "Content-Length: 0" -o "$init_resp" "$R2_URL/$obj_name?uploads="
  local raw_upload_id
  raw_upload_id=$(tr -d '\r\n' <"$init_resp" | sed -n 's:.*<UploadId>\([^<]*\)</UploadId>.*:\1:p')
  if [ -z "$raw_upload_id" ]; then
    echo "Failed to initiate R2 multipart upload for $obj_name" >&2
    return 1
  fi
  MULTIPART_UPLOAD_ID=$(urlencode "$raw_upload_id")
  MULTIPART_TARGET_NAME="$obj_name"

  printf '<CompleteMultipartUpload>' >"$manifest"
  local offset=0 part_num=1
  while [ "$offset" -lt "$size" ]; do
    local remaining=$((size - offset))
    local chunk="$MULTIPART_PART_BYTES"
    if [ "$remaining" -lt "$chunk" ]; then
      chunk="$remaining"
    fi
    dd if="$file_path" of="$part_file" bs=1048576 iflag=skip_bytes,count_bytes,fullblock \
      skip="$offset" count="$chunk" status=none
    if [ "$(stat -c %s "$part_file")" -ne "$chunk" ]; then
      echo "Short read preparing multipart part $part_num of $obj_name" >&2
      return 1
    fi
    : >"$part_headers"
    r2_curl -D "$part_headers" --upload-file "$part_file" \
      "$R2_URL/$obj_name?partNumber=$part_num&uploadId=$MULTIPART_UPLOAD_ID"
    local etag
    etag=$(tr -d '\r' <"$part_headers" | awk 'tolower($0) ~ /^etag:/ { sub(/^[^:]*:[[:space:]]*/, ""); e = $0 } END { print e }')
    if [ -z "$etag" ]; then
      echo "Missing ETag for multipart part $part_num of $obj_name" >&2
      return 1
    fi
    printf '<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>' \
      "$part_num" "$(xml_escape "$etag")" >>"$manifest"
    rm -f "$part_file" "$part_headers"
    offset=$((offset + chunk))
    part_num=$((part_num + 1))
  done
  printf '</CompleteMultipartUpload>' >>"$manifest"

  r2_curl -X POST -H "Content-Type: application/xml" --data-binary "@$manifest" \
    -o "$complete_resp" "$R2_URL/$obj_name?uploadId=$MULTIPART_UPLOAD_ID"
  if ! grep -q "<CompleteMultipartUploadResult" "$complete_resp" || grep -q "<Error>" "$complete_resp"; then
    echo "R2 multipart completion failed for $obj_name" >&2
    return 1
  fi
  MULTIPART_UPLOAD_ID=""
  MULTIPART_TARGET_NAME=""

  r2_curl -I -o "$head_headers" "$R2_URL/$obj_name"
  local remote_size
  remote_size=$(tr -d '\r' <"$head_headers" | awk 'tolower($0) ~ /^content-length:/ { sub(/^[^:]*:[[:space:]]*/, ""); s = $0 } END { print s }')
  if [ "$remote_size" != "$size" ]; then
    echo "R2 size mismatch for $obj_name: expected $size, got ${remote_size:-none}" >&2
    return 1
  fi
}

upload_archive() {
  local file_path="$1"
  local obj_name="$2"
  local archive_size
  archive_size=$(stat -c %s "$file_path")
  if [ "$archive_size" -gt "$MULTIPART_THRESHOLD" ]; then
    upload_multipart "$file_path" "$obj_name" "$archive_size"
  else
    r2_curl --upload-file "$file_path" "$R2_URL/$obj_name"
  fi
  echo "Uploaded $obj_name ($archive_size bytes)"
}

EXECUTOR_STOPPED=0
cleanup() {
  local rc=$?
  trap - EXIT
  if [ "$EXECUTOR_STOPPED" -ne 0 ]; then
    systemctl start "$EXECUTOR_UNIT" || true
    EXECUTOR_STOPPED=0
  fi
  if [ -n "$MULTIPART_UPLOAD_ID" ] && [ -n "$MULTIPART_TARGET_NAME" ]; then
    r2_curl -X DELETE "$R2_URL/$MULTIPART_TARGET_NAME?uploadId=$MULTIPART_UPLOAD_ID" >/dev/null 2>&1 || true
    MULTIPART_UPLOAD_ID=""
    MULTIPART_TARGET_NAME=""
  fi
  find "$scratch" -mindepth 1 -delete 2>/dev/null || true
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# Retry any previously completed but unuploaded archives BEFORE checking the data disk mount,
# so a failed disk can never lose the last local recoverable backup.
while IFS= read -r -d '' old_archive; do
  old_name=$(basename "$old_archive")
  if [ -s "$old_archive" ]; then
    upload_archive "$old_archive" "$old_name"
    rm -f "$old_archive"
  else
    rm -f "$old_archive"
  fi
done < <(find "$pending" -maxdepth 1 -type f -name 'executor-*.tar.zst.age' -print0 | sort -z)

# An unmounted disk would archive an empty directory that still looks like a fresh backup.
mountpoint -q "$DATA_DIR" || { echo "$DATA_DIR is not mounted" >&2; exit 1; }
stopped=$(date +%s.%N)
EXECUTOR_STOPPED=1
systemctl stop "$EXECUTOR_UNIT"
tar -C "$DATA_DIR" --exclude=./lost+found -cf - . | zstd -q -T0 | age -r "$AGE_RECIPIENT" >"$TMP_ARCHIVE"
if [ ! -s "$TMP_ARCHIVE" ]; then
  echo "Refusing to upload an empty Executor backup" >&2
  exit 1
fi
mv "$TMP_ARCHIVE" "$ARCHIVE"
restart_rc=0
if systemctl start "$EXECUTOR_UNIT"; then
  EXECUTOR_STOPPED=0
else
  restart_rc=$?
  echo "Warning: failed to restart $EXECUTOR_UNIT after archiving (exit $restart_rc); uploading completed backup first" >&2
fi
echo "Executor was stopped $(awk -v a="$stopped" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }') s"

# Upload before the health check, so a restart that broke Executor still leaves this copy.
# If upload fails, $ARCHIVE stays in $pending for retry on the next run.
upload_archive "$ARCHIVE" "$name"
rm -f "$ARCHIVE"
find "$scratch" -mindepth 1 -delete
if [ "$restart_rc" -ne 0 ]; then
  if systemctl start "$EXECUTOR_UNIT"; then
    EXECUTOR_STOPPED=0
    restart_rc=0
  else
    echo "Executor restart failed after uploading $name (exit $restart_rc)" >&2
    exit "$restart_rc"
  fi
fi
healthy=0
for _ in $(seq 240); do
  if curl -sf -o /dev/null --max-time 2 "$HEALTH_URL"; then
    healthy=1
    break
  fi
  sleep 0.5
done
if [ "$healthy" -ne 1 ]; then
  echo "Executor is not healthy after the backup" >&2
  exit 1
fi
[ -n "${EXECUTOR_BACKUP_HEALTHCHECK_URL:-}" ] && curl -fsS -m 10 "$EXECUTOR_BACKUP_HEALTHCHECK_URL" >/dev/null || true
