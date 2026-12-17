//! The battle coach: the local model's read of the street the player is on.
//!
//! `/drive` already answers arithmetic questions from the room's own numbers
//! (`battle-assistant.util.ts`), and those stay the FACTS — a score, a gap, who
//! hit whom. This module is the other half: a press hands the model the state
//! the page can see (speed, street, traffic, police, weather, the room's
//! scoreboard) and asks for one short piece of advice about what to do next.
//!
//! Two rules shape it. It is PRESS-DRIVEN only, never polled, so a model turn
//! never queues in front of the player; and it uses the INTERACTIVE budget
//! (`ollama::chat_interactive`), so a box whose model is busy answers "not now"
//! instead of holding the page for the 900 s a background pass may take.

use serde::Deserialize;

/// A question is a sentence, not an essay: a pasted page must not become the
/// prompt.
pub const MAX_QUESTION_CHARS: usize = 240;
/// An answer is read on a HUD and spoken aloud, so it is one short paragraph.
pub const MAX_ANSWER_CHARS: usize = 420;

/// One other car (or plane) the coach should know about.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DriveRival {
    pub name: String,
    /// `drive` or `fly`, as the room reports it.
    pub mode: Option<String>,
    pub altitude_m: Option<f64>,
    pub health: Option<u32>,
    pub score: Option<i64>,
    /// Metres from the player, and whether it is BEHIND them.
    pub distance_m: Option<f64>,
    pub behind: Option<bool>,
}

/// What the page can see, in the page's own words.
///
/// Every field is optional on purpose: a solo drive has no room, a street may
/// have no traffic reading, and a page with no shell has no model at all. A
/// missing field is left out of the brief rather than sent as a zero.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DriveState {
    pub street: Option<String>,
    pub speed_mph: Option<f64>,
    pub heading: Option<String>,
    pub where_text: Option<String>,
    /// `drive` or `fly`.
    pub mode: Option<String>,
    pub altitude_m: Option<f64>,
    pub traffic: Option<String>,
    pub traffic_vehicles: Option<u32>,
    pub weather: Option<String>,
    pub grip: Option<String>,
    pub police: Option<String>,
    pub speed_limit_mph: Option<u32>,
    pub time_attack: Option<String>,
    pub score: Option<i64>,
    pub health: Option<u32>,
    pub lap: Option<u32>,
    pub players: Vec<DriveRival>,
    pub shots_in_flight: Option<u32>,
    pub splats: Option<u32>,
    pub road_kind: Option<String>,
    pub roam_note: Option<String>,
    /// True when the street is the straight-line stand-in, not a mapped road.
    pub straight: Option<bool>,
}

