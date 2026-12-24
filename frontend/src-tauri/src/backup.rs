//! One-file backup and restore of the box's user data.
//!
//! A backup is one JSON file: the user's profiles, favourites, subscriptions,
//! tuner mappings, DVR schedule and series rules, recording list and settings
//! (`prefs` without credentials). Media files, caches and API keys stay out, so
//! the file is small and safe to copy to another box.
//!
//! Rows travel as they sit in SQLite, with their column names, so a restore
//! does not depend on struct field order. A restore replaces every listed
//! table in ONE transaction: if any row is bad, nothing changes. The caller
//! keeps a pre-restore snapshot first (`save_snapshot`).

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::store::Store;

/// Marker written into every backup file.
pub const FORMAT: &str = "thedorey-backup";
/// The newest format this shell writes and reads.
pub const VERSION: u32 = 1;

/// Every table a backup carries. Order does not matter: the schema has no
/// foreign keys, and profile ids travel with the rows that name them.
pub const TABLES: &[&str] = &[
    "profiles",
    "favorites",
    "radio_subscriptions",
    "youtube_subscriptions",
    "twitch_follows",
    "podcast_subscriptions",
    "feed_subscriptions",
    "station_mappings",
    "iptv_epg_map",
    "dvr_schedules",
    "series_rules",
    "recordings",
    "prefs",
];

/// One backup file. `tables` maps a table name to its rows (column → value).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupFile {
    pub format: String,
    pub version: u32,
    pub created_at_ms: i64,
    pub app_version: String,
    pub tables: BTreeMap<String, Vec<Value>>,
}

/// What a restore put back, for the page that ran it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSummary {
    pub profiles: usize,
    pub favorites: usize,
    pub subscriptions: usize,
    pub schedules: usize,
    pub series_rules: usize,
    pub recordings: usize,
    pub settings: usize,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// API keys, tokens and passwords are never written into a backup: the file
/// may sit in a downloads folder or on a USB stick, and a box move does not
/// move its credentials.
fn is_secret_pref(key: &str) -> bool {
    let k = key.to_ascii_lowercase();
    [
        "key",
        "secret",
        "token",
        "password",
        "passwd",
        "credential",
        "session",
    ]
    .iter()
    .any(|word| k.contains(word))
}

/// Quote an SQL identifier taken from a fixed table name or a backup column.
fn qi(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn export_table(conn: &Connection, table: &str) -> Result<Vec<Value>, String> {
    if table == "prefs" {
        let mut stmt = conn
            .prepare("SELECT key, value FROM prefs ORDER BY key")
            .map_err(|e| format!("{table}: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("{table}: {e}"))?;
        let mut out = Vec::new();
        for row in rows {
            let (key, value) = row.map_err(|e| format!("{table}: {e}"))?;
            if is_secret_pref(&key) {
                continue;
            }
            let mut obj = Map::new();
            obj.insert("key".into(), Value::String(key));
            obj.insert("value".into(), Value::String(value));
            out.push(Value::Object(obj));
        }
        return Ok(out);
    }
    let mut stmt = conn
        .prepare(&format!("SELECT * FROM {}", qi(table)))
        .map_err(|e| format!("{table}: {e}"))?;
    let columns: Vec<String> = stmt
        .column_names()
        .iter()
        .map(|c| (*c).to_string())
        .collect();
    let rows = stmt
        .query_map([], |row| {
            let mut obj = Map::new();
            for (i, col) in columns.iter().enumerate() {
                let value = match row.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => Value::from(n),
                    ValueRef::Real(f) => Value::from(f),
                    ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).to_string()),
                    // No table in TABLES has a BLOB column; keep the file
                    // readable if one ever appears.
                    ValueRef::Blob(_) => Value::Null,
                };
                obj.insert(col.clone(), value);
            }
            Ok(Value::Object(obj))
        })
        .map_err(|e| format!("{table}: {e}"))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("{table}: {e}"))?);
    }
    Ok(out)
}

