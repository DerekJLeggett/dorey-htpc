# Street drive, alone

The `/drive` page of TheDorey — a real street from
Mapillary or OpenStreetMap, driven in 3D as a chase camera or over the bonnet —
built as its own page so it can be hosted publicly.

Two projects, because the page and the server that feeds it are different jobs:

| path | what it is |
| --- | --- |
| `drive/` | the Angular page. Its `src/app/**` is **vendored** from the app — copied, never edited here |
| `host/` | a dependency-free Node server: the built page, `/config.js`, and a brand-favicon proxy |
| `deploy/` | the service definitions `deploy.mjs` installs — a systemd unit and a Caddyfile |

## Building the page

```bash
cd drive
node sync.mjs      # re-vendor src/app + styles from TheDorey's checkout
npm install
npm run build      # → drive/dist/drive/browser
```

`sync.mjs` walks the page's real import graph from `components/drive/drive.component.ts`
into a sibling TheDorey checkout (`../../frontend`), copies every file it reaches,
and rewrites `src/main.ts`'s one import to the vendored path. Its output is
committed so this project builds without that checkout; re-run it after pulling
the app, and read its warnings: a relative import it cannot find is printed and
skipped, which is a build error waiting to happen.

`npm start` serves the page on <http://localhost:4300> (the app's dev server uses
4200, and both may run at once).

## Hosting it

```bash
cd host
PORT=8090 DRIVE_DIST=../drive/dist/drive/browser node server.mjs
```

It serves `INDEX`-less routes as the same page (every path is the drive), gives a
hashed bundle an immutable cache header and everything else `no-cache`, and
answers four things besides files:

- `GET /health` → `{ok, dist, traffic, room}` — whether the build is there and
  what this host was configured with.
- `GET /config.js` → the globals the page reads (`__THEDOREY_DRIVE_API__`,
  `__THEDOREY_DRIVE_ROOM__`). An empty string means "not configured", which is
  what the page treats as absent.
- `GET /api/logo?url=…` → Google's favicon service, and only that host and path
  (anything else is a 403). It exists because a browser's cross-origin fetch of
  that service is refused — measured 2026-12-06, the first roam from a browser
  logged `…/s2/favicons… blocked by CORS policy` — so a brand logo in the inset
  legend would be a broken image on every page. The shell could fetch it itself;
  a page cannot. Sixty reads a minute per caller, and past that a 429 with
  `Retry-After`: a favicon is not worth an unbounded loop.
- `GET /room/status` → who is in the hosted room before joining it
  (`{room, players, route, tick}`, no resume token). The socket itself is
  `GET /room`, below.
- `GET /health` → a probe's JSON: traffic and room flags, and `stats` as
  `{file, players, opened, openedAt, openedForMs, openedFor}`. `opened` is
  `false` (with the age fields null) until the lazy record is first used (a page
  view, the leaderboard or `/stats`); `openedForMs` is how long ago that was and
  `openedFor` is the same rounded for a log line (`42s`, `3m 10s`); `stats` is
  `false` when the host keeps no record.
- `GET /leaderboard` → a plain page of who played, for how long, and what they
  scored; `?by=time|points|best|laps|map` picks the ordering. A row that played
  a resized round shows its last map size, and who corrected it when a resize
  was taken back. `GET /leaderboard.json` is the same rows (including
  `mapRadiusM` and `mapFix`) for anything that would rather draw its own, and
  `GET /stats` is this browser's own row by cookie.

Environment: `PORT` (8090), `HOST` (127.0.0.1), `DRIVE_DIST`, `AZ511_API_KEY`,
`DRIVE_TRAFFIC_API`, `DRIVE_ROOM_URL`, `DRIVE_ROOM` (default on; `0` turns the
hosted room off), `DRIVE_STATS` (default on; `0` keeps no record at all),
`DRIVE_STATS_FILE` (default `host/data/stats.json`), `DRIVE_LOG` (default on;
`0` mutes the per-request line), `DRIVE_BOTS` (default on; `0` leaves a solo
street without opponents), `DRIVE_BOT_LEVEL` (`rookie`, `pro` — the default —
or `ace`) and `DRIVE_MAP_RADIUS_MI` (the default map: five miles either side of
the street, clamped to 1–20; the settings sheet's **Map size** row sets it — at
once for solo, and a room's first player (its host) may resize a live room on
the wire, which the room clamps the same way), and `DRIVE_MATCH_MINUTES` (a round lasts five
minutes unless this says otherwise; the room clamps it to 1–60, which is what a
  private host testing a rotation, or a short evening, wants), and
  `DRIVE_VICTORY_HOVER_MS` (how long a dragged round result must hover the
  scoreboard before its ring shows: 150 ms by default, clamped to 0–5000).

Every response carries `X-Content-Type-Options: nosniff`, `X-Frame-Options:
DENY` with `frame-ancestors 'none'`, a `Referrer-Policy`, and a
`Permissions-Policy` that keeps the microphone and the location (the battle
assistant and "roam here" need them) and refuses the camera and payments. HSTS
is sent only when the request arrived over TLS — Caddy's `X-Forwarded-Proto` is
what tells this process so — because a rule cached for plain http would pin a
scheme this host does not serve. The CSP is deliberately only those two
directives: a `script-src` for MapLibre, its `blob:` workers, the WASM runtime
and the map CDNs is a policy that needs its own measurement, and a wrong one is
a blank page.

