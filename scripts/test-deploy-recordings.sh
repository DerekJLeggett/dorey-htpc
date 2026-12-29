#!/usr/bin/env bash
# Exercise the real guard without loading deployment commands or contacting a host.
set -euo pipefail
source <(sed -n '/^CUT_OUTCOME=none$/,/^}$/p' "$(dirname "$0")/deploy-headless.sh")
UNIT=test
unset THEDOREY_DEPLOY_ALLOW_CUT THEDOREY_DEPLOY_REFUSE_ON_RECORDING
THEDOREY_DEPLOY_WAIT_SECS=120
THEDOREY_DEPLOY_WAIT_GRACE_SECS=300
idle() { echo state=none; }
busy() { printf 'state=busy\nshow\nmaxttl=%s\n' "$ttl_test"; }
unknown() { echo state=unknown; }
offline() { echo state=none; return 1; }
finishing() { if (( waited )); then idle; else busy; fi; }
sleep() { :; }
blocked() {
    if report_recordings pre-install wait "$1"; then
        echo "Expected installation to be blocked for $1" >&2
        exit 1
    fi
}
report_recordings pre-install wait idle
[[ $CUT_OUTCOME == none ]]
blocked unknown
blocked offline
ttl_test=900
report_recordings pre-build "" busy
blocked busy
ttl_test=unknown
blocked busy
ttl_test=15
blocked busy
report_recordings pre-install wait finishing
[[ $CUT_OUTCOME == waited && $CUT_WAITED == 15 ]]
THEDOREY_DEPLOY_ALLOW_CUT=1
ttl_test=900
report_recordings pre-install wait busy
[[ $CUT_OUTCOME == cut ]]
THEDOREY_DEPLOY_REFUSE_ON_RECORDING=1
blocked busy
blocked unknown
echo "Deployment guard tests passed"
