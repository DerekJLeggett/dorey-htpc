import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  ViewChild,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { AiAskComponent } from '../ai-ask/ai-ask.component';
import { gamingAiContext } from '../../services/ai-context.util';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { ProfileService } from '../../services/profile.service';
import { SectionHeroComponent } from '../section-hero/section-hero.component';
import { RemoteDialogDirective } from '../../directives/remote-dialog.directive';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import {
  TwitchCategory,
  TwitchChannel,
  TwitchFollow,
  TwitchGame,
  TwitchStatus,
  TwitchStream,
  TwitchVideo,
  durationLabel,
  embedChannelUrl,
  embedUrl,
  igdbLabel,
  kindLabel,
  playable,
  viewersLabel,
  viewsLabel,
} from '../../models/twitch.model';
import {
  SteamAccount,
  SteamGame,
  SteamLibrary,
  SteamNews,
  SteamNewsItem,
  SteamOwnedGame,
  platformLabel,
  playersLabel,
  playtimeLabel,
  youTubeEmbedUrl,
  youTubeVideoId,
} from '../../models/steam.model';
import type { DesktopApp } from '../../models/desktop-app.model';

/**
 * Twitch — searching VIDEOS and playing them.
 *
 * Two things this page is not, both because Twitch's API is not:
 *
 *  * It does not search video TITLES. Helix has `search/channels` and
 *    `search/categories` and nothing else searchable, so the search box takes a
 *    channel or a game and the video list below it is that entity's VODs. The
 *    sentence saying so comes from the shell (`searchNote`), so the page cannot
 *    drift from what the module actually does.
 *  * It never fetches a stream. Playback frames Twitch's own IFrame player,
 *    which is what their terms require — and `parent` in that URL is the
 *    hostname this page is served on, so a kiosk on 127.0.0.1 and a phone on
 *    the LAN each get an embed Twitch will actually start.
 *
 * A GAME is more than a filter here: `/helix/games` answers the box art and the
 * IGDB id behind a category, so a category listing carries that card above its
 * videos, and the page opens on the games Twitch is watching most.
 *
 * The client id + secret are the app's OWN (a "Desktop app" client for public
 * data), so there is no sign-in, no callback and no token in this component:
 * the shell mints and keeps the app access token, and every command here just
 * asks it for a read.
 */
