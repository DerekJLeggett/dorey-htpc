//! The street's own board: the best score each callsign has reached in the room.
//!
//! The standalone host keeps this table in `host/leaderboard.mjs` and serves it
//! as `/leaderboard.json`; the app's room is a Rust task with no page of its
//! own, so the same table lives in app-data and is read through a command. The
//! document is the shape the page already parses (`players` + `you` +
//! `roundMs`), so `loadHostBoard` asks the shell first and falls back to the
//! host's routes on a page that has no shell.
//!
//! A row is a CALLSIGN, not a person: the room hands every tab an anonymous
//! name (`Driver 42`), so the table is a record of evenings rather than a
//! roster. The best score is kept, never the latest — a bad round must not
//! erase a good one — and the file is written only when a number improves.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

/// Rows kept on disk. The card shows three; fifty is a page of evenings.
const MAX_ROWS: usize = 50;
/// The same cap the room's own names carry (`cleanDisplayName`).
const MAX_NAME: usize = 18;

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub name: String,
    pub best_score: u32,
    pub laps: u32,
    pub at_ms: u64,
}

#[derive(Default)]
struct Board {
    rows: Vec<Row>,
    loaded: bool,
}

static BOARD: OnceLock<Mutex<Board>> = OnceLock::new();
static FILE: OnceLock<PathBuf> = OnceLock::new();

/// Where the table lives. Called once from the setup hook; without it the board
/// is memory-only, which is what a test wants.
pub fn set_file(path: PathBuf) {
    let _ = FILE.set(path);
}

