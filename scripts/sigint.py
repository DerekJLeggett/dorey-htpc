#!/usr/bin/env python3
"""Signals intelligence from a bench box, with free tools and the local model.

What this answers, and what it deliberately does NOT claim:

  * SENSING is `rtl_power` (rtl-sdr): a wideband FFT logger. It reports
    decibels relative to FULL SCALE, not dBm, so every level carries the scale
    it came from. A distance estimate needs a calibration offset (`--cal-db`).
  * IDENTIFICATION is a local band plan first — a closed table of allocations —
    and the local Ollama model second, labelled as inference. The model sees
    only observed facts plus the candidate allocation, never invents a
    callsign or a site, and never overrides the table.
  * DIRECTION needs a directional antenna or a second receiver. Two omni
    receivers give a time-difference fix; one gives nothing. `df` folds
    observations that carry `--heading` (an operator turning a beam) into one
    bearing, and REFUSES rather than guessing when they disagree.
  * DISTANCE is either geometry (both ends' coordinates known) or an RSSI
    estimate, which is a RANGE BAND and never a fix: path loss depends on a
    transmit power and an exponent nobody measured here.

Receive only. Nothing here decodes an encrypted or private payload, and what
may be received depends on where the box is — check local law before using it.

Exit codes: 0 answered, 1 bad input, 3 could not measure (no sensor, no model).
"""

import argparse
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

SCHEMA = 1
APP_ID = "com.leggett.thedorey"
DEFAULT_OLLAMA = "http://127.0.0.1:11434"
DEFAULT_MODEL = "llama3.2:3b"
MODEL_TIMEOUT = 90.0
EARTH_RADIUS_KM = 6371.0088

# The app's own vocabulary, so an inference and a band plan entry cannot file
# one emission under two different words.
KINDS = (
    "broadcast_fm",
    "atsc_tv",
    "aviation_voice",
    "aviation_nav",
    "adsb",
    "noaa_weather",
    "weather_satellite",
    "land_mobile",
    "public_safety",
    "cellular_uplink",
    "cellular_downlink",
    "ism",
    "amateur",
    "marine",
    "satellite",
    "radar",
    "hf",
    "unknown",
)

SYSTEM_PROMPT = (
    "You are a signals-intelligence analyst classifying ONE radio emission for "
    "an operator with a single wideband receiver. Answer with a JSON object and "
    "nothing else, with exactly these keys: kind, confidence, service, reason.\n"
    "kind must be one of: " + ", ".join(KINDS) + ".\n"
    "confidence must be high, medium or low.\n"
    "service is the likely allocation in a few words (for example 'FM broadcast "
    "station' or 'business land mobile').\n"
    "reason is ONE sentence that quotes only the observations given.\n"
    "Rules: never invent a callsign, a transmitter site, a power, a modulation "
    "or a distance; the observations are all you have. If the allocation alone "
    "does not decide what the signal is, say so with kind unknown and a low "
    "confidence rather than guessing. Wideband FM in the 88-108 MHz band is "
    "broadcast_fm; energy in a television allocation is atsc_tv; 1090 MHz is "
    "adsb; 162.4-162.55 MHz is noaa_weather."
)

KIND_ALIASES = {
    "fm": "broadcast_fm",
    "broadcast fm": "broadcast_fm",
    "fm broadcast": "broadcast_fm",
    "radio broadcast": "broadcast_fm",
    "tv": "atsc_tv",
    "atsc": "atsc_tv",
    "digital television": "atsc_tv",
    "television": "atsc_tv",
    "aviation": "aviation_voice",
    "airband": "aviation_voice",
    "air band": "aviation_voice",
    "air traffic": "aviation_voice",
    "atc": "aviation_voice",
    "vor": "aviation_nav",
    "ils": "aviation_nav",
    "navigation": "aviation_nav",
    "ads-b": "adsb",
    "adsb": "adsb",
    "mode s": "adsb",
    "noaa": "noaa_weather",
    "weather radio": "noaa_weather",
    "weather satellite": "weather_satellite",
    "apt": "weather_satellite",
    "lrpt": "weather_satellite",
    "land mobile": "land_mobile",
    "business radio": "land_mobile",
    "two-way radio": "land_mobile",
    "walkie talkie": "land_mobile",
    "public safety": "public_safety",
    "police": "public_safety",
    "fire": "public_safety",
    "ems": "public_safety",
    "cellular": "cellular_downlink",
    "mobile network": "cellular_downlink",
    "lte": "cellular_downlink",
    "5g": "cellular_downlink",
    "gsm": "cellular_downlink",
    "ism": "ism",
    "wifi": "ism",
    "wi-fi": "ism",
    "bluetooth": "ism",
    "lora": "ism",
    "amateur": "amateur",
    "ham": "amateur",
    "marine": "marine",
    "maritime": "marine",
    "satellite": "satellite",
    "radar": "radar",
    "hf": "hf",
    "shortwave": "hf",
}


class SensorError(RuntimeError):
    """The box could not measure (no tool, no dongle, a held device)."""


class ModelError(RuntimeError):
    """The local model could not answer (down, refused, not JSON)."""


def die(message, code=1):
    print(f"sigint: {message}", file=sys.stderr)
    return code


# --- parsing -----------------------------------------------------------------


_FREQ_RE = re.compile(
    r"^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKmMgG]?)\s*(?:[hH][zZ])?\s*$"
)


def parse_freq(text):
    """'88M', '101.5MHz', '1090000000' and '2.4G' are all frequencies in Hz."""
    match = _FREQ_RE.match(str(text))
    if not match:
        raise ValueError(f"not a frequency: {text!r}")
    scale = {"": 1.0, "k": 1e3, "m": 1e6, "g": 1e9}[match.group(2).lower()]
    return int(round(float(match.group(1)) * scale))


def parse_range(text):
    parts = str(text).split(":")
    if len(parts) != 2:
        raise ValueError(f"a range is LOW:HIGH (e.g. 88M:108M), not {text!r}")
    lo, hi = parse_freq(parts[0]), parse_freq(parts[1])
    if lo <= 0 or hi <= lo:
        raise ValueError(f"a range needs high above low, not {text!r}")
    return lo, hi


def parse_latlon(text):
    parts = str(text).split(",")
    if len(parts) != 2:
        raise ValueError(f"a position is LAT,LON (e.g. 33.4484,-112.0740), not {text!r}")
    lat, lon = float(parts[0]), float(parts[1])
    if not -90.0 <= lat <= 90.0 or not -180.0 <= lon <= 180.0:
        raise ValueError(f"a position is out of range: {text!r}")
    return lat, lon


def parse_rtl_power(text):
    """Rows of rtl_power's CSV: date,time,lo,hi,step,samples,db,db,...

    The geometry is kept per row because a sweep over several tuner windows
    emits one row per window, and a caller must be able to tell them apart.
    """
    rows = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = [part.strip() for part in line.split(",")]
        if len(parts) < 7:
            continue
        try:
            lo = int(float(parts[2]))
            hi = int(float(parts[3]))
            step = int(float(parts[4]))
            samples = int(float(parts[5]))
            db = [float(value) for value in parts[6:] if value]
        except ValueError:
            continue
        if not db or step <= 0 or hi <= lo:
            continue
        rows.append(
            {
                "date": parts[0],
                "time": parts[1],
                "lo": lo,
                "hi": hi,
                "step": step,
                "samples": samples,
                "db": db,
            }
        )
    return rows


