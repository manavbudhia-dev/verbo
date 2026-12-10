#!/usr/bin/env bash
# Installs the auto-deploy timer. Run on the server from the verbo checkout:
#   sudo bash dashboard/deploy/install.sh            (the checkout's owner runs the deploys)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
user=${DEPLOY_USER:-$(stat -c %U "$repo")}
[ "$(id -u)" = 0 ] || { echo "Run with sudo."; exit 1; }
command -v flock >/dev/null && command -v python3 >/dev/null && command -v curl >/dev/null || { echo "Needs flock, python3 and curl."; exit 1; }
sed -e "s#REPLACE_USER#$user#" -e "s#REPLACE_REPO_DIR#$repo#" "$here/verbo-auto-deploy.service" > /etc/systemd/system/verbo-auto-deploy.service
cp "$here/verbo-auto-deploy.timer" /etc/systemd/system/verbo-auto-deploy.timer
if [ ! -f /etc/verbo-auto-deploy.env ]; then
  sed -e "s#/home/REPLACE_USER/verbo#$repo#" "$here/verbo-auto-deploy.env.example" > /etc/verbo-auto-deploy.env
  echo "Wrote /etc/verbo-auto-deploy.env: check DEPLOY_CMD and HEALTH_URL."
fi
touch /var/log/verbo-auto-deploy.log && chown "$user" /var/log/verbo-auto-deploy.log
systemctl daemon-reload
systemctl enable --now verbo-auto-deploy.timer
echo "Auto-deploy is on for $repo (user $user). Log: /var/log/verbo-auto-deploy.log"
systemctl list-timers verbo-auto-deploy.timer --no-pager
