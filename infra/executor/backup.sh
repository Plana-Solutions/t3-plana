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
quarantine="$stage/quarantine"
mkdir -p "$scratch" "$pending" "$quarantine"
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

header_value() {
  local file="$1" header="$2"
  tr -d '\r' <"$file" | awk -v h="$header" 'tolower($0) ~ ("^" h ":") { sub(/^[^:]*:[[:space:]]*/, ""); v = $0 } END { print v }'
}

# Reconcile an unuploaded or ambiguous local archive against R2 metadata so a 30-day object lock
# on an already-committed key cannot block retries indefinitely.
reconcile_remote_archive() {
  local file_path="$1"
  local obj_name="$2"
  local head_headers="$scratch/reconcile.headers"
  : >"$head_headers" || return 1
  if ! r2_curl -I -o "$head_headers" "$R2_URL/$obj_name" >/dev/null 2>&1; then
    return 1
  fi
  local local_size remote_size
  local_size=$(stat -c %s "$file_path") || return 1
  remote_size=$(header_value "$head_headers" "content-length") || return 1
  if [ -z "$remote_size" ] || [ "$remote_size" != "$local_size" ]; then
    return 1
  fi
  local remote_sha256 local_sha256
  remote_sha256=$(header_value "$head_headers" "x-amz-meta-sha256") || return 1
  if [ -n "$remote_sha256" ]; then
    local_sha256=$(sha256sum "$file_path" | awk '{ print $1 }') || return 1
    [ -n "$local_sha256" ] && [ "$remote_sha256" = "$local_sha256" ]
    return $?
  fi
  local remote_etag local_md5
  remote_etag=$(header_value "$head_headers" "etag" | tr -d '"') || return 1
  if [ -n "$remote_etag" ] && [[ "$remote_etag" != *-* ]]; then
    local_md5=$(md5sum "$file_path" | awk '{ print $1 }') || return 1
    [ -n "$local_md5" ] && [ "$remote_etag" = "$local_md5" ]
    return $?
  fi
  # Older multipart uploads have no checksum metadata and a composite ETag.
  r2_curl --retry 0 "$R2_URL/$obj_name" | cmp -s "$file_path" -
}

abort_multipart_upload() {
  if [ -n "$MULTIPART_UPLOAD_ID" ] && [ -n "$MULTIPART_TARGET_NAME" ]; then
    r2_curl -X DELETE "$R2_URL/$MULTIPART_TARGET_NAME?uploadId=$MULTIPART_UPLOAD_ID" >/dev/null 2>&1 || true
    MULTIPART_UPLOAD_ID=""
    MULTIPART_TARGET_NAME=""
  fi
}