Each request writes one JSON line to stdout (`event`, `time`, `method`, `path`,
`status`, `ms`, `ip`), which systemd keeps in the journal: `journalctl -u drive
-f` follows it live. The query string is never logged, because AZ 511 takes its
key as a query parameter and an external traffic proxy may too; the cookie is
never logged either. A request that cannot be parsed is a `client-error` line
and a 400, and an exception that reaches the loop is an `uncaught` line with its
stack before the process exits for systemd to restart.

`npm test` in `host/` runs the AZ 511 shaping, room-physics, boss-street and
WebSocket tests (`node --test`, no dependencies; the room cases open a loopback
socket).

For the contract itself, `node scripts/smoke-host.mjs` starts the built host on
`127.0.0.1:8095` with no key and runs the same questions CI's smoke step does
(`PORT` overrides the port). It needs a build in `drive/dist` first.

`node scripts/hill-check.mjs` drives the BUILT page up Russian Hill with **W**
held and fails unless the HUD reports the car airborne. It is the check that
catches what a unit test cannot: the map's terrain data repeats a height for
several frames and then jumps, so a crest can be invisible frame to frame. CI
runs it beside the close-up model check, on the same build.

`node scripts/hud-text-check.mjs` drives a saved S-shaped street (a stub in the
roam store, out in the desert where no extrusion can block it) and reads the
HUD's own DOM: the chain chip must reach ×2 inside the first bend, then climb
after the second one with the chain never lapsing between them, the Drifting
chip must be on screen, it must stay up half a second after the slide ends, and
it must be gone again once the car is stopped. The corners are clocked at 60 Hz
rather than left to a software renderer, because the question is the HUD's
arithmetic, not its paint time. It serves the DEV page on `127.0.0.1:4304`, so
it needs no build first.

`node scripts/round-check.mjs` joins the BUILT page to a real `RoomHub` — a real
websocket, the real match clock and the real stats write — then moves the
room's own tick to the last of its round, exactly the way
`host/test/room.test.mjs` does. The next tick ends the round, writes the seat
and its points down, and publishes the result; the script reads the victory
card's own-result line and the host's `/leaderboard.json`, so the round-over
card, the end-of-round record and the board refresh it triggers are one check.
It needs a build in `drive/dist` and Playwright with Chromium, and takes a free
port of its own. `--minutes 1` (1–60) gives the room that round and waits for
the real bell instead of jumping the tick — the honest end-to-end run, and a
slow one, because the host's timer is wall-clock.

The room's numbers are locked separately: `node scripts/check-room-rules.mjs`
compares `host/room.mjs` with `host/room-rules.lock.json`, the 103 constants it
shares with the desktop room. The boss boxes are data rather than a number, so
the same check also asserts that `host/boss-streets.json` still exists, lists
only foes the room can raise, has no inverted or overlapping box, and is still
the file the room reads. Those box rules live in `scripts/boss-streets-rule.mjs`,
the same validator TheDorey's `frontend/scripts/check-room-parity.mjs` runs, so
the public guard and the two-room comparison cannot disagree about what a valid
box is. CI runs the guard before the build, so a room that drifted from the
desktop's cannot ship a different fight.

### Traffic (AZ 511) is built in, when a key is set

With `AZ511_API_KEY` in the environment the host reads Arizona DOT's API
itself and serves the four reads the page asks for — `/api/az511/status`,
`/events`, `/signs`, `/alerts` — shaping each row the way the desktop shell
does (`az511.mjs` is a literal port of `src-tauri/src/az511.rs`: the same
phrases count as a whole-road closure, a stamp is seconds → milliseconds, an
event with no coordinate is dropped rather than pinned at 0,0). The key is a
**query parameter** in that API, which is exactly why the browser must not
hold it; here it never leaves the server, and no error message can print the
address it lives in.

Ten calls a minute is the allowance, so each feed is cached five minutes. A
refusal answers a non-2xx with `{error: "…"}`, in the page's own shape.

With no key the status route still answers `{configured: false, note: "…"}` and
the page says the feed is not configured — which is true, and it never
pretends the roads are clear.

### A room is built in, unless you point at another

`room.mjs` is a free-for-all **literal port of the desktop shell's
`multiplayer.rs`**: the same speed integration (20 / -42 / -7 mph per second, a
120 mph driving ceiling and 180 flying), the same arcade steering (3.2/s on,
6/s centring, 58°/s of yaw easing with speed, a smoothstep slip ramp to 20°,
and a tyre curve that flattens the scrub past full lock), the same kicker (a
5 m hop in 0.6 s, from `2h/t` and `2h/t²`), the same checkpoint laps (+3) and
paintballs (60 m/s at 3°, 34 damage, a wreck worth 5,
respawn after 3 s), and the same 15 s grace window that makes a reload a resume
rather than a second car. It speaks the wire the page already does —
`{kind:'join', name, resumeToken, route, mode}`, an input every 33 ms carrying
`seq` (and `wall`, below), and `{kind:'hello', playerId, resumeToken, world}`
then a `snapshot` every 50 ms — so the hosted page and the shell's room are one
page.

The route travels ONCE, in that `hello`. It is up to 400 points and is fixed
once the room has one, so repeating it in every snapshot made it 75% of a
24-player body and 97% of a solo one: measured 2026-12-06, 21 KB per player per
50 ms and ~3.4 Mbit/s of egress each, for a street that never moved. A tick now
carries `route` only on the tick where the room adopts a street, and a page reads
an absent `route` as unchanged.

