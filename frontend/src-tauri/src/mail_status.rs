//! Mail on the box: a READ-ONLY report, because the app has no mail client.
//!
//! The shell has no keychain, so an in-app Gmail reader would mean a plaintext
//! app password in the database — and Gmail retired basic-auth IMAP entirely
//! (personal accounts in 2022, Workspace on 2025-05-01). The box's own neomutt
//! is the client; what the app can usefully say is whether that setup is
//! actually there: the binary, a `~/.muttrc` pointed at Gmail, and a password
//! file that is not world-readable. Nothing here opens a mailbox, reads the
//! secret or sends anything — the row exists so "is mail set up on this box?"
//! has an answer without a shell, and a broken setup says WHICH half is
//! missing ("not installed" and "mode 644" are different fixes).

use std::path::{Path, PathBuf};

use serde::Serialize;

/// What the setup looks like. Paths are reported as `~/.muttrc` rather than an
/// absolute home path: the row is reachable over the LAN, and where the
/// account lives is not a fact a browser tab needs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailStatus {
    /// "NeoMutt 20250510", or None when the binary is not on PATH.
    pub client: Option<String>,
    pub config_path: String,
    pub config_present: bool,
    /// The config names BOTH Gmail hosts (imap and smtp).
    pub gmail: bool,
    pub secret_path: String,
    /// The file is there at all — an EMPTY one is a different fix from a
    /// missing one, and `ls` shows it either way.
    pub secret_exists: bool,
    pub secret_present: bool,
    /// `Some(false)` = other users can read it. None = not measurable here
    /// (Windows has no POSIX mode), which is not the same answer as "no".
    pub secret_private: Option<bool>,
    /// Octal mode as read, e.g. "600".
    pub secret_mode: Option<String>,
    /// A real `from` address is set, not the placeholder a fresh config ships.
    pub address_set: bool,
    /// The box can READ mail: client + Gmail config + a private password file.
    pub ready: bool,
    /// One sentence naming the next thing to fix, or that nothing is wrong.
    pub note: String,
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// `neomutt -v` prints its version and exits; a missing binary is an error.
fn probe_client() -> Option<String> {
    let output = std::process::Command::new("neomutt")
        .arg("-v")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("neomutt");
    Some(line.chars().take(60).collect())
}

/// What a muttrc says, without interpreting the whole language: does it point
/// at Gmail, and does it carry a real From address? `from` may be written
/// `set from = …` or `my_hdr From: …`, and a commented line is not a setting.
pub fn parse_muttrc(text: &str) -> (bool, bool) {
    let lower = text.to_ascii_lowercase();
    let gmail = lower.contains("imap.gmail.com") && lower.contains("smtp.gmail.com");
    let address_set = text.lines().any(|line| {
        let Some(value) = from_value(line) else {
            return false;
        };
        let address = value
            .split(|c: char| c.is_whitespace() || c == '<' || c == '>')
            .find(|part| part.contains('@'))
            .unwrap_or("");
        !address.is_empty() && !is_placeholder(address)
    });
    (gmail, address_set)
}

fn from_value(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    if trimmed.starts_with('#') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    // `set from` is 8 ASCII bytes in both spellings, so slicing the original
    // here is safe on a non-ASCII address.
    if lower.starts_with("set from") {
        let rest = trimmed[8..].trim_start();
        return rest.strip_prefix('=').map(str::trim);
    }
    if lower.starts_with("my_hdr from:") || lower.starts_with("my_hdr from ") {
        return Some(trimmed[12..].trim());
    }
    None
}

/// A fresh config ships a placeholder ("you@example.com"); that is not an
/// address a message can come from.
fn is_placeholder(address: &str) -> bool {
    let lower = address.to_ascii_lowercase();
    if lower.contains("example.") {
        return true;
    }
    matches!(
        lower.split('@').next().unwrap_or(""),
        "you" | "your" | "yourname" | "name" | "user" | "username" | "someone" | "email"
    )
}

