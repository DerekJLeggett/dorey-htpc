// FACEBOOK — sign in with a Facebook account, and the honest word about
// Marketplace.
//
// Facebook Login is an ordinary OAuth 2.0 authorization-code flow, and this app
// has no server of its own (the retired backend is gone for good), so it does
// what RFC 8252 tells a native app to do: it listens on the LOOPBACK interface
// for the redirect. The authorization page opens in the person's OWN browser —
// never in the app's webview, because Facebook refuses its login dialog in an
// embedded one — and the code comes back to
// `http://localhost:<port>/facebook/callback`, which has to be listed character
// for character under the app's "Valid OAuth Redirect URIs". The port is FIXED
// (`THEDOREY_FACEBOOK_PORT`, default 8781) for exactly that reason: an ephemeral
// port would need a new dashboard entry on every launch.
//
// The host is `localhost` and NOT `127.0.0.1`, because Meta will not take an IP
// literal as a Valid OAuth Redirect URI (nor as an App Domain): the dashboard
// refuses it, so a loopback IP can never be registered and the flow could never
// finish. `localhost` is an ordinary host name to Meta and still this box alone.
// The listener itself binds the loopback address, so nothing on the LAN answers
// it either way.
//
// The app secret is used HERE, in the shell, and never crosses an IPC boundary:
// the exchange (code -> token), the long-lived upgrade and the token check are
// all server-to-server calls from this process. That is the shape Meta's own
// docs prescribe for a native app, with the shell standing in for the server it
// assumes. The gateway refuses this command on a LAN tab, so a browser on
// another device can neither start a flow nor read the token.
//
// What sign-in does NOT buy is Facebook Marketplace, and that is worth writing
// down because it is the thing everybody asks for. There is no Marketplace API
// an application can read: Meta's Partner Item and Seller APIs only PUSH a
// partner's own inventory (and need the Marketplace Partner Program plus an EEA
// classifieds business), and the one endpoint that SEARCHES listings —
// `facebook/marketplace-listings/preview` in the Meta Content Library — is
// reachable only from a Secure Research Environment by approved academic or
// non-profit researchers. So the page hands the search to the person's own
// signed-in browser instead of pretending to import it, and `MARKETPLACE_NOTE`
// is the sentence it says. A fabricated importer would be a lie with a spinner.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::store::{now_ms, Store};

/// The app's own credentials, set on the Car shopper page (Meta → App settings
/// → Basic). The SECRET is a pref like Auto.dev's key: this box has no keyring,
/// and a headless server has nothing else to keep it in.
pub const APP_ID_PREF: &str = "facebook_app_id";
pub const APP_SECRET_PREF: &str = "facebook_app_secret";
const APP_ID_ENV: &str = "THEDOREY_FACEBOOK_APP_ID";
const APP_SECRET_ENV: &str = "THEDOREY_FACEBOOK_APP_SECRET";

/// The port the loopback redirect listens on. Fixed, because the redirect URI is
/// registered in the Meta dashboard and has to match exactly.
pub const DEFAULT_PORT: u16 = 8781;
const GRAPH: &str = "https://graph.facebook.com/v26.0";
/// Nothing more than identity — and NOT `email`. `public_profile` needs no App
/// Review for the app's own admins; `email` is refused by Meta's own consent
/// screen for an app that has not been granted it ("Invalid Scopes: email"),
/// which stops the whole sign-in, and this app uses the name and the id rather
/// than an address — so asking for it costs a login and buys nothing.
pub const SCOPES: &str = "public_profile";
/// How long a person has to finish the consent screen before the listener gives
/// up. A browser left open on the dialog is not a hung app.
const WAIT: Duration = Duration::from_secs(240);
const TIMEOUT: Duration = Duration::from_secs(25);

/// The one sentence the page shows about Marketplace. It is a fact about Meta's
/// platform, not a limitation of this build, and it is phrased so a reader knows
/// what to do next (open it themselves) instead of waiting for an import.
pub const MARKETPLACE_NOTE: &str = "Facebook does not let an app read Marketplace listings: the Partner APIs only \
upload a partner's own inventory, and the only search endpoint is the Meta Content Library, which is open to \
approved researchers inside Meta's own environment. The search below opens Marketplace in your signed-in browser.";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FacebookAccount {
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub picture_url: Option<String>,
}

/// What is kept on disk. The token is here and nowhere else — `status` never
/// carries it, so a page (or a LAN tab) cannot read it out of an answer.
///
/// And it has exactly ONE reader: `verify`, the press that asks Meta whether
/// the session still works and refreshes what Meta says about it. Nothing else
/// in this app calls Graph with it, so a token nobody would use is a credential
/// kept for nothing — which is why an EXPIRED one is dropped
/// (`prune_expired_token`) and only the identity is kept. "Who was signed in"
/// outlives the token; the token does not outlive itself.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FacebookSession {
    pub access_token: String,
    pub expires_at_ms: Option<i64>,
    pub scopes: Vec<String>,
    pub account: FacebookAccount,
    pub signed_in_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FacebookStatus {
    /// The app id and secret are set, so a sign-in can start.
    pub configured: bool,
    pub signed_in: bool,
    pub account: Option<FacebookAccount>,
    pub expires_at_ms: Option<i64>,
    /// A session on disk whose token is past its expiry: the account is still
    /// named, because "who was signed in" is a different question from "is this
    /// token good".
    pub expired: bool,
    pub scopes: Vec<String>,
    /// The exact URI the Meta dashboard must list. Shown on the page, because a
    /// sign-in that fails with `redirect_uri_mismatch` is otherwise a dead end.
    pub redirect_uri: String,
    /// The Marketplace sentence, carried in the answer so the page does not keep
    /// its own copy of a fact about Meta's platform.
    pub marketplace_note: String,
    pub note: Option<String>,
}