fn board() -> &'static Mutex<Board> {
    BOARD.get_or_init(|| Mutex::new(Board::default()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// A callsign as the table keeps it: trimmed, single-spaced, capped, or empty.
fn clean_name(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_NAME)
        .collect()
}

/// Record one car's score. Returns whether the table changed.
///
/// A row is kept per callsign (case-insensitively: `Driver 42` and `driver 42`
/// are one tab), and it moves only on a BETTER score — or the same score over
/// more laps, which is the tie the card shows. A worse round is not news, and
/// that is what keeps the room's 20 Hz tick from writing a file per frame.
pub fn merge_row(rows: &mut Vec<Row>, name: &str, score: u32, laps: u32, at_ms: u64) -> bool {
    let name = clean_name(name);
    if name.is_empty() {
        return false;
    }
    if let Some(row) = rows.iter_mut().find(|row| row.name.eq_ignore_ascii_case(&name)) {
        if score > row.best_score || (score == row.best_score && laps > row.laps) {
            row.best_score = score;
            row.laps = laps;
            row.at_ms = at_ms;
            return true;
        }
        return false;
    }
    rows.push(Row {
        name,
        best_score: score,
        laps,
        at_ms,
    });
    if rows.len() > MAX_ROWS {
        // The weakest row goes: lowest score, then the oldest, then the name so
        // two equal rows cannot make the choice depend on insertion order.
        if let Some((index, _)) = rows.iter().enumerate().min_by(|(_, left), (_, right)| {
            left.best_score
                .cmp(&right.best_score)
                .then(left.at_ms.cmp(&right.at_ms))
                .then_with(|| right.name.cmp(&left.name))
        }) {
            rows.remove(index);
        }
    }
    true
}

/// The table in the order the card reads it: best score, then laps, then name.
pub fn ranked(rows: &[Row]) -> Vec<Row> {
    let mut out = rows.to_vec();
    out.sort_by(|left, right| {
        right
            .best_score
            .cmp(&left.best_score)
            .then(right.laps.cmp(&left.laps))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    out
}

/// The document the page parses: the top three, where this callsign stands, and
/// the round length (the app's room has no rounds, so zero — the page reads a
/// non-positive number as "this host does not say").
pub fn build_document(rows: &[Row], name: Option<&str>) -> serde_json::Value {
    let ranked = ranked(rows);
    let players: Vec<serde_json::Value> = ranked
        .iter()
        .take(3)
        .enumerate()
        .map(|(index, row)| {
            serde_json::json!({
                "rank": index + 1,
                "name": row.name,
                "bestScore": row.best_score,
                "laps": row.laps,
            })
        })
        .collect();
    let you = name
        .map(clean_name)
        .filter(|name| !name.is_empty())
        .and_then(|name| {
            ranked
                .iter()
                .position(|row| row.name.eq_ignore_ascii_case(&name))
                .map(|index| {
                    let row = &ranked[index];
                    // The app keeps ONE number per callsign, so `points` and
                    // `bestScore` are the same fact here; the card prints the
                    // score and the laps.
                    serde_json::json!({
                        "rank": index + 1,
                        "bestScore": row.best_score,
                        "laps": row.laps,
                        "points": row.best_score,
                    })
                })
        });
    serde_json::json!({ "players": players, "you": you, "roundMs": 0 })
}

/// Read a stored table. A missing, truncated or older document is no rows.
pub fn parse(text: &str) -> Vec<Row> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return Vec::new();
    };
    let list = value
        .get("rows")
        .and_then(|rows| rows.as_array())
        .cloned()
        .or_else(|| value.as_array().cloned())
        .unwrap_or_default();
    let mut rows: Vec<Row> = Vec::new();
    for row in list {
        let name = row.get("name").and_then(|name| name.as_str()).unwrap_or("");
        let name = clean_name(name);
        if name.is_empty() {
            continue;
        }
        let best_score = row.get("bestScore").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let laps = row.get("laps").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let at_ms = row.get("atMs").and_then(|v| v.as_u64()).unwrap_or(0);
        merge_row(&mut rows, &name, best_score, laps, at_ms);
    }
    rows
}

fn ensure_loaded(board: &mut Board) {
    if board.loaded {
        return;
    }
    board.loaded = true;
    let Some(path) = FILE.get() else {
        return;
    };
    if let Ok(text) = std::fs::read_to_string(path) {
        board.rows = parse(&text);
    }
}

fn write(rows: &[Row]) {
    let Some(path) = FILE.get() else {
        return;
    };
    let document = serde_json::json!({
        "atMs": now_ms(),
        "rows": rows
            .iter()
            .map(|row| serde_json::json!({
                "name": row.name,
                "bestScore": row.best_score,
                "laps": row.laps,
                "atMs": row.at_ms,
            }))
            .collect::<Vec<_>>(),
    });
    let Ok(text) = serde_json::to_string_pretty(&document) else {
        return;
    };
    let temp = path.with_extension("json.tmp");
    if std::fs::write(&temp, text).is_ok() {
        let _ = std::fs::rename(&temp, path);
    }
}

/// Record a car's score from the room's tick. Cheap when nothing improved.
pub fn note(name: &str, score: u32, laps: u32) {
    let Ok(mut board) = board().lock() else {
        return;
    };
    ensure_loaded(&mut board);
    if merge_row(&mut board.rows, name, score, laps, now_ms()) {
        write(&board.rows);
    }
}

/// The board as the page reads it.
pub fn document(name: Option<&str>) -> serde_json::Value {
    let Ok(mut board) = board().lock() else {
        return build_document(&[], name);
    };
    ensure_loaded(&mut board);
    build_document(&board.rows, name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(name: &str, best_score: u32, laps: u32) -> Row {
        Row {
            name: name.into(),
            best_score,
            laps,
            at_ms: 1,
        }
    }

    #[test]
    fn a_better_score_replaces_the_row_and_a_worse_one_does_not() {
        let mut rows = vec![row("Driver 42", 12, 2)];
        assert!(merge_row(&mut rows, "Driver 42", 20, 3, 5));
        assert_eq!(rows[0].best_score, 20);
        assert_eq!(rows[0].laps, 3);
        assert_eq!(rows[0].at_ms, 5);
        assert!(!merge_row(&mut rows, "Driver 42", 4, 0, 9));
        assert_eq!(rows[0].best_score, 20);
        assert_eq!(rows.len(), 1);
    }

    #[test]
    fn the_same_callsign_in_another_case_is_one_row() {
        let mut rows = vec![row("Driver 42", 12, 2)];
        assert!(merge_row(&mut rows, "  driver   42 ", 13, 2, 3));
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].name, "Driver 42");
        assert_eq!(rows[0].best_score, 13);
    }

    #[test]
    fn the_card_reads_the_best_three_and_says_where_this_callsign_stands() {
        let rows = vec![
            row("Slow", 4, 0),
            row("Fast", 30, 4),
            row("Middle", 12, 1),
            row("Also", 12, 2),
        ];
        let document = build_document(&rows, Some("middle"));
        let players = document["players"].as_array().unwrap();
        assert_eq!(players.len(), 3);
        assert_eq!(players[0]["name"], "Fast");
        // Equal scores are ordered by laps, so the card never shows a tie at
        // random.
        assert_eq!(players[1]["name"], "Also");
        assert_eq!(players[2]["name"], "Middle");
        assert_eq!(document["you"]["rank"], 3);
        assert_eq!(document["you"]["bestScore"], 12);
        assert_eq!(document["roundMs"], 0);
    }

    #[test]
    fn a_stranger_has_no_row_and_an_empty_board_is_still_a_document() {
        let document = build_document(&[], Some("Driver 07"));
        assert_eq!(document["players"].as_array().unwrap().len(), 0);
        assert!(document["you"].is_null());
        assert_eq!(document["roundMs"], 0);
    }

    #[test]
    fn a_corrupt_or_older_document_reads_as_no_rows() {
        assert!(parse("not json").is_empty());
        assert!(parse("").is_empty());
        assert!(parse("{\"rows\":\"nope\"}").is_empty());
        // A bare array is the older shape, and still reads.
        let rows = parse("[{\"name\":\"Driver 01\",\"bestScore\":7,\"laps\":1}]");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].best_score, 7);
    }

    #[test]
    fn the_table_keeps_the_best_fifty_rows() {
        let mut rows = Vec::new();
        for index in 0..60u32 {
            merge_row(&mut rows, &format!("Driver {index:02}"), index, 0, index as u64);
        }
        assert_eq!(rows.len(), MAX_ROWS);
        // The weakest scores went, not the newest rows.
        assert!(rows.iter().all(|row| row.best_score >= 10));
    }

    #[test]
    fn an_empty_name_is_never_a_row() {
        let mut rows = Vec::new();
        assert!(!merge_row(&mut rows, "   ", 10, 1, 1));
        assert!(rows.is_empty());
    }
}
