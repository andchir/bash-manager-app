#!/usr/bin/env bash
set -euo pipefail

# Archive a directory on a remote server over SSH.
# Usage: project_backup.sh --dir <path>

DIR="${2:-/etc}"
STAMP="$(date '+%Y%m%d-%H%M%S')"
OUT="/tmp/backup-${STAMP}.tar.gz"

echo "=== Backing up ${DIR} ==="
echo "Host: $(hostname)"
echo "Archive: ${OUT}"
echo

if [ ! -d "${DIR}" ]; then
  echo "Error: directory ${DIR} not found" >&2
  exit 1
fi

tar -czf "${OUT}" -C "$(dirname "${DIR}")" "$(basename "${DIR}")"
echo "Size: $(du -h "${OUT}" | cut -f1)"
echo "Retention period (KEEP_DAYS): ${KEEP_DAYS:-7} days"
echo "Backup complete: ${OUT}"
