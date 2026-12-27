#!/usr/bin/env bash
set -euo pipefail

# Check for system updates with Bash Manager.
# Usage: system_update.sh --channel <stable|beta>

CHANNEL="${2:-stable}"

echo "=== System Update ==="
echo "Host: $(hostname)"
echo "Time: $(date '+%d.%m.%Y %H:%M:%S')"
echo "Update channel: ${CHANNEL}"
echo

if command -v apt-get >/dev/null 2>&1; then
  echo "Updating package lists with apt..."
  sudo apt-get update -qq
  echo "Package lists updated."
elif command -v dnf >/dev/null 2>&1; then
  echo "Checking for updates with dnf..."
  sudo dnf check-update -q || true
else
  echo "Skipping update check because neither apt-get nor dnf is available."
fi

echo
echo "Done."