/// Read the box's user data into one backup.
pub fn create(store: &Store, app_version: &str) -> Result<BackupFile, String> {
    let tables = store.with_conn(|conn| {
        let mut tables = BTreeMap::new();
        for table in TABLES {
            let rows = export_table(conn, table)?;
            tables.insert((*table).to_string(), rows);
        }
        Ok(tables)
    })?;
    Ok(BackupFile {
        format: FORMAT.to_string(),
        version: VERSION,
        created_at_ms: now_ms(),
        app_version: app_version.to_string(),
        tables,
    })
}

/// Parse and validate a backup file's text. Fails before anything is touched.
pub fn parse(raw: &str) -> Result<BackupFile, String> {
    let file: BackupFile = serde_json::from_str(raw)
        .map_err(|_| "this file is not a TheDorey backup".to_string())?;
    validate(&file)?;
    Ok(file)
}

fn validate(file: &BackupFile) -> Result<(), String> {
    if file.format != FORMAT {
        return Err("this file is not a TheDorey backup".into());
    }
    if file.version == 0 || file.version > VERSION {
        return Err(format!(
            "this backup is version {}, and this shell reads up to version {VERSION}",
            file.version
        ));
    }
    for table in file.tables.keys() {
        if !TABLES.contains(&table.as_str()) {
            return Err(format!(
                "this backup names data this shell cannot restore: {table}"
            ));
        }
    }
    let profiles = file.tables.get("profiles").map_or(0, Vec::len);
    if profiles == 0 {
        return Err("this backup has no profiles, so a restore would leave the app with none".into());
    }
    Ok(())
}

/// Replace the user data with the backup's rows, in one transaction.
pub fn restore(store: &Store, file: &BackupFile) -> Result<RestoreSummary, String> {
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for table in TABLES {
            let rows = file.tables.get(*table).map_or(&[][..], Vec::as_slice);
            if *table == "prefs" {
                // Credentials on THIS box stay: a backup never carries them.
                let keys = pref_keys(&tx)?;
                for key in keys.into_iter().filter(|k| !is_secret_pref(k)) {
                    tx.execute("DELETE FROM prefs WHERE key = ?1", [&key])
                        .map_err(|e| format!("prefs: {e}"))?;
                }
            } else {
                tx.execute(&format!("DELETE FROM {}", qi(table)), [])
                    .map_err(|e| format!("{table}: {e}"))?;
            }
            let columns = table_columns(&tx, table)?;
            for row in rows {
                insert_row(&tx, table, &columns, row)?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(summarize(file))
    })
}

fn pref_keys(conn: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT key FROM prefs ORDER BY key")
        .map_err(|e| format!("prefs: {e}"))?;
    let keys = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| format!("prefs: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("prefs: {e}"))?;
    Ok(keys)
}

fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({})", qi(table)))
        .map_err(|e| format!("{table}: {e}"))?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("{table}: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{table}: {e}"))?;
    Ok(names)
}

fn insert_row(
    conn: &Connection,
    table: &str,
    columns: &[String],
    row: &Value,
) -> Result<(), String> {
    let Some(obj) = row.as_object() else {
        return Err(format!("{table}: a backup row is not an object"));
    };
    if table == "prefs" {
        if let Some(key) = obj.get("key").and_then(Value::as_str) {
            if is_secret_pref(key) {
                return Ok(());
            }
        }
    }
    let mut names = Vec::new();
    let mut values = Vec::new();
    for (col, value) in obj {
        if !columns.iter().any(|c| c == col) {
            return Err(format!(
                "{table}: this backup names a column this shell does not have: {col}"
            ));
        }
        names.push(qi(col));
        values.push(to_sql(table, col, value)?);
    }
    if names.is_empty() {
        return Err(format!("{table}: a backup row has no columns"));
    }
    let placeholders = vec!["?"; names.len()].join(", ");
    let sql = format!(
        "INSERT INTO {} ({}) VALUES ({placeholders})",
        qi(table),
        names.join(", ")
    );
    conn.execute(&sql, rusqlite::params_from_iter(values.iter()))
        .map_err(|e| format!("{table}: {e}"))?;
    Ok(())
}