/// The one sentence a person sees when the app's own credentials are missing.
const NO_APP: &str =
    "No Facebook app yet — add the app ID and app secret (Meta → App settings → Basic).";

/// A flow that has been STARTED: the consent URL, and the redirect that has to
/// be registered in the Meta dashboard for the answer to come back.
///
/// This is the half a page that IS the screen needs. A desktop shell has an OS
/// browser to launch and uses `sign_in`, which blocks; a browser kiosk does not
/// — `xdg-open` fails under a systemd user unit with no DISPLAY and cage shows
/// one window at a time — so the page shows the consent screen itself and the
/// callback page returns it (bench 2026-11-15: the press opened nothing and the
/// command sat on the listener for four minutes).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FacebookBegin {
    pub authorize_url: String,
    pub redirect_uri: String,
}

/// Where the callback page sends the browser back to — the app's own page, as
/// the caller names it.
///
/// ONLY a loopback origin is accepted: the redirect lands on THIS host's
/// listener, so a page that returns anywhere else was named by a device which
/// cannot finish the flow. The value is printed into an HTML attribute, so
/// anything with whitespace or an attribute-breaking character is REFUSED
/// rather than escaped and hoped for.
pub fn return_target(raw: Option<String>) -> Option<String> {
    let raw = raw?.trim().to_string();
    let rest = raw
        .strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"))?;
    if raw
        .chars()
        .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>'))
    {
        return None;
    }
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let name = host.split(':').next().unwrap_or("");
    if !matches!(name, "127.0.0.1" | "localhost" | "::1" | "[::1]") {
        return None;
    }
    Some(raw)
}

fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// The app's credentials: the About/page fields, else the deployment env.
pub fn credentials(store: &Store) -> Option<(String, String)> {
    let id = clean(std::env::var(APP_ID_ENV).ok()).or_else(|| {
        store
            .pref_get(APP_ID_PREF)
            .ok()
            .flatten()
            .and_then(|value| clean(Some(value)))
    })?;
    let secret = clean(std::env::var(APP_SECRET_ENV).ok()).or_else(|| {
        store
            .pref_get(APP_SECRET_PREF)
            .ok()
            .flatten()
            .and_then(|value| clean(Some(value)))
    })?;
    Some((id, secret))
}

/// Whether an app is configured — never the secret itself, which is the one
/// thing an IPC answer must not contain.
pub fn app_configured(store: &Store) -> bool {
    credentials(store).is_some()
}

fn port() -> u16 {
    std::env::var("THEDOREY_FACEBOOK_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_PORT)
}

/// The exact redirect URI this build registers, so the page can print it.
///
/// When this box serves its LAN gateway over https, THAT is the URI Meta is
/// given: the browser has to be able to reach it, and https is the scheme Meta
/// prefers (with `Enforce HTTPS` on, the only one it accepts). The gateway then
/// holds the listener, so no port of our own is opened — see `gateway_page`.
pub fn callback_uri() -> String {
    callback_uri_for(gateway_port())
}

/// The same answer from the one fact that decides it, so both branches are
/// testable without a listener.
fn callback_uri_for(https: Option<u16>) -> String {
    match https {
        Some(https_port) => format!("https://localhost:{https_port}/facebook/callback"),
        None => format!("http://localhost:{}/facebook/callback", port()),
    }
}

/// The https port of this box's own gateway, when it is listening.
fn gateway_port() -> Option<u16> {
    #[cfg(feature = "lan-tls")]
    {
        crate::lan_server::https_port()
    }
    #[cfg(not(feature = "lan-tls"))]
    {
        None
    }
}

fn urlencode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The consent screen's URL. Pure, so the parameters the flow depends on are
/// pinned without a browser: `response_type=code` is what makes the redirect
/// carry a code, and `state` is what makes the answer provably OURS.
pub fn authorize_url(app_id: &str, redirect_uri: &str, state: &str) -> String {
    format!(
        "https://www.facebook.com/v26.0/dialog/oauth?client_id={}&redirect_uri={}&state={}&response_type=code&scope={}",
        urlencode(app_id),
        urlencode(redirect_uri),
        urlencode(state),
        urlencode(SCOPES)
    )
}

/// 16 bytes of real randomness where the OS offers it, so the `state` a caller
/// gets back cannot be guessed by another local process racing the listener.
/// A sign-in this app started that is waiting for the GATEWAY to carry the
/// answer back. Only the `state` and the page to return to are kept: the
/// credentials are re-read from the store when the answer arrives, so nothing
/// secret sits in memory for longer than the flow itself.
struct Pending {
    state: String,
    back: Option<String>,
    started_ms: i64,
}

static PENDING: Mutex<Vec<Pending>> = Mutex::new(Vec::new());

fn remember_pending(state: &str, back: Option<String>) {
    let now = now_ms();
    if let Ok(mut pending) = PENDING.lock() {
        pending.retain(|entry| now - entry.started_ms < WAIT.as_millis() as i64);
        pending.push(Pending { state: state.to_string(), back, started_ms: now });
    }
}

/// Take the sign-in this answer belongs to, and only if it is still fresh — a
/// redirect that arrives after the window is refused rather than exchanged.
fn take_pending(state: &str) -> Option<Pending> {
    let mut pending = PENDING.lock().ok()?;
    let index = pending.iter().position(|entry| entry.state == state)?;
    let entry = pending.remove(index);
    (now_ms() - entry.started_ms < WAIT.as_millis() as i64).then_some(entry)
}

/// Answer a redirect that arrived at the LAN gateway's https port: finish the
/// exchange and hand back the page the browser shows.
///
/// The gateway is the listener Meta was told about, so the flow opens none of
/// its own here — `begin` remembered the `state` and this finishes it. An answer
/// for a state nobody is waiting on says so instead of exchanging a code that
/// belongs to a request this process never made.
pub fn gateway_page(store: &Store, app_data: &Path, query: &str) -> String {
    let line = format!("GET /facebook/callback?{query} HTTP/1.1");
    let state = query
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(key, _)| *key == "state")
        .map(|(_, value)| urldecode(value))
        .unwrap_or_default();
    let (outcome, back) = match take_pending(&state) {
        Some(pending) => {
            let outcome = match parse_callback(&line, &pending.state) {
                Ok(code) => finish(store, app_data, &code),
                Err(error) => Err(error),
            };
            (outcome, pending.back)
        }
        None => (
            Err("this answer belongs to a sign-in that is no longer waiting here (the app may have restarted) — press Sign in again".to_string()),
            None,
        ),
    };
    match &outcome {
        Ok(sentence) => println!("[facebook] {sentence}"),
        Err(error) => println!("[facebook] the sign-in failed: {error}"),
    }
    page_html(&outcome, back.as_deref())
}