def build_sweep(rows):
    """One sweep from rtl_power's rows, stitching every tuner window.

    A range wider than the tuner's instantaneous bandwidth (about 2.5 MHz on
    this RTL-SDR) is logged as one row PER WINDOW, several times over for a
    multi-second integration. Keeping one window would silently report a
    quarter of the band asked for — measured 2026-11-23: a 20 MHz request
    produced 8 windows of 2.5 MHz, and the first version analysed the first.
    So rows are mapped onto one absolute-frequency grid (the finest step wins)
    and rows sharing a cell are averaged. A cell nothing covered stays `None`,
    which the detector treats as "no data" rather than as a quiet frequency.
    """
    if not rows:
        raise ValueError("rtl_power produced no bins")
    lo = min(row["lo"] for row in rows)
    hi = max(row["hi"] for row in rows)
    step = min(row["step"] for row in rows)
    if step <= 0 or hi <= lo:
        raise ValueError("rtl_power produced no usable geometry")
    count = int(math.ceil((hi - lo) / float(step)))
    cells = [[] for _ in range(count)]
    for row in rows:
        for index, value in enumerate(row["db"]):
            centre = row["lo"] + index * row["step"] + row["step"] / 2.0
            slot = int((centre - lo) // step)
            if 0 <= slot < count:
                cells[slot].append(value)
    averaged = [sum(cell) / len(cell) if cell else None for cell in cells]
    windows = {(row["lo"], row["hi"], row["step"]) for row in rows}
    return {
        "lo": lo,
        "hi": hi,
        "step": step,
        "db": averaged,
        "rows": len(rows),
        "samples": max(row["samples"] for row in rows),
        "at_ms": _row_time_ms(rows[0]),
        "windows": len(windows),
    }


def _row_time_ms(row):
    stamp = f"{row.get('date', '')} {row.get('time', '')}".strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return int(time.mktime(time.strptime(stamp, fmt)) * 1000)
        except ValueError:
            continue
    return int(time.time() * 1000)


# --- detection ---------------------------------------------------------------


def noise_floor(db):
    """Median and a robust deviation; a carrier must not move the floor."""
    values = [value for value in db if value is not None]
    if len(values) < 8:
        raise ValueError("not enough bins to find a floor")
    ordered = sorted(values)
    middle = len(ordered) // 2
    median = (
        ordered[middle]
        if len(ordered) % 2
        else (ordered[middle - 1] + ordered[middle]) / 2.0
    )
    # The spread is measured on the QUIET side of the median. A two-sided MAD
    # counts the carriers themselves as noise, and in an occupied band that
    # inflates the threshold until real stations are hidden: measured
    # 2026-11-23, the same 88-108 MHz sweep found ONE station at --gain 10
    # (sigma 6.7 dB, threshold +3.4 dB) and FIVE at --gain 0 (sigma 4.1).
    lower = sorted(median - value for value in values if value <= median)
    middle = len(lower) // 2
    mad = (
        lower[middle]
        if len(lower) % 2
        else (lower[middle - 1] + lower[middle]) / 2.0
    )
    return median, 1.4826 * mad


def find_emissions(sweep, snr_min=6.0, min_bins=2):
    """Runs of bins above the noise floor, described as emissions.

    The threshold is the larger of the caller's SNR floor and four robust
    deviations, because a noisy sweep raises its own floor and a fixed 6 dB
    would then report the noise as signal.
    """
    db = sweep["db"]
    floor, sigma = noise_floor(db)
    threshold = floor + max(float(snr_min), 4.0 * sigma)
    step = sweep["step"]
    lo = sweep["lo"]
    runs = []
    start = None
    last = None
    for index, value in enumerate(db):
        if value is not None and value >= threshold:
            if start is None:
                start = index
            elif index - last > 2:
                runs.append((start, last))
                start = index
            last = index
    if start is not None:
        runs.append((start, last))

    emissions = []
    for first, final in runs:
        if final - first + 1 < min_bins:
            continue
        values = [value for value in db[first : final + 1] if value is not None]
        if not values:
            continue
        peak = max(values)
        start_hz = lo + first * step
        end_hz = lo + (final + 1) * step
        emissions.append(
            {
                "freq_hz": int((start_hz + end_hz) / 2),
                "start_hz": int(start_hz),
                "end_hz": int(end_hz),
                "bandwidth_hz": int(end_hz - start_hz),
                "peak_db": round(peak, 2),
                "floor_db": round(floor, 2),
                "snr_db": round(peak - floor, 2),
                "bins": final - first + 1,
                "edge": first == 0 or final == len(db) - 1,
            }
        )
    emissions.sort(key=lambda item: item["snr_db"], reverse=True)
    return emissions, floor, sigma, threshold


# --- identification ----------------------------------------------------------


def load_bandplan(path):
    with open(path, encoding="utf-8") as handle:
        plan = json.load(handle)
    bands = plan.get("bands")
    if not isinstance(bands, list) or not bands:
        raise ValueError(f"{path} holds no bands")
    for band in bands:
        if band.get("kind") not in KINDS:
            raise ValueError(f"{path}: {band.get('service')!r} has an unknown kind")
    return plan


def match_band(plan, freq_hz, bandwidth_hz=0.0):
    """The allocation an emission falls in — a named channel first.

    A named channel is more specific than the allocation that contains it
    (NOAA weather sits inside the land-mobile VHF range, ADS-B inside DME),
    so channels are searched before bands. A tie between allocations is
    broken by the one the caller listed FIRST, which is why the table orders
    narrow services ahead of the wide ranges containing them.
    """
    lo = freq_hz - bandwidth_hz / 2.0
    hi = freq_hz + bandwidth_hz / 2.0
    span = max(1.0, hi - lo)

    # Nearest channel, not the first one within tolerance: NOAA's seven
    # channels are 25 kHz apart, so a tolerance of one channel matches the
    # neighbour too and "first wins" labels 162.475 as 162.450.
    nearest = None
    for band in plan["bands"]:
        for channel in band.get("channels") or []:
            distance = abs(freq_hz - channel["hz"])
            tolerance = max(bandwidth_hz / 2.0, 25000.0)
            if distance <= tolerance and (nearest is None or distance < nearest[0]):
                nearest = (distance, band, channel)
    if nearest is not None:
        _, band, channel = nearest
        entry = {key: band[key] for key in ("kind", "service", "lo_hz", "hi_hz")}
        entry["channel"] = channel.get("name", "")
        entry["decode"] = channel.get("decode") or band.get("decode", "")
        entry["overlap"] = 1.0
        return entry

    best = None
    for band in plan["bands"]:
        overlap = max(0.0, min(hi, band["hi_hz"]) - max(lo, band["lo_hz"]))
        if overlap <= 0:
            continue
        score = overlap / span
        if best is None or score > best["overlap"]:
            best = {
                "kind": band["kind"],
                "service": band["service"],
                "lo_hz": band["lo_hz"],
                "hi_hz": band["hi_hz"],
                "notes": band.get("notes", ""),
                "decode": band.get("decode", ""),
                "overlap": round(score, 3),
            }
    if best is None:
        return {
            "kind": "unknown",
            "service": "unallocated in this table",
            "overlap": 0.0,
            "notes": "the band plan is regional and curated; an unlisted emission is not necessarily unusual",
        }
    return best


def normalize_kind(text):
    value = re.sub(r"[^a-z0-9\- ]+", " ", str(text).lower()).strip()
    value = re.sub(r"\s+", " ", value)
    if value in KINDS:
        return value
    if value in KIND_ALIASES:
        return KIND_ALIASES[value]
    for alias, kind in KIND_ALIASES.items():
        if alias in value:
            return kind
    return "unknown"


def parse_model_reply(text):
    """A model's answer folded onto the closed vocabulary.

    Fences and prose around the object are tolerated because models emit them;
    an answer with no object at all is `unknown`, never a guess, and a kind the
    vocabulary does not contain is `unknown` rather than a new word.
    """
    raw = (text or "").strip()
    fenced = re.search(r"```(?:json)?\s*(.*?)```", raw, re.S)
    if fenced:
        raw = fenced.group(1).strip()
    start, end = raw.find("{"), raw.rfind("}")
    if start >= 0 and end > start:
        raw = raw[start : end + 1]
    data = {}
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            data = parsed
    except json.JSONDecodeError:
        data = {}

    kind = normalize_kind(data.get("kind") or data.get("class") or "")
    confidence = str(data.get("confidence") or "").strip().lower()
    if confidence not in {"high", "medium", "low"}:
        confidence = "low"
    reason = str(data.get("reason") or "").strip()[:240]
    if not data:
        reason = "the model did not answer with a classification"
    return {
        "kind": kind,
        "confidence": confidence,
        "service": str(data.get("service") or "").strip()[:120],
        "reason": reason,
        "source": "model",
    }


def ask_model(host, model, facts):
    body = {
        "model": model,
        "stream": False,
        "think": False,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": json.dumps(facts, sort_keys=True)},
        ],
        "options": {"temperature": 0, "num_predict": 220},
    }
    request = urllib.request.Request(
        host.rstrip("/") + "/api/chat",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=MODEL_TIMEOUT) as response:
            payload = json.load(response)
    except urllib.error.HTTPError as error:
        raise ModelError(f"the local model refused the turn (HTTP {error.code})") from error
    except (urllib.error.URLError, OSError) as error:
        raise ModelError(f"the local model did not answer ({error})") from error
    except json.JSONDecodeError as error:
        raise ModelError("the local model answered with something that is not JSON") from error
    content = ((payload.get("message") or {}).get("content") or "").strip()
    return parse_model_reply(content)