fn to_sql(table: &str, col: &str, value: &Value) -> Result<SqlValue, String> {
    match value {
        Value::Null => Ok(SqlValue::Null),
        Value::Bool(b) => Ok(SqlValue::Integer(i64::from(*b))),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(SqlValue::Integer(i))
            } else if let Some(f) = n.as_f64() {
                Ok(SqlValue::Real(f))
            } else {
                Err(format!(
                    "{table}.{col}: a number in the backup cannot be read"
                ))
            }
        }
        Value::String(s) => Ok(SqlValue::Text(s.clone())),
        _ => Err(format!(
            "{table}.{col}: the backup holds a value this shell cannot restore"
        )),
    }
}

/// What a restore of this file will put back, counted before it runs.
pub fn summarize(file: &BackupFile) -> RestoreSummary {
    let len = |table: &str| file.tables.get(table).map_or(0, Vec::len);
    let prefs = file.tables.get("prefs").map_or(0, |rows| {
        rows.iter()
            .filter(|row| {
                row.get("key")
                    .and_then(Value::as_str)
                    .is_none_or(|k| !is_secret_pref(k))
            })
            .count()
    });
    RestoreSummary {
        profiles: len("profiles"),
        favorites: len("favorites"),
        subscriptions: len("radio_subscriptions")
            + len("youtube_subscriptions")
            + len("twitch_follows")
            + len("podcast_subscriptions")
            + len("feed_subscriptions"),
        schedules: len("dvr_schedules"),
        series_rules: len("series_rules"),
        recordings: len("recordings"),
        settings: prefs + len("station_mappings") + len("iptv_epg_map"),
    }
}

