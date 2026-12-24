#!/usr/bin/env bash
# The fast checks, in one command — the same list CI runs, without a browser.
#
#   ./scripts/ci-local.sh
#   SKIP_UNIT=1 ./scripts/ci-local.sh     # skip the unit suite (the slow one)
#   SKIP_API=1 ./scripts/ci-local.sh      # skip the REST Assured API tests
#   CI_JOBS=4 ./scripts/ci-local.sh       # cap concurrent checks (default: 4)
#
# Independent checks run in parallel. Each check writes to its own log; the log
# is printed when the check finishes, so a failure still names the check and
# shows its output. Python test files also run in parallel inside their check.
# Every check is named and reported; the script exits 1 when any check fails.
# No device and no browser are needed. The unit suite uses
# `frontend/node_modules` and is skipped with a note when they are absent.
# The API check needs Maven and a running app, and is skipped when either is
# absent.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

MAX_JOBS="${CI_JOBS:-4}"
case "$MAX_JOBS" in
    ''|*[!0-9]*) MAX_JOBS=4 ;;
esac
[ "$MAX_JOBS" -ge 1 ] || MAX_JOBS=1

LOGDIR="$(mktemp -d "${TMPDIR:-/tmp}/ci-local.XXXXXX")"
cleanup() { rm -rf "$LOGDIR"; }
trap cleanup EXIT

FAIL=0
TOTAL=0
ACTIVE=0
declare -a LABELS=() LOGS=()
declare -A PID_TO_INDEX=()

print_result() {
    local i="$1"
    local status="$2"
    echo ""
    echo "== ${LABELS[$i]} =="
    cat "${LOGS[$i]}"
    if [ "$status" -eq 0 ]; then
        echo "-- ok: ${LABELS[$i]}"
    else
        echo "!! FAIL: ${LABELS[$i]}" >&2
        FAIL=$((FAIL + 1))
    fi
}

# Wait for one running check, print its log and record its status.
reap_one() {
    local pid=""
    local status=0
    wait -n -p pid || status=$?
    if [ -z "${pid:-}" ] || [ -z "${PID_TO_INDEX[$pid]:-}" ]; then
        return 1
    fi
    local i="${PID_TO_INDEX[$pid]}"
    unset "PID_TO_INDEX[$pid]"
    ACTIVE=$((ACTIVE - 1))
    print_result "$i" "$status"
}

start_check() {
    local label="$1"
    shift
    while [ "$ACTIVE" -ge "$MAX_JOBS" ]; do
        reap_one || break
    done
    local i="${#LABELS[@]}"
    local log="$LOGDIR/check-$i.log"
    LABELS+=("$label")
    LOGS+=("$log")
    TOTAL=$((TOTAL + 1))
    ( "$@" ) >"$log" 2>&1 &
    local pid=$!
    PID_TO_INDEX["$pid"]="$i"
    ACTIVE=$((ACTIVE + 1))
}

check_imports() { ( cd "$ROOT/frontend" && node scripts/check-imports.mjs ); }
check_deps() { node frontend/scripts/check-deps.mjs; }
check_parity_counts() { node frontend/scripts/check-parity-counts.mjs; }
check_room_parity() { node frontend/scripts/check-room-parity.mjs; }
check_workflow_shell() { node frontend/scripts/check-workflow-shell.mjs; }
check_playwright_hygiene() { ( cd "$ROOT/frontend" && node scripts/check-playwright-hygiene.mjs ); }

# Run every scripts/test_*.py file at the same time, collect their output in a
# stable order, and fail the check if any file fails.
check_python_tests() {
    local files=()
    local file
    for file in "$ROOT"/scripts/test_*.py; do
        [ -f "$file" ] || continue
        files+=("$file")
    done
    if [ "${#files[@]}" -eq 0 ]; then
        echo "-- no scripts/test_*.py present"
        return 0
    fi

    local run_dir
    run_dir="$(mktemp -d "${TMPDIR:-/tmp}/ci-python.XXXXXX")"
    local -a pids=() logs=()
    local i
    for i in "${!files[@]}"; do
        logs[$i]="$run_dir/$i.log"
        # PYTHONUTF8=1: Windows Python defaults its stdio to the legacy code
        # page, which turns the UTF-8 output of these tests into a crash.
        PYTHONUTF8=1 python3 "${files[$i]}" >"${logs[$i]}" 2>&1 &
        pids[$i]=$!
    done

    local failed=0
    for i in "${!files[@]}"; do
        local status=0
        wait "${pids[$i]}" || status=$?
        echo "-- python3 $(basename "${files[$i]}")"
        cat "${logs[$i]}"
        if [ "$status" -ne 0 ]; then
            echo "!! FAIL: $(basename "${files[$i]}")" >&2
            failed=1
        fi
    done
    rm -rf "$run_dir"
    return "$failed"
}