def app_data_dir():
    explicit = os.environ.get("THEDOREY_APP_DATA")
    if explicit:
        return explicit
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(
        os.path.expanduser("~"), ".local", "share"
    )
    return os.path.join(base, APP_ID)


def app_pref(key):
    """A read of the app's own setting, so this tool does not invent a second one."""
    path = os.path.join(app_data_dir(), "thedorey.db")
    try:
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2)
        try:
            row = connection.execute(
                "SELECT value FROM prefs WHERE key = ?", (key,)
            ).fetchone()
        finally:
            connection.close()
    except sqlite3.Error:
        return None
    return row[0] if row else None


def ollama_host(explicit=None):
    return (
        explicit
        or os.environ.get("THEDOREY_OLLAMA_URL")
        or app_pref("ollama_host")
        or DEFAULT_OLLAMA
    )


def ollama_model(explicit=None):
    return (
        explicit
        or os.environ.get("THEDOREY_OLLAMA_MODEL")
        or app_pref("ollama_model")
        or DEFAULT_MODEL
    )


# --- geometry and distance ---------------------------------------------------


def haversine_km(lat1, lon1, lat2, lon2):
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    )
    return 2.0 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def initial_bearing_deg(lat1, lon1, lat2, lon2):
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dlambda = math.radians(lon2 - lon1)
    y = math.sin(dlambda) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(
        dlambda
    )
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def circular_summary(headings_deg, weights):
    """Weighted circular mean, its spread, and the resultant length."""
    if not headings_deg:
        return None
    total = sum(weights)
    if total <= 0:
        return None
    sine = sum(
        weight * math.sin(math.radians(heading))
        for heading, weight in zip(headings_deg, weights)
    )
    cosine = sum(
        weight * math.cos(math.radians(heading))
        for heading, weight in zip(headings_deg, weights)
    )
    if abs(sine) < 1e-12 and abs(cosine) < 1e-12:
        return None
    bearing = (math.degrees(math.atan2(sine, cosine)) + 360.0) % 360.0
    resultant = min(1.0, math.hypot(sine, cosine) / total)
    spread = math.degrees(math.sqrt(max(0.0, -2.0 * math.log(max(resultant, 1e-12)))))
    return bearing, spread, resultant


def path_loss_distance_m(freq_hz, rssi_dbm, tx_dbm, exponent):
    """Log-distance distance from a received level, referenced at 1 m.

    At exponent 2 this is the free-space formula; any other exponent is the
    operator's model of the environment, which is why the answer is a band.
    """
    wavelength = 299792458.0 / float(freq_hz)
    rssi_at_1m = tx_dbm + 20.0 * math.log10(wavelength / (4.0 * math.pi))
    return 10.0 ** ((rssi_at_1m - rssi_dbm) / (10.0 * exponent))


def distance_band(freq_hz, rssi_dbm, tx_dbm, exponent, sigma_db, exponent_sigma):
    point = path_loss_distance_m(freq_hz, rssi_dbm, tx_dbm, exponent)
    near = path_loss_distance_m(
        freq_hz, rssi_dbm + sigma_db, tx_dbm, max(1.6, exponent - exponent_sigma)
    )
    far = path_loss_distance_m(
        freq_hz, rssi_dbm - sigma_db, tx_dbm, exponent + exponent_sigma
    )
    return point, min(near, far), max(near, far)


def df_solution(records, freq_hz, tolerance_hz, min_bearings=4, max_spread_deg=45.0):
    picked = [
        record
        for record in records
        if record.get("heading_deg") is not None
        and abs(int(record.get("freq_hz", 0)) - freq_hz) <= tolerance_hz
    ]
    if len(picked) < min_bearings:
        return {
            "n": len(picked),
            "bearing_deg": None,
            "reason": (
                f"{len(picked)} bearing observation(s) of this frequency — a bearing "
                f"needs at least {min_bearings} (turn a directional antenna and record "
                "each one with --heading)"
            ),
        }
    headings = [float(record["heading_deg"]) % 360.0 for record in picked]
    weights = [max(float(record.get("snr_db") or 0.0), 0.1) for record in picked]
    summary = circular_summary(headings, weights)
    if summary is None:
        return {
            "n": len(picked),
            "bearing_deg": None,
            "reason": (
                "the headings cancel out — the sightings disagree by more than "
                "±45°, so there is no peak to point at"
            ),
        }
    bearing, spread, _ = summary
    if spread > max_spread_deg:
        return {
            "n": len(picked),
            "bearing_deg": None,
            "spread_deg": round(spread, 1),
            "reason": (
                f"the {len(picked)} sightings disagree by ±{spread:.0f}° — either the "
                "antenna was not aimed, or more than one transmitter is on this "
                "frequency; this is not a bearing"
            ),
        }
    confidence = (
        "high"
        if len(picked) >= 8 and spread <= 15
        else "medium"
        if len(picked) >= 6 and spread <= 30
        else "low"
    )
    return {
        "n": len(picked),
        "bearing_deg": round(bearing, 1),
        "spread_deg": round(spread, 1),
        "confidence": confidence,
        "reason": "weighted by each sighting's signal over the noise floor",
    }