/// Exchange a code and store the session, answering with the sentence the page
/// shows. Blocking on purpose: the gateway's thread is not an async context,
/// exactly like the loopback flow's own thread.
fn finish(store: &Store, app_data: &Path, code: &str) -> Result<String, String> {
    let (app_id, secret) = credentials(store).ok_or_else(|| NO_APP.to_string())?;
    let redirect_uri = callback_uri();
    let session = tauri::async_runtime::block_on(exchange(&app_id, &secret, &redirect_uri, code))?;
    write_session(app_data, &session)?;
    Ok(format!("Signed in as {}.", session.account.name))
}

fn random_state() -> String {
    let mut bytes = [0u8; 16];
    let random = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut bytes))
        .is_ok();
    if !random {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.subsec_nanos() as u64)
            .unwrap_or(0);
        let mixed = nanos ^ ((now_ms() as u64) << 20) ^ std::process::id() as u64;
        bytes[..8].copy_from_slice(&mixed.to_le_bytes());
        bytes[8..].copy_from_slice(&(mixed.rotate_left(29)).to_le_bytes());
    }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The code out of one request line (`GET /facebook/callback?code=…&state=… HTTP/1.1`).
///
/// Every way this can go wrong is a sentence a person can act on: a cancelled
/// consent screen, a redirect that never carried a code, and a `state` that is
/// not the one this app minted — the last one is refused and NOTHING is stored,
/// because an answer that does not match the request was not for us.
pub fn parse_callback(request_line: &str, expected_state: &str) -> Result<String, String> {
    let target = request_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| "the browser came back without a request this app could read".to_string())?;
    let query = target.split_once('?').map(|(_, query)| query).unwrap_or("");
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut error: Option<String> = None;
    let mut description: Option<String> = None;
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = urldecode(value);
        match key {
            "code" => code = Some(value),
            "state" => state = Some(value),
            "error" => error = Some(value),
            "error_description" | "error_reason" => description = Some(value),
            _ => {}
        }
    }
    if let Some(error) = error {
        let detail = description.unwrap_or_default();
        return Err(match error.as_str() {
            "access_denied" => "the Facebook sign-in was cancelled in the browser, so nothing changed".to_string(),
            _ => format!(
                "Facebook refused the sign-in ({error}){}",
                if detail.trim().is_empty() {
                    String::new()
                } else {
                    format!(": {}", detail.trim())
                }
            ),
        });
    }
    match (code, state) {
        (Some(code), Some(state)) if state == expected_state => Ok(code),
        (Some(_), Some(_)) => Err(
            "the sign-in came back with a different state than this app sent, so it was not our request and \
             nothing was stored"
                .to_string(),
        ),
        (Some(_), None) => Err("the sign-in came back without its state, so it could not be trusted".to_string()),
        _ => Err("the browser reached the app's callback but carried no code".to_string()),
    }
}

fn urldecode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        index += 3;
                    }
                    Err(_) => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn session_file(app_data: &Path) -> PathBuf {
    app_data.join("facebook-session.json")
}

/// The session on disk.
///
/// An ACCOUNT is what makes it a session, not a token: `prune_expired_token`
/// keeps the identity of a session whose token has run out (so `expired` can
/// still name whose it was), and that file has no token left in it. A file with
/// neither is not a session at all.
pub fn read_session(app_data: &Path) -> Option<FacebookSession> {
    let bytes = std::fs::read(session_file(app_data)).ok()?;
    let session: FacebookSession = serde_json::from_slice(&bytes).ok()?;
    if session.account.id.trim().is_empty() {
        return None;
    }
    Some(session)
}

/// Drop the bearer token of a session that has run out, keeping the account.
///
/// A token is a credential; an expired one is a credential that buys nothing and
/// can only be a liability, so the file keeps the identity (name, id, picture,
/// when it was signed in) and forgets the string. Runs from `status`, which is
/// the read a page, About and the MCP child all make, so it happens the first
/// time anybody looks — not on a timer nobody sees. Answers whether it wrote.
pub fn prune_expired_token(app_data: &Path) -> bool {
    let Some(session) = read_session(app_data) else {
        return false;
    };
    if session.access_token.trim().is_empty() {
        return false;
    }
    if !session.expires_at_ms.is_some_and(|expires| expires <= now_ms()) {
        return false;
    }
    let identity = FacebookSession { access_token: String::new(), ..session };
    write_session(app_data, &identity).is_ok()
}

