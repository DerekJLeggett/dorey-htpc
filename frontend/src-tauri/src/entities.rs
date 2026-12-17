//! Entity index: for every RSS article and transcribed podcast episode the
//! local model writes a synopsis (what it is about, what can be concluded from
//! it), the author's intent and tone, the claims worth checking, and the
//! people/places/organizations/things it names — with VERBATIM quotes only.
//! A quote the source does not contain is dropped, never kept.
//! `THEDOREY_ENTITIES=0` disables the worker. Each media type can also be
//! turned off on its own in About (`ARTICLE_PREF` / `EPISODE_PREF`), which
//! stops the worker spending model turns on that kind without deleting what it
//! already extracted.

use crate::store::{
    EntityMention, EntityQuoteProgress, FeedArticle, PodcastEpisode, SourceAnalysis, Store,
};
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;

const ARTICLE_WINDOW_MS: i64 = 30 * 24 * 3600 * 1000;
/// How long a failed analysis is parked before the worker asks again. Public
/// because the entities page words "retried after 6 h" from the same number:
/// a copy of it in TypeScript would drift from the query that uses it.
pub const RETRY_MS: i64 = 6 * 3600 * 1000;
const SOURCE_CHARS: usize = 12_000;
const MAX_MENTIONS: usize = 40;

/// Per-kind switches, stored as prefs so a LAN client inherits the choice and a
/// restart keeps it. Absent means ON: entity extraction is what the app does by
/// default, and an upgrade must not silently stop it.
pub const ARTICLE_PREF: &str = "entities_article";
pub const EPISODE_PREF: &str = "entities_episode";

/// Kinds, in the order the analyser prefers them (a fresh episode analysis is
/// worth more than an article, whose excerpt is the only text it has).
pub const KINDS: [(&str, &str); 2] = [("episode", EPISODE_PREF), ("article", ARTICLE_PREF)];

/// False only when the user (or a deployment) said so; an unreadable pref is an
/// ON, never a silent stop.
pub fn kind_enabled(store: &Store, pref: &str) -> bool {
    !matches!(store.pref_get(pref).ok().flatten().as_deref(), Some("0"))
}

/// The kinds the worker may spend a model turn on, for a query that filters by
/// kind.
pub fn enabled_kinds(store: &Store) -> Vec<&'static str> {
    KINDS
        .iter()
        .filter(|(_, pref)| kind_enabled(store, pref))
        .map(|(kind, _)| *kind)
        .collect()
}

const SYSTEM: &str = "You analyse one news article or podcast transcript. Answer with JSON only:\n\
{\"synopsis\": \"3-5 sentences: what the text is about and what happens in it\",\n\
 \"conclusions\": [\"what can reasonably be inferred or concluded from it: implications, causes, what it suggests; each one a full sentence\"],\n\
 \"intent\": \"inform | persuade | entertain | promote | opine | other, plus a few words on the apparent purpose\",\n\
 \"tone\": \"a few words: neutral, alarmed, celebratory, adversarial...\",\n\
 \"claims\": [\"specific factual claims a reader could verify\"],\n\
 \"entities\": [{\"name\": \"as written\", \"kind\": \"person|place|org|thing\",\n\
   \"category\": \"the class of thing it is, copied from the categories listed below (empty when none fits)\",\n\
   \"relation\": \"said | about | mentioned\",\n\
   \"by_whom\": \"who said it (for relation about; empty for said or mentioned)\",\n\
   \"quote\": \"an EXACT sentence copied from the text (required for said and about; for mentioned, the one sentence that names or describes it; empty only when no single sentence does)\",\n\
   \"stance\": \"positive | negative | neutral | disputed\"}]}\n\
Rules: conclusions are inference, so word them as such and never present them as stated facts. \
Quotes must be copied character for character from the text. If no single sentence names or \
describes an entity, leave its quote empty and use relation mentioned. Use only the text given. At most 25 entities; skip generic nouns, and never name a bare number (a model year like 2027, a price, a score) as an entity — a name has a word in it. \
A category is the CLASS OF THE ENTITY ITSELF, never the topic of the text: a car model is an \
Automobile even when the article is about its maker's earnings, and a person is a Politician rather \
than the subject they were asked about. Copy one label from the list under that entity's kind — \
\"person\", \"place\", \"org\" and \"thing\" are the kinds, never categories. Leave the category \
empty when no listed label fits — an empty category is honest, a wrong one is not.";

/// The categories an entity can be filed under: canonical label, the KIND it
/// belongs to, and the words a model actually writes for it.
///
/// `Honda Passport` → kind `thing` → category `Automobile`. The kind is the broad
/// bucket the analysis already answers with; this is the class a person means by
/// "group my entities by category". The model is GIVEN this list and its answer
/// is FOLDED onto it — "car", "vehicle" and "SUV" all become Automobile —
/// while a label that is not here becomes NO category (the entity then groups
/// under its kind, the honest bucket). Free-form labels were rejected on the
/// organizer's evidence: a model invents "Matthew Perry" as readily as
/// "Automobile", and a group named after a person is a wrong answer wearing a
/// category's clothes.
const CATEGORIES: &[(&str, &str, &[&str])] = &[
    // person
    ("Politician", "person", &["senator", "congressman", "governor", "mayor", "lawmaker", "prime minister", "cabinet minister", "head of state"]),
    ("Athlete", "person", &["athlete", "player", "quarterback", "pitcher", "coach", "goalkeeper", "golfer", "racing driver"]),
    ("Actor", "person", &["actor", "actress", "comedian", "performer", "voice actor"]),
    ("Musician", "person", &["musician", "singer", "rapper", "songwriter", "guitarist", "drummer"]),
    ("Author", "person", &["author", "writer", "novelist", "poet", "biographer"]),
    ("Journalist", "person", &["journalist", "reporter", "anchor", "columnist", "commentator"]),
    ("Business figure", "person", &["businessman", "businesswoman", "executive", "chief executive", "entrepreneur", "founder", "investor", "billionaire"]),
    ("Scientist", "person", &["scientist", "researcher", "physicist", "biologist", "economist", "academic"]),
    // org
    ("Company", "org", &["corporation", "firm", "business", "startup", "automaker", "carmaker", "airline", "bank", "retailer"]),
    ("Government agency", "org", &["agency", "department", "ministry", "regulator", "commission", "bureau"]),
    ("Political party", "org", &["party organization"]),
    ("Sports team", "org", &["team", "club", "franchise"]),
    ("University", "org", &["college", "school", "institute"]),
    ("News outlet", "org", &["newspaper", "magazine", "broadcaster", "news channel", "news site"]),
    ("Nonprofit", "org", &["charity", "foundation", "ngo", "advocacy group"]),
    ("Military unit", "org", &["army", "navy", "air force", "military", "regiment", "branch of service"]),
    ("Religious body", "org", &["church", "religion", "denomination", "diocese", "congregation"]),
    // place
    ("City", "place", &["town", "municipality"]),
    ("Region", "place", &["state", "province", "county", "district"]),
    ("Country", "place", &["nation"]),
    ("Building", "place", &["tower", "stadium", "arena", "museum", "office building"]),
    ("Landmark", "place", &["monument", "bridge", "park", "memorial", "historic site"]),
    ("Natural feature", "place", &["river", "mountain", "lake", "island", "forest", "desert", "ocean", "volcano"]),
    // thing
    ("Automobile", "thing", &["car", "vehicle", "truck", "suv", "pickup", "motorcycle", "minivan"]),
    ("Aircraft", "thing", &["airplane", "plane", "jet", "helicopter", "airliner"]),
    ("Vessel", "thing", &["ship", "boat", "ferry", "yacht", "submarine"]),
    ("Spacecraft", "thing", &["rocket", "satellite", "space station", "space probe"]),
    ("Train", "thing", &["locomotive", "railcar", "tram"]),
    ("Weapon", "thing", &["gun", "rifle", "pistol", "missile", "bomb", "artillery", "drone"]),
    ("Computer", "thing", &["laptop", "server", "processor", "chip", "gpu", "microchip"]),
    ("Smartphone", "thing", &["phone", "tablet", "mobile phone"]),
    ("Software", "thing", &["app", "application", "operating system", "browser", "program"]),
    ("Video game", "thing", &["game", "console"]),
    ("Drug", "thing", &["medicine", "medication", "vaccine", "pharmaceutical"]),
    ("Food", "thing", &["dish", "meal", "snack", "ingredient"]),
    ("Drink", "thing", &["beverage", "wine", "beer", "coffee", "whiskey"]),
    ("Animal", "thing", &["species", "dog", "cat", "bird", "whale", "bear"]),
    ("Film", "thing", &["movie", "documentary"]),
    ("Television series", "thing", &["tv series", "series", "show", "sitcom", "tv show"]),
    ("Book", "thing", &["novel", "memoir", "textbook"]),
    ("Album", "thing", &["ep", "record", "soundtrack"]),
    ("Song", "thing", &["single", "track", "anthem"]),
    ("Sport", "thing", &["sporting event", "match", "tournament", "league"]),
    ("Stock", "thing", &["share", "bond", "cryptocurrency", "currency", "fund"]),
];

