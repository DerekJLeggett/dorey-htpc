//! Reading the SIGINT survey record.
//!
//! `scripts/sigint.py survey` writes one UTC-stamped JSON snapshot per pass
//! (`<app-data>/sigint/surveys/20261123T180058Z.json`, or wherever
//! `THEDOREY_SIGINT_DIR` points), and that record is the only durable answer
//! to "what is on this band": a live sweep owns the dongle for ~15 s while a
//! voice turn has 20, so the scheduled survey is the measurement and every
//! reader asks THAT.
//!
//! There are three readers and one implementation on purpose. The MCP tool
//! `sigint` (a separate process) and the `/sigint` page (this process) both go
//! through this module, so a station that "appeared" cannot mean two different
//! things depending on who asked — and the rule is the SAME one
//! `scripts/sigint.py`'s `diff_snapshots` applies: match by nearest frequency
//! inside a tolerance, never by position in the list, because a sweep that
//! starts one bin later would otherwise report every emission as both new and
//! gone.
//!
//! Deliberately absent: geography. A sweep carries a frequency, a bandwidth and
//! a level — not a bearing or a position — so nothing here pretends an emission
//! has coordinates. Only `df` over sightings recorded with `--heading`, and the
//! `bearing` geometry between two known points, can be drawn on a map.
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// Where the scheduled survey writes its snapshots.
///
/// `<app-data>/sigint/surveys` is the default so the timer and this app agree
/// without an argument; `THEDOREY_SIGINT_DIR` overrides it for a bench run of
/// `scripts/sigint.py` whose snapshots live somewhere else.
#[must_use]
pub fn surveys_dir(app_data: &Path) -> PathBuf {
    std::env::var_os("THEDOREY_SIGINT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| app_data.join("sigint").join("surveys"))
}

/// The snapshot files, oldest first. Their names are UTC stamps, so sorting the
/// NAMES is sorting the passes.
#[must_use]
pub fn snapshot_paths(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    paths
}

/// Readable snapshots, NEWEST FIRST, as `(stamp, document)`.
///
/// A file that is not JSON is skipped rather than failing the read: one
/// half-written snapshot must not hide the rest of the record.
#[must_use]
pub fn read_surveys(dir: &Path) -> Vec<(String, Value)> {
    snapshot_paths(dir)
        .iter()
        .rev()
        .filter_map(|path| {
            let text = std::fs::read_to_string(path).ok()?;
            let value: Value = serde_json::from_str(&text).ok()?;
            let stamp = path
                .file_stem()
                .map(|stem| stem.to_string_lossy().into_owned())
                .unwrap_or_default();
            Some((stamp, value))
        })
        .collect()
}

#[must_use]
pub fn emissions(snapshot: &Value) -> Vec<Value> {
    snapshot
        .get("emissions")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter(|row| row.get("freq_hz").is_some())
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

#[must_use]
pub fn fmt_hz(hz: f64) -> String {
    if hz >= 1e9 {
        format!("{:.4} GHz", hz / 1e9)
    } else if hz >= 1e6 {
        format!("{:.3} MHz", hz / 1e6)
    } else if hz >= 1e3 {
        format!("{:.1} kHz", hz / 1e3)
    } else {
        format!("{hz:.0} Hz")
    }
}

/// The row shape the MCP tool speaks and the page's list uses.
#[must_use]
pub fn row(item: &Value) -> Value {
    let hz = item.get("freq_hz").and_then(Value::as_f64).unwrap_or(0.0);
    json!({
        "frequency": fmt_hz(hz),
        "kind": item.get("kind").cloned().unwrap_or_else(|| json!("unknown")),
        "service": item.get("service").cloned().unwrap_or(Value::Null),
        // The sensor's own signal-over-noise: SNR from a sweep, C/N from a tuner.
        "snrDb": item.get("snr_db").cloned().unwrap_or(Value::Null),
        "signalDbm": item.get("signal_dbm").cloned().unwrap_or(Value::Null),
    })
}

#[must_use]
pub fn label(item: &Value) -> &str {
    item.get("service")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .or_else(|| item.get("kind").and_then(Value::as_str))
        .unwrap_or("a signal")
}

/// What changed between two snapshots, by NEAREST FREQUENCY inside a tolerance.
#[must_use]
pub fn diff(old: &[Value], new: &[Value], tolerance_hz: f64, delta_db: f64) -> Value {
    let mut used = vec![false; old.len()];
    let mut appeared = Vec::new();
    let mut changed = Vec::new();
    for item in new {
        let hz = item.get("freq_hz").and_then(Value::as_f64).unwrap_or(0.0);
        let mut best: Option<(f64, usize)> = None;
        for (index, other) in old.iter().enumerate() {
            if used[index] {
                continue;
            }
            let other_hz = other.get("freq_hz").and_then(Value::as_f64).unwrap_or(0.0);
            let gap = (hz - other_hz).abs();
            let nearer = match best {
                None => true,
                Some((closest, _)) => gap < closest,
            };
            if gap <= tolerance_hz && nearer {
                best = Some((gap, index));
            }
        }
        match best {
            Some((_, index)) => {
                used[index] = true;
                let before = old[index].get("snr_db").and_then(Value::as_f64);
                let after = item.get("snr_db").and_then(Value::as_f64);
                if let (Some(before), Some(after)) = (before, after) {
                    let delta = ((after - before) * 10.0).round() / 10.0;
                    if delta.abs() >= delta_db {
                        changed.push(json!({
                            "frequency": fmt_hz(hz),
                            "kind": item.get("kind").cloned().unwrap_or_else(|| json!("unknown")),
                            "deltaDb": delta,
                        }));
                    }
                }
            }
            None => appeared.push(row(item)),
        }
    }
    let vanished: Vec<Value> = old
        .iter()
        .enumerate()
        .filter(|(index, _)| !used[*index])
        .map(|(_, item)| row(item))
        .collect();
    json!({ "appeared": appeared, "vanished": vanished, "changed": changed })
}

/// The `/sigint` page's payload: the newest survey, the one before it, and the
/// difference between them.
///
/// Emissions are the snapshot's OWN objects (raw `freq_hz`, `bandwidth_hz`,
/// `snr_db`, `signal_dbm`), because the page draws a spectrum from them; the
/// formatted strings live in the MCP tool and the page's own rows. `info` is
/// passed through untouched — a `rtl_power` sweep carries its window and floor,
/// a `dvb` survey carries the muxes it tuned, and the page must not invent
/// either.
#[must_use]
pub fn report(app_data: &Path) -> Value {
    report_in(&surveys_dir(app_data))
}

/// `report` against an explicit directory, which is what a test can seed
/// without the deployment's `THEDOREY_SIGINT_DIR` in play.
#[must_use]
pub fn report_in(dir: &Path) -> Value {
    let parsed = read_surveys(dir);
    let Some((stamp, current)) = parsed.first() else {
        return json!({
            "directory": dir.display().to_string(),
            "snapshot": null,
            "previous": null,
            "atMs": null,
            "sensor": "",
            "info": null,
            "count": 0,
            "emissions": [],
            "changed": null,
            "note": format!(
                "Nothing has surveyed a band here yet: no readable snapshot in {}. \
                 `scripts/sigint.py survey` writes one, and the thedorey-sigint-survey \
                 timer runs it hourly.",
                dir.display()
            ),
        });
    };
    let newest = emissions(current);
    let previous = parsed
        .get(1)
        .map(|(stamp, value)| (stamp.clone(), emissions(value)));
    let changed = previous
        .as_ref()
        .map(|(_, old)| diff(old, &newest, 50_000.0, 3.0));
    json!({
        "directory": dir.display().to_string(),
        "snapshot": stamp,
        "previous": previous.as_ref().map(|(stamp, _)| stamp.clone()),
        "atMs": current.get("at_ms").and_then(Value::as_i64),
        "sensor": current.get("sensor").and_then(Value::as_str).unwrap_or(""),
        "info": current.get("info").cloned().unwrap_or(Value::Null),
        "count": newest.len(),
        "emissions": newest,
        "changed": changed,
        "note": previous.is_none().then(|| {
            "This is the first survey in the record, so there is nothing to compare it with.".to_string()
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "thedorey-sigint-{tag}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_snapshot(dir: &Path, stamp: &str, emissions: Value, info: Value) {
        let document = json!({
            "schema": 1,
            "sensor": "rtl_power",
            "at_ms": 1_700_000_000_000i64,
            "info": info,
            "emissions": emissions,
        });
        std::fs::write(dir.join(format!("{stamp}.json")), document.to_string()).unwrap();
    }

    #[test]
    fn an_empty_record_names_the_directory_it_looked_in() {
        let dir = temp_dir("empty");
        let value = report_in(&dir);
        assert_eq!(value["count"], json!(0));
        assert_eq!(value["snapshot"], json!(null));
        let note = value["note"].as_str().unwrap();
        assert!(note.contains("Nothing has surveyed"), "{note}");
        assert!(note.contains(&dir.display().to_string()), "{note}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_report_carries_what_a_chart_needs_and_the_change_since_before() {
        let dir = temp_dir("chart");
        write_snapshot(
            &dir,
            "20260101T000000Z",
            json!([{ "freq_hz": 101_500_000, "bandwidth_hz": 200_000,
                     "kind": "broadcast_fm", "service": "FM broadcast", "snr_db": 20.0 }]),
            json!({ "lo_hz": 88_000_000, "hi_hz": 108_000_000, "floor_db": -36.9 }),
        );
        write_snapshot(
            &dir,
            "20260101T010000Z",
            json!([
                { "freq_hz": 101_525_000, "bandwidth_hz": 190_000,
                  "kind": "broadcast_fm", "service": "FM broadcast", "snr_db": 26.5 },
                { "freq_hz": 94_500_000, "bandwidth_hz": 78_000,
                  "kind": "broadcast_fm", "service": "FM broadcast", "snr_db": 18.0 }
            ]),
            json!({ "lo_hz": 88_000_000, "hi_hz": 108_000_000, "floor_db": -36.9 }),
        );

        let value = report_in(&dir);
        assert_eq!(value["snapshot"], json!("20260101T010000Z"));
        assert_eq!(value["previous"], json!("20260101T000000Z"));
        assert_eq!(value["count"], json!(2));
        // Raw fields, not the formatted rows: the page draws from these.
        assert_eq!(value["emissions"][0]["freq_hz"], json!(101_525_000));
        assert_eq!(value["emissions"][0]["bandwidth_hz"], json!(190_000));
        assert_eq!(value["info"]["lo_hz"], json!(88_000_000));
        assert_eq!(value["note"], json!(null));

        let changed = &value["changed"];
        // One bin over inside 50 kHz is the SAME emission, so it did not appear.
        assert_eq!(changed["appeared"].as_array().unwrap().len(), 1, "{changed}");
        assert_eq!(changed["appeared"][0]["frequency"], json!("94.500 MHz"));
        assert_eq!(changed["vanished"].as_array().unwrap().len(), 0);
        // A level move is reported with its sign and size.
        assert_eq!(changed["changed"][0]["deltaDb"], json!(6.5));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_first_survey_says_there_is_nothing_to_compare() {
        let dir = temp_dir("first");
        write_snapshot(
            &dir,
            "20260101T000000Z",
            json!([{ "freq_hz": 497_000_000, "snr_db": 21.1 }]),
            json!({ "sensor": "dvb" }),
        );
        let value = report_in(&dir);
        assert_eq!(value["changed"], json!(null));
        assert!(value["note"]
            .as_str()
            .unwrap()
            .contains("nothing to compare"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_far_away_frequency_is_a_different_emission() {
        let dir = temp_dir("far");
        write_snapshot(
            &dir,
            "20260101T000000Z",
            json!([{ "freq_hz": 497_000_000, "snr_db": 20.0 }]),
            json!({}),
        );
        write_snapshot(
            &dir,
            "20260101T010000Z",
            json!([{ "freq_hz": 497_200_000, "snr_db": 20.0 }]),
            json!({}),
        );
        let value = report_in(&dir);
        assert_eq!(value["changed"]["appeared"].as_array().unwrap().len(), 1);
        assert_eq!(value["changed"]["vanished"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_corrupt_snapshot_is_skipped_rather_than_hiding_the_record() {
        let dir = temp_dir("corrupt");
        write_snapshot(
            &dir,
            "20260101T000000Z",
            json!([{ "freq_hz": 99_900_000, "snr_db": 12.0 }]),
            json!({}),
        );
        std::fs::write(dir.join("20260101T003000Z.json"), b"not json").unwrap();
        let value = report_in(&dir);
        assert_eq!(value["snapshot"], json!("20260101T000000Z"));
        assert_eq!(value["count"], json!(1));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
