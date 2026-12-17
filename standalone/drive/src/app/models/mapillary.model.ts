/**
 * Street-level imagery rows, from the shell's read-only `mapillary_images` and
 * `mapillary_sequence` commands.
 *
 * The token is a query parameter on Mapillary's graph endpoint, so it never
 * reaches this side: `MapillaryStatus` says WHETHER one is in force and which
 * half answered, never the value.
 */

/** One street-level picture. `miles` is only set by an area read. */
export interface StreetImage {
  id: string;
  lat: number;
  lon: number;
  /** Distance from the point that was asked about; null inside a sequence. */
  miles: number | null;
  /** The camera's heading in degrees, when Mapillary reports one. */
  compass_angle: number | null;
  /** Unix MILLISECONDS, as the graph endpoint stamps it. */
  captured_at_ms: number | null;
  /** The capture pass this shot belongs to — a sequence is a street. */
  sequence: string | null;
  thumb_url: string | null;
  large_url: string | null;
  is_pano: boolean;
}

/** Whether a Mapillary client token is in force — never the token itself. */
export interface MapillaryStatus {
  configured: boolean;
  /**
   * `settings` (a token saved on this box), `client` (an id + secret pair this
   * box turns into one) or `environment` (`MAPILLARY_TOKEN`).
   */
  source: string | null;
  /** A client id and secret are saved here; the secret itself never rides. */
  client: boolean;
  /**
   * The value saved as a token is the app's client SECRET (or the dashboard's
   * `MLY||<secret>` copy), which the image endpoint answers with an empty list
   * for ever — so it is ignored. Optional, because a shell that predates the
   * field does not send it and the page must still open.
   */
  secretOnly?: boolean;
  note: string;
}
