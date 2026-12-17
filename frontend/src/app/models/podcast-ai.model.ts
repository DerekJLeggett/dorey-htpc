/**
 * One high-level topic in an episode, with the transcript time it starts at.
 * `startSeconds` is always a real whisper cue time (the shell snaps the
 * model's answer onto the transcript), so seeking to it lands on speech.
 */
export interface PodcastAiChapter {
  startSeconds: number;
  title: string;
}

/**
 * Live progress of a capture the shell is running right now. In-memory only:
 * the entry exists exactly as long as the download/extraction does, so a long
 * video episode visibly moves instead of sitting on "Downloading…".
 */
export interface PodcastCaptureProgress {
  episodeId: string;
  feedUrl: string;
  /** downloading = HTTP audio, extracting = the audio track of a video. */
  stage: string;
  /** 0..100 when the total is known (content length, or the feed's duration). */
  percent: number | null;
  /** Bytes written so far. */
  bytes: number | null;
  /** Media seconds processed (video extraction only). */
  seconds: number | null;
}

/**
 * One subscribed podcast episode's local capture state — downloaded file,
 * whisper transcript and Ollama summary (mirrors Rust `PodcastEpisode`).
 */
export interface PodcastAiEpisode {
  episodeId: string;
  feedUrl: string;
  podcastTitle: string;
  title: string;
  link: string | null;
  /** Audio enclosure that is downloaded and transcribed. */
  audioUrl: string | null;
  published: string | null;
  publishedMs: number;
  durationSeconds: number | null;
  filePath: string | null;
  /** pending | downloading | downloaded | failed */
  downloadState: string;
  downloadError: string | null;
  bytes: number | null;
  /** pending | running | done | failed */
  transcriptState: string;
  transcriptError: string | null;
  transcriptChars: number | null;
  summary: string | null;
  summaryModel: string | null;
  summarizedMs: number | null;
  /** Timeline topics (null = not generated yet, [] = none found). */
  chapters: PodcastAiChapter[] | null;
  /** When chapters were last attempted (retries back off in the shell). */
  chaptersMs: number | null;
  /** Among the newest episodes of its show (auto-processed). */
  wanted: boolean;
  /** The user asked for this episode explicitly. */
  requested: boolean;
  updatedMs: number;
}