check_unit() {
    if [ "${SKIP_UNIT:-0}" = "1" ]; then
        echo "-- skipped (SKIP_UNIT=1)"
        return 0
    fi
    if [ ! -d "$ROOT/frontend/node_modules" ]; then
        echo "-- skipped: frontend/node_modules is not installed"
        return 0
    fi
    ( cd "$ROOT/frontend" && npm test -- --watch=false )
}

# REST Assured API tests against the running app's LAN gateway (default
# :8780, override with THEDOREY_API_BASE) and the built PWA served by
# e2e/serve-dist.mjs (when frontend/dist exists). Skipped when Maven is missing
# or no target answers, so the fast local run still works on a bare checkout.
check_api() {
    if [ "${SKIP_API:-0}" = "1" ]; then
        echo "-- skipped (SKIP_API=1)"
        return 0
    fi
    if ! command -v mvn >/dev/null 2>&1; then
        echo "-- skipped: Maven is not installed (install mvn to run api-tests)"
        return 0
    fi
    local base="${THEDOREY_API_BASE:-http://127.0.0.1:8780}"
    local gateway_up=0
    if curl -sf -m 2 -o /dev/null "$base/"; then
        gateway_up=1
        echo "-- gateway target: $base"
    else
        echo "-- no gateway at $base (gateway API tests will be skipped)"
    fi

    local static_pid=""
    local static_log=""
    local static_base=""
    if [ -f "$ROOT/frontend/dist/index.html" ]; then
        local port="${THEDOREY_STATIC_PORT:-4399}"
        static_log="$LOGDIR/serve-dist.log"
        PORT="$port" node "$ROOT/frontend/e2e/serve-dist.mjs" >"$static_log" 2>&1 &
        static_pid=$!
        static_base="http://127.0.0.1:$port"
        local ready=0
        local i
        for i in 1 2 3 4 5 6 7 8 9 10; do
            if curl -sf -m 1 -o /dev/null "$static_base/"; then
                ready=1
                break
            fi
            sleep 0.5
        done
        if [ "$ready" = 1 ]; then
            echo "-- static target: $static_base"
        else
            echo "-- could not start serve-dist; static API tests will be skipped"
            kill "$static_pid" 2>/dev/null || true
            static_pid=""
            static_base=""
        fi
    else
        echo "-- frontend/dist is not built (static API tests will be skipped)"
    fi

    if [ "$gateway_up" = 0 ] && [ -z "$static_base" ]; then
        [ -n "$static_log" ] && cat "$static_log" 2>/dev/null || true
        return 0
    fi

    local status=0
    local args=("-B" "-q" "-f" "$ROOT/api-tests/pom.xml" "test" "-Dapi.base=$base")
    [ -n "$static_base" ] && args+=("-Dstatic.base=$static_base")
    mvn "${args[@]}" || status=$?
    if [ -n "$static_pid" ]; then
        kill "$static_pid" 2>/dev/null || true
        wait "$static_pid" 2>/dev/null || true
    fi
    return "$status"
}

start_check "relative imports resolve" check_imports
start_check "no deprecated direct dependency" check_deps
start_check "parity counts match the specs" check_parity_counts
start_check "boss street boxes are valid" check_room_parity
start_check "workflow run blocks parse as bash" check_workflow_shell
start_check "Playwright configs leave node:test files alone" check_playwright_hygiene
start_check "script unit tests (python3)" check_python_tests
start_check "frontend unit tests" check_unit
start_check "API tests (REST Assured)" check_api

while [ "$ACTIVE" -gt 0 ]; do
    reap_one || break
done

echo ""
if [ "$FAIL" -ne 0 ]; then
    echo "$FAIL of $TOTAL check(s) failed." >&2
    exit 1
fi
echo "All $TOTAL check(s) passed."
