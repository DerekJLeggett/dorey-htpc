//! The streets `/drive` has already roamed, kept on the BOX.
//!
//! A roam is an OpenStreetMap query to a public service, and a real one costs
//! 60-140 s (bench 2026-11-24). What it says about one city block does not
//! change between presses, so the page keeps the answer — but `localStorage`
//! was only good for one browser profile: every Playwright context is fresh, so
//! each test rebuilt the same route and waited it out. Storing it here is what
//! makes a test (and the kiosk, and a phone) find the road already read.
//!
//! The document is the page's own (`SavedRoad` rows in `city-drive.util.ts`):
//! the shell stores it opaquely, but refuses what it cannot read, so a
//! corrupted write can never become a list nothing can parse.

use serde_json::Value;

/// Where the page's saved streets live.
pub const ROADS_PREF: &str = "drive_roads";

/// Generous for what the page keeps (six streets, with their points, street
/// furniture and places), and small enough that a corrupt write cannot become a
/// multi-megabyte pref that every visit has to read.
const ROADS_MAX_BYTES: usize = 4 * 1024 * 1024;

/// The stored document, or `""` when nothing has been saved on this box.
pub fn roads(store: &crate::store::Store) -> Result<String, String> {
    Ok(store.pref_get(ROADS_PREF)?.unwrap_or_default())
}

pub fn set_roads(store: &crate::store::Store, json: &str) -> Result<bool, String> {
    let clean = clean_roads(json)?;
    store.pref_set(ROADS_PREF, &clean)?;
    Ok(true)
}

/// The one rule about what a saved-street list may be: a JSON ARRAY, inside the
/// size bound. Empty clears it. Pure, so it is testable without a store.
pub fn clean_roads(json: &str) -> Result<String, String> {
    let text = json.trim();
    if text.is_empty() {
        return Ok(String::new());
    }
    if text.len() > ROADS_MAX_BYTES {
        return Err(format!(
            "that saved-street list is {} bytes; this box keeps at most {ROADS_MAX_BYTES}",
            text.len()
        ));
    }
    let value: Value = serde_json::from_str(text).map_err(|_| {
        "the saved-street list is not JSON — the page sent something this box cannot read"
            .to_string()
    })?;
    if !value.is_array() {
        return Err("the saved-street list is not a list".to_string());
    }
    Ok(text.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_document_clears_what_was_kept() {
        assert_eq!(clean_roads("").unwrap(), "");
        assert_eq!(clean_roads("   ").unwrap(), "");
    }

    #[test]
    fn a_list_of_saved_streets_is_kept_verbatim() {
        let doc = r#"[{"key":"33.448,-112.074","atMs":1,"road":{"points":[{},{}]}}]"#;
        assert_eq!(clean_roads(doc).unwrap(), doc);
    }

    #[test]
    fn something_that_is_not_a_list_is_refused() {
        assert!(clean_roads("{}").unwrap_err().contains("not a list"));
        assert!(clean_roads("[1,").unwrap_err().contains("not JSON"));
        assert!(clean_roads("\"a street\"").unwrap_err().contains("not a list"));
    }

    #[test]
    fn a_document_too_large_to_be_a_list_of_six_streets_is_refused() {
        let huge = format!("[{}]", "0,".repeat(ROADS_MAX_BYTES));
        let error = clean_roads(&huge).unwrap_err();
        assert!(error.contains("this box keeps at most"));
    }
}