upload_multipart() {
  local file_path="$1"
  local obj_name="$2"
  local size="$3"
  local file_sha256="$4"
  local init_resp="$scratch/init.xml"
  local manifest="$scratch/complete.xml"
  local complete_resp="$scratch/complete-resp.xml"
  local part_file="$scratch/part"
  local part_headers="$scratch/part.headers"
  local head_headers="$scratch/head.headers"

  : >"$init_resp" || return 1
  r2_curl -X POST -H "Content-Length: 0" -H "x-amz-meta-sha256: $file_sha256" \
    -o "$init_resp" "$R2_URL/$obj_name?uploads=" || return 1
  local raw_upload_id
  raw_upload_id=$(tr -d '\r\n' <"$init_resp" | sed -n 's:.*<UploadId>\([^<]*\)</UploadId>.*:\1:p') || return 1
  if [ -z "$raw_upload_id" ]; then
    echo "Failed to initiate R2 multipart upload for $obj_name" >&2
    return 1
  fi
  MULTIPART_UPLOAD_ID=$(urlencode "$raw_upload_id") || return 1
  MULTIPART_TARGET_NAME="$obj_name"

  if ! printf '<CompleteMultipartUpload>' >"$manifest"; then
    abort_multipart_upload
    return 1
  fi
  local offset=0 part_num=1
  while [ "$offset" -lt "$size" ]; do
    local remaining=$((size - offset))
    local chunk="$MULTIPART_PART_BYTES"
    if [ "$remaining" -lt "$chunk" ]; then
      chunk="$remaining"
    fi
    if ! dd if="$file_path" of="$part_file" bs=1048576 iflag=skip_bytes,count_bytes,fullblock \
      skip="$offset" count="$chunk" status=none; then
      abort_multipart_upload
      return 1
    fi
    local part_size
    part_size=$(stat -c %s "$part_file") || { abort_multipart_upload; return 1; }
    if [ "$part_size" -ne "$chunk" ]; then
      echo "Short read preparing multipart part $part_num of $obj_name" >&2
      abort_multipart_upload
      return 1
    fi
    : >"$part_headers" || { abort_multipart_upload; return 1; }
    if ! r2_curl -D "$part_headers" --upload-file "$part_file" \
      "$R2_URL/$obj_name?partNumber=$part_num&uploadId=$MULTIPART_UPLOAD_ID"; then
      abort_multipart_upload
      return 1
    fi
    local etag
    etag=$(header_value "$part_headers" "etag") || { abort_multipart_upload; return 1; }
    if [ -z "$etag" ]; then
      echo "Missing ETag for multipart part $part_num of $obj_name" >&2
      abort_multipart_upload
      return 1
    fi
    if ! printf '<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>' \
      "$part_num" "$(xml_escape "$etag")" >>"$manifest"; then
      abort_multipart_upload
      return 1
    fi
    rm -f "$part_file" "$part_headers"
    offset=$((offset + chunk))
    part_num=$((part_num + 1))
  done
  if ! printf '</CompleteMultipartUpload>' >>"$manifest"; then
    abort_multipart_upload
    return 1
  fi

  : >"$complete_resp" || { abort_multipart_upload; return 1; }
  if ! r2_curl -X POST -H "Content-Type: application/xml" --data-binary "@$manifest" \
    -o "$complete_resp" "$R2_URL/$obj_name?uploadId=$MULTIPART_UPLOAD_ID"; then
    abort_multipart_upload
    return 1
  fi
  if ! grep -q "<CompleteMultipartUploadResult" "$complete_resp" || grep -q "<Error>" "$complete_resp"; then
    echo "R2 multipart completion failed for $obj_name" >&2
    abort_multipart_upload
    return 1
  fi
  MULTIPART_UPLOAD_ID=""
  MULTIPART_TARGET_NAME=""

  : >"$head_headers" || return 1
  r2_curl -I -o "$head_headers" "$R2_URL/$obj_name" || return 1
  local remote_size
  remote_size=$(header_value "$head_headers" "content-length") || return 1
  if [ "$remote_size" != "$size" ]; then
    echo "R2 size mismatch for $obj_name: expected $size, got ${remote_size:-none}" >&2
    return 1
  fi
}

upload_archive() {
  local file_path="$1"
  local obj_name="$2"
  local archive_size file_sha256
  archive_size=$(stat -c %s "$file_path") || return 1
  file_sha256=$(sha256sum "$file_path" | awk '{ print $1 }') || return 1
  if [ -z "$file_sha256" ]; then
    return 1
  fi
  if [ "$archive_size" -gt "$MULTIPART_THRESHOLD" ]; then
    upload_multipart "$file_path" "$obj_name" "$archive_size" "$file_sha256" || return 1
  else
    r2_curl -H "x-amz-meta-sha256: $file_sha256" --upload-file "$file_path" "$R2_URL/$obj_name" || return 1
  fi
  echo "Uploaded $obj_name ($archive_size bytes)"
}

EXECUTOR_STOPPED=0
restart_executor() {
  local attempt rc=0
  for attempt in 1 2 3 4 5; do
    if systemctl start "$EXECUTOR_UNIT"; then
      EXECUTOR_STOPPED=0
      return 0
    else
      rc=$?
      if [ "$attempt" -lt 5 ]; then
        sleep 2
      fi
    fi
  done
  return "$rc"
}

