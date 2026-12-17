// The street's room, as its own process.
//
//   THEDOREY_MULTIPLAYER_PORT=8799 cargo run --bin room
//   curl http://127.0.0.1:8799/status
//
// This is the SAME room the desktop app serves to a round — the police, the
// ship's guns, the city's monster, the same wire — started without a window so
// that something other than the app can watch a street: a harness, a probe, or
// a browser pointed at `ws://127.0.0.1:8799/`.
//
// It binds the loopback unless `THEDOREY_MULTIPLAYER_BIND` says otherwise,
// because a headless room is a thing one person points a page at rather than a
// lobby for the LAN.
fn main() {
    thedorey_lib::multiplayer::run_headless();
}