The one thing a room cannot see is a building: it has a route and a tick, not
map data. So the PAGE tests the extrusions it already draws and sends `wall` in
the input frame when the next step would enter a footprint. The room's answer is
to hold the car — 0 mph, position unchanged — and to let the wheel turn it on the
spot (`WALL_TURN_DEG_PER_SEC`), because the room's own yaw is priced by speed and
a car stopped nose-on could otherwise never leave the corner it refused to
enter. A page still cannot move a car, only refuse to move one, so the room
remains the authority. The desktop shell's Rust room reads the field as absent
(serde ignores it), so that room still drives through buildings until it holds
the same veto.

### The kicker, and why a plane leans

A car can hop: **J**, the chip, or **B** on a pad, at 18 mph or more. The hop is
priced the way a platformer's jump is — pick the height and the time to the
apex, then solve for the launch and the gravity — so 5 m in 0.6 s is
`v₀ = 2h/t = 16.7 m/s` and `g = 2h/t² = 27.8 m/s²`. That gravity is nearly
three times earth's on purpose: at 9.8 the car is back on the road before a
driver can read the arc. The step integrates the trapezoid rather than the
launch value alone, which is exact for a parabola; the plain step overshot the
apex by `g·t·dt/2` (5.4 m for a 5 m hop). The room owns the hop — it is where
the hits are decided — so every page sees the same car leave the road and land,
and `altitude` was already in the row for fliers. A car's altitude is never
more than the hop's own height: one that arrives from the air starts on the
road. There is no ramp mesh; the kicker is the control, not a prop.

The slip ramp is a smoothstep rather than a straight line, and past full lock
the scrub follows a tyre friction curve — an extremum, then an asymptote at 72%
of the peak — in the shape Unity's `WheelCollider` and Bullet's
`btRaycastVehicle` use: an extra degree of slide buys less drag than the first
one did, but no slide is free.

A flier's bank is the coordinated-turn relation, not a tuned number: the room
reads `tan(bank) = v·ω/g` off the yaw it actually applied this tick and the
airspeed, and stops at 26° because a 68° bank drawn on a two-pixel aeroplane
reads as a roll. A taxiing plane barely leans; any full-lock turn at speed sits
on the ceiling.

### One street at a time: five minutes, then a winner

A host runs ONE map at a time, so the match is the unit of play. A round is
**five minutes of room ticks** (`MATCH_MS`), started by the first car on a
street: whoever is seated second lands in the round already under way and its
remaining minutes. The clock belongs to the room, not to a tab — every snapshot
carries `match: {round, state, remainingMs, winner}` — so two pages read the same
second, and a page that slept through a minute comes back to the right clock.

At the bell the room names its best score and holds it on the board for a 20 s
break, then **clears the street** and waits. The next route offered is the next
map. Every page in the room was handed the same street by `hello`, so a page
offers a street from its **saved list** instead — the first one that is not the
street on screen (`nextRoomStreet`) — and only falls back to the street it is
driving when it has nothing else. That is what makes the rotation rotate: a room
of regulars plays a different street each round instead of re-offering the one
it just finished, and a newcomer's corner still wins if they get there first,
because the room takes the first route it is handed. One offer per round, and
only while the room says `awaiting-map`. Every car is seated on the new grid and
the scores start again at zero. `/room/status` carries the same `match` row, so
the lobby can say "Round 3 · 2:14 left" before anyone joins.

Between rounds the page holds a **victory screen** over the street: the round's
final standings, best first, using the room's own rule — points, then laps, then
seat order — so its top row is the winner the room named. It stands for the 20 s
the winner holds the board and stays through `awaiting-map`, naming the street
that is coming, then clears itself the moment the next round goes live.

Points earned in a round reach a player's record **before** the board is cleared
(`RoomHub.tick` flushes on the live → ended edge): five minutes is five minutes
of somebody's evening, and a leaderboard that only counted the last round would
be a lie. Nothing chooses the next street but a player — a public host has no
catalogue of maps — so the rotation is "whatever street someone brings", and the
variety comes from the streets each page already read on other corners.

### What a room costs

Measured 2026-12-06 with a full 24-car room on a 400-point route, everyone on the
throttle and firing; `host/test/cost.test.mjs` keeps the budgets:

| | |
| --- | --- |
| a tick | ~0.05 ms of CPU — a rounding error against the 50 ms budget |
| the process | ~52 MB RSS, ~5 MB heap |
| a snapshot | ~6 KB, from ~21 KB while the route rode every tick |
| egress | ~1 Mbit/s per client, ~23 Mbit/s for a full room |

So CPU is not what a deployment buys: one shared room of at most 24 players uses
a fraction of a percent of one core, and Node is single-threaded whichever plan
you pick. **Size by data transfer, not vCPU** — that is the only scarce
resource here, and `DRIVE_ROOM_URL` is the only way to run a second room.

### A common foe, now and then

Players fight each other, and sometimes they face the same thing. Which thing is
the **street's own**: a Phoenix street raises its fire bird (`phoenix`), a Tokyo
street raises Godzilla (`godzilla`) and a New York street raises King Kong
(`kong`) — read off the route's first point by `bossOfRoute`, because a room is
handed a route and no city name. The boxes live in `host/boss-streets.json`, the
one list both rooms read; anywhere else keeps the fire bird.

