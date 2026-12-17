# RF survey toolkit (`scripts/sigint.py`)

A receive-only CLI for seeing what is on the air using free tools (an RTL-SDR
dongle or a DVB/ATSC tuner) and an optional local [Ollama](https://ollama.com)
model. No account, no cloud. Every answer says whether it is a measurement or
an assumption.

```bash
python3 scripts/sigint.py scan --range 88M:108M --step 25k --seconds 6
python3 scripts/sigint.py scan --sensor dvb --muxes 18,33,37
python3 scripts/sigint.py survey --range 88M:108M --dir sigint-out/surveys
python3 scripts/sigint.py identify --freq 101.5M --bw 200k --model
python3 scripts/sigint.py report --file sigint-out/observations.jsonl
python3 scripts/sigint.py df --file sigint-out/observations.jsonl --freq 101.5M
python3 scripts/sigint.py bearing --rx 33.4484,-112.0740 --tx 33.2226,-111.9747
python3 scripts/sigint.py distance --rssi-dbm -60 --freq 101.5M --tx-dbm 50 --calibrated
```

`--help` on any subcommand lists its options. Observations are written one JSON
object per line to `sigint-out/observations.jsonl` (gitignored).

## What each answer is

| Question | Source | Honesty |
|---|---|---|
| What is on the air | `rtl_power` sweep, or a DVB tuner lock | Sweep levels are dB relative to full scale, not dBm. A tuner lock gives real dBm and C/N. |
| What is it | `scripts/sigint-bandplan.json`, then the local model | The table is a curated US seed list; model answers are labelled *inference* and never override it. |
| Which way | `df` over sightings recorded with `--heading` | Needs a directional antenna. An omni receiver cannot give a bearing, and `df` refuses rather than guess. |
| How far | Geometry, or RSSI path loss | Geometry is exact; RSSI yields a range band because transmit power and environment are assumed. |

## Notes

- **Band plan** — named channels (NOAA weather, ADS-B) match before wide
  allocations. An unlisted frequency answers `unknown`: a gap in the table, not
  an anomaly.
- **Local model** — `--model` uses the app's Ollama host (`--model-host`,
  `THEDOREY_OLLAMA_URL`, or the app's saved preference). If the model is down,
  the rule-based answer stands.
- **Scheduled surveys** — `survey` writes snapshots you can diff; `scripts/sigint-nightly.sh`
  and the `thedorey-sigint-survey.*` systemd units run it on a timer.
- **In the app** — *More → Signals on the air* (`/sigint`) plots the latest
  survey as a spectrum with a diff against the previous one.

## Limits

An RTL-SDR covers roughly 24 MHz–1.77 GHz with about 2.8 MHz of instantaneous
bandwidth. Pulsed emitters read weaker than they are in a sweep. This is a
survey tool, not a scanner: it does not decode encrypted or trunked traffic.

## Tests

`python3 scripts/test_sigint.py` needs no hardware, network or model.

## Legal

Receiving is generally lawful; *using* what you receive is not always. Follow
the rules where you operate.