/// Write the session owner-only (0600), because it holds a bearer token.
fn write_session(app_data: &Path, session: &FacebookSession) -> Result<(), String> {
    let path = session_file(app_data);
    let temp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(session).map_err(|e| e.to_string())?;
    std::fs::write(&temp, bytes).map_err(|e| format!("the Facebook session could not be written: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temp, &path).map_err(|e| format!("the Facebook session could not be stored: {e}"))?;
    Ok(())
}

pub fn clear_session(app_data: &Path) -> Result<bool, String> {
    let path = session_file(app_data);
    let existed = path.exists();
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(existed),
        Err(error) => Err(format!("the Facebook session could not be cleared: {error}")),
    }
}

/// What the page draws, with no token anywhere in it.
///
/// Also the sweep that forgets a token that has already run out: this is the
/// read every surface makes, so it is where a dead credential stops existing
/// instead of sitting on disk until somebody presses Sign out.
pub fn status(store: &Store, app_data: &Path) -> FacebookStatus {
    if prune_expired_token(app_data) {
        println!("[facebook] dropped an expired token and kept the account it named");
    }
    status_with(app_configured(store), app_data)
}

/// The same answer from the one fact a store is asked for, so the shape is
/// testable without a database file.
fn status_with(configured: bool, app_data: &Path) -> FacebookStatus {
    let session = read_session(app_data);
    let now = now_ms();
    let has_token = session
        .as_ref()
        .is_some_and(|session| !session.access_token.trim().is_empty());
    // A session whose token has been DROPPED is expired in the same sense: the
    // account is named and the token is no good, which is the pair the page
    // words. Both halves are one state, so they are one flag.
    let expired = session.is_some()
        && (!has_token
            || session
                .as_ref()
                .and_then(|session| session.expires_at_ms)
                .is_some_and(|expires| expires <= now));
    let mut note = None;
    if session.is_some() && expired {
        note = Some(
            "the Facebook token has expired — signing in again is one press, and the account name is kept until then"
                .to_string(),
        );
    }
    let signed_in = has_token && !expired;
    let account = session.as_ref().map(|session| session.account.clone());
    let expires_at_ms = session.as_ref().and_then(|session| session.expires_at_ms);
    let scopes = session
        .as_ref()
        .map(|session| session.scopes.clone())
        .unwrap_or_default();
    FacebookStatus {
        configured,
        signed_in,
        expired,
        account,
        expires_at_ms,
        scopes,
        redirect_uri: callback_uri(),
        marketplace_note: MARKETPLACE_NOTE.to_string(),
        note,
    }
}

/// One GET against the Graph API, with the API's own message quoted when it
/// refuses — `{"error":{"message":"…"}}` is an answer, and a status code alone
/// tells a person nothing they can act on.
async fn graph_get(url: String) -> Result<serde_json::Value, String> {
    let response = reqwest::Client::new()
        .get(&url)
        .header("Accept", "application/json")
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Facebook did not answer: {e}"))?;
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    let payload: serde_json::Value = serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
    if !status.is_success() {
        let message = payload
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(|message| message.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        return Err(format!(
            "Facebook answered {status}{}",
            if message.is_empty() {
                String::new()
            } else {
                format!(": {message}")
            }
        ));
    }
    Ok(payload)
}

fn text_at<'a>(value: &'a serde_json::Value, path: &[&str]) -> Option<&'a str> {
    let mut current = Some(value);
    for key in path {
        current = current.and_then(|cursor| cursor.get(*key));
    }
    current.and_then(|value| value.as_str()).map(str::trim).filter(|text| !text.is_empty())
}

/// The account document as the Graph API sends it (`/me?fields=…`).
pub fn account_from(payload: &serde_json::Value) -> Option<FacebookAccount> {
    let id = text_at(payload, &["id"]).map(str::to_string)?;
    Some(FacebookAccount {
        id,
        name: text_at(payload, &["name"]).unwrap_or_default().to_string(),
        email: text_at(payload, &["email"]).map(str::to_string),
        picture_url: text_at(payload, &["picture", "data", "url"])
            .map(str::to_string)
            .or_else(|| text_at(payload, &["picture", "url"]).map(str::to_string)),
    })
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Bind the loopback listener the redirect comes back to. A port already held
/// means a flow is still waiting, which is a sentence rather than a dead press.
fn listener() -> Result<TcpListener, String> {
    let listener = TcpListener::bind(("127.0.0.1", port())).map_err(|error| {
        format!(
            "the sign-in listener could not open port {}{} — another sign-in may already be waiting",
            port(),
            if error.kind() == std::io::ErrorKind::AddrInUse {
                " (it is in use)"
            } else {
                ""
            }
        )
    })?;
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("the sign-in listener could not be prepared: {error}"))?;
    Ok(listener)
}

/// Wait for the browser to come back on the loopback listener, and hand the
/// connection and the parsed answer over WITHOUT replying yet.
///
/// Blocking by design: it runs on a blocking thread, and polling a non-blocking
/// socket once every 50 ms is cheaper and far less code than a hand-rolled HTTP
/// server. ONE request is served — the redirect.
fn wait_for_request(
    listener: TcpListener,
    expected_state: &str,
) -> Result<(TcpStream, Result<String, String>), String> {
    let deadline = Instant::now() + WAIT;
    loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_read_timeout(Some(TIMEOUT));
                let mut buffer = [0u8; 4096];
                let read = stream.read(&mut buffer).unwrap_or(0);
                let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                let line = request.lines().next().unwrap_or("").to_string();
                return Ok((stream, parse_callback(&line, expected_state)));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(format!(
                        "the sign-in was not finished within {} seconds — the app stopped listening, and nothing changed",
                        WAIT.as_secs()
                    ));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) => return Err(format!("the sign-in listener could not accept a connection: {error}")),
        }
    }
}