After 20 s of ashes the monster rises out of the road the room is racing on. A
kaiju or an ape patrols it at 18 m/s and spits a five-ball fan down the street
every 3 s. The fire bird does not patrol: it climbs out of the tarmac to about
24 m, circles the nearest car to pick a victim — head sweeping across the
street, its ring kept inside paintball range — then swoops down to 5–9 m in a
strafing line and empties a twelve-ball payload aimed at the car under it.
Every pass is its own: the height it hunts at, the shoulder it comes in over and
how long it looks around all come from a seed drawn at each rising, so it
cannot be learned like a timetable. Each ball does 20 damage, and — the reason
the foe exists — **one point off the score of every car it paints**. Put 900
damage into it between you and it comes apart, and it is ashes for the next
20 s before it rises again. Shooting it — or the lake's battleship — pays NO
points: an antagonist is a thing to survive, not a score to farm. Only what it
lands on you counts, and that is a point a hit.

It travels as one extra row in `players` (`id: 'phoenix' | 'godzilla' | 'kong'`,
mode `fly`, a lat/lon, a heading and an altitude, health as a percentage) — that
is the whole wire contract, and it is why the hunt needs no renderer change: the
page already places the model at the row's height. It is not in `room.players`,
takes no input, cannot be joined, and never appears in `/room/status`: the lobby
lists people. Its balls are ordinary room balls with the monster's `shooter` id,
so they are drawn, stepped and broken by the same code as anyone else's, and a
car's ball that reaches its 12 m body — at its height, not just its shadow —
breaks on it.
A room with no street, or with nobody in it, keeps its ashes cold.

The page draws each city's monster as its own model
(`drive/src/app/components/drive/boss-model.ts`): the bird's two wings beat from
the shoulder at 24 m across, Godzilla stands 30 m tall with its feet on the road
and its arms swinging, King Kong 26 m with its arms nearly to the tarmac. The
model's size and the room's 12 m hit radius are chosen together, so the
silhouette and the hit box agree. The foe is taken out of the player count and
given its own boss bar across the stage — a solo room reads "1 player" — and the
rising and the falling are announced in the page's own note line, named for the
monster the street raised. A page that does not know the id still draws the row
as a flier, which is why the row is the wire and the monster is the drawing.

### The lake's guns

A Tempe street has a second antagonist, and this one does not move: the
**USS Arizona**, at anchor in the middle of Tempe Town Lake (33.4332, -111.9355,
heading 275°). The page draws her as a landmark — a 185 m battleship built from
rings and boxes like every other model here — and the room puts her four triple
turrets on that hull, because the two must agree about where she is.

She is awake on any street whose route comes within 1.5 km of the berth
(`arizonaForRoute`), which is every road round the lake. Each turret takes a
victim of its own — the nearest car in reach that no other turret has claimed —
swings at 30°/s, and fires when it bears, one shell a turret every 3 s. Her main
battery reaches **650 m**, and her guns have a 45 m dead zone under them because
a 14 m barbette cannot depress onto its own bow wave. A shell is an ordinary
room ball with `shooter: 'arizona'`, so the page draws it with the same code as
any other paint: it flies the arc the room solved — led for the car's speed and
course, which at 300 m is tens of metres ahead of the shadow — hits harder than
the bird (28 damage), and **takes a point** off whoever it paints. Paint on her, meanwhile, is
absorbed — no splat, no damage, no counter. She cannot be sunk, and neither she
nor the bird pays a point for being shot: an antagonist is something to survive,
not a score to farm (`foeWrecks` still counts the kill for the leaderboard).

She is also the one thing on the page that is not still: a 2.4° swing on her
cable over 52 s and 0.9° of heel over 34 s, both from `ussArizonaMotion`, because
the two periods must not agree or the ship pulses. She sits 2 m below her
designed waterline so the boot-topping is in the water, and a plaque names her
when the camera is over the lake (1.6 km), which is the only warning a driver
gets that the grey shape out there has her guns in play.

### The water, and its hour

The basemap's own water is painted rather than tinted: the page draws eight
ripple phases (`waterPatternImage`) onto the style's `water` layer and cycles
them through `waterPhase`, and the shore gets a wash, a breaker and a foam line
clipped to the water polygons the basemap already knows (`shoreLineLayers`). All
four read the hour — a night wash is dimmer, the foam goes pale instead of
bright — because the same ripple keeps a daytime sun over a night lake.

That hour is the page's own: the hour this box was last left at, with nothing
separate for the sea. The world map has a `toggleSeaNight` switch because that
page has no hour of its own; here a second switch would be a second answer to
the same question, and a driver who set the sky to Midnight and the water to
noon would be reading two clocks at once.

### The police

A room also has **police**, and they are the room's own bodies rather than a
page decoration: the score they take belongs to the room, so the cruisers that
take it live where the score does. Two post behind the grid when a street
starts, and a driver who holds more than the city limit (40 mph here — the room
has no road class) for a second gets a cruiser dispatched behind them, up to
four. A cruiser chases at 120 mph, fires a 92 m/s round from inside 38 m, and
every hit costs **one point** and 12 paint. Paint on a cruiser is absorbed: no
splat and no point for the shooter, which keeps a police car from becoming a
score farm.

The page draws a dedicated cruiser model — the saloon body in black-and-white
livery with a steel push bar and spotlight, under the same strobing roof bar — so
a police car is no longer a tinted saloon. The page-side patrol still exists in
solo: it posts cruisers, chases a speeder, fires a visible tracer from inside
34 m, and every hit takes a point. Solo has no room score, so its score is one
point per 100 m driven, and the police are what take those points back. Paint on
a solo cruiser is absorbed just as it is in the room.

### The roof turret

