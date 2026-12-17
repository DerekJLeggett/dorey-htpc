#!/usr/bin/env bash
# Reset the RTL-SDR's USB port by toggling its sysfs `authorized` switch.
#
# The stick can drop off the bus and stop re-enumerating (the ledger from
# scripts/dongle-usb-watch.sh names the cable/port when it does). When the hub
# has no power switching there is no software reseat except the kernel's own
# per-port `authorized` toggle: write 0, then 1, and the device re-enumerates.
# This needs root (the sysfs attribute is root-owned).
#
#   sudo ./scripts/dongle-usb-reset.sh          # find the SDR, toggle its port
#   sudo ./scripts/dongle-usb-reset.sh --port 1-2
#   sudo ./scripts/dongle-usb-reset.sh --wait 10
#
# Exit 0 when the stick is back on the bus, 1 when it did not return or no
# port could be toggled.
set -euo pipefail

BUS=/sys/bus/usb/devices
PORT=""
WAIT=8

while [ $# -gt 0 ]; do
  case "$1" in
    --port)
      PORT="${2:-}"
      shift 2
      ;;
    --wait)
      WAIT="${2:-8}"
      shift 2
      ;;
    -h|--help)
      sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "dongle-usb-reset: unknown option $1" >&2
      exit 2
      ;;
  esac
done

sdr_port() {
  local entry vendor product
  for entry in "$BUS"/*; do
    [ -d "$entry" ] || continue
    vendor="$(cat "$entry/idVendor" 2>/dev/null || true)"
    product="$(cat "$entry/idProduct" 2>/dev/null || true)"
    case "$vendor:$product" in
      0bda:2832|0bda:2838|0bda:2831|0bda:2837)
        echo "$(basename "$entry")|$vendor:$product"
        return 0
        ;;
    esac
  done
  return 1
}

if [ ! -d "$BUS" ]; then
  echo "dongle-usb-reset: $BUS is not present — this platform has no sysfs USB bus." >&2
  exit 1
fi

if [ -z "$PORT" ]; then
  found="$(sdr_port || true)"
  if [ -z "$found" ]; then
    echo "dongle-usb-reset: the SDR is not on the USB bus now (looked for 0bda:2832/2838/2831/2837) — re-seat the cable first." >&2
    exit 1
  fi
  PORT="${found%%|*}"
  ids="${found##*|}"
  echo "dongle-usb-reset: found SDR $ids on USB port $PORT"
fi

AUTH="$BUS/$PORT/authorized"
if [ ! -f "$AUTH" ]; then
  echo "dongle-usb-reset: $AUTH is missing — this kernel does not expose an authorized switch on port $PORT." >&2
  exit 1
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "dongle-usb-reset: writing $AUTH needs root — re-run with sudo." >&2
  exit 1
fi

echo 0 > "$AUTH"
sleep 0.1
echo 1 > "$AUTH"
echo "dongle-usb-reset: toggled $PORT; waiting up to ${WAIT}s for re-enumeration"

for _ in $(seq 1 "$WAIT"); do
  found="$(sdr_port || true)"
  if [ -n "$found" ]; then
    echo "dongle-usb-reset: SDR is back on the bus on port ${found%%|*} (${found##*|})"
    exit 0
  fi
  sleep 1
done

echo "dongle-usb-reset: the SDR did not re-enumerate within ${WAIT}s — re-seat the cable; the port may need a hardware reset." >&2
exit 1