/// The page the browser lands on: the outcome, and — when the caller named one —
/// the way back to the app. A page that IS the screen has no back button and no
/// address bar, so the return is a meta refresh AND a link.
fn answer(stream: &mut TcpStream, outcome: &Result<String, String>, back: Option<&str>) {
    let page = page_html(outcome, back);
    let response = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        page.len(),
        page
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// The one page both listeners answer with — the loopback flow writes it to a
/// socket, the gateway's route returns it as a response.
fn page_html(outcome: &Result<String, String>, back: Option<&str>) -> String {
    let body = match (outcome, back) {
        (Ok(sentence), Some(back)) => format!(
            "<p>{sentence}</p><meta http-equiv=\"refresh\" content=\"2;url={back}\">\
             <p><a href=\"{back}\">Back to TheDorey</a></p>",
            sentence = html_escape(sentence),
            back = html_escape(back)
        ),
        (Ok(sentence), None) => format!(
            "<p>{}</p><p>You can close this window and go back to TheDorey.</p>",
            html_escape(sentence)
        ),
        (Err(error), Some(back)) => format!(
            "<p>{}</p><p><a href=\"{back}\">Back to TheDorey</a></p>",
            html_escape(error),
            back = html_escape(back)
        ),
        (Err(error), None) => format!("<p>{}</p>", html_escape(error)),
    };
    format!(
        "<!doctype html><meta charset=\"utf-8\"><title>TheDorey · Facebook</title>\
         <style>body{{font:16px/1.5 system-ui,sans-serif;margin:3rem;max-width:34rem}}</style>\
         {body}"
    )
}

/// One whole flow, blocking: wait for the redirect, run the exchange, store the
/// session, and only THEN answer the browser.
///
/// The order is load-bearing. The page replies first and is sent back to the
/// app, so a callback that answered before the exchange would land a person on
/// a page that says "nobody is signed in".
fn run_flow(
    listener: TcpListener,
    store: Arc<Store>,
    app_data: PathBuf,
    app_id: String,
    secret: String,
    redirect_uri: String,
    state: String,
    back: Option<String>,
) -> Result<FacebookStatus, String> {
    let (mut stream, code) = wait_for_request(listener, &state)?;
    let outcome = match &code {
        Ok(code) => tauri::async_runtime::block_on(exchange(&app_id, &secret, &redirect_uri, code))
            .and_then(|session| {
                write_session(&app_data, &session)?;
                println!(
                    "[facebook] signed in as {} ({} scope(s))",
                    session.account.name,
                    session.scopes.len()
                );
                Ok(format!("Signed in as {}.", session.account.name))
            }),
        Err(error) => Err(error.clone()),
    };
    answer(&mut stream, &outcome, back.as_deref());
    outcome.map(|_| status(&store, &app_data))
}

/// Code -> short-lived token -> long-lived token, then who it belongs to.
///
/// The alternative — trusting the token the browser handed back — is what Meta's
/// docs warn against: a token is verified against `/debug_token` with the APP
/// access token before anything is stored, so a token minted for another app
/// cannot become this app's session.
async fn exchange(app_id: &str, secret: &str, redirect_uri: &str, code: &str) -> Result<FacebookSession, String> {
    let short = graph_get(format!(
        "{GRAPH}/oauth/access_token?client_id={}&redirect_uri={}&client_secret={}&code={}",
        urlencode(app_id),
        urlencode(redirect_uri),
        urlencode(secret),
        urlencode(code)
    ))
    .await?;
    let mut token = text_at(&short, &["access_token"]).unwrap_or("").to_string();
    if token.is_empty() {
        return Err("Facebook answered the code exchange without an access token".to_string());
    }
    // A short-lived token lasts an hour, which would make a signed-in box ask
    // again the same evening. The exchange buys 60 days.
    if let Ok(long) = graph_get(format!(
        "{GRAPH}/oauth/access_token?grant_type=fb_exchange_token&client_id={}&client_secret={}&fb_exchange_token={}",
        urlencode(app_id),
        urlencode(secret),
        urlencode(&token)
    ))
    .await
    {
        if let Some(long_lived) = text_at(&long, &["access_token"]) {
            if !long_lived.is_empty() {
                token = long_lived.to_string();
            }
        }
    }
    let app_token = urlencode(&format!("{app_id}|{secret}"));
    let debug = graph_get(format!(
        "{GRAPH}/debug_token?input_token={}&access_token={app_token}",
        urlencode(&token)
    ))
    .await
    .map_err(|error| format!("the token could not be verified, so nothing was stored: {error}"))?;
    let data = debug.get("data").unwrap_or(&serde_json::Value::Null);
    if data.get("is_valid").and_then(|value| value.as_bool()) == Some(false) {
        let reason = text_at(data, &["error", "message"]).unwrap_or("Facebook says the token is not valid");
        return Err(format!("the token could not be verified, so nothing was stored: {reason}"));
    }
    let scopes: Vec<String> = data
        .get("scopes")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let expires_at_ms = data
        .get("expires_at")
        .and_then(|value| value.as_i64())
        .filter(|seconds| *seconds > 0)
        .map(|seconds| seconds * 1000);

    let me = graph_get(format!(
        "{GRAPH}/me?fields=id,name,picture.type(large)&access_token={}",
        urlencode(&token)
    ))
    .await?;
    let account = account_from(&me).ok_or_else(|| {
        "Facebook signed the person in but answered no account document, so the session was not stored".to_string()
    })?;
    Ok(FacebookSession {
        access_token: token,
        expires_at_ms,
        scopes,
        account,
        signed_in_ms: now_ms(),
    })
}

/// Start the flow and BLOCK until the browser comes back (up to four minutes).
///
/// The authorization URL is opened in the OS browser; if that fails (a headless
/// box with no browser, say) the error carries the URL itself so the person can
/// finish the flow from their own machine — the listener is on the loopback of
/// the box, so that only works there, and the sentence says so.
pub async fn sign_in(store: Arc<Store>, app_data: &Path) -> Result<FacebookStatus, String> {
    let (app_id, secret) = credentials(&store).ok_or_else(|| NO_APP.to_string())?;
    let listener = listener()?;
    let redirect_uri = callback_uri();
    let state = random_state();
    let authorize = authorize_url(&app_id, &redirect_uri, &state);
    crate::commands::open_external_url(authorize.clone()).map_err(|error| {
        format!(
            "{error}. Open this address in a browser ON THIS BOX to finish signing in: {authorize}"
        )
    })?;

    let (owned_store, owned_data) = (store.clone(), app_data.to_path_buf());
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(run_flow(
            listener,
            owned_store,
            owned_data,
            app_id,
            secret,
            redirect_uri,
            state,
            None,
        ));
    });
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv()
            .unwrap_or_else(|_| Err("the sign-in listener stopped before it answered".to_string()))
    })
    .await
    .map_err(|error| format!("the sign-in listener stopped: {error}"))?
}

