#!/usr/bin/env bash
set -euo pipefail

echo "=== Disk Usage ==="
df -h -x tmpfs -x devtmpfs 2>/dev/null || df -h
echo
echo "=== Five largest directories in /var ==="
du -x -h -d1 /var 2>/dev/null | sort -rh | head -n 6 || echo "Could not calculate directory sizes."
