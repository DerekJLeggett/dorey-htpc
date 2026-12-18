// Is anything besides this app using this machine's Ollama?
//
// `OLLAMA_HOST=0.0.0.0` is how About's "Ollama host" feature serves another
// box — and Ollama answers ONE request per model by default
// (`OLLAMA_NUM_PARALLEL=1`), so a remote client streaming turns to this server
// queues the local entity/quote workers behind it. Bench 2026-11-04: five
// established connections from 192.0.2.237, the GPU at 92 %, and a one-word
// prompt on an already-resident model did not answer within 400 s while the
// entity index sat at two sources. `netstat` was the only place that said so,
// which is why this module exists: About has to answer "why is the GPU busy and
// nothing new indexed?" without a shell on the box.
//
// This is a READ, and it only speaks about an endpoint that is THIS machine: a
// server somewhere else manages its own exposure, and reporting its
// connections here would be advice the reader cannot act on.

use std::collections::BTreeMap;
use std::net::IpAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanPeer {
    /// The remote address, without its port.
    pub addr: String,
    /// How many established connections that one device holds.
    pub count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanExposure {
    pub url: String,
    /// The endpoint is THIS machine (only then is the socket table ours).
    pub local: bool,
    pub port: u16,
    /// Bound to a wildcard address, i.e. other machines can reach it.
    pub listening_on_all: bool,
    /// Devices connected right now, loopback excluded.
    pub peers: Vec<LanPeer>,
    /// The person said this box IS meant to be an AI host.
    pub shared: bool,
}

impl LanExposure {
    /// Nothing to say: local, bound to this machine only, nobody attached.
    pub fn quiet(&self) -> bool {
        !self.local || (!self.listening_on_all && self.peers.is_empty())
    }
}

/// What About should say about this endpoint.
pub fn exposure(url: &str, shared: bool) -> LanExposure {
    let port = url_port(url);
    let local = url_host(url)
        .map(|host| is_loopback(&host))
        .unwrap_or(true);
    if !local {
        return LanExposure {
            url: url.to_string(),
            local: false,
            port,
            listening_on_all: false,
            peers: Vec::new(),
            shared,
        };
    }
    let (listening_on_all, remotes) = sockets(port);
    LanExposure {
        url: url.to_string(),
        local: true,
        port,
        listening_on_all,
        peers: peers(remotes),
        shared,
    }
}

fn url_host(url: &str) -> Option<String> {
    reqwest::Url::parse(url).ok()?.host_str().map(str::to_string)
}

/// Ollama's documented port, and what a bare `http://127.0.0.1` means here.
fn url_port(url: &str) -> u16 {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.port())
        .unwrap_or(11434)
}

pub fn is_loopback(host: &str) -> bool {
    let host = host.trim();
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.parse::<IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false)
}

fn is_wildcard(host: &str) -> bool {
    matches!(host.trim(), "0.0.0.0" | "::" | "" | "*")
}

/// Remote addresses folded into one row per device.
fn peers(remotes: Vec<String>) -> Vec<LanPeer> {
    let mut counts: BTreeMap<String, u32> = BTreeMap::new();
    for addr in remotes {
        let host = addr.trim();
        if host.is_empty() || is_loopback(host) {
            continue;
        }
        *counts.entry(host.to_string()).or_insert(0) += 1;
    }
    counts
        .into_iter()
        .map(|(addr, count)| LanPeer { addr, count })
        .collect()
}

/// `(bound to a wildcard address, remote addresses of established sockets)`.
#[cfg(windows)]
fn sockets(port: u16) -> (bool, Vec<String>) {
    // `-p TCP` keeps the table short; `-a` (not `-n` alone) is what prints the
    // LISTENING line at all.
    match std::process::Command::new("netstat")
        .args(["-ano", "-p", "TCP"])
        .output()
    {
        Ok(out) => parse_netstat(&String::from_utf8_lossy(&out.stdout), port),
        Err(_) => (false, Vec::new()),
    }
}

#[cfg(target_os = "linux")]
fn sockets(port: u16) -> (bool, Vec<String>) {
    let mut listen = false;
    let mut remotes = Vec::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        if let Ok(text) = std::fs::read_to_string(path) {
            let (on_all, mut found) = parse_proc_tcp(&text, port);
            listen |= on_all;
            remotes.append(&mut found);
        }
    }
    (listen, remotes)
}