/// The token a session can be checked with, or the reason it cannot be.
///
/// Pure, so both refusals are pinned without a runtime or a network: a session
/// whose token the sweep already dropped, and one the clock says has run out.
/// Neither may reach Graph — a spent token answers an error that reads like a
/// broken app instead of "sign in again".
fn verifiable_token(session: &FacebookSession, now: i64) -> Result<String, String> {
    let token = session.access_token.trim().to_string();
    if token.is_empty() {
        return Err(
            "this session has no token left to check — the token expired, and signing in again is one press"
                .to_string(),
        );
    }
    if session.expires_at_ms.is_some_and(|expires| expires <= now) {
        return Err(
            "the Facebook token has expired, so there is nothing left to check — signing in again renews it for 60 days"
                .to_string(),
        );
    }
    Ok(token)
}

/// Start a flow and return the consent URL at once.
///
/// The counterpart of `sign_in` for a caller that has no OS browser to launch
/// and a screen of its own to put the consent page on: the page navigates
/// itself, and `return_url` (a loopback page of this app) is where the callback
/// page sends it back when the answer is in.
pub fn begin(
    store: Arc<Store>,
    app_data: &Path,
    back: Option<String>,
) -> Result<FacebookBegin, String> {
    let (app_id, secret) = credentials(&store).ok_or_else(|| NO_APP.to_string())?;
    let redirect_uri = callback_uri();
    let state = random_state();
    let authorize_url = authorize_url(&app_id, &redirect_uri, &state);
    let back = return_target(back);
    // The gateway over https holds the listener Meta was told about, so the flow
    // opens nothing of its own: the state is remembered here and the gateway's
    // `/facebook/callback` route finishes it.
    if gateway_port().is_some() {
        remember_pending(&state, back);
        return Ok(FacebookBegin { authorize_url, redirect_uri });
    }
    let listener = listener()?;
    let (owned_store, owned_data, back) = (store.clone(), app_data.to_path_buf(), back);
    let flow_redirect = redirect_uri.clone();
    std::thread::spawn(move || {
        match run_flow(
            listener,
            owned_store,
            owned_data,
            app_id,
            secret,
            flow_redirect,
            state,
            back,
        ) {
            Ok(status) if status.signed_in => println!("[facebook] the browser came back signed in"),
            Ok(_) => println!("[facebook] the browser came back without a session"),
            Err(error) => println!("[facebook] the sign-in failed: {error}"),
        }
    });
    Ok(FacebookBegin {
        authorize_url,
        redirect_uri,
    })
}

/// Ask Meta whether the stored session still works, and refresh what it says.
///
/// The token's only reader. Two Graph calls, no page, no code: `/debug_token`
/// with the APP token says whether it is still valid, what scopes it carries and
/// when it runs out, and `/me` re-reads the name and avatar (a look-aside
/// picture URL is re-signed, so a month-old one is a broken image). The refreshed
/// session replaces the stored one, which is what makes the About page's renewal
/// line tell the truth instead of quoting the expiry from a month ago.
///
/// A refusal is a SENTENCE and a pruned file: a token Meta has revoked (a
/// password change, a removed app, a deleted account) is not worth keeping, so
/// the identity stays and the credential goes.
///
/// Loopback only, like the sign-in: this spends the token, and a LAN tab must
/// not be able to use (or test) a credential that lives on the host.
pub async fn verify(store: &Store, app_data: &Path) -> Result<FacebookStatus, String> {
    let session = read_session(app_data)
        .ok_or_else(|| "nobody is signed in to Facebook on this machine".to_string())?;
    let token = match verifiable_token(&session, now_ms()) {
        Ok(token) => token,
        Err(reason) => {
            let _ = prune_expired_token(app_data);
            return Err(reason);
        }
    };
    let (app_id, secret) = credentials(store).ok_or_else(|| NO_APP.to_string())?;
    let app_token = urlencode(&format!("{app_id}|{secret}"));
    let debug = graph_get(format!(
        "{GRAPH}/debug_token?input_token={}&access_token={app_token}",
        urlencode(&token)
    ))
    .await?;
    let data = debug.get("data").unwrap_or(&serde_json::Value::Null);
    if data.get("is_valid").and_then(|value| value.as_bool()) != Some(true) {
        let reason = text_at(data, &["error", "message"])
            .unwrap_or("Facebook no longer accepts this token");
        let identity = FacebookSession { access_token: String::new(), ..session };
        let _ = write_session(app_data, &identity);
        return Err(format!("{reason} — sign in again, which is one press"));
    }
    let scopes: Vec<String> = data
        .get("scopes")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_else(|| session.scopes.clone());
    let expires_at_ms = data
        .get("expires_at")
        .and_then(|value| value.as_i64())
        .filter(|seconds| *seconds > 0)
        .map(|seconds| seconds * 1000)
        .or(session.expires_at_ms);
    let me = graph_get(format!(
        "{GRAPH}/me?fields=id,name,picture.type(large)&access_token={}",
        urlencode(&token)
    ))
    .await?;
    let account = account_from(&me).unwrap_or(session.account.clone());
    let refreshed = FacebookSession {
        access_token: token,
        expires_at_ms,
        scopes,
        account,
        signed_in_ms: session.signed_in_ms,
    };
    write_session(app_data, &refreshed)?;
    println!("[facebook] the stored session still answers for {}", refreshed.account.name);
    Ok(status(store, app_data))
}