@Component({
  selector: 'app-twitch',
  standalone: true,
  imports: [CommonModule, RemoteDialogDirective, SectionHeroComponent, FormsModule, ProxiedArtworkDirective, RouterLink, AiAskComponent],
  templateUrl: './twitch.component.html',
  styleUrls: ['./twitch.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TwitchComponent implements OnInit, OnDestroy {
  private readonly bridge = inject(NativeBridgeService);
  private readonly nativeMedia = inject(NativeMediaService);
  private readonly profiles = inject(ProfileService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly route = inject(ActivatedRoute, { optional: true });

  /** The origin this page is served on — the one thing Twitch's embed needs. */
  private readonly host =
    typeof window === 'undefined' ? 'localhost' : window.location.hostname;

  /** Whose follow list this is; null for a plain browser with no store. */
  readonly profileId = computed(() =>
    this.profiles.serverBacked ? this.profiles.activeProfileId() : null,
  );

  readonly status = signal<TwitchStatus | null>(null);
  /** A plain browser has no shell to mint a token, which is a different sentence
   *  from "not connected yet". */
  readonly shellless = computed(() => !this.nativeMedia.available);

  query = '';
  readonly searching = signal(false);
  readonly error = signal<string | null>(null);
  readonly channels = signal<TwitchChannel[]>([]);
  readonly categories = signal<TwitchCategory[]>([]);
  readonly searchedFor = signal<string | null>(null);

  /** What Twitch is being watched most right now — one read, no typing needed. */
  readonly topGames = signal<TwitchGame[]>([]);

  /** Channels this profile follows on this box, with who is live right now. */
  readonly follows = signal<TwitchFollow[]>([]);
  readonly followsBusy = signal(false);
  readonly followsNote = signal<string | null>(null);

  /** The channel or category whose videos are on screen. */
  readonly picked = signal<{ kind: 'channel' | 'category'; id: string; label: string } | null>(null);
  /** The GAME behind the listing, when the shell read one with the videos. */
  readonly game = signal<TwitchGame | null>(null);
  /** What STEAM says about that game: its store page, and — with the machine's
   *  Web API key — how many people are playing it right now. */
  readonly steam = signal<SteamGame | null>(null);
  readonly steamBusy = signal(false);
  readonly steamNote = signal<string | null>(null);
  /** Who is signed in to Steam HERE (OpenID gives an identity, not a token).
   *  It gates the library; the sign-in itself lives in About. */
  readonly steamAccount = signal<SteamAccount | null>(null);
  /** The desktop apps this box may start (Steam, Steam Link). */
  readonly apps = signal<DesktopApp[]>([]);
  readonly launching = signal<string | null>(null);
  readonly closing = signal<string | null>(null);
  readonly launchNote = signal<string | null>(null);

  /** The signed-in account's own games, read on open (one Steam call). */
  readonly library = signal<SteamLibrary | null>(null);

  /** What the AI panel sees: follows, the Steam library and top games. */
  readonly aiContext = computed(() =>
    gamingAiContext(this.follows(), this.library(), this.topGames()),
  );
  readonly libraryBusy = signal(false);
  readonly libraryNote = signal<string | null>(null);
  /** The library row a person opened: its news and who is streaming it. */
  readonly libraryGame = signal<SteamOwnedGame | null>(null);
  readonly news = signal<SteamNews | null>(null);
  readonly newsBusy = signal(false);
  readonly newsNote = signal<string | null>(null);
  /**
   * A Steam announcement that links YouTube, played INSIDE the game dialog.
   *
   * Steam news routinely carries a trailer, and the link used to leave the app
   * for an external window — for a video that fits the dialog it was opened
   * beside. A link that is not YouTube stays a link, because the dialog is not
   * a browser.
   */
  readonly newsVideo = signal<{ id: string; title: string } | null>(null);
  readonly newsVideoUrl = computed<SafeResourceUrl | null>(() => {
    const video = this.newsVideo();
    return video
      ? this.sanitizer.bypassSecurityTrustResourceUrl(youTubeEmbedUrl(video.id))
      : null;
  });
  /** The template asks whether an item is a video; the rule lives in the model. */
  readonly youTubeVideoId = youTubeVideoId;
  readonly topStream = signal<TwitchStream | null>(null);
  readonly topStreamBusy = signal(false);
  readonly topStreamNote = signal<string | null>(null);
  readonly videos = signal<TwitchVideo[]>([]);
  /** Channels live on the picked channel/category right now. */
  readonly streams = signal<TwitchStream[]>([]);
  readonly videosBusy = signal(false);
  readonly videosNote = signal<string | null>(null);
  /** Twitch's cursor for the page after the one on screen; null on the last. */
  readonly cursor = signal<string | null>(null);
  readonly moreBusy = signal(false);

  readonly playing = signal<TwitchVideo | null>(null);
  /** A LIVE channel being watched — its embed is by login, not by video id. */
  readonly livePlaying = signal<TwitchStream | null>(null);
  readonly playerUrl = computed<SafeResourceUrl | null>(() => {
    const video = this.playing();
    if (video) {
      return this.sanitizer.bypassSecurityTrustResourceUrl(embedUrl(video.id, this.host));
    }
    const stream = this.livePlaying();
    if (stream) {
      return this.sanitizer.bypassSecurityTrustResourceUrl(
        embedChannelUrl(stream.userLogin, this.host),
      );
    }
    return null;
  });
  readonly playerTitle = computed(() => {
    const video = this.playing();
    if (video) return video.title;
    const stream = this.livePlaying();
    return stream ? `${stream.userName} — live` : '';
  });

  /** Opening a video lands the remote on the one control that gets out of it. */
  @ViewChild('playerClose') private playerClose?: ElementRef<HTMLButtonElement>;
  /** The game dialog's own way out, focused when a game is opened. */
  @ViewChild('libraryClose') private libraryClose?: ElementRef<HTMLButtonElement>;

  /**
   * Escape/Back closes the player, claimed at DOCUMENT CAPTURE on purpose: the
   * shell's own Back handler listens on `document` in the BUBBLE phase, so
   * without this a Back press on the kiosk navigated off /twitch and took the
   * picture with it.
   */
  private readonly onPlayerKey = (event: KeyboardEvent): void => {
    const playing = this.playerUrl() !== null;
    // The game details are a dialog too, and Back has to leave it before it
    // leaves the page.
    const detail = this.libraryGame() !== null;
    if (!playing && !detail) return;
    if (event.key !== 'Escape' && event.key !== 'GoBack' && event.key !== 'BrowserBack') return;
    event.preventDefault();
    event.stopPropagation();
    if (playing) this.closePlayer();
    // The video inside the dialog is a layer of its own: Back stops it first,
    // and only a second press leaves the game.
    else if (this.newsVideo()) this.stopNewsVideo();
    else this.closeLibraryGame();
  };

  /** A spoken "find X on twitch" while this page is already open. */
  private readonly onVoiceSearch = (event: Event): void => {
    const detail = (event as CustomEvent<{ query?: string }>).detail;
    const query = (detail?.query ?? '').trim();
    if (!query) return;
    this.query = query;
    void this.search();
  };

  ngOnInit(): void {
    document.addEventListener('keydown', this.onPlayerKey, true);
    window.addEventListener('voice-twitch-search', this.onVoiceSearch as EventListener);
    void this.loadStatus();
    void this.loadApps();
    void this.loadSteamThenLibrary();
    void this.loadTopGames();
    void this.loadFollows();
    void this.runAskedQuery();
  }

  ngOnDestroy(): void {
    document.removeEventListener('keydown', this.onPlayerKey, true);
    window.removeEventListener('voice-twitch-search', this.onVoiceSearch as EventListener);
  }

  private async loadStatus(): Promise<void> {
    const status = await this.bridge.twitchStatus();
    this.status.set(status);
  }

  /** The store card behind a game. A failure is a sentence, not an empty box. */
  private async loadSteam(name: string): Promise<void> {
    if (this.shellless()) return;
    this.steamBusy.set(true);
    this.steam.set(null);
    this.steamNote.set(null);
    const card = await this.bridge.steamGame(name);
    this.steamBusy.set(false);
    if (card === null) {
      this.steamNote.set(this.bridge.lastSteamError ?? 'this build cannot reach Steam');
      return;
    }
    this.steam.set(card);
  }

  /**
   * Save the machine's Steam key from this page too, because a person looking
   * at games is already here. The value goes to the shell and nowhere else, and
   * the page never reads it back — only whether one is saved.
   */
  /**
   * The games this account owns.
   *
   * ONE Steam call, so it rides the page open rather than a press; a box that
   * is not signed in is told that instead, because "sign in" and "paste a key"
   * are two different fixes.
   */
  async loadLibrary(): Promise<void> {
    if (this.shellless() || this.libraryBusy()) return;
    this.libraryBusy.set(true);
    this.libraryNote.set(null);
    const rows = await this.bridge.steamLibrary();
    this.libraryBusy.set(false);
    if (rows === null) {
      this.libraryNote.set(this.bridge.lastSteamError ?? 'this build cannot read a Steam library');
      return;
    }
    this.library.set(rows);
    this.libraryNote.set(rows.note ?? null);
    const requested = Number(this.route?.snapshot.queryParamMap.get('game'));
    const game = requested && rows.games.find(item => item.appId === requested);
    if (game) void this.openLibraryGame(game);
  }

  /**
   * Open one owned game: its Steam news beside the biggest channel streaming it
   * on Twitch right now. The two reads are independent, so they ride together
   * and a refusal on one costs only that half.
   */
  async openLibraryGame(game: SteamOwnedGame): Promise<void> {
    this.libraryGame.set(game);
    setTimeout(() => this.libraryClose?.nativeElement?.focus(), 0);
    this.news.set(null);
    this.newsNote.set(null);
    this.newsVideo.set(null);
    this.topStream.set(null);
    this.topStreamNote.set(null);
    if (this.shellless()) return;
    this.newsBusy.set(true);
    this.topStreamBusy.set(true);
    const [news, stream] = await Promise.all([
      this.bridge.steamNews(game.appId),
      this.bridge.twitchGameStream(game.name),
    ]);
    this.newsBusy.set(false);
    this.topStreamBusy.set(false);
    if (news === null) {
      this.newsNote.set(this.bridge.lastSteamError ?? 'Steam did not answer with news');
    } else {
      this.news.set(news);
      this.newsNote.set(news.note ?? null);
    }
    if (stream === null) {
      this.topStreamNote.set(
        this.bridge.lastTwitchError ?? 'Twitch has no answer for this game',
      );
    } else {
      this.topStream.set(stream);
    }
  }

  closeLibraryGame(): void {
    this.libraryGame.set(null);
    this.news.set(null);
    this.newsVideo.set(null);
    this.topStream.set(null);
    this.topStreamNote.set(null);
  }

  /**
   * A press on one announcement. A YouTube link plays here; anything else is
   * left to the anchor it already is, so the external browser still opens a
   * studio's own page.
   */
  playNewsItem(item: SteamNewsItem): void {
    const id = youTubeVideoId(item.url);
    if (!id) return;
    this.newsVideo.set({ id, title: item.title });
  }

  stopNewsVideo(): void {
    this.newsVideo.set(null);
  }

  /** Where a game's live channels live, for a box whose token is missing. */
  twitchDirectoryUrl(name: string): string {
    return `https://www.twitch.tv/directory/game/${encodeURIComponent(name)}`;
  }

  /** The account first, then — when somebody is signed in — their library. */
  private async loadSteamThenLibrary(): Promise<void> {
    await this.loadSteamAccount();
    if (this.steamAccount()?.signedIn) await this.loadLibrary();
  }

  private async loadSteamAccount(): Promise<void> {
    if (this.shellless()) return;
    const account = await this.bridge.steamAccount();
    this.steamAccount.set(account);
  }

  private async loadTopGames(): Promise<void> {
    const games = await this.bridge.twitchTopGames(12);
    this.topGames.set(games ?? []);
  }

  private async loadFollows(): Promise<void> {
    const rows = await this.bridge.twitchFollowsLive(this.profileId());
    this.follows.set(rows ?? []);
  }

  /**
   * The desktop apps this box may start. A READ, so a LAN tab can see the row
   * and the shell can answer "not installed" rather than offering a press that
   * cannot work.
   */
  private async loadApps(): Promise<void> {
    this.apps.set(await this.bridge.desktopApps());
  }

  /** One press, one allowlisted app: the id is all that crosses the bridge. */
  async launch(app: DesktopApp): Promise<void> {
    if (!app.installed || this.launching()) return;
    this.launching.set(app.id);
    this.launchNote.set(null);
    const answer = await this.bridge.desktopAppLaunch(app.id);
    this.launching.set(null);
    this.launchNote.set(
      answer ?? this.bridge.lastDesktopAppError ?? 'this build cannot start an app on this box',
    );
  }

  /**
   * Close one allowlisted app on this box. A kiosk compositor shows one
   * surface and cannot Alt-Tab, so a full-screen Steam Link has no way out of
   * its own — this press is it, and it is idempotent.
   */
  async closeApp(app: DesktopApp): Promise<void> {
    if (!app.installed || this.closing()) return;
    this.closing.set(app.id);
    this.launchNote.set(null);
    const answer = await this.bridge.desktopAppStop(app.id);
    this.closing.set(null);
    this.launchNote.set(
      answer ?? this.bridge.lastDesktopAppError ?? 'this build cannot close an app on this box',
    );
  }

  isFollowed(channelId: string): boolean {
    return this.follows().some((row) => row.channelId === channelId);
  }

  followChannel(channel: TwitchChannel): Promise<void> {
    return this.toggleFollow({
      id: channel.id,
      login: channel.login,
      name: channel.displayName,
      thumbnailUrl: channel.thumbnailUrl,
    });
  }

  /**
   * Follow a channel met while browsing a category.
   *
   * A category holds STREAMS, not channels, so the stream's own user fields are
   * the identity a local follow row is written with — and the same row the
   * channel search and the Following list already speak.
   */
  followStream(stream: TwitchStream): Promise<void> {
    return this.toggleFollow({
      id: stream.userId,
      login: stream.userLogin,
      name: stream.userName,
      thumbnailUrl: stream.thumbnailUrl,
    });
  }

  /** A category pill's colour, keyed by its place in the grid so it is stable. */
  pillTone(index: number): string {
    return `tw-pill--t${Math.abs(index) % 6}`;
  }

  unfollowRow(row: TwitchFollow): Promise<void> {
    return this.toggleFollow({
      id: row.channelId,
      login: row.login,
      name: row.displayName,
      thumbnailUrl: row.thumbnailUrl,
    });
  }

  openFollow(row: TwitchFollow): void {
    void this.loadVideos('channel', row.channelId, row.displayName || row.login);
  }

  /**
   * One press, two directions: a channel already on the list is removed, one
   * that is not is added. Both happen HERE, in the box's own store — the press
   * works with no client pair and writes nothing to Twitch.
   */
  private async toggleFollow(channel: {
    id: string;
    login: string;
    name: string;
    thumbnailUrl: string | null;
  }): Promise<void> {
    if (!channel.id || !channel.login || this.followsBusy()) return;
    this.followsBusy.set(true);
    const followed = this.isFollowed(channel.id);
    const answer = followed
      ? await this.bridge.twitchUnfollow(channel.id, this.profileId())
      : await this.bridge.twitchFollow(
          channel.id,
          channel.login,
          channel.name,
          channel.thumbnailUrl,
          this.profileId(),
        );
    this.followsBusy.set(false);
    if (answer === null) {
      this.followsNote.set(
        this.bridge.lastTwitchError ?? 'this build cannot keep Twitch follows',
      );
      return;
    }
    this.followsNote.set(null);
    await this.loadFollows();
  }

  /** `?q=` is how a link or a spoken turn hands this page its question. */
  private async runAskedQuery(): Promise<void> {
    const asked = (this.route?.snapshot.queryParamMap.get('q') ?? '').trim();
    if (!asked) return;
    this.query = asked;
    await this.search();
  }

  /**
   * Two calls, one press: Twitch's searchable nouns are people and games, and
   * the page shows both so a press does not have to guess which one was meant.
   */
  async search(): Promise<void> {
    const query = this.query.trim();
    if (!query) return;
    this.searching.set(true);
    this.error.set(null);
    this.searchedFor.set(query);
    this.channels.set([]);
    this.categories.set([]);
    this.picked.set(null);
    this.game.set(null);
    this.steam.set(null);
    this.steamNote.set(null);
    this.videos.set([]);
    this.streams.set([]);
    this.cursor.set(null);
    this.videosNote.set(null);

    const channels = await this.bridge.twitchSearchChannels(query);
    const channelError = this.bridge.lastTwitchError;
    const categories = await this.bridge.twitchSearchCategories(query);
    const categoryError = this.bridge.lastTwitchError;
    this.searching.set(false);

    if (channels === null && categories === null) {
      this.error.set(channelError ?? categoryError ?? 'Twitch did not answer');
      return;
    }
    this.channels.set(channels ?? []);
    this.categories.set(categories ?? []);
    if (channels === null || categories === null) {
      this.error.set(
        (channels === null ? channelError : categoryError) ?? 'part of the search failed',
      );
    }
  }

  openChannel(channel: TwitchChannel): void {
    void this.loadVideos('channel', channel.id, channel.displayName);
  }

  openCategory(category: TwitchCategory): void {
    void this.loadVideos('category', category.id, category.name);
  }

  /** A game from the strip: its id is the same thing a category search answers. */
  openGame(game: TwitchGame): void {
    void this.loadVideos('category', game.id, game.name);
  }

  private async loadVideos(
    kind: 'channel' | 'category',
    id: string,
    label: string,
  ): Promise<void> {
    this.picked.set({ kind, id, label });
    this.game.set(null);
    this.steam.set(null);
    this.steamNote.set(null);
    this.videos.set([]);
    this.streams.set([]);
    this.cursor.set(null);
    this.videosNote.set(null);
    this.videosBusy.set(true);
    const page =
      kind === 'channel'
        ? await this.bridge.twitchVideos({ userId: id })
        : await this.bridge.twitchVideos({ gameId: id });
    this.videosBusy.set(false);
    if (page === null) {
      this.videosNote.set(this.bridge.lastTwitchError ?? 'Twitch did not answer');
      return;
    }
    this.videos.set(page.videos);
    this.streams.set(page.streams ?? []);
    this.cursor.set(page.cursor);
    this.game.set(page.game ?? null);
    // Steam's store page follows the GAME, so only a category asks: a channel
    // carries whatever its last stream was playing, which is not its identity.
    const steamFor = page.game?.name || (kind === 'category' ? label : null);
    if (steamFor) void this.loadSteam(steamFor);
    if (page.videos.length === 0) {
      this.videosNote.set(
        kind === 'channel'
          ? 'Twitch holds no videos for this channel right now (VODs expire, and a channel may only be live).'
          : 'Twitch holds no videos for this category right now.',
      );
    }
  }

  async loadMore(): Promise<void> {
    const picked = this.picked();
    const cursor = this.cursor();
    if (!picked || !cursor) return;
    this.moreBusy.set(true);
    const page =
      picked.kind === 'channel'
        ? await this.bridge.twitchVideos({ userId: picked.id, cursor })
        : await this.bridge.twitchVideos({ gameId: picked.id, cursor });
    this.moreBusy.set(false);
    if (page === null) {
      this.videosNote.set(this.bridge.lastTwitchError ?? 'Twitch did not answer');
      return;
    }
    // Dedupe by id: a page can overlap the previous one while the list shifts
    // under the cursor, and a repeated tile is not a second video.
    this.videos.update((list) => {
      const seen = new Set(list.map((video) => video.id));
      return [...list, ...page.videos.filter((video) => !seen.has(video.id))];
    });
    this.cursor.set(page.cursor);
  }

  play(video: TwitchVideo): void {
    if (!playable(video)) return;
    this.livePlaying.set(null);
    this.playing.set(video);
    setTimeout(() => this.playerClose?.nativeElement?.focus(), 0);
  }

  /** Watch a live channel — the embed is by `user_login`, not a video id. */
  watchLive(stream: TwitchStream): void {
    if (!stream.userLogin) return;
    this.playing.set(null);
    this.livePlaying.set(stream);
    setTimeout(() => this.playerClose?.nativeElement?.focus(), 0);
  }

  closePlayer(): void {
    this.playing.set(null);
    this.livePlaying.set(null);
  }

  hideThumb(event: Event): void {
    const image = event.target as HTMLImageElement | null;
    if (image) image.style.display = 'none';
  }

  // Template helpers: the model owns the words, these only bind them.
  readonly durationLabel = durationLabel;
  readonly playtimeLabel = playtimeLabel;
  readonly kindLabel = kindLabel;
  readonly viewsLabel = viewsLabel;
  readonly viewersLabel = viewersLabel;
  readonly playable = playable;
  readonly igdbLabel = igdbLabel;
  readonly playersLabel = playersLabel;
  readonly platformLabel = platformLabel;
}