#[cfg(not(any(windows, target_os = "linux")))]
fn sockets(_port: u16) -> (bool, Vec<String>) {
    // No portable socket table; anything else here reads /proc or shells out to
    // a tool this app does not depend on, so it says nothing rather than lies.
    (false, Vec::new())
}

/// `netstat -ano -p TCP` rows look like
/// `  TCP    0.0.0.0:11434    0.0.0.0:0    LISTENING    173568`
/// `  TCP    192.0.2.177:11434  192.0.2.237:33288  ESTABLISHED  173568`.
fn parse_netstat(text: &str, port: u16) -> (bool, Vec<String>) {
    let mut listen = false;
    let mut remotes = Vec::new();
    for line in text.lines() {
        let mut cols = line.split_whitespace();
        if cols.next() != Some("TCP") {
            continue;
        }
        let (Some(local), Some(remote), Some(state)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        if split_host_port(local).map(|(_, p)| p) != Some(port) {
            continue;
        }
        match state {
            "LISTENING" => {
                if let Some((host, _)) = split_host_port(local) {
                    if is_wildcard(&host) {
                        listen = true;
                    }
                }
            }
            "ESTABLISHED" => {
                if let Some((host, _)) = split_host_port(remote) {
                    remotes.push(host);
                }
            }
            _ => {}
        }
    }
    (listen, remotes)
}

/// `/proc/net/tcp` columns: `sl local_address rem_address st …`, with addresses
/// as hex (`0100007F:1F90` = 127.0.0.1:8080). State `0A` is LISTEN, `01` is
/// ESTABLISHED.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_tcp(text: &str, port: u16) -> (bool, Vec<String>) {
    let mut listen = false;
    let mut remotes = Vec::new();
    for line in text.lines().skip(1) {
        let mut cols = line.split_whitespace();
        let _sl = cols.next();
        let (Some(local), Some(remote), Some(state)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        if hex_port(local) != Some(port) {
            continue;
        }
        match state {
            "0A" => {
                if let Some(host) = hex_host(local) {
                    if is_wildcard(&host) {
                        listen = true;
                    }
                }
            }
            "01" => {
                if let Some(host) = hex_host(remote) {
                    remotes.push(host);
                }
            }
            _ => {}
        }
    }
    (listen, remotes)
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn hex_port(field: &str) -> Option<u16> {
    let (_, port) = field.split_once(':')?;
    u16::from_str_radix(port, 16).ok()
}

/// The kernel prints each 32-bit word little-endian: eight hex digits are IPv4,
/// thirty-two are IPv6 in the same word order.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn hex_host(field: &str) -> Option<String> {
    let (addr, _) = field.split_once(':')?;
    match addr.len() {
        8 => {
            let bytes = u32::from_str_radix(addr, 16).ok()?.to_le_bytes();
            Some(format!("{}.{}.{}.{}", bytes[0], bytes[1], bytes[2], bytes[3]))
        }
        32 => {
            let mut groups: Vec<String> = Vec::new();
            for i in 0..4 {
                let bytes = u32::from_str_radix(&addr[i * 8..i * 8 + 8], 16)
                    .ok()?
                    .to_le_bytes();
                groups.push(format!(
                    "{:02x}{:02x}:{:02x}{:02x}",
                    bytes[0], bytes[1], bytes[2], bytes[3]
                ));
            }
            let joined = groups.join(":");
            Some(if joined.chars().all(|c| c == '0' || c == ':') {
                "::".to_string()
            } else {
                joined
            })
        }
        _ => None,
    }
}

/// `host:port`, and `[v6]:port`.
fn split_host_port(addr: &str) -> Option<(String, u16)> {
    if let Some(rest) = addr.strip_prefix('[') {
        let (host, tail) = rest.split_once("]:")?;
        return Some((host.to_string(), tail.parse().ok()?));
    }
    let (host, port) = addr.rsplit_once(':')?;
    Some((host.to_string(), port.parse().ok()?))
}

/// Another device holds this machine's Ollama right now.
///
/// Cached for 30 s: the socket table is a subprocess on Windows and this is
/// asked once per AI turn. `THEDOREY_OLLAMA_CONTENTION=0` restores the old
/// behaviour (wait out the whole budget rather than fail fast).
pub fn contended() -> bool {
    if std::env::var("THEDOREY_OLLAMA_CONTENTION").as_deref() == Ok("0") {
        return false;
    }
    let now = Instant::now();
    if let Ok(cache) = contended_cache().lock() {
        if let Some((at, busy)) = *cache {
            if now.duration_since(at) < CONTENDED_TTL {
                return busy;
            }
        }
    }
    let exposure = exposure(&crate::ollama::base_url(), false);
    let busy = exposure.local && !exposure.peers.is_empty();
    if let Ok(mut cache) = contended_cache().lock() {
        *cache = Some((now, busy));
    }
    busy
}

const CONTENDED_TTL: Duration = Duration::from_secs(30);

static CONTENDED: OnceLock<Mutex<Option<(Instant, bool)>>> = OnceLock::new();

fn contended_cache() -> &'static Mutex<Option<(Instant, bool)>> {
    CONTENDED.get_or_init(|| Mutex::new(None))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The bench state that started this: a wildcard listener and one device
    /// holding five sockets.
    #[test]
    fn a_wildcard_listener_names_the_devices_attached_to_it() {
        let table = "\r
Active Connections\r
\r
  Proto  Local Address          Foreign Address        State           PID\r
  TCP    0.0.0.0:11434          0.0.0.0:0              LISTENING       173568\r
  TCP    127.0.0.1:11434        127.0.0.1:61198        ESTABLISHED     173568\r
  TCP    192.0.2.177:11434    192.0.2.237:33288    ESTABLISHED     173568\r
  TCP    192.0.2.177:11434    192.0.2.237:36036    ESTABLISHED     173568\r
  TCP    192.0.2.177:11434    192.0.2.237:42312    ESTABLISHED     173568\r
  TCP    192.0.2.177:8780     192.0.2.237:50112    ESTABLISHED     900\r
";
        let (listen, remotes) = parse_netstat(table, 11434);
        assert!(listen, "0.0.0.0 is reachable from the network");
        let found = peers(remotes);
        // The gateway port on the next line is a different port, and this app
        // talking to itself over loopback is not another device.
        assert_eq!(
            found,
            vec![LanPeer {
                addr: "192.0.2.237".into(),
                count: 3
            }]
        );

        assert_eq!(url_port("http://127.0.0.1:11434"), 11434);
    }

    /// A server bound to this machine only says nothing at all.
    #[test]
    fn a_loopback_listener_is_quiet() {
        let table = "\r
  TCP    127.0.0.1:11434        0.0.0.0:0              LISTENING       173568\r
  TCP    127.0.0.1:11434        127.0.0.1:61198        ESTABLISHED     173568\r
";
        let (listen, remotes) = parse_netstat(table, 11434);
        assert!(!listen);
        assert!(peers(remotes).is_empty(), "loopback is this app, not a device");
    }

    /// The Linux table, decoded: `0100007F` is 127.0.0.1 and `00000000` is the
    /// wildcard.
    #[test]
    fn the_proc_table_decodes_a_wildcard_listener_and_a_remote_peer() {
        let table = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:2CAA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 40201 1 0000000000000000 100 0 0 10 0
   1: 0100007F:2CAA 0100007F:EEFE 01 00000000:00000000 00:00000000 00000000  1000        0 40202 1 0000000000000000 20 4 30 10 -1
   2: B9A1C0A8:2CAA 970200C0:8A18 01 00000000:00000000 00:00000000 00000000  1000        0 40203 1 0000000000000000 20 4 30 10 -1
";
        let (listen, remotes) = parse_proc_tcp(table, 11434);
        assert!(listen, "00000000 is bound to every interface");
        // The words are printed little-endian, so 970200C0 is 192.0.2.151,
        // and the loopback row is this app talking to itself.
        assert_eq!(
            peers(remotes),
            vec![LanPeer {
                addr: "192.0.2.151".into(),
                count: 1
            }]
        );
    }

    /// A server on another machine is that machine's business.
    #[test]
    fn an_endpoint_on_another_machine_reports_nothing_about_this_box() {
        let exposure = exposure("http://192.0.2.237:11434", false);
        assert!(!exposure.local);
        assert!(exposure.quiet());
        assert!(exposure.peers.is_empty());
        assert_eq!(exposure.port, 11434);
    }

    /// The pref travels with the answer, so the page never has to guess state.
    #[test]
    fn the_shared_host_choice_is_carried_back() {
        assert!(exposure("http://192.0.2.237:11434", true).shared);
        assert_eq!(url_port("http://127.0.0.1"), 11434);
        assert!(is_loopback("localhost") && is_loopback("::1"));
        assert!(!is_loopback("192.0.2.10"));
    }
}
