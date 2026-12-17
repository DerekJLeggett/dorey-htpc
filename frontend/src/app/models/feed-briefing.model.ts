/**
 * AI briefings over locally stored content (mirrors the shell's
 * `feed_briefing` module). ONE briefing per high-level TOPIC — Technology,
 * International, National, Local, … — written from whatever the topic has:
 * subscribed RSS articles, the transcripts of subscribed podcasts, or both.
 * The topic is assigned by the model from the story itself, not by feed.
 */
export type BriefingSource = 'articles' | 'podcast' | 'mixed';

export interface FeedBriefingArticle {
  articleId: string;
  /** Subscribed feed URL (the provider's identity). */
  feedUrl: string;
  /** Human provider name (the subscription title). */
  provider: string;
  /** The provider's own category (the reader view's label). */
  category: string;
  /** The high-level topic the home page files it under. */
  topic: string;
  /** The outlet's original headline. */
  title: string;
  /**
   * The headline in the user's language, when the story arrived in another
   * one; null when no translation was needed. Cards show this and keep
   * `title` as the tooltip.
   */
  titleLocal: string | null;
  link: string | null;
  published: string | null;
  publishedMs: number;
  excerpt: string | null;
  fetchedMs: number;
  /** Lead image from the feed; render only through `[proxiedArtwork]`. */
  imageUrl?: string | null;
  author?: string | null;
  /** The feed's own tags, comma-joined. */
  tags?: string;
}

/** One transcribed episode behind a briefing (its podcast "headline"). */
export interface PodcastBriefingEpisode {
  episodeId: string;
  feedUrl: string;
  /** The show (the podcast's own title). */
  show: string;
  title: string;
  link: string | null;
  published: string | null;
  publishedMs: number;
  /** The episode's own AI summary, when the pipeline has written one. */
  excerpt: string | null;
  /**
   * The minutes of the episode the briefing actually read, like
   * `12:30–18:00`; null when it was written from a whole-episode sample.
   */
  minutes: string | null;
}

export interface CategoryBriefing {
  /** What the summary was written from: headlines, transcripts, or both. */
  source: BriefingSource;
  /** The high-level topic (also the card's identity and narration key). */
  category: string;
  summary: string;
  /** Outlets whose articles fed the summary. */
  providers: string[];
  /** Shows whose episodes fed the summary. */
  shows: string[];
  articleCount: number;
  episodeCount: number;
  model: string | null;
  /** Look-back window the summary covers (hours). */
  windowHours: number;
  generatedMs: number;
  /** Newest headlines behind the summary (links back to the provider). */
  articles: FeedBriefingArticle[];
  /** The transcribed episodes it covers (links to the show's page). */
  episodes: PodcastBriefingEpisode[];
  /** Exactly what the spoken reading says ("In the latest … news, …"). */
  narration: string;
}

/** What one spoken reading needs to know about its briefing. */
export interface BriefingSpeech {
  category: string;
  generatedMs: number;
  summary: string;
  narration: string;
}

/**
 * A spoken (newscaster-style) reading of one briefing. The shell synthesizes
 * it to a WAV beside the app data and returns the absolute path; the web layer
 * plays it through the asset protocol.
 */
export interface BriefingNarration {
  category: string;
  /** Exactly the words the voice says (the shell builds it from the summary). */
  script: string;
  path: string;
  /** True when an identical script + voice was already on disk. */
  cached: boolean;
  voice: string | null;
  generatedMs: number;
}

export interface FeedBriefingStatus {
  /** Stored articles inside the window. */
  articles: number;
  /** One card per category, newest first. */
  categories: CategoryBriefing[];
  /** Why the last briefing run could not summarize (null when fine). */
  lastError: string | null;
}