pub fn sign_out(app_data: &Path) -> Result<bool, String> {
    let cleared = clear_session(app_data)?;
    if cleared {
        println!("[facebook] signed out");
    }
    Ok(cleared)
}

/// Save (or clear) the app's own credentials. An empty secret clears both, so a
/// half-configured app can never look ready.
pub fn set_app(store: &Store, app_id: Option<String>, secret: Option<String>) -> Result<bool, String> {
    let id = clean(app_id);
    let secret = clean(secret);
    match (id, secret) {
        (Some(id), Some(secret)) => {
            store.pref_set(APP_ID_PREF, &id)?;
            store.pref_set(APP_SECRET_PREF, &secret)?;
            Ok(true)
        }
        _ => {
            store.pref_set(APP_ID_PREF, "")?;
            store.pref_set(APP_SECRET_PREF, "")?;
            Ok(false)
        }
    }
}

/// The Marketplace search a signed-in browser can open. Marketplace is not
/// readable by an app (see `MARKETPLACE_NOTE`), so this is the honest bridge:
/// the words a person asked for, carried to the page that CAN answer them.
pub fn marketplace_url(words: &str) -> String {
    let query = words.trim();
    if query.is_empty() {
        "https://www.facebook.com/marketplace/".to_string()
    } else {
        format!(
            "https://www.facebook.com/marketplace/search/?query={}",
            urlencode(query)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The consent URL has to carry the four things the flow depends on: the
    /// app id, the redirect that is registered, a `state` this app minted, and
    /// `response_type=code` (without which the browser comes back with a token
    /// in the fragment, which a loopback listener never sees).
    #[test]
    fn the_authorize_url_asks_for_a_code_bound_to_this_redirect() {
        let url = authorize_url("1234", "http://127.0.0.1:8781/facebook/callback", "abc123");
        assert!(url.starts_with("https://www.facebook.com/v26.0/dialog/oauth?"), "{url}");
        assert!(url.contains("client_id=1234"), "{url}");
        assert!(
            url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A8781%2Ffacebook%2Fcallback"),
            "the redirect is encoded as one parameter: {url}"
        );
        assert!(url.contains("response_type=code"), "{url}");
        assert!(url.contains("state=abc123"), "{url}");
        assert!(url.contains("scope=public_profile"), "{url}");
        assert!(
            !url.contains("email"),
            "Meta refuses the consent screen over an unapproved scope, so email is never asked for: {url}"
        );
    }

    /// Every way the callback can go wrong is a sentence, and the one that
    /// matters is the state: an answer that is not the request this app started
    /// is refused and stores nothing.
    #[test]
    fn a_callback_is_read_and_a_cancelled_or_foreign_one_says_so() {
        let code = parse_callback(
            "GET /facebook/callback?code=AQD123&state=abc123 HTTP/1.1",
            "abc123",
        )
        .expect("a matching answer is a code");
        assert_eq!(code, "AQD123");

        let cancelled = parse_callback(
            "GET /facebook/callback?error=access_denied&error_description=User+denied HTTP/1.1",
            "abc123",
        )
        .unwrap_err();
        assert!(cancelled.contains("cancelled"), "{cancelled}");

        let foreign =
            parse_callback("GET /facebook/callback?code=AQD123&state=other", "abc123").unwrap_err();
        assert!(foreign.contains("different state"), "{foreign}");

        let bare = parse_callback("GET /facebook/callback?state=abc123 HTTP/1.1", "abc123").unwrap_err();
        assert!(bare.contains("no code"), "{bare}");

        let nothing = parse_callback("GET /facebook/callback?code=AQD123", "abc123").unwrap_err();
        assert!(nothing.contains("without its state"), "{nothing}");
    }

    /// The token is on disk and owner-only; a corrupt or empty file reads as
    /// signed out rather than as a session with a blank token.
    #[test]
    fn a_session_round_trips_and_a_corrupt_file_reads_as_signed_out() {
        let dir = std::env::temp_dir().join(format!("thedorey-fb-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = clear_session(&dir);
        assert!(read_session(&dir).is_none());

        let session = FacebookSession {
            access_token: "EAAB-test".into(),
            expires_at_ms: Some(now_ms() + 60_000),
            scopes: vec!["public_profile".into(), "email".into()],
            account: FacebookAccount {
                id: "42".into(),
                name: "Derek".into(),
                email: Some("d@example.com".into()),
                picture_url: None,
            },
            signed_in_ms: now_ms(),
        };
        write_session(&dir, &session).unwrap();
        assert_eq!(read_session(&dir).unwrap(), session);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(session_file(&dir)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "the token file is owner-only");
        }

        std::fs::write(session_file(&dir), b"{not json").unwrap();
        assert!(read_session(&dir).is_none(), "a corrupt file is signed out");
        std::fs::write(
            session_file(&dir),
            serde_json::to_vec(&FacebookSession::default()).unwrap(),
        )
        .unwrap();
        assert!(read_session(&dir).is_none(), "a blank token is not a session");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The account document is read from the shape `/me?fields=…` answers, and
    /// a document without an id is no account at all.
    #[test]
    fn an_account_document_is_read_from_the_graph_shape() {
        let payload = serde_json::json!({
            "id": "42",
            "name": "TheDorey contributors",
            "email": "derek@example.com",
            "picture": { "data": { "url": "https://scontent/x.jpg" } }
        });
        let account = account_from(&payload).unwrap();
        assert_eq!(account.id, "42");
        assert_eq!(account.name, "TheDorey contributors");
        assert_eq!(account.email.as_deref(), Some("derek@example.com"));
        assert_eq!(account.picture_url.as_deref(), Some("https://scontent/x.jpg"));
        assert!(account_from(&serde_json::json!({ "name": "no id" })).is_none());
    }

    /// A return page is a LOOPBACK page of this app and nothing else, and the
    /// characters that would break out of an HTML attribute never reach the
    /// callback page at all.
    #[test]
    fn a_return_target_is_a_loopback_page_and_never_another_host() {
        for good in [
            "http://127.0.0.1:8780/cars",
            "http://localhost:8780/cars",
            " http://127.0.0.1:8780/cars ",
        ] {
            assert_eq!(
                return_target(Some(good.to_string())).as_deref(),
                Some(good.trim()),
                "{good} is this box's own page"
            );
        }
        for bad in [
            "http://192.0.2.237:8780/cars",
            "https://evil.example/cars",
            "javascript:alert(1)",
            "http://127.0.0.1:8780/cars?x=\"y",
            "/cars",
            "",
        ] {
            assert_eq!(return_target(Some(bad.to_string())), None, "{bad} is refused");
        }
        assert_eq!(return_target(None), None);
    }

    /// The hand-off carries the words to Marketplace's own search, and no words
    /// is the front page rather than a search for nothing.
    #[test]
    fn the_marketplace_handoff_opens_the_search_for_the_words() {
        let url = marketplace_url("crew cab f-250");
        assert_eq!(
            url,
            "https://www.facebook.com/marketplace/search/?query=crew%20cab%20f-250"
        );
        assert_eq!(marketplace_url("   "), "https://www.facebook.com/marketplace/");
        assert!(MARKETPLACE_NOTE.contains("Partner APIs"));
        assert!(MARKETPLACE_NOTE.contains("Content Library"));
    }

    /// A token that has run out is DROPPED, and the account it named is kept.
    /// An expired bearer token is a credential that buys nothing: the identity
    /// still answers "who was signed in", which is a different question from
    /// "is this token good" and the one worth keeping.
    #[test]
    fn an_expired_token_is_dropped_and_only_the_account_is_kept() {
        let dir = std::env::temp_dir().join(format!("thedorey-fb-prune-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = clear_session(&dir);
        let live = FacebookSession {
            access_token: "EAAB-live".into(),
            expires_at_ms: Some(now_ms() + 60_000),
            scopes: vec!["public_profile".into()],
            account: FacebookAccount {
                id: "42".into(),
                name: "Derek".into(),
                ..FacebookAccount::default()
            },
            signed_in_ms: now_ms(),
        };
        write_session(&dir, &live).unwrap();
        assert!(!prune_expired_token(&dir), "a live token is never dropped");
        assert_eq!(read_session(&dir).unwrap().access_token, "EAAB-live");

        let stale = FacebookSession {
            access_token: "EAAB-old".into(),
            expires_at_ms: Some(now_ms() - 5_000),
            ..live
        };
        write_session(&dir, &stale).unwrap();
        assert!(prune_expired_token(&dir), "the sweep writes");
        let kept = read_session(&dir).expect("an identity is still a session");
        assert!(kept.access_token.is_empty(), "the token is gone: {:?}", kept.access_token);
        assert_eq!(kept.account.name, "Derek");
        assert_eq!(kept.account.id, "42");
        assert!(!prune_expired_token(&dir), "a second sweep has nothing to do");

        let status = status_with(true, &dir);
        assert!(status.expired, "a dropped token reads as expired, not as nobody");
        assert!(!status.signed_in);
        assert_eq!(status.account.as_ref().map(|a| a.name.as_str()), Some("Derek"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The check refuses the two sessions it cannot use, and says which one it
    /// found — a spent token answers an error from Graph that reads like a
    /// broken app, so neither reaches the network.
    #[test]
    fn only_a_session_with_a_live_token_can_be_checked() {
        let mut session = FacebookSession {
            access_token: "EAAB-live".into(),
            expires_at_ms: Some(1_000_000),
            ..FacebookSession::default()
        };
        assert_eq!(verifiable_token(&session, 999_000).as_deref(), Ok("EAAB-live"));

        let expired = verifiable_token(&session, 1_000_000).unwrap_err();
        assert!(expired.contains("has expired"), "{expired}");

        session.access_token = "  ".into();
        let dropped = verifiable_token(&session, 999_000).unwrap_err();
        assert!(dropped.contains("no token left"), "{dropped}");
        assert!(dropped.contains("one press"), "the refusal says what to do: {dropped}");
    }

    /// A session past its expiry still NAMES the account but is not signed in,
    /// and the note says why — the two answers are different questions.
    #[test]
    fn an_expired_session_names_the_account_and_is_not_signed_in() {
        let dir = std::env::temp_dir().join(format!("thedorey-fb-exp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let session = FacebookSession {
            access_token: "EAAB-test".into(),
            expires_at_ms: Some(now_ms() - 1_000),
            scopes: Vec::new(),
            account: FacebookAccount {
                id: "42".into(),
                name: "Derek".into(),
                ..FacebookAccount::default()
            },
            signed_in_ms: now_ms() - 90_000,
        };
        write_session(&dir, &session).unwrap();
        let status = status_with(false, &dir);
        assert!(status.expired);
        assert!(!status.signed_in);
        assert_eq!(status.account.as_ref().map(|a| a.name.as_str()), Some("Derek"));
        assert!(status.note.unwrap().contains("expired"));
        assert!(!status.configured, "no app id and secret yet");
        assert!(status.marketplace_note.contains("Partner APIs"));
        assert!(
            status.redirect_uri.starts_with("http://localhost:"),
            "Meta takes no IP literal as a redirect URI: {}",
            status.redirect_uri
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