/// Lowercased words only, so "Dr. Jane  Smith" and "dr jane smith" are one key.
pub fn entity_key(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Lowercased words only, for comparing a label with the list.
fn norm_label(label: &str) -> String {
    label
        .chars()
        .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// `cars` → `car`, `companies` → `company`: a plural is the same label.
fn singular(label: &str) -> String {
    if let Some(stem) = label.strip_suffix("ies") {
        if stem.len() >= 3 {
            return format!("{stem}y");
        }
    }
    if let Some(stem) = label.strip_suffix('s') {
        if stem.len() >= 3 && !stem.ends_with('s') {
            return stem.to_string();
        }
    }
    label.to_string()
}

/// Fold the model's label onto the list, or NOTHING when it is not on it.
///
/// The kind has to match too: a label from another kind is a misfiling (a
/// person filed as an Automobile), and letting it through would put an entity
/// in a group that describes something it is not.
///
/// Returns the canonical spelling (`Automobile`), or `""`.
pub fn fold_category(kind: &str, label: &str) -> String {
    let want = norm_label(label);
    if want.is_empty() {
        return String::new();
    }
    let want_singular = singular(&want);
    for (canonical, cat_kind, aliases) in CATEGORIES {
        if *cat_kind != kind {
            continue;
        }
        let cand = norm_label(canonical);
        let cand_singular = singular(&cand);
        if want == cand || want_singular == cand_singular {
            return (*canonical).to_string();
        }
        for alias in *aliases {
            let a = norm_label(alias);
            if want == a || want_singular == singular(&a) {
                return (*canonical).to_string();
            }
        }
    }
    String::new()
}

/// Every label with the kind it belongs to, as the picker offers them.
///
/// The page does not carry its own copy of this list: a category the select
/// shows but `fold_category` does not know is a choice the shell refuses, so
/// both sides read the ONE list.
pub fn categories() -> Vec<(&'static str, &'static str)> {
    CATEGORIES.iter().map(|(label, kind, _)| (*label, *kind)).collect()
}

/// The list as the prompts carry it: `person: Politician, Actor, …`.
fn category_labels() -> String {
    let mut kinds: Vec<(&str, Vec<&str>)> = Vec::new();
    for (canonical, kind, _) in CATEGORIES {
        match kinds.iter_mut().find(|(k, _)| k == kind) {
            Some((_, labels)) => labels.push(canonical),
            None => kinds.push((kind, vec![canonical])),
        }
    }
    kinds
        .into_iter()
        .map(|(kind, labels)| format!("{kind}: {}", labels.join(", ")))
        .collect::<Vec<_>>()
        .join("; ")
}

/// The category rules appended to the analysis prompt.
///
/// The EXAMPLES are load-bearing, not decoration — measured on the bench's
/// `llama3.2:3b` (2026-11-02, five phrasings, twenty real names per phrasing):
/// told the list and a paragraph of rules but no example, the model echoed the
/// KIND back for most entities ("Dune: Part Two" → `thing`), which folds to no
/// category at all and pushes the entity into its kind's bucket; with two
/// examples it labelled 16 of 20, and with the org example as well 20 of 20
/// (the one plain miss left was "The Bear" → Animal, a title the bare name
/// cannot disambiguate). So keep the examples, and keep them short: the same
/// benchmark showed a longer paragraph of prohibitions does WORSE than the
/// three examples alone.
fn category_rules() -> String {
    format!(
        "\nCategories — copy ONE label from the list under that entity's kind, never the kind itself \
(\"person\", \"place\", \"org\" and \"thing\" are the kinds), and leave it empty when nothing fits:\n\
{}\n\
Example entities: {{\"name\": \"Honda Passport\", \"kind\": \"thing\", \"category\": \"Automobile\"}}, \
{{\"name\": \"Jerome Powell\", \"kind\": \"person\", \"category\": \"Politician\"}}, \
{{\"name\": \"Meta\", \"kind\": \"org\", \"category\": \"Company\"}}.",
        category_labels()
    )
}

/// What the kind means, in the words that stop a model echoing it back.
fn kind_gloss(kind: &str) -> &'static str {
    match kind {
        "person" => "a person",
        "place" => "a place",
        "org" => "an organisation",
        _ => "a thing (an object, product or work)",
    }
}

/// File a name the model was shown only as a name (`backfill_category`).
const CATEGORY_SYSTEM: &str = "You file ONE named entity under a category. Answer with JSON only:\n\
{\"category\": \"one label copied from the list below, or empty when none fits\"}\n\
Example: Entity 'Honda Passport', kind thing -> {\"category\": \"Automobile\"}. Entity 'Jerome \
Powell', kind person -> {\"category\": \"Politician\"}. Entity 'Meta', kind org -> \
{\"category\": \"Company\"}. Never answer with the kind itself. Copy one label from the list \
under the entity's kind. Empty when nothing fits.";

/// The model's category label, from its JSON (or a bare word when it did not
/// answer with JSON — the label is folded either way, so prose just fails).
fn parse_category(raw: &str) -> String {
    if let (Some(s), Some(e)) = (raw.find('{'), raw.rfind('}')) {
        if s < e {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw[s..=e]) {
                return v
                    .get("category")
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
            }
        }
    }
    raw.trim().chars().take(40).collect::<String>()
}

