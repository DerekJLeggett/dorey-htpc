import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  computed,
  ViewChild,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { ProfileService } from '../../services/profile.service';
import { SectionHeroComponent } from '../section-hero/section-hero.component';
import { RemoteDialogDirective } from '../../directives/remote-dialog.directive';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import {
  PLAYLIST_PRIVACIES,
  YoutubeAddPlan,
  YoutubeChannel,
  YoutubeEpisode,
  YoutubeEpisodeAnalysis,
  YoutubeHistory,
  YoutubePlaylist,
  YoutubeStatus,
  YoutubeSub,
  YoutubeTranscript,
  YoutubeVideo,
  chapterStamp,
  followBadge,
  followLine,
  historyWhen,
  itemCountLabel,
  planSentence,
  privacyLabel,
  publishedWhen,
  quotaLine,
  transcriptLine,
} from '../../models/youtube.model';

/**
 * YouTube, on the person's OWN Google account.
 *
 * Three things this page does NOT do, each for a reason worth writing down:
 *
 *  * It never plays a video with `<video>`. YouTube's terms require their own
 *    player, so a press frames `youtube.com/embed/<id>`; the shell never fetches
 *    media bytes, and there is no stream-extraction path to break.
 *  * It never reads the token. Every command goes through the shell, which keeps
 *    the session 0600 and answers only what the page draws.
 *  * It carries no credential field at all. Search authenticates with the API
 *    key set in About → Connection & Storage — the one credential-like setting
 *    that belongs with the other machine facts — and following is a local row
 *    that needs no key whatsoever.
 */
import type { BrowseChannel, YoutubeBrowse, YoutubeCategory } from '../../models/youtube.model';
import { categoryTone } from '../../models/youtube.model';

