# TheDorey — User Guide

TheDorey runs on a machine you own (the "host") and does the work itself: it
talks to your tuners, records to disk, transcribes, and summarizes. There is no
account and no central service — the station catalogs ship inside the app.

- **Desktop app** — the normal way to use it (Linux `.deb`, Windows installer).
- **Any device on your network** — the app also serves its UI at
  `http://<host>:8780` (the LAN gateway), with the same library, tuner and
  recording controls. A TV browser gets a remote-friendly, 10-foot layout
  (4-way + OK + Back). The port is `THEDOREY_LAN_PORT` (`0` disables it).

Recordings are written by the host, not by the tab you happen to have open, so
they keep running while you watch, browse, or close the window. They land in
`~/Music/thedorey-recordings` unless you pick another folder in **About →
Recordings folder**.

---

## Radio

**Listen** — Open **Radio** → **My Lineup**, or use **🔎 Browse & Subscribe** to
search the Radio-Browser directory and star stations. **Scan** sweeps the FM
band with the tuner and names what it finds (RDS), marking HD Radio carriers.

- **HD Radio** decodes digitally: station name, live Title/Artist and album art
  arrive under the player.
- **Record** — press ⏺ while a station plays; press again to stop. The capture
  is a lossless file in the recordings library.

Radio captures become **songs** in the Music library, but only when the station
announced them (HD Radio or ICY metadata). An analog FM capture has no titles
to split on, so it stays one long recording — see [Music library](#music-library).

---

## IPTV

Open **IPTV**. The catalog is bundled, so browsing a country, searching, or
starring a station needs no network at all. Starring a station is also what
fetches its **guide** (the per-country XMLTV file is downloaded for your
favorites only) — an unstarred station is stream-only.

**Watch** — click a channel or a programme. A favourite with no guide data
shows one honest "No guide data for this channel" cell instead of an empty grid.

**Record now** — press **Start local recording** under the player; press again
to stop. The file is usable immediately, even mid-programme.

## Broadcast TV (OTA tuner)

With an RTL-SDR or DVB tuner attached, the **TV Tuner** page scans the air,
saves each station's mapping and pulls its Schedules Direct guide. Live TV
plays through the same viewer, and the on-air card comes from the station's own
PSIP — when PSIP and the guide disagree, both are shown.

---

## Scheduled recordings

1. Find the airing in the guide (or **Search upcoming shows**).
2. Press **Record This Episode** — or **Record series** to catch every future
   airing of that show.
3. Done. The engine wakes at airtime, records, and stops at the end time.

| Status | Meaning |
|---|---|
| `scheduled` | Waiting for airtime |
| `recording` | Capturing right now |
| `completed` | Saved — see the recordings library |
| `failed` | Nothing usable was written (the reason is on the row) |
| `missed` | The window passed without a recording |
| `cancelled` | You cancelled it |

Your own recordings are never overwritten by later airings, and a capture that
dies mid-programme is **continued** and its parts joined into one file rather
than left as a stub.

### When there isn't capacity

The host can only record as many shows at once as it has tuners **and** CPU to
carry. If you schedule more overlapping shows than that, the app tells you
before airtime — in the **🔔 bell**, in the Scheduled Recordings modal, and in
the library's "scheduled recordings need attention" panel — and every show in
the clashing window gets its own **Cancel this one** button, so you choose the
casualty. A show that merely could not start yet stays `scheduled` with the
reason on its row and starts the moment capacity frees up mid-window.

---

## Recordings library

**Now Playing** (`IPTV → Now Playing`) is the library: every finished capture
with the show's artwork, duration, and where it came from.

- **Posters** — a frame from the capture is extracted automatically when no
  artwork was available.
- **Transcripts** — a captioned programme ships its own transcript, so the text
  and the playback captions appear without any speech-to-text at all. Everything
  else is transcribed automatically in the background (locally, or on a
  speech-to-text host you configure in About).
- **AI** — tags, a summary and a structured analysis are written in the
  background too. There are no "summarize" buttons; a finished recording
  post-processes itself.
- **Organize library** — tidies captures into per-show folders and reports what
  it would do first; the second press applies it.
- A failed capture keeps whatever bytes landed on disk (a partial is still
  playable) and carries its own diagnosis.

---

## Music library

Radio captures are split into songs, one file per track, under
`Music/<Artist>/<Title>.m4a` — with the title and artist in the container tags.
The same song heard twice keeps one entry and counts the hearings. Songs under
40 seconds are jingles or ad breaks and are dropped.

---

## Podcasts

**Podcasts** browses the bundled Podcast Index snapshot. Subscribing a show
makes the app fetch, transcribe and summarize its newest episodes on its own
schedule — open **Podcasts → Subscribed** and the cards fill in as they land.

- Chapters are real markers on the player's timeline, snapped to the
  transcript.
- A **video** episode is captured on request only (a 3 GB MP4 never arrives
  unasked): its audio is extracted so it can be transcribed and summarized like
  any other episode.
- An episode you ask for is marked **Kept** and is never swept by retention.

---

## Feeds & morning briefings

**Feeds** subscribes to RSS. The host fetches them in the background, so the
home page's **briefings** are ready without the page being open.

Each card is a topic (International, National, Local, Business, Technology,
Science & Health, Sports, Entertainment, Culture) built from the stories *and*
the transcribed podcast episodes that landed under it, with a headline list.
Every card has a play button that reads the summary aloud in the voice you chose
in About, with a "Read along with the audio" highlight.

---

## Voice assistant

- **Push-to-talk** — the 🎤 button in the header.
- **Hands-free** (desktop) — say **"hey Dorey"** to wake it; it listens for one
  command, can act ("play CBS"), answers aloud, and "go to sleep" closes the
  window. A TV browser has no microphone access, so it gets a dictation box
  whose text takes the same path.

Speech is recognized locally; only the words travel to the model.

---

## Captions & translation

Broadcast captions (CEA-608) play over live TV and recordings. The player's
caption menu can translate them live into your language with the local model —
the stream simply rides a little further behind the live edge so the translated
line arrives with the picture. If the model isn't available the last caption
track stays up and a single sentence explains why.

A channel can broadcast two caption services (often two languages). The one
matching **About → Caption language** is the one kept.

---

## Notifications

The 🔔 bell in the header carries the activity feed: recording started,
finished, failed, missed, tuner conflicts. Where the OS allows it, the desktop
app raises a system notification too — clicking a finished one plays that
recording.

---

## Privacy

The app is the only party involved: catalogs ship with it, guide files and
podcast feeds are fetched directly from their public sources, and recordings,
transcripts and artwork stay on the host. Outbound artwork and media requests
carry a static user agent and no cookies, so no third party gets a viewer
fingerprint out of ordinary browsing.

---

## Quick troubleshooting

| Symptom | Fix |
|---|---|
| A recording never started | Check the row in the library — it carries the reason (no tuner free, not enough disk, no stream). Shows waiting for capacity start on their own mid-window. |
| Recording failed, 0 bytes | The feed was dead at header time. The diagnosis on the row names the cause; a scheduled re-airing is booked when the guide still has one. |
| Live TV has no now/next card | Some stations broadcast no PSIP events at all — the card says so instead of guessing. |
| Guide grid is empty for a favourite | That source does not carry the channel; the row settles on "No guide data for this channel". |
| No transcripts or summaries | Speech-to-text or Ollama is not reachable. About shows which backend is being used and why the last call failed. |
| A channel won't play in a browser | Community IPTV streams go down often — try another station. |
| Second HD recording refused | The encode path is the limit, not the tuners. About → Hardware shows the capacity, and SD subchannels still fit. |