# --- presentation ------------------------------------------------------------


def fmt_hz(hz):
    hz = float(hz)
    if hz >= 1e9:
        return f"{hz / 1e9:.4f} GHz"
    if hz >= 1e6:
        return f"{hz / 1e6:.3f} MHz"
    if hz >= 1e3:
        return f"{hz / 1e3:.1f} kHz"
    return f"{hz:.0f} Hz"


def fmt_distance(metres):
    if metres >= 1000.0:
        return f"{metres / 1000.0:.1f} km"
    return f"{metres:.0f} m"


def append_records(path, records, fresh=False):
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    with open(path, "w" if fresh else "a", encoding="utf-8") as handle:
        for record in records:
            handle.write(json.dumps(record, sort_keys=True) + "\n")


def read_records(path):
    records = []
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(record, dict):
                    records.append(record)
    except OSError as error:
        raise ValueError(f"cannot read {path}: {error}") from error
    return records


# --- sensing -----------------------------------------------------------------


def run_rtl_power(lo, hi, step, seconds, gain, ppm, device, out_csv):
    binary = shutil.which("rtl_power")
    if not binary:
        raise SensorError(
            "rtl_power is not installed (apt install rtl-sdr) — there is no sensor here"
        )
    if step <= 0 or step > 2_800_000:
        raise ValueError("a step must be above 0 and at most 2.8 MHz (the tuner's bandwidth)")
    command = [
        binary,
        "-f",
        f"{lo}:{hi}:{step}",
        # `-i` is the integration for a FULL sweep, not per window: at 1 s the
        # tuner cannot walk 8 windows, and rtl_power re-logs the FIRST one for
        # ever (measured 2026-11-23: six rows, all 88.0-90.5 MHz). The exit
        # timer takes two sweeps so a partial first pass cannot decide the
        # answer, and stitching merges them.
        "-i",
        str(max(1, int(round(seconds)))),
        "-e",
        str(max(2, int(round(seconds * 2)))),
        "-d",
        str(device),
    ]
    if gain:
        command += ["-g", str(gain)]
    if ppm:
        command += ["-p", str(ppm)]
    command.append(out_csv)
    budget = seconds * 2 + 40
    try:
        finished = subprocess.run(
            command, capture_output=True, text=True, timeout=budget
        )
    except subprocess.TimeoutExpired as error:
        raise SensorError(f"rtl_power did not finish within {budget:.0f}s") from error
    except OSError as error:
        raise SensorError(f"rtl_power could not start: {error}") from error
    try:
        with open(out_csv, encoding="utf-8", errors="replace") as handle:
            text = handle.read()
    except OSError:
        text = ""
    if finished.returncode != 0 or not text.strip():
        tail = " / ".join((finished.stderr or "").strip().splitlines()[-2:])
        raise SensorError(
            "rtl_power could not sweep"
            + (f": {tail}" if tail else " (is another process holding the dongle?)")
        )
    return text


# --- commands ----------------------------------------------------------------


def collect_rtl(args, plan):
    """One rtl_power sweep, collected: no printing and no file writes."""
    lo, hi = parse_range(args.range)
    step = parse_freq(args.step)
    handle, csv_path = tempfile.mkstemp(prefix="sigint-", suffix=".csv")
    os.close(handle)
    try:
        text = run_rtl_power(
            lo, hi, step, args.seconds, args.gain, args.ppm, args.device, csv_path
        )
        sweep = build_sweep(parse_rtl_power(text))
    finally:
        try:
            os.unlink(csv_path)
        except OSError:
            pass

    emissions, floor, sigma, threshold = find_emissions(
        sweep, snr_min=args.snr, min_bins=args.min_bins
    )
    host = ollama_host(args.model_host)
    model = ollama_model(args.model) if args.model else ""
    records = []
    model_budget = max(0, args.max_model)
    for emission in emissions:
        band = match_band(plan, emission["freq_hz"], emission["bandwidth_hz"])
        record = {
            "schema": SCHEMA,
            "at_ms": sweep["at_ms"],
            "sensor": "rtl_power",
            "region": plan.get("region", ""),
            "freq_hz": emission["freq_hz"],
            "bandwidth_hz": emission["bandwidth_hz"],
            "peak_db": emission["peak_db"],
            "floor_db": emission["floor_db"],
            "snr_db": emission["snr_db"],
            "level_scale": "rtl_power_db",
            "bins": emission["bins"],
            "edge": emission["edge"],
            "sweep": {
                "lo_hz": sweep["lo"],
                "hi_hz": sweep["hi"],
                "step_hz": sweep["step"],
                "rows": sweep["rows"],
            },
            "band": {
                "kind": band["kind"],
                "service": band["service"],
                "overlap": band["overlap"],
            },
        }
        if band.get("channel"):
            record["band"]["channel"] = band["channel"]
        if band.get("decode"):
            record["band"]["decode"] = band["decode"]
        if args.cal_db is not None:
            record["peak_dbm"] = round(emission["peak_db"] + args.cal_db, 2)
        if args.heading is not None:
            record["heading_deg"] = round(args.heading % 360.0, 1)
        if args.rx:
            lat, lon = parse_latlon(args.rx)
            record["rx"] = {"lat": lat, "lon": lon}
            record["rx_source"] = "operator"

        if model and model_budget > 0:
            facts = {
                "frequency_hz": record["freq_hz"],
                "frequency": fmt_hz(record["freq_hz"]),
                "bandwidth_hz": record["bandwidth_hz"],
                "snr_db": record["snr_db"],
                "band_kind": band["kind"],
                "band_service": band["service"],
                "band_channel": band.get("channel", ""),
                "region": plan.get("region", ""),
                "level_scale": "decibels relative to full scale, not dBm",
            }
            try:
                record["inference"] = ask_model(host, model, facts)
            except ModelError as error:
                record["inference"] = {
                    "kind": "unknown",
                    "confidence": "low",
                    "reason": str(error),
                    "source": "model",
                }
            model_budget -= 1
        records.append(record)

    info = {
        "sensor": "rtl_power",
        "lo_hz": sweep["lo"],
        "hi_hz": sweep["hi"],
        "step_hz": sweep["step"],
        "bins": len(sweep["db"]),
        "rows": sweep["rows"],
        "floor_db": round(floor, 2),
        "sigma_db": round(sigma, 2),
        "threshold_db": round(threshold, 2),
    }
    return records, info