#[cfg(unix)]
fn file_mode(path: &Path) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path)
        .ok()
        .map(|meta| (meta.mode() & 0o777) as u32)
}

#[cfg(not(unix))]
fn file_mode(_path: &Path) -> Option<u32> {
    None
}

/// No group and no other permission: the secret is for its owner alone.
pub fn mode_is_private(mode: u32) -> bool {
    mode & 0o077 == 0
}

pub fn status_at(home: &Path, client: Option<String>) -> MailStatus {
    let config_file = home.join(".muttrc");
    let config_present = config_file.is_file();
    let text = std::fs::read_to_string(&config_file).unwrap_or_default();
    let (gmail, address_set) = parse_muttrc(&text);

    let secret_file = home.join(".gmail-app-password");
    let secret_exists = std::fs::metadata(&secret_file).is_ok();
    let secret_present = std::fs::metadata(&secret_file)
        .map(|meta| meta.len() > 0)
        .unwrap_or(false);
    let mode = file_mode(&secret_file);
    let secret_private = mode.map(mode_is_private);
    let secret_mode = mode.map(|mode| format!("{mode:o}"));

    let ready = client.is_some()
        && gmail
        && secret_present
        && secret_private != Some(false);

    let note = note_for(
        client.as_deref(),
        config_present,
        gmail,
        secret_exists,
        secret_present,
        secret_private,
        secret_mode.as_deref(),
        address_set,
    );

    MailStatus {
        client,
        config_path: "~/.muttrc".into(),
        config_present,
        gmail,
        secret_path: "~/.gmail-app-password".into(),
        secret_exists,
        secret_present,
        secret_private,
        secret_mode,
        address_set,
        ready,
        note,
    }
}

fn note_for(
    client: Option<&str>,
    config_present: bool,
    gmail: bool,
    secret_exists: bool,
    secret_present: bool,
    secret_private: Option<bool>,
    secret_mode: Option<&str>,
    address_set: bool,
) -> String {
    if client.is_none() {
        return "neomutt is not installed on this machine — `sudo apt install neomutt`, then point ~/.muttrc at imaps://imap.gmail.com:993 and smtps://smtp.gmail.com:465.".into();
    }
    if !config_present {
        return "neomutt is installed but ~/.muttrc is missing — that file is the whole setup, and the app never reads mail itself.".into();
    }
    if !gmail {
        return "~/.muttrc does not point at Gmail (both imap.gmail.com and smtp.gmail.com), so this row cannot say the box's mail is ready.".into();
    }
    if !secret_present {
        return if secret_exists {
            "~/.gmail-app-password exists but is empty — paste the 16-character app password into it and `chmod 600` it (Gmail needs an app password with 2-Step Verification, never the account password).".into()
        } else {
            "~/.gmail-app-password is missing — Gmail needs an app password (with 2-Step Verification), never the account password.".into()
        };
    }
    if secret_private == Some(false) {
        return format!(
            "~/.gmail-app-password is mode {} and other users can read it — `chmod 600 ~/.gmail-app-password`.",
            secret_mode.unwrap_or("not 600")
        );
    }
    if !address_set {
        return "Set your address in ~/.muttrc (`set from = you@your-domain`) — without it a message has no sender.".into();
    }
    "neomutt is installed and configured for Gmail, and its app-password file is private. The app itself never reads the mailbox.".into()
}