cleanup() {
  local rc=$?
  trap - EXIT
  if [ "$EXECUTOR_STOPPED" -ne 0 ]; then
    restart_executor || true
  fi
  abort_multipart_upload
  find "$scratch" -mindepth 1 -delete 2>/dev/null || true
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# Calling upload_archive as an if condition suppresses errexit throughout multipart
# uploads. Run it unconditionally in its own shell and capture the result here.
attempt_upload() {
  set +e
  (
    set -e
    EXECUTOR_STOPPED=0
    trap cleanup EXIT
    trap 'exit 1' INT TERM
    upload_archive "$1" "$2"
  )
  upload_rc=$?
  set -e
}

has_executor_data_files() {
  local root="${DATA_DIR%/}"
  find "$root" -path "$root/lost+found" -prune -o -type f -size +0c -print -quit | grep -q .
}

# Reconcile legacy root-level archives left by earlier script revisions (which could be partial
# or completed). Confirmed R2 matches are removed; ambiguous files move to quarantine for review.
legacy_issue=0
while IFS= read -r -d '' legacy_archive; do
  legacy_name=$(basename "$legacy_archive")
  if [ ! -s "$legacy_archive" ]; then
    rm -f "$legacy_archive"
  elif reconcile_remote_archive "$legacy_archive" "$legacy_name"; then
    echo "Verified legacy archive $legacy_name already in R2; removing local copy"
    rm -f "$legacy_archive"
  else
    mv "$legacy_archive" "$quarantine/$legacy_name"
    echo "Quarantined unverified legacy archive at $quarantine/$legacy_name for operator review" >&2
    legacy_issue=1
  fi
done < <(find "$stage" -maxdepth 1 -type f -name 'executor-*.tar.zst.age' -print0 | sort -z)
if find "$quarantine" -maxdepth 1 -type f -name 'executor-*.tar.zst.age' | grep -q .; then
  legacy_issue=1
fi

# Retry previously completed unuploaded archives BEFORE checking the data disk mount, isolating
# individual failures so one unrecoverable key cannot prevent creating today's fresh backup.
pending_failed=0
while IFS= read -r -d '' old_archive; do
  old_name=$(basename "$old_archive")
  if [ ! -s "$old_archive" ]; then
    rm -f "$old_archive"
    continue
  fi
  if reconcile_remote_archive "$old_archive" "$old_name"; then
    echo "Verified pending archive $old_name already in R2; removing local copy"
    rm -f "$old_archive"
    continue
  fi
  attempt_upload "$old_archive" "$old_name"
  if [ "$upload_rc" -eq 0 ]; then
    rm -f "$old_archive"
  elif reconcile_remote_archive "$old_archive" "$old_name"; then
    echo "Verified pending archive $old_name committed in R2 after ambiguous upload; removing local copy"
    rm -f "$old_archive"
  else
    echo "Failed to upload pending archive $old_name; keeping at $old_archive and continuing with fresh backup" >&2
    pending_failed=1
  fi
done < <(find "$pending" -maxdepth 1 -type f -name 'executor-*.tar.zst.age' -print0 | sort -z)

# An unmounted or empty disk would archive a directory-only tarball that still looks fresh.
mountpoint -q "$DATA_DIR" || { echo "$DATA_DIR is not mounted" >&2; exit 1; }
if ! has_executor_data_files; then
  echo "Refusing to back up $DATA_DIR: no non-empty Executor data files found" >&2
  exit 1
fi
stopped=$(date +%s.%N)
EXECUTOR_STOPPED=1
systemctl stop "$EXECUTOR_UNIT"
if ! has_executor_data_files; then
  echo "Refusing to back up $DATA_DIR after stopping $EXECUTOR_UNIT: no non-empty Executor data files found" >&2
  exit 1
fi
tar -C "$DATA_DIR" --exclude=./lost+found -cf - . | zstd -q -T0 | age -r "$AGE_RECIPIENT" >"$TMP_ARCHIVE"
if [ ! -s "$TMP_ARCHIVE" ]; then
  echo "Refusing to upload an empty Executor backup" >&2
  exit 1
fi
mv "$TMP_ARCHIVE" "$ARCHIVE"

# Retry Executor restart immediately (bounded) before starting a potentially long upload.
restart_rc=0
if restart_executor; then
  restart_rc=0
else
  restart_rc=$?
  echo "Warning: failed to restart $EXECUTOR_UNIT after 5 attempts (exit $restart_rc); uploading completed backup first" >&2
fi
echo "Executor was stopped $(awk -v a="$stopped" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }') s"

# Upload before the health check, so a restart that broke Executor still leaves this copy.
# If upload fails, $ARCHIVE stays in $pending for retry on the next run.
attempt_upload "$ARCHIVE" "$name"
if [ "$upload_rc" -eq 0 ]; then
  rm -f "$ARCHIVE"
elif reconcile_remote_archive "$ARCHIVE" "$name"; then
  echo "Verified $name committed in R2 after ambiguous upload; removing local copy"
  rm -f "$ARCHIVE"
else
  exit 1
fi
find "$scratch" -mindepth 1 -delete
if [ "$restart_rc" -ne 0 ]; then
  if restart_executor; then
    restart_rc=0
  else
    restart_rc=$?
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
if [ "$pending_failed" -ne 0 ] || [ "$legacy_issue" -ne 0 ]; then
  echo "Current backup succeeded, but unuploaded pending or quarantined legacy archives require attention" >&2
  exit 1
fi
[ -n "${EXECUTOR_BACKUP_HEALTHCHECK_URL:-}" ] && curl -fsS -m 10 "$EXECUTOR_BACKUP_HEALTHCHECK_URL" >/dev/null || true