/// Whitespace-collapsed lowercase text with `[MM:SS]` cue stamps removed.
fn flatten(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find('[') {
        out.push_str(&rest[..i]);
        match rest[i..].find(']') {
            Some(j) if rest[i + 1..i + j]
                .chars()
                .all(|c| c.is_ascii_digit() || c == ':' || c == '.') =>
            {
                rest = &rest[i + j + 1..];
            }
            _ => {
                out.push('[');
                rest = &rest[i + 1..];
            }
        }
    }
    out.push_str(rest);
    out.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

/// True when `quote` appears verbatim (ignoring case, spacing, cue stamps).
pub fn quote_is_verbatim(source: &str, quote: &str) -> bool {
    let q = flatten(quote);
    q.chars().count() >= 12 && flatten(source).contains(&q)
}

fn strings(v: &serde_json::Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(|x| x.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|s| s.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn text(v: &serde_json::Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").trim().to_string()
}

/// A bare number is not an entity.
///
/// The model reads "2027 Nissan Rogue" and files the model YEAR as a thing of
/// its own, so the index carried a dossier for `2027`, `1979` and `1921` — and
/// a bare number names nothing: it has no dossier to speak of, no category the
/// model can honestly give it, and it matches every other story about that year
/// (bench 2026-11-03: 2027 alone held 7 mentions, in the top ten of a 1,269
/// entity index). A name needs at least one letter to be a name; `Porsche 911`
/// and `90 years` stay, `911` and `2027` do not.
pub(crate) fn is_numeric_name(name: &str) -> bool {
    let name = name.trim();
    // "2027's" is the year with a possessive on it, not a name.
    let name = name
        .strip_suffix("'s")
        .or_else(|| name.strip_suffix("\u{2019}s"))
        .unwrap_or(name);
    let mut has_digit = false;
    for c in name.chars() {
        if c.is_numeric() {
            has_digit = true;
            continue;
        }
        if c.is_alphabetic() {
            return false;
        }
        // Punctuation a number can legitimately carry: 1,000 · 1921-1923 · '24.
        if !matches!(c, ' ' | ',' | '.' | '\'' | '\u{2019}' | '-' | '\u{2013}' | '/' | '+') {
            return false;
        }
    }
    has_digit
}

/// Turn the model's answer into an analysis + validated mentions.
pub fn parse_analysis(
    raw: &str,
    source: &str,
) -> Result<(SourceAnalysis, Vec<EntityMention>), String> {
    let (s, e) = (raw.find('{'), raw.rfind('}'));
    let (Some(s), Some(e)) = (s, e) else {
        return Err("the model did not answer with JSON".into());
    };
    let v: serde_json::Value =
        serde_json::from_str(&raw[s..=e]).map_err(|e| format!("unreadable JSON: {e}"))?;
    let synopsis = text(&v, "synopsis");
    if synopsis.is_empty() {
        return Err("the model returned no synopsis".into());
    }
    let mut mentions: Vec<EntityMention> = Vec::new();
    for item in v.get("entities").and_then(|x| x.as_array()).into_iter().flatten() {
        let name = text(item, "name");
        let key = entity_key(&name);
        if key.len() < 2 || mentions.len() >= MAX_MENTIONS || is_numeric_name(&name) {
            continue;
        }
        let kind = match text(item, "kind").to_lowercase().as_str() {
            k @ ("person" | "place" | "org" | "thing") => k.to_string(),
            _ => "thing".to_string(),
        };
        let mut relation = match text(item, "relation").to_lowercase().as_str() {
            r @ ("said" | "about") => r.to_string(),
            _ => "mentioned".to_string(),
        };
        let mut quote = text(item, "quote");
        if !quote.is_empty() && !quote_is_verbatim(source, &quote) {
            quote.clear();
        }
        if quote.is_empty() {
            relation = "mentioned".into();
        }
        let stance = match text(item, "stance").to_lowercase().as_str() {
            s @ ("positive" | "negative" | "neutral" | "disputed") => s.to_string(),
            _ => String::new(),
        };
        let category = fold_category(&kind, &text(item, "category"));
        let dup = mentions
            .iter()
            .any(|m| m.entity_key == key && m.relation == relation && m.quote == quote);
        if dup {
            continue;
        }
        mentions.push(EntityMention {
            entity_key: key,
            name,
            kind,
            category,
            relation,
            by_whom: text(item, "by_whom"),
            quote,
            stance,
            ..Default::default()
        });
    }
    let analysis = SourceAnalysis {
        source_kind: String::new(),
        source_id: String::new(),
        state: "done".into(),
        title: String::new(),
        outlet: String::new(),
        published_ms: 0,
        synopsis,
        conclusions: strings(&v, "conclusions"),
        intent: text(&v, "intent"),
        tone: text(&v, "tone"),
        claims: strings(&v, "claims"),
        model: None,
        error: None,
        updated_ms: 0,
    };
    Ok((analysis, mentions))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn analyse(
    store: &Store,
    profile: i64,
    kind: &str,
    id: &str,
    title: &str,
    outlet: &str,
    published_ms: i64,
    body: &str,
) {
    let model = crate::ollama::model_for("analysis");
    let prompt = format!(
        "Source: {outlet}\nTitle: {title}\n\nText:\n{}",
        body.chars().take(SOURCE_CHARS).collect::<String>()
    );
    let system = format!("{SYSTEM}{}", category_rules());
    let result = crate::ollama::chat_json(&system, &prompt, Some(model.as_str()))
        .and_then(|raw| parse_analysis(&raw, body));
    let (mut a, mentions) = match result {
        Ok(ok) => ok,
        Err(e) => (
            SourceAnalysis {
                source_kind: String::new(),
                source_id: String::new(),
                state: "failed".into(),
                title: String::new(),
                outlet: String::new(),
                published_ms: 0,
                synopsis: String::new(),
                conclusions: vec![],
                intent: String::new(),
                tone: String::new(),
                claims: vec![],
                model: None,
                error: Some(e),
                updated_ms: 0,
            },
            vec![],
        ),
    };
    a.source_kind = kind.into();
    a.source_id = id.into();
    a.title = title.into();
    a.outlet = outlet.into();
    a.published_ms = published_ms;
    a.model = Some(model);
    a.updated_ms = now_ms();
    if let Err(e) = store.source_analysis_put(profile, &a, &mentions) {
        eprintln!("[entities] could not store {kind} {id}: {e}");
    }
}

fn article_body(a: &FeedArticle) -> String {
    format!("{}\n\n{}", a.title, a.excerpt.clone().unwrap_or_default())
}

fn episode_body(e: &PodcastEpisode) -> Option<String> {
    let path = std::path::PathBuf::from(e.file_path.as_deref()?);
    crate::podcast_ai::transcript_sample_for(&path, SOURCE_CHARS)
}

/// What one backfill turn did, because "nothing to do" and "the model was not
/// there" must not look the same: the first is worth a long sleep, and the
/// second cost 15 minutes of the queue when they shared one answer (measured
/// on the bench, 2026-11-03 — the categoriser parked for a quarter of an hour
/// after one refused call).
#[derive(Debug, PartialEq)]
enum Backfill {
    Filed,
    Nothing,
    Failed,
}

/// File ONE entity the model has never been asked about (everything analysed
/// before categories existed), so an existing library fills in on its own.
///
/// The kind the analysis already answered with is the anchor: the model only
/// picks a label from that kind's list, and `fold_category` decides whether the
/// answer counts. A model failure writes NOTHING and returns false, so the pass
/// retries later instead of marking an entity unfiled for good.
fn backfill_category(store: &Store) -> Backfill {
    let Ok(profiles) = store.profiles_list() else {
        return Backfill::Failed;
    };
    let model = crate::ollama::model_for("analysis");
    for p in profiles {
        let Ok(rows) = store.entities_missing_category(p.id, 1) else {
            continue;
        };
        let Some((key, kind, name, quote)) = rows.into_iter().next() else {
            continue;
        };
        let context = if quote.is_empty() {
            "(no quote)".to_string()
        } else {
            quote.chars().take(400).collect::<String>()
        };
        let prompt = format!(
            "Entity: {name}\nKind: {kind} — {}\nHow it appeared: {context}\n\nCategories:\n{}",
            kind_gloss(&kind),
            category_labels()
        );
        let Ok(raw) = crate::ollama::chat_json(CATEGORY_SYSTEM, &prompt, Some(model.as_str())) else {
            // A dead model must not consume the queue: nothing is written, so
            // the entity is still unfiled next pass — but it IS a failure, and
            // a failure is not "nothing left to ask" (see `Backfill`).
            return Backfill::Failed;
        };
        let category = fold_category(&kind, &parse_category(&raw));
        return match store.entity_category_set(p.id, &key, &kind, &category) {
            Ok(_) => Backfill::Filed,
            Err(e) => {
                eprintln!("[entities] could not file {key}: {e}");
                Backfill::Failed
            }
        };
    }
    Backfill::Nothing
}

// ---------------------------------------------------------------------------
// Quote backfill (mentions analysed before the prompt asked for one)
// ---------------------------------------------------------------------------

/// Names one source's quote pass asks about: the analysis stores at most 25.
const MAX_QUOTE_NAMES: usize = 25;

/// Ask for the sentence that names each entity, from the text itself.
///
/// A `mentioned` mention used to carry no quote at all, which left the home
/// page's briefing showing the article's synopsis instead of what the text says
/// about the entity. One pass per source fills those in, and every answer is
/// validated verbatim (`quote_is_verbatim`) exactly like a fresh analysis — the
/// model may copy, never paraphrase.
const QUOTE_SYSTEM: &str = "You are given one text and a list of names it mentions. For each name, copy \
ONE sentence from the text that names or describes it, exactly as written. Answer with JSON only:\n\
{\"quotes\":[{\"name\":\"copied from the list\",\"quote\":\"the exact sentence\"}]}\n\
Rules: copy character for character from the text; never paraphrase, merge or shorten it; omit a name \
when no single sentence is about it; never invent a sentence. Use only the text given.";

/// Characters of source text one quote turn is worth sending.
///
/// A whole 12k-char analysis body costs minutes of prompt evaluation on a
/// CPU-only box, and a turn measured ~20 minutes there (media-box, 2026-11-03), so
/// a 247-source backlog would have taken days. The sentences that can quote a
/// name are a few hundred characters; the rest of the article is not evidence.
const QUOTE_BODY_CHARS: usize = 3_000;
/// Context kept either side of a name's occurrence, before the window is
/// widened to sentence boundaries.
const QUOTE_CONTEXT_CHARS: usize = 220;

fn is_sentence_end(c: char) -> bool {
    matches!(c, '.' | '!' | '?' | '\n' | '。')
}

/// The part of the source worth asking about: every sentence that names one of
/// the entities, with enough context to be copyable, and bounded.
///
/// Searching is done on a char-shadowed lowercase copy so an uppercase spelling
/// in the text still matches the entity's stored name, and indices stay aligned
/// with the original (a `to_lowercase()` of the whole string would not be).
/// When no name appears anywhere the head of the text is the fallback: an entity
/// can be described without being named, and that sentence is then the answer.
fn quote_excerpt(body: &str, names: &[(String, String)]) -> String {
    let orig: Vec<char> = body.chars().collect();
    if orig.is_empty() {
        return String::new();
    }
    let lower: Vec<char> = orig
        .iter()
        .map(|c| c.to_lowercase().next().unwrap_or(*c))
        .collect();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for (_, name) in names {
        // The stored name is often longer than the prose: "Honda Passport" is
        // shipped and reviewed as "the Passport". Each word of the name is a
        // fallback spelling, longest first, so its sentence is still offered —
        // the model may copy and `quote_is_verbatim` is the guard against it
        // inventing something.
        let mut needles: Vec<Vec<char>> = vec![name
            .chars()
            .flat_map(|c| c.to_lowercase())
            .collect::<Vec<_>>()];
        let mut words: Vec<String> = name
            .split(|c: char| !c.is_alphanumeric())
            .filter(|w| w.chars().count() >= 4)
            .map(str::to_string)
            .collect();
        words.sort_by_key(|w| std::cmp::Reverse(w.chars().count()));
        needles.extend(
            words
                .into_iter()
                .map(|w| w.chars().flat_map(|c| c.to_lowercase()).collect::<Vec<_>>()),
        );
        for needle in needles.into_iter().filter(|n| n.len() >= 2) {
            let mut hits = 0;
            'scan: for start in 0..=lower.len().saturating_sub(needle.len()) {
                if lower[start..start + needle.len()] != needle[..] {
                    continue;
                }
                // Grab the whole sentence: a quote cut mid-sentence is not one
                // the model can copy, and `quote_is_verbatim` would reject it.
                let mut a = start.saturating_sub(QUOTE_CONTEXT_CHARS);
                while a > 0 && !is_sentence_end(orig[a - 1]) {
                    a -= 1;
                }
                let mut b = (start + needle.len() + QUOTE_CONTEXT_CHARS).min(orig.len());
                while b < orig.len() && !is_sentence_end(orig[b]) {
                    b += 1;
                }
                spans.push((a, b.min(orig.len())));
                hits += 1;
                // Two mentions of a name are plenty: the third is usually a list.
                if hits >= 2 {
                    break 'scan;
                }
            }
            // A spelling that appears is the best evidence this name has.
            if hits > 0 {
                break;
            }
        }
    }
    if spans.is_empty() {
        return orig.into_iter().take(QUOTE_BODY_CHARS).collect();
    }
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (a, b) in spans {
        match merged.last_mut() {
            // Overlapping or adjacent windows are one piece of text.
            Some(last) if a <= last.1 + 1 => last.1 = last.1.max(b),
            _ => merged.push((a, b)),
        }
    }
    let mut out = String::new();
    for (a, b) in merged {
        let piece: String = orig[a..b].iter().collect();
        let piece = piece.trim();
        if piece.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push_str("\n…\n");
        }
        out.push_str(piece);
        if out.chars().count() >= QUOTE_BODY_CHARS {
            break;
        }
    }
    out.chars().take(QUOTE_BODY_CHARS).collect()
}

fn quotes_prompt(body: &str, names: &[(String, String)]) -> String {
    let list = names
        .iter()
        .map(|(_, name)| format!("- {name}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "Text:\n{}\n\nNames mentioned in it:\n{list}",
        quote_excerpt(body, names)
    )
}

/// The model's `{name, quote}` pairs, leniently: fenced JSON, a bare array and
/// a `quotes` wrapper all parse, and anything else is "nothing usable".
fn parse_quotes(raw: &str) -> Vec<(String, String)> {
    let start = raw.find(['{', '[']);
    let end = raw.rfind(['}', ']']);
    let Some(json) = start.zip(end).map(|(s, e)| &raw[s..=e]) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(json) else {
        return Vec::new();
    };
    let list = value
        .get("quotes")
        .and_then(|q| q.as_array())
        .or_else(|| value.as_array());
    let Some(list) = list else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|item| {
            let name = item.get("name")?.as_str()?.trim().to_string();
            let quote = item.get("quote")?.as_str()?.trim().to_string();
            (!name.is_empty() && !quote.is_empty()).then_some((name, quote))
        })
        .collect()
}

/// Start of the window the index reads, for the About panel's quote figures
/// (`entity_quote_progress`) — the same bound the backfill selects sources by,
/// so "N mentions still need a quote" is a count it can really reach.
pub fn quote_window_start() -> i64 {
    analysis_window_start()
}

/// Start of the window the ANALYSER reads.
///
/// `articles_pending_analysis` is asked for `now - ARTICLE_WINDOW_MS`, so anything
/// priced outside that span is work the worker will never pick up — which is why
/// the backlog count (`store::entity_analysis_backlog`) takes this bound and not
/// "everything the store still holds". One number, two readers.
pub fn analysis_window_start() -> i64 {
    now_ms() - ARTICLE_WINDOW_MS
}

/// The text a source was analysed from, or `None` when it is gone (an article
/// pruned by retention, an episode whose file was deleted).
fn source_body(store: &Store, profile: i64, kind: &str, id: &str) -> Option<String> {
    if kind == "episode" {
        let episodes = store.podcast_episodes_list(profile).ok()?;
        let episode = episodes.into_iter().find(|e| e.episode_id == id)?;
        return episode_body(&episode);
    }
    let article = store.feed_article_get(profile, id).ok().flatten()?;
    Some(article_body(&article))
}

/// How long the quote backfill can go without asking anything before it is
/// reported as STUCK rather than busy.
///
/// One turn is one SOURCE — seconds on a GPU box, a couple of minutes on a
/// CPU-only one — so an hour of silence with work still queued is a model that
/// is down, a worker thread that died, or a queue nothing is reaching. Never a
/// slow pass. The entity page and About carry the same bound
/// (`entity-quote.util.ts`); this copy is what the unit LOG says, because a
/// headless box has no page to open and the symptom is otherwise nothing but
/// quotes that never arrive.
pub const QUOTE_STALL_MS: i64 = 60 * 60 * 1000;

/// Has the backfill gone quiet with work left? A queue nothing has ever asked
/// is a fresh install, not a stall.
fn quote_stalled(progress: &crate::store::EntityQuoteProgress, now: i64) -> bool {
    progress.missing > 0
        && progress.asked > 0
        && progress.last_ms > 0
        && now - progress.last_ms > QUOTE_STALL_MS
}

/// The line the worker logs when the queue has gone quiet (`None`: not stalled).
///
/// Separate from the logging so the sentence a headless box's journal carries
/// can be asserted and PRINTED without waiting out an hour of real silence —
/// the wording is the deliverable, and a journal is a hard place to review one.
fn quote_stall_line(progress: &crate::store::EntityQuoteProgress, now: i64) -> Option<String> {
    if !quote_stalled(progress, now) {
        return None;
    }
    Some(format!(
        "[entities] quote backfill has asked nothing for {:.1}h — {} mention(s) in {} source(s) \
         still need a quote (the model may be busy or down)",
        (now - progress.last_ms) as f64 / 3_600_000.0,
        progress.missing,
        progress.sources
    ))
}

/// Fill in the quotes of ONE source whose mentions have none.
///
/// Newest source first, one model call per pass (the same budget rule the rest
/// of this worker follows). A source is asked once: the attempt is stamped
/// whatever the answer, because "no single sentence names that one" is an
/// answer and re-asking would spend a model call per pass forever. A failed
/// call writes NO stamp, so the source is retried later instead of being given
/// up on. A source whose text is gone is stamped too — there is nothing left to
/// read.
fn quote_backfill(store: &Store) -> Backfill {
    let now = now_ms();
    let Ok(profiles) = store.profiles_list() else {
        eprintln!("[entities] quote backfill: could not read the profiles");
        return Backfill::Failed;
    };
    let model = crate::ollama::model_for("analysis");
    let kinds = enabled_kinds(store);
    for p in profiles {
        // A failed query used to `continue`, which reads exactly like an empty
        // queue: the thread then slept 15 minutes and nothing was ever logged
        // (bench 2026-11-03, four minutes of a silent backfill). Say it.
        let rows = match store.entity_sources_missing_quote(
            p.id,
            &kinds,
            now - ARTICLE_WINDOW_MS,
            now - RETRY_MS,
            1,
        ) {
            Ok(rows) => rows,
            Err(e) => {
                eprintln!("[entities] quote backfill: queue query failed: {e}");
                return Backfill::Failed;
            }
        };
        let Some((kind, id)) = rows.into_iter().next() else {
            continue;
        };
        let Some(body) = source_body(store, p.id, &kind, &id) else {
            let _ = store.entity_quote_attempt_set(p.id, &kind, &id, now);
            return Backfill::Filed;
        };
        let Ok(names) = store.entity_names_missing_quote(p.id, &kind, &id, MAX_QUOTE_NAMES as i64)
        else {
            eprintln!("[entities] quote backfill: could not list the names in {kind} {id}");
            return Backfill::Failed;
        };
        if names.is_empty() {
            let _ = store.entity_quote_attempt_set(p.id, &kind, &id, now);
            return Backfill::Filed;
        }
        let Ok(raw) = crate::ollama::chat_json(
            QUOTE_SYSTEM,
            &quotes_prompt(&body, &names),
            Some(model.as_str()),
        ) else {
            eprintln!("[entities] quote backfill: no answer for {kind} {id} (model {model})");
            return Backfill::Failed;
        };
        for (name, quote) in parse_quotes(&raw) {
            let key = entity_key(&name);
            // Only a name this source actually asks about, and only a sentence
            // the source really contains: a paraphrase is dropped, never kept.
            if !names.iter().any(|(k, n)| k == &key || entity_key(n) == key) {
                continue;
            }
            if !quote_is_verbatim(&body, &quote) {
                continue;
            }
            if let Err(e) = store.entity_mention_quote_set(p.id, &kind, &id, &key, &quote) {
                eprintln!("[entities] could not quote {key} in {kind} {id}: {e}");
            }
        }
        let _ = store.entity_quote_attempt_set(p.id, &kind, &id, now);
        return Backfill::Filed;
    }
    Backfill::Nothing
}

/// One source per call. Returns true when there was work, so the caller keeps
/// going without sleeping the full interval.
fn analyse_pass(store: &Store) -> bool {
    // A person is waiting on the model: yield, and do NOT record a failure.
    // Queueing an analysis behind somebody's request gives them a nine-minute
    // model load for their question, and the analysis it displaces would be
    // parked six hours if it lost that race. Wait for the next tick.
    if crate::ollama::interactive_busy() {
        return false;
    }
    let now = now_ms();
    let Ok(profiles) = store.profiles_list() else {
        return false;
    };
    // A kind the user turned off is not queued at all: its backlog waits (the
    // rows are untouched) until it is switched back on.
    let episodes_on = kind_enabled(store, EPISODE_PREF);
    let articles_on = kind_enabled(store, ARTICLE_PREF);
    for p in profiles {
        if episodes_on {
            if let Ok(rows) = store.episodes_pending_analysis(p.id, now - RETRY_MS, 1) {
                if let Some(e) = rows.first() {
                    match episode_body(e) {
                        Some(body) => analyse(
                            store, p.id, "episode", &e.episode_id, &e.title, &e.podcast_title,
                            e.published_ms, &body,
                        ),
                        None => {
                            let a = SourceAnalysis {
                                source_kind: "episode".into(),
                                source_id: e.episode_id.clone(),
                                state: "failed".into(),
                                title: e.title.clone(),
                                outlet: e.podcast_title.clone(),
                                published_ms: e.published_ms,
                                synopsis: String::new(),
                                conclusions: vec![],
                                intent: String::new(),
                                tone: String::new(),
                                claims: vec![],
                                model: None,
                                error: Some("transcript unavailable".into()),
                                updated_ms: now,
                            };
                            let _ = store.source_analysis_put(p.id, &a, &[]);
                        }
                    }
                    return true;
                }
            }
        }
        if articles_on {
            if let Ok(rows) =
                store.articles_pending_analysis(p.id, now - ARTICLE_WINDOW_MS, now - RETRY_MS, 1)
            {
                if let Some(a) = rows.first() {
                    analyse(
                        store, p.id, "article", &a.article_id, &a.title, &a.provider,
                        a.published_ms, &article_body(a),
                    );
                    return true;
                }
            }
        }
    }
    false
}

/// How often the categoriser may tell an open page to re-read itself.
const CATEGORY_EMIT_MS: u128 = 20_000;

/// Whether the stall notice is due: once per UTC day, never once per pass.
///
/// The analyser wakes every ten minutes while it is stalled, so a notice
/// without this would put the same sentence in the bell 144 times a day. `last`
/// is 0 on a fresh start, which is never today's day number — a restart says it
/// once more, which is honest rather than noisy.
fn stall_notice_due(day: i64, last_announced: i64) -> bool {
    day != last_announced
}

/// The day the stall notice was last sent.
///
/// In a static rather than a local, because the once-a-day rule made the notice
/// impossible to prove on a live box: the only ways to see it twice were to wait
/// for midnight or to restart, and a restart reset the stamp by accident.
/// `entities_stall_reset` clears it on purpose (and reports the queue it would
/// announce), so "it did not ring" can be told apart from "there was nothing to
/// ring about".
pub static STALL_DAY: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// Record that today's notice went out.
pub fn note_stall_notice(day: i64) {
    STALL_DAY.store(day, std::sync::atomic::Ordering::Relaxed);
}

/// Forget it, so the next idle pass may ring again.
pub fn reset_stall_notice() {
    STALL_DAY.store(0, std::sync::atomic::Ordering::Relaxed);
}

/// What the starved notice would say RIGHT NOW — whether or not it is due.
///
/// "Nothing rang" has three causes: no work, a queue that is moving, or a notice
/// already sent today. This answers which one from the same queries the emit
/// uses, so a bench can prove the notice without waiting for the day stamp.
pub fn stall_report(store: &Store) -> serde_json::Value {
    let now = now_ms();
    let retry_before = now.saturating_sub(RETRY_MS);
    let backlog = store
        .entity_analysis_backlog(
            crate::store::DEFAULT_PROFILE_ID,
            analysis_window_start(),
            retry_before,
        )
        .unwrap_or(0);
    let last_done_ms = store
        .entity_analysis_health(crate::store::DEFAULT_PROFILE_ID, retry_before)
        .map(|health| health.last_done_ms)
        .unwrap_or(0);
    let holders: Vec<String> = crate::ollama_lan::exposure(&crate::ollama::base_url(), false)
        .peers
        .iter()
        .map(holder_label)
        .collect();
    let hours_since = if last_done_ms > 0 {
        Some((now.max(last_done_ms) - last_done_ms) / 3_600_000)
    } else {
        None
    };
    // The once-a-day stamp is the APP's own state — a child process reading the
    // same database has a stamp of its own — so it is not part of this report:
    // the command adds it. What is left answers "what would the notice say"
    // from the queue alone, which is the question a bench and an MCP client ask.
    serde_json::json!({
        "backlog": backlog,
        "lastDoneMs": last_done_ms,
        "hoursSince": hours_since,
        "starved": starve_due(backlog, last_done_ms, now),
        "holders": holders,
    })
}

/// Whether today's notice has already gone out (app-process state).
pub fn notice_sent_today() -> bool {
    let day = now_ms() / 86_400_000;
    !stall_notice_due(day, STALL_DAY.load(std::sync::atomic::Ordering::Relaxed))
}

/// How long a queue with work in it may make no progress before it is starved.
///
/// An analysis is minutes, not hours, so six hours of nothing while sources
/// wait means the worker is not getting a turn at all: the model answers other
/// callers, the window hides the queue, or a thread died without an error.
pub const STARVE_MS: i64 = 6 * 3_600_000;

/// Is the index starved? Pure, so the arithmetic is testable without a store.
///
/// A box that has never finished ONE analysis has no pace to judge (a fresh
/// install with a big backlog is a library being read for the first time), and
/// an empty queue cannot be starved by definition.
pub fn starve_due(backlog: i64, last_done_ms: i64, now_ms: i64) -> bool {
    backlog > 0 && last_done_ms > 0 && now_ms.saturating_sub(last_done_ms) >= STARVE_MS
}

/// How one attached device is named in the notice: `192.0.2.237 (5 socket(s))`.
///
/// Pure and tiny, but it is the half that makes the notice actionable — "the
/// model has had no turn" and "another machine is holding all five sockets of
/// it" are different mornings, and the bench shape was the second one.
pub fn holder_label(peer: &crate::ollama_lan::LanPeer) -> String {
    format!("{} ({} socket(s))", peer.addr, peer.count)
}

/// The `starved` notice's payload, built here so a test can see it whole.
pub fn starved_payload(
    backlog: i64,
    last_done_ms: i64,
    holders: Vec<String>,
) -> serde_json::Value {
    serde_json::json!({
        "reason": "starved",
        "backlog": backlog,
        "lastDoneMs": last_done_ms,
        "holders": holders,
    })
}

/// The other stall: nothing FAILED, nothing finished, sources waiting.
///
/// `stalled_index` only reports parked failures, so a queue with zero failures
/// and zero progress said nothing at all — the shape a worker with no turn
/// takes, and the one the bench sat in for days (2026-11-04).
pub fn starved_index(store: &Store) -> Option<(i64, i64)> {
    let now = now_ms();
    let retry_before = now.saturating_sub(RETRY_MS);
    let health = store
        .entity_analysis_health(crate::store::DEFAULT_PROFILE_ID, retry_before)
        .ok()?;
    let backlog = store
        .entity_analysis_backlog(
            crate::store::DEFAULT_PROFILE_ID,
            analysis_window_start(),
            retry_before,
        )
        .ok()?;
    starve_due(backlog, health.last_done_ms, now).then_some((backlog, health.last_done_ms))
}

/// Whether the index has work waiting but has finished nothing for two days.
///
/// The failure this answers (bench 2026-11-04): every analysis timed out for
/// days, each failure was parked six hours, and the index sat at two sources
/// while every surface looked healthy. Nothing is broken *now*, so no error is
/// ever raised — only a clock says it out loud. `None` means "not stalled",
/// including a store read that failed, which is not evidence of anything.
pub fn stalled_index(store: &Store) -> Option<(i64, i64, String, String)> {
    let now = now_ms();
    let recent = store
        .entity_analysis_daily(crate::store::DEFAULT_PROFILE_ID, 2, now)
        .ok()?;
    if recent.iter().any(|(_, done)| *done > 0) {
        return None;
    }
    let health = store
        .entity_analysis_health(
            crate::store::DEFAULT_PROFILE_ID,
            now.saturating_sub(RETRY_MS),
        )
        .ok()?;
    if health.failed <= 0 {
        return None;
    }
    Some((
        health.failed,
        health.last_ms,
        health.last_error,
        health.model,
    ))
}

/// Three threads, because the queues are independent: analysing a source is a
/// whole article through the model (minutes on a CPU box), filing an entity is
/// one short question, and filling in a missing quote is one question per
/// SOURCE. Running them in ONE pass put every category behind an analysis —
/// measured on the bench (2026-11-03, media-box): the worker had been up for a
/// full pass and 1,360 stored mentions were still unfiled, because the pass
/// spent its turn on an article and only then asked about one name. A library
/// that predates categories would take days to fill in.
///
/// So: the analyser keeps its own idle cadence (one source, then 10 min of
/// quiet), the categoriser walks the backlog one entity at a time with a second
/// between them, and the quote backfill does one source per turn — the two
/// backfills are a gentle trickle beside a recording, and neither can delay a
/// new analysis.
pub fn spawn_worker(store: Arc<Store>, app: crate::AppHandle) {
    if std::env::var("THEDOREY_ENTITIES").as_deref() == Ok("0") {
        return;
    }
    // New sources first: a fresh analysis carries its own categories, so it
    // shortens the backfill's queue instead of lengthening it.
    let analyser = {
        let (store, app) = (store.clone(), app.clone());
        std::thread::Builder::new()
            .name("entities".into())
            .spawn(move || {
                std::thread::sleep(Duration::from_secs(240));
                loop {
                    // The knowledge index is the app's heaviest model
                    // consumer, and nothing reads it in real time: a source
                    // waits for an idle box rather than competing with a
                    // capture or a spoken question. The stall notices below
                    // stay meaningful because they are only reached when the
                    // gate above let a turn run.
                    if !crate::schedule::idle(&store) {
                        std::thread::sleep(Duration::from_secs(300));
                        continue;
                    }
                    if analyse_pass(&store) {
                        let _ = app.emit("entities://updated", ());
                        std::thread::sleep(Duration::from_secs(2));
                    } else {
                        // Nothing finished: a quiet library, a worker that
                        // cannot get the model, or a queue that is merely
                        // STARVED. None of those raises an error anywhere, so
                        // the index says it once a day instead of letting the
                        // library look empty. A person using the model is not
                        // the index's fault and must not ring the bell.
                        let day = now_ms() / 86_400_000;
                        if !crate::ollama::interactive_busy()
                            && stall_notice_due(
                                day,
                                STALL_DAY.load(std::sync::atomic::Ordering::Relaxed),
                            )
                        {
                            if let Some((failed, last_ms, last_error, model)) = stalled_index(&store) {
                                note_stall_notice(day);
                                eprintln!(
                                    "[entities] no analysis has finished in two days while {failed} source(s) wait for the model (last: {model} said {last_error})"
                                );
                                let _ = app.emit(
                                    "entities://stalled",
                                    serde_json::json!({
                                        "reason": "failed",
                                        "failed": failed,
                                        "lastMs": last_ms,
                                        "lastError": last_error,
                                        "model": model,
                                    }),
                                );
                            } else if let Some((backlog, last_done_ms)) = starved_index(&store) {
                                note_stall_notice(day);
                                // WHO is holding the turn. This app's own
                                // requests are excluded (the guard above), so
                                // the remaining case is another device
                                // streaming to this box's Ollama — the bench
                                // shape: five sockets from one machine, and
                                // every local turn queues behind them. Naming
                                // it is the difference between "the index is
                                // broken" and "something else owns the GPU".
                                let who: Vec<String> = crate::ollama_lan::exposure(
                                    &crate::ollama::base_url(),
                                    false,
                                )
                                .peers
                                .iter()
                                .map(holder_label)
                                .collect();
                                eprintln!(
                                    "[entities] {backlog} source(s) are waiting and nothing has been analysed since {last_done_ms} — the worker has had no turn{}",
                                    if who.is_empty() {
                                        String::new()
                                    } else {
                                        format!("; attached to this Ollama: {}", who.join(", "))
                                    }
                                );
                                let _ = app.emit(
                                    "entities://stalled",
                                    starved_payload(backlog, last_done_ms, who),
                                );
                            }
                        }
                        std::thread::sleep(Duration::from_secs(600));
                    }
                }
            })
    };
    // The two backfills start a little later (the analysis goes first) and each
    // keeps ONE question in flight at a time. They take their own handles: the
    // categoriser below owns the originals.
    let quotes_store = store.clone();
    let quotes_app = app.clone();
    let categoriser = std::thread::Builder::new()
        .name("entity-categories".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(300));
            let mut last_emit = now_ms();
            loop {
                if !crate::schedule::idle(&store) {
                    std::thread::sleep(Duration::from_secs(300));
                    continue;
                }
                match backfill_category(&store) {
                    Backfill::Filed => {
                        if (now_ms() - last_emit) as u128 >= CATEGORY_EMIT_MS {
                            last_emit = now_ms();
                            let _ = app.emit("entities://updated", ());
                        }
                        std::thread::sleep(Duration::from_secs(1));
                    }
                    // A model that was not there is not an empty queue: try
                    // again soon, the entity is still waiting.
                    Backfill::Failed => std::thread::sleep(Duration::from_secs(60)),
                    // Nothing left to ask: a new mention arrives UNFILED only
                    // when an analysis goes through, so a slow idle is right.
                    Backfill::Nothing => std::thread::sleep(Duration::from_secs(900)),
                }
            }
        });
    // Quotes are an improvement to an answer that already exists, so this
    // queue goes last and never takes the analyser's turn.
    let quoter = std::thread::Builder::new()
        .name("entity-quotes".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(420));
            eprintln!("[entities] quote backfill running (one source a turn)");
            let mut last_emit = now_ms();
            let mut stall_logged = false;
            let mut failures: u32 = 0;
            loop {
                if !crate::schedule::idle(&quotes_store) {
                    std::thread::sleep(Duration::from_secs(300));
                    continue;
                }
                match quote_backfill(&quotes_store) {
                    Backfill::Filed => {
                        failures = 0;
                        if (now_ms() - last_emit) as u128 >= CATEGORY_EMIT_MS {
                            last_emit = now_ms();
                            let _ = quotes_app.emit("entities://updated", ());
                        }
                        std::thread::sleep(Duration::from_secs(1));
                    }
                    Backfill::Failed => {
                        failures += 1;
                        // A model that will not answer is the one way this
                        // queue stops with work left, and a headless box has no
                        // page to show it: say it once, then every half hour
                        // rather than on every retry.
                        if failures == 1 || failures % 30 == 0 {
                            let depth = quote_depth_all(&quotes_store).unwrap_or_default();
                            eprintln!(
                                "[entities] quote backfill could not ask — {} mention(s) in {} source(s) still need a quote; the model did not answer, retrying in 60s",
                                depth.missing, depth.sources
                            );
                        }
                        std::thread::sleep(Duration::from_secs(60));
                    }
                    Backfill::Nothing => {
                        failures = 0;
                        std::thread::sleep(Duration::from_secs(900));
                    }
                }
                // The queue's own state, whatever that turn did: a pass that
                // returns without moving the stamp is not progress, and the
                // count alone would look like a queue that is merely slow.
                match quote_depth_all(&quotes_store)
                    .and_then(|progress| quote_stall_line(&progress, now_ms()))
                {
                    Some(line) => {
                        if !stall_logged {
                            stall_logged = true;
                            eprintln!("{line}");
                        }
                    }
                    // Not stalled — including a read that failed, which is not
                    // evidence of anything.
                    None => {
                        if stall_logged {
                            stall_logged = false;
                            eprintln!("[entities] quote backfill moving again");
                        }
                    }
                }
            }
        });
    if analyser.is_err() || categoriser.is_err() || quoter.is_err() {
        eprintln!("[entities] could not start a worker thread");
    }
}

