/** What the `/sigint` page plots, from the shell's `sigint_surveys` command. */
export interface SigintEmission {
  /** Centre frequency in Hz — the only position a sweep has. */
  freq_hz: number;
  /** Occupied bandwidth in Hz, when the sensor reported one. */
  bandwidth_hz?: number | null;
  /** Closed vocabulary from the band plan (`broadcast_fm`, `atsc_tv`, …). */
  kind?: string;
  service?: string | null;
  /** Signal over the noise floor: SNR from a sweep, C/N from a tuned frontend. */
  snr_db?: number | null;
  /** Only a tuned frontend reports dBm; a sweep reports dBFS. */
  signal_dbm?: number | null;
}

/** The sensor's own summary of the pass: the swept window, the floor, the tuner set. */
export interface SigintInfo {
  lo_hz?: number;
  hi_hz?: number;
  step_hz?: number;
  bins?: number;
  rows?: number;
  floor_db?: number;
  sigma_db?: number;
  threshold_db?: number;
  sensor?: string;
}

export interface SigintChangeRow {
  frequency: string;
  kind?: string;
  deltaDb?: number;
}

export interface SigintChanged {
  appeared: SigintChangeRow[];
  vanished: SigintChangeRow[];
  changed: SigintChangeRow[];
}

export interface SigintReport {
  /** The directory the shell looked in — the fix when the record is empty. */
  directory: string;
  /** UTC stamp of the newest snapshot, or null when nothing has surveyed. */
  snapshot: string | null;
  previous: string | null;
  atMs: number | null;
  sensor: string;
  info: SigintInfo | null;
  count: number;
  emissions: SigintEmission[];
  changed: SigintChanged | null;
  note?: string | null;
}
