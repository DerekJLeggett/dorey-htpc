export interface ChannelEpgTimelineDto {
  [key: string]: any;
  stationId: string;
  channelNumber?: string;
  channelName: string;
  callsign?: string;
  affiliate?: string;
  broadcasterCity?: string;
  broadcasterState?: string;
  logoUrl?: string;
  logoCandidates?: string[];
  streamUrl?: string;
  isWorking?: boolean | null;
  /** Stream metadata captured by the retired stream probe (HLS master
   *  variant): codec/bandwidth (bps)/resolution of the highest-bandwidth
   *  rendition. Nothing in the shell populates these today, so the grid's
   *  metadata chip only appears for rows that still carry them. */
  streamCodec?: string | null;
  streamBandwidth?: number | null;
  streamResolution?: string | null;
  epg: EpgEntry[];
  /** Where the stored guide rows came from (shell: the Schedules Direct
   *  capture and the lineup that carries the station). */
  guideSource?: string | null;
  /** Why the row has no guide data: the lineups do not carry the channel, or
   *  the guide was never collected. Rendered in the grid's gap cell. */
  guideGap?: string | null;
  /** Dead favorite in the lineup: the id starred by the user no longer
   *  resolves to any catalog/scan row (upstream dropped the channel).
   *  Rendered as an inert, unstar-able-to-remove grayed row — set only by
   *  the viewer's ghostLineupChannels synthesis, never the backend. */
  unavailable?: boolean;
}

export interface EpgEntry {
  /** Drawer-only fields (see `EpgEntryDto`): the shell sends them when the
   *  timeline is asked for with `details`, which the details drawer does for
   *  the one show somebody opened. */
  airingId?: number;
  stationId?: string;
  /** Backend program id (xmltv-… hash) for the public EPG catalog. */
  programId: string;
  /** SD capture's raw program id ("EP…") — sdEpgProgramDetail lookup key. */
  sdProgramId?: string | null;
  startTime: string;
  endTime: string;
  durationMinutes?: number;
  isLive: boolean;
  title: string;
  description?: string;
  category: string;
  showType?: string;
  seasonNum?: string;
  episodeTitle?: string;
  seriesId?: string;
  iconUrl?: string;
  episodeNum?: string;
  rating?: string;
  cast?: string[];
}
