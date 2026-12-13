#!/usr/bin/env bash
# Installs the agent as a systemd service. Run with sudo.
# Usage: sudo bash agent/install/install-systemd.sh [/path/to/job-automation]

set -euo pipefail

REPO_PATH="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
NODE_EXE="$(command -v node || true)"
SERVICE_USER="${SUDO_USER:-$(id -un)}"

if [[ -z "$NODE_EXE" ]]; then
  echo "node not found in PATH" >&2
  exit 1
fi
if [[ ! -f "$REPO_PATH/agent/agent.mjs" ]]; then
  echo "agent/agent.mjs not found under $REPO_PATH" >&2
  exit 1
fi
if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run this script with sudo." >&2
  exit 1
fi

cat > /etc/systemd/system/job-agent.service <<EOF
[Unit]
Description=Job Automation local agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$REPO_PATH
ExecStart=$NODE_EXE $REPO_PATH/agent/agent.mjs
Restart=always
RestartSec=10
Environment=NODE_ENV=production
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now job-agent.service
systemctl status job-agent.service --no-pager || true

echo ""
echo "Installed job-agent.service for user $SERVICE_USER."
echo "Logs: journalctl -u job-agent -f"
echo "Pair first as that user if you have not already:"
echo "  cd $REPO_PATH && npm run agent:pair -- --server <worker-url> --code <123456>"