def print_scan(records, info):
    if info["sensor"] == "dvb":
        print(
            f"ATSC muxes: {info['muxes']} target(s) on adapter(s) "
            f"{', '.join(info['adapters'])} · {info['locked']} locked"
        )
        for record in records:
            label = f"RF{record['rf']}" if record.get("rf") else ""
            if record.get("locked"):
                level = record.get("signal_dbm")
                shown = f"{level:.1f} dBm" if level is not None else "level not reported"
                print(
                    f"  {label:>4}  {fmt_hz(record['freq_hz']):>12}  lock  {shown:>16}  "
                    f"C/N {record.get('snr_db') or 0:.1f} dB  {record['band']['service']}"
                )
            else:
                print(
                    f"  {label:>4}  {fmt_hz(record['freq_hz']):>12}  "
                    "no lock — nothing on this mux"
                )
        return
    print(
        f"sweep {fmt_hz(info['lo_hz'])}–{fmt_hz(info['hi_hz'])} · "
        f"floor {info['floor_db']:.1f} dB · sigma {info['sigma_db']:.2f} dB · "
        f"threshold {info['threshold_db']:.1f} dB · {info['bins']} bins in {info['rows']} row(s)"
    )
    # The RTL-SDR is an 8-bit receiver: with automatic gain a strong band
    # pushes the floor to full scale and every weak station is compressed
    # into it (bench 2026-11-23: floor -2.3 dB, ONE station visible across
    # 88-108 MHz). Saying so is the difference between a quiet band and a
    # deaf one, and the fix is one flag.
    if info["floor_db"] > -6.0:
        print(
            f"  ! the tuner is near full scale (floor {info['floor_db']:.1f} dB): automatic gain "
            "has compressed the band, so weak carriers read as noise — "
            "pass --gain 0 and sweep again (measured on this box: 5 stations "
            "visible at 0 dB where automatic gain showed 1)"
        )
    if not records:
        print("no emission rose above that threshold")
        return
    print(f"{len(records)} emission(s):")
    for record in sorted(records, key=lambda item: item["freq_hz"]):
        band = record["band"]
        extra = f" · {band['channel']}" if band.get("channel") else ""
        star = " (touches the edge of the sweep)" if record.get("edge") else ""
        print(
            f"  {fmt_hz(record['freq_hz']):>12}  "
            f"{fmt_hz(record['bandwidth_hz']):>10}  "
            f"+{record['snr_db']:5.1f} dB  "
            f"{band['kind']:<16} {band['service']}{extra}{star}"
        )
        inference = record.get("inference")
        if inference:
            print(
                f"      model: {inference['kind']} ({inference['confidence']}) — "
                f"{inference.get('service') or inference['reason']}"
            )


def sweep_records(args, plan):
    require_measurement_range(args)
    if getattr(args, "sensor", "rtl") == "dvb":
        records, info = collect_dvb(args, plan)
    else:
        records, info = collect_rtl(args, plan)
    if args.json:
        for record in records:
            print(json.dumps(record, sort_keys=True))
    else:
        print_scan(records, info)
    if records:
        append_records(args.out, records, fresh=args.fresh)
        if not args.json:
            print(f"recorded {len(records)} observation(s) in {args.out}")
    return 0


# --- the ATSC sensor ---------------------------------------------------------

ATSC_SCAN_FILE = "/usr/share/dvb/atsc/us-ATSC-center-frequencies-8VSB"
# The allocator's blocks; RF 14-69 is contiguous in the distro's own file
# (RF 37 included — it is reserved for radio astronomy, not absent from the
# numbering, and whether anything is ON it is what a scan measures).
ATSC_SPANS = (
    (2, 4, 57_000_000),
    (5, 6, 79_000_000),
    (7, 13, 177_000_000),
    (14, 69, 473_000_000),
)
# The distro's file is 28.615 kHz ABOVE the arithmetic centre (where the 8VSB
# pilot sits), and that file is what the tuner is actually given: measured
# 2026-11-23, channel 2 is 57028615 there, not 57000000. A fallback that
# disagreed would tune a slightly different frequency than the system file for
# the same channel, so the two answer the same number.
ATSC_CENTRE_OFFSET_HZ = 28_615


def atsc_center_hz(channel):
    """US ATSC RF channel → the frequency the tuner wants (the centre)."""
    for first, last, base in ATSC_SPANS:
        if first <= channel <= last:
            return base + (channel - first) * 6_000_000 + ATSC_CENTRE_OFFSET_HZ
    raise ValueError(f"RF {channel} is not a US ATSC channel (2-69)")


def system_atsc_centers(path=ATSC_SCAN_FILE):
    """The distro's own centre list, in channel order (channel 2 first)."""
    try:
        with open(path, encoding="utf-8") as handle:
            return [
                int(line.split("=", 1)[1])
                for line in handle
                if line.strip().startswith("FREQUENCY")
            ]
    except (OSError, IndexError, ValueError):
        return []


def mux_targets(args):
    centers = system_atsc_centers()

    def centre(rf):
        if 2 <= rf <= 69 and 2 + len(centers) > rf:
            return centers[rf - 2]
        return atsc_center_hz(rf)

    targets = []
    if args.muxes:
        for raw in (part.strip() for part in args.muxes.split(",")):
            if not raw:
                continue
            if raw.isdigit():
                rf = int(raw)
                targets.append({"rf": rf, "hz": centre(rf)})
            else:
                targets.append({"rf": None, "hz": parse_freq(raw)})
        if targets:
            return targets
    if args.range:
        lo, hi = parse_range(args.range)
        for rf in range(2, 70):
            hz = centre(rf)
            if lo <= hz + 3_000_000 and hz - 3_000_000 <= hi:
                targets.append({"rf": rf, "hz": hz})
        if targets:
            return targets
        raise ValueError("no US ATSC channel falls inside that range")
    raise ValueError("the dvb sensor needs --muxes (e.g. 8,18,20,29) or a --range")


_ZAP_LOCK = re.compile(r"Lock\s+\((0x[0-9a-fA-F]{2})\)")
_ZAP_SIGNAL = re.compile(r"Signal=\s*(-?[0-9.]+)\s*dBm")
_ZAP_CN = re.compile(r"C/N=\s*(-?[0-9.]+)\s*dB")


def parse_zap_lock(text):
    """`Lock (0x1f) Signal= -48.00dBm C/N= 23.39dB` from dvbv5-zap."""
    statuses = _ZAP_LOCK.findall(text or "")
    signals = _ZAP_SIGNAL.findall(text or "")
    ratios = _ZAP_CN.findall(text or "")
    return {
        "locked": bool(statuses) and statuses[-1].lower() != "0x00",
        "signal_dbm": float(signals[-1]) if signals else None,
        "cn_db": float(ratios[-1]) if ratios else None,
    }


def write_zap_config(target, path):
    """A one-channel channels.conf. The spelling is `VSB/8`, not `VSB_8`."""
    name = f"RF{target['rf']}" if target.get("rf") else "SIGINT"
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(
            f"[{name}]\n\tDELIVERY_SYSTEM = ATSC\n\tFREQUENCY = {target['hz']}\n"
            "\tMODULATION = VSB/8\n\tINVERSION = AUTO\n"
        )
    return name


