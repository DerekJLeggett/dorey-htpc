export interface EpgEntry {
  id?: number;
  channelId?: string; // camelCase for frontend
  channel_id?: string; // snake_case for backend
  tvg_id?: string;
  title: string;
  description?: string;
  seasonNum?: string;
  episodeTitle?: string;
  seriesId?: string;
  episodeNum?: string;
  rating?: string;
  cast?: Array<string | { name: string; characterName?: string; personId?: string }>;
  startTime?: string; // camelCase for frontend
  endTime?: string;
  start_time?: string; // snake_case for backend
  end_time?: string;
  icon_url?: string;
  category?: string;
  genres?: string[];
  language?: string;
  channelName?: string;
  [key: string]: any; // For any extra fields
}
