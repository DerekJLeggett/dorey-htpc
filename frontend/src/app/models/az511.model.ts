/**
 * AZ 511 (Arizona DOT) camera and road-weather rows, from the shell's
 * read-only `az511_cameras` / `az511_weather` commands.
 *
 * The API's own units are kept: temperatures are Fahrenheit and wind is mph.
 * `source_id` ties a weather station to its camera (`CameraSourceId`), and that
 * camera is the only place the roadway and the location name exist — the
 * weather endpoint carries neither.
 */
export interface Az511Camera {
  id: number;
  source: string;
  source_id: string;
  /** The camera's location line, else its roadway — never blank. */
  name: string;
  roadway: string;
  direction: string;
  lat: number;
  lon: number;
  /** A still image (`image/jpeg`); null when no view is enabled. */
  image_url: string | null;
  view_count: number;
}

export interface Az511WeatherStation {
  id: number;
  source: string;
  source_id: string;
  lat: number;
  lon: number;
  air_f: number | null;
  surface_f: number | null;
  wind_mph: number | null;
  wind_dir: string;
  humidity_pct: number | null;
  /** The sensor's words: Good / Fair / Poor / … as the station reports them. */
  grip: string;
  max_wind_mph: number | null;
  /** Unix MILLISECONDS (the API stamps seconds; the shell converts). */
  updated_ms: number | null;
}

/**
 * A driving route between two points, from the shell's `az511_route` command.
 *
 * `points` are `[lat, lon]` in the order they are driven; `miles` is the DRIVING
 * distance, which is longer than the straight line between the ends. The service
 * is OSRM's public demo server: no key, no account, cached by the shell.
 */
export interface Az511RoadRoute {
  points: [number, number][];
  miles: number;
  source: string;
}

/**
 * One live AZ 511 traffic event (a crash, a closure, roadwork), from the shell's
 * `az511_events` command.
 *
 * `closure` is the SHELL's verdict on the description and the lane line: a lane
 * restriction is traffic, a whole-road closure is a detour, and the drive page
 * weights the two differently. Stamps are Unix MILLISECONDS (the API writes
 * seconds); null means the API did not send one, never a guess.
 */
export interface Az511TrafficEvent {
  id: number;
  roadway: string;
  direction: string;
  description: string;
  lat: number;
  lon: number;
  /** The API's own words: "Right lane", "All lanes", … */
  lanes: string | null;
  reported_ms: number | null;
  updated_ms: number | null;
  ends_ms: number | null;
  /** The road is shut, not narrowed. */
  closure: boolean;
}

/**
 * One AZ 511 dynamic message sign: a roadside board and the text it is showing.
 *
 * `messages` is the API's own array, one entry per board PAGE (a rotating sign
 * sends several), and each entry can hold several lines separated by `\r\n`
 * with column padding. The page splits and collapses those (`signLines`); the
 * shell does not, so a two-page board is not flattened before it is read.
 */
export interface Az511MessageSign {
  /** A GUID in the API, unlike a camera's number — so it is a string. */
  id: string;
  /** The location line, else the roadway — never blank. */
  name: string;
  roadway: string;
  direction: string;
  lat: number;
  lon: number;
  messages: string[];
  /** Unix MILLISECONDS (the API stamps seconds); null when it sent none. */
  updated_ms: number | null;
}

/**
 * One AZ 511 alert, from the shell's `az511_alerts` command.
 *
 * The API has NO coordinate for an alert — `regions` is the county list it
 * affects — so the drive can say one is in force but never place it on the road.
 * The API's HTML `Notes` blob is deliberately not carried: nothing draws it.
 */
export interface Az511Alert {
  id: number;
  message: string;
  /** Counties the notice names, in the API's own order. */
  regions: string[];
  /** Unix MILLISECONDS (the API stamps seconds); null when it sent none. */
  start_ms: number | null;
  end_ms: number | null;
  updated_ms: number | null;
  high_importance: boolean;
  send_notification: boolean;
}

/** Whether a key is in force — never the key itself. */
export interface Az511Status {
  configured: boolean;
  /** `settings` (saved on this box) or `environment` (`AZ511_API_KEY`). */
  source: string | null;
  note: string;
}