@Component({
  selector: 'app-youtube',
  standalone: true,
  imports: [CommonModule, RemoteDialogDirective, SectionHeroComponent, FormsModule, ProxiedArtworkDirective],
  templateUrl: './youtube.component.html',
  styleUrls: ['./youtube.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class YoutubeComponent implements OnInit, OnDestroy {
  private readonly bridge = inject(NativeBridgeService);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly nativeMedia = inject(NativeMediaService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly profiles = inject(ProfileService);

  readonly status = signal<YoutubeStatus | null>(null);
  readonly videos = signal<YoutubeVideo[]>([]);
  readonly total = signal(0);
  readonly playlists = signal<YoutubePlaylist[]>([]);
  /** The video whose player is open, and the URL the IFrame is framed on. */
  readonly playing = signal<YoutubeVideo | null>(null);
  /** Where the player starts, in seconds. A section press opens at its stamp. */
  readonly playerStart = signal(0);
  readonly playerUrl = computed<SafeResourceUrl | null>(() => {
    const video = this.playing();
    if (!video) return null;
    const start = Math.max(0, Math.floor(this.playerStart()));
    return this.sanitizer.bypassSecurityTrustResourceUrl(
      `https://www.youtube.com/embed/${encodeURIComponent(video.videoId)}?autoplay=1&rel=0&playsinline=1` +
        (start > 0 ? `&start=${start}` : ''),
    );
  });

  /**
   * The overlay's own close button, so opening a video lands the remote on the
   * one control that gets out of it.
   */
  @ViewChild('playerClose') private playerClose?: ElementRef<HTMLButtonElement>;

  /**
   * Escape/Back belongs to the overlay while a video is up, and it is claimed at
   * DOCUMENT CAPTURE on purpose: the shell's own Back handler listens on
   * `document` in the BUBBLE phase, so without this a Back press on the kiosk
   * navigated off /youtube and took the picture with it.
   */
  private readonly onPlayerKey = (event: KeyboardEvent): void => {
    if (!this.playing()) return;
    if (event.key !== 'Escape' && event.key !== 'GoBack' && event.key !== 'BrowserBack') return;
    event.preventDefault();
    event.stopPropagation();
    this.closePlayer();
  };

  /**
   * The add a press has ASKED ABOUT and not yet made.
   *
   * Adding a video is a write with no undo on this side, so the press resolves
   * the playlist first (`youtube_playlist_plan`) and shows what it would do: the
   * shell answers the playlist it found, the item count it has, and whether that
   * name is what it looked like when the page loaded. Nothing is written until
   * the confirmation's own press.
   */
  readonly plan = signal<{ video: YoutubeVideo; plan: YoutubeAddPlan } | null>(null);
  readonly planText = computed(() => {
    const open = this.plan();
    return open ? planSentence(open.plan, open.video.title) : '';
  });

  readonly busy = signal(false);
  readonly signingOut = signal(false);
  readonly addingId = signal<string | null>(null);
  readonly error = signal<string | null>(null);
  readonly note = signal<string | null>(null);
  readonly playlistNote = signal<string | null>(null);

  /**
   * What this box remembers. Kept LOCALLY because the page works with no Google
   * account: there is no account to hang a history on, and what somebody
   * searched for is theirs to keep on their own machine.
   */
  readonly history = signal<YoutubeHistory | null>(null);

  readonly shellless = computed(() => !this.nativeMedia.available);
  readonly ready = computed(() => this.status()?.configured === true);
  readonly signedIn = computed(() => this.status()?.signedIn === true);
  /**
   * A search can run at all: an account, or the anonymous API key.
   *
   * `signedIn` gates the PLAYLIST half (a playlist lives on a Google account),
   * which is why the two are separate questions and not one `ready`.
   */
  readonly canSearch = computed(() => this.status()?.searchable === true);
  readonly channel = computed(() => this.status()?.channel ?? null);
  readonly quota = computed(() => this.status()?.quota ?? null);
  readonly quotaText = computed(() => quotaLine(this.quota()));

  /**
   * The channels THIS PROFILE follows on this box.
   *
   * Null is an answer of its own: a shell that cannot keep a follow list must
   * say so rather than draw an empty one, because an empty list reads as "you
   * follow nothing" and one of those is a lie.
   */
  readonly subs = signal<YoutubeSub[] | null>(null);
  readonly subsNote = signal<string | null>(null);
  readonly subsBusy = signal(false);
  /** The channel id a follow/unfollow press is writing right now. */
  readonly followingId = signal<string | null>(null);
  readonly followCandidates = signal<YoutubeChannel[]>([]);
  readonly followNote = signal<string | null>(null);

  /** FOLLOWING is the default view; browsing is how a new channel is found. */
  readonly tab = signal<'following' | 'browse'>('following');
  readonly categories = signal<YoutubeCategory[]>([]);
  readonly categoriesBusy = signal(false);
  readonly categoriesNote = signal<string | null>(null);
  readonly activeCategory = signal<string | null>(null);
  readonly activeLabel = signal<string | null>(null);
  readonly browse = signal<YoutubeBrowse | null>(null);
  readonly browseBusy = signal(false);
  readonly browseNote = signal<string | null>(null);
  /** YouTube's cursor for the page after the one on screen; null on the last. */
  readonly browseNext = signal<string | null>(null);
  readonly browseMoreBusy = signal(false);
  /** The follow box's words: a link, an id, an @handle or a name. */
  followQuery = '';

  /**
   * The channel whose FULL episode list is open, and that list.
   *
   * The follow card plays the newest upload from the public feed (no quota);
   * this is the other half — every upload the channel has, paged from its own
   * uploads playlist at one quota unit a page.
   */
  readonly episodesFor = signal<{ channelId: string; title: string } | null>(null);
  readonly episodes = signal<YoutubeEpisode[]>([]);
  readonly episodesNote = signal<string | null>(null);
  readonly episodesBusy = signal(false);
  readonly episodesNext = signal<string | null>(null);
  readonly episodesMoreBusy = signal(false);
  /** What each episode's analysis says, by video id. Absent = not asked here. */
  readonly analyses = signal<Record<string, YoutubeEpisodeAnalysis | null>>({});
  readonly analysingId = signal<string | null>(null);
  /** Each episode's transcribed audio, by video id, from a press in this session. */
  readonly transcripts = signal<Record<string, YoutubeTranscript>>({});
  readonly transcribingId = signal<string | null>(null);
  /** The channel batch's progress line, and whether it is walking. */
  readonly batchNote = signal<string | null>(null);
  readonly batchBusy = signal(false);
  /**
   * How many episodes one batch press reads. Small on purpose: each one costs a
   * download, a whisper pass and a model turn in that order, so a whole channel
   * is an evening's work rather than a press.
   */
  static readonly BATCH_EPISODES = 3;

  query = '';
  newPlaylist = '';
  privacy = 'private';
  /** Which playlist each row's picker has selected, by video id. */
  readonly picks: Record<string, string> = {};
  readonly privacies = PLAYLIST_PRIVACIES;

  /** The query a link or a voice turn brought with it, searched once. */
  private askedQuery = '';

  private readonly onVoiceSearch = (event: Event): void => {
    const query = ((event as CustomEvent<{ query?: string }>).detail?.query ?? '').trim();
    if (!query) return;
    // The assistant checked the sign-in before it sent the words, so an
    // unsigned page just shows what it could not do.
    this.query = query;
    // The answer is drawn on the browse half, so land there rather than on a
    // grid that would hide the results. A key is a credential too, so an
    // ANONYMOUS box must be able to take the words the assistant sent —
    // `signedIn` would drop them on the one box the anonymous mode exists for.
    this.showTab('browse');
    if (this.canSearch()) void this.search();
  };

  ngOnInit(): void {
    void this.start();
    window.addEventListener('voice-youtube-search', this.onVoiceSearch);
    document.addEventListener('keydown', this.onPlayerKey, true);
  }
  ngOnDestroy(): void {
    window.removeEventListener('voice-youtube-search', this.onVoiceSearch);
    document.removeEventListener('keydown', this.onPlayerKey, true);
  }

  /**
   * The page's first read, then any question that arrived WITH it.
   *
   * `?q=` is how a spoken "search YouTube for …" lands here — and how a link or
   * a reload keeps its results. It runs the SAME search a press does, so it
   * spends the same 100 units and a repeat is answered from the kept result; an
   * unsigned page says why instead of spending a call it cannot make.
   */
  private async start(): Promise<void> {
    await this.load();
    const params = this.route?.snapshot.queryParamMap;
    const saved = params?.get('saved');
    const channel = params?.get('channel');
    const match = saved && this.history()?.saved.find(row=>row.video.videoId === saved);
    if (match) return this.play(match.video);
    const sub = channel && this.subs()?.find(row=>row.channelId === channel);
    if (sub) return this.openEpisodes(sub);
    await this.runAskedQuery();
  }

  private async runAskedQuery(): Promise<void> {
    const asked = (this.route?.snapshot.queryParamMap.get('q') ?? '').trim();
    if (!asked || asked === this.askedQuery) return;
    this.askedQuery = asked;
    this.query = asked;
    // The search half lives under Browse & subscribe; a question that a link or
    // a voice turn brought has to be shown where the results are drawn.
    this.showTab('browse');
    if (!this.canSearch()) {
      this.note.set(
        'Search not run — this box has no YouTube API key, so nothing was spent. Add one in About → Connection & Storage, then search here.',
      );
      return;
    }
    await this.search();
  }

  async load(): Promise<void> {
    const status = await this.bridge.youtubeStatus();
    this.status.set(status);
    if (status?.signedIn) await this.loadPlaylists();
    await this.loadHistory();
    // A follow is a local row and needs none of the above, so it is read for every
    // page load rather than behind a credential check.
    await this.loadSubs();
  }

  /** The local record: recent searches, what was played, what is starred. */
  async loadHistory(): Promise<void> {
    this.history.set(await this.bridge.youtubeHistory());
  }

  /**
   * The profile a follow belongs to, or null when there is no store behind us.
   *
   * A follow is a per-profile fact — two people on one box share the screen and
   * the GPU, not their subscriptions — so the shell is told which profile is
   * open rather than defaulting it.
   */
  private profileId(): number | null {
    return this.profiles.serverBacked ? this.profiles.activeProfileId() : null;
  }

  /** Read the follow list. Null from the shell means "this build cannot say". */
  async loadSubs(): Promise<void> {
    const rows = await this.bridge.youtubeSubscriptions(this.profileId());
    if (rows === null) {
      this.subs.set(null);
      this.subsNote.set(
        this.bridge.lastYoutubeError ?? 'this build cannot keep a list of channels to follow',
      );
      return;
    }
    this.subs.set(rows);
  }

  badge(sub: YoutubeSub): string {
    return followBadge(sub);
  }

  followText(sub: YoutubeSub): string {
    return followLine(sub);
  }

  published(ms: number): string {
    return publishedWhen(ms);
  }

  showTab(which: 'following' | 'browse'): void {
    this.tab.set(which);
    if (which === 'browse' && !this.categories().length && !this.categoriesBusy()) {
      void this.loadCategories();
    }
  }

  async loadCategories(): Promise<void> {
    this.categoriesBusy.set(true);
    this.categoriesNote.set(null);
    const rows = await this.bridge.youtubeCategories();
    this.categoriesBusy.set(false);
    if (rows === null) {
      this.categoriesNote.set(this.bridge.lastYoutubeError ?? 'this build cannot list YouTube categories');
      return;
    }
    this.categories.set(rows);
    if (!rows.length) {
      this.categoriesNote.set('YouTube answered no categories for this region.');
      return;
    }
    // The first pill is pressed for whoever opened the tab: fifteen pills over
    // an empty page asks them to guess where to start.
    if (!this.activeCategory()) void this.pickCategory(rows[0]);
  }

  async pickCategory(category: YoutubeCategory): Promise<void> {
    this.activeCategory.set(category.id);
    this.activeLabel.set(category.title);
    this.browseBusy.set(true);
    this.browseNote.set(null);
    // A pill press starts a NEW grid, so the cursor of the page behind it must
    // not survive: appending page 2 of the old category to page 1 of the new one
    // is a grid of two subjects.
    this.browseNext.set(null);
    const feed = await this.bridge.youtubeBrowse(category.id, category.title);
    this.browseBusy.set(false);
    if (this.activeCategory() !== category.id) return;
    if (feed === null) {
      this.browse.set(null);
      this.browseNote.set(this.bridge.lastYoutubeError ?? 'this build cannot browse YouTube categories');
      return;
    }
    this.browse.set(feed);
    this.browseNext.set(feed.nextPageToken ?? null);
    if (feed.note) this.browseNote.set(feed.note);
  }

  /**
   * Append the NEXT page of the category on screen.
   *
   * A press, not a scroll handler: each page is 100 of the day's 10,000 units,
   * and a remote nudged once must not spend one. The shell names the cursor and
   * keeps every page it fetched for a day, so pressing this twice costs nothing
   * the second time, and a row the two pages both carry is drawn once (YouTube's
   * ranking shifts between calls, so an overlap is normal rather than a bug).
   */
  async loadMoreChannels(): Promise<void> {
    const token = this.browseNext();
    const category = this.activeCategory();
    if (!token || !category || !this.browse() || this.browseMoreBusy()) return;
    this.browseMoreBusy.set(true);
    try {
      const page = await this.bridge.youtubeBrowse(category, this.activeLabel(), false, token);
      // A pill pressed while this was in flight wins: its grid is the one to
      // draw, and appending another category's rows into it would be a lie.
      const current = this.browse();
      if (this.activeCategory() !== category || !current) return;
      if (!page) {
        this.browseNote.set(this.bridge.lastYoutubeError ?? 'this build cannot browse YouTube categories');
        return;
      }
      const seen = new Set(current.channels.map((row) => row.channelId));
      const added = page.channels.filter((row) => !seen.has(row.channelId));
      this.browse.set({
        ...current,
        channels: [...current.channels, ...added],
        nextPageToken: page.nextPageToken ?? null,
      });
      this.browseNext.set(page.nextPageToken ?? null);
      this.browseNote.set(
        added.length
          ? `${added.length} more channel(s) — ${current.channels.length + added.length} in all.`
          : page.note ?? 'That page carried no channel this grid does not already show.',
      );
    } finally {
      this.browseMoreBusy.set(false);
    }
  }

  categoryTone(id: string): number {
    return categoryTone(id);
  }

  /**
   * Follow a channel found by browsing: the same local row the list draws.
   *
   * The PROFILE travels with the write. This press used to omit it, so the row
   * landed on the default profile while the page read the active one — a
   * follow that vanished from the very list it was made from on every profile
   * but the first. `followChannel` is the one write path, so the browse press
   * cannot drift from the link/name press again.
   */
  async followFromBrowse(channel: BrowseChannel): Promise<void> {
    if (this.isFollowed(channel.channelId)) return;
    await this.followChannel(channel.channelId, channel.title, channel.thumbnailUrl);
  }

  isFollowed(channelId: string | undefined | null): boolean {
    const id = (channelId ?? '').trim();
    if (!id) return false;
    return (this.subs() ?? []).some((row) => row.channelId === id);
  }

  /**
   * Follow one channel HERE.
   *
   * No credential is needed and none is spent: the row is this box's own, and
   * the uploads are read from the channel's public feed, which costs no quota.
   * `extra` carries the shell's sentence about what a NAME or an @handle cost,
   * so the press that spent something says so.
   */
  async followChannel(
    channelId: string,
    title: string | null,
    thumbnailUrl: string | null = null,
    extra: string | null = null,
  ): Promise<boolean> {
    const id = (channelId ?? '').trim();
    if (!id) return false;
    this.followingId.set(id);
    this.followNote.set(null);
    try {
      const saved = await this.bridge.youtubeSubscribe(id, title, thumbnailUrl, this.profileId());
      if (!saved) {
        this.followNote.set(this.bridge.lastYoutubeError ?? 'this build cannot follow a channel');
        return false;
      }
      this.followNote.set(
        `Following “${saved.title}” — it is in the channels you follow now, and this box checks its ` +
          'uploads on its own schedule. The bell says when something new arrives.' +
          (extra ? ` ${extra}` : ''),
      );
      this.followCandidates.set([]);
      this.followQuery = '';
      await this.loadSubs();
      return true;
    } finally {
      this.followingId.set(null);
    }
  }

  /** Follow the channel a search tile carries, with no lookup at all. */
  followSearchChannel(video: YoutubeVideo): void {
    const id = (video.channelId ?? '').trim();
    if (!id) return;
    void this.followChannel(id, video.channel || null, null);
  }

  /** Stop following a channel, and drop what this box kept of its uploads. */
  async unfollow(sub: YoutubeSub): Promise<void> {
    this.followingId.set(sub.channelId);
    this.followNote.set(null);
    try {
      const done = await this.bridge.youtubeUnsubscribe(sub.channelId, this.profileId());
      if (done === null) {
        this.followNote.set(this.bridge.lastYoutubeError ?? 'this build cannot unfollow a channel');
        return;
      }
      this.followNote.set(
        done
          ? `Unfollowed “${sub.title}” — the uploads this box kept are gone with it.`
          : `“${sub.title}” was not on the follow list.`,
      );
      await this.loadSubs();
    } finally {
      this.followingId.set(null);
    }
  }

  /**
   * Follow by link, id, @handle or name.
   *
   * The shell decides what that costs — an id or a `/channel/UC…` link is free,
   * an @handle is one quota unit and a name is a hundred — and its own sentence
   * is what a press that spent something reports.
   */
  async resolveFollow(): Promise<void> {
    const query = this.followQuery.trim();
    if (!query) {
      this.followNote.set('Paste a channel link or id, or type the channel’s name.');
      return;
    }
    this.followNote.set(null);
    this.followCandidates.set([]);
    this.subsBusy.set(true);
    try {
      const answer = await this.bridge.youtubeChannelResolve(query);
      if (!answer) {
        this.followNote.set(this.bridge.lastYoutubeError ?? 'this build cannot look a channel up');
        return;
      }
      if (answer.channel) {
        await this.followChannel(
          answer.channel.id,
          answer.channel.title,
          answer.channel.thumbnailUrl,
          answer.note,
        );
        return;
      }
      this.followCandidates.set(answer.candidates ?? []);
      this.followNote.set(
        answer.note ??
          (this.followCandidates().length
            ? 'Which channel did you mean?'
            : 'No channel answered to that — a link or a UC… id needs no credential at all.'),
      );
    } finally {
      this.subsBusy.set(false);
    }
  }

  /** Check the follows now. Reads public feeds, so it spends no quota. */
  async checkFollows(): Promise<void> {
    this.subsBusy.set(true);
    this.subsNote.set(null);
    try {
      const report = await this.bridge.youtubeSubscriptionsCheck(this.profileId());
      if (!report) {
        this.subsNote.set(this.bridge.lastYoutubeError ?? 'this build cannot check the follow list');
        return;
      }
      await this.loadSubs();
      const checked = report.checked === 1 ? '1 channel' : `${report.checked} channels`;
      const fresh = report.newVideos;
      this.subsNote.set(
        fresh === 0
          ? `Checked ${checked} — nothing new.`
          : `Checked ${checked} — ${fresh} new upload${fresh === 1 ? '' : 's'}.`,
      );
    } finally {
      this.subsBusy.set(false);
    }
  }

  /**
   * Open a followed channel: the newest upload plays, and the badge clears.
   *
   * Reading the uploads list is what marks them SEEN, so the read happens before
   * the row is redrawn — a badge that stayed after the picture started would be a
   * counter nobody can clear.
   */
  async openChannel(sub: YoutubeSub): Promise<void> {
    const rows = await this.bridge.youtubeChannelVideos(sub.channelId, this.profileId());
    await this.loadSubs();
    const newest = sub.latest ?? rows?.[0] ?? null;
    if (!newest) {
      this.subsNote.set(
        `No uploads kept for “${sub.title}” yet — the next check fills them in.`,
      );
      return;
    }
    this.play({
      videoId: newest.videoId,
      title: newest.title,
      channel: sub.title,
      description: '',
      publishedAt: newest.publishedMs ? new Date(newest.publishedMs).toISOString() : null,
      thumbnailUrl: sub.thumbnailUrl,
    });
    if (rows && rows.length > 1) {
      this.subsNote.set(`${rows.length} uploads kept for “${sub.title}” — playing the newest.`);
    }
  }

  /**
   * Open a followed channel's full episode list.
   *
   * One quota unit (the channel's uploads playlist is cached a week, the page for
   * a day), so this is a browse rather than a purchase — and the read carries
   * each episode's description, which is what an analysis reads.
   */
  async openEpisodes(sub: YoutubeSub): Promise<void> {
    this.episodesFor.set({ channelId: sub.channelId, title: sub.title });
    this.episodes.set([]);
    this.episodesNote.set(null);
    this.episodesNext.set(null);
    this.episodesBusy.set(true);
    try {
      const page = await this.bridge.youtubeChannelEpisodes(sub.channelId, sub.title);
      // A second channel pressed while this was in flight wins: its list is the
      // one to draw, and appending another channel's episodes into it is a lie.
      if (this.episodesFor()?.channelId !== sub.channelId) return;
      if (!page) {
        this.episodesNote.set(this.bridge.lastYoutubeError ?? 'this build cannot list a channel’s episodes');
        return;
      }
      this.episodes.set(page.videos);
      this.episodesNext.set(page.nextPageToken ?? null);
      this.episodesNote.set(
        page.note ??
          `${page.videos.length} episode(s) from the channel’s own uploads playlist — one quota unit for this page.`,
      );
    } finally {
      this.episodesBusy.set(false);
    }
  }

  closeEpisodes(): void {
    this.episodesFor.set(null);
    this.episodes.set([]);
    this.episodesNote.set(null);
    this.episodesNext.set(null);
  }

  /**
   * Append the next page of the channel on screen.
   *
   * A press, not a scroll handler, for the same reason the category grid is: a
   * remote nudged once must not spend quota, and each page is cached for a day so
   * pressing twice costs nothing the second time.
   */
  async loadMoreEpisodes(): Promise<void> {
    const token = this.episodesNext();
    const open = this.episodesFor();
    if (!token || !open || this.episodesMoreBusy()) return;
    this.episodesMoreBusy.set(true);
    try {
      const page = await this.bridge.youtubeChannelEpisodes(open.channelId, open.title, false, token);
      const current = this.episodesFor();
      if (!current || current.channelId !== open.channelId) return;
      if (!page) {
        this.episodesNote.set(this.bridge.lastYoutubeError ?? 'this build cannot list a channel’s episodes');
        return;
      }
      const seen = new Set(this.episodes().map((row) => row.videoId));
      const added = page.videos.filter((row) => !seen.has(row.videoId));
      this.episodes.set([...this.episodes(), ...added]);
      this.episodesNext.set(page.nextPageToken ?? null);
      this.episodesNote.set(
        added.length
          ? `${added.length} more episode(s) — ${seen.size + added.length} in all.`
          : 'That page carried no episode this list does not already show.',
      );
    } finally {
      this.episodesMoreBusy.set(false);
    }
  }

  analysisFor(videoId: string): YoutubeEpisodeAnalysis | null {
    return this.analyses()[videoId] ?? null;
  }

  transcriptFor(videoId: string): YoutubeTranscript | null {
    return this.transcripts()[videoId] ?? null;
  }

  /** One sentence for a transcript row (the helper is the model's own). */
  transcriptLine(record: YoutubeTranscript | null): string {
    return transcriptLine(record);
  }

  /**
   * Transcribe one episode's own audio, then read it with the local model.
   *
   * One press for one flow, because a transcript nobody analyses is a document
   * about a video rather than an answer about it. The download and the whisper
   * batch both happen in the shell and both take time, so the row says what it
   * is doing instead of looking dead.
   */
  async transcribeEpisode(row: YoutubeEpisode): Promise<void> {
    if (this.transcribingId() === row.videoId) return;
    this.transcribingId.set(row.videoId);
    this.episodesNote.set(
      'Fetching the episode’s audio and transcribing it here — a long episode takes a while…',
    );
    try {
      const record = await this.bridge.youtubeEpisodeTranscribe(row.videoId);
      if (!record) {
        this.episodesNote.set(
          this.bridge.lastYoutubeError ?? 'this build cannot transcribe an episode',
        );
        return;
      }
      this.transcripts.set({ ...this.transcripts(), [row.videoId]: record });
      // The point of the transcript is the analysis that reads it, so the press
      // continues into one — and the analysis is what re-reads the shell's own
      // record, whose `transcriptSource` is now `audio`.
      await this.analyseEpisode(row, true);
      // An analysis failure has already said why; only a quiet success needs the
      // transcript's own sentence over it.
      if (!this.episodesNote()) this.episodesNote.set(record.note ?? this.transcriptLine(record));
    } finally {
      this.transcribingId.set(null);
    }
  }

  /** `12:34` for a section press. */
  stamp(ms: number): string {
    return chapterStamp(ms);
  }

  /**
   * Analyse one episode: the creator's chapters, then a local model's summary.
   *
   * The shell serves an answer from disk when the description has not changed, so
   * pressing this on an episode already read costs no model turn; `again` is the
   * "ask again" press, which is the only one that spends one twice.
   */
  async analyseEpisode(row: YoutubeEpisode, again = false): Promise<void> {
    if (this.analysingId() === row.videoId) return;
    this.analysingId.set(row.videoId);
    this.episodesNote.set(null);
    try {
      const answer = await this.bridge.youtubeEpisodeAnalyse(
        row.videoId,
        this.episodesFor()?.title ?? null,
        again,
      );
      if (!answer) {
        this.episodesNote.set(this.bridge.lastYoutubeError ?? 'this build cannot analyse an episode');
        return;
      }
      this.analyses.set({ ...this.analyses(), [row.videoId]: answer });
    } finally {
      this.analysingId.set(null);
    }
  }

  /**
   * Read the newest few episodes of the channel on screen, one press.
   *
   * Each row runs the SAME single-episode flow (transcribe, then analyse), so
   * there is no second pipeline to keep in step — and a row already answered
   * from its audio is skipped, so a second press finishes the rest rather than
   * paying twice for the first three.
   */
  async analyseRecentEpisodes(): Promise<void> {
    if (this.batchBusy()) return;
    const rows = this.episodes().slice(0, YoutubeComponent.BATCH_EPISODES);
    if (!rows.length) return;
    this.batchBusy.set(true);
    this.batchNote.set(null);
    try {
      let read = 0;
      for (const [index, row] of rows.entries()) {
        if (this.analysisFor(row.videoId)?.transcriptSource === 'audio') continue;
        this.batchNote.set(`Episode ${index + 1} of ${rows.length}: ${row.title}…`);
        await this.transcribeEpisode(row);
        if (this.analysisFor(row.videoId)?.transcriptSource === 'audio') read += 1;
      }
      this.batchNote.set(
        read
          ? `Read ${read} episode(s) from their own audio — the summary on each row is about what was said.`
          : 'Nothing left to read in the newest few — every one of them already has its transcript.',
      );
    } finally {
      this.batchBusy.set(false);
    }
  }

  /** Play an episode, optionally AT a section's own timestamp. */
  playEpisode(row: YoutubeEpisode, startMs = 0): void {
    this.play(
      {
        videoId: row.videoId,
        title: row.title,
        channel: this.episodesFor()?.title ?? '',
        description: '',
        publishedAt: row.publishedMs ? new Date(row.publishedMs).toISOString() : null,
        thumbnailUrl: row.thumbnailUrl,
      },
      Math.floor(Math.max(0, startMs) / 1000),
    );
  }

  /** A recent search pressed again: the same search, and the kept answer is free. */
  async useHistorySearch(query: string): Promise<void> {
    this.query = query;
    await this.search();
  }

  when(atMs: number): string {
    return historyWhen(atMs);
  }

  isSaved(videoId: string): boolean {
    return (this.history()?.saved ?? []).some((entry) => entry.video.videoId === videoId);
  }

  /** Star a video on THIS box. No account, no quota — it is a local file. */
  async toggleSaved(video: YoutubeVideo): Promise<void> {
    const saved = await this.bridge.youtubeSave(video);
    if (saved === null) {
      this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot keep a video');
      return;
    }
    this.note.set(
      saved
        ? `Kept “${video.title}” on this box.`
        : `Removed “${video.title}” from what this box keeps.`,
    );
    await this.loadHistory();
  }

  /** Forget the searches and plays; the stars stay, because they were a choice. */
  async clearHistory(): Promise<void> {
    const cleared = await this.bridge.youtubeHistoryClear();
    if (cleared === null) {
      this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot clear the history');
      return;
    }
    await this.loadHistory();
    this.note.set(
      cleared
        ? 'History cleared — the videos you starred are still here.'
        : 'There was no history to clear.',
    );
  }

  /**
   * Forget ONE question, because clearing the lot was the only way to fix a typo.
   *
   * The key is the words as the shell stored them; the shell compares them the
   * way it dedupes a repeat, so another spelling is the same row. A star is NOT
   * this — "stop keeping it" is `toggleSaved`, which answers what is kept now.
   */
  async forgetSearch(query: string): Promise<void> {
    const forgot = await this.bridge.youtubeHistoryForget('search', query);
    if (forgot === null) {
      this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot forget a search');
      return;
    }
    await this.loadHistory();
    this.note.set(forgot ? `Forgot “${query}” — the rest of the history is still here.` : `“${query}” was already gone.`);
  }

  /** Forget that this video was played. The star, if any, stays. */
  async forgetWatched(video: YoutubeVideo): Promise<void> {
    const forgot = await this.bridge.youtubeHistoryForget('watched', video.videoId);
    if (forgot === null) {
      this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot forget a play');
      return;
    }
    await this.loadHistory();
    this.note.set(
      forgot
        ? `Forgot that “${video.title}” was played — the star, if you kept it, stays.`
        : `“${video.title}” was not in the played list.`,
    );
  }

  async loadPlaylists(): Promise<void> {
    const lists = await this.bridge.youtubePlaylists();
    if (lists && lists.length) {
      this.playlists.set(lists);
      // A picker with no choice is a dead control: default every row to the
      // newest playlist so "Add" works on the first press.
      const first = lists[0]?.id;
      if (first) for (const video of this.videos()) this.picks[video.videoId] ??= first;
    } else if (lists) {
      this.playlists.set([]);
    }
  }

  /**
   * Re-read the day's allowance.
   *
   * The count lives in the shell's own record, so it is only right after the
   * calls that spent something; a page that drew it once would keep saying a
   * hundred searches while the box ran out. One cheap IPC, no quota.
   */
  private async refreshQuota(): Promise<void> {
    const status = await this.bridge.youtubeStatus();
    if (status) this.status.set(status);
  }

  async signOut(): Promise<void> {
    this.signingOut.set(true);
    try {
      const cleared = await this.bridge.youtubeSignOut();
      if (cleared === null) {
        this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot sign out of YouTube');
        return;
      }
      this.videos.set([]);
      this.total.set(0);
      this.playlists.set([]);
      this.playing.set(null);
      this.plan.set(null);
      await this.load();
      this.note.set('Signed out — the stored token is gone.');
    } finally {
      this.signingOut.set(false);
    }
  }

  /**
   * Ask, and let the shell decide whether that costs quota.
   *
   * A search is 100 of the day's 10,000 units, so a repeat of the same question
   * comes back from the kept answer (and its note says so); `refresh` is the
   * "ask YouTube again" press. The quota line is re-read afterwards, because the
   * count a person needs is the one AFTER this press.
   */
  async search(refresh = false): Promise<void> {
    const query = this.query.trim();
    if (!query) {
      this.error.set('Type something to search for — a search costs a slice of the daily quota.');
      return;
    }
    this.error.set(null);
    this.note.set(null);
    this.plan.set(null);
    this.busy.set(true);
    try {
      const page = await this.bridge.youtubeSearch(query, 24, refresh);
      if (!page) {
        this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot search YouTube');
        return;
      }
      this.videos.set(page.videos);
      this.total.set(page.total);
      this.note.set(page.note ?? `${page.videos.length} video(s) from YouTube.`);
      await this.loadPlaylists();
      await this.refreshQuota();
      // The shell recorded the question in this box's own history; read it back
      // so the chips under the grid are the record, not a page-local guess.
      await this.loadHistory();
    } finally {
      this.busy.set(false);
    }
  }

  async refreshResults(): Promise<void> {
    await this.search(true);
  }

  play(video: YoutubeVideo, startSeconds = 0): void {
    // The history is local and costs nothing, so every play is worth keeping:
    // it is the only "what did I watch" a box with no account can answer.
    void this.bridge.youtubeWatch(video);
    this.playerStart.set(Math.max(0, Math.floor(startSeconds)));
    this.playing.set(video);
    // The overlay takes the screen, so the remote starts on its way out
    // rather than wherever the tile sat in a page now behind it.
    setTimeout(() => this.playerClose?.nativeElement.focus({ preventScroll: true }), 0);
  }

  closePlayer(): void {
    this.playing.set(null);
    this.playerStart.set(0);
  }

  /**
   * A press on the backdrop closes the player; a press INSIDE it (the picture,
   * YouTube's own controls) is the player's business, not ours.
   */
  onPlayerBackdrop(event: MouseEvent): void {
    if (event.target === event.currentTarget) this.closePlayer();
  }

  pick(video: YoutubeVideo, playlistId: string): void {
    this.picks[video.videoId] = playlistId;
    // A different playlist is a different answer, so an open confirmation for
    // this row is dropped rather than left naming the one just replaced.
    if (this.plan()?.video.videoId === video.videoId) this.plan.set(null);
  }

  pickFor(video: YoutubeVideo): string {
    return this.picks[video.videoId] ?? this.playlists()[0]?.id ?? '';
  }

  /**
   * Ask the SHELL which playlist this press would write to.
   *
   * The dropdown is what the page THINKS the account holds; the shell reads it
   * now, so a playlist renamed or deleted since the page loaded is answered with
   * a sentence instead of a failed write — and two playlists of one name are a
   * question. Nothing is added here.
   */
  async previewAdd(video: YoutubeVideo): Promise<void> {
    const playlistId = this.pickFor(video);
    if (!playlistId) {
      this.error.set('Create a playlist first — a video is added to one.');
      return;
    }
    this.error.set(null);
    this.playlistNote.set(null);
    this.busy.set(true);
    try {
      const plan = await this.bridge.youtubePlaylistPlan(video.videoId, playlistId);
      if (!plan) {
        this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot check a playlist');
        return;
      }
      this.plan.set({ video, plan });
      // The dry run is a read, and reads are charged too — cheap, but shown.
      await this.refreshQuota();
    } finally {
      this.busy.set(false);
    }
  }

  cancelAdd(): void {
    this.plan.set(null);
  }

  /** The confirmation's press: write to the playlist the shell named (or the
   *  candidate the person chose). */
  async confirmAdd(playlistId?: string): Promise<void> {
    const open = this.plan();
    if (!open) return;
    const id = (playlistId ?? open.plan.playlist?.id ?? '').trim();
    if (!id) {
      this.error.set('Pick one of the playlists first — a video is added to one.');
      return;
    }
    this.plan.set(null);
    await this.addToPlaylist(open.video, id);
  }

  async addToPlaylist(video: YoutubeVideo, playlistId?: string): Promise<void> {
    const id = (playlistId ?? this.pickFor(video)).trim();
    if (!id) {
      this.error.set('Create a playlist first — a video is added to one.');
      return;
    }
    this.error.set(null);
    this.playlistNote.set(null);
    this.addingId.set(video.videoId);
    try {
      const sentence = await this.bridge.youtubePlaylistAdd(id, video.videoId);
      if (sentence === null) {
        this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot add to a playlist');
        return;
      }
      this.playlistNote.set(sentence);
      await this.loadPlaylists();
      await this.refreshQuota();
    } finally {
      this.addingId.set(null);
    }
  }

  async createPlaylist(): Promise<void> {
    const title = this.newPlaylist.trim();
    if (!title) {
      this.error.set('A playlist needs a name.');
      return;
    }
    this.error.set(null);
    this.playlistNote.set(null);
    try {
      const created = await this.bridge.youtubePlaylistCreate(title, this.privacy);
      if (!created) {
        this.error.set(this.bridge.lastYoutubeError ?? 'this build cannot create a playlist');
        return;
      }
      this.newPlaylist = '';
      this.picks[this.videos()[0]?.videoId ?? ''] = created.id;
      await this.loadPlaylists();
      await this.refreshQuota();
      this.playlistNote.set(`Created “${created.title}” (${privacyLabel(created.privacy)}).`);
    } finally {
      /* nothing else to release */
    }
  }

  itemCount(count: number | null): string {
    return itemCountLabel(count);
  }

  privacyText(privacy: string | null): string {
    return privacyLabel(privacy);
  }

  /** `ProxiedArtworkDirective` gives a remote poster an event handler, so a
   *  failed load is a blank tile rather than a broken-image icon. */
  hideThumb(event: Event): void {
    const element = event.target as HTMLElement | null;
    if (element) element.setAttribute('hidden', '');
  }
}