def run_dvb_mux(adapter, target, seconds):
    """Tune one mux with its own channels file and read the lock statistics.

    `dvbv5-zap -x` tunes and exits, and the frontend is RELEASED when it does —
    so the tune and the measurement are one process. `dvb-fe-tool -m` monitors
    an already-streaming frontend and cannot tune, which made it useless here
    (measured 2026-11-23).
    """
    binary = shutil.which("dvbv5-zap")
    if not binary:
        raise SensorError(
            "dvbv5-zap is not installed (apt install dvb-tools) — no ATSC sensor here"
        )
    handle, config = tempfile.mkstemp(prefix="sigint-", suffix=".conf")
    os.close(handle)
    try:
        name = write_zap_config(target, config)
        command = [
            binary,
            "-a",
            str(adapter),
            "-f",
            "0",
            "-c",
            config,
            "-t",
            str(max(3, int(round(seconds)))),
            "-x",
            name,
        ]
        try:
            finished = subprocess.run(
                command, capture_output=True, text=True, timeout=max(10.0, seconds * 2 + 8)
            )
        except subprocess.TimeoutExpired as error:
            raise SensorError(
                f"dvbv5-zap did not finish within its budget on adapter {adapter}"
            ) from error
        return parse_zap_lock((finished.stdout or "") + "\n" + (finished.stderr or ""))
    finally:
        try:
            os.unlink(config)
        except OSError:
            pass


def collect_dvb(args, plan):
    targets = mux_targets(args)
    adapters = [part.strip() for part in str(args.adapter).split(",") if part.strip()]
    at_ms = int(time.time() * 1000)
    records = []
    for adapter in adapters:
        for target in targets:
            stats = run_dvb_mux(adapter, target, args.seconds)
            band = match_band(plan, target["hz"], 6_000_000)
            record = {
                "schema": SCHEMA,
                "at_ms": at_ms,
                "sensor": "dvb",
                "region": plan.get("region", ""),
                "freq_hz": int(target["hz"]),
                "bandwidth_hz": 6_000_000,
                "adapter": adapter,
                "locked": stats["locked"],
                "signal_dbm": stats["signal_dbm"],
                "snr_db": stats["cn_db"],
                "level_scale": "dvb_dbm",
                "band": {
                    "kind": band["kind"],
                    "service": band["service"],
                    "overlap": band["overlap"],
                },
            }
            if target.get("rf"):
                record["rf"] = target["rf"]
            if band.get("decode"):
                record["band"]["decode"] = band["decode"]
            if args.heading is not None:
                record["heading_deg"] = round(args.heading % 360.0, 1)
            if args.rx:
                lat, lon = parse_latlon(args.rx)
                record["rx"] = {"lat": lat, "lon": lon}
            records.append(record)
    info = {
        "sensor": "dvb",
        "muxes": len(targets),
        "adapters": adapters,
        "locked": sum(1 for record in records if record.get("locked")),
    }
    return records, info


# --- surveys ----------------------------------------------------------------


def snapshot_of(records, info, at_ms):
    """The comparable part of a measurement: what was on the air.

    An unlocked ATSC mux is a measurement ("nothing there") but not an
    emission, so it stays in the record and out of the snapshot.
    """
    emissions = []
    for record in records:
        if record.get("locked") is False:
            continue
        band = record.get("band") or {}
        emissions.append(
            {
                "freq_hz": int(record["freq_hz"]),
                "bandwidth_hz": int(record.get("bandwidth_hz") or 0),
                "kind": band.get("kind", "unknown"),
                "service": band.get("service", ""),
                "snr_db": record.get("snr_db"),
                "signal_dbm": record.get("signal_dbm"),
            }
        )
    emissions.sort(key=lambda item: item["freq_hz"])
    return {
        "schema": SCHEMA,
        "at_ms": at_ms,
        "sensor": info.get("sensor", ""),
        "info": info,
        "emissions": emissions,
    }


def diff_snapshots(previous, current, tolerance_hz=50_000.0, delta_db=3.0):
    """What appeared, vanished or changed between two snapshots.

    Matching is nearest-frequency inside a tolerance, never position: a sweep
    that starts one bin later would otherwise report every emission as both
    new and gone.
    """
    old = list((previous or {}).get("emissions") or [])
    new = list((current or {}).get("emissions") or [])
    used = set()
    appeared = []
    matched = []
    for item in new:
        best = None
        for index, other in enumerate(old):
            if index in used:
                continue
            gap = abs(float(item.get("freq_hz", 0)) - float(other.get("freq_hz", 0)))
            if gap <= tolerance_hz and (best is None or gap < best[0]):
                best = (gap, index)
        if best is None:
            appeared.append(item)
            continue
        used.add(best[1])
        other = old[best[1]]
        delta = None
        if item.get("snr_db") is not None and other.get("snr_db") is not None:
            delta = round(float(item["snr_db"]) - float(other["snr_db"]), 1)
        matched.append(
            {
                "freq_hz": item["freq_hz"],
                "kind": item.get("kind", "unknown"),
                "delta_db": delta,
            }
        )
    vanished = [other for index, other in enumerate(old) if index not in used]
    changed = [
        row for row in matched if row["delta_db"] is not None and abs(row["delta_db"]) >= delta_db
    ]
    return {"appeared": appeared, "vanished": vanished, "changed": changed, "matched": matched}


def latest_snapshot(directory):
    try:
        names = sorted(name for name in os.listdir(directory) if name.endswith(".json"))
    except OSError:
        return None
    if not names:
        return None
    try:
        with open(os.path.join(directory, names[-1]), encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def prune_snapshots(directory, keep):
    if keep <= 0:
        return []
    try:
        names = sorted(name for name in os.listdir(directory) if name.endswith(".json"))
    except OSError:
        return []
    stale = names[:-keep] if len(names) > keep else []
    for name in stale:
        try:
            os.unlink(os.path.join(directory, name))
        except OSError:
            pass
    return stale


def print_diff(diff, previous):
    when = previous.get("at_ms")
    if when:
        minutes = max(0, int((time.time() * 1000 - int(when)) / 60_000))
        print(
            f"  previous snapshot {time.strftime('%Y-%m-%d %H:%MZ', time.gmtime(int(when) / 1000.0))}"
            f" ({minutes} min earlier)"
        )
    for item in diff["appeared"]:
        print(f"  + {fmt_hz(item['freq_hz'])}  {item.get('kind')}  {item.get('service', '')}")
    for item in diff["vanished"]:
        print(f"  - {fmt_hz(item['freq_hz'])}  {item.get('kind')}  {item.get('service', '')}")
    for row in diff["changed"]:
        print(f"  ~ {fmt_hz(row['freq_hz'])}  {row['delta_db']:+.1f} dB")
    if not (diff["appeared"] or diff["vanished"] or diff["changed"]):
        print("  nothing changed since the previous snapshot")


def cmd_survey(args):
    plan = load_bandplan(args.bandplan)
    require_measurement_range(args)
    try:
        if args.sensor == "dvb":
            records, info = collect_dvb(args, plan)
        else:
            records, info = collect_rtl(args, plan)
    except SensorError as error:
        return die(str(error), 3)
    at_ms = int(time.time() * 1000)
    snapshot = snapshot_of(records, info, at_ms)
    previous = latest_snapshot(args.dir)
    os.makedirs(args.dir, exist_ok=True)
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime(at_ms / 1000.0))
    path = os.path.join(args.dir, stamp + ".json")
    suffix = 2
    while os.path.exists(path):
        path = os.path.join(args.dir, f"{stamp}-{suffix}.json")
        suffix += 1
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(snapshot, handle, sort_keys=True, indent=1)
    prune_snapshots(args.dir, args.keep)
    diff = (
        diff_snapshots(previous, snapshot, parse_freq(args.tol), args.delta_db)
        if previous
        else None
    )
    if args.json:
        print(
            json.dumps(
                {
                    "snapshot": os.path.basename(path),
                    "emissions": len(snapshot["emissions"]),
                    "diff": diff,
                },
                sort_keys=True,
            )
        )
    else:
        print(f"survey {stamp} · {len(snapshot['emissions'])} emission(s) · {info['sensor']}")
        # A survey runs unattended, so the one warning that says the BAND did
        # not change but the RECEIVER did has to be on its own output: at
        # automatic gain this tuner's floor sits near full scale, weak carriers
        # vanish and reappear between passes, and a diff then reports a quiet
        # band as churn (measured 2026-11-23: 7 emissions then 5, with one of
        # each appearing and vanishing on a band where nothing was switched on).
        floor = info.get("floor_db")
        if info["sensor"] == "rtl_power" and floor is not None and floor > -6.0:
            print(
                f"  ! the tuner is near full scale (floor {floor:.1f} dB): automatic gain "
                "compresses the band, so a diff taken this way reports weak carriers as "
                "coming and going — pin --gain 0 for a survey you intend to trust"
            )
        if diff is None:
            print("  first snapshot — nothing to compare")
        else:
            print_diff(diff, previous)
        print(f"  wrote {path}")
    if args.fail_on_new and diff and diff["appeared"]:
        return 1
    return 0