pub fn status() -> MailStatus {
    status_at(&home_dir(), probe_client())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mail-status-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn gmail_config() -> &'static str {
        "set from = me@gmail.com\n\
         set folder = \"imaps://me@imap.gmail.com:993/\"\n\
         set smtp_url = \"smtps://me@smtp.gmail.com:465/\"\n"
    }

    /// Both hosts decide "Gmail", and the placeholder a fresh config ships is
    /// not an address a message can come from.
    #[test]
    fn a_gmail_muttrc_is_recognised_and_a_placeholder_address_is_not() {
        let (gmail, address) = parse_muttrc(gmail_config());
        assert!(gmail && address);

        let (gmail, address) = parse_muttrc(
            "set from = you@example.com\n\
             set folder = \"imaps://imap.gmail.com:993/\"\n\
             set smtp_url = \"smtps://smtp.gmail.com:465/\"\n",
        );
        assert!(gmail, "both hosts are named");
        assert!(!address, "the shipped placeholder is not an address");

        // A commented-out setting is not a setting.
        let (_, address) = parse_muttrc("# set from = me@gmail.com\n");
        assert!(!address);

        // `my_hdr From:` is the other spelling the same value arrives in.
        let (_, address) = parse_muttrc("my_hdr From: Me <me@your-domain.com>\n");
        assert!(address);
    }

    #[test]
    fn only_a_file_without_group_or_other_bits_is_private() {
        assert!(mode_is_private(0o600));
        assert!(mode_is_private(0o400));
        assert!(!mode_is_private(0o640));
        assert!(!mode_is_private(0o644));
    }

    #[test]
    fn a_complete_setup_is_ready_and_says_the_app_never_reads_mail() {
        let home = temp_home("ready");
        std::fs::write(home.join(".muttrc"), gmail_config()).unwrap();
        let secret = home.join(".gmail-app-password");
        std::fs::write(&secret, "abcd efgh ijkl mnop").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o600)).unwrap();
        }

        let status = status_at(&home, Some("NeoMutt 20250510".into()));
        assert!(status.ready, "{status:?}");
        assert_eq!(status.config_path, "~/.muttrc");
        assert_eq!(status.secret_path, "~/.gmail-app-password");
        assert!(status.note.contains("never reads the mailbox"), "{}", status.note);
        #[cfg(unix)]
        assert_eq!(status.secret_mode.as_deref(), Some("600"));
        let _ = std::fs::remove_dir_all(&home);
    }

    /// A readable-by-others secret is the setup that looks finished and is not.
    #[cfg(unix)]
    #[test]
    fn a_world_readable_secret_is_reported_and_not_ready() {
        use std::os::unix::fs::PermissionsExt;
        let home = temp_home("mode644");
        std::fs::write(home.join(".muttrc"), gmail_config()).unwrap();
        let secret = home.join(".gmail-app-password");
        std::fs::write(&secret, "abcd efgh ijkl mnop").unwrap();
        std::fs::set_permissions(&secret, std::fs::Permissions::from_mode(0o644)).unwrap();

        let status = status_at(&home, Some("NeoMutt 20250510".into()));
        assert!(!status.ready);
        assert_eq!(status.secret_private, Some(false));
        assert_eq!(status.secret_mode.as_deref(), Some("644"));
        assert!(status.note.contains("chmod 600"), "{}", status.note);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn a_missing_client_or_secret_names_the_missing_half() {
        let home = temp_home("missing");
        std::fs::write(home.join(".muttrc"), gmail_config()).unwrap();

        let status = status_at(&home, None);
        assert!(!status.ready);
        assert!(status.note.contains("not installed"), "{}", status.note);

        let status = status_at(&home, Some("NeoMutt 20250510".into()));
        assert!(!status.ready);
        assert!(
            status.note.contains("~/.gmail-app-password is missing"),
            "{}",
            status.note
        );

        // A file that exists and holds nothing is not a password, and calling
        // it "missing" over a file `ls` shows is how the row loses its reader
        // (media-box 2026-11-12: a 0-byte file).
        std::fs::write(home.join(".gmail-app-password"), "").unwrap();
        let status = status_at(&home, Some("NeoMutt 20250510".into()));
        assert!(status.secret_exists);
        assert!(!status.secret_present);
        assert!(status.note.contains("exists but is empty"), "{}", status.note);
        let _ = std::fs::remove_dir_all(&home);
    }
}