/// The quote queue summed over EVERY profile.
///
/// `entity_quote_progress` is scoped to one profile because the page is, while
/// the backfill worker walks all of them in one pass — so its single journal
/// line describes the box. A per-profile read there would call another
/// profile's quiet queue stalled for ever (and report one profile's depth as
/// the whole backlog).
fn quote_depth_all(store: &Store) -> Option<EntityQuoteProgress> {
    let profiles = store.profiles_list().ok()?;
    let since = quote_window_start();
    let mut total = EntityQuoteProgress::default();
    let mut seen = false;
    for profile in profiles {
        let progress = store.entity_quote_progress(profile.id, since).ok()?;
        total.missing += progress.missing;
        total.sources += progress.sources;
        total.asked += progress.asked;
        total.last_ms = total.last_ms.max(progress.last_ms);
        seen = true;
    }
    seen.then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The stamp is a day's news, so the only way to see it twice used to be
    /// midnight or a restart. Clearing it on purpose must actually let the
    /// notice be DUE again — otherwise the command is theatre.
    #[test]
    fn a_reset_stall_stamp_lets_the_notice_ring_again() {
        let day = 20_600;
        note_stall_notice(day);
        let last = STALL_DAY.load(std::sync::atomic::Ordering::Relaxed);
        assert!(!stall_notice_due(day, last), "today's notice already went out");

        reset_stall_notice();
        let last = STALL_DAY.load(std::sync::atomic::Ordering::Relaxed);
        assert!(stall_notice_due(day, last), "a reset must make it due again");
    }

    /// The starved notice has to NAME who holds the model, because the two
    /// readings of the same silence are fixed differently: an index nothing can
    /// reach, versus another machine streaming to this box's Ollama (bench
    /// 2026-11-04: one device held five sockets for days).
    #[test]
    fn a_starved_notice_names_the_device_holding_the_model() {
        let peers = vec![crate::ollama_lan::LanPeer {
            addr: "192.0.2.237".to_string(),
            count: 5,
        }];
        let holders: Vec<String> = peers.iter().map(holder_label).collect();
        assert_eq!(holders, vec!["192.0.2.237 (5 socket(s))"]);

        let payload = starved_payload(6071, 1_700_000_000_000, holders);
        assert_eq!(payload["reason"], "starved");
        assert_eq!(payload["backlog"], 6071);
        assert_eq!(payload["lastDoneMs"], 1_700_000_000_000i64);
        assert_eq!(payload["holders"][0], "192.0.2.237 (5 socket(s))");

        // Nobody else attached: the notice is what it always was, and the
        // holders field is an empty list rather than missing or null — the bell
        // reads `.length`, and a null there would have to be special-cased.
        assert_eq!(starved_payload(3, 1, Vec::new())["holders"], serde_json::json!([]));
    }

    const SRC: &str = "[00:01.000] The mayor said the bridge will\n[00:04.000] reopen in March after repairs.";

    /// The analyser wakes every ten minutes while it is stalled, so the notice
    /// is a DAY's news: once, not once a pass — and a restart (last = 0) still
    /// has to say it.
    #[test]
    fn the_stall_notice_is_a_days_news_not_a_passs() {
        let day = 20_372i64;
        assert!(stall_notice_due(day, 0), "a fresh start says it once");
        assert!(
            !stall_notice_due(day, day),
            "and not on the next ten-minute wake"
        );
        assert!(stall_notice_due(day + 1, day), "tomorrow is new");
    }

    /// A queue with work in it and no progress is STARVED even when nothing
    /// failed — the state `stalled_index` cannot see, because it only counts
    /// parked failures. A box that has never finished one has no pace to judge,
    /// and an empty queue is not starved.
    #[test]
    fn a_starved_queue_needs_work_and_a_long_silence() {
        let now = 1_800_000_000_000i64;
        assert!(starve_due(6_071, now - STARVE_MS - 1, now));
        assert!(
            !starve_due(6_071, now - 60_000, now),
            "a minute of quiet is a turn in flight"
        );
        assert!(!starve_due(0, now - STARVE_MS, now), "an empty queue is not starved");
        assert!(
            !starve_due(6_071, 0, now),
            "never finished one: a fresh install has no pace to judge"
        );
    }

    /// The stall report is about a queue that has stopped MOVING, so a fresh
    /// install (nothing asked yet), an empty queue and a queue asked a minute
    /// ago are all "not stalled" — only work left plus an hour of silence is.
    #[test]
    fn a_quote_queue_is_stalled_only_when_it_has_gone_quiet_with_work_left() {
        let now = 1_800_000_000_000i64;
        let progress = |missing: i64, asked: i64, last_ms: i64| crate::store::EntityQuoteProgress {
            missing,
            sources: 4,
            asked,
            last_ms,
        };

        assert!(quote_stalled(&progress(1293, 21, now - QUOTE_STALL_MS - 1), now));
        // Two hours ago, the bench's real shape when the model went away.
        assert!(quote_stalled(&progress(1293, 21, now - 2 * QUOTE_STALL_MS), now));

        assert!(!quote_stalled(&progress(1293, 21, now - 60_000), now), "a minute is busy");
        assert!(!quote_stalled(&progress(0, 21, 1), now), "nothing left to ask");
        assert!(!quote_stalled(&progress(1293, 0, 0), now), "never asked is a fresh install");
    }

    #[test]
    fn keys_ignore_case_and_punctuation() {
        assert_eq!(entity_key("Dr. Jane  Smith"), entity_key("dr jane smith"));
    }

    #[test]
    fn quote_must_be_in_the_source_across_cue_stamps() {
        assert!(quote_is_verbatim(SRC, "the bridge will reopen in March after repairs"));
        assert!(!quote_is_verbatim(SRC, "the bridge will never reopen again"));
    }

    #[test]
    fn invented_quotes_are_dropped_and_demoted() {
        let raw = r#"{"synopsis":"A bridge reopens.","conclusions":["Traffic improves."],
          "entities":[{"name":"Mayor","kind":"person","relation":"said","quote":"the bridge will reopen in March after repairs"},
                      {"name":"Governor","kind":"person","relation":"said","quote":"I never said that at all"}]}"#;
        let (a, m) = parse_analysis(raw, SRC).unwrap();
        assert_eq!(a.conclusions.len(), 1);
        assert_eq!(m[0].relation, "said");
        assert_eq!(m[1].relation, "mentioned");
        assert!(m[1].quote.is_empty());
    }

    #[test]
    fn a_category_folds_onto_the_list_for_its_own_kind() {
        // The whole point: "Honda Passport" is a thing filed under Automobile,
        // whatever word the model reached for.
        for label in ["Automobile", "car", "Cars", "vehicle", "SUVs", "truck"] {
            assert_eq!(fold_category("thing", label), "Automobile", "{label}");
        }
        assert_eq!(fold_category("place", "cities"), "City");
        assert_eq!(fold_category("org", "Companies"), "Company");
        assert_eq!(fold_category("person", "Senator"), "Politician");

        // A label from another kind is a misfiling, and an invented label is
        // no category at all — the entity then groups under its kind.
        assert_eq!(fold_category("thing", "politician"), "");
        assert_eq!(fold_category("person", "Automobile"), "");
        assert_eq!(fold_category("thing", "Matthew Perry"), "");
        assert_eq!(fold_category("thing", "  "), "");
    }

    #[test]
    fn an_analysed_entity_carries_its_folded_category() {
        let raw = r#"{"synopsis":"A car review.","entities":[
          {"name":"Honda Passport","kind":"thing","category":"cars","relation":"mentioned"},
          {"name":"Honda","kind":"org","category":"Automobile","relation":"mentioned"},
          {"name":"Jane Doe","kind":"person","relation":"mentioned"}]}"#;
        let (_, m) = parse_analysis(raw, SRC).unwrap();
        assert_eq!(m[0].category, "Automobile");
        // Wrong kind for the label: dropped rather than filed elsewhere.
        assert_eq!(m[1].category, "");
        assert_eq!(m[2].category, "");
    }

    /// The model files a model YEAR as a thing of its own: "2027 Nissan Rogue"
    /// gave the index a dossier for `2027`, `1979` and `1921` (bench 2026-11-03
    /// — `2027` alone held 7 mentions and sat in the top ten of 1,269). A name
    /// needs a letter; `Porsche 911` and `90 years` are names, `911` is not.
    #[test]
    fn a_bare_number_is_not_an_entity() {
        for numeric in ["2027", "1979", " 1921 ", "911", "1,000", "2027's", "24"] {
            assert!(is_numeric_name(numeric), "{numeric} should be dropped");
        }
        for named in ["Porsche 911", "90 years", "750S", "4-Door", "2027 Nissan Rogue"] {
            assert!(!is_numeric_name(named), "{named} is a name");
        }

        let raw = r#"{"synopsis":"A car review.","entities":[
          {"name":"2027","kind":"thing","relation":"mentioned"},
          {"name":"2027 Nissan Rogue Hybrid","kind":"thing","category":"cars","relation":"mentioned"}]}"#;
        let (_, m) = parse_analysis(raw, SRC).unwrap();
        assert_eq!(m.len(), 1, "the bare year is not an entity");
        assert_eq!(m[0].name, "2027 Nissan Rogue Hybrid");
    }

    #[test]
    fn a_bare_word_answer_is_read_as_the_label_and_then_folded() {
        assert_eq!(parse_category("{\"category\":\"SUV\"}"), "SUV");
        assert_eq!(fold_category("thing", &parse_category("SUV")), "Automobile");
        // A model that answered in prose still gives the folder a chance.
        assert_eq!(parse_category("automobile"), "automobile");
        assert_eq!(parse_category("{\"category\":\"\"}"), "");
    }

    #[test]
    fn the_prompt_hands_the_model_every_label_it_may_use() {
        // A label the prompt never shows can only arrive by luck, so the list
        // the parse folds onto and the list the model is given are one list.
        let labels = category_labels();
        for (canonical, ..) in CATEGORIES {
            assert!(labels.contains(canonical), "{canonical} missing from the prompt");
        }
        assert!(category_rules().contains("Automobile"));
    }

    /// The sentence a headless box's journal carries when the queue stops: it
    /// has to name the queue it is talking about and how long it has been
    /// quiet, because "N mentions still need a quote" cannot tell a model that
    /// is down from one that is simply slow. Run with `--nocapture` to read the
    /// line itself.
    #[test]
    fn the_stall_sentence_names_the_queue_and_the_silence() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-entities-stall-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("test.sqlite")).expect("open test store");
        let now = now_ms();

        // One analysed source whose only mention never got a quote, and an
        // attempt stamp two hours old — the bench's shape when the model went
        // away mid-queue.
        store
            .source_analysis_put(
                1,
                &crate::store::SourceAnalysis {
                    source_kind: "article".into(),
                    source_id: "a1".into(),
                    state: "done".into(),
                    title: "Bridge repairs delayed".into(),
                    outlet: "The Herald".into(),
                    published_ms: now,
                    updated_ms: now,
                    ..Default::default()
                },
                &[crate::store::EntityMention {
                    entity_key: entity_key("Jane Smith"),
                    name: "Jane Smith".into(),
                    kind: "person".into(),
                    relation: "said".into(),
                    published_ms: now,
                    source_kind: "article".into(),
                    source_id: "a1".into(),
                    ..Default::default()
                }],
            )
            .unwrap();
        store
            .entity_quote_attempt_set(1, "article", "a1", now - 2 * QUOTE_STALL_MS)
            .unwrap();

        let progress = store.entity_quote_progress(1, quote_window_start()).unwrap();
        assert_eq!((progress.missing, progress.sources, progress.asked), (1, 1, 1));
        let line = quote_stall_line(&progress, now_ms()).expect("stalled");
        println!("{line}");
        assert!(
            line.starts_with("[entities] quote backfill has asked nothing for 2.0h"),
            "{line}"
        );
        assert!(
            line.contains("1 mention(s) in 1 source(s) still need a quote"),
            "{line}"
        );
        assert!(line.contains("the model may be busy or down"), "{line}");

        // A queue that asked a moment ago is not stalled, and says nothing.
        store
            .entity_quote_attempt_set(1, "article", "a1", now_ms())
            .unwrap();
        let fresh = store.entity_quote_progress(1, quote_window_start()).unwrap();
        assert_eq!(quote_stall_line(&fresh, now_ms()), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An answered library is NOT a failure: the two used to share one `false`,
    /// which is why a refused model call parked the backfill for 15 minutes.
    #[test]
    fn an_empty_category_queue_is_not_a_failure() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-entities-test-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("test.sqlite")).expect("open test store");
        // Nothing stored at all: nothing to ask, and no model call.
        assert_eq!(backfill_category(&store), Backfill::Nothing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Each media type is switched off on its own, and ABSENT means on: an
    /// upgrade that ships this must not silently stop extracting entities on a
    /// library that never touched the setting.
    #[test]
    fn each_media_type_can_be_switched_off_on_its_own() {
        let dir = std::env::temp_dir().join(format!(
            "thedorey-entities-kinds-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("test.sqlite")).expect("open test store");

        assert!(kind_enabled(&store, ARTICLE_PREF));
        assert!(kind_enabled(&store, EPISODE_PREF));
        assert_eq!(enabled_kinds(&store), vec!["episode", "article"]);

        store.pref_set(ARTICLE_PREF, "0").unwrap();
        assert!(kind_enabled(&store, EPISODE_PREF));
        assert_eq!(enabled_kinds(&store), vec!["episode"]);
        // The quote backfill asks nothing when every kind is off, and a query
        // that would have found work is the thing being avoided.
        assert!(store
            .entity_sources_missing_quote(1, &[], 0, i64::MAX, 10)
            .unwrap()
            .is_empty());

        store.pref_set(EPISODE_PREF, "0").unwrap();
        assert!(enabled_kinds(&store).is_empty());

        // Only "0" is off, so a stray value can never stop the worker.
        store.pref_set(ARTICLE_PREF, "1").unwrap();
        assert_eq!(enabled_kinds(&store), vec!["article"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A quote turn must send the sentences that can quote the names, not the
    /// whole article: on a CPU box a 12k-char prompt is minutes of work and a
    /// 247-source backlog became days (media-box, 2026-11-03).
    #[test]
    fn a_quote_turn_reads_only_the_sentences_that_name_the_entities() {
        let filler = "The council met on Tuesday evening to discuss the budget. ".repeat(200);
        let body = format!(
            "{filler}The mayor said the bridge will reopen in March after repairs. \
             {filler}Honda shipped the Passport TrailSport this spring with new suspension. {filler}"
        );
        let names = vec![
            ("mayor".to_string(), "Mayor".to_string()),
            ("honda passport".to_string(), "Honda Passport".to_string()),
        ];
        let prompt = quotes_prompt(&body, &names);

        // Whole sentences, so what the model copies is really in the source.
        assert!(prompt.contains("the bridge will reopen in March after repairs."));
        assert!(prompt.contains("Honda shipped the Passport TrailSport this spring with new suspension."));
        assert!(
            prompt.chars().count() < body.chars().count() / 4,
            "prompt {} chars of a {} char body",
            prompt.chars().count(),
            body.chars().count()
        );
    }

    /// An entity can be described without being named ("one official, who asked
    /// not to be named"), and that sentence is a legitimate answer — so a text
    /// that never spells the name still offers its beginning, bounded.
    #[test]
    fn a_name_the_text_never_spells_falls_back_to_the_start_of_it() {
        let body = "One official, who asked not to be named, confirmed the plan. ".repeat(200);
        let names = vec![("jane doe".to_string(), "Jane Doe".to_string())];
        let prompt = quotes_prompt(&body, &names);

        assert!(prompt.contains("One official, who asked not to be named"));
        assert!(prompt.chars().count() < QUOTE_BODY_CHARS + 200);
    }

    #[test]
    fn a_missing_synopsis_is_an_error() {
        assert!(parse_analysis("{\"entities\":[]}", SRC).is_err());
        assert!(parse_analysis("nope", SRC).is_err());
    }

    /// The real prompts against a real model — the half a unit test cannot
    /// reach, because whether a model copies a label instead of echoing its
    /// KIND is model behaviour. Bench 2026-11-02: with the examples in the
    /// prompt, seven of eight entities landed on their label.
    ///
    /// `cargo test --lib entities::tests::live_category -- --ignored --nocapture`
    /// with `THEDOREY_OLLAMA_URL` naming the server and `THEDOREY_LIVE_MODEL`
    /// the model (default `llama3.2:3b`).
    #[test]
    #[ignore]
    fn live_category_backfill_files_entities_by_label() {
        let model = std::env::var("THEDOREY_LIVE_MODEL").unwrap_or_else(|_| "llama3.2:3b".into());
        let cases = [
            ("Honda Passport", "thing", "The Honda Passport is easy to live with."),
            ("Jerome Powell", "person", "The Fed chair said rates would stay higher for longer."),
            ("Phoenix", "place", "Temperatures in Phoenix hit 115 degrees again."),
            ("Dune: Part Two", "thing", "The sequel opened to a huge weekend."),
            ("Ozempic", "thing", "Demand for the drug keeps rising."),
            ("Golden Gate Bridge", "place", "Painters returned to the Golden Gate Bridge."),
            ("Meta", "org", "Meta reported stronger ad revenue this quarter."),
            ("Kansas City Chiefs", "org", "The Chiefs won again on Sunday."),
            ("F-35", "thing", "The Pentagon ordered more of the jets."),
            ("Lake Mead", "place", "Lake Mead fell to another record low."),
        ];
        let total = cases.len();
        let mut filed = 0;
        for (name, kind, context) in cases {
            let prompt = format!(
                "Entity: {name}\nKind: {kind} — {}\nHow it appeared: {context}\n\nCategories:\n{}",
                kind_gloss(kind),
                category_labels()
            );
            let raw = crate::ollama::chat_json(CATEGORY_SYSTEM, &prompt, Some(&model))
                .expect("the model answered");
            let category = fold_category(kind, &parse_category(&raw));
            println!("{name} [{kind}] -> {raw}  => {category:?}");
            if !category.is_empty() {
                filed += 1;
            }
        }
        println!("filed {filed} of {total}");
        // Measured 20/20 on llama3.2:3b; the bar is loose because the point is
        // "the model copies labels instead of echoing the kind", not a score.
        assert!(
            filed * 4 >= total * 3,
            "the prompt must make the model copy a label, not echo its kind"
        );
    }

    /// A real library, a real model, and a COPY of the app's database: the
    /// migration that adds `category`, the real prompt, the folding, and the
    /// summary the page groups by — the half no unit test can reach.
    ///
    /// `THEDOREY_LIVE_DB=<copy of the app sqlite> cargo test --lib
    /// entities::tests::live_backfill -- --ignored --nocapture` (add
    /// `THEDOREY_LIVE_MODEL` / `THEDOREY_OLLAMA_MODEL` to pick the model). The
    /// file must be a COPY: this pass writes categories into it.
    #[test]
    #[ignore]
    fn live_backfill_files_a_real_library() {
        let path = std::env::var("THEDOREY_LIVE_DB").expect("THEDOREY_LIVE_DB");
        // `Store::open` (not `open_existing_rw`): the point is also that the
        // additive `category` column appears on a database that predates it.
        let store = Store::open(std::path::Path::new(&path)).expect("open the copy");
        for _ in 0..10 {
            if backfill_category(&store) != Backfill::Filed {
                break;
            }
        }
        let mut filed = 0usize;
        let mut groups: std::collections::BTreeMap<String, usize> = Default::default();
        for p in store.profiles_list().unwrap_or_default() {
            for e in store.entities_list(p.id, "", 400).unwrap_or_default() {
                let label = match e.category.as_deref() {
                    Some(c) if !c.is_empty() => c.to_string(),
                    _ => format!("(kind) {}", e.kind),
                };
                *groups.entry(label).or_default() += 1;
                if e.category.as_deref().is_some_and(|c| !c.is_empty()) {
                    filed += 1;
                }
            }
        }
        println!("filed {filed} entit(ies); groups: {groups:?}");
        assert!(filed > 0, "the backfill must file at least one real entity");
    }

    /// The same question through the ANALYSIS prompt: a new article's entities
    /// carry their category without waiting for a backfill pass.
    #[test]
    #[ignore]
    fn live_analysis_carries_the_category() {
        let model = std::env::var("THEDOREY_LIVE_MODEL").unwrap_or_else(|_| "llama3.2:3b".into());
        let article = "Honda said the 2026 Passport TrailSport arrives this spring with a \
new suspension and a bigger touchscreen. The automaker expects the SUV to outsell the \
Pilot. 'The Passport is our most off-road-ready model,' said a Honda spokesperson.";
        let system = format!("{SYSTEM}{}", category_rules());
        let raw = crate::ollama::chat_json(&system, &format!("Source: Wire\nTitle: Passport\n\nText:\n{article}"), Some(&model))
            .expect("the model answered");
        let (_, mentions) = parse_analysis(&raw, article).expect("a usable analysis");
        for m in &mentions {
            println!("{} [{}] -> {:?}", m.name, m.kind, m.category);
        }
        assert!(
            mentions.iter().any(|m| m.category == "Automobile"),
            "the car in the article must be filed as an Automobile"
        );
    }
}