def require_measurement_range(args):
    """`--range` belongs to the rtl sensor; the dvb one names ATSC muxes.

    It is checked here rather than by the parser because which flag is required
    depends on `--sensor`: making `--range` required in argparse rejected
    `scan --sensor dvb --muxes 18,33` before the command ever saw it (benched
    2026-11-23 — the dvb scan could not run at all).
    """
    if getattr(args, "sensor", "rtl") == "dvb":
        return
    if not args.range:
        raise ValueError(
            "the rtl sensor needs --range (e.g. 88M:108M); the dvb sensor takes "
            "--muxes (e.g. 18,33,37)"
        )


def add_measurement_args(parser):
    parser.add_argument(
        "--range",
        default="",
        help="LOW:HIGH for the rtl sensor, e.g. 88M:108M (dvb takes --muxes)",
    )
    parser.add_argument("--sensor", choices=("rtl", "dvb"), default="rtl",
                        help="rtl = wideband sweep, dvb = ATSC mux lock (default rtl)")
    parser.add_argument("--step", default="25k", help="bin size (default 25k)")
    parser.add_argument("--seconds", type=float, default=6.0, help="integration (default 6)")
    parser.add_argument("--gain", default="", help="tuner gain in dB (default: automatic)")
    parser.add_argument("--ppm", default="", help="frequency correction in ppm")
    parser.add_argument("--device", default="0", help="rtl-sdr device index or serial")
    parser.add_argument("--adapter", default="0", help="dvb adapter(s), comma separated")
    parser.add_argument("--muxes", default="", help="dvb ATSC RF channels or frequencies, comma separated")
    parser.add_argument("--snr", type=float, default=6.0, help="minimum SNR over the floor")
    parser.add_argument("--min-bins", type=int, default=2, help="narrowest emission to keep")
    parser.add_argument("--cal-db", type=float, default=None,
                        help="offset from the logger's scale to dBm, if measured")
    parser.add_argument("--heading", type=float, default=None,
                        help="antenna heading for this sweep (degrees true), for df")
    parser.add_argument("--rx", default="", help="receiver position LAT,LON")
    parser.add_argument("--model", nargs="?", const=DEFAULT_MODEL, default=None,
                        help="also ask the local model (optionally naming one)")
    parser.add_argument("--model-host", default=None, help="Ollama base URL")
    parser.add_argument("--max-model", type=int, default=3,
                        help="how many emissions to send to the model (default 3)")


def cmd_scan(args):
    plan = load_bandplan(args.bandplan)
    try:
        return sweep_records(args, plan)
    except SensorError as error:
        return die(str(error), 3)
    except ValueError as error:
        return die(str(error), 1)


def cmd_identify(args):
    plan = load_bandplan(args.bandplan)
    try:
        freq = parse_freq(args.freq)
        bandwidth = parse_freq(args.bw) if args.bw else 0
    except ValueError as error:
        return die(str(error), 1)
    band = match_band(plan, freq, bandwidth)
    result = {
        "freq_hz": freq,
        "freq": fmt_hz(freq),
        "bandwidth_hz": bandwidth,
        "band": band,
    }
    if args.model:
        facts = {
            "frequency_hz": freq,
            "frequency": fmt_hz(freq),
            "bandwidth_hz": bandwidth,
            "band_kind": band["kind"],
            "band_service": band["service"],
            "band_channel": band.get("channel", ""),
            "region": plan.get("region", ""),
            "level_scale": "no level measured — this is a frequency question only",
        }
        try:
            result["inference"] = ask_model(
                ollama_host(args.model_host), ollama_model(args.model), facts
            )
        except ModelError as error:
            result["inference"] = {
                "kind": "unknown",
                "confidence": "low",
                "reason": str(error),
                "source": "model",
            }
    if args.json:
        print(json.dumps(result, sort_keys=True))
    else:
        print(f"{result['freq']}  ({fmt_hz(bandwidth)} wide)" if bandwidth else result["freq"])
        print(f"  allocation: {band['service']}  [{band['kind']}]")
        if band.get("channel"):
            print(f"  named channel: {band['channel']}")
        if band.get("notes"):
            print(f"  note: {band['notes']}")
        if band.get("decode"):
            print(f"  decode with: {band['decode']}")
        inference = result.get("inference")
        if inference:
            print(
                f"  model (inference, not a measurement): {inference['kind']} "
                f"({inference['confidence']}) — {inference.get('service') or inference['reason']}"
            )
    return 0


def cmd_df(args):
    try:
        freq = parse_freq(args.freq)
        tolerance = parse_freq(args.tol)
    except ValueError as error:
        return die(str(error), 1)
    try:
        records = read_records(args.file)
    except ValueError as error:
        return die(str(error), 1)
    solution = df_solution(records, freq, tolerance)
    if args.json:
        print(json.dumps(solution, sort_keys=True))
    else:
        print(f"direction finding on {fmt_hz(freq)} from {args.file}")
        if solution["bearing_deg"] is None:
            print(f"  no bearing: {solution['reason']}")
        else:
            print(
                f"  bearing {solution['bearing_deg']:.0f}° ± {solution['spread_deg']:.0f}° "
                f"from {solution['n']} sightings ({solution['confidence']} confidence)"
            )
            print("  a single receiver cannot do better without a known transmitter site")
    return 0 if solution.get("bearing_deg") is not None else 1


def cmd_bearing(args):
    try:
        rx_lat, rx_lon = parse_latlon(args.rx)
        tx_lat, tx_lon = parse_latlon(args.tx)
    except ValueError as error:
        return die(str(error), 1)
    distance = haversine_km(rx_lat, rx_lon, tx_lat, tx_lon)
    heading = initial_bearing_deg(rx_lat, rx_lon, tx_lat, tx_lon)
    back = initial_bearing_deg(tx_lat, tx_lon, rx_lat, rx_lon)
    result = {
        "rx": {"lat": rx_lat, "lon": rx_lon},
        "tx": {"lat": tx_lat, "lon": tx_lon},
        "bearing_deg": round(heading, 1),
        "back_bearing_deg": round(back, 1),
        "distance_m": round(distance * 1000.0, 1),
        "distance": fmt_distance(distance * 1000.0),
        "source": "geometry — both positions are known, nothing was measured",
    }
    if args.json:
        print(json.dumps(result, sort_keys=True))
    else:
        print(
            f"bearing {heading:.0f}° (back {back:.0f}°) · {fmt_distance(distance * 1000.0)} "
            "— great-circle geometry from the two positions"
        )
    return 0


