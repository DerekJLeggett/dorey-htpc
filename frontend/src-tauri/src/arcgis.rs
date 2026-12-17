// ARCGIS — the key behind the optional Esri 3D scene on `/world`.
//
// MapLibre is this app's own map and needs no credential: OpenStreetMap vector
// tiles, AWS terrain, procedural buildings. Esri's SceneView is a DIFFERENT
// stack — ArcGIS's 3D SDK, its basemaps and its elevation service — and the two
// cannot be mixed into one scene, which is why the world page offers it as a
// mode rather than a layer.
//
// The credential fact that shapes this module: the SDK runs IN THE PAGE, so its
// API key has to reach the page. That is the opposite of every other key here
// (Auto.dev, VinAudit, AZ 511, Steam all make their calls in this process and
// never hand the value to a webview), and it is a property of the product, not
// a shortcut: an ArcGIS API key is a client-side identifier by design. So this
// module keeps two reads on purpose —
//
//  * `configured` answers whether one is stored, which is all About draws.
//  * `scene_key` answers the key itself, and only the map page asks.
//
// The key is the MACHINE's, like the others: pref `arcgis_api_key`,
// `ARCGIS_API_KEY` as the deployment override, and a save that refuses a paste
// accident rather than storing one.
//
// Esri's terms are the other half of the story. The public basemaps answer
// without a key today (measured 2026-12-04), but ArcGIS's terms ask for an
// ArcGIS Location Platform account (pay-as-you-go) or an ArcGIS Online /
// Enterprise organisation for an app that ships a scene. That is why this view
// is OPT-IN, keyed, and never the default: a box with no key keeps MapLibre and
// nothing about the app stops working.

use crate::store::Store;

pub const KEY_PREF: &str = "arcgis_api_key";
const KEY_ENV: &str = "ARCGIS_API_KEY";

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// The key from the deployment env first, then the copy this machine saved.
pub fn key_from_env_or_pref(env: Option<String>, pref: Option<String>) -> Option<String> {
    clean(env).or_else(|| clean(pref))
}

pub fn key(store: &Store) -> Option<String> {
    key_from_env_or_pref(
        std::env::var(KEY_ENV).ok(),
        store.pref_get(KEY_PREF).ok().flatten(),
    )
}

/// Whether a key is in force — never the key itself. This is the answer About
/// draws, and it is safe to read from a LAN tab.
pub fn configured(store: &Store) -> bool {
    key(store).is_some()
}

/// The value the map page hands to `esriConfig.apiKey`.
///
/// Deliberately the key: Esri's SDK makes its requests from the browser, so a
/// scene cannot be built without it crossing this boundary. Nothing else asks.
pub fn scene_key(store: &Store) -> Option<String> {
    key(store)
}

/// An ArcGIS API key is a long identifier (`AAPK…`). A URL, a whole line from a
/// browser or a quote is a paste accident, and storing one means every scene
/// answers "invalid API key" with no way to tell it from a box that has none.
pub fn valid_key(raw: &str) -> bool {
    let key = raw.trim();
    // Every ArcGIS key begins `AAP` — `AAPK` for an API key, `AAPT` for a token.
    // The prefix is what makes this a key rather than a domain, a documentation
    // URL or a copy of the page's own address bar, all of which are otherwise
    // the right shape and length.
    if !key.starts_with("AAP") || key.len() < 30 || key.len() > 512 {
        return false;
    }
    key.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '=' | '+' | '/'))
}

/// Save (or clear) the key. `None`/blank removes it rather than storing a blank.
pub fn set_key(store: &Store, key: Option<String>) -> Result<bool, String> {
    match clean(key) {
        Some(clean) => {
            if !valid_key(&clean) {
                return Err(
                    "An ArcGIS API key is a long identifier beginning AAPK (an ArcGIS Location \
                     Platform key or an ArcGIS Online app's key). The value pasted here is not \
                     that shape, so nothing was stored."
                        .to_string(),
                );
            }
            store.pref_set(KEY_PREF, &clean)?;
            Ok(true)
        }
        None => {
            store.pref_set(KEY_PREF, "")?;
            Ok(false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_arcgis_key_wins_only_over_nothing() {
        assert_eq!(
            key_from_env_or_pref(Some("AAPKenv".into()), Some("AAPKpref".into())),
            Some("AAPKenv".to_string())
        );
        assert_eq!(
            key_from_env_or_pref(Some("  ".into()), Some(" AAPKpref ".into())),
            Some("AAPKpref".to_string())
        );
        assert_eq!(key_from_env_or_pref(None, None), None);
        assert_eq!(key_from_env_or_pref(Some("".into()), Some("".into())), None);
    }

    #[test]
    fn a_key_that_is_not_an_arcgis_key_is_refused() {
        assert!(valid_key("AAPK0f8a1c2d3e4b5a69788796a5b4c3d2e1f"));
        assert!(valid_key("AAPTjwt-payload.signature_part/0+abc"));
        assert!(!valid_key("developers.arcgis.com"), "a domain is not a key");
        assert!(!valid_key("https://developers.arcgis.com/api-keys/"));
        assert!(!valid_key("short"));
        assert!(!valid_key("AAPK has a space in it here"));
        assert!(!valid_key("AAPK123"), "too short to be a key");
        assert!(!valid_key(""));
    }
}
