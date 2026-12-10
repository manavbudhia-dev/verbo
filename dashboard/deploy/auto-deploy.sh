#!/usr/bin/env bash
# Verbo auto-deploy: run on the server every couple of minutes (see verbo-auto-deploy.timer).
#
# When origin/main has a new commit and GitHub's "server" check (the dashboard tests) passed on it,
# it fast-forwards this checkout and rebuilds the dashboard. If the dashboard does not answer
# afterwards, it goes back to the previous commit and rebuilds that.
# Nothing is stored on GitHub: the server pulls; GitHub never needs a key to the server.
#
# Settings (environment, e.g. /etc/verbo-auto-deploy.env):
#   REPO_DIR     the verbo checkout                      (default: two folders up from this script)
#   BRANCH       branch to follow                        (default: main)
#   GITHUB_REPO  owner/name, for the CI check            (default: manavbudhia-dev/verbo)
#   REQUIRE_CI   1 = deploy only commits whose tests passed on GitHub (default: 1)
#   DEPLOY_CMD   run in REPO_DIR/dashboard to (re)start it (default: docker compose up -d --build)
#   HEALTH_URL   checked after a deploy; empty = skip     (default: https://verbo.zealcoder.in/api/me)
#   LOG_FILE     (default: /var/log/verbo-auto-deploy.log, or ~/verbo-auto-deploy.log if not writable)
set -uo pipefail

REPO_DIR="${REPO_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
BRANCH="${BRANCH:-main}"
GITHUB_REPO="${GITHUB_REPO:-manavbudhia-dev/verbo}"
REQUIRE_CI="${REQUIRE_CI:-1}"
DEPLOY_CMD="${DEPLOY_CMD:-docker compose up -d --build}"
HEALTH_URL="${HEALTH_URL-https://verbo.zealcoder.in/api/me}"
LOG_FILE="${LOG_FILE:-/var/log/verbo-auto-deploy.log}"
touch "$LOG_FILE" 2>/dev/null || LOG_FILE="$HOME/verbo-auto-deploy.log"
STATE_DIR="${STATE_DIR:-$REPO_DIR/.git}"

log() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*" | tee -a "$LOG_FILE"; }

# One run at a time.
exec 9>"$STATE_DIR/verbo-auto-deploy.lock"
flock -n 9 || exit 0

cd "$REPO_DIR" || { log "ERROR: no checkout at $REPO_DIR"; exit 1; }
git fetch -q origin "$BRANCH" || { log "ERROR: git fetch failed"; exit 1; }
current=$(git rev-parse HEAD)
target=$(git rev-parse "origin/$BRANCH")
[ "$current" = "$target" ] && exit 0

# A commit we already refused (tests failed) is not checked again until main moves on.
if [ "$(cat "$STATE_DIR/verbo-auto-deploy.skipped" 2>/dev/null)" = "$target" ]; then exit 0; fi

if [ "$REQUIRE_CI" = "1" ]; then
  result=$(curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/$GITHUB_REPO/commits/$target/check-runs?check_name=server" 2>/dev/null |
    python3 -c 'import json,sys
runs = json.load(sys.stdin).get("check_runs", [])
print("none" if not runs else "%s:%s" % (runs[0]["status"], runs[0]["conclusion"] or ""))' 2>/dev/null) || result="error"
  case "$result" in
    completed:success) ;;
    completed:*) log "SKIP ${target:0:7}: dashboard tests on GitHub ended '$result'"; echo "$target" > "$STATE_DIR/verbo-auto-deploy.skipped"; exit 0 ;;
    *) exit 0 ;; # still running, no check yet, or GitHub unreachable: try again next run
  esac
fi

if ! git merge -q --ff-only "origin/$BRANCH"; then
  log "ERROR: cannot fast-forward to ${target:0:7} (local commits or changes in $REPO_DIR). Not deploying."
  exit 1
fi

if git diff --quiet "$current" "$target" -- dashboard; then
  log "OK ${target:0:7}: pulled; nothing under dashboard/ changed, no restart"
  exit 0
fi

deploy() { (cd "$REPO_DIR/dashboard" && bash -c "$DEPLOY_CMD") >>"$LOG_FILE" 2>&1; }

healthy() {
  [ -z "$HEALTH_URL" ] && return 0
  for _ in $(seq 1 12); do
    curl -fsS --max-time 5 -o /dev/null "$HEALTH_URL" && return 0
    sleep 5
  done
  return 1
}

log "DEPLOY ${current:0:7} -> ${target:0:7}: $(git log -1 --format=%s "$target")"
if deploy && healthy; then
  log "OK ${target:0:7} is live"
  exit 0
fi

log "FAIL ${target:0:7}: deploy or health check failed. Rolling back to ${current:0:7}"
git reset -q --hard "$current"
if deploy && healthy; then
  log "ROLLED BACK to ${current:0:7}. Fix main, then the next commit deploys as usual."
else
  log "ERROR: rollback to ${current:0:7} did not come up either. Check the server by hand."
fi
echo "$target" > "$STATE_DIR/verbo-auto-deploy.skipped"
exit 1