def cmd_distance(args):
    try:
        freq = parse_freq(args.freq)
    except ValueError as error:
        return die(str(error), 1)
    if args.tx_dbm is None:
        return die(
            "a distance needs the transmitter's power (--tx-dbm): received level alone "
            "cannot separate a weak nearby emitter from a strong distant one",
            1,
        )
    if not 1.0 <= args.exponent <= 6.0:
        return die("the path-loss exponent is a number between 1 and 6", 1)
    point, near, far = distance_band(
        freq,
        args.rssi_dbm,
        args.tx_dbm,
        args.exponent,
        max(0.1, args.sigma_db),
        max(0.0, args.exponent_sigma),
    )
    result = {
        "freq_hz": freq,
        "rssi_dbm": args.rssi_dbm,
        "tx_dbm": args.tx_dbm,
        "exponent": args.exponent,
        "sigma_db": args.sigma_db,
        "distance_m": round(point, 1),
        "band_m": [round(near, 1), round(far, 1)],
        "distance": fmt_distance(point),
        "source": (
            "RSSI path loss — a range band, not a fix: the transmitter's power and the "
            "environment are assumptions, and an uncalibrated receiver adds its own error"
        ),
    }
    if not args.calibrated:
        result["warning"] = (
            "the received level was not declared calibrated; an RTL-SDR reports dB "
            "relative to full scale, so pass --calibrated only if --rssi-dbm came from a "
            "calibrated measurement"
        )
    if args.json:
        print(json.dumps(result, sort_keys=True))
    else:
        print(
            f"≈ {fmt_distance(point)} (band {fmt_distance(near)} – {fmt_distance(far)}) "
            f"at {fmt_hz(freq)}, {args.tx_dbm:+.0f} dBm tx, n={args.exponent:.1f}"
        )
        print("  a range band, not a fix — power and environment are assumptions here")
        if result.get("warning"):
            print(f"  ! {result['warning']}")
    return 0


def cmd_report(args):
    try:
        records = read_records(args.file)
    except ValueError as error:
        return die(str(error), 1)
    if not records:
        print(f"no observations in {args.file}")
        return 0
    counts = {}
    for record in records:
        kind = ((record.get("band") or {}).get("kind")) or "unknown"
        counts[kind] = counts.get(kind, 0) + 1
    top = sorted(records, key=lambda item: item.get("snr_db") or 0.0, reverse=True)[:10]
    with_heading = sum(1 for record in records if record.get("heading_deg") is not None)
    print(f"SIGINT record: {len(records)} observation(s) in {args.file}")
    print("  kinds: " + ", ".join(f"{kind} {count}" for kind, count in sorted(counts.items())))
    print("  strongest:")
    for record in top:
        band = record.get("band") or {}
        print(
            f"    {fmt_hz(record.get('freq_hz', 0)):>12}  "
            f"+{float(record.get('snr_db') or 0):5.1f} dB  "
            f"{band.get('kind', 'unknown'):<16} {band.get('service', '')}"
        )
    if with_heading:
        print(f"  {with_heading} observation(s) carry an antenna heading, so `df` can use them")
    return 0


def build_parser():
    here = os.path.dirname(os.path.abspath(__file__))
    parser = argparse.ArgumentParser(
        prog="sigint.py",
        description=(
            "Sweep, identify and locate radio emissions with rtl_power and the local "
            "model. Receive only; a range from RSSI is a band, never a fix."
        ),
    )
    parser.add_argument(
        "--bandplan",
        default=os.path.join(here, "sigint-bandplan.json"),
        help="band plan table (default: beside this script)",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    scan = subparsers.add_parser("scan", help="sweep with rtl_power and record emissions")
    add_measurement_args(scan)
    scan.add_argument("--out", default="sigint-out/observations.jsonl")
    scan.add_argument("--fresh", action="store_true", help="replace the record instead of appending")
    scan.add_argument("--json", action="store_true", help="print records as JSON lines")
    scan.set_defaults(func=cmd_scan)

    survey = subparsers.add_parser(
        "survey", help="measure, keep a snapshot, and diff it against the last one"
    )
    add_measurement_args(survey)
    survey.add_argument("--dir", default="sigint-out/surveys", help="snapshot directory")
    survey.add_argument("--keep", type=int, default=30, help="snapshots to keep (default 30)")
    survey.add_argument("--tol", default="50k",
                        help="frequency tolerance when matching snapshots (default 50k)")
    survey.add_argument("--delta-db", type=float, default=3.0,
                        help="level change worth reporting, in dB (default 3)")
    survey.add_argument("--fail-on-new", action="store_true",
                        help="exit 1 when an emission appeared that was not there before")
    survey.add_argument("--json", action="store_true", help="print the diff as one JSON object")
    survey.set_defaults(func=cmd_survey)

    identify = subparsers.add_parser("identify", help="identify one frequency")
    identify.add_argument("--freq", required=True)
    identify.add_argument("--bw", default="", help="measured bandwidth (e.g. 200k)")
    identify.add_argument("--model", nargs="?", const=DEFAULT_MODEL, default=None)
    identify.add_argument("--model-host", default=None)
    identify.add_argument("--json", action="store_true")
    identify.set_defaults(func=cmd_identify)

    df = subparsers.add_parser("df", help="fit a bearing from heading-tagged sightings")
    df.add_argument("--file", required=True)
    df.add_argument("--freq", required=True)
    df.add_argument("--tol", default="50k")
    df.add_argument("--json", action="store_true")
    df.set_defaults(func=cmd_df)

    bearing = subparsers.add_parser("bearing", help="geometry between two known positions")
    bearing.add_argument("--rx", required=True)
    bearing.add_argument("--tx", required=True)
    bearing.add_argument("--json", action="store_true")
    bearing.set_defaults(func=cmd_bearing)

    distance = subparsers.add_parser("distance", help="RSSI range band, or refuse")
    distance.add_argument("--rssi-dbm", type=float, required=True)
    distance.add_argument("--freq", required=True)
    distance.add_argument("--tx-dbm", type=float, default=None)
    distance.add_argument("--exponent", type=float, default=2.0,
                          help="path-loss exponent (2 = free space)")
    distance.add_argument("--sigma-db", type=float, default=3.0)
    distance.add_argument("--exponent-sigma", type=float, default=0.5)
    distance.add_argument("--calibrated", action="store_true",
                          help="the received level is a calibrated dBm measurement")
    distance.add_argument("--json", action="store_true")
    distance.set_defaults(func=cmd_distance)

    report = subparsers.add_parser("report", help="summarise a record")
    report.add_argument("--file", required=True)
    report.set_defaults(func=cmd_report)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except ValueError as error:
        return die(str(error), 1)
    except OSError as error:
        return die(str(error), 1)


if __name__ == "__main__":
    sys.exit(main())