Every car carries an omnidirectional paintball launcher on its roof, and the
room turns it, not the page. The gun has its own bearing (`turret` on the row,
sent only while it is off the nose — a barrel on the heading repeats `bearing`
and the tick has a byte budget) and accepts an `aim` in the input frame: a free
look turns the barrel, so a car beside you can be painted without turning the
wheel. `auto` hands it to the room's radar, which scans 140 m, holds one
contact (kept while it stays valid, reacquired when it wrecks, leaves or rises
out of the gun's height band), slews the barrel at 240°/s and fires when that
contact is inside the ball's 38 m reach and an arc can be solved to its height.
`prefer` chooses what the radar takes when several contacts are on the scope:
the nearest one, or `foe` — the street's own monster, whenever it is up. The
turret has three modes — nearest car, the phoenix, manual — cycled by **T**, by
the chip in the HUD, or by **Y** on a gamepad; manual points the barrel where
the driver is looking. A shot from either trigger — the page's Space or the
radar's own — leaves along the barrel, so the ball goes where the gun points and
not where the wheels are pointed.

The room does not shoot at where a contact IS; it shoots at where it will be.
Every ball inherits the velocity of the mount that fired it — a car's speed and
slip, a flier's climb, a walker's stride, the bird's dive — and each shot is
solved numerically against that velocity and the target's. A crossing car is
led by its own speed, a fast shooter cancels its own motion instead of throwing
the shot down the road, and the barrel tracks the predicted intercept rather
than the current shadow. A solved ball carries the reach and lifetime its flight
actually needs, so a long lead is not cut short by the car's 38 m budget. A car that never aims its turret keeps the old
forward gun, which is what every page built before the turret sends.

The ball itself is a drawn sphere, not a dot: 320 triangles with its shading
baked into vertex colour — a crown at full strength, a darker underside and the
mould seam round its middle — so it reads as a ball in the air while every pixel
of it still wears the shooter's exact hue. It is drawn fourteen pixels wide with
a near-white halo, and each ball carries a tail of its own last positions shrunk
with age, so a shot stays followable for its whole flight instead of blinking
out.

The windshield cluster carries speed, heading, the barrel's bearing, the
AUTO/MANUAL state and a scope: the contacts in the car's own frame, the lock
ringed, the street's foe in its own colour, and the car as a nose-up wedge at
the centre. It is drawn from the snapshot — the lock is the id the ROOM is
holding — so the picture cannot disagree with the gun.

Below the scope the **battle assistant** writes the scope's three nearest
contacts in words: type, clock position, absolute bearing, elevation and range,
with the room's locked contact first. Room police are contacts too, typed
**POLICE**, and a cruiser closing inside 90 m at more than 5 mph gets its own
"Police closing" warning. Paint and points sit on its title line, and a warning
line turns blue for a new lock, amber for paint, police or traffic, red for
incoming fire and green for a hit. The same briefing is published to a live
region for a screen reader, because the glass itself is decorative.

### Talking to the battle

In a room the page answers questions about the fight by voice. Press **V** (or
**🎙 Voice** beside Stop) and ask "how much paint have I got", "who's winning",
"who's near me", "who hit me", "is the monster up" or "players". The answer is
arithmetic over the room's own snapshot — paint, points, positions and splats —
so it cannot disagree with the scoreboard, and it costs no model turn.

It also gives **directions to a place on the loaded street**. Ask "directions to
the nearest hospital", "where is the closest pharmacy", "take me to a coffee
shop" or by name, "directions to Mercy Hospital". The assistant matches the
loaded OpenStreetMap places by kind and by name, picks the nearest, and answers
with the turn from the nose (left, right, straight or around), the clock
position and the distance. It points at the place; it does not invent a
routing graph or a list of turns.

Speech stays on the user's machine. A browser records a six-second clip and
transcribes it with Whisper running in the page (`@huggingface/transformers`,
WASM; the host sends `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` so it runs threaded). The first
question downloads about 40 MB of model into the browser's cache; the audio is
never uploaded. The answer is spoken by an on-device OS voice — `speechSynthesis`
restricted to `localService` voices where one exists. The desktop app uses the
shell's own whisper install and TTS instead, and a battle question said to the
global "Hey Dorey" assistant is routed into the page.

The assistant speaks unprompted as well, and every line is derived from the
room's own snapshot or the page's own map, never guessed: a new radar lock
("Phoenix, monster, ten o'clock, twelve degrees up, eighty metres"); a ball
whose closest approach will pass through the car ("Incoming — three o'clock,
thirty metres out"); a slower car closing in the nose cone ("Traffic ahead")
with a brake-or-steer cue; a room police cruiser closing in the mirror; the USS
Arizona as a **SHIP** contact inside her 650 m gun range; a building or traffic
collision, with the brake and reverse
controls named; paint falling
to the last hit's worth; the monster rising or falling; and encouragement when
a splat or the foe's health bar credits the driver with a hit. The same warnings
appear on the glass even when the voice is muted. **🔇** mutes the speech, and
the choice survives a reload. On the hosted page **👂 Wake** opens a hands-free loop: an
energy VAD cuts utterances out of the microphone stream and the same in-page
Whisper hears them, but nothing is answered unless "Hey Dorey" was said (or a
follow-up came within twenty seconds). It is off by default and stops when the
tab is hidden.

Joining a room starts that download in the background
(`BattleVoiceService.warm()`), with the percentage on the radio panel, so the
first press is not the one paying for it.

Measured 2026-12-07 in Chromium on one machine, with a synthetic microphone and
a seeded room: the first spoken question took **20.5 s** end to end, including
the model download; once cached it took **9.4 s**, of which **6 s** is the fixed
recording, so the model itself accounts for about 3.4 s. The model export is
`Xenova/whisper-tiny.en`, not the `onnx-community` one: ORT-web rejects that
export's decoder graph ("Subgraph output (logits) is an outer scope value being
returned directly"), and its q8 weights trip a separate Transformers.js v4 bug.

### Recording a drive, on the user's machine

**⏺ Record** beside Stop captures the map's own canvas
(`canvas.captureStream(30)` → `MediaRecorder`) and saves the take as a file the
browser downloads. Nothing is uploaded and there is no second renderer: it is the
picture on screen, taken by the page's own encoder. The cap is one match — five
minutes — because a longer clip is more blob than a tab should hold, and the take
stops itself at the cap. The saved name follows the container the recorder
actually chose, so an `.mp4` is never announced as a `.webm` — and a take the
browser encoded nothing for (a canvas it will not capture, which is what a
software-rendered WebGL surface does) says "nothing was recorded" instead of
naming a file that was never written.

**MP4 first, and H.264 in it.** The recorder asks for `video/mp4;codecs=avc1`
before any WebM type, because H.264 in an MP4 is the file that opens in
QuickTime, an editor and a phone's gallery. Measured 2026-12-07 in Chromium 153,
three 2.2 s 640×360 takes of the same canvas, read back with `ffprobe`:

| asked for | got | size | duration |
| --- | --- | --- | --- |
| `video/mp4;codecs=avc1.42E01E` | h264 in mp4 | 83 KB | 2.209 s |
| `video/webm;codecs=vp9` | vp9 in webm | 206 KB | none reported |
| `video/mp4` | **vp9 in mp4** | 217 KB | 2.215 s |

That last row is the trap: Chrome reads a bare `video/mp4` as "an MP4, any codec
you like" and writes VP9 into one — the `.mp4` an editor refuses, which is the
exact problem MP4 was chosen to avoid. So bare `video/mp4` is the **last** entry,
where only the browser that records no WebM at all (Safari, which answers it with
H.264) can land on it.

**Not ffmpeg.wasm, on purpose.** ffmpeg cannot capture; it encodes a file it is
handed, so a recording built on it would still need `captureStream` and then a
wasm transcode of a five-minute 1080p clip. Its WebAssembly build also ships no
H.264 encoder, so "remux the WebM to MP4" with it is a full re-encode of the
whole clip in a worker, for a format the browser will hand over directly — as
measured above, and smaller. There is no converter left to want here.

### Who played, and for how long

The room is the only authority, and that is the anti-cheat story: a page sends
five buttons and a sequence number, never a position, a speed, a health value or
a score. `applyInput` reads exactly those six fields and drops everything else,
so a join carrying `score: 9999` is simply not read (`host/test/integrity.test.mjs`
holds that line, and a held trigger still pays one ball per 450 ms cooldown
however many messages arrive). A socket may push 120 messages a second — four
times the page's own pace — and is closed with 1008 beyond that, because the tick
is the only thing here that a flood can starve.

A player's time is measured by the same room, and needs an identity: a 128-bit
random key the host issues in an `HttpOnly` cookie, sent back automatically on
the websocket handshake because the socket is same-origin. The page never sees
it, and it is never broadcast — snapshots and `/room/status` carry no key and no
resume token. Time is credited to the last **contact**, so a laptop that sleeps
mid-race does not bank its 15-second grace window, and a reload inside that
window resumes the same session rather than starting a second one.

What is stored is keyed by a SHA-256 prefix of that key, never the key itself,
so reading `stats.json` does not hand anyone a working identity:

| field | meaning |
| --- | --- |
| `playedMs`, `sessions` | time in the room, and how many visits added up to it |
| `points`, `bestScore` | points earned in total, and the best single room |
| `laps`, `hits`, `wrecks`, `shots` | the room's own counters |
| `foeWrecks` | kills on the room's monster, apart from car wrecks (the 🔥 column) |

Reports are deltas, which is what makes the bookkeeping idempotent: a `leave`
message followed by the socket closing, an eviction fifteen seconds after a
disconnect and a shutdown that flushes a live car all add up once instead of
three times. Writes are debounced and atomic (temp file, then rename), and
`SIGTERM` writes the room out before the process leaves — so `docker compose up`
does not quietly forget who was driving.

It is **not authentication**. A cookie is client-controlled, so a determined
visitor can mint a fresh key and appear as a stranger with a clean record; that
is sybil resistance and it needs accounts or invites, which is a different
program. What the identity does buy is that nobody can act as a player whose key
they do not hold, and that two people called `Sam` are two rows. Cookie-less
browsers still drive; they just have no row to come back to.

`websocket.mjs` is the RFC 6455 server half, written out because this host has
no dependencies: masked client frames, the 16- and 64-bit length escapes,
fragmentation, ping/pong, a close echo and a 1 MiB cap per message (a 400-point
route is ~16 KB, so the cap is a fault guard rather than a limit anyone meets).

- `GET /room` (websocket) is the room; `GET /room/status` is the lobby's plain
  read, sorted by name.
- The URL in `/config.js` is built **per request** from the `Host` header and
  `x-forwarded-proto`, because the page's client asks `/status` on the same
  origin it was served from: `ws://…/room` locally, `wss://…/room` behind TLS.
  This process speaks http, so terminate TLS in front of it and forward the
  scheme.
- `DRIVE_ROOM_URL` names an external room and this host starts none (two rooms
  on one page is a lobby that reads one and joins the other); `DRIVE_ROOM=0`
  switches the hosted room off.
- The room is not persisted: a restart is an empty room, exactly as the
  shell's is. A player's record is, below.

### Docker

```bash
docker build -t drive .
docker run --rm -p 8090:8090 -e AZ511_API_KEY=… drive
```

The image is two stages: `drive/` is built, then copied into a slim image with
`host/` only. Without the key, omit `-e`.

Build the image yourself with the command above, or publish it to your own registry.

### Two containers on a small VM

`docker-compose.yml` and `Caddyfile` are the smallest deploy that is honest
about TLS: the host publishes no port at all, Caddy owns 80/443, obtains the
certificate and forwards the websocket with `X-Forwarded-Proto` set — which is
what makes `/config.js` hand the page `wss://` instead of a scheme the browser
will refuse.

```bash
cp .env.example .env       # set SITE_ADDRESS to your domain
SITE_ADDRESS=drive.example.com docker compose up -d --build
```

Open only 80 and 443 in the instance's firewall; nothing needs 8090. `docker
compose up -d` without `--build` reuses the image already on the box, which is
the way to avoid an Angular build on a 512 MB–1 GB instance — build it in CI or
somewhere roomier and pull it first.

### Deploying it to a box of your own

`node deploy.mjs` builds the page here, ships `host/`, the build and `deploy/`
over ssh, installs the unit, restarts it, and only reports success after it has
checked the deployed host against its own contract: `/health`, `/config.js`, the
lobby, the page and its worker, a 404, and the malformed request line that once
killed the process. Nothing is built on the box, which is the point on a
512 MB–1 GB instance.

```bash
SITE_ADDRESS=drive.example.com node deploy.mjs
```

The defaults are the Lightsail box this was written on (`DEPLOY_HOST`, default
`203.0.113.20`; `DEPLOY_USER=admin`; the Lightsail key in `~/.ssh`), and
`DEPLOY_KEY`, `DEPLOY_PORT` and `DEPLOY_ROOT` override them. `SKIP_BUILD=1`
ships the build already in `drive/dist`, and `DEPLOY_DRY=1` prints every command
and runs none. A fresh Debian-ish box needs only `ssh`, `curl`, `tar`, `xz` and
passwordless sudo: Node is installed there from the official tarball, with its
published checksum, when it is missing.

With `SITE_ADDRESS` naming a host that resolves to the box, Caddy is installed
and given a certificate over HTTP-01 on :80, and the node host moves to
`127.0.0.1:8090` behind it — which is what makes `/config.js` hand the page
`wss://` instead of a scheme a browser refuses on an https page. `www.` of that
name joins the certificate and redirects to it whenever it resolves to the same
box, because a certificate for the apex alone leaves `https://www.…` refusing
to connect while `http://www.…` still answers. Without `SITE_ADDRESS` the host
binds `0.0.0.0:80` and serves plain http, and Caddy is stopped so it can. Either
way the instance's firewall must allow 80; allow 443 too, or nobody can reach
the certificate.

`/etc/drive/drive.env` holds `HOST` and `PORT` — the two lines the script owns
and leaves alone on every later deploy — and is where a key turns the traffic
feed on. The deploy can carry it, which is one command instead of three:

```bash
AZ511_API_KEY=… node deploy.mjs      # written 0600, never printed, never in a URL
```

It ends up in `/etc/drive/drive.env`, so editing that file directly works too:

```bash
echo 'AZ511_API_KEY=…' | sudo tee -a /etc/drive/drive.env
sudo systemctl restart drive
```

Either way the deployed check asks `/api/az511/status` for `configured: true`,
reads the feed once, says so loudly if AZ 511 refuses the key, and fails the
deploy if the key ever appears in a response.

### The Windows installer, and the feed it updates from

A deploy also publishes `/downloads/` on the same origin: the newest Tauri NSIS
build as `thedorey-desktop-x64-setup.exe` (what the About page links to), the
signed updater artifact with its `.sig` beside it (the installer itself from
Tauri 2.10 on, a `.nsis.zip` from older builds), and `latest.json` — the feed
`tauri-plugin-updater` polls, `{version, notes, pub_date, platforms:
{"windows-x86_64": {signature, url}}}`. The directory is shared with the
frontend deploy, which publishes the Linux `.deb` there, so a deploy drops only
its own artifacts: a previous version's Windows installers go when this deploy
ships replacements, and nothing else is touched. Both directions matter — the
whole directory was once replaced, and the Linux download 404'd until the next
frontend deploy put it back. To keep the feed honest as well, a deploy that
brings no installer leaves the old artifacts and the old feed together, rather
than deleting an archive the live feed still names.

The feed's signature is the one the build made, never one made here: only the
private key matching the app's compiled-in pubkey can sign an update, and a
deploy holds no key. A build without `TAURI_SIGNING_PRIVATE_KEY` leaves no
`.nsis.zip`, and then no `latest.json` is written at all — a feed with no
signature is a 401 on every install, while a missing feed is an app that says it
is up to date. `SITE_ADDRESS` is what the url is built from, so a deploy without
it stages the archive and writes no feed.

Two scripts keep the version, the installer and the feed from drifting apart:

```bash
node scripts/release-desktop.mjs --sync-version  # 0.2.<git build count>, then build
node scripts/release-desktop.mjs                 # sign the newest .nsis.zip, then verify it
node scripts/verify-updater-feed.mjs             # the live feed, as the app checks it
```

`--sync-version` runs the tree's own `scripts/sync-app-version.sh` rather than
taking a number: the version is `0.2.<git rev-list --count HEAD>`, the same one
the installer and the deb are stamped with. The signing script refuses an
archive whose filename is not the version in `tauri.conf.json`, or one with no
matching `-setup.exe` beside it — the pair a deploy publishes. The verifier runs the updater's own check (Ed25519 over a
BLAKE2b-512 prehash, plus the trusted comment), so `RESULT PASS` means an
installed app accepts that feed; `--archive <path>` checks a build that is not
deployed yet. A nightly GitHub Actions workflow
(`.github/workflows/updater-feed.yml`, 05:17 UTC) asks the same question of the
live origin, so a feed that breaks between deploys — a replaced box, a directory
cleaned out by hand — is found before an installed app reports a signature
error.

**The pubkey is compiled in, so rotating it is a one-way door.** 0.2.883 shipped
a new key (`frontend/src-tauri/tauri.conf.json`); an installed 0.2.882 or older
still holds the old one and answers the 0.2.883 feed with a signature error
rather than an update, so those installs have to fetch the installer from the
site once. Every install from 0.2.883 on updates in place again. Measured
2026-12-13: the served archive verifies against the compiled-in pubkey as a
minisign `ED` signature over a BLAKE2b-512 prehash, both its file signature and
its global signature, and the feed's `signature` is the build's own `.sig` file
byte for byte.

## Serving traffic from your own proxy instead

Traffic is built in when `AZ511_API_KEY` is set. An organisation that already
runs a proxy, or serves a shaped feed from somewhere else, sets
`DRIVE_TRAFFIC_API` and the page reads THAT base instead; it must answer four
routes:

```
GET {DRIVE_TRAFFIC_API}/status  → {configured, source, note}
GET {DRIVE_TRAFFIC_API}/events  → Az511TrafficEvent[]
GET {DRIVE_TRAFFIC_API}/signs   → Az511MessageSign[]
GET {DRIVE_TRAFFIC_API}/alerts  → Az511Alert[]
```

A refusal may answer a non-2xx with `{error: "…"}`, and that sentence is what
the page shows — never a bare "failed". With neither a key nor a base the drive
says the feed is not configured, which is true; the shapes are in
`drive/src/app/models/az511.model.ts`.

**And a room is this host's own unless you point at another.** `DRIVE_ROOM_URL`
names a `wss://` room that speaks the protocol above and this host then starts
none; `DRIVE_ROOM=0` turns the hosted one off. With neither, the page is told
its host did not configure a room and says so — an empty
`__THEDOREY_DRIVE_ROOM__` means it never guesses `ws://<its own origin>:8782`,
because that fallback is right for the desktop shell and a refused connection
on every visit for a static host.

## What it fetches itself, and why that is allowed

Overpass (OpenStreetMap road geometry), Open-Meteo (weather), OpenFreeMap
(vector tiles and style), AWS Open Data terrain, Natural Earth, Mapillary's
graph API (with the visitor's own token, saved in this browser) and Google's
avatar CDN all answer a browser directly with permissive CORS — no proxy, no
key of ours.

**Streets are saved twice, so a first press is not a minute on a public
service.** This browser's own reads are in `localStorage`; the named cities the
page offers are PREBUILT into `host/prebuilt-roads.json` and served read-only at
`/api/roads?lat=&lon=`, so a fresh browser, a phone or a kiosk drives a preset corner
without waiting for Overpass. The file is the page's own shape, built by the
page itself:

```bash
node scripts/prebuild-roads.mjs                      # every named city
node scripts/prebuild-roads.mjs --cities Phoenix,Tokyo
```

A served street is stamped current, so pressing a prebuilt city drives it and
no longer asks Overpass at all — keeping the store current is what the script is
for, and “Read this street again” still asks the map on demand. Re-run the script whenever you want fresher maps and redeploy.

Two smaller answers to the same wait: a **typed corner is read quietly** 1.2 s
after typing stops (`roamHere`'s own page-side store, no button, no spinner), and
the setup panel says what the next press costs BEFORE it starts — “a saved street
answers this corner” or “OpenStreetMap can take a minute or two”. A typed point
that is already fresh costs no request. A city the
service cannot answer is left out of the store and the corner waits for Overpass
exactly as before; the host's rows and this browser's are merged by corner, the
newer copy winning. Nothing writes the store but that script — an unauthenticated
write would let one visitor pick every other visitor's street.
`DRIVE_ROADS_FILE` names a different store.

Overpass is asked of several mirrors at once with a per-attempt deadline (the
public service is regularly at capacity), and the query's grammar matters:
`out` is a statement, so `node.pois out …` is a parse error — the body uses
`(.pois; way.pois;)` then `out tags center;` / `way.pois; out tags geom;`.
That defect read as "OpenStreetMap has no road here" for every host at once
until the 400 was traced.

## Publishing this as its own repository

The tree is maintained inside TheDorey so the page and its consumers cannot
drift. `drive/src/app` is vendored, never edited in place: `drive/sync.mjs` walks
the real import graph from the app's `drive.component.ts` and copies every file
it reaches. The app and this copy are back in step — the police, the solo score
and the directions had only ever existed here, and were copied back into
`frontend/src/app`, so one page is now one page in both places. When the app
changes again, re-vendor and commit the result rather than editing the copy.


`.github/workflows/ci.yml` lives in this directory and is written for that
layout: it builds `drive/`, runs `host/npm test`, starts the host with **no**
key and asserts its contract (health, `/config.js`, a refusing feed, the logo
allowlist, the worker, the SPA fallback and a 404), uploads the built page, and
builds the Docker image. It never needs the app checkout.
