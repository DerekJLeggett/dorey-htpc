// The headless service binary (`--no-default-features --features
// server,custom-protocol`).
//
// It is the SAME app — store, DVR engine, tuners, captures, workers, the LAN
// web gateway with its full IPC bridge on :8780 — built against Tauri's no-op
// runtime instead of Wry. No webview is created, no display is opened, GTK is
// never initialised and Xvfb is not involved: a browser on the LAN gets the
// whole UI, and the host only runs the backend.
//
// Which binary a box runs is the unit's business:
//   systemd/thedorey-headless.service → /usr/bin/thedorey-server.
//
// `--mcp-server` is handled first, exactly as in the desktop binary, so this
// build can serve the app's own MCP tools too.
fn main() {
    thedorey_lib::main_entry();
}
