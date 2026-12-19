/**
 * Aircraft heard at 1090 MHz by the RTL-SDR, from the shell's `adsb_*`
 * commands.
 *
 * The decoder is external (readsb / dump1090-fa / dump1090) and writes
 * `aircraft.json`; the shell reads that file, so these are the units the
 * decoder itself uses: feet, knots and degrees. `ground` is separate from
 * `altitudeFt` because a decoder reports `"ground"` where a number would be.
 */
export interface Aircraft {
  /** ICAO address, lowercase hex. */
  hex: string;
  /** Callsign, trimmed; null when the decoder has not heard one. */
  flight: string | null;
  lat: number;
  lon: number;
  altitudeFt: number | null;
  ground: boolean;
  speedKts: number | null;
  /** Degrees clockwise from north. */
  track: number | null;
  squawk: string | null;
  /** Seconds since the decoder last heard it. */
  seenSecs: number | null;
  rssi: number | null;
}

/**
 * One decoder this build can start, and whether this box has it. `path` is
 * what the shell resolved: a bundled sidecar, the tools override, or a PATH
 * hit (which is spelled as the bare name it searched for).
 */
export interface AdsbDecoder {
  name: string;
  installed: boolean;
  path: string | null;
}

/**
 * Whether the tracker is running, and whether it CAN run on this machine.
 *
 * `decoders`, `installHint` and `installNote` are optional because a shell that
 * predates them answers without them; About then draws the three rows it can
 * and no hint, rather than claiming a decoder is missing.
 */
export interface AdsbStatus {
  running: boolean;
  decoder: string | null;
  installed: boolean;
  decoders?: AdsbDecoder[];
  updatedSecsAgo: number | null;
  logPath: string | null;
  /** A command a person can paste; empty where the platform packages none. */
  installHint?: string;
  installNote?: string;
  note: string;
  /** The stick's USB link, and how often it has dropped. Absent on an older shell. */
  usb?: AdsbUsbLink;
}

/**
 * Is the SDR on the USB bus at all, and what the kernel has logged about it.
 *
 * `events`/`disconnects`/`enableFailures`/`gaveUp` are counted by
 * `scripts/dongle-usb-watch.sh --follow`, never by a probe: a decoder can be
 * installed and still have nothing to listen with, and that is a cable fault
 * rather than a missing decoder.
 */
export interface AdsbUsbLink {
  /** False on a platform whose USB bus is not read at all. */
  probed: boolean;
  enumerated: boolean;
  port: string | null;
  product: string | null;
  events: number;
  disconnects: number;
  enableFailures: number;
  gaveUp: number;
  newest: string | null;
  ledger: string | null;
  note: string;
}

/**
 * `adsb://dongle` — the stick came BACK after a real absence.
 *
 * The shell watches the USB bus itself (a sysfs read a minute, never a probe)
 * and only emits once the stick has been off it for minutes, because the bench's
 * NESDR re-enumerates several times an hour and a notice per blink is no news.
 */
export interface AdsbDongleReturn {
  /** What the shell calls the stick, from its USB ids (`RTL2838 DVB-T`). */
  product: string;
  /** The USB port it answers on (`1-2`). */
  port: string;
  /** Seconds it was off the bus. */
  absentSecs: number;
}

/** The answer from resetting the SDR's USB port (About → SDR USB link). */
export interface DongleReset {
  ok: boolean;
  port: string | null;
  product: string | null;
  wasPresent: boolean;
  present: boolean;
  note: string;
}

export interface AdsbReport {
  running: boolean;
  decoder: string | null;
  aircraft: Aircraft[];
  atMs: number;
  updatedMs: number | null;
  note: string;
}

/** One airport on a flight route (adsbdb). */
export interface AircraftAirport {
  iataCode: string | null;
  icaoCode: string | null;
  name: string | null;
  municipality: string | null;
  country: string | null;
}

/** The airline a callsign belongs to, with its logo image URL. */
export interface AircraftAirline {
  name: string;
  icao: string | null;
  iata: string | null;
  country: string | null;
  /** Logo image URL; null when the airline has no two-letter code. */
  logoUrl: string | null;
}

/** The airframe lookup: what the hex says the aircraft is. */
export interface AircraftDetails {
  registration: string | null;
  type: string | null;
  manufacturer: string | null;
  photoUrl: string | null;
}

/**
 * Extra facts for one tracked flight, from adsbdb.com (a public router and
 * airline directory, keyed by callsign and hex). ADS-B carries only the
 * callsign, so airline, route and airframe are looked up beside the radio.
 */
export interface FlightInfo {
  callsign: string;
  airline: AircraftAirline | null;
  origin: AircraftAirport | null;
  destination: AircraftAirport | null;
  aircraft: AircraftDetails | null;
  /** Epoch ms when the lookup landed. */
  fetchedMs: number;
}
