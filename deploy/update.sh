#!/usr/bin/env bash
# Update Elyscope on the server to origin/main: pull, install, build, test, then
# restart ALL five units (plus elyscope-hl and elyscope-perps once enabled) and refuse to report success while any unit still runs
# code older than the build (seen live: two units kept running an old build
# that could not read the new config/risk.json).
#
#   sudo bash /opt/elyscope-core/deploy/update.sh
#
# Restart elyscope-jobs outside its slots (fees every 6 h, buyback daily 21:00,
# settlement Sunday 20:00, Tunis time). pnpm 10 is pinned through npx because
# the box's global pnpm is 11, which ignores onlyBuiltDependencies.
set -euo pipefail

APP=/opt/elyscope-core
UNITS=(elyscope-web elyscope-scan elyscope-poster elyscope-agent elyscope-jobs)
# Optional units: restarted and checked only once installed (systemctl enable).
for u in elyscope-hl elyscope-perps; do
  if systemctl is-enabled --quiet "$u" 2>/dev/null; then UNITS+=("$u"); fi
done
PNPM=(env CI=true npx -y pnpm@10)
as_app() { sudo -u elyscope -H "$@"; }

cd "$APP"
before=$(as_app git rev-parse --short HEAD)
as_app git fetch -q origin
echo "changes ${before}..origin/main:"
as_app git log --oneline "HEAD..origin/main" || true
as_app git pull -q --ff-only
after=$(as_app git rev-parse --short HEAD)

as_app "${PNPM[@]}" install --frozen-lockfile >/dev/null
as_app "${PNPM[@]}" build >/dev/null
if ! as_app "${PNPM[@]}" test 2>&1 | tee /tmp/elyscope-update-test.log | grep -E "Tests " ; then
  echo "TESTS FAILED: nothing restarted, see /tmp/elyscope-update-test.log" >&2
  exit 1
fi
if grep -qE "Tests .*failed" /tmp/elyscope-update-test.log; then
  echo "TESTS FAILED: nothing restarted, see /tmp/elyscope-update-test.log" >&2
  exit 1
fi

systemctl restart "${UNITS[@]}"
sleep 15

built=$(stat -c %Y "$APP/dist/src/services/agent.js")
bad=0
for u in "${UNITS[@]}"; do
  state=$(systemctl is-active "$u" || true)
  started=$(date -d "$(systemctl show -p ActiveEnterTimestamp --value "$u")" +%s 2>/dev/null || echo 0)
  if [ "$state" != "active" ] || [ "$started" -lt "$built" ]; then
    echo "  $u: $state, STALE or down" >&2
    bad=1
  else
    echo "  $u: active, on the new build"
  fi
done
[ "$bad" -eq 0 ] || { echo "UPDATE INCOMPLETE" >&2; exit 1; }
echo "updated ${before} -> ${after}, all units on the new build"