/// Save what is on the box now to `dir/pre-restore-<ms>.json` before a restore,
/// so a wrong file can be undone.
pub fn save_snapshot(dir: &Path, store: &Store, app_version: &str) -> Result<PathBuf, String> {
    let backup = create(store, app_version)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let path = dir.join(format!("pre-restore-{}.json", now_ms()));
    let text = serde_json::to_string(&backup).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_store(tag: &str) -> (PathBuf, Store) {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-backup-test-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("test.sqlite")).expect("open test store");
        (dir, store)
    }

    fn seed(store: &Store) {
        let partner = store.profile_create("Alice", "star").expect("profile");
        store
            .favorite_set(partner.id, "iptv", "BBC News", Some("BBC News"), true)
            .expect("favorite");
        store.pref_set("briefing_language:2", "en").expect("pref");
        store
            .pref_set("youtube_api_key", "secret-value")
            .expect("secret pref");
        store
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO feed_subscriptions (profile_id, feed_url, title, subscribed_at)
                     VALUES (?1, 'https://example.com/rss', 'Example', '2026-01-01')",
                    [partner.id],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO dvr_schedules
                       (id, station_id, program_id, show_title, channel_name, stream_url,
                        start_time_ms, end_time_ms, created_at_ms, status)
                     VALUES ('s1', 'st', 1, 'Show', 'Chan', 'http://x', 10, 20, 5, 'scheduled')",
                    [],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "INSERT INTO recordings
                       (file_path, kind, title, started_at, duration_seconds, size_bytes)
                     VALUES ('/rec/a.ts', 'ota', 'Show', '2026-01-01T00:00:00Z', 60, 100)",
                    [],
                )
                .map_err(|e| e.to_string())?;
                Ok(())
            })
            .expect("seed rows");
    }

    #[test]
    fn a_backup_keeps_user_data_but_no_secret_settings() {
        let (_dir, store) = test_store("export");
        seed(&store);
        let file = create(&store, "0.2.1").expect("create");
        let json = serde_json::to_string(&file).unwrap();
        assert!(json.contains("Alice"));
        assert!(json.contains("https://example.com/rss"));
        assert!(json.contains("briefing_language:2"));
        assert!(!json.contains("secret-value"), "an API key leaked into the backup");
        assert!(!json.contains("\"youtube_api_key\""));
        assert!(file.tables["prefs"]
            .iter()
            .all(|p| p["key"] != "youtube_api_key"));
    }

    #[test]
    fn a_restore_puts_the_data_on_a_fresh_box() {
        let (_src_dir, source) = test_store("restore-src");
        seed(&source);
        let text = serde_json::to_string(&create(&source, "0.2.1").unwrap()).unwrap();
        let parsed = parse(&text).expect("parse");

        let (_dst_dir, target) = test_store("restore-dst");
        target.pref_set("youtube_api_key", "local-key").unwrap();
        let summary = restore(&target, &parsed).expect("restore");
        assert_eq!(summary.profiles, 2);
        assert_eq!(summary.favorites, 1);
        assert_eq!(summary.subscriptions, 1);
        assert_eq!(summary.schedules, 1);
        assert_eq!(summary.recordings, 1);

        let profiles = target.profiles_list().unwrap();
        assert!(profiles.iter().any(|p| p.name == "Alice"));
        let alice = profiles.iter().find(|p| p.name == "Alice").unwrap();
        assert_eq!(
            target.favorites_list(alice.id, "iptv").unwrap()[0].station_id,
            "BBC News"
        );
        assert_eq!(target.pref_get("briefing_language:2").unwrap().as_deref(), Some("en"));
        // A key already on the box is not overwritten by a backup.
        assert_eq!(
            target.pref_get("youtube_api_key").unwrap().as_deref(),
            Some("local-key")
        );
    }

    #[test]
    fn a_bad_file_is_refused_and_leaves_the_data_alone() {
        let (_dir, store) = test_store("bad");
        seed(&store);
        assert!(parse("not json").is_err());
        assert!(parse("{}").is_err());

        let mut file = create(&store, "0.2.1").unwrap();
        let bad_table = BackupFile {
            tables: BTreeMap::from([(
                "sqlite_sequence".to_string(),
                vec![serde_json::json!({"name": "x"})],
            )]),
            ..file.clone()
        };
        let text = serde_json::to_string(&bad_table).unwrap();
        assert!(parse(&text).unwrap_err().contains("sqlite_sequence"));

        file.tables.insert("profiles".into(), vec![]);
        let text = serde_json::to_string(&file).unwrap();
        assert!(parse(&text).unwrap_err().contains("no profiles"));

        // A row naming a column this shell does not have rolls the whole
        // restore back: Alice is still there.
        let mut odd = BackupFile {
            tables: BTreeMap::new(),
            ..file.clone()
        };
        odd.tables.insert(
            "favorites".into(),
            vec![serde_json::json!({
                "profile_id": 1, "kind": "iptv", "station_id": "x",
                "name": null, "added_at_ms": 1, "password": "no"
            })],
        );
        odd.tables.insert("profiles".into(), vec![serde_json::json!({
            "id": 1, "name": "Only", "icon": "person", "created_at_ms": 1
        })]);
        let err = restore(&store, &odd).unwrap_err();
        assert!(err.contains("password"), "{err}");
        assert!(store.profiles_list().unwrap().iter().any(|p| p.name == "Alice"));
    }

    #[test]
    fn a_snapshot_is_a_readable_backup_of_the_current_data() {
        let (dir, store) = test_store("snapshot");
        seed(&store);
        let path = save_snapshot(&dir.join("backups"), &store, "0.2.1").expect("snapshot");
        assert!(path.is_file());
        let text = std::fs::read_to_string(&path).unwrap();
        let file = parse(&text).expect("a snapshot is a backup");
        assert_eq!(summarize(&file).profiles, 2);
    }
}