/// The rules the model is told, so its advice is about THIS game.
///
/// The numbers are the room's own (`multiplayer.rs`): a hit is 1 point and 34
/// of 100 health, a wreck pays 5, a lap 3, a car tops out at 120 mph and a
/// plane at 180 between 12 and 300 m. A coach that guessed at them would give
/// advice about a different game.
fn system_prompt() -> String {
    [
        "You are the coach in a driving game. You are told the state of the street the player is on and asked one short question.",
        "Answer in at most three sentences, in plain words a driver can act on. Never invent a fact the state does not carry: if it does not say, say you cannot tell.",
        "",
        "How the game works:",
        "- A paintball hit on another car is 1 point and takes 34 of its 100 health. Three hits wreck it and pay the shooter 5 more. A lap pays 3. A miss pays nothing.",
        "- A car tops out at 120 mph. A plane tops out at 180 mph and flies between 12 and 300 m. A shot only counts at the target's own height, so a car cannot paint a plane and a plane cannot paint a car.",
        "- Police judge the car against the road's own speed limit. Speeding for a couple of seconds starts a pursuit; a knocked hydrant, a collision or a run stop sign is an infraction. A cruiser closes at about 1.6 times the limit, and outrunning it for a few seconds ends the chase.",
        "- Time attack is a solo run: the clock starts at the line and the best time is kept on this box.",
        "- Traffic is a level (quiet, busy, jammed) with cars on both carriageways. A building stops the car; a knocked prop does not.",
        "- The map has an edge, and the room pulls a car back inside it.",
    ]
    .join("\n")
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

/// One rival, in the words the model needs: who, where, how hurt, how far ahead.
fn rival_line(rival: &DriveRival) -> String {
    let name = rival.name.trim();
    let mut parts = vec![if name.is_empty() {
        "unnamed".to_string()
    } else {
        name.to_string()
    }];
    if rival.mode.as_deref() == Some("fly") {
        match rival.altitude_m {
            Some(alt) => parts.push(format!("flying at {alt:.0} m")),
            None => parts.push("flying".to_string()),
        }
    }
    if let Some(distance) = rival.distance_m {
        let side = match rival.behind {
            Some(true) => "behind you",
            Some(false) => "ahead of you",
            None => "away",
        };
        parts.push(format!("{distance:.0} m {side}"));
    }
    if let Some(health) = rival.health {
        parts.push(format!("health {health}"));
    }
    if let Some(score) = rival.score {
        parts.push(format!("score {score}"));
    }
    parts.join(", ")
}

/// The state as the model reads it: one line per fact the page really has.
pub fn state_brief(state: &DriveState) -> String {
    let mut lines: Vec<String> = Vec::new();
    let flying = state.mode.as_deref() == Some("fly");
    lines.push(format!(
        "Mode: {}",
        if flying {
            "flying a plane"
        } else {
            "driving a car"
        }
    ));
    if let Some(street) = non_empty(&state.street) {
        lines.push(format!("Street: {street}"));
    }
    if let Some(where_text) = non_empty(&state.where_text) {
        lines.push(format!("At: {where_text}"));
    }
    if let Some(speed) = state.speed_mph.filter(|s| s.is_finite()) {
        let heading = non_empty(&state.heading)
            .map(|h| format!(" heading {h}"))
            .unwrap_or_default();
        lines.push(format!("Speed: {speed:.0} mph{heading}"));
    }
    if let Some(limit) = state.speed_limit_mph {
        lines.push(format!("Speed limit here: {limit} mph"));
    }
    if let Some(altitude) = state.altitude_m.filter(|a| *a > 0.5) {
        lines.push(format!("Altitude: {altitude:.0} m"));
    }
    if let Some(kind) = non_empty(&state.road_kind) {
        lines.push(format!("Road class: {kind}"));
    }
    if state.straight == Some(true) {
        lines.push("The street is a straight-line stand-in, not a mapped road.".to_string());
    }
    if let Some(traffic) = non_empty(&state.traffic) {
        match state.traffic_vehicles {
            Some(count) => lines.push(format!("Traffic: {traffic} ({count} vehicles in view)")),
            None => lines.push(format!("Traffic: {traffic}")),
        }
    }
    if let Some(weather) = non_empty(&state.weather) {
        lines.push(format!("Weather: {weather}"));
    }
    if let Some(grip) = non_empty(&state.grip) {
        lines.push(format!("Road surface: {grip}"));
    }
    if let Some(police) = non_empty(&state.police) {
        lines.push(format!("Police: {police}"));
    }
    if let Some(attack) = non_empty(&state.time_attack) {
        lines.push(format!("Time attack: {attack}"));
    }
    if let Some(score) = state.score {
        lines.push(format!("Your score: {score}"));
    }
    if let Some(health) = state.health {
        lines.push(format!("Your car's health: {health} of 100"));
    }
    if let Some(lap) = state.lap.filter(|lap| *lap > 0) {
        lines.push(format!("Lap: {lap}"));
    }
    if let Some(shots) = state.shots_in_flight.filter(|shots| *shots > 0) {
        lines.push(format!("Paintballs in flight: {shots}"));
    }
    if let Some(splats) = state.splats.filter(|splats| *splats > 0) {
        lines.push(format!("Fresh paint splats on cars: {splats}"));
    }
    if !state.players.is_empty() {
        lines.push("Other players:".to_string());
        for rival in state.players.iter().take(6) {
            lines.push(format!("- {}", rival_line(rival)));
        }
    }
    if let Some(note) = non_empty(&state.roam_note) {
        lines.push(format!("Street note: {note}"));
    }
    if lines.len() == 1 {
        lines.push("Nothing else is known about the street yet.".to_string());
    }
    lines.join("\n")
}

/// The question, trimmed and capped; an empty one becomes the question a
/// player with no keyboard would have asked.
fn question_text(question: &str) -> String {
    let trimmed = question.trim();
    let text = if trimmed.is_empty() {
        "What should I do next?"
    } else {
        trimmed
    };
    text.chars().take(MAX_QUESTION_CHARS).collect::<String>()
}

/// One answer, collapsed to a paragraph and cut at a WORD boundary: a spoken
/// answer that stops mid-word is worse than a shorter one.
pub fn trim_answer(answer: &str) -> String {
    let collapsed = answer.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= MAX_ANSWER_CHARS {
        return collapsed;
    }
    let cut: String = collapsed.chars().take(MAX_ANSWER_CHARS).collect();
    match cut.rfind(' ') {
        Some(at) if at > MAX_ANSWER_CHARS / 2 => {
            format!("{}…", cut[..at].trim_end_matches([',', ';', ':']))
        }
        _ => format!("{cut}…"),
    }
}

/// One press: the state and the question go to this box's own model.
pub fn ask(state: &DriveState, question: &str) -> Result<String, String> {
    let user = format!(
        "{}\n\nQuestion: {}",
        state_brief(state),
        question_text(question)
    );
    let reply = crate::ollama::chat_interactive(&system_prompt(), &user, None)?;
    let answer = trim_answer(&reply);
    if answer.is_empty() {
        return Err("the model answered with nothing".to_string());
    }
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn busy_street() -> DriveState {
        DriveState {
            street: Some("North Central Avenue".into()),
            speed_mph: Some(47.4),
            heading: Some("north".into()),
            where_text: Some("33.4484° N, 112.0740° W".into()),
            mode: Some("drive".into()),
            traffic: Some("busy traffic".into()),
            traffic_vehicles: Some(12),
            weather: Some("clear".into()),
            police: Some("🚨 Police pursuit — 45 mph limit".into()),
            speed_limit_mph: Some(45),
            score: Some(7),
            health: Some(66),
            lap: Some(2),
            players: vec![DriveRival {
                name: "Dana".into(),
                mode: Some("fly".into()),
                altitude_m: Some(96.0),
                health: Some(100),
                score: Some(4),
                distance_m: Some(140.0),
                behind: Some(false),
            }],
            ..DriveState::default()
        }
    }

    #[test]
    fn the_brief_names_the_street_the_speed_and_the_police() {
        let brief = state_brief(&busy_street());
        assert!(brief.contains("Street: North Central Avenue"), "{brief}");
        assert!(brief.contains("Speed: 47 mph heading north"), "{brief}");
        assert!(brief.contains("Speed limit here: 45 mph"), "{brief}");
        assert!(brief.contains("Police: 🚨 Police pursuit"), "{brief}");
        assert!(brief.contains("Traffic: busy traffic (12 vehicles in view)"), "{brief}");
        assert!(brief.contains("Your car's health: 66 of 100"), "{brief}");
        assert!(brief.contains("Lap: 2"), "{brief}");
    }

    #[test]
    fn a_missing_reading_is_left_out_rather_than_sent_as_zero() {
        let brief = state_brief(&DriveState::default());
        assert!(brief.contains("Mode: driving a car"), "{brief}");
        assert!(!brief.contains("Speed:"), "{brief}");
        assert!(!brief.contains("Police:"), "{brief}");
        assert!(!brief.contains("Your score"), "{brief}");
        assert!(brief.contains("Nothing else is known"), "{brief}");
    }

    #[test]
    fn a_rival_is_named_with_its_side_and_its_health() {
        let brief = state_brief(&busy_street());
        assert!(
            brief.contains("- Dana, flying at 96 m, 140 m ahead of you, health 100, score 4"),
            "{brief}"
        );
    }

    #[test]
    fn a_flier_is_told_apart_from_a_car() {
        let state = DriveState {
            mode: Some("fly".into()),
            altitude_m: Some(120.0),
            ..DriveState::default()
        };
        let brief = state_brief(&state);
        assert!(brief.contains("Mode: flying a plane"), "{brief}");
        assert!(brief.contains("Altitude: 120 m"), "{brief}");
    }

    #[test]
    fn a_straight_line_stand_in_says_so() {
        let state = DriveState {
            straight: Some(true),
            ..DriveState::default()
        };
        assert!(state_brief(&state).contains("straight-line stand-in"));
    }

    #[test]
    fn an_empty_question_becomes_the_one_it_should_have_asked() {
        assert_eq!(question_text("   "), "What should I do next?");
        assert_eq!(question_text("  how do I score?  "), "how do I score?");
    }

    #[test]
    fn a_long_question_is_capped() {
        let long = "a".repeat(MAX_QUESTION_CHARS + 80);
        assert_eq!(question_text(&long).chars().count(), MAX_QUESTION_CHARS);
    }

    #[test]
    fn a_long_answer_is_cut_at_a_word_boundary() {
        let long = format!("{} tail", "word ".repeat(200));
        let answer = trim_answer(&long);
        assert!(answer.chars().count() <= MAX_ANSWER_CHARS + 1, "{answer}");
        assert!(answer.ends_with('…'), "{answer}");
        assert!(!answer.contains("wor…"), "{answer}");
    }

    #[test]
    fn a_short_answer_is_left_alone() {
        assert_eq!(
            trim_answer("  Hold the  lane\nand let the cruiser pass.  "),
            "Hold the lane and let the cruiser pass."
        );
    }

    #[test]
    fn the_prompt_states_the_scoring_rules() {
        let prompt = system_prompt();
        assert!(prompt.contains("1 point"), "{prompt}");
        assert!(prompt.contains("34 of its 100 health"), "{prompt}");
        assert!(prompt.contains("120 mph"), "{prompt}");
        assert!(prompt.contains("180 mph"), "{prompt}");
        assert!(prompt.contains("A lap pays 3"), "{prompt}");
    }
}
