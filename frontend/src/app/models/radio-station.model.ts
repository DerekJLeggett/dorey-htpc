export interface RadioStation {
  id: number;
  stationUuid: string;
  name: string;
  url: string;
  homepage: string;
  favicon?: string;
  country?: string;
  countryCode?: string;
  language?: string;
  tags?: string;
  codec?: string;
  bitrate?: number;
  /** Station-level metadata captured from the stream itself (ICY headers).
   *  icyName is what the stream advertises — may differ from the directory
   *  name; icyBitrate is the actual audio bitrate. */
  icyName?: string | null;
  icyGenre?: string | null;
  icyBitrate?: number | null;
  icyAudioInfo?: string | null;
  icyServer?: string | null;
  votes?: number;
  isFavorite?: boolean;
  createdAt?: number[]; // [year, month, day, hour, minute, second]
  updatedAt?: number[];
  currentSong?: string;
  active?: boolean;
}

export interface RadioStationResponse {
  count: number;
  stations: RadioStation[];
  query?: string;
  tag?: string;
  country?: string;
}

export interface RadioTag {
  name: string;
  stationcount: number;
}

export interface RadioCountry {
  name: string;
  code: string;
  stationcount: number;
}

export interface RadioTagsResponse {
  count: number;
  tags: RadioTag[];
}

export interface RadioCountriesResponse {
  count: number;
  countries: RadioCountry[];
}
