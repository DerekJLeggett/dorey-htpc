import { Component, ChangeDetectionStrategy, untracked } from '@angular/core';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { AiAskComponent } from '../ai-ask/ai-ask.component';
import { tvShowAiContext } from '../../services/ai-context.util';
import { ChannelInfoCardComponent } from '../channel-info-card/channel-info-card.component';
import { DatePipe, CommonModule } from '@angular/common';
import { signal, computed, inject, viewChild } from '@angular/core';
import { VideoControlsComponent } from '../video-controls/video-controls.component';
import { ChannelEpgTimelineDto } from '../../models/iptv-channel.model';
import { EpgEntry } from '../../models/epg-entry.model';
import { LocaleService } from '../../services/locale.service';
import { UiStateService } from '../../services/ui-state.service';
import { EpgService } from '../../services/epg.service';
import { DomSanitizer } from '@angular/platform-browser';
import { ViewChild, ElementRef, HostListener } from '@angular/core';
import Hls from 'hls.js';
import { NgZone, effect } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { WebcodecsHlsRecordingService } from '../../services/webcodecs-hls-recording.service';
import { IptvRecordingSchedulerService, SeriesCandidate } from '../../services/iptv-recording-scheduler.service';
import { saveRecordingMeta } from '../../services/recording-meta.util';
import { RecordConflictPanel, recordConflictPanel } from '../../services/record-conflict.util';
import { NativeMediaService, SD_OTA_LINEUP, IptvCountry, IptvStation, LivePsipChannel } from '../../services/native-media.service';
import { formatPsipStarts, pickPsipChannel } from './live-psip.util';
import { guideAiringAt, psipAgreesWithGuide } from './psip-guide.util';
import { nextEpgSelection } from './epg-nav.util';
import { guideNeedsRefresh, guideRefreshHours } from './guide-refresh.util';
import { tvAiringCategory } from './tv-category.util';
import {
  collectUpcomingMovies,
  isMovieOnNow,
  movieGenreBuckets,
  type UpcomingMovie,
} from './upcoming-movies.util';
import { ProfileService } from '../../services/profile.service';
import { BrowserCapabilitiesService } from '../../services/browser-capabilities.service';
import { CaptureToastService } from '../../services/capture-toast.service';
import { resolveBackendUrl, normalizeBroadcastChannelUrl, isAtscChannelUrl } from '../../services/playback-url.util';
import { isNativeShell } from '../../services/native-http.util';
import { isLanClient } from '../../services/platform-info';
import { bustPlaylistCache } from '../../services/hls-playlist-cache.util';
import {
  hlsFailureMessage,
  isRetriableHlsFailure,
  stalledStreamMessage,
  stallWatchApplies,
  STALL_AFTER_MS,
  STALL_RECONNECT_MAX,
  STALL_WINDOW_MS,
  type HlsFailureLike,
} from '../../services/hls-failure.util';
import { anchorHlsFragments, isEncodedAssetPlaylist } from '../../services/hls-fragment-anchor.util';
import { initSegmentDroppedAudio, initSegmentDroppedVideo } from './hls-audio.util';
import { audioRenditionLabel } from './audio-rendition.util';
import {
  defaultRenditionStorage,
  readAudioRendition,
  saveAudioRendition,
} from './audio-rendition-preference';
import {
  clearChannelCodecNote,
  clearChannelDirect,
  codecDisplayName,
  codecNoteKey,
  conversionBadgeLabel,
  defaultCodecNoteStorage,
  markChannelDirect,
  mergeCodecNotes,
  readChannelCodecNotes,
  readDirectMarks,
  probedVideoConversion,
  readProbedCodecNotes,
  saveChannelCodecNote,
  type ChannelCodecNote,
  type ConversionKind,
} from './channel-codec-notes';
import { describeConflictHeadline, describeTunerConflict } from '../../services/tuner-conflict.util';
import { scheduleReasonText } from '../../services/capture-stop.util';
import {
  enrichBroadcastRows,
  isSdMappedStationId,
  mergeSdBroadcastRows,
  sdBroadcastTimelines,
  SdMappedChannelInfo,
} from './sd-broadcast-channels';
import type { SdCelebrity, SdStationInfo } from '../../services/native-media.service';
import { LiveSessionLeaseService } from '../../services/live-session-lease.service';
import { imageDataUrl } from './image-payload.util';
import {
  channelSourceTitle as guideAwareSourceTitle,
  guideGapReason,
  guideProvenanceLabel,
} from './guide-provenance.util';
import {
  catalogCategoryFacets,
  catalogCategoryLabel,
  catalogLanguageFacets,
  filterCatalogStations,
  hasCatalogFilters,
} from './catalog-filters';

/** Locale params for the EPG timeline; ISO 639-3 language codes are expected by the backend. */
const ISO6393_BY_CODE2: Record<string, string> = {
  en: 'eng', fr: 'fra', es: 'spa', de: 'deu', it: 'ita', pt: 'por',
  ru: 'rus', ja: 'jpn', zh: 'zho', ko: 'kor', ar: 'ara', hi: 'hin',
  nl: 'nld', sv: 'swe', no: 'nor', da: 'dan', fi: 'fin', pl: 'pol',
  tr: 'tur', he: 'heb'
};

/** Friendly names for the common ISO 639-3 catalog codes (fallback: raw code). */
const LANGUAGE_NAMES: Record<string, string> = {
  eng: 'English', fra: 'French', spa: 'Spanish', deu: 'German', ita: 'Italian',
  por: 'Portuguese', rus: 'Russian', jpn: 'Japanese', zho: 'Chinese', kor: 'Korean',
  ara: 'Arabic', hin: 'Hindi', nld: 'Dutch', swe: 'Swedish', nor: 'Norwegian',
  dan: 'Danish', fin: 'Finnish', pol: 'Polish', tur: 'Turkish', heb: 'Hebrew',
  ell: 'Greek', ces: 'Czech', hun: 'Hungarian', ron: 'Romanian', ukr: 'Ukrainian',
  bul: 'Bulgarian', srp: 'Serbian', hrv: 'Croatian', slk: 'Slovak', vie: 'Vietnamese',
  tha: 'Thai', ind: 'Indonesian', msa: 'Malay', ben: 'Bengali', urd: 'Urdu',
  tam: 'Tamil', tel: 'Telugu', mar: 'Marathi', pan: 'Punjabi', cat: 'Catalan',
};

/** ISO 639-3 code for the browser/OS UI language (e.g. "en-US" -> "eng"). */
function browserIso6393Language(): string {
  const primary = (typeof navigator !== 'undefined' ? navigator.language : '')
    .split('-')[0]?.toLowerCase() ?? '';
  if (!primary) { return ''; }
  return ISO6393_BY_CODE2[primary] ?? primary;
}

/** Label for a catalog language code in the filter select. */
function languageLabel(code: string): string {
  const name = LANGUAGE_NAMES[code.toLowerCase()];
  return name ? `${name} (${code})` : code;
}

const CATEGORY_COLORS: Record<string, string> = {
  'News': '#e53935',      // Red
  'Sports': '#43a047',    // Green
  'Movies': '#1e88e5',    // Blue
  'Kids': '#fbc02d',      // Yellow
  'Music': '#8e24aa',     // Purple
  'Documentary': '#00897b', // Teal
  'Lifestyle': '#fb8c00', // Orange
  'Education': '#3949ab', // Indigo
  'Shopping': '#c62828',  // Dark Red
  'Weather': '#00acc1',   // Cyan
  'Religious': '#6d4c41', // Brown
  'Travel': '#7cb342',    // Light Green
  'Comedy': '#f06292',    // Pink
  'Drama': '#5e35b1',     // Deep Purple
  'Classic': '#757575',   // Grey
  // Add more categories as needed
};

@Component({
  selector: 'app-iptv-viewer',
  standalone: true,
  imports: [CommonModule, DatePipe, ProxiedArtworkDirective, ChannelInfoCardComponent, VideoControlsComponent, AiAskComponent],
  templateUrl: './iptv-viewer.component.html',
  styleUrls: ['./iptv-viewer.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IptvViewerComponent {
  /**
   * Open "About this channel" card (Wikipedia + the channel's own site).
   * Null when closed. The card resolves the TELEVISION article itself, so a
   * call sign shared with a radio station shows the right station here.
   */
  readonly channelInfoName = signal<string | null>(null);

  openChannelInfo(name: string | null | undefined, event?: Event): void {
    event?.stopPropagation();
    event?.preventDefault();
    const label = (name ?? '').trim();
    if (!label) {
      return;
    }
    this.channelInfoName.set(label);
  }

  closeChannelInfo(): void {
    this.channelInfoName.set(null);
  }

  private legendHideTimer: ReturnType<typeof setTimeout> | null = null;
  private hlsManifestRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private hlsManifestRetryCount = 0;
  // OTA playlist poller state (see pollUnhealthyOtaPlaylist).
  private otaPollTimer: ReturnType<typeof setTimeout> | null = null;
  private otaPollNoLockCount = 0;
  private readonly HLS_MANIFEST_MAX_RETRIES = 6;
  private readonly HLS_MANIFEST_RETRY_BASE_DELAY_MS = 1000;
  /** Smooth-scroll lock while a favorite toggle restores the grid position
   *  (WebKitGTK resets container scrollTop when a sticky cell re-renders). */
  private favoriteScrollRestore = 0;
  private favoriteScrollRestoreTimer: ReturnType<typeof setTimeout> | null = null;
  // Signal for showing/hiding the IPTV settings (hamburger) menu
  showSettingsMenu = signal<boolean>(false);
  ngAfterViewInit(): void {
    // Auto-focus the EPG grid table for keyboard navigation
    if (this.epgGridTableRef?.nativeElement) {
      this.epgGridTableRef.nativeElement.focus();
    }
    this.bindPlayerChromeAutohide();
  }

  ngOnDestroy(): void {
    if (this.nowTimer) {
      clearInterval(this.nowTimer);
      this.nowTimer = null;
    }
    if (this.legendHideTimer) {
      clearTimeout(this.legendHideTimer);
      this.legendHideTimer = null;
    }
    if (this.playerIdleTimer) {
      clearTimeout(this.playerIdleTimer);
      this.playerIdleTimer = null;
    }
    for (const [name, fn] of this.playerActivityListeners) {
      window.removeEventListener(name, fn, true);
    }
    this.playerActivityListeners = [];
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.resetHlsManifestRetryState();
    // HLS cleanup + stop any native media session (timeshift/live).
    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }
    this.stopActiveBackendPlayback('component-destroy');
    // A running native capture is NOT stopped here: like radio recordings, it
    // keeps going with the view gone (that's the point of native capture).
    // Only the local elapsed timer belongs to this component instance.
    this.stopNativeRecordingTimer();
    if ((this as any).stopPlayback) {
      (this as any).stopPlayback();
    }
  }

  // --- IPTV/Broadcast/Lineup mode toggle ---
  // 'iptv', 'broadcast', or 'lineup'. Lineup (★ favorites from both sources)
  // is where every visit starts: it's the user's subscribed channel list.
  // Browsing the country catalog is a per-session choice, never restored.
  channelMode = signal<'iptv' | 'broadcast' | 'lineup'>('lineup');

  // Signal for broadcast channels EPG data
  broadcastChannelsEpgTimeline = signal<ChannelEpgTimelineDto[]>([]);
  broadcastChannelsLoading = signal(false);
  broadcastChannelsError = signal<string | null>(null);
  /** Broadcast EPG rows synthesized from the local SD capture (SD-mapped ids). */
  sdBroadcastChannels = signal<ChannelEpgTimelineDto[]>([]);
  /** Fetch in flight for the local SD capture guide (shared, once per session). */
  private sdGuideLoad: Promise<boolean> | null = null;
  /** Resolved OTA lineup from the capture status (about's preference rule). */
  private sdResolvedLineup: string | null = null;
  /** Capture's last lineup-download stamp — drives the freshness badge. */
  sdGuideStaleness = signal<{ stamp: string | null; ageDays: number | null } | null>(null);

  /** True when the local capture is stale (≥3 days old or undated). */
  sdGuideStale(): boolean {
    const s = this.sdGuideStaleness();
    return s === null || s.ageDays === null || s.ageDays >= 3;
  }

  /** Badge label: capture age in days, or the raw stamp when undated. */
  sdGuideStalenessLabel(): string | null {
    const s = this.sdGuideStaleness();
    if (!s) { return null; }
    if (s.ageDays !== null) {
      return `SD guide: ${s.ageDays === 0 ? 'today' : `${s.ageDays}d old`}`;
    }
    return s.stamp ? `SD guide: ${s.stamp}` : null;
  }
  mappedBroadcastStationIds = signal<Set<string>>(new Set());
  mappedBroadcastChannelUrls = signal<Map<string, string>>(new Map());
  mappedBroadcastLoading = signal(false);
  /** SD capture station identities: brand name ("Grit") + station logo per
   *  `<callsign>.us@SD` id — applied onto guide rows in activeChannels. */
  sdStationInfoMap = signal<Map<string, SdStationInfo>>(new Map());
  lineupChannelsLoading = signal(false);

  // Computed: lineup station IDs — channels the user has starred (★),
  // whether IPTV or broadcast. Admin-mapped stations are NOT auto-included;
  // they appear under the Broadcast tab until starred.
  lineupStationIds = computed<Set<string>>(() => {
    return new Set<string>(this.favoriteIds());
  });

  /** First IPTV timeline response has landed (loads may pend/reload; this
   *  only marks "the catalog answered at least once"). */
  private iptvTimelineLoaded = signal(false);
  /** The one-shot local SD capture guide load finished (success or miss). */
  private sdGuideSettled = signal(false);

  /**
   * Favorited ids that matched no row even after both sources settled: the
   * channel is gone from the upstream catalog (the provider dropped it —
   * e.g. iptv-org rebuilds) but the star persisted in the favorites store.
   * They render as inert "no longer in the guide" rows so a dead favorite
   * stays VISIBLE and unstar-able instead of silently vanishing from the
   * lineup (the pre-fix behavior this replaces).
   */
  /**
   * Diagnostics for the dead-favorite synthesis, mirrored onto the grid as
   * data-ghost-diag (manual debugging aid — inspect from any client):
   * mode|iptvLoaded|broadcastLoading|sdGuidePending|favCount|resolvedCount|ghostCount
   */
  ghostDiag = computed(() => {
    const favorites = this.lineupStationIds();
    const resolved = this.activeChannels();
    const rowCount = resolved.filter((c) =>
      favorites.has(String((c as any)?.stationId ?? '').trim())).length;
    return [
      this.channelMode(),
      this.iptvTimelineLoaded(),
      this.broadcastChannelsLoading(),
      this.sdGuideLoad !== null && !this.sdGuideSettled(),
      favorites.size,
      rowCount,
      this.ghostLineupChannels().length,
    ].join('|');
  });

  ghostLineupChannels = computed<ChannelEpgTimelineDto[]>(() => {
    if (this.channelMode() !== 'lineup') { return []; }
    if (!this.iptvTimelineLoaded() || this.broadcastChannelsLoading()) { return []; }
    if (this.sdGuideLoad && !this.sdGuideSettled()) { return []; }
    const resolved = new Set<string>();
    for (const c of this.activeChannels()) {
      const id = String((c as any)?.stationId ?? '').trim();
      if (id.length > 0) { resolved.add(id); }
    }
    const ghosts: ChannelEpgTimelineDto[] = [];
    for (const raw of this.lineupStationIds()) {
      const sid = String(raw).trim();
      if (sid.length > 0 && !resolved.has(sid)) {
        // The favorites store never carries these channel names — the id is
        // the honest label. isWorking stays true so the generic row filters
        // keep it; `unavailable` drives the gray "no longer in guide" note.
        //
        // The gap cell would otherwise say a bare "No guide data for this
        // channel" — the same words a channel whose lineup lacks it gets — on
        // a row that has no identity at all. Say which of the two namespaces
        // dropped it, because that decides the fix.
        const gap = /@sd$/i.test(sid)
          ? 'this broadcast id is not in the current scan — rescan the band, or unstar it'
          : 'no catalog record carries this id any more — re-star the station from the IPTV tab, or unstar it';
        ghosts.push({ stationId: sid, channelName: sid, epg: [], isWorking: true, unavailable: true, guideGap: gap });
      }
    }
    return ghosts;
  });

  // Computed: base channel source based on current mode
  private activeChannels = computed(() => {
    const mode = this.channelMode();
    if (mode === 'iptv') return this.channelsEpgTimeline();
    try {
      if (mode === 'broadcast') return enrichBroadcastRows(
        mergeSdBroadcastRows(
          this.broadcastChannelsEpgTimeline(),
          this.sdBroadcastChannels(),
        ),
        this.sdStationInfoMap(),
      );
      // 'lineup': combine IPTV and broadcast data sources
      return [...this.channelsEpgTimeline(), ...enrichBroadcastRows(
        mergeSdBroadcastRows(
          this.broadcastChannelsEpgTimeline(),
          this.sdBroadcastChannels(),
        ),
        this.sdStationInfoMap(),
      )];
    } catch (err) {
      // A transient evaluation failure (observed as a one-off signals-poll
      // TypeError under the dev server's on-demand compilation) must not
      // abort the render cycle — zoneless, one throw blanks the EPG grid
      // until the next successful poll. Degrade to the IPTV source; the
      // next dependency change recomputes through the normal path.
      console.warn('[IPTV] broadcast EPG combine failed; degrading to IPTV source', err);
      return this.channelsEpgTimeline();
    }
  });

  // CORS no longer has a surface here: every media and data request goes
  // through the Tauri HTTP plugin (the shell, or the LAN gateway on another
  // device), so a stream is never "browser-restricted" and there is nothing to
  // badge, hide or probe for. The old 🚫 badge, its "Restricted hidden/shown"
  // toggle and the `iptv_hide_cors_restricted` preference are gone with it.

  // Computed: channels rendered in the UI after filtering and sorting
  displayedChannels = computed(() => {

    let result = [...this.activeChannels()];

    if (this.channelMode() === 'iptv') {
      result = filterCatalogStations(result, this.catalogStationsById, {
        query: this.catalogSearch(),
        category: this.catalogCategory(),
        language: this.catalogLanguage(),
        epgOnly: this.catalogEpgOnly(),
        epgStationIds: this.catalogEpgCoveredIds() ?? undefined,
      });
    }

    if (this.channelMode() === 'lineup') {
      const lineupIds = this.lineupStationIds();
      result = result.filter((c) => {
        const stationId = String((c as any)?.stationId ?? '').trim();
        return stationId.length > 0 && lineupIds.has(stationId);
      });
      // Dead favorites (id no longer in any source) still show — grayed,
      // removable rows; hiding them made users think favorites were lost.
      result = result.concat(this.ghostLineupChannels());
    }

    const search = this.searchQuery().toLowerCase();
    if (search) {
      result = result.filter(c =>
        (c.channelName ?? '').toLowerCase().includes(search)
      );
    }

    // Category filter: keep only channels airing the selected category in the
    // current time window (each channel's epg array is already window-scoped
    // by the backend timeline endpoint).
    // Guide genre chips only apply to rows with EPG. Catalog station rows
    // carry no airings, so a category left selected in another mode must not
    // blank the station browser; its own category select handles that.
    const category = this.selectedCategory();
    if (category && this.channelMode() !== 'iptv') {
      result = result.filter((channel) => this.channelAirsSelectedCategory(channel, category));
    }

    result = result.filter((channel) => channel.isWorking === undefined || channel.isWorking === null || channel.isWorking !== false);

    const sortBy = this.sortBy();
    result.sort((a, b) => {
      if (sortBy === 'name') {
        return (a.channelName ?? '').localeCompare(b.channelName ?? '');
      }
      return 0;
    });

    return result;
  });

  // Fetch broadcast channels EPG data
  // Sequence guard: the mapped request is fired after the unfiltered one when
  // switching to broadcast mode, and its (smaller) response usually lands
  // first. Without a guard the stale unfiltered response would arrive later
  // and overwrite the mapped timeline.
  private broadcastRequestSeq = 0;
  /** Hours of broadcast EPG rows the last load delivered — widened guide
   *  windows refetch deeper before the grid gaps reappear. */
  private broadcastChannelsEpgHours = signal(0);
  loadBroadcastChannelsEpg(lineupId: string = 'USA-AMZPV-X', hours: number = 4) {
    // Cover the rendered grid depth (offset + widened window), so a
    // horizontally scrolled guide still has broadcast rows.
    const needHours = Math.ceil((this.timelineOffset() + this.guideWindowHalfHours()) / 2) + 1;
    hours = Math.max(hours, needHours);
    if (this.broadcastChannelsEpgTimeline().length > 0 && hours <= this.broadcastChannelsEpgHours()) {
      return; // rows already cover this depth; no refetch
    }
    this.broadcastChannelsLoading.set(true);
    this.broadcastChannelsError.set(null);
    const mappedStationIds = Array.from(this.mappedBroadcastStationIds()).sort();
    if (mappedStationIds.length === 0 && this.mappedBroadcastLoading()) {
      // Mappings are still loading; loadMappedBroadcastStationIds() re-invokes
      // this method with the real id list. Skip the whole-catalog fallback.
      return;
    }
    // SD-mapped scan channels never exist in the public EPG catalog — load
    // their guide from the local capture in parallel; the merge happens in
    // the activeChannels computed. Fire-and-forget: a capture miss just
    // leaves those ids with no row (same as before this existed).
    void this.ensureSdBroadcastChannels();
    if (mappedStationIds.length === 0) {
      // Mapped-only broadcast guide: with no scanned+mapped tuner stations
      // there is nothing to show — the whole XMLTV catalog (thousands of
      // non-local stations) must NOT appear as a fallback.
      this.broadcastChannelsEpgTimeline.set([]);
      this.broadcastChannelsLoading.set(false);
      return;
    }
    const request$ = this.epgService.getMappedBroadcastChannelEpgTimelines(mappedStationIds, lineupId, hours);

    const seq = ++this.broadcastRequestSeq;
    request$.subscribe({
      next: (data: ChannelEpgTimelineDto[]) => {
        if (seq !== this.broadcastRequestSeq) { return; }
        this.broadcastChannelsEpgTimeline.set(data);
        this.broadcastChannelsEpgHours.set(hours);
        this.broadcastChannelsLoading.set(false);
      },
      error: (err) => {
        if (seq !== this.broadcastRequestSeq) { return; }
        this.broadcastChannelsError.set('Failed to load broadcast channels.');
        this.broadcastChannelsLoading.set(false);
        console.error('[BroadcastEPG] Failed to load:', err);
      }
    });
  }

  /**
   * The mapped scan rows whose station id lives in the local SD capture.
   * Non-SD ids (public guide ids, legacy jar rows) are excluded — those
   * come from the mapped-epg request like they always did.
   */
  private sdMappedChannelInfos(): SdMappedChannelInfo[] {
    const urls = this.mappedBroadcastChannelUrls();
    const infos: SdMappedChannelInfo[] = [];
    for (const stationId of this.mappedBroadcastStationIds()) {
      if (!isSdMappedStationId(stationId)) { continue; }
      infos.push({
        stationId,
        channelName: null,
        channelNumber: null,
      });
    }
    return infos;
  }

  /**
   * Load the local SD capture guide and synthesize timeline rows for the
   * SD-mapped scan channels. No-op when there are no SD mappings, the shell is
   * absent, or a load already ran — unless `force`, which is what a guide left
   * open uses: those rows are anchored to the moment they were read, so only a
   * fresh read moves them back into the current window.
   */
  private async ensureSdBroadcastChannels(force = false): Promise<void> {
    // One load at a time (a forced re-read must not race the first one).
    if (this.sdGuideLoad && !this.sdGuideSettled()) {
      return;
    }
    if (!force && (this.sdBroadcastChannels().length > 0 || this.sdGuideLoad)) {
      return;
    }
    if (this.sdMappedChannelInfos().length === 0 || !this.nativeMedia.available) {
      // No capture work will ever start (no mappings / not the shell): the
      // SD-guide outcome is settled — the ghost-lineup guard must not wait
      // on a flag that this path would otherwise never set (LAN shim pages
      // report nativeMedia unavailable and dead favorites never rendered).
      this.sdGuideSettled.set(true);
      return;
    }
    this.sdGuideLoad = (async () => {
      try {
        let lineup = this.sdResolvedLineup;
        if (!lineup) {
          const status = await this.nativeMedia.sdEpgStatus();
          // Prefer the user's actual OTA lineup (USA-OTA-85345); fall back
          // to any OTA lineup in the capture, then the first entry. A
          // satellite lineup would add thousands of irrelevant channels.
          const ota = status?.lineups.filter((l) => l.lineup.includes('OTA')) ?? [];
          const preferred = ota.find((l) => l.lineup === SD_OTA_LINEUP)
            ?? ota[0]
            ?? status?.lineups[0];
          lineup = preferred?.lineup ?? null;
          this.sdResolvedLineup = lineup;
          this.sdGuideStaleness.set({
            stamp: status?.lastDownloaded ?? null,
            ageDays: status?.ageDays ?? null,
          });
        }
        if (!lineup) { return false; }
        // Guide rows + station identities (brand/logo) come from the same
        // capture; fetch both. A station-list miss just leaves the rows with
        // the capture's raw labels.
        // Only the SD-mapped stations' guide rows leave the shell — the
        // viewer joins mapped ids exclusively, so the rest of the lineup's
        // schedules would be 16 MB of dead weight on the LAN IPC bridge.
        const [guide, stations] = await Promise.all([
          this.nativeMedia.fetchSdEpg(
            lineup,
            null,
            this.sdMappedChannelInfos().map((info) => info.stationId),
          ),
          this.nativeMedia.sdEpgStations(lineup).catch(() => null),
        ]);
        if (!guide) { return false; }
        if (stations) {
          this.sdStationInfoMap.set(
            new Map(stations.map((s) => [s.stationId.trim().toLowerCase(), s])),
          );
        }
        this.sdBroadcastChannels.set(
          sdBroadcastTimelines(guide, this.sdMappedChannelInfos(), Date.now(), this.sdStationInfoMap()),
        );
        return true;
      } catch (err) {
        console.warn('[BroadcastEPG] SD capture guide load failed', err);
        return false;
      }
    })();
    // The rows are being re-read: withhold the ghost-lineup verdict until it
    // lands (the same state the session's first load runs in).
    this.sdGuideSettled.set(false);
    await this.sdGuideLoad;
    this.sdGuideSettled.set(true);
  }

  // Handler for toggle switch
  onToggleChannelMode(mode: 'iptv' | 'broadcast' | 'lineup') {
    this.channelMode.set(mode);
    if (mode === 'broadcast') {
      // Clear IPTV data to force refresh if switching back
      this.channelsEpgTimeline.set([]);
      this.epgTimelineMap.set({});
      if (this.mappedBroadcastStationIds().size === 0) {
        this.loadMappedBroadcastStationIds();
      }
      this.loadBroadcastChannelsEpg();
    } else if (mode === 'lineup') {
      // Lineup is ALWAYS favorites + their own guide — never the country
      // list left behind by the IPTV browser (which has no EPG).
      void this.loadLineupEpg();
      if (this.broadcastChannelsEpgTimeline().length === 0) {
        if (this.mappedBroadcastStationIds().size === 0) {
          this.loadMappedBroadcastStationIds();
        } else {
          this.loadBroadcastChannelsEpg();
        }
      }
    } else {
      // Clear broadcast data to force refresh if switching back
      this.broadcastChannelsEpgTimeline.set([]);
      this.loadIptvChannelsAndEpg();
    }

  }
  // Handle program cell click to update selection
  onProgramCellClick(rowIdx: number, colIdx: number, slot: any, timeline: any): void {
    this.selectedRow.set(rowIdx);
    this.selectedCol.set(colIdx);
    this.isChannelColumnSelected.set(false);
    // Optionally open modal or show details
    // this.openSelectedProgramModal(rowIdx, colIdx);
  }
  /**
   * Load the self-contained station catalog for the selected country — no
   * EPG: station identity, logo and stream URLs only. Guide data is collected
   * later, for favorites only (My Lineup).
   */
  async loadCatalog(country: string = this.catalogCountry()): Promise<void> {
    const code = (country || 'US').trim().toUpperCase();
    const seq = ++this.catalogRequestSeq;
    this.catalogCountry.set(code);
    this.catalogLoading.set(true);
    this.catalogError.set(null);
    this.catalogEpgCoveredIds.set(null);
    this.catalogEpgLineups.set([]);
    this.catalogEpgCoverageError.set(null);
    this.catalogEpgCoverageLoading.set(false);
    const stations = await this.nativeMedia.iptvCatalogStations(code);
    // A newer country load won the race — drop this stale response.
    if (seq !== this.catalogRequestSeq) {
      return;
    }
    this.catalogLoading.set(false);
    if (!stations) {
      this.catalogError.set('Station catalog unavailable in this build.');
      return;
    }
    this.catalogStationsById = new Map(stations.map((s) => [s.id, s]));
    this.catalogStations.set(stations);
    this.catalogLogoCandidateIndex.set(new Map());
    this.logoFailed.set(new Set());
    this.catalogEpgCoveredIds.set(null);
    this.catalogEpgCoverageError.set(null);
    if (stations.length > 0) {
      void this.loadCatalogEpgAvailability(stations, seq);
    } else {
      this.catalogEpgCoverageLoading.set(false);
    }
    // A late response must not overwrite My Lineup with the country list.
    if (this.channelMode() !== 'iptv') {
      return;
    }
    const rows = stations.map((s) => this.stationToTimeline(s));
    this.channelsEpgTimeline.set(rows);
    this.iptvTimelineLoaded.set(true);
  }

  private async loadCatalogEpgAvailability(stations: IptvStation[], seq: number): Promise<void> {
    this.catalogEpgCoverageLoading.set(true);
    try {
      const availability = await this.nativeMedia.iptvEpgAvailability(stations.map((s) => s.id));
      if (seq !== this.catalogRequestSeq) {
        return;
      }
      if (!availability) {
        throw new Error('The local guide availability check is unavailable.');
      }
      this.catalogEpgCoveredIds.set(new Set(availability.coveredStationIds));
      this.catalogEpgLineups.set(availability.lineups);
    } catch (error) {
      if (seq !== this.catalogRequestSeq) {
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      this.catalogEpgCoverageError.set(`Could not check guide availability: ${detail}`);
    } finally {
      if (seq === this.catalogRequestSeq) {
        this.catalogEpgCoverageLoading.set(false);
      }
    }
  }

  async setDisplayedFavorites(on: boolean): Promise<void> {
    if (this.catalogFavoriteBulkBusy()) {
      return;
    }
    const displayed = this.displayedChannels();
    const favorites = this.favoriteIds();
    const changed = [...new Set(displayed
      .map((channel) => String(channel.stationId ?? '').trim())
      .filter((id) => id && favorites.has(id) !== on))];
    if (changed.length === 0) {
      return;
    }

    this.catalogFavoriteBulkBusy.set(true);
    this.catalogFavoriteBulkError.set(null);
    try {
      if (this.nativeMedia.available) {
        const saved = await this.nativeMedia.iptvFavoritesSetMany(
          changed,
          on,
          this.profiles.activeProfileId(),
        );
        if (!saved) {
          throw new Error('The favorite changes could not be saved.');
        }
      }

      const updated = new Set(favorites);
      for (const id of changed) {
        if (on) {
          updated.add(id);
        } else {
          updated.delete(id);
        }
      }
      this.favoriteIds.set(updated);
      this.writeFavoriteIds(updated);

      if (on) {
        void this.refreshEpgIfStale(changed, true)
          .then((refreshed) => {
            if (refreshed && this.channelMode() === 'lineup') {
              return this.loadLineupEpg();
            }
            return undefined;
          })
          .catch((error) => console.warn('[IPTV] Bulk favorite guide collection failed:', error));
      } else {
        void this.nativeMedia.iptvEpgForget(changed).catch((error) => {
          console.warn('[IPTV] Bulk favorite guide cleanup failed:', error);
          this.catalogFavoriteBulkError.set('Favorites were removed, but saved guide data could not be cleared.');
        });
        if (this.channelMode() === 'lineup') {
          void this.loadLineupEpg();
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.catalogFavoriteBulkError.set(detail);
    } finally {
      this.catalogFavoriteBulkBusy.set(false);
    }
  }

  private writeFavoriteIds(ids: ReadonlySet<string>): void {
    try {
      localStorage.setItem('iptv_favorites', JSON.stringify([...ids]));
    } catch { /* private mode */ }
  }

  /** Catalog station → the shape the grid/list components already consume. */
  private stationToTimeline(station: IptvStation): ChannelEpgTimelineDto {
    return {
      stationId: station.id,
      channelName: station.name,
      logoUrl: station.logo ?? undefined,
      logoCandidates: station.logoCandidates?.length
        ? station.logoCandidates
        : station.logo ? [station.logo] : [],
      streamUrl: station.streamUrl ?? undefined,
      isWorking: true,
      epg: [],
    };
  }

  /**
   * Load countries + the locale's station list, then (when My Lineup is the
   * active view) paint the starred channels and collect their guide in the
   * background. Kept separate so `ngOnInit` stays synchronous.
   */
  private async bootstrapCatalog(): Promise<void> {
    const countries = await this.nativeMedia.iptvCatalogCountries();
    if (countries?.length) {
      this.catalogCountries.set(countries);
      const locale = (this.locale.countryCode() || 'us').toUpperCase();
      this.catalogCountry.set(countries.some((c) => c.code === locale) ? locale : countries[0].code);
    }
    await this.loadCatalog(this.catalogCountry());
    if (this.channelMode() === 'lineup') {
      await this.loadLineupEpg();
    }
  }

  /**
   * IPTV channels in My Lineup: favorites resolved through the local catalog,
   * with guide rows read from the local favorites-only EPG store. No central
   * API call — the guide is collected on the device.
   */
  private async loadLineupEpg(hours: number = 12): Promise<void> {
    // Resolve favorites against the WHOLE catalog: stars keep working while
    // the station browser lists some other country. Broadcast favorites are
    // not in this catalog and resolve to no ids (their rows come from the
    // scanned-stations source instead).
    const favoriteIds = [...this.lineupStationIds()];
    const stations = favoriteIds.length
      ? ((await this.nativeMedia.iptvCatalogStationsByIds(favoriteIds)) ?? [])
      : [];
    // Switched away while resolving? Don't clobber the country browser.
    if (this.channelMode() !== 'lineup') {
      return;
    }
    const ids = stations.map((s) => s.id);
    const logoCandidatesById = new Map(
      stations.map((station) => [
        station.id,
        station.logoCandidates?.length ? station.logoCandidates : station.logo ? [station.logo] : [],
      ]),
    );
    if (ids.length === 0) {
      // No shell catalog to resolve ids: a plain browser has no bundled
      // snapshot, so this is the only source of station names + guide there.
      // Without it My Lineup renders bare ids with no channel identity.
      if (!isNativeShell()) {
        await this.loadLineupFromPublicApi(favoriteIds, hours);
        return;
      }
      this.channelsEpgTimeline.set([]);
      this.epgTimelineMap.set({});
      this.iptvTimelineLoaded.set(true);
      this.markGuideLoaded(hours);
      return;
    }
    const paint = async (): Promise<void> => {
      const timeline = await this.nativeMedia.iptvEpgTimeline(ids, hours);
      const rows: ChannelEpgTimelineDto[] = (timeline ?? []).map((t) => ({
        stationId: t.stationId,
        channelName: t.channelName,
        logoUrl: t.logoUrl ?? undefined,
        logoCandidates: logoCandidatesById.get(t.stationId),
        streamUrl: t.streamUrl ?? undefined,
        isWorking: t.isWorking,
        epg: t.epg as unknown as ChannelEpgTimelineDto['epg'],
        // Provenance travels with the row, so a gap can say WHY it is empty
        // and a covered row can name the lineup its guide came from.
        guideSource: t.guideSource ?? null,
        guideGap: t.guideGap ?? null,
      }));
      this.channelsEpgTimeline.set(rows);
      const map: Record<string, EpgEntry[]> = {};
      for (const row of rows) {
        if (row.stationId) {
          map[row.stationId] = row.epg as unknown as EpgEntry[];
        }
      }
      this.epgTimelineMap.set(map);
      this.iptvTimelineLoaded.set(true);
      this.markGuideLoaded(hours);
      this.scheduleSeriesSweep();
    };
    await paint();
    // Guide collection is a country-file download; never block first paint.
    void this.refreshEpgIfStale(ids).then((changed) => (changed ? paint() : undefined));
  }

  /**
   * Browser fallback for My Lineup: the public API's IPTV timeline is the only
   * catalog a plain browser tab has (the bundled snapshot ships in the shell),
   * so favorites resolve their names and guide from there. Filtered to the
   * starred ids — the endpoint carries the whole lineup.
   */
  private async loadLineupFromPublicApi(favoriteIds: string[], hours: number): Promise<void> {
    const wanted = new Set(favoriteIds.map((id) => id.trim()));
    let rows: ChannelEpgTimelineDto[] = [];
    try {
      const all = await firstValueFrom(this.epgService.getChannelEpgTimelines(hours));
      rows = (all ?? []).filter((row) => wanted.has(String(row.stationId ?? '').trim()));
    } catch (err) {
      console.warn('[IPTV] Public guide unavailable for My Lineup:', err);
    }
    // Switched away while the API answered? Don't clobber the country browser.
    if (this.channelMode() !== 'lineup') {
      return;
    }
    const map: Record<string, EpgEntry[]> = {};
    for (const row of rows) {
      const id = String(row.stationId ?? '').trim();
      if (id) {
        map[id] = (row.epg ?? []) as unknown as EpgEntry[];
      }
    }
    this.channelsEpgTimeline.set(rows);
    this.epgTimelineMap.set(map);
    this.iptvTimelineLoaded.set(true);
    this.scheduleSeriesSweep();
  }

  /** Collect guide rows when missing/stale (>12 h old). Returns true if the
   *  store changed and the caller should repaint.
   *
   *  The guide comes from the local Schedules Direct capture's streaming
   *  lineup, so this is a local read (instant) rather than a country-file
   *  download, and a favorite the lineup does not carry simply has no rows.
   */
  private async refreshEpgIfStale(ids: string[], force = false): Promise<boolean> {
    if (!ids.length || this.epgCollecting()) return false;
    if (!force) {
      const last = await this.nativeMedia.iptvEpgLastRefresh(ids);
      const fresh = last !== null && Date.now() - last < 12 * 60 * 60 * 1000;
      if (fresh) return false;
    }
    this.epgCollecting.set(true);
    try {
      const result = await this.nativeMedia.iptvEpgRefresh(ids);
      if (result?.errors?.length) {
        console.warn('[IPTV] Guide collection issues:', result.errors);
      }
      // A lineup was read (rows were rewritten, gaps included), so repaint.
      return (result?.lineups?.length ?? 0) > 0;
    } finally {
      this.epgCollecting.set(false);
    }
  }

  /** Collect the guide for a newly starred IPTV channel, then repaint. */
  private async collectGuideForFavorite(id: string): Promise<void> {
    const known = await this.nativeMedia.iptvCatalogStationsByIds([id]);
    // A broadcast scan favorite has no IPTV guide source — nothing to do.
    if (!known?.length) return;
    await this.refreshEpgIfStale([id], true);
    if (this.channelMode() === 'lineup') {
      await this.loadLineupEpg();
    }
  }

  /** Category chips for a catalog station row ("News · Sports"). */
  stationCategories(channel: ChannelEpgTimelineDto): string {
    return (this.catalogStationsById.get(String(channel.stationId))?.categories ?? [])
      .map(catalogCategoryLabel)
      .join(' · ');
  }

  /** Country picker for the station browser. */
  onCatalogCountryChange(event: Event): void {
    const code = (event.target as HTMLSelectElement).value;
    // A filter set for the previous country rarely applies to the next one.
    this.clearCatalogFilters();
    void this.loadCatalog(code);
  }

  /** Station-browser search: names and categories of the loaded country. */
  onCatalogSearchChange(event: Event): void {
    this.catalogSearch.set((event.target as HTMLInputElement).value);
  }

  onCatalogCategoryChange(event: Event): void {
    this.catalogCategory.set((event.target as HTMLSelectElement).value);
  }

  onCatalogLanguageChange(event: Event): void {
    this.catalogLanguage.set((event.target as HTMLSelectElement).value);
  }

  onCatalogEpgOnlyChange(event: Event): void {
    this.catalogEpgOnly.set((event.target as HTMLInputElement).checked);
  }

  clearCatalogFilters(): void {
    this.catalogSearch.set('');
    this.catalogCategory.set('');
    this.catalogLanguage.set('');
    this.catalogEpgOnly.set(false);
  }

  /**
  * Legacy entry point kept for mode switches: IPTV shows the catalog list
  * (no guide); My Lineup resolves favorites and their locally collected guide.
  */
  loadIptvChannelsAndEpg(hours: number = 12) {
    if (this.channelMode() === 'lineup') {
      void this.loadLineupEpg(hours);
    } else {
      void this.loadCatalog();
    }
  }
  /**
   * Toggle series recording for the selected show in Show Details modal
   * Enables or disables series recording based on current state
   */
  toggleSeriesRecording(): void {
    const show = this.selectedShow();
    const channel = this.selectedShowChannel();
    if (!show || !channel) {
      this.seriesRecordingsError.set('No show or channel selected.');
      return;
    }
    const stationId = String(channel.stationId ?? channel['station_id']);
    const showTitle = String(show.title ?? show['showTitle'] ?? '').trim();
    if (!stationId || !showTitle) {
      this.seriesRecordingsError.set('Station and show title are required.');
      return;
    }
    this.seriesRecordingLoading.set(true);
    this.seriesRecordingsError.set(null);
    const disabling = this.isSeriesRecordingEnabled();
    const done = disabling
      ? this.recordingScheduler.disableSeries(`${stationId}::${showTitle}`)
      : this.recordingScheduler.enableSeries(stationId, showTitle)
          .then(() => this.scheduleSeriesSweep());
    void done.then(() => {
      this.seriesRecordingLoading.set(false);
      this.loadSeriesRecordings();
      const key = `${stationId}-${showTitle}`;
      const map = new Map(this.seriesRecordingEnabled());
      map.set(key, !disabling);
      this.seriesRecordingEnabled.set(map);
      setTimeout(() => {
        this.closeShowDetailsModal();
      }, 800);
    }).catch((err) => {
      this.seriesRecordingLoading.set(false);
      this.seriesRecordingsError.set(disabling ? 'Failed to disable series recording.' : 'Failed to enable series recording.');
      console.error('[SeriesRecording] Failed to toggle series recording:', err);
    });
  }
  /**
   * Disable a series recording for a given station and show title
   * Called from UI (button or form)
   */
  disableSeriesRecording(stationId: string, showTitle: string): void {
    if (!stationId || !showTitle) {
      this.seriesRecordingsError.set('Station and show title are required.');
      return;
    }
    this.seriesRecordingLoading.set(true);
    this.seriesRecordingsError.set(null);
    const done = this.recordingScheduler.disableSeries(`${stationId}::${showTitle}`);
    void done.then(() => {
      this.seriesRecordingLoading.set(false);
      this.loadSeriesRecordings();
      const key = `${stationId}-${showTitle}`;
      const map = new Map(this.seriesRecordingEnabled());
      map.set(key, false);
      this.seriesRecordingEnabled.set(map);
    }).catch((err) => {
      this.seriesRecordingLoading.set(false);
      this.seriesRecordingsError.set('Failed to disable series recording.');
      console.error('[SeriesRecording] Failed to disable series recording:', err);
    });
  }
  // Signals for series creation form
  newSeriesStationId = signal<string>('');
  newSeriesTitle = signal<string>('');
  /**
   * Enable a series recording for a given station and show title
   * Called from UI (button or form)
   */
  enableSeriesRecording(stationId: string, showTitle: string): void {
    if (!stationId || !showTitle) {
      this.seriesRecordingsError.set('Station and show title are required.');
      return;
    }
    this.seriesRecordingLoading.set(true);
    this.seriesRecordingsError.set(null);
    const done = this.recordingScheduler.enableSeries(stationId, showTitle)
      .then(() => this.scheduleSeriesSweep());
    void done.then(() => {
      this.seriesRecordingLoading.set(false);
      this.loadSeriesRecordings();
      const key = `${stationId}-${showTitle}`;
      const map = new Map(this.seriesRecordingEnabled());
      map.set(key, true);
      this.seriesRecordingEnabled.set(map);
    })
    .catch((err) => {
      this.seriesRecordingLoading.set(false);
      this.seriesRecordingsError.set('Failed to enable series recording.');
      console.error('[SeriesRecording] Failed to enable series recording:', err);
    });
  }

  /**
   * Create schedules for every enabled series rule's future airings found in
   * the currently loaded IPTV EPG timeline. Cheap and idempotent.
   */
  private scheduleSeriesSweep(): void {
    const rules = this.recordingScheduler.seriesRules().filter((r) => r.enabled);
    if (rules.length === 0 || this.channelsEpgTimeline().length === 0) { return; }
    const candidates: SeriesCandidate[] = [];
    for (const rule of rules) {
      // The show is recorded from ANY station carrying it; the rule's own
      // station goes first so it wins when two stations air the same episode.
      const timelines = [...this.channelsEpgTimeline()].sort((a, b) =>
        Number(String((b as any).stationId ?? '').trim() === rule.stationId)
        - Number(String((a as any).stationId ?? '').trim() === rule.stationId));
      for (const timeline of timelines) {
        const stationId = String((timeline as any).stationId ?? '').trim();
        const streamUrl = String((timeline as any).streamUrl ?? (timeline as any).channelUrl ?? '').trim();
        if (!stationId || !streamUrl) { continue; }
        const entries = ((timeline as any).epg ?? [])
          .filter((e: any) => String(e?.title ?? '').trim().toLowerCase() === rule.showTitle.trim().toLowerCase())
          .map((e: any) => ({
            programId: Number(e?.id ?? 0),
            title: String(e?.title ?? ''),
            episodeTitle: String(e?.episodeTitle ?? e?.episode_title ?? e?.episode ?? '').trim() || undefined,
            startTimeMs: this.parseUtc(e?.start_time ?? e?.startTime ?? '').getTime(),
            endTimeMs: this.parseUtc(e?.end_time ?? e?.endTime ?? '').getTime(),
          }))
          .filter((e: any) => Number.isFinite(e.startTimeMs) && e.startTimeMs > 0 && e.endTimeMs > e.startTimeMs);
        if (entries.length > 0) {
          candidates.push({ rule, entries, streamUrl, stationId, channelName: (timeline as any).channelName || '' });
        }
      }
    }
    if (candidates.length === 0) { return; }
    void this.recordingScheduler.syncSeries(candidates)
      .then((created) => { if (created > 0) { this.refreshScheduledRecordings(); } })
      .catch((err) => console.warn('[SeriesRecording] sync failed:', err));
  }

  ngOnInit(): void {
    // Debug: print slotMap and EPG data for the first channel after slotMap is populated
    //this.loadRecentEpgErrors();
    if (this.channelsEpgTimeline().length > 0) {
      const firstChannelObj = this.channelsEpgTimeline()[0];
      const slotMapForFirst = this.channelSlotShowMap()[firstChannelObj.channelName];
      const epgForFirst = this.epgTimelineMap()[firstChannelObj.channelName];
    }

    // Restore favorites first: the self-contained catalog resolves them, and
    // My Lineup's guide collection keys off the starred ids.
    void this.restoreFavorites().then(() => this.bootstrapCatalog());

    // Optionally: preload broadcast EPG if you want both ready
    // this.loadBroadcastChannelsEpg();

    // Series creation form handler
    //this.onCreateSeriesRecording();

    // Load series recordings on init
    //this.loadSeriesRecordings();

    // Station mappings come from thedoreyclient (tuner data) — needed in
    // broadcast/lineup modes. In lineup they resolve play URLs for starred
    // broadcast stations; unmapped stations never auto-join the lineup.
    if (this.channelMode() === 'broadcast' || this.channelMode() === 'lineup') {
      this.loadMappedBroadcastStationIds();
    }
    // Lineup is the default view: also fetch broadcast EPG so starred
    // broadcast stations appear alongside IPTV favorites on first paint.
    if (this.channelMode() === 'lineup') {
      this.loadBroadcastChannelsEpg();
    }
  }

  loadMappedBroadcastStationIds(): void {
    this.mappedBroadcastLoading.set(true);
    void this.nativeMedia.listStationMappings().then((rows) => {
      const ids = new Set<string>();
      const channelUrls = new Map<string, string>();
      for (const row of rows) {
        const stationId = String(row?.station_id ?? '').trim();
        // Legacy jar mappings stored the tuner channel as a dead
        // http://127.0.0.1:8081/client-api/iptv/atsc/N/P URL — normalize to
        // atsc://rf=…;program=… so those stations play via the native tuner
        // instead of being streamed like IPTV.
        const channelUrl = normalizeBroadcastChannelUrl(String(row?.channel_url ?? ''));
        // A station only counts as mapped when it has a concrete channel URL.
        if (stationId && channelUrl) {
          ids.add(stationId);
          channelUrls.set(stationId, channelUrl);
        }
      }
      this.mappedBroadcastStationIds.set(ids);
      this.mappedBroadcastChannelUrls.set(channelUrls);
      this.mappedBroadcastLoading.set(false);
      if (this.channelMode() === 'broadcast' || this.channelMode() === 'lineup') {
        this.loadBroadcastChannelsEpg();
      }
    });
  }
  /**
   * Handler for series creation form submission
   * Should be called on form submit or button click
   */
  onCreateSeriesRecording(): void {
    if (event) event.preventDefault();
    // Assume you have signals: newSeriesStationId, newSeriesTitle
    const stationId = this.newSeriesStationId?.();
    const showTitle = this.newSeriesTitle?.().trim();
    if (!stationId || !showTitle) {
      this.seriesRecordingsError.set('Station and show title are required.');
      return;
    }
    this.enableSeriesRecording(stationId, showTitle);
    // Optionally clear form signals
    if (this.newSeriesStationId) this.newSeriesStationId.set('');
    if (this.newSeriesTitle) this.newSeriesTitle.set('');
  }
  recentEpgErrors = signal<string[]>([]);
  // Reference to the EPG grid table
  @ViewChild('epgGridTable', { static: false }) epgGridTableRef?: ElementRef<HTMLTableElement>;
  /** Native media sessions (radio/timeshift) + station mappings (desktop shell). */
  private nativeMedia = inject(NativeMediaService);

  /**
   * True only when NO shell answers this page — a plain browser tab. The lists
   * below are then empty because their SOURCE is absent, not because nothing
   * matched, and each one says which source that is.
   */
  protected readonly shellless = !this.nativeMedia.available;
  /** Heartbeat for a live session: a closed tab must not keep a transcode. */
  private liveLease = inject(LiveSessionLeaseService);
  /** Active profile — favorites are stored per profile in the Tauri store. */
  private profiles = inject(ProfileService);
  readonly webcodecsRecorder = inject(WebcodecsHlsRecordingService);
  /** Store-first EPG scheduler (Tauri store; IndexedDB fallback). */
  readonly recordingScheduler = inject(IptvRecordingSchedulerService);
  private capabilities = inject(BrowserCapabilitiesService);
  private captureToasts = inject(CaptureToastService);
  //

  // Focus modal button when modal opens
  ngAfterViewChecked(): void {
    const active = document.activeElement as HTMLElement | null;
    // Never steal focus from real form controls anywhere in this component
    // (filters-panel search, modals with inputs, etc.). Typing updates signals,
    // change detection runs this hook, and an unconditional refocus here would
    // yank the caret out of the input on every keystroke.
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT'
        || active.isContentEditable)) {
      return;
    }

    if (this.isShowModalOpen()) {
      const modalBtn = document.querySelector('.video-player-modal button, .video-player-modal [tabindex="0"]');
      if (modalBtn && active !== modalBtn) {
        (modalBtn as HTMLElement).focus({ preventScroll: true });
      }
    } else {
      const cell = document.querySelector('.selected-epg-cell');
      if (cell && active !== cell) {
        // preventScroll: this hook also runs right after a POINTER click on a
        // non-focusable guide cell (activeElement is <body> then) — a plain
        // focus() would scroll the freshly-selected cell (or the table top)
        // into view, which read as "clicking a station scrolls the screen
        // instead of playing". Keyboard navigation scrolls explicitly via
        // scrollToFocusedCell(); this hook must only move focus.
        (cell as HTMLElement).focus({ preventScroll: true });
      }
      // Re-grab grid focus only when focus is genuinely lost (activeElement on
      // <body>), not whenever some other element (e.g. the filters panel) is
      // focused.
      const table = this.epgGridTableRef?.nativeElement;
      if (table && (active === null || active === document.body)) {
        table.focus({ preventScroll: true });
      }
    }
  }

  // Helper to check if show modal is open
  isShowModalOpen(): boolean {
    return this.isPlaying()
      || this.showScheduledRecordingsModal()
      || this.showSeriesRecordingsModal()
      || this.showShowSearchResults()
      || this.showDetailsModal()
      || this.showRecordingsList();
  }

  // ...existing code...
  // Keyboard navigation handler for EPG grid
  onEpgGridKeydown(event: KeyboardEvent): void {
    // One press, one move: an inner cell that already consumed the key (or a
    // second invocation from the same event bubbling) must not move twice.
    if (event.defaultPrevented) {
      return;
    }
    const row = this.selectedRow();
    const col = this.selectedCol();
    const isChannel = this.isChannelColumnSelected();

    if (event.key === 'Escape') {
      // Leave Back/Exit to the shell (it closes layers, then navigates).
      return;
    }
    if (event.key === 'Enter') {
      if (isChannel) {
        const channel = this.displayedChannels()[row];
        if (channel) {
          this.onChannelLogoClick(channel);
        }
      } else {
        this.openSelectedProgramModal(row, col);
      }
      event.preventDefault();
      return;
    }

    // Rules live in epg-nav.util.ts: rows are STATIONS, columns are merged
    // SHOW cells (not half-hour segments), and the edges hand the key back to
    // the shell so the header and kiosk bar stay reachable on a TV remote.
    const step = nextEpgSelection(
      { row, col, onChannel: isChannel },
      event.key,
      this.epgRowSlotCounts(),
    );
    if (!step.handled) {
      return;
    }
    event.preventDefault();
    // Arrow-key travel is the user taking over: a star press's scroll lock
    // must not snap the grid back to where it was.
    this.disarmFavoriteScrollRestore();
    this.selectedRow.set(step.selection.row);
    this.selectedCol.set(step.selection.col);
    this.isChannelColumnSelected.set(step.selection.onChannel);
    this.scrollEpgSelectionIntoView();
  }

  /**
   * Show-cell count per station row, in display order — `0` for a guide gap,
   * which the template draws as a single "No guide data" cell. Horizontal
   * navigation is bounded by THESE, never by the half-hour segment count.
   * Computed so a key press does not re-merge every row's shows.
   */
  private readonly epgRowSlotCounts = computed(() =>
    this.displayedChannels().map((timeline) => {
      const slots = this.getMergedShowSlots(timeline.stationId);
      return this.rowHasPrograms(slots) ? slots.length : 0;
    }),
  );

  /**
   * Keep the selected station row inside the guide's own scroller. Without
   * this the highlight walked down past the visible rows and disappeared: the
   * scroller never moved, so "one more Down" at the bottom row looked like a
   * dead key. Scrolling is done by hand (scrollTop/scrollLeft) because
   * `scrollIntoView` also scrolls the page and the fixed header would cover
   * the row it just revealed.
   */
  private scrollEpgSelectionIntoView(): void {
    setTimeout(() => {
      const container = this.epgGridContainer?.nativeElement;
      const cell = container?.querySelector<HTMLElement>(
        '.selected-epg-cell, .selected-epg-channel',
      );
      if (!container || !cell) {
        return;
      }
      const box = container.getBoundingClientRect();
      const rect = cell.getBoundingClientRect();
      const header = container.querySelector<HTMLElement>('thead');
      const top = box.top + (header ? header.getBoundingClientRect().height : 0);
      if (rect.top < top) {
        container.scrollTop -= top - rect.top;
      } else if (rect.bottom > box.bottom) {
        container.scrollTop += rect.bottom - box.bottom;
      }
      const sticky = container.querySelector<HTMLElement>('tbody .epg-sticky-channel');
      const left = box.left + (sticky ? sticky.getBoundingClientRect().width : 0);
      if (rect.left < left) {
        container.scrollLeft -= left - rect.left;
      } else if (rect.right > box.right) {
        container.scrollLeft += rect.right - box.right;
      }
    }, 0);
  }

  // Open modal for selected cell
  openSelectedProgramModal(row: number, col: number): void {
    const channels = this.displayedChannels();
    if (!channels[row]) return;
    const timeline = channels[row];
    const slots = this.getMergedShowSlots(timeline.stationId);
    if (!slots[col] || !slots[col].show) return;
    this.onShowClicked({ show: slots[col].show, channel: timeline });
  }
  // Signals for selected EPG cell or channel column
  selectedRow = signal<number>(0);
  selectedCol = signal<number>(0);
  // true for channel column, false for a show cell within the selected row
  isChannelColumnSelected = signal<boolean>(true);
  /**
   * Converts server time (array or string) to Date object for local time rendering
   */
  public toLocalDate(val: any): Date {
    if (Array.isArray(val) && val.length >= 5) {
      // Treat as UTC array
      return new Date(Date.UTC(val[0], val[1] - 1, val[2], val[3], val[4]));
    } else if (typeof val === 'string') {
      // Match ISO with or without seconds
      const isoMatch = val.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/);
      if (isoMatch) {
        const parts = val.split(/[-T:]/).map(Number);
        const [year, month, day, hour, minute] = parts;
        const second = parts.length > 5 ? parts[5] : 0;
        return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
      }
      const d = new Date(val);
      if (!isNaN(d.getTime())) return d;
    }
    return new Date(val);
  }
  // Computed signal for EPG half-hour slots
  /**
   * The local half-hour the grid starts at, as a SIGNAL.
   *
   * Being a signal is the whole point: a guide left open used to keep the
   * slots it was opened with, so the grid stayed in the past until the user
   * touched something. Derived from the wall-clock tick but quantised to the
   * boundary, so the grid recomputes when the clock rolls over rather than on
   * every 30-second tick.
   */
  private readonly gridAnchorMs = computed(() => {
    const now = new Date(this.nowTick());
    const minute = now.getMinutes() >= 30 ? 30 : 0;
    return new Date(
      now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), minute, 0, 0,
    ).getTime();
  });

  public epgHalfHours = computed(() => {
    const slots = [];
    // Always start at the current local half-hour (see gridAnchorMs).
    let startLocal = new Date(this.gridAnchorMs());
    // Apply timeline offset (in half-hours)
    const offset = this.timelineOffset();
    startLocal = new Date(startLocal.getTime() + offset * 30 * 60 * 1000);
    // Generate the user-selected window of half-hour slots (4 h default,
    // widenable to 24 h — the table then scrolls horizontally through it)
    const count = this.guideWindowHalfHours();
    for (let i = 0; i < count; i++) {
      const slotTime = new Date(startLocal.getTime() + i * 30 * 60 * 1000);
      const label = slotTime.getHours().toString().padStart(2, '0') + ':' + slotTime.getMinutes().toString().padStart(2, '0');
      slots.push({ label, utc: slotTime });
    }
    return slots;
  });
  // Signals and computed properties are defined only once, below.
  // Signal for current playback URL
  playbackUrl = signal<string | null>(null);
  // Signal for current channel
  currentChannel = signal<ChannelEpgTimelineDto | null>(null);
  // Signal for playback state
  isPlaying = signal<boolean>(false);
  // True while the backend DVR session is being established (before playbackUrl is set).
  // Prevents the video element falling back to the raw CDN streamUrl during the async gap.
  isBufferingSession = signal<boolean>(false);
  //
  // The media fallback re-encodes what the browser cannot decode (AC-3 audio →
  // stereo AAC, or MPEG-2 video → H.264) before anything can be played: the
  // buffering overlay says which, instead of a generic "Starting live stream…".
  // `null` = not converting.
  convertingMedia = signal<'audio' | 'video' | null>(null);
  // The browser only let playback start MUTED (autoplay policy): the viewer is
  // told, and the first interaction (or the chip) turns the sound on.
  startedMuted = signal<boolean>(false);
  // Alternate audio renditions the master playlist declares (EXT-X-MEDIA
  // audio groups: a channel that carries several languages, or a commentary
  // track). Empty for the normal single-audio- PID feed, which shows no
  // picker at all. hls.js owns the ordering; the index here is ITS index.
  audioRenditions = signal<{ index: number; label: string }[]>([]);
  selectedAudioRendition = signal<number>(0);
  // What the player learned the last time each channel was opened: a stream
  // whose AC-3 audio or MPEG-2 video the browser drops is converted, and the
  // grid says so on the row before the viewer waits for it (see
  // channel-codec-notes.ts — the note is cleared by a clean direct play).
  codecNotes = signal<Record<string, ChannelCodecNote>>(
    readChannelCodecNotes(defaultCodecNoteStorage()),
  );
  // Channels that most recently played AS-IS (beats a shell probe note that has
  // not been refreshed since), and what the shell's ahead-of-time prober found.
  directCodecPlays = signal<Record<string, number>>(readDirectMarks(defaultCodecNoteStorage()));
  probedCodecs = signal<Record<string, ChannelCodecNote>>({});
  /** What the grid renders: observed beats probe, a direct play beats a stale probe. */
  effectiveCodecNotes = computed(() => mergeCodecNotes(
    this.codecNotes(), this.probedCodecs(), this.directCodecPlays(),
  ));
  logoFailed = signal<Set<string>>(new Set());
  private catalogLogoCandidateIndex = signal<Map<string, number>>(new Map());

  /**
   * Returns the video src URL for the <video> element.
   *
   * For HLS streams (.m3u8), HLS.js takes over immediately via MediaSource API
   * and sets video.src to a blob:// object URL. If Angular's binding also writes
   * the m3u8 URL via setAttribute(), it destroys that MediaSource connection the
   * next time any signal triggers change detection (e.g. the tv-controls-legend
   * 5-second hide timer). Return null for m3u8 so Angular leaves src alone.
   *
   * Non-HLS proxy streams are played directly by the browser via normal src binding.
   */
  videoSrc(): string | null {
    const url = this.playbackUrl();
    if (!url || url.includes('.m3u8')) {
      return null;
    }
    return url;
  }

  /**
   * Returns the poster image for the <video> element
   */
  videoPoster(): string {
    // Use channel logo if available, else fallback
    return this.currentChannel()?.logoUrl || '/assets/tv-placeholder.png';
  }

  handleLogoError(event: Event): void {
    const img = event.target as HTMLImageElement | null;
    if (!img) return;
    const channelKey = img.dataset['channelKey'] || img.alt || 'unknown';
    this.logoFailed.update((current) => {
      const next = new Set(current);
      next.add(channelKey);
      return next;
    });
    img.style.display = 'none';
  }

  catalogLogoUrl(station: ChannelEpgTimelineDto): string | null {
    const candidates = station.logoCandidates;
    if (!candidates?.length) {
      return station.logoUrl ?? null;
    }
    const key = station.stationId || station.channelName;
    return candidates[this.catalogLogoCandidateIndex().get(key) ?? 0] ?? null;
  }

  handleCatalogLogoError(event: Event, station: ChannelEpgTimelineDto): void {
    const candidates = station.logoCandidates;
    const key = station.stationId || station.channelName;
    const currentIndex = this.catalogLogoCandidateIndex().get(key) ?? 0;
    if (candidates && currentIndex + 1 < candidates.length) {
      this.catalogLogoCandidateIndex.update((current) => {
        const next = new Map(current);
        next.set(key, currentIndex + 1);
        return next;
      });
      return;
    }
    this.handleLogoError(event);
  }

  /**
   * The grid chip for a channel the player has had to convert ("AC-3 → AAC",
   * "MPEG-2 → H.264"). Empty for the overwhelming majority: only a channel
   * whose stream this browser engine cannot decode gets a note at all, and a
   * later clean play clears it.
   */
  conversionBadge(t?: ChannelEpgTimelineDto | null): string {
    if (!t) { return ''; }
    return conversionBadgeLabel(this.codecNoteFor(t));
  }

  /** Tooltip for the conversion chip: what happens when the channel is opened. */
  conversionTitle(t?: ChannelEpgTimelineDto | null): string {
    if (!t) { return ''; }
    const note = this.codecNoteFor(t);
    if (!note) { return ''; }
    const probed = !this.codecNotes()[this.codecNoteLookupKey(t)];
    const named = codecDisplayName(note.codec);
    const source = note.kind === 'video'
      ? `video${named ? ` (${named})` : ' format'} this browser cannot decode`
      : `audio${named ? ` (${named})` : ' format'} this browser cannot decode`;
    const target = note.kind === 'video' ? 'H.264' : 'stereo AAC';
    const lead = probed
      ? `This channel's stream carries ${source}, so it is converted to ${target} on this host. `
      : `Last time this channel played, its ${source} had to be converted to ${target}. `;
    return lead
      + 'The desktop app (or its LAN page) does that automatically; the channel starts a little slower than usual.';
  }

  /** Observed note, else the shell's probe, else nothing. */
  private codecNoteFor(t: ChannelEpgTimelineDto): ChannelCodecNote | null {
    return this.effectiveCodecNotes()[this.codecNoteLookupKey(t)] ?? null;
  }

  private codecNoteLookupKey(channel: ChannelEpgTimelineDto): string {
    return codecNoteKey(channel);
  }

  /** Remember that this channel needed a conversion, so the grid can say so. */
  private recordConversionNote(kind: ConversionKind, codec: string | null): void {
    const channel = this.currentChannel();
    if (!channel) { return; }
    saveChannelCodecNote(defaultCodecNoteStorage(), channel, kind, codec);
    // A probe said this one played as-is? It just had to be converted, and the
    // observation is newer than the probe.
    clearChannelDirect(defaultCodecNoteStorage(), channel);
    this.codecNotes.set(readChannelCodecNotes(defaultCodecNoteStorage()));
    this.directCodecPlays.set(readDirectMarks(defaultCodecNoteStorage()));
  }

  /** This channel just played as-is: whatever the grid says about it is stale. */
  private clearConversionNote(): void {
    const channel = this.currentChannel();
    if (!channel) { return; }
    const key = codecNoteKey(channel);
    if (!key) { return; }
    const storage = defaultCodecNoteStorage();
    const hadNote = key in this.codecNotes();
    const hadProbe = key in this.probedCodecs();
    if (!hadNote && !hadProbe) { return; }
    // A direct play is the newest fact: it also outranks the shell's probe
    // until that probe refreshes (README: the note is a fact about the stream,
    // this is a fact about the engine in front of it).
    clearChannelCodecNote(storage, channel);
    markChannelDirect(storage, channel);
    this.codecNotes.set(readChannelCodecNotes(storage));
    this.directCodecPlays.set(readDirectMarks(storage));
  }

  /**
   * Read the shell's ahead-of-time probe (favourites only, recorded in the
   * background) so a channel that needs converting is badged before its first
   * play. Absent in a plain browser, and silent on failure: the observed note
   * still answers after the first play.
   */
  private async loadProbedCodecs(): Promise<void> {
    const doc = await this.nativeMedia.streamCodecs();
    if (!doc) { return; }
    this.probedCodecs.set(readProbedCodecNotes(doc));
  }

  /** Compact label for the stream-metadata chip: resolution and/or codec. */
  streamMetaLabel(t?: ChannelEpgTimelineDto | null): string {
    if (!t) return '';
    const parts: string[] = [];
    if (t.streamResolution) parts.push(t.streamResolution);
    if (t.streamCodec) parts.push(t.streamCodec);
    return parts.join(' · ');
  }

  /** Tooltip for the stream-metadata chip, including bandwidth when known. */
  streamMetaTitle(t?: ChannelEpgTimelineDto | null): string {
    if (!t) return '';
    const bits: string[] = ['Captured from the stream by the monthly probe'];
    if (t.streamResolution) bits.push('resolution ' + t.streamResolution);
    if (t.streamCodec) bits.push('codec ' + t.streamCodec);
    if (t.streamBandwidth) bits.push(Math.round(t.streamBandwidth / 1000) + ' kbps peak bandwidth');
    return bits.join('; ');
  }

  /**
   * Source-type icon for a guide row: 📡 OTA (over-the-air broadcast via a
   * tuner) or 📺 IPTV (internet stream). OTA rows are SD-mapped scan
   * stations (`<CALLSIGN>.us@SD`); shown in the combined lineup view where
   * both sources mix (and on the mobile card list, which has no tab mode). 
   */
  channelSourceIcon(channel: ChannelEpgTimelineDto | null | undefined): string {
    return isSdMappedStationId(String(channel?.stationId ?? '')) ? '📡' : '📺';
  }

  /** Tooltip for the source-type icon: the delivery path PLUS where this
   *  row's guide came from (or why it has none) — the question a blank guide
   *  raises, answered without opening About. */
  channelSourceTitle(channel: ChannelEpgTimelineDto | null | undefined): string {
    return guideAwareSourceTitle(
      isSdMappedStationId(String(channel?.stationId ?? '')),
      channel,
    );
  }

  /** Short visible label for the row's guide ("SD"), null when unknown. */
  guideBadge(channel: ChannelEpgTimelineDto | null | undefined): string | null {
    return (channel?.guideSource ?? '').trim() ? 'SD' : null;
  }

  /** The gap cell's reason, so an empty row explains itself. */
  guideGap(channel: ChannelEpgTimelineDto | null | undefined): string | null {
    return guideGapReason(channel);
  }

  /** Full provenance line (source or gap) — the badge's tooltip. */
  guideTitle(channel: ChannelEpgTimelineDto | null | undefined): string | null {
    return guideProvenanceLabel(channel);
  }

  getChannelBadge(channelName?: string): string {
    const value = (channelName || '').trim();
    if (!value) {
      return 'TV';
    }
    const words = value.split(/\s+/).filter(Boolean);
    if (words.length === 1) {
      return words[0].slice(0, 2).toUpperCase();
    }
    return words.slice(0, 2).map(word => word[0]).join('').toUpperCase();
  }
  // Signal for favorite channel IDs
  favoriteIds = signal<Set<string>>(new Set());

  // Returns true if the channel is a favorite
  isFavorite(channel: ChannelEpgTimelineDto): boolean {
    return this.favoriteIds().has(String(channel.stationId));
  }

  /**
   * Restore favorites from the Tauri store (per active profile) when it is
   * reachable — the shell and LAN clients share that SQLite store, making it
   * the source of truth; the localStorage copy is kept in sync for the
   * plain-browser fallback. Pre-store localStorage ids are imported into the
   * store once (favorites_replace merges, so nothing is lost).
   */
  private async restoreFavorites(): Promise<void> {
    const local = new Set<string>();
    try {
      const storedFavs = localStorage.getItem('iptv_favorites');
      if (storedFavs) {
        const arr: string[] = JSON.parse(storedFavs);
        if (Array.isArray(arr)) {
          for (const id of arr) {
            if (typeof id === 'string' && id.length > 0) {
              local.add(id);
            }
          }
        }
      }
    } catch { /* ignore corrupt storage */ }

    if (this.nativeMedia.available) {
      // Both namespaces: `iptv` is the bundled catalog's internet stations,
      // `broadcast` is the capture's OTA stations (`<CALLSIGN>.<cc>@SD`).
      // One grid shows both, but their guides come from different places, so
      // the store keeps them apart (see `saveFavorite`).
      const [iptv, broadcast] = await Promise.all([
        this.nativeMedia.favoritesList('iptv', this.profiles.activeProfileId()),
        this.nativeMedia.favoritesList('broadcast', this.profiles.activeProfileId()),
      ]);
      if (iptv || broadcast) {
        // Merge (not replace): the store is authoritative for its own rows,
        // but a localStorage-only star from before the store existed (or from
        // a plain-browser session on the same profile) must survive.
        const merged = new Set<string>(local);
        const stored = [...(iptv ?? []), ...(broadcast ?? [])];
        for (const f of stored) {
          if (f.station_id) { merged.add(f.station_id); }
        }
        this.favoriteIds.set(merged);
        // One-time import: push the pre-store ids into the store when the
        // store was empty but the browser had stars. Per id, never as a
        // whole-set replace — a replace is what turns a stale in-memory set
        // into data loss.
        if (stored.length === 0 && local.size > 0) {
          for (const id of local) {
            void this.nativeMedia.favoriteSet(
              this.favoriteKind(id),
              id,
              null,
              true,
              this.profiles.activeProfileId(),
            );
          }
        }
        return;
      }
    }
    this.favoriteIds.set(local);
  }

  /**
   * The store namespace a starred id belongs to: `broadcast` for a capture
   * station (`<CALLSIGN>.<cc>@SD`), `iptv` for a bundled-catalog channel.
   */
  private favoriteKind(id: string): 'iptv' | 'broadcast' {
    return isSdMappedStationId(id) ? 'broadcast' : 'iptv';
  }

  /**
   * Persist ONE star: localStorage always (the plain-browser fallback), and a
   * single-id `favorite_set` in the shell.
   *
   * This deliberately does NOT push the whole set. `favorites_replace`
   * deletes a kind's rows before inserting, so a webview whose in-memory set
   * was incomplete — a reload that raced the store read, a LAN tab opened
   * before the profile resolved, a localStorage copy from another device —
   * silently DELETED every star it did not know about (bench 2026-10-28:
   * 244 starred channels became 47 when one star was toggled from a view that
   * had not finished restoring). A star is a per-id fact; the store is the
   * authority, and only the one-time legacy import may replace a set.
   */
  private saveFavorite(id: string, on: boolean): void {
    this.writeFavoriteIds(this.favoriteIds());
    if (!this.nativeMedia.available) {
      return;
    }
    void this.nativeMedia.favoriteSet(
      this.favoriteKind(id),
      id,
      null,
      on,
      this.profiles.activeProfileId(),
    );
  }

  // Parse cast from string or array
  parseCast(cast: any): Array<{ name: string; characterName?: string; personId?: string }> {
    if (Array.isArray(cast)) {
      return cast
        .map((member) => {
          if (typeof member === 'string') {
            return { name: member };
          }
          if (member && typeof member === 'object') {
            return {
              name: String(member.name ?? '').trim(),
              characterName: member.characterName,
              personId: member.personId
            };
          }
          return null;
        })
        .filter((member): member is { name: string; characterName?: string; personId?: string } =>
          !!member && member.name.length > 0
        );
    }
    if (typeof cast === 'string') {
      try {
        const arr = JSON.parse(cast);
        if (Array.isArray(arr)) return this.parseCast(arr);
      } catch { }
    }
    return [];
  }

  hasCast(cast: any): boolean {
    return this.parseCast(cast).length > 0;
  }

  /**
   * Headshot data URL for a cast row, when the SD sidecar fetched one.
   * SD cast rows key by personId; catalog-only rows have none, so fall
   * back to an exact lowercased name match (both data sources describe
   * the same person; name collisions within one show's cast are rare).
   */
  castHeadshot(member: { name?: string; personId?: string } | null | undefined): string | null {
    const pid = String(member?.personId ?? '').trim();
    if (pid) {
      const byId = this.sdCastHeadshots().get(pid);
      if (byId) { return byId; }
    }
    const name = (member?.name ?? '').trim().toLowerCase();
    return (name && this.sdCastHeadshotsByName().get(name)) || null;
  }

  /** The person's full celebrity record when the Phase-3 sidecar has one. */
  celebrityFor(member: { name?: string; personId?: string } | null | undefined): SdCelebrity | null {
    const pid = String(member?.personId ?? '').trim();
    if (!pid) { return null; }
    return this.sdCelebrities().get(pid) ?? null;
  }

  /** Expand/collapse one celebrity bio card (one open at a time). */
  toggleCelebrity(personId: string): void {
    this.expandedCelebrity.set(this.expandedCelebrity() === personId ? null : personId);
  }

  /** Celebrity extra images as data URLs (first frame-height image first). */
  celebrityImages(celeb: SdCelebrity): string[] {
    const urls = celeb.images
      .map((i) => imageDataUrl(i.mime, i.dataBase64))
      .filter((url) => url !== '');
    return urls;
  }

  /**
   * src for one list of the show-details modal's images. The SD-sidecar
   * branch supplies full data: URLs, and locally collected IPTV rows carry
   * their own XMLTV icon, so anything absolute is used as-is. A bare filename
   * used to be composed against the catalog's `/api/epg/artwork` base, which
   * is gone with the central API — it now simply yields no image.
   */
  artworkImgSrc(img: string): string {
    if (!img) return '';
    if (
      img.startsWith('data:') ||
      img.startsWith('blob:') ||
      img.startsWith('http://') ||
      img.startsWith('https://') ||
      img.startsWith('/')
    ) {
      return img;
    }
    return '';
  }

  getShowMetadata(show: EpgEntry | null): Array<{ label: string; value: string }> {
    if (!show) {
      return [];
    }

    const metadata: Array<{ label: string; value: string | undefined }> = [
      { label: 'Episode', value: show.episodeTitle },
      { label: 'Season', value: show.seasonNum },
      { label: 'Episode #', value: show.episodeNum },
      { label: 'Category', value: show.category },
      { label: 'Rating', value: show.rating }
    ];

    return metadata.filter((item): item is { label: string; value: string } => !!item.value && item.value.trim().length > 0);
  }
  /**
   * TrackBy function for EPG show slots
   * Uses index, slot, and timeline.stationId for stable tracking
   */
  trackBySlot(index: number, slot: any): string {
    // Prefer slot.id or slot.show?.id if available, else fallback to index
    if (slot && slot.id) return String(slot.id);
    if (slot && slot.show && slot.show.id) return String(slot.show.id);
    return String(index);
  }
  /**
   * TrackBy function for EPG channel rows
   * Uses index and timeline.stationId for stable tracking
   */
  trackByChannel(index: number, timeline: any): string {
    return timeline && timeline.stationId ? `${index}_${timeline.stationId}` : `${index}`;
  }
  /**
   * TrackBy function for timeline slot suggestions (show search autocomplete)
   * Uses index and suggestion value for stable tracking
   */
  trackByTimelineSlot(index: number, suggestion: string): string {
    return `${index}_${suggestion}`;
  }
  // Computed signal for timeline segments (e.g., 1-2, 2-3)
  timelineSegments = computed(() => {
    const slots = this.epgSlots();
    const segments: string[] = [];
    for (let i = 0; i < slots.length - 1; i++) {
      segments.push(`${slots[i]}-${slots[i + 1]}`);
    }
    // Add the last segment as a single slot label (for the trailing half-hour)
    if (slots.length > 0) {
      segments.push(slots[slots.length - 1]);
    }
    return segments;
  });
  // Computed signal for mapping channel names to slot-show objects for EPG grid
  channelSlotShowMap = computed(() => {
    // Now each slot contains an array of programs
    const map: Record<string, Record<string, Array<{ title: string; start: string; end: string; program: any }>>> = {};
    for (const channel of this.channelsEpgTimeline()) {
      const slotMap: Record<string, Array<{ title: string; start: string; end: string; program: any }>> = {};
      const epg = channel.epg || [];
      const slots = this.epgHalfHours();
      for (const slot of slots) {
        const slotStart = slot.utc;
        const slotEnd = new Date(slotStart.getTime() + 30 * 60 * 1000); // 30 min slot
        // Robust date parser for array or string
        const parseServerDate = (val: any) => {
          if (Array.isArray(val) && val.length >= 5) {
            return new Date(Date.UTC(val[0], val[1] - 1, val[2], val[3], val[4]));
          } else if (typeof val === 'string') {
            // Try ISO, fallback to Date.parse
            const d = new Date(val);
            if (!isNaN(d.getTime())) return d;
          }
          return new Date(val);
        };
        const overlappingPrograms: Array<{ title: string; start: string; end: string; program: any }> = [];
        for (let idx = 0; idx < epg.length; idx++) {
          const p = epg[idx];
          const progStart = parseServerDate(p.startTime);
          const progEnd = parseServerDate(p.endTime);
          if (slotStart < progEnd && slotEnd > progStart) {
            overlappingPrograms.push({
              title: String(p.title),
              start: slot.label.split('-')[0],
              end: slot.label.split('-')[1],
              program: p
            });
          }
        }
        if (overlappingPrograms.length > 0) {
          slotMap[slot.label] = overlappingPrograms;
        }
      }
      map[channel.channelName] = slotMap;
    }
    // Debug: log the slot labels and slotMap keys for the first channel
    const firstChannel = Object.keys(map)[0];
    const epgMap = this.epgTimelineMap();
    const epgKeys = Object.keys(epgMap);
    if (firstChannel) {
      const allNames = this.channelsEpgTimeline().map(c => c.channelName);
    }
    return map;
  });
  // Computed signal for EPG slot labels (used in template)
  epgSlots = computed(() => this.epgHalfHours().map(slot => slot.label));
  // Collapsible state for cast section in Show Details modal
  castCollapsed = signal(true);
  // Store parsed castArr for template use
  castArr: Array<{ name: string; characterName?: string; personId?: string }> = [];
  channelsEpgTimeline = signal<ChannelEpgTimelineDto[]>([]);
  // --- Self-contained IPTV catalog (no central API) ---
  /** Country picker options (bundled snapshot / refreshed copy). */
  readonly catalogCountries = signal<IptvCountry[]>([]);
  /** Selected country (ISO alpha-2, uppercase); locale default applied at boot. */
  readonly catalogCountry = signal<string>('US');
  readonly catalogLoading = signal(false);
  readonly catalogError = signal<string | null>(null);
  /** A favorites-only guide download is in flight. */
  readonly epgCollecting = signal(false);
  /** Station rows for the selected country, keyed by catalog id. */
  private catalogStationsById = new Map<string, IptvStation>();
  /** Guard so a slow country response cannot overwrite a newer one. */
  private catalogRequestSeq = 0;
  /** Unfiltered station rows for the selected country (facets derive from it). */
  readonly catalogStations = signal<IptvStation[]>([]);
  /** Catalog ids with usable schedules in the local Schedules Direct capture. */
  readonly catalogEpgCoveredIds = signal<ReadonlySet<string> | null>(null);
  readonly catalogEpgCoverageLoading = signal(false);
  readonly catalogEpgCoverageError = signal<string | null>(null);
  readonly catalogEpgLineups = signal<string[]>([]);
  readonly catalogEpgOnly = signal(false);
  readonly catalogEpgCoveredCount = computed(() => this.catalogEpgCoveredIds()?.size ?? null);
  readonly catalogFavoriteBulkBusy = signal(false);
  readonly catalogFavoriteBulkError = signal<string | null>(null);
  /** Station-browser search text (name or category). */
  readonly catalogSearch = signal('');
  /** Provider category filter (raw catalog value, e.g. "news"). */
  readonly catalogCategory = signal('');
  /** Station language filter (ISO 639-3 code). */
  readonly catalogLanguage = signal('');
  readonly catalogHasFilters = computed<boolean>(() => hasCatalogFilters({
    query: this.catalogSearch(),
    category: this.catalogCategory(),
    language: this.catalogLanguage(),
    epgOnly: this.catalogEpgOnly(),
  }));
  /** Category options present in the loaded country, most common first. */
  readonly catalogCategoryOptions = computed(() => catalogCategoryFacets(this.catalogStations()));
  /** Language options present in the loaded country, most common first. */
  readonly catalogLanguageOptions = computed(() =>
    catalogLanguageFacets(this.catalogStations(), languageLabel),
  );
  public channelEpgTimelineMap = signal<Record<string, string>>({});
  /**
   * Set castArr for template rendering (name + character table).
   */
  setCastArr(castArr: Array<{ name: string; characterName?: string; personId?: string }>) {
    this.castArr = castArr;
  }
  /**
   * Checks if castArr is a non-empty array of objects (with name property)
   */
  isCastArrayValid(castArr: any): boolean {
    return Array.isArray(castArr) && castArr.length > 0 && typeof castArr[0] === 'object' && !!castArr[0].name;
  }
  /**
   * Pretty-print cast JSON for fallback display
   */
  formatCast(cast: any): string {
    if (typeof cast === 'string') {
      try {
        const obj = JSON.parse(cast);
        return JSON.stringify(obj, null, 2);
      } catch (e) {
        return cast;
      }
    }
    return typeof cast === 'object' ? JSON.stringify(cast, null, 2) : String(cast);
  }

  // ...existing imports and code...
  public toggleCastCollapsed() {
    this.castCollapsed.update((v: boolean) => !v);
  }

  // Duplicate stopPlayback() removed. Use the implementation earlier in the file.

  /**
   * Pretty-print metadata JSON for display
   */
  formatMetadata(metadata: any): string {
    let obj = metadata;
    if (typeof metadata === 'string') {
      try {
        obj = JSON.parse(metadata);
      } catch (e) {
        return metadata;
      }
    }
    return JSON.stringify(obj, null, 2);
  }
  closeShowSearchResults(): void {
    this.showShowSearchResults.set(false);
    this.showSearchResults.set([]);
    this.showSearchSelected.set('');
  }



  // Returns an array of half-hour slots for the EPG grid, starting from the current time adjusted by timelineOffset
  locale = inject(LocaleService);

  /** Country/language query params for the EPG timeline. Country comes from
   *  the selected flag; language from the standalone language filter (which
   *  defaults to the browser/OS locale language). */
  private epgQueryParams(): { country?: string; language?: string } {
    const country = this.locale.countryCode()?.trim();
    const language = this.selectedLanguage().trim();
    return {
      ...(country ? { country } : {}),
      ...(language ? { language } : {})
    };
  }

  // Reload the EPG grid when the flag country or the language filter changes
  private localeEffect = effect(() => {
    // Read the signals so the effect re-runs when either preference changes.
    this.locale.countryCode();
    this.selectedLanguage();
    if (this.localeEffectInitialized) {
      this.loadIptvChannelsAndEpg(4);
    }
    this.localeEffectInitialized = true;
  });
  private localeEffectInitialized = false;
  // Track current time-shifted recording session
  currentTimeShiftSession = signal<string | null>(null);
  // Track current live DVR session (OTA/live-DVR playback session to stop on exit)
  currentLiveDvrSession = signal<string | null>(null);
  /** The session this page is currently beating for (see the lease effect). */
  private leasedLiveSessionId: string | null = null;
  // --- Live OTA TV closed captions (CEA-608/708 via the shell's recorder) ---
  // Cache-busted asset:// URL of the session's cc.vtt (null until the
  // recorder's first pass lands — forever null without ccextractor or when
  // the station carries no captions).
  captionTrackUrl = signal<string | null>(null);
  captionsOn = signal(false);
  /**
   * Target language for TRANSLATED live captions ('' = show the station's
   * own captions). The shell translates the programme's CEA-608 lines with
   * the local model and serves a second WebVTT; the station's broadcast
   * language has to differ from this one for anything to change, which the
   * translator handles by copying lines already in the target language.
   */
  captionTranslateLang = signal<string>((() => {
    try { return localStorage.getItem('iptv_cc_translate') || ''; }
    catch { return ''; }
  })());
  /** Languages offered in the player's caption menu (ISO-639-1 codes). */
  readonly captionTranslateOptions = [
    { code: '', label: 'CC · off' },
    { code: 'en', label: 'Translate → English' },
    { code: 'es', label: 'Translate → Español' },
    { code: 'fr', label: 'Translate → Français' },
    { code: 'de', label: 'Translate → Deutsch' },
    { code: 'pt', label: 'Translate → Português' },
    { code: 'it', label: 'Translate → Italiano' },
    { code: 'vi', label: 'Translate → Tiếng Việt' },
    { code: 'ar', label: 'Translate → العربية' },
    { code: 'zh', label: 'Translate → 中文' },
    { code: 'ko', label: 'Translate → 한국어' },
    { code: 'ja', label: 'Translate → 日本語' },
  ] as const;
  /** Set when the TRANSLATOR failed (no local model / model offline). */
  captionTranslateError = signal<string | null>(null);
  /**
   * Translation is selected but the translated track is not on screen yet.
   * The first turn can take a while — the local model may have to load, and
   * a local model that is cold is a minute of silence otherwise — so say what
   * is happening instead of leaving the viewer wondering why the captions are
   * still in the broadcast language.
   */
  captionTranslateWarming = signal(false);
  /** One translation turn at a time — a queued poll would pay twice. */
  private captionTranslateBusy = false;
  /** cc poll timer (string session id keyed, like the session signals). */
  private captionPollTimer: ReturnType<typeof setInterval> | null = null;
  private captionPollToken = 0;
  // Timeline navigation state: offset in half-hours (default 0 = now)
  timelineOffset = signal(0); // number of half-hours to offset
  /**
   * Half-hour slots the guide renders across the table (4 h default). The
   * user can widen it — the table then horizontally scrolls through up to
   * 24 h in one page instead of paging via the offset buttons; the fetch
   * window in loadIptvChannelsAndEpg grows to match so every widened slot
   * has data. Persisted in localStorage.
   */
  guideWindowHalfHours = signal((() => {
    try {
      const v = parseInt(localStorage.getItem('iptv_guide_window') || '', 10);
      return [8, 16, 24, 48].includes(v) ? v : 8;
    } catch { return 8; }
  })());

  onGuideWindowChange(event: Event): void {
    const value = parseInt((event.target as HTMLSelectElement)?.value || '', 10);
    if (![8, 16, 24, 48].includes(value)) return;
    this.guideWindowHalfHours.set(value);
    try { localStorage.setItem('iptv_guide_window', String(value)); } catch { /* private mode */ }
    // A wider window needs deeper EPG data — refetch (and let broadcast
    // loads deepen on the next mode visit).
    this.loadIptvChannelsAndEpg();
  }
  // --- Signals and injected services for playback/recording ---

  // channels signal removed: use channelsEpgTimeline instead
  channelsPage = signal(0);
  channelsSize = 10;
  channelsTotal = signal(0);
  channelsLoading = signal(false);
  channelsHasNext = signal(true);
  error = signal<string | null>(null);
  selectedCategory = signal('');
  selectedCountry = signal('');
  /** Language filter (ISO 639-3). Persisted in LocaleService — browser/OS UI
   *  language is the default on a fresh profile; '' = all languages. */
  readonly selectedLanguage = computed<string>(() => this.locale.epgLanguageCode());
  /** Language facet options from the backend catalog (ISO 639-3 codes). */
  availableLanguages = signal<string[]>([]);
  searchQuery = signal('');
  sortBy = signal('');
  uiState = inject(UiStateService);
  // --- Show Search State ---
  showSearchQuery = signal('');
  showShowAutocomplete = signal(false);
  showSearchSuggestions = signal<string[]>([]);
  showSearchSelected = signal('');
  showShowSearchResults = signal(false);
  showSearchResults = signal<EpgEntry[]>([]);
  showSearchHovered = signal('');
  // --- Scheduled Recordings Modal State ---
  showScheduledRecordingsModal = signal(false);
  scheduledRecordings = signal<any[]>([]);
  scheduledRecordingsLoaded = signal(false);
  /**
   * Overlapping OTA airings the host has no tuner for — one block per
   * oversubscribed window, each offering every show in it to cancel. The same
   * rows carry their message in `scheduledRecordings` (rec.tunerConflictMessage)
   * so the list below marks which airings the warning is about.
   */
  tunerConflictGroups = computed(() => this.recordingScheduler.tunerConflicts().groups);
  /** One headline + one sentence per group, shared with the library panel. */
  readonly describeTunerConflict = describeTunerConflict;
  readonly conflictHeadline = describeConflictHeadline;
  recordNotice = signal<string | null>(null);
  // --- Series Recordings Modal State ---
  showSeriesRecordingsModal = signal(false);
  seriesRecordings = signal<any[]>([]);
  seriesRecordingsLoading = signal(false);
  seriesRecordingsError = signal<string | null>(null);
  // --- Series Recording State ---
  seriesRecordingEnabled = signal<Map<string, boolean>>(new Map());
  seriesRecordingLoading = signal(false);
  // ViewChild for video element
  @ViewChild('videoPlayer') videoPlayer!: ElementRef<HTMLVideoElement>;
  /**
   * Reactive handle on the same element, for the shared transport overlay:
   * a signal query re-renders the overlay's `video` binding as soon as the
   * player exists, where the imperative @ViewChild above is read on demand
   * by the caption/PSIP/fullscreen code.
   */
  readonly videoElQuery = viewChild<ElementRef<HTMLVideoElement>>('videoPlayer');
  readonly videoEl = computed(() => this.videoElQuery()?.nativeElement ?? null);
  @ViewChild('epgGridContainer') epgGridContainer!: ElementRef<HTMLDivElement>;

  // HLS.js instance for time-shifted playback
  private hlsInstance: Hls | null = null;
  // Guards the one-shot fallback from direct (CDN) playback to the backend
  // proxy, so a failing proxied stream cannot loop the two playback paths.
  private directPlaybackFallbackTriggered = false;
  // True while playing directly from the CDN (bypassing the backend); guards the
  // playbackUrl effect below so it doesn't reattach HLS with backend-specific rewrites.
  private isDirectPlayback = signal(false);

  /** Reset also cancels the OTA playlist poller. */
  // A live stream that goes QUIET (no hls.js error at all) used to be
  // indistinguishable from a working one: the frame froze and nothing else
  // happened. The stall watch arms a timer that only progress clears, and
  // re-attaches within a bounded, rate-limited budget.
  private liveStallCleanup: (() => void) | null = null;
  private liveStallLog: number[] = [];
  /** Detaches the one-shot "first interaction unmutes" listeners. */
  private autoplayUnmuteCleanup: (() => void) | null = null;

  /**
   * Watch `video` for a stream that stops delivering media.
   *
   * Progress (`timeupdate`, a `playing` event, a `progress` event) re-arms the
   * timer, so a healthy stream never trips it. A full window with no progress
   * while the user is still watching — not paused, still on this URL — is a
   * stalled stream: re-attach onto the SAME url (a fresh hls.js instance; the
   * attach methods destroy the previous one), at most `STALL_RECONNECT_MAX`
   * times per `STALL_WINDOW_MS`, then say what happened rather than leaving a
   * frozen frame on screen.
   */
  private armLiveStallWatch(video: HTMLVideoElement, url: string, direct: boolean): void {
    this.clearLiveStallWatch();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const disarm = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const arm = () => {
      disarm();
      timer = setTimeout(() => {
        timer = null;
        this.onLiveStall(video, url, direct);
      }, STALL_AFTER_MS);
    };
    const mark = () => {
      if (stallWatchApplies(video.paused, video.ended)) {
        arm();
      }
    };
    // A PAUSE ends the watch until playback resumes. The timer armed before the
    // press used to keep running — `timeupdate`/`progress` stop when the element
    // pauses, so nothing cleared it — and `onLiveStall` then re-attached hls.js
    // onto the live edge, which RESUMED playback about twelve seconds later
    // (bench 2026-11-14, reported as "it only stays paused for a few seconds";
    // STALL_AFTER_MS is 12 s). hls.js keeps filling its buffer for a paused
    // element, so nothing is lost by waiting: `playing` arms it again.
    const paused = () => disarm();
    video.addEventListener('timeupdate', mark);
    video.addEventListener('playing', mark);
    video.addEventListener('progress', mark);
    video.addEventListener('pause', paused);
    video.addEventListener('ended', paused);
    arm();
    this.liveStallCleanup = () => {
      disarm();
      video.removeEventListener('timeupdate', mark);
      video.removeEventListener('playing', mark);
      video.removeEventListener('progress', mark);
      video.removeEventListener('pause', paused);
      video.removeEventListener('ended', paused);
    };
  }

  private clearLiveStallWatch(): void {
    this.liveStallCleanup?.();
    this.liveStallCleanup = null;
  }

  private onLiveStall(video: HTMLVideoElement, url: string, direct: boolean): void {
    if (!this.isPlaying() || this.playbackUrl() !== url || !video.isConnected) {
      return; // the user moved on, or this is a torn-down player
    }
    if (!stallWatchApplies(video.paused, video.ended)) {
      // A held picture is not a stalled stream. `isPlaying()` is the SESSION, so
      // it stays true across a pause; without this guard the re-attach below
      // pressed play on the viewer's behalf a few seconds after the press.
      return;
    }
    const now = Date.now();
    this.liveStallLog = this.liveStallLog.filter((at) => now - at < STALL_WINDOW_MS);
    if (this.liveStallLog.length >= STALL_RECONNECT_MAX) {
      this.error.set(stalledStreamMessage());
      return;
    }
    this.liveStallLog.push(now);
    this.error.set(
      `The channel stopped sending video — reconnecting (${this.liveStallLog.length}/${STALL_RECONNECT_MAX})...`,
    );
    if (direct) {
      this.attachDirectHlsToVideo(url, video);
    } else {
      this.attachHlsToVideo(url);
    }
  }

  private resetHlsManifestRetryState(): void {
    if (this.hlsManifestRetryTimer) {
      clearTimeout(this.hlsManifestRetryTimer);
      this.hlsManifestRetryTimer = null;
    }
    if (this.otaPollTimer) {
      clearTimeout(this.otaPollTimer);
      this.otaPollTimer = null;
    }
    this.otaPollNoLockCount = 0;
    this.hlsManifestRetryCount = 0;
  }

  private scheduleHlsManifestRetry(m3u8Url: string, failureCode?: number, reattach?: (url: string) => void): boolean {
    if (this.hlsManifestRetryCount >= this.HLS_MANIFEST_MAX_RETRIES) {
      return false;
    }

    this.hlsManifestRetryCount += 1;
    const delay = this.HLS_MANIFEST_RETRY_BASE_DELAY_MS * this.hlsManifestRetryCount;
    this.error.set(`Live stream is starting (retry ${this.hlsManifestRetryCount}/${this.HLS_MANIFEST_MAX_RETRIES}${failureCode ? `, status ${failureCode}` : ''})...`);
    // 5xx from the playlist endpoint means the tuner session is not producing
    // data (yet). Hand control to a patient poller: marginal-RF sessions can
    // take a minute+ to lock, so keep watching and recover hls.js when the
    // playlist turns healthy; surface backend tuner diagnostics if it reports
    // the tuner never locked. (Direct-CDN playback passes its own reattach
    // callback and never uses the OTA poller — there is no tuner session.)
    if (failureCode && failureCode >= 500 && !reattach) {
      this.pollUnhealthyOtaPlaylist(m3u8Url);
      return false;
    }

    if (this.hlsManifestRetryTimer) {
      clearTimeout(this.hlsManifestRetryTimer);
    }

    const doReattach = reattach ?? ((url: string) => this.attachHlsToVideo(url));
    this.hlsManifestRetryTimer = setTimeout(() => {
      this.hlsManifestRetryTimer = null;
      if (!this.isPlaying() || this.playbackUrl() !== m3u8Url) {
        return;
      }
      doReattach(m3u8Url);
    }, delay);

    return true;
  }

  /**
   * Watch an OTA session's playlist while it is failing (4xx/5xx or empty).
   * When it finally serves a manifest, hand playback back to hls.js; if the
   * backend reports the tuner never locked, show an actionable message
   * instead of spinning forever.
   */
  private pollUnhealthyOtaPlaylist(m3u8Url: string, attempt: number = 0): void {
    if (!this.isPlaying() || this.playbackUrl() !== m3u8Url) {
      return; // user moved on
    }
    const url = m3u8Url;
    fetch(url)
      .then(async (res) => {
        if (!this.isPlaying() || this.playbackUrl() !== m3u8Url) {
          return;
        }
        if (res.ok) {
          const text = await res.text().catch(() => '');
          if (text.includes('#EXTM3U')) {
            // Session recovered (e.g. slow lock on a weak mux) — resume hls.js.
            this.otaPollNoLockCount = 0;
            this.error.set(null);
            this.attachHlsToVideo(m3u8Url);
            return;
          }
        }
        const body = await res.json().catch(() => null);
        const diagnostics = body?.diagnostics as { tunerLocked?: boolean; tunerStatus?: string } | undefined;
        if (diagnostics?.tunerLocked === false) {
          this.otaPollNoLockCount += 1;
          if (this.otaPollNoLockCount >= 2) {
            this.isBufferingSession.set(false);
            this.error.set(this.friendlyTunerError(String(body?.details || ''), diagnostics));
            return; // hardware-level failure — stop polling
          }
        }
        if (attempt >= 24) {
          this.isBufferingSession.set(false);
          this.error.set('Live stream failed to start — the tuner produced no playable data in time. Check the antenna signal and tuner hardware.');
          return;
        }
        this.otaPollTimer = setTimeout(() => this.pollUnhealthyOtaPlaylist(m3u8Url, attempt + 1), 5000);
      })
      .catch(() => {
        if (!this.isPlaying() || this.playbackUrl() !== m3u8Url) {
          return;
        }
        if (attempt >= 24) {
          this.isBufferingSession.set(false);
          this.error.set('Live stream failed to start — the tuner produced no playable data in time. Check the antenna signal and tuner hardware.');
          return;
        }
        this.otaPollTimer = setTimeout(() => this.pollUnhealthyOtaPlaylist(m3u8Url, attempt + 1), 5000);
      });
  }

  private epgInfiniteScrollBuffer = 300; // px from right edge to trigger load
  private epgInfiniteScrollLoading = false;
  isEpgDragging = signal(false);
  private epgDragStartX = 0;
  private epgDragStartY = 0;
  private epgDragStartScrollLeft = 0;
  // TV Remote Navigation State
  focusedChannelIndex = signal<number>(-1);
  focusedSlotIndex = signal<number>(-1);
  // Inject services
  epgService = inject(EpgService);
  zone = inject(NgZone);

  // --- Vertical endless scroll state ---
  // Show all channels by default, now based on mode
  visibleChannels = computed(() => this.displayedChannels());

  // Call this to reset visible channels (e.g., on filter change or after mode switch)
  // YouTube and embed-related stubs
  youtubeResolvedEmbed = signal<any>(null);
  youtubeService = new YoutubeService();
  sanitizer = inject(DomSanitizer);
  // Loading and filters
  skip(seconds: number) {
    const video = this.videoPlayer?.nativeElement;
    if (video) {
      // Use seekable range for live/HLS streams
      let seekStart = 0;
      let seekEnd = video.duration;
      if (video.seekable && video.seekable.length > 0) {
        seekStart = video.seekable.start(0);
        seekEnd = video.seekable.end(video.seekable.length - 1);
      }
      let newTime = video.currentTime + seconds;
      // Clamp to seekable range
      if (newTime < seekStart) newTime = seekStart;
      if (newTime > seekEnd) newTime = seekEnd;
      video.currentTime = newTime;
    }
  }
  loading = signal(false);
  filters = signal<any>(null);
  showTvControlsLegend = signal(true);

  private revealTvControlsLegend(): void {
    this.showTvControlsLegend.set(true);
    if (this.legendHideTimer) {
      clearTimeout(this.legendHideTimer);
    }
    this.legendHideTimer = setTimeout(() => {
      this.showTvControlsLegend.set(false);
      this.legendHideTimer = null;
    }, 5000);
  }

  // --- Player chrome autohide ---------------------------------------------
  // While video is actually playing (and nothing special is happening), the
  // transport row, close button and legend fade out after a few idle seconds
  // for a clean fullscreen feel. Any pointer/key/focus activity — or pausing,
  // buffering, or recording — brings them back and keeps them up.
  readonly playerControlsVisible = signal(true);
  /** True while the <video> reports itself paused (starts true). */
  readonly videoPaused = signal(true);
  readonly isFullscreen = signal(false);
  private playerIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly playerIdleMs = 4000;
  /** Last pointer/key/focus activity — recency-based pinning (see armPlayerIdleTimer). */
  private lastPlayerActivityAt = 0;
  private playerActivityListeners: Array<[string, EventListener]> = [];

  /** Chrome hides only mid-playback: never while paused, buffering, recording, or focused inside it. */
  readonly playerControlsHidden = computed(() =>
    !this.playerControlsVisible() &&
    this.isPlaying() &&
    !this.videoPaused() &&
    !this.isBufferingSession() &&
    !this.anyRecording()
  );

  private bindPlayerChromeAutohide(): void {
    if (typeof window === 'undefined') {
      return;
    }
    const wake = () => this.wakePlayerChrome();
    for (const name of ['pointermove', 'pointerdown', 'keydown', 'focusin'] as const) {
      window.addEventListener(name, wake, true);
      this.playerActivityListeners.push([name, wake]);
    }
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
  }

  private showPlayerChrome(): void {
    if (this.playerIdleTimer) {
      clearTimeout(this.playerIdleTimer);
      this.playerIdleTimer = null;
    }
    this.playerControlsVisible.set(true);
  }

  private armPlayerIdleTimer(): void {
    if (this.playerIdleTimer) {
      clearTimeout(this.playerIdleTimer);
    }
    this.playerIdleTimer = setTimeout(() => {
      this.playerIdleTimer = null;
      // Recency-based pin: the user interacting with the chrome keeps it up.
      // (Focus alone does NOT pin — the modal close button holds a static
      // focus after open, which would keep the chrome visible forever.)
      if (Date.now() - this.lastPlayerActivityAt < 2000) {
        return;
      }
      this.playerControlsVisible.set(false);
    }, this.playerIdleMs);
  }

  private wakePlayerChrome(): void {
    this.lastPlayerActivityAt = Date.now();
    this.showPlayerChrome();
    this.revealTvControlsLegend();
    if (this.isPlaying() && !this.videoPaused() && !this.isBufferingSession()
      && !this.anyRecording()) {
      this.armPlayerIdleTimer();
    }
  }

  /**
   * Pauses the ELEMENT has reported, counted. The autoplay retry arms a timer
   * and must not undo a pause that arrives while it waits (see
   * attemptAutoplay) — a timestamp cannot separate the two, because a retry can
   * be armed after playback started (an aborted play() from a re-attach).
   */
  private elementPauseCount = 0;

  /** Video play/pause events keep the chrome pinned while paused. */
  onVideoPlayState(paused: boolean): void {
    this.videoPaused.set(paused);
    if (paused) {
      this.elementPauseCount += 1;
    }
  }

  // --- Fullscreen ----------------------------------------------------------
  private lastFullscreenChangeAt = 0;

  private readonly onFullscreenChange = (): void => {
    this.isFullscreen.set(!!document.fullscreenElement);
    this.lastFullscreenChangeAt = Date.now();
  };

  /**
   * True right after a fullscreen transition — some engines deliver the Esc
   * keydown *after* they already exited fullscreen, and without this guard
   * that keydown would fall through to stopPlayback and kill the stream.
   */
  private justLeftFullscreen(): boolean {
    return Date.now() - this.lastFullscreenChangeAt < 600;
  }

  toggleVideoFullscreen(): void {
    const shell = document.getElementById('iptvPlayerShell');
    if (!shell) {
      return;
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    } else {
      void shell.requestFullscreen().catch(() => undefined);
    }
    this.wakePlayerChrome();
  }

  private requestPlaybackFullscreen(): void {
    const root = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    };

    try {
      if (document.fullscreenElement) {
        return;
      }

      if (root.requestFullscreen) {
        void root.requestFullscreen().catch(() => undefined);
        return;
      }

      if (root.webkitRequestFullscreen) {
        root.webkitRequestFullscreen();
      }
    } catch {
      // Ignore fullscreen failures; playback should still continue.
    }
  }

  private exitPlaybackFullscreen(): void {
    const doc = document as Document & {
      webkitExitFullscreen?: () => Promise<void> | void;
    };

    try {
      if (doc.fullscreenElement && doc.exitFullscreen) {
        void doc.exitFullscreen().catch(() => undefined);
        return;
      }

      if (doc.webkitExitFullscreen) {
        doc.webkitExitFullscreen();
      }
    } catch {
      // Ignore exit failures; player teardown should still continue.
    }
  }


  /**
   * Handle channel logo click - behavior depends on context
   * - For authenticated users: start time-shifted recording and play from beginning
   * - In native browser: open stream URL in new tab
   */
  onChannelLogoClick(channel: ChannelEpgTimelineDto): void {
    const streamUrl = this.resolvePlayableStreamUrl(channel);
    if (!channel || !streamUrl) {
      this.error.set(this.channelMode() === 'broadcast'
        ? 'No mapped tuner channel is available for this broadcast station.'
        : 'No stream URL available for this channel.');
      return;
    }

    if (isAtscChannelUrl(streamUrl)) {
      this.startBroadcastLivePlayback(channel, streamUrl, 'channel-switch');
      return;
    }

    // Directly-playable (http/https) streams always play straight from the CDN
    // in this tab (bypassing the backend proxy), even when the local
    // thedoreyclient backend is reachable.
    if (/^https?:\/\//i.test(streamUrl)) {
      this.startDirectPlayback(channel, streamUrl);
      return;
    }

    this.startBufferedPlayback(channel, streamUrl, 'channel-switch');
  }

  /**
   * Start time-shifted recording and play from beginning using HLS
   */
  private startTimeShiftedRecording(channel: ChannelEpgTimelineDto): void {
    // Implement time-shifted recording logic here if supported
    // For now, just play the channel
    this.playChannel(channel);
  }

  // ---- Local in-browser recording (WebCodecs; platform capability decides) ----

  /**
   * Gate for the player-chrome "Record locally" button. Browser: platform
   * capability (WebCodecs + OPFS). Desktop shell: always available — ffmpeg
   * runs natively (no WebCodecs needed) and the file lands in the recordings
   * library, so the shell must never fall into the webview's OPFS pipeline
   * (WebKitGTK cannot write OPFS).
   */
  readonly localRecordingAvailable = computed(() =>
    this.nativeMedia.available || this.capabilities.iptvRecording);

  /** Active native capture session id (desktop shell only). */
  private nativeRecordingSessionId = signal<string | null>(null);
  /** Elapsed seconds of the active native capture (1s tick while running). */
  private nativeRecordingElapsedSeconds = signal(0);
  private nativeRecordingTimer: ReturnType<typeof setInterval> | null = null;

  /** True when a capture is running in either engine (drives the record button). */
  readonly anyRecording = computed(() =>
    this.webcodecsRecorder.isRecording() || this.nativeRecordingSessionId() !== null);

  /**
   * Start/stop recording the channel on screen. Desktop shell: ffmpeg
   * captures natively (survives window close; indexed into the recordings
   * library). Browser: WebCodecs records the HLS stream into OPFS.
   */
  async toggleLocalRecording(): Promise<void> {
    if (this.nativeMedia.available) {
      // Desktop shell: native ffmpeg capture — the same engine the scheduler
      // uses, so files land in the recordings library with identical naming.
      if (this.nativeRecordingSessionId()) {
        const id = this.nativeRecordingSessionId();
        this.nativeRecordingSessionId.set(null);
        this.stopNativeRecordingTimer();
        if (id) { await this.nativeMedia.stop(id); }
        return;
      }
      const channel = this.currentChannel();
      if (!channel) { return; }
      const streamUrl = this.resolvePlayableStreamUrl(channel);
      // atsc:// URLs record through the native DVR pipeline (the shell tunes
      // the channel and captures its HLS — media.rs start_ota_record).
      if (!streamUrl || (!/^https?:\/\//i.test(streamUrl) && !isAtscChannelUrl(streamUrl))) {
        this.error.set('Local recording needs a direct http(s) HLS stream.');
        return;
      }
      const hint = this.localRecordingNameHint();
      const title = [hint.show, hint.channel].filter(Boolean).join('__');
      const sessionId = await this.nativeMedia.startTimeshift({
        streamUrl,
        channelName: String(hint.channel ?? channel.channelName ?? 'IPTV'),
        title: title || undefined,
      });
      if (sessionId) {
        this.nativeRecordingSessionId.set(sessionId);
        this.startNativeRecordingTimer();
        this.captureToasts.push({
          tone: 'success',
          title: `Recording ${hint.channel || 'channel'}`,
          detail: 'Native capture started — it continues if the window closes',
        });
      } else {
        this.error.set('Could not start the native recording.');
      }
      return;
    }

    if (this.webcodecsRecorder.isRecording()) {
      this.webcodecsRecorder.stop();
      return;
    }
    const channel = this.currentChannel();
    if (!channel) { return; }

    const streamUrl = this.resolvePlayableStreamUrl(channel);
    if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) {
      this.error.set('Local recording needs a direct http(s) HLS stream.');
      return;
    }

    try {
      const fileName = await this.webcodecsRecorder.record({
        playlistUrl: streamUrl,
        maxSeconds: 300,
        fileNameHint: this.localRecordingNameHint(),
      });
      if (fileName) {
        console.info('[local-recording] saved to OPFS:', fileName);
      }
    } catch (err: any) {
      this.error.set(`Local recording failed: ${err?.message ?? err}`);
    }
  }

  /**
   * File-name metadata for a local recording of the channel on screen:
   * the show title currently airing (EPG) plus the channel name, so files
   * read like `Show_Channel_YYYYMMDD_HHMM.mp4` instead of `iptv-<ts>.mp4`.
   */
  private localRecordingNameHint(): { show?: string; channel?: string } {
    const channel = this.currentChannel();
    const channelName = String(channel?.channelName ?? '').trim();
    let show = '';
    const epg = (channel as any)?.epg as Array<Record<string, any>> | undefined;
    const now = Date.now();
    for (const airing of epg ?? []) {
      const start = this.parseUtc(airing['start_time'] ?? airing['startTime'] ?? '').getTime();
      const end = this.parseUtc(airing['end_time'] ?? airing['endTime'] ?? '').getTime();
      if (start <= now && now < end) {
        show = String(airing['title'] ?? '').trim();
        break;
      }
    }
    return { show: show || undefined, channel: channelName || undefined };
  }

  formatLocalRecordingTime(): string {
    const s = this.nativeRecordingSessionId()
      ? this.nativeRecordingElapsedSeconds()
      : this.webcodecsRecorder.elapsedSeconds();
    const m = Math.floor(s / 60);
    const sec = String(s % 60).padStart(2, '0');
    return `${m}:${sec}`;
  }

  private startNativeRecordingTimer(): void {
    this.nativeRecordingElapsedSeconds.set(0);
    this.nativeRecordingTimer = setInterval(
      () => this.nativeRecordingElapsedSeconds.update((s) => s + 1),
      1000,
    );
  }

  private stopNativeRecordingTimer(): void {
    if (this.nativeRecordingTimer) {
      clearInterval(this.nativeRecordingTimer);
      this.nativeRecordingTimer = null;
    }
  }

  /**
   * A schedule row's reason in the modal: an airing the app ended from outside
   * says so, in the same sentence the library row uses, instead of the raw
   * SIGKILL note the recorder left behind.
   */
  scheduleRowReason(rec: any): string {
    return scheduleReasonText(rec);
  }

  openScheduledRecordingsModal(): void {
    this.showScheduledRecordingsModal.set(true);
    // Re-read the tuner count first: the modal's conflict block (and which
    // shows it offers to cancel) depends on how many tuners exist right now.
    void this.recordingScheduler.refreshTunerCount().then(() => this.refreshScheduledRecordings());
    this.refreshScheduledRecordings();
  }

  closeScheduledRecordingsModal(): void {
    this.showScheduledRecordingsModal.set(false);
    this.scheduledRecordings.set([]);
  }
  /**
   * Play channel stream
   */
  async playChannel(channel: ChannelEpgTimelineDto): Promise<void> {
    const streamUrl = this.resolvePlayableStreamUrl(channel);
    if (!channel || !streamUrl) {
      this.error.set(this.channelMode() === 'broadcast'
        ? 'No mapped tuner channel is available for this broadcast station.'
        : 'No stream URL available for this channel.');
      return;
    }

    if (isAtscChannelUrl(streamUrl)) {
      this.startBroadcastLivePlayback(channel, streamUrl, 'play-channel');
      return;
    }

    // Browser-direct: stream straight from the CDN (no thedoreyclient).
    this.startDirectPlayback(channel, streamUrl);
  }

  private resolvePlayableStreamUrl(channel: ChannelEpgTimelineDto): string | null {
    if (!channel) {
      return null;
    }

    const directUrl = normalizeBroadcastChannelUrl(
      String((channel as any).streamUrl ?? (channel as any).channelUrl ?? '').trim(),
    );
    if (directUrl) {
      return directUrl;
    }

    const stationId = String((channel as any).stationId ?? '').trim();
    if (!stationId) {
      return null;
    }

    return this.mappedBroadcastChannelUrls().get(stationId) || null;
  }


  private async startBroadcastLivePlayback(channel: ChannelEpgTimelineDto, streamUrl: string, reason: string): Promise<void> {
    this.requestPlaybackFullscreen();
    this.stopActiveBackendPlayback(reason);
    this.error.set(null);
    this.currentChannel.set(channel);
    this.isPlaying.set(true);
    this.isBufferingSession.set(true);
    this.isDirectPlayback.set(false);
    this.revealTvControlsLegend();

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    const channelName = channel?.channelName || channel?.callsign || 'Broadcast';
    if (this.nativeMedia.available) {
      // Desktop shell: the shell tunes the channel (dvbv5-zap), ffmpeg remuxes
      // to a live HLS playlist, and the webview plays the playlist through the
      // asset protocol once the tuner produces its first segment.
      const sessionId = await this.nativeMedia.startTunerLive({ atscUrl: streamUrl, channelName });
      if (!sessionId) {
        this.isBufferingSession.set(false);
        // Prefer the shell's own failure text: the generic fallback hid the
        // reason the session died (no tuner found, tsp missing, no signal).
        this.error.set(
          this.friendlyTunerError(
            this.nativeMedia.lastInvokeError() ?? 'tuner session failed to start',
          ),
        );
        return;
      }
      const playlistUrl = await this.nativeMedia.tunerPlaylistUrl(sessionId);
      this.isBufferingSession.set(false);
      if (!playlistUrl) {
        this.currentLiveDvrSession.set(null);
        this.error.set(this.friendlyTunerError('no playlist available for the tuner session'));
        return;
      }
      this.currentLiveDvrSession.set(sessionId);
      this.startBackendHlsPlayback(channel, playlistUrl, reason);
      this.startCaptionPoll(sessionId);
      this.startPsipPoll(sessionId, channel);
      return;
    }
    // Plain browser: no tuner hardware is reachable (tuner control lives in
    // the desktop shell) — say so instead of silently failing.
    this.isBufferingSession.set(false);
    this.error.set(
      'Broadcast (OTA) playback needs the desktop app — the tuner hardware is controlled natively there.'
    );
    this.isPlaying.set(false);
  }

  /**
   * Translate a tuner-backend failure into an actionable message. The backend
   * attaches `diagnostics` (tuner lock + last RF status captured from
   * dvbv5-zap/dvbv5-scan) when an OTA session fails.
   */
  private friendlyTunerError(details: string, diagnostics?: { tunerLocked?: boolean; tunerStatus?: string }): string {
    const d = details || '';
    if (diagnostics?.tunerLocked === false && diagnostics.tunerStatus) {
      return `No tuner signal lock — check the antenna connection and cabling. Last tuner status: ${diagnostics.tunerStatus}`;
    }
    if (diagnostics?.tunerLocked === false) {
      return 'No tuner signal lock — check the antenna connection and cabling.';
    }
    if (/exited before creating playlist/i.test(d)) {
      return 'The tuner pipeline exited immediately — the tuner may be in use by another recording, or its driver failed to load.';
    }
    if (/Can.t find channel|not found in channel file/i.test(d)) {
      return 'Tuner channel file mismatch — re-run the channel scan in Settings.';
    }
    if (/No DVB demux device node/i.test(d)) {
      return 'No tuner hardware detected — check that the USB tuner is plugged in and passed through.';
    }
    if (/tsp \(TSDuck\) not found/i.test(d)) {
      return 'The Windows TV pipeline needs TSDuck — install it (winget install -e --id TSDuck.TSDuck), then reopen the app.';
    }
    if (/tsp exited early|no TS output/i.test(d)) {
      return 'The tuner produced no signal — check the antenna connection, or the tuner may be busy in another app.';
    }
    return `Could not start tuner playback: ${d}`;
  }

  /**
   * Absolute-ize a backend-relative playback URL against the configured
   * backend root. See `resolveBackendUrl` in playback-url.util.ts for the
   * /api/ → /client-api/ gateway rewrite rules (unit-tested there).
   */
  private resolveBackendUrl(playbackUrl: string): string {
    return resolveBackendUrl(playbackUrl, '');
  }

  /** Backend HLS playback (live DVR / OTA). The playbackUrl effect attaches HLS
   *  when this is an .m3u8 URL, with manifest-retry handling for slow tuner starts. */
  private startBackendHlsPlayback(channel: ChannelEpgTimelineDto, m3u8Url: string, _reason: string): void {
    this.error.set(null);
    this.currentChannel.set(channel);
    this.isPlaying.set(true);
    this.isBufferingSession.set(false);
    this.isDirectPlayback.set(false);
    this.startedMuted.set(false);
    this.clearAutoplayUnmute();
    this.resetHlsManifestRetryState();
    this.revealTvControlsLegend();
    this.playbackUrl.set(m3u8Url);
  }


  private startBufferedPlayback(channel: ChannelEpgTimelineDto, streamUrl: string, reason: string): void {
    if (!streamUrl) {
      this.error.set('No stream URL available for this channel.');
      return;
    }

    this.requestPlaybackFullscreen();
    this.stopActiveBackendPlayback(reason);
    this.error.set(null);
    this.currentChannel.set(channel);
    this.isPlaying.set(true);
    this.isBufferingSession.set(true);
    this.isDirectPlayback.set(false);
    this.resetHlsManifestRetryState();
    this.revealTvControlsLegend();

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    // Browser-direct playback (kept as a named entry point: this is also the
    // fallback for CORS-restricted CDNs and broadcast stations).
    this.startDirectPlayback(channel, streamUrl);
  }

  /**
   * Play a stream straight from the CDN in this tab (no backend proxy), for when
   * the local thedoreyclient backend isn't reachable. Mirrors the standalone
   * assets/stream-player.html approach: plain hls.js with no URL rewriting.
   */
  private startDirectPlayback(channel: ChannelEpgTimelineDto, streamUrl: string): void {
    this.requestPlaybackFullscreen();
    this.stopActiveBackendPlayback('direct-playback');
    this.error.set(null);
    this.currentChannel.set(channel);
    this.isPlaying.set(true);
    this.isBufferingSession.set(false);
    this.resetHlsManifestRetryState();
    this.revealTvControlsLegend();
    this.isDirectPlayback.set(true);
    this.audioFallbackFor = null;
    this.directPlaybackFallbackTriggered = false;
    this.directParseFailures = 0;
    this.directInitParsed = false;
    this.directVideoParsed = false;
    this.convertingMedia.set(null);
    this.audioRenditions.set([]);
    this.selectedAudioRendition.set(0);
    this.startedMuted.set(false);
    this.clearAutoplayUnmute();
    this.playbackUrl.set(streamUrl);

    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    // The shell's probe has already read this stream and found a picture this
    // engine cannot demux (MPEG-2). Converting from the first second beats a
    // black screen while hls.js silently drops the PID — and on a LAN tab,
    // where media arrives through the shell's IPC bridge, the first fragment
    // can take far longer than the stall watchdog is willing to wait.
    const probedVideo = probedVideoConversion(this.probedCodecs(), channel);
    if (probedVideo.needsConversion && this.nativeMedia.available) {
      void this.fallBackToTranscodedStream(streamUrl, true, probedVideo.codec);
      return;
    }

    this.attachDirectHlsToVideoWhenReady(streamUrl);
  }

  /** AC-3/E-AC-3 that this engine's MSE cannot decode (Chromium: no sound). */
  private audioCodecUnplayable(codec: string): boolean {
    const c = codec.trim().toLowerCase();
    if (!/^(ac-3|ec-3|ac3|eac3)/.test(c)) { return false; }
    const mse = (globalThis as any).MediaSource;
    return !(mse?.isTypeSupported?.(`audio/mp4; codecs="${c}"`));
  }

  /**
   * Populate the audio-rendition picker from the hls.js instance and keep it in
   * step with hls.js's own selection (a default rendition, or a switch it made
   * itself, must not leave the control showing the wrong track).
   */
  private wireAudioRenditions(hls: Hls): void {
    // The viewer's remembered language applies once per playback, when the
    // rendition list first exists (hls.js publishes it after the master
    // playlist, not at construction).
    this.renditionRestored = false;
    this.renditionRestoreTries = 0;
    const sync = () => {
      const tracks = hls.audioTracks ?? [];
      this.audioRenditions.set(tracks.map((t: any, index: number) => ({
        index,
        label: audioRenditionLabel(t, index),
      })));
      this.selectedAudioRendition.set(Math.max(0, hls.audioTrack ?? 0));
      if (this.renditionRestored || tracks.length < 2) { return; }
      const channel = this.currentChannel();
      if (!channel) { return; }
      const stored = readAudioRendition(defaultRenditionStorage(), channel, tracks.length);
      if (stored === null) {
        // Nothing remembered for this channel: nothing to restore, ever.
        this.renditionRestored = true;
        return;
      }
      if (stored === Math.max(0, hls.audioTrack ?? 0)) {
        this.renditionRestored = true;
        return;
      }
      // hls.js commits its own `DEFAULT=YES` choice right after the master
      // playlist, so a single assignment can be overwritten a moment later
      // (bench 2026-11-02: reopening ZDFneo came back on track 0 while the
      // stored choice was 3). Re-apply on the next switch, bounded.
      if (this.renditionRestoreTries >= 3) {
        this.renditionRestored = true;
        return;
      }
      this.renditionRestoreTries++;
      hls.audioTrack = stored;
      this.selectedAudioRendition.set(stored);
    };
    sync();
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, sync);
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, sync);
  }

  /** Play a different EXT-X-MEDIA audio rendition; hls.js reloads the buffer.
   *  Only meaningful on the direct CDN path — a transcode maps `0:a:0`, so the
   *  shell's playlist carries exactly the one track. The choice is remembered
   *  per channel (localStorage, this viewer's own tab). */
  onAudioRenditionChange(event: Event): void {
    const index = Number((event.target as HTMLSelectElement).value);
    if (!Number.isFinite(index)) { return; }
    const hls = this.hlsInstance;
    if (!hls) { return; }
    hls.audioTrack = index;
    this.renditionRestored = true;
    this.selectedAudioRendition.set(index);
    const channel = this.currentChannel();
    if (channel) {
      saveAudioRendition(defaultRenditionStorage(), channel, index);
    }
  }

  /**
   * MPEG-2 / MPEG-4 Part 2 video: no MSE decoder in any browser, so the PID is
   * dropped. Only these legacy broadcast codecs are named here — an HEVC or AV1
   * channel gets the engine's own answer from `isTypeSupported` rather than a
   * guess made by this app.
   */
  private videoCodecUnplayable(codec: string): boolean {
    const c = codec.trim().toLowerCase();
    if (!/^(mp2v|mpeg2video|mp4v|mpeg4)/.test(c)) { return false; }
    const mse = (globalThis as any).MediaSource;
    return !(mse?.isTypeSupported?.(`video/mp4; codecs="${c}"`));
  }

  private audioFallbackFor: string | null = null;

  /**
   * hls.js could not parse any of the channel's segments. Counted because ONE
   * unparsable fragment is a hiccup worth retrying, while a channel whose
   * media PID the engine cannot demux (MPEG-2 video with no MSE decoder) fails
   * on every fragment — the second failure is the signal, and a channel with
   * no video track yet is exactly that case.
   */
  private directParseFailures = 0;
  /** The remembered rendition has been applied (or there is none to apply). */
  private renditionRestored = false;
  private renditionRestoreTries = 0;
  /** True once one init segment parsed, so "no video yet" is no longer evidence. */
  private directInitParsed = false;
  /** True once a VIDEO track parsed: an external audio rendition's own init
   *  segment carries none, and must not be read as a dropped picture. */
  private directVideoParsed = false;

  /**
   * The stream carries something this engine cannot decode: hand it to the
   * shell's ffmpeg and play THAT playlist. Audio-only by default (video copied,
   * audio → stereo AAC); `transcodeVideo` also re-encodes the video, which is
   * what an MPEG-2/MPEG-4-Part-2 channel needs in a browser (no MSE decoder for
   * either, so hls.js drops the video PID: audio-only, or nothing at all).
   * Needs the shell (desktop or its LAN gateway); otherwise say why it is mute.
   */
  private async fallBackToTranscodedStream(
    streamUrl: string,
    transcodeVideo = false,
    sourceCodec: string | null = null,
  ): Promise<void> {
    const key = transcodeVideo ? `video:${streamUrl}` : `audio:${streamUrl}`;
    if (this.audioFallbackFor === key) { return; }
    this.audioFallbackFor = key;
    const channel = this.currentChannel();
    if (!this.nativeMedia.available || !channel) {
      this.error.set(transcodeVideo
        ? 'This channel is broadcast in a video format this browser cannot decode. Open it in the desktop app (or its LAN page) to watch it.'
        : 'This channel plays in an audio format this browser cannot decode. Open it in the desktop app (or its LAN page) to hear it.');
      return;
    }
    // The grid reads this: a viewer who tunes the channel again is told up
    // front that it is converted, instead of wondering why it starts slowly.
    // Recorded only once the shell has agreed to do it — a bare browser that
    // cannot convert anything must not leave a note saying otherwise.
    this.recordConversionNote(transcodeVideo ? 'video' : 'audio', sourceCodec);
    // The direct stream may already be PLAYING by the time the dropped audio
    // is visible (it only shows in the first init segment), so release the
    // element before the transcode's MediaSource takes it over — attaching a
    // fresh source to a used, playing element is what wedges MSE buffering.
    // The picker goes with it: the transcode maps one audio PID, so a
    // rendition index from the source manifest means nothing here.
    this.clearLiveStallWatch();
    this.audioRenditions.set([]);
    this.selectedAudioRendition.set(0);
    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }
    const video = this.videoPlayer?.nativeElement;
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    this.isBufferingSession.set(true);
    this.convertingMedia.set(transcodeVideo ? 'video' : 'audio');
    const name = channel.channelName || 'IPTV';
    const sessionId = await this.nativeMedia.iptvTsStart(streamUrl, name, transcodeVideo);
    if (!sessionId || this.currentChannel() !== channel) {
      this.convertingMedia.set(null);
      this.isBufferingSession.set(false);
      if (sessionId) { void this.nativeMedia.stop(sessionId); }
      if (!sessionId) {
        this.error.set(this.nativeMedia.lastInvokeError() ?? 'Could not convert this channel for this browser.');
      }
      return;
    }
    const playlistUrl = await this.nativeMedia.radioOtaLivePlaylistUrl(sessionId);
    this.convertingMedia.set(null);
    this.isBufferingSession.set(false);
    if (!playlistUrl) {
      void this.nativeMedia.stop(sessionId);
      this.error.set('Conversion for this channel produced no playlist.');
      return;
    }
    this.currentLiveDvrSession.set(sessionId);
    this.startBackendHlsPlayback(channel, playlistUrl, transcodeVideo ? 'video-transcode' : 'audio-transcode');
  }

  private attachDirectHlsToVideoWhenReady(streamUrl: string, attemptsLeft: number = 10): void {
    const video: HTMLVideoElement | undefined = this.videoPlayer?.nativeElement;
    if (video) {
      this.attachDirectHlsToVideo(streamUrl, video);
      return;
    }
    if (attemptsLeft <= 0) {
      this.error.set('Direct playback failed: video element not ready.');
      return;
    }
    setTimeout(() => this.attachDirectHlsToVideoWhenReady(streamUrl, attemptsLeft - 1), 50);
  }

  private attachDirectHlsToVideo(streamUrl: string, video: HTMLVideoElement): void {
    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }

    // MSE-first: Chromium/Edge report canPlayType('…mpegurl') = "maybe" but
    // their native demuxer cannot parse HLS (dead video,
    // DEMUXER_ERROR_COULD_NOT_PARSE — bench repro 2026-10-06), so a
    // truthy-mime gate routed them into a broken native video.src while
    // hls.js/MSE plays the same stream fine. Native video.src HLS is the
    // FALLBACK for engines without MSE (iOS Safari, Tizen) — same ordering
    // as assets/stream-player.html.
    if (!Hls.isSupported()) {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = streamUrl;
        video.load();
        this.attemptAutoplay(video);
        return;
      }
      this.error.set('HLS is not supported in this browser.');
      return;
    }

    // Desktop shell: route manifests/segments through the Rust http plugin
    // (CORS-free). Plain browser: stock loader, direct from the CDN.
    void this.createHlsInstance().then((hls) => {
      if (!hls) { return; }
      this.hlsInstance = hls;
      this.wireAudioRenditions(hls);
      hls.loadSource(streamUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        const codecs = (data?.levels ?? []).map((l: any) => String(l?.audioCodec ?? ''));
        const badAudio = codecs.find((c) => this.audioCodecUnplayable(c));
        if (badAudio) {
          void this.fallBackToTranscodedStream(streamUrl, false, badAudio);
          return;
        }
        // A declared video codec this engine cannot demux (MPEG-2 in every
        // browser, MPEG-4 Part 2 in Chromium) is the same class of failure as
        // AC-3 audio — and worse, because hls.js drops the PID silently.
        const videoCodecs = (data?.levels ?? []).map((l: any) => String(l?.videoCodec ?? ''));
        const badVideo = videoCodecs.find((c) => this.videoCodecUnplayable(c));
        if (badVideo) {
          void this.fallBackToTranscodedStream(streamUrl, true, badVideo);
          return;
        }
        this.resetHlsManifestRetryState();
        this.armLiveStallWatch(video, streamUrl, true);
        this.attemptAutoplay(video);
      });
      hls.on(Hls.Events.FRAG_PARSING_INIT_SEGMENT, (_e, data: any) => {
        this.directInitParsed = true;
        // An external audio rendition emits its OWN audio-only init segment,
        // so only a segment that carried the picture proves the video parsed.
        const hasVideo = !!(data?.tracks?.video || data?.tracks?.audiovideo);
        if (hasVideo) {
          this.directVideoParsed = true;
        }
        const audioCodec = String(data?.tracks?.audio?.codec ?? '');
        if (this.audioCodecUnplayable(audioCodec)) {
          void this.fallBackToTranscodedStream(streamUrl, false, audioCodec);
          return;
        }
        // hls.js DROPS an audio PID it cannot use rather than failing: with no
        // AC-3 support in this engine it skips the stream's AC-3 PID and the
        // init segment holds the video track alone — no error, just picture
        // with no sound. A master playlist without `CODECS` (the normal shape
        // for these free feeds) gives the manifest check above nothing to
        // read, so this is where the missing audio is actually visible.
        if (initSegmentDroppedAudio(
          data?.tracks,
          hls.audioTracks ?? [],
          Math.max(0, hls.audioTrack ?? 0),
        )) {
          void this.fallBackToTranscodedStream(streamUrl);
          return;
        }
        // The same drop, on the video side: an MPEG-2 channel parses to an
        // audio-only init segment (hls.js has no MPEG-2 REMUXER), so the tab
        // would play sound over a black picture and report no error at all.
        // A rendition with its own `uri` is the exception the helper encodes.
        if (initSegmentDroppedVideo(
          data?.tracks,
          hls.audioTracks ?? [],
          Math.max(0, hls.audioTrack ?? 0),
        )) {
          void this.fallBackToTranscodedStream(streamUrl, true);
          return;
        }
        // The picture really parsed and the engine kept both tracks: this
        // channel plays as it is, so a conversion note from an older session
        // is stale. (The separate audio segment of an external rendition
        // proves nothing about the video, so it must not clear anything.)
        if (hasVideo) {
          this.clearConversionNote();
        }
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (String(data.details) === 'bufferAddCodecError') {
          const mime = String((data as any).mimeType ?? '');
          const codec = mime.replace(/^.*codecs="?([^"]+)"?$/, '$1') || 'ac-3';
          if (this.audioCodecUnplayable(codec)) {
            void this.fallBackToTranscodedStream(streamUrl, false, codec);
            return;
          }
          if (this.videoCodecUnplayable(codec)) {
            void this.fallBackToTranscodedStream(streamUrl, true, codec);
            return;
          }
        }
        // Nothing in this channel's segments can be demuxed by the engine
        // (an MPEG-2 + AC-3 mux, which throws fragParsingError on every
        // fragment): after three failures nothing has parsed at all, so hand
        // it to the shell instead of retrying a stream that never will. A
        // channel whose first video track has simply not arrived yet is
        // skipped — that is a slow start, not a codec — and the count only
        // runs while NOTHING has parsed, so one corrupt ad segment in an
        // otherwise playable channel never reaches it.
        if (String(data.details) === 'fragParsingError' && !this.directVideoParsed
          && ++this.directParseFailures >= 3) {
          void this.fallBackToTranscodedStream(streamUrl, true);
          return;
        }
        // A manifest whose DECLARED codecs this engine cannot parse never gets
        // as far as a segment, so the init-segment rules above never fire: the
        // player said "manifestIncompatibleCodecsError" and made no request at
        // all (bench 2026-11-17: TNT, Cartoon Network and History, which the
        // shell's converter can play). That is the one dead shape a tab can
        // survive, so ask for the video transcode — the shell re-encodes the
        // picture and the audio to something MSE here decodes.
        if (String(data.details) === 'manifestIncompatibleCodecsError') {
          void this.fallBackToTranscodedStream(streamUrl, true);
          return;
        }
        if (!data.fatal) { return; }
        // The same bounded retry budget the backend-proxied path has: free-
        // IPTV CDNs rate-limit or hiccup, and many streams work on attempt
        // 2-3. That includes the MEDIA playlist, not just the manifest — a
        // channel whose master playlist loads and whose stream then does not
        // (`levelLoadError`) is exactly the transient case worth retrying.
        // Retries keep the player open ("Live stream is starting…") instead
        // of killing it with a raw error on the first hiccup.
        const retriable = isRetriableHlsFailure(data.details);
        if (retriable && this.scheduleHlsManifestRetry(
          streamUrl,
          data.response?.code,
          (url) => this.attachDirectHlsToVideo(url, video),
        )) {
          return; // message + timer owned by scheduleHlsManifestRetry
        }
        if (!this.directPlaybackFallbackTriggered) {
          this.directPlaybackFallbackTriggered = true;
          this.error.set(this.friendlyHlsError(data));
        }
      });
    });
  }

  /**
   * Create an hls.js instance with the right loader for this environment:
   * the Rust-http-plugin loader inside the Tauri shell (CORS-free media),
   * hls.js's stock XHR loader in a plain browser (direct to the CDN).
   */
  private async createHlsInstance(extraConfig?: any): Promise<Hls | null> {
    const { default: HlsMod } = await import('hls.js');
    if (!HlsMod.isSupported()) {
      this.error.set('HLS is not supported in this browser.');
      return null;
    }
    const loaderConfig = await this.hlsLoaderConfig();
    return new HlsMod({ ...(extraConfig ?? {}), ...loaderConfig });
  }

  /** Loader config fragment: Tauri http-plugin loader in the shell, none in browsers. */
  private async hlsLoaderConfig(): Promise<any> {
    if (!isNativeShell()) { return {}; }
    try {
      const { nativeHlsConfig } = await import('../../services/native-hls-loader');
      return await nativeHlsConfig();
    } catch {
      return {};
    }
  }

  /**
   * Human-readable explanation for a fatal HLS error (see hls-failure.util:
   * the wording per failure stage, including the media-playlist case that
   * used to reach the viewer as hls.js's own token).
   */
  private friendlyHlsError(data: HlsFailureLike): string {
    return hlsFailureMessage(data);
  }

  private attachHlsToVideoWhenReady(m3u8Url: string, attemptsLeft: number = 10): void {
    const video: HTMLVideoElement | undefined = this.videoPlayer?.nativeElement;
    if (video) {
      this.attachHlsToVideo(m3u8Url);
      return;
    }
    if (attemptsLeft <= 0) {
      this.error.set('Buffered playback failed: video element not ready.');
      return;
    }
    setTimeout(() => this.attachHlsToVideoWhenReady(m3u8Url, attemptsLeft - 1), 50);
  }

  private attemptAutoplay(video: HTMLVideoElement): void {
    const originalMuted = video.muted;
    const tryPlay = () => video.play().catch((err: any) => err);

    void tryPlay().then((err) => {
      if (!err) {
        return;
      }

      const errName = String(err?.name || '');
      const errMessage = String(err?.message || '');
      const autoplayBlocked = errName === 'NotAllowedError' || /notallowed|autoplay/i.test(errMessage);

      if (!autoplayBlocked) {
        // A non-autoplay rejection (e.g. NotSupportedError while the OTA
        // session is still empty) is usually transient. Backend tuner
        // sessions report their own diagnostics (no-lock watchdog + playlist
        // poller), so stay silent here and let that flow own the error;
        // otherwise retry once before the generic message.
        if (this.currentLiveDvrSession()) {
          return;
        }
        if (this.error()) {
          return;
        }
        const pauseMark = this.elementPauseCount;
        setTimeout(() => {
          if (this.error() || !this.isPlaying() || this.currentLiveDvrSession()) {
            return;
          }
          // The retry exists for a stream that has produced NOTHING: an OTA
          // session still filling. A PAUSED element with time on it is a
          // viewer's stop, and re-playing it resumed a station the person had
          // stopped — measured on the live box (2026-11-14): the press held
          // one second, this timer fired at +2 s with the element paused at
          // t=10.1, and the picture carried on. `currentTime` is the test that
          // needs no event wiring: a stream that never started sits at 0. A
          // pause COUNTED inside the window cancels the retry too, for the
          // case where the element has been seeked but never played.
          if (
            video.paused &&
            (video.currentTime > 0 || this.elementPauseCount !== pauseMark)
          ) {
            return;
          }
          void video.play().catch(() => {
            if (!this.error() && !this.currentLiveDvrSession()) {
              this.error.set('Playback failed to start automatically.');
            }
          });
        }, 2000);
        return;
      }

      // Browsers often block delayed play() with audio; retry muted so playback still starts.
      video.muted = true;
      video.playsInline = true;
      void tryPlay().then((retryErr) => {
        if (retryErr) {
          video.muted = originalMuted;
          this.error.set('Playback blocked by browser autoplay policy.');
          return;
        }
        // It only started because it is muted. Say so (the chip in the player)
        // and unmute on the viewer's first interaction — leaving the channel
        // silently playing forever reads as "this station has no sound".
        this.startedMuted.set(true);
        this.armAutoplayUnmute();
      });
    });
  }

  /** Unmute on the viewer's next interaction (a key or a click is a gesture). */
  private armAutoplayUnmute(): void {
    this.clearAutoplayUnmute();
    const unmute = () => this.enableSound();
    document.addEventListener('pointerdown', unmute, true);
    document.addEventListener('keydown', unmute, true);
    this.autoplayUnmuteCleanup = () => {
      document.removeEventListener('pointerdown', unmute, true);
      document.removeEventListener('keydown', unmute, true);
    };
  }

  private clearAutoplayUnmute(): void {
    this.autoplayUnmuteCleanup?.();
    this.autoplayUnmuteCleanup = null;
  }

  /**
   * Turn the sound on after a muted autoplay start. Called by the player's
   * "started muted" chip and by the first interaction after playback began,
   * both of which are user gestures, so the browser allows the unmute.
   */
  enableSound(): void {
    const video = this.videoPlayer?.nativeElement;
    this.startedMuted.set(false);
    this.clearAutoplayUnmute();
    if (!video) { return; }
    video.muted = false;
    if (video.volume === 0) { video.volume = 1; }
  }

  private buildLiveHlsConfig(m3u8Url: string): any {
    return {
      // Live TV from this box now ships an adaptive ladder (source / 720p /
      // 480p rungs in one master playlist). On a LAN device, cap the chosen
      // rung to the player's rendered size so a phone or a small window does
      // not pull the full 4 Mbps 1080p stream just because Wi-Fi is fast.
      // The kiosk (native shell, fixed 1080p screen) keeps hls.js's default
      // so the desktop picture is never capped; CDN playlists have no cap.
      ...(isEncodedAssetPlaylist(m3u8Url) && isLanClient() ? { capLevelToPlayerSize: true } : {}),
      // Keep a larger live buffer so the player does not stall on every brief
      // network hiccup while playing a DVR/live stream. Segment-COUNT form
      // only: hls.js throws "Illegal hls.js config" if the seconds-based
      // liveSyncDuration/liveMaxLatencyDuration are mixed with the count
      // variants (segment-relative also adapts across segment durations —
      // IPTV DVR vs the 4 s tuner segments).
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 10,
      maxBufferLength: 60,
      maxBufferSize: 60 * 1000 * 1000,
      backBufferLength: 90,
      maxLiveSyncPlaybackRate: 1.5,
      enableWorker: true,
      startFragPrefetch: true,
      // lowLatencyMode requires LL-HLS part segments (#EXT-X-PART). This is a
      // standard DVR playlist, so keep it off or HLS.js will stall waiting for
      // features the server doesn't provide.
      lowLatencyMode: false,
      // NO xhrSetup: a `.ts` rewrite to the retired central API's
      // /api/iptv/recordings/hls-play endpoint lived here, and it was harmless
      // only because the desktop shell's plugin loader ignores `xhrSetup`
      // entirely. On a LAN tab (stock loaders) it rewrote EVERY fragment of an
      // app-served session to the dead thedorey.com API, so the picture never
      // started and hls.js reported `fragLoadTimeOut` (bench 2026-11-02: BBC
      // America's converted session looped "HLS level loaded" for 20 s).
      // Nothing here talks to a backend any more — fragments ride the asset
      // protocol / the LAN gateway.
    };
  }

  private attachHlsToVideo(m3u8Url: string): void {
    const video: HTMLVideoElement | undefined = this.videoPlayer?.nativeElement;
    if (!video) {
      this.attachHlsToVideoWhenReady(m3u8Url);
      return;
    }
    // Clean up previous HLS instance
    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }
    // MSE-first: Chromium/Edge report canPlayType('…mpegurl') = "maybe" yet
    // cannot demux HLS natively (dead video, DEMUXER_ERROR_COULD_NOT_PARSE —
    // bench repro 2026-10-06: live OTA TV "does not play in the browser" in
    // Edge while the same playlist URL played in a fresh tab, whose
    // top-level navigation rides a different pipeline). hls.js/MSE plays the
    // same stream fine, so it goes first; native video.src HLS stays as the
    // fallback for engines without MSE (iOS Safari, Tizen — those get the
    // gateway's server-side playlist rewrite for fragment anchoring).
    if (Hls.isSupported()) {
      void this.createHlsInstance(this.buildLiveHlsConfig(m3u8Url)).then((hls) => {
        if (!hls) { return; }
        // WebKitGTK caches asset:// playlists: hls.js re-polls and keeps
        // getting the session's FIRST playlist snapshot, the buffer
        // starves, and the tuner session gets torn down while healthy
        // (the radio-page bug — full history in hls-playlist-cache.util.ts).
        // Bust shell-local playlist reloads — the asset protocol in either
        // platform shape (asset://, and the WebView2 twin
        // http://asset.localhost/…); real http(s) passes through, so no
        // startsWith('asset://') gate here (it skipped every Windows URL).
        bustPlaylistCache(hls, undefined, { assetSchemesOnly: true });
        // Segment names are relative ("seg000.ts") and the playlist URL is
        // fully percent-encoded (asset:// and the LAN gateway's
        // /__lan/asset/<encoded> twin) — resolving them against the playlist
        // URL drops the directory and every fragment 403s. Anchor fragment
        // requests onto the playlist's own directory (shared util, also used
        // by the radio tuner page).
        if (isEncodedAssetPlaylist(m3u8Url)) {
          anchorHlsFragments(hls, m3u8Url);
        }
        this.hlsInstance = hls;
        this.wireAudioRenditions(hls);
        hls.attachMedia(video);
        hls.on(Hls.Events.MEDIA_ATTACHED, () => {
          console.log('[LiveDVR] HLS media attached', m3u8Url);
          this.hlsInstance?.loadSource(m3u8Url);
        });
        hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
          console.log('[LiveDVR] HLS level loaded', data.details);
        });
        hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
          console.log('[LiveDVR] HLS fragment loaded', data.frag?.url || data.frag?.relurl);
        });
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          this.resetHlsManifestRetryState();
          this.armLiveStallWatch(video, m3u8Url, false);
          this.attemptAutoplay(video);
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
          console.warn('[LiveDVR] HLS error', data);
          const details = String(data?.details || '');
          const type = String(data?.type || '');
          const statusCode = Number(data?.response?.code || 0);
          // Re-attachable network failures (manifest, media playlist OR a
          // segment, load or timeout): the details come from the util, because
          // hls.js's timeout values are spelled `…LoadTimeOut` and the literals
          // that used to sit here never matched.
          const isNetworkLoadIssue = isRetriableHlsFailure(details);
          const shouldRetryStartup = data?.fatal
            && (type === 'networkError' || type === Hls.ErrorTypes.NETWORK_ERROR)
            && (statusCode === 503 || statusCode === 404 || isNetworkLoadIssue);

          if (shouldRetryStartup) {
            if (this.scheduleHlsManifestRetry(m3u8Url, statusCode || undefined)) {
              return;
            }
          }

          if (data.fatal) {
            const fatalDetails = data.details || data.type || 'unknown';
            this.error.set('HLS fatal error: ' + fatalDetails);
          }
        });
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // No MSE (iOS Safari, Tizen): native HLS via video.src.
      video.src = m3u8Url;
      video.load();
      this.attemptAutoplay(video);
    } else {
      this.error.set('HLS is not supported in this browser.');
    }
  }

  stopPlayback(): void {
    this.resetHlsManifestRetryState();
    this.clearLiveStallWatch();
    this.clearAutoplayUnmute();
    this.convertingMedia.set(null);
    this.startedMuted.set(false);
    this.audioRenditions.set([]);
    this.selectedAudioRendition.set(0);
    this.stopActiveBackendPlayback('stop-playback');
    this.isPlaying.set(false);
    this.isBufferingSession.set(false);
    this.isDirectPlayback.set(false);
    this.showTvControlsLegend.set(true);
    this.videoPaused.set(true);
    this.playbackUrl.set(null);
    // Leaving fullscreen when the player closes, not after.
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    if (this.hlsInstance) {
      this.hlsInstance.destroy();
      this.hlsInstance = null;
    }
    const video: HTMLVideoElement | undefined = this.videoPlayer?.nativeElement;
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    this.currentChannel.set(null);
    this.exitPlaybackFullscreen();
    setTimeout(() => {
      this.focusEpgGrid();
    }, 0);
  }

  private stopActiveBackendPlayback(reason: string): void {
    const sessionId = this.currentLiveDvrSession();
    if (sessionId && this.nativeMedia.available) {
      void this.nativeMedia.stop(sessionId).then((ok) => {
        if (ok) {
          console.log('[Media] Stopped native session on', reason, sessionId);
        }
      });
    }
    this.stopCaptionPoll();
    this.stopPsipPoll();
    this.currentLiveDvrSession.set(null);
    this.currentTimeShiftSession.set(null);
  }

  /**
   * Poll for the live session's caption track while OTA TV plays. The shell's
   * ccextractor recorder regenerates cc.vtt every ~5 s, and WebKitGTK caches
   * asset:// responses, so each discovered URL carries a fresh cache buster
   * and the <track> element is re-keyed (ngSrc) to force a reload. Polling
   * stops with the session; a track that never appears (no ccextractor, no
   * station captions) costs one cheap invoke per few seconds.
   */
  private startCaptionPoll(sessionId: string): void {
    // Restarting the poll (a language change) must not blank the captions on
    // screen while the new track is produced: the old one stays up until the
    // next poll finds its replacement. A new session starts with none, which
    // is the same thing here — there is nothing to restore.
    const showing = this.captionTrackUrl();
    this.stopCaptionPoll();
    if (showing) {
      this.captionTrackUrl.set(showing);
    }
    const token = ++this.captionPollToken;
    // Poll loosely: new cues matter on the order of seconds, and every hit
    // replaces the <track> (a visible flash — keep the cadence humane).
    // TRANSLATED tracks poll a little faster: the translated cue must be in
    // the file before playback (riding a few segments behind live) reaches
    // it, and that budget is the track's own head start, not a poll latency.
    const tick = () => {
      if (token !== this.captionPollToken || this.currentLiveDvrSession() !== sessionId) {
        this.stopCaptionPoll();
        return;
      }
      this.pollCaptionTrack(sessionId, token);
    };
    tick();
    this.captionPollTimer = setInterval(
      tick,
      this.captionTranslateLang() ? 6_000 : 10_000,
    );
  }

  // --- Live PSIP now/next (broadcast metadata while watching) ---

  /** The tuned channel's on-air now/next, or null until PSIP is decoded. */
  livePsip = signal<LivePsipChannel | null>(null);
  private psipPollTimer: ReturnType<typeof setTimeout> | null = null;
  private psipPollToken = 0;

  /**
   * Poll the shell's PSIP reader while OTA TV plays. The capture grows and the
   * station's EIT rolls over, so a 30 s cadence keeps "Now" honest; the shell
   * reads only the capture tail (no tuner contention).
   */
  private startPsipPoll(sessionId: string, channel: ChannelEpgTimelineDto): void {
    this.stopPsipPoll();
    const token = ++this.psipPollToken;
    const poll = async () => {
      if (token !== this.psipPollToken || this.currentLiveDvrSession() !== sessionId) {
        return;
      }
      const snapshot = await this.nativeMedia.tunerLivePsip(sessionId);
      if (token !== this.psipPollToken) {
        return;
      }
      const picked = pickPsipChannel(snapshot, channel?.channelName, channel?.callsign);
      this.livePsip.set(picked);
      // The capture needs a few seconds before its first PSIP tables land;
      // after that the station clock only rolls over at programme boundaries.
      this.psipPollTimer = setTimeout(() => void poll(), picked ? 30_000 : 5_000);
    };
    // First look after the session has produced data, not on a cold playlist.
    this.psipPollTimer = setTimeout(() => void poll(), 3_000);
  }

  private stopPsipPoll(): void {
    this.psipPollToken++;
    if (this.psipPollTimer) {
      clearTimeout(this.psipPollTimer);
      this.psipPollTimer = null;
    }
    this.livePsip.set(null);
  }

  formatPsipStarts(seconds: number): string {
    return formatPsipStarts(seconds);
  }

  /**
   * The guide row covering now names a DIFFERENT programme than the station's
   * PSIP does. PSIP is what the mux is actually broadcasting, so the guide is
   * wrong/stale here — say so instead of letting the grid quietly disagree
   * (a MovieSphere Gold guide kept showing Hacksaw Ridge while The Road was
   * already on air).
   */
  readonly guideNowMismatch = computed<{ guide: string; psip: string } | null>(() => {
    const psip = this.livePsip();
    const stationId = String(this.currentChannel()?.stationId ?? '').trim();
    if (!psip?.now || !stationId) {
      return null;
    }
    const rows = this.epgTimelineMap()[stationId] ?? [];
    const at = this.nowTick();
    if (psipAgreesWithGuide(psip.now, rows as any, at) !== 'disagree') {
      return null;
    }
    const guide = guideAiringAt(rows as any, at);
    const guideTitle = String(guide?.title ?? '').trim();
    return guideTitle ? { guide: guideTitle, psip: psip.now.title } : null;
  });

  /** One poll: raw or translated track, whichever the viewer asked for. */
  private pollCaptionTrack(sessionId: string, token: number): void {
    void (async () => {
      const bust = `cb=${Date.now()}`;
      const lang = this.captionTranslateLang();
      if (!lang) {
        const url = await this.nativeMedia.tunerCaptionUrl(sessionId, bust);
        if (token === this.captionPollToken && this.captionTrackUrl() !== url) {
          this.captionTrackUrl.set(url);
        }
        return;
      }
      // The shell translates in the background; a poll that lands mid-turn
      // serves the track as it stands instead of stacking a second turn.
      if (this.captionTranslateBusy) {
        return;
      }
      this.captionTranslateBusy = true;
      try {
        const url = await this.nativeMedia.tunerCaptionTranslate(sessionId, lang, bust);
        if (token !== this.captionPollToken) {
          return;
        }
        if (url) {
          this.captionTranslateError.set(null);
          this.captionTranslateWarming.set(false);
          if (this.captionTrackUrl() !== url) {
            this.captionTrackUrl.set(url);
          }
        } else {
          // No translated track yet: usually the station's captions simply
          // have not landed. The shell records the model's refusal in
          // lastInvokeError, and only then is anything worth saying.
          const failure = this.nativeMedia.lastInvokeError();
          this.captionTranslateError.set(
            failure ? this.friendlyTranslationError(failure) : null,
          );
          this.captionTranslateWarming.set(!failure);
        }
      } catch (err) {
        // A dead or missing model is not a dead station: playback keeps
        // running, the last track stays up, and the viewer gets one plain
        // sentence instead of a wall of model output.
        if (token === this.captionPollToken) {
          this.captionTranslateError.set(
            this.friendlyTranslationError(
              this.nativeMedia.lastInvokeError() ?? String((err as Error)?.message ?? err),
            ),
          );
        }
      } finally {
        this.captionTranslateBusy = false;
      }
    })().catch(() => undefined);
  }

  /** Translate a shell/model failure into the one thing the viewer can act on. */
  private friendlyTranslationError(details: string): string {
    const text = String(details || '').toLowerCase();
    if (text.includes('no caption track') || text.includes('no track')) {
      return 'Translation needs the station\'s captions — this programme has none yet.';
    }
    if (
      text.includes('local model') ||
      text.includes('connect') ||
      text.includes('refused') ||
      text.includes('unreachable')
    ) {
      return 'Caption translation needs the local AI model (Ollama) — it is not reachable.';
    }
    return 'Caption translation is unavailable right now — captions stay as broadcast.';
  }

  /**
   * Caption menu choice: persist it, then re-point the poll at the new track.
   *
   * Turning translation ON also moves playback further behind the live edge.
   * That is the whole sync story: the translated cue is written after the
   * broadcast said it (recorder tick + one model turn), so the video has to
   * be given that much head start. Nothing is ever paused or buffered
   * independently — audio and video are one stream, so they stay in step, and
   * the captions keep their broadcast timestamps either way.
   */
  onCaptionTranslateChange(event: Event): void {
    const lang = String((event.target as HTMLSelectElement)?.value ?? '');
    this.captionTranslateLang.set(lang);
    this.captionTranslateError.set(null);
    this.captionTranslateWarming.set(!!lang);
    try { localStorage.setItem('iptv_cc_translate', lang); } catch { /* private mode */ }
    this.applyCaptionHeadStart(!!lang);
    const sessionId = this.currentLiveDvrSession();
    if (!sessionId) {
      return;
    }
    if (lang) {
      // Asking for translated captions implies wanting captions.
      this.captionsOn.set(true);
    }
    // Keep the current track on screen while the translated one is produced:
    // a poll that finds nothing yet leaves the broadcast-language captions up
    // rather than blanking them for a moment.
    this.startCaptionPoll(sessionId);
  }

  /**
   * How far behind the live edge playback rides. hls.js reads these on every
   * fragment load, so mutating the live instance is enough — no re-attach,
   * no rebuffer. 6 segments (~24 s on the tuner's 4 s segments) covers the
   * caption recorder's decode tick plus one model turn; the normal 3 keeps
   * zapping snappy when translation is off.
   */
  private applyCaptionHeadStart(on: boolean): void {
    const config = (this.hlsInstance as unknown as { config?: Record<string, number> } | null)?.config;
    if (!config) {
      return;
    }
    config['liveSyncDurationCount'] = on ? 6 : 3;
    config['liveMaxLatencyDurationCount'] = on ? 12 : 10;
  }

  private stopCaptionPoll(): void {
    this.captionPollToken++;
    if (this.captionPollTimer) {
      clearInterval(this.captionPollTimer);
      this.captionPollTimer = null;
    }
    this.captionTrackUrl.set(null);
  }

  /**
   * The app-wide CC key (a remote's CC/Subtitle button, `app.ts`
   * 'captions') asks the player FIRST: this component keeps `captionsOn`
   * beside `track.mode`, and toggling the track from outside would leave its
   * CC button saying the opposite. Claiming the event (preventDefault) tells
   * the global handler the player did the work; with no track here the event
   * stays unclaimed and the generic toggle runs instead.
   */
  @HostListener('document:thedorey:captions-toggle', ['$event'])
  onExternalCaptionsToggle(event: Event): void {
    const track = this.videoPlayer?.nativeElement?.textTracks?.[0];
    if (!track) {
      return;
    }
    event.preventDefault();
    this.toggleCaptions();
  }

  /** CC button: flips the <track>'s mode between showing and hidden. */
  toggleCaptions(): void {
    const video = this.videoPlayer?.nativeElement;
    if (!video) { return; }
    const track = video.textTracks?.[0];
    if (!track) { return; }
    const next = this.captionsOn();
    track.mode = next ? 'hidden' : 'showing';
    this.captionsOn.set(!next);
  }
  refreshScheduledRecordings(): void {
    // Schedules from the active engine (native mirrors SQLite; browser reads
    // IndexedDB) — shaped for the existing modal template. OTA rows that need
    // more tuners than the host has carry the conflict message so the list
    // marks exactly which airings the warning is about.
    const conflicts = this.recordingScheduler.tunerConflicts();
    this.scheduledRecordings.set(
      this.recordingScheduler.schedules().map((s) => {
        const tunerConflictMessage = conflicts.byId.get(s.id) ?? null;
        return {
          id: s.id,
          stationId: s.stationId,
          showTitle: s.showTitle,
          status: s.status,
          seriesKey: s.seriesKey,
          fileName: s.fileName,
          error: s.error,
          startTime: s.startTimeMs,
          endTime: s.endTimeMs,
          tunerConflict: !!tunerConflictMessage,
          tunerConflictMessage,
        };
      })
    );
    this.scheduledRecordingsLoaded.set(true);
  }

  cancelScheduledRecording(rec: any): void {
    if (!rec) return;
    const id = String(rec.id ?? '');
    const showTitle = String(rec.showTitle ?? rec.title ?? '').trim();
    if (!id) {
      this.error.set('Scheduled recording is missing recording ID.');
      return;
    }
    const confirmLabel = showTitle ? `Cancel scheduled recording for "${showTitle}"?` : 'Cancel scheduled recording?';
    if (!confirm(confirmLabel)) {
      return;
    }
    void this.recordingScheduler.cancel(id)
      .then(() => this.refreshScheduledRecordings())
      .catch((err) => {
        console.error('[ScheduledRecording] Failed to cancel recording:', err);
        this.error.set('Failed to cancel scheduled recording.');
      });
  }

  /**
  * Record a show from the search results modal (for authorized users)
  */
  recordShowFromSearch(epg: EpgEntry): void {
    // Find the channel for this EPG entry — prefer a channel known NOT to use
    // rotating AES-128 encryption when several air the same program.
    const stationKey = String(epg['stationId'] ?? epg['channelId'] ?? epg['channel_id'] ?? '');
    const airing = this.channelsEpgTimeline().filter(c => c['stationId'] === stationKey);
    const requested = airing.find(c => !this.webcodecsRecorder.isKnownEncrypted(String(c['streamUrl'] ?? c['channelUrl'] ?? '')));
    const channel = requested ?? airing[0];
    if (!channel) {
      this.error.set('Channel not found for this show.');
      return;
    }
    this.scheduleEpgRecording(channel, epg);
  }

  /**
   * Queue an EPG airing with the local scheduler (IndexedDB). The timer
   * engine records the channel's HLS stream in-browser during the window.
   */
  private scheduleEpgRecording(channel: any, epg: any, onClose?: () => void): void {
    const stationId = String(channel.stationId ?? '').trim();
    // Same resolution as playback (normalizeBroadcastChannelUrl + the station
    // mapping fallback): broadcast rows built from the SD guide/mappings often
    // carry NO streamUrl — only the mapping knows the atsc://rf/program. The
    // old direct read made every OTA "Record" fail with "no stream URL".
    const streamUrl = this.resolvePlayableStreamUrl(channel) ?? '';
    const showTitle = String(epg.title ?? '').trim();
    const start = this.parseUtc(epg.start_time ?? epg.startTime ?? '');
    const end = this.parseUtc(epg.end_time ?? epg.endTime ?? '');
    if (!stationId || !streamUrl || !showTitle) {
      this.recordLoading.set(false);
      this.recordError.set('This channel has no stream URL to record.');
      return;
    }
    if (!Number.isFinite(start.getTime()) || start.getTime() <= 0) {
      this.recordLoading.set(false);
      this.recordError.set('Could not determine the airing start time.');
      return;
    }
    // AES-128 channels rotate encryption mid-stream (ad breaks); the recorder
    // handles it, but a clean-channel alternative is more reliable.
    if (this.webcodecsRecorder.isKnownEncrypted(streamUrl)) {
      this.recordNotice.set('Note: this channel uses rotating encryption — recordings may skip ad-break segments.');
    }
    if (!Number.isFinite(start.getTime()) || start.getTime() <= 0) {
      this.recordLoading.set(false);
      this.recordError.set('Could not determine the airing start time.');
      return;
    }
    this.recordLoading.set(true);
    this.recordError.set(null);
    this.recordNotice.set(null);
    // Ask once, inside the user gesture that scheduled this recording.
    // No-op if already granted/denied/unsupported.
    void this.recordingScheduler.requestNotificationPermission();
    // Snapshot the ids BEFORE the call: `schedule()` reloads the rows, so the
    // new one is in `schedules()` when its promise resolves, and a duplicate
    // press returns the row that was already there.
    const alreadyKnown = new Set(this.recordingScheduler.schedules().map((s) => s.id));
    this.recordingScheduler.schedule({
      stationId,
      programId: Number(epg.id ?? 0),
      showTitle,
      episodeTitle: String(epg.episodeTitle ?? epg.episode ?? '') || undefined,
      description: String(epg.description ?? '') || undefined,
      channelName: String(channel.channelName ?? ''),
      streamUrl,
      startTimeMs: start.getTime(),
      endTimeMs: Number.isFinite(end.getTime()) && end.getTime() > start.getTime()
        ? end.getTime()
        : start.getTime() + 30 * 60 * 1000,
    }).then((rec) => {
      saveRecordingMeta(rec.id, {
        sdProgramId: String(epg.sdProgramId ?? '') || null,
        cast: Array.isArray(epg.cast)
          ? epg.cast.map((c: any) => (typeof c === 'string' ? c : c?.name)).filter(Boolean)
          : [],
        iconUrl: epg.icon_url ?? null,
      });
      // A duplicate press returns the EXISTING row (with its own "already
      // scheduled" notice): the airing may still be in conflict, but nothing
      // was just decided, so the panel would explain a press that changed
      // nothing. Only a newly created airing is "just scheduled".
      const existed = alreadyKnown.has(rec.id);
      this.recordLoading.set(false);
      this.recordSuccess.set(true);
      this.refreshScheduledRecordings();
      // The conflict is already known here (`schedule()` awaited the capacity
      // read), so answer it now instead of leaving a bell entry for a page the
      // user may never open. With a conflict the dialog STAYS: the panel is
      // modal over it, and closing underneath would hide what was asked.
      this.lastScheduledId = rec.id;
      const finish = () => {
        this.recordSuccess.set(false);
        onClose?.();
      };
      this.finishRecordFlow = finish;
      const conflict = existed ? null : this.conflictPanelFor(rec.id);
      this.recordConflict.set(conflict);
      if (!conflict) {
        // The flash is the whole answer when the airing fits; the identity check
        // stops a pending flash from closing a dialog opened meanwhile.
        setTimeout(() => {
          if (this.finishRecordFlow === finish) {
            this.runFinishRecordFlow();
          }
        }, 1200);
      }
    }).catch((err) => {
      this.recordLoading.set(false);
      this.recordError.set('Failed to schedule recording.');
      console.error('[Record] Failed to schedule recording', err);
    });
  }

  // Returns true if the show is scheduled to be recorded
  isShowScheduled(show: any): boolean {
    return this.getShowRecordingState(show) !== null;
  }

  /** Color chip for the schedule-status badge in the recordings modal. */
  scheduleStatusColor(status: string): string {
    const palette: Record<string, string> = {
      scheduled: '#9ad',
      recording: '#ffd54f',
      completed: '#81c784',
      complete: '#81c784',
      failed: '#e57373',
      missed: '#ffb74d',
      conflict: '#ffb74d',
      cancelled: '#999',
    };
    return palette[String(status ?? '')] ?? '#9ad';
  }

  getShowRecordingState(show: any): 'recording' | 'scheduled' | null {
    if (!show) return null;
    const title = String(show.title ?? show.showTitle ?? '').trim() || undefined;
    const startTimeMs = this.parseUtc(String(show.start_time ?? show.startTime ?? '')).getTime() || undefined;
    return this.recordingScheduler.getRecordingStateFor({
      id: Number(show.id ?? show.showId ?? show.show_id ?? 0) || undefined,
      title,
      startTimeMs,
    });
  }

  // Build show title index for autocomplete
  private buildShowTitleIndex(): string[] {
    const allTitles = new Set<string>();
    const map = this.epgTimelineMap();
    Object.values(map).forEach((timeline) => {
      if (Array.isArray(timeline)) {
        timeline.forEach((epg) => {
          if (epg && epg.title) allTitles.add(epg.title);
        });
      }
    });
    return Array.from(allTitles).sort();
  }

  onShowSearchInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const value = input.value;
    this.showSearchQuery.set(value);
    if (value.length < 2) {
      this.showSearchSuggestions.set([]);
      return;
    }
    // Autocomplete from EPG titles
    const titles = this.buildShowTitleIndex();
    const suggestions = titles.filter(t => t.toLowerCase().includes(value.toLowerCase())).slice(0, 10);
    this.showSearchSuggestions.set(suggestions);
  }

  onShowSuggestionSelect(suggestion: string): void {
    this.showSearchQuery.set(suggestion);
    this.showSearchSelected.set(suggestion);
    this.showShowAutocomplete.set(false);
    this.onShowSearchSubmit();
  }

  /** True once this session deepened the search data — the batched 7-day
   *  fetch for the guide's channels is a one-shot. */
  private deepShowSearchDone = signal(false);
  /** Transient while the 7-day batch fetch runs (results modal shows it). */
  showSearchDeepLoading = signal(false);

  /** Scan currently-loaded guide data for the query (instant pass over the
   *  IPTV map AND the broadcast/SD sources, which the old window-limited
   *  scan never covered). Dedupes on station+start+title and attaches the
   *  channel name — results list renders epg['stationName']. */
  private runShowSearch(query: string): void {
    const needle = query.toLowerCase();
    const seen = new Set<string>();
    const results: EpgEntry[] = [];
    const push = (epg: any, stationKey: string, stationName: string | null): void => {
      if (!epg || !epg.title) return;
      if (!String(epg.title).toLowerCase().includes(needle)) return;
      const startKey = String(epg.start_time ?? epg.startTime ?? epg.start ?? '');
      const key = `${stationKey}|${startKey}|${epg.title}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push({ ...epg, stationName: stationName ?? epg['stationName'] ?? null } as EpgEntry);
    };
    const stationNames = new Map<string, string>();
    for (const c of this.displayChannels()) {
      const id = String(c.stationId ?? '').trim();
      if (id && !stationNames.has(id)) { stationNames.set(id, c.channelName ?? null); }
    }
    for (const [stationId, timeline] of Object.entries(this.epgTimelineMap())) {
      if (!Array.isArray(timeline)) continue;
      for (const epg of timeline) {
        push(epg, stationId, stationNames.get(stationId) ?? null);
      }
    }
    // Broadcast + SD-sourced rows never entered epgTimelineMap; scan them
    // directly so OTA favorites' future airings are searchable too.
    for (const source of [this.broadcastChannelsEpgTimeline(), this.sdBroadcastChannels()]) {
      for (const channel of source) {
        if (!Array.isArray(channel.epg)) continue;
        const name = channel.channelName ?? null;
        for (const epg of channel.epg) {
          push(epg, String(channel.stationId ?? channel.channelName ?? ''), name);
        }
      }
    }
    this.showSearchResults.set(results);
    this.showShowSearchResults.set(true);
    this.showShowAutocomplete.set(false);
  }

  /**
   * Search upcoming showings. Two passes: instant results from whatever
   * guide data is loaded, then ONE batched 7-day deep fetch restricted to
   * the guide's channels — previously the search only ever saw the current
   * rendered window, missing everything past ~12 h.
   */
  async onShowSearchSubmit(): Promise<void> {
    const query = this.showSearchQuery().trim();
    if (!query) return;
    this.showSearchSelected.set(query);
    this.showShowSearchResults.set(true);
    this.showShowAutocomplete.set(false);
    this.runShowSearch(query);

    await this.ensureFullGuide();
    this.runShowSearch(query);
  }

  /**
   * One-shot widened guide: a batched 7-day timeline for the channels on
   * screen, so the show search and the upcoming-movies browser see airings
   * past the grid's own window. Callers re-read `epgTimelineMap` when it
   * resolves — this promise only says when that is.
   */
  private async ensureFullGuide(): Promise<void> {
    if (this.deepShowSearchDone() || this.showSearchDeepLoading()) return;
    const ids = Array.from(new Set(this.displayChannels().map((c) => String(c.stationId ?? '').trim())))
      .filter((id) => id.length > 0);
    if (ids.length === 0) return;
    this.showSearchDeepLoading.set(true);
    try {
      // IPTV channels search their OWN locally collected guide; only the
      // broadcast side still needs the remote 7-day batch. Keeping the two
      // apart means the self-contained IPTV path never touches the API.
      const iptvIds = new Set(
        this.channelsEpgTimeline().map((c) => String(c.stationId ?? '').trim()),
      );
      const localIds = ids.filter((id) => iptvIds.has(id));
      const remoteIds = ids.filter((id) => !iptvIds.has(id));
      const next: Record<string, EpgEntry[] | null> = { ...this.epgTimelineMap() };
      if (localIds.length) {
        const localRows = await this.nativeMedia.iptvEpgTimeline(localIds, 24 * 7);
        for (const row of localRows ?? []) {
          if (Array.isArray(row.epg) && row.epg.length > 0) {
            next[row.stationId] = row.epg as unknown as EpgEntry[];
          }
        }
      }
      if (remoteIds.length) {
        const batch = await firstValueFrom(this.epgService.getEpgBatch(remoteIds, 24 * 7));
        for (const [stationId, rows] of Object.entries(batch ?? {})) {
          if (Array.isArray(rows) && rows.length > 0) {
            next[stationId] = rows as EpgEntry[];
          }
        }
      }
      this.epgTimelineMap.set(next);
      this.deepShowSearchDone.set(true);
    } catch {
      // Deep fetch unavailable (offline / API error): instant results stand.
    } finally {
      this.showSearchDeepLoading.set(false);
    }
  }

  // --- Upcoming movies by genre ------------------------------------------

  showMovieBrowser = signal(false);
  movieGenre = signal('');

  /**
   * Every channel row the guide has loaded, from BOTH sources: the IPTV map
   * (which the widened 7-day fetch fills) and the broadcast/SD rows that
   * never enter `epgTimelineMap`.
   */
  private movieGuideChannels = computed<Array<Record<string, any>>>(() => {
    const direct: Array<Record<string, any>> = [
      ...this.channelsEpgTimeline(),
      ...enrichBroadcastRows(
        mergeSdBroadcastRows(this.broadcastChannelsEpgTimeline(), this.sdBroadcastChannels()),
        this.sdStationInfoMap(),
      ),
    ];
    const byId = new Map<string, Record<string, any>>();
    for (const channel of direct) {
      const id = String(channel?.['stationId'] ?? '').trim();
      if (id && !byId.has(id)) byId.set(id, channel);
    }
    const rows: Array<Record<string, any>> = [];
    const loaded = new Set<string>();
    for (const [stationId, timeline] of Object.entries(this.epgTimelineMap())) {
      if (!Array.isArray(timeline) || timeline.length === 0) continue;
      loaded.add(stationId);
      const row = byId.get(stationId) ?? { stationId, channelName: stationId };
      // The widened fetch can be newer than the row's own timeline.
      rows.push({ ...row, epg: timeline });
    }
    for (const channel of direct) {
      const id = String(channel?.['stationId'] ?? '').trim();
      if (id && loaded.has(id)) continue;
      rows.push(channel);
    }
    return rows;
  });

  readonly upcomingMovies = computed(() =>
    collectUpcomingMovies(this.movieGuideChannels(), Date.now()));

  readonly upcomingMovieGenres = computed(() => movieGenreBuckets(this.upcomingMovies()));

  readonly shownUpcomingMovies = computed(() => {
    const genre = this.movieGenre();
    if (!genre) return this.upcomingMovies();
    return this.upcomingMovies().filter((movie) =>
      movie.genres.some((name) => name.toLowerCase() === genre.toLowerCase()));
  });

  isMovieOnNow(movie: UpcomingMovie): boolean {
    return isMovieOnNow(movie, Date.now());
  }

  openMovieBrowser(): void {
    this.showMovieBrowser.set(true);
    this.movieGenre.set('');
    this.recordError.set(null);
    this.recordNotice.set(null);
    void this.ensureFullGuide();
  }

  closeMovieBrowser(): void {
    this.showMovieBrowser.set(false);
  }

  toggleMovieGenre(name: string): void {
    this.movieGenre.set(this.movieGenre() === name ? '' : name);
  }

  recordUpcomingMovie(movie: UpcomingMovie): void {
    this.scheduleEpgRecording(movie.channelRow, movie.entry);
  }

  watchUpcomingMovie(movie: UpcomingMovie): void {
    this.closeMovieBrowser();
    void this.playChannel(movie.channelRow as ChannelEpgTimelineDto);
  }


  /**
   * Advance or rewind the EPG timeline by a number of half-hour slots.
   * @param amount Positive = forward, negative = backward (in half-hours)
   */
  advanceTimeline(amount: number) {
    const next = this.timelineOffset() + amount;
    // Prevent going before now (offset >= 0)
    this.timelineOffset.set(Math.max(0, next));
  }
  /**
  * Open the recordings modal (sets showRecordingsList to true)
  */
  openRecordingsModal(): void {
    this.showRecordingsList.set(true);
    this.refreshScheduledRecordings();
  }

  /**
   * Close the recordings modal (sets showRecordingsList to false)
   */
  closeRecordingsModal(): void {
    this.showRecordingsList.set(false);
    // Reset expanded groups when closing modal
    this.expandedRecordingGroups.set(new Set());
  }

  openSeriesRecordingsModal(): void {
    this.showSeriesRecordingsModal.set(true);
    this.loadSeriesRecordings();
  }

  closeSeriesRecordingsModal(): void {
    this.showSeriesRecordingsModal.set(false);
    this.seriesRecordingsError.set(null);
  }

  loadSeriesRecordings(): void {
    this.seriesRecordingsLoading.set(false);
    this.seriesRecordingsError.set(null);
    // Series rules from the active engine (native mirrors SQLite; browser
    // reads IndexedDB) — shape matches the template fields
    // (id/stationId/showTitle/enabled).
    this.seriesRecordings.set(
      this.recordingScheduler.seriesRules().map((r) => ({
        id: r.key,
        stationId: r.stationId,
        showTitle: r.showTitle,
        enabled: r.enabled,
      }))
    );
  }

  deleteSeriesRecording(rec: any): void {
    if (!rec) return;
    const id = String(rec.id ?? '').trim();
    const stationId = String(rec.stationId ?? rec.station_id);
    const showTitle = String(rec.showTitle ?? rec.title ?? rec.show_title ?? '').trim();

    if (!id) {
      this.seriesRecordingsError.set('Series recording is missing id.');
      return;
    }

    if (!confirm(`Delete series recording for "${showTitle}"?`)) {
      return;
    }

    const done = this.recordingScheduler.deleteSeries(id);
    void done.then(() => {
      const filtered = this.seriesRecordings().filter((item) => {
        const itemId = String(item.id ?? '').trim();
        return itemId !== id;
      });
      this.seriesRecordings.set(filtered);
      const key = `${stationId}-${showTitle}`;
      const map = new Map(this.seriesRecordingEnabled());
      map.set(key, false);
      this.seriesRecordingEnabled.set(map);
    }).catch((err) => {
      console.error('[SeriesRecording] Failed to delete series recording:', err);
      this.seriesRecordingsError.set('Failed to delete series recording.');
    });
  }

  onEpgPointerDown(event: MouseEvent): void {
    if (event.button !== 0) return;
    const container = this.epgGridContainer?.nativeElement;
    if (!container) return;
    this.isEpgDragging.set(true);
    this.epgDragStartX = event.pageX;
    this.epgDragStartY = event.pageY;
    this.epgDragStartScrollLeft = container.scrollLeft;
  }

  onEpgPointerMove(event: MouseEvent): void {
    if (!this.isEpgDragging()) return;
    const container = this.epgGridContainer?.nativeElement;
    if (!container) return;
    const delta = event.pageX - this.epgDragStartX;
    container.scrollLeft = this.epgDragStartScrollLeft - delta;
    // checkEpgInfiniteScroll is not implemented; this is a no-op.
  }

  onEpgPointerUp(): void {
    if (this.isEpgDragging()) {
      this.isEpgDragging.set(false);
    }
  }

  onEpgTouchStart(event: TouchEvent): void {
    if (event.touches.length !== 1) return;
    const container = this.epgGridContainer?.nativeElement;
    if (!container) return;
    this.isEpgDragging.set(true);
    this.epgDragStartX = event.touches[0].pageX;
    this.epgDragStartY = event.touches[0].pageY;
    this.epgDragStartScrollLeft = container.scrollLeft;
  }

  onEpgTouchMove(event: TouchEvent): void {
    if (!this.isEpgDragging()) return;
    if (event.touches.length !== 1) return;
    const container = this.epgGridContainer?.nativeElement;
    if (!container) return;
    const deltaX = event.touches[0].pageX - this.epgDragStartX;
    const deltaY = event.touches[0].pageY - this.epgDragStartY;

    // Only handle horizontal dragging if movement is primarily horizontal
    // If vertical movement is greater, allow default vertical scrolling
    if (Math.abs(deltaX) > Math.abs(deltaY)) {
      container.scrollLeft = this.epgDragStartScrollLeft - deltaX;
      event.preventDefault();
      // checkEpgInfiniteScroll is not implemented; this is a no-op.
    } else {
      // Vertical movement - allow default scrolling
      this.isEpgDragging.set(false);
    }
  }
  // Duplicate stopPlayback() removed. Use the implementation earlier in the file.

  private scrollToFocusedCell(): void {
    setTimeout(() => {
      const container = this.epgGridContainer?.nativeElement;
      if (!container) return;

      const channelIdx = this.focusedChannelIndex();
      const slotIdx = this.focusedSlotIndex();

      if (channelIdx >= 0 && slotIdx >= 0) {
        const cell = container.querySelector(
          `tbody tr:nth-child(${channelIdx + 1}) td:nth-child(${slotIdx + 2})`
        ) as HTMLElement;

        if (cell) {
          cell.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
          cell.focus();
        }
      }
    }, 50);
  }

  closeActiveModal(): void {
    // The conflict panel is drawn OVER the modal that scheduled the airing, so
    // Back dismisses it first — closing the details dialog underneath would
    // leave the choice unanswered and out of sight.
    if (this.recordConflict()) {
      this.dismissRecordConflict();
    } else if (this.showScheduledRecordingsModal()) {
      this.closeScheduledRecordingsModal();
    } else if (this.showSeriesRecordingsModal()) {
      this.closeSeriesRecordingsModal();
    } else if (this.showShowSearchResults()) {
      this.closeShowSearchResults();
    } else if (this.showDetailsModal()) {
      this.closeShowDetailsModal();
    } else if (this.showRecordingsList()) {
      this.closeRecordingsModal();
    }
  }

  /**
   * Player keys the TRANSPORT does not own. Click-to-pause, the 30 s arrow
   * skips and the hold-to-scan shuttle live in the shared
   * `app-video-controls` overlay (one implementation for live TV and the
   * recordings library), so those keys are absent here on purpose — handling
   * them twice would skip 60 s or toggle twice.
   */
  onVideoKeydown(event: KeyboardEvent): void {
    const video = this.videoPlayer?.nativeElement;
    if (!video) return;
    this.revealTvControlsLegend();

    switch (event.key) {
      case 'MediaStop':
      case 'Stop':
        // Stop while fullscreen: drop the fullscreen shell first so the
        // recordings page doesn't render inside it.
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => undefined);
        }
        this.stopPlayback();
        event.preventDefault();
        break;

      case 'ArrowUp':
      case 'ChannelUp':
      case 'PageUp':
        this.playAdjacentChannel(-1);
        event.preventDefault();
        break;

      case 'ArrowDown':
      case 'ChannelDown':
      case 'PageDown':
        this.playAdjacentChannel(1);
        event.preventDefault();
        break;

      case 'Escape':
      case 'Backspace':
        // Fullscreen first: Back closes the fullscreen shell, NOT the player.
        // Without this guard a single Back while fullscreen would kill the
        // stream entirely. justLeftFullscreen() covers engines that deliver
        // the Esc keydown after exiting fullscreen natively.
        if (document.fullscreenElement || this.justLeftFullscreen()) {
          if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => undefined);
          }
          this.wakePlayerChrome();
          event.preventDefault();
          break;
        }
        this.stopPlayback();
        event.preventDefault();
        break;

    }
  }

  private playAdjacentChannel(delta: number): void {
    const channels = this.displayedChannels();
    if (!channels.length) {
      return;
    }

    const current = this.currentChannel();
    const currentIdx = current
      ? channels.findIndex(c => c.stationId === current.stationId)
      : -1;
    const startIdx = currentIdx >= 0 ? currentIdx : 0;
    const nextIdx = Math.max(0, Math.min(channels.length - 1, startIdx + delta));
    const nextChannel = channels[nextIdx];
    if (!nextChannel) {
      return;
    }

    this.selectedRow.set(nextIdx);
    this.isChannelColumnSelected.set(true);
    this.onChannelLogoClick(nextChannel);
  }


  onModalKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.closeActiveModal();
      event.preventDefault();
    }
  }

  focusEpgGrid(): void {
    setTimeout(() => {
      const container = this.epgGridContainer?.nativeElement;
      if (container) {
        container.focus();
        // Initialize focus to first cell
        if (this.focusedChannelIndex() === -1 && this.displayChannels().length > 0) {
          this.focusedChannelIndex.set(0);
          this.focusedSlotIndex.set(0);
        }
      }
    }, 100);
  }

  focusFilters(): void {
    this.uiState.openFiltersPanel();
    setTimeout(() => {
      const filtersPanel = document.getElementById('filters');
      if (filtersPanel) {
        const firstButton = filtersPanel.querySelector('button') as HTMLElement;
        if (firstButton) firstButton.focus();
      }
    }, 100);
  }

  /**
   * Helper: always parse as UTC if no timezone present
   */
  private parseUtc(dateStr: any): Date {
    if (typeof dateStr !== 'string' || !dateStr.trim()) {
      return new Date(0); // Default to epoch if invalid
    }
    return new Date(dateStr.trim());
  }

  /**
   * Formats a Date as LocalDateTime string (YYYY-MM-DDTHH:mm:ss) without timezone.
   * Java's LocalDateTime cannot parse ISO strings with timezone offsets.
   */
  private toLocalDateTimeString(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const seconds = String(date.getSeconds()).padStart(2, '0');
    return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
  }
  /**
   * Returns an array of objects for timeline advance button groups (for template @for)
   * Each group covers 4 half-hour slots (2 hours)
   */
  public getTimelineAdvanceGroups(): { index: number }[] {
    const len = this.epgHalfHours().length;
    const groups = [];
    for (let i = 0; i < len; i += 4) {
      groups.push({ index: i });
    }
    return groups;
  }
  /**
   * True when at least one visible half-hour carries a show. A row where every
   * slot is empty is a GUIDE GAP — the guide source does not carry that
   * channel — not a station whose schedule is blank, so the grid says so
   * instead of painting a wall of dashes.
   */
  rowHasPrograms(slots: Array<{ show: EpgEntry | null }>): boolean {
    return slots.some((slot) => !!slot.show);
  }

  /**
   * Returns an array of merged show slots for a channel, each with show, startSlot, colspan.
   * Used for rendering the EPG grid with merged cells for shows spanning multiple half-hours.
   */
  getMergedShowSlots(stationId: string): Array<{ show: EpgEntry | null, startSlot: string, colspan: number }> {
    const slots = this.epgHalfHours();
    let timeline: EpgEntry[] = [];
    const stationKey = String(stationId ?? '').trim();

    if (this.channelMode() === 'broadcast' || this.channelMode() === 'lineup') {
      // In lineup mode, broadcast stations are mixed with IPTV channels.
      // Prefer broadcast timeline data when available for this station ID.
      const broadcastChannel = this.broadcastChannelsEpgTimeline().find(
        c => String(c.stationId ?? '').trim() === stationKey
      );
      if (broadcastChannel && Array.isArray(broadcastChannel.epg)) {
        timeline = broadcastChannel.epg;
      }
      // SD-capture rows (sd-broadcast-channels.ts) fill mapped scan ids the
      // public API has never heard of — without this lookup their cells
      // render blank even though the row itself lists fine.
      if (!timeline.length) {
        const sdChannel = this.sdBroadcastChannels().find(
          c => String(c.stationId ?? '').trim() === stationKey
        );
        if (sdChannel && Array.isArray(sdChannel.epg)) {
          timeline = sdChannel.epg;
        }
      }
    }

    if (!timeline.length) {
      timeline = this.epgTimelineMap()[stationKey] || [];
    }

    // Normalize EPG entry times: convert [YYYY,MM,DD,HH,mm] arrays to ISO strings for both snake_case and camelCase
    function toIsoString(val: any) {
      if (Array.isArray(val) && val.length >= 5) {
        const [y, m, d, h, min] = val;
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}:00Z`;
      }
      return val;
    }
    function normalizeEpgEntry(entry: any): any {
      return {
        ...entry,
        start_time: toIsoString(entry.start_time ?? entry.startTime),
        end_time: toIsoString(entry.end_time ?? entry.endTime),
        startTime: toIsoString(entry.startTime ?? entry.start_time),
        endTime: toIsoString(entry.endTime ?? entry.end_time),
      };
    }
    timeline = timeline.map(normalizeEpgEntry);

    // Deduplicate shows by start/end/title (handles backend duplicates)
    const seen = new Set<string>();
    timeline = timeline.filter(e => {
      const start = e.start_time ?? e.startTime ?? '';
      const end = e.end_time ?? e.endTime ?? '';
      const title = e.title || e["title"] || '';
      const key = `${start}|${end}|${title}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // Merge cells for shows spanning multiple segments
    const merged: Array<{ show: EpgEntry | null, startSlot: string, colspan: number }> = [];
    let i = 0;
    while (i < slots.length) {
      const slot = slots[i];
      const slotStart = slot.utc;
      const slotEnd = new Date(slotStart.getTime() + 30 * 60 * 1000);
      const show = timeline.find(e => {
        const showStart = this.parseUtc(e.start_time ?? e.startTime ?? '');
        const showEnd = this.parseUtc(e.end_time ?? e.endTime ?? '');
        return showStart < slotEnd && showEnd > slotStart;
      });
      if (show) {
        // Calculate colspan: how many consecutive slots does this show cover?
        const showStart = this.parseUtc(show.start_time ?? show.startTime ?? '');
        const showEnd = this.parseUtc(show.end_time ?? show.endTime ?? '');
        let colspan = 0;
        let j = i;
        while (j < slots.length) {
          const segStart = slots[j].utc;
          const segEnd = new Date(segStart.getTime() + 30 * 60 * 1000);
          if (showStart < segEnd && showEnd > segStart) {
            colspan++;
            j++;
          } else {
            break;
          }
        }
        merged.push({ show, startSlot: slot.label, colspan });
        i += colspan;
      } else {
        merged.push({ show: null, startSlot: slot.label, colspan: 1 });
        i++;
      }
    }
    return merged;
  }
  // --- Available Recordings ---
  availableRecordings = signal<any[]>([]);
  showRecordingsList = signal(false);
  expandedRecordingGroups = signal<Set<string>>(new Set());

  /**
   * Group recordings by show title and create a list of groups
   */
  groupedRecordings = computed(() => {
    const recordings = this.availableRecordings();
    if (!recordings || recordings.length === 0) {
      return [];
    }

    // Group by show title
    const groups: Map<string, any[]> = new Map();
    for (const rec of recordings) {
      const title = this.getRecordingShowTitle(rec);
      if (!groups.has(title)) {
        groups.set(title, []);
      }
      groups.get(title)!.push(rec);
    }

    // Convert to array of groups, sorted by title
    const groupArray = Array.from(groups.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([title, recordings]) => ({
        title,
        recordings: recordings.sort((a, b) => {
          // Sort by date descending (newest first)
          const dateA = new Date((a.startTime || a.lastModified || 0)).getTime();
          const dateB = new Date((b.startTime || b.lastModified || 0)).getTime();
          return dateB - dateA;
        }),
        isExpanded: this.expandedRecordingGroups().has(title)
      }));

    return groupArray;
  });

  /**
   * Toggle accordion group open/closed
   */
  toggleRecordingGroup(title: string): void {
    const groups = new Set(this.expandedRecordingGroups());
    if (groups.has(title)) {
      groups.delete(title);
    } else {
      groups.add(title);
    }
    this.expandedRecordingGroups.set(groups);
  }



  // Show details modal state
  showDetailsModal = signal(false);
  selectedShow = signal<EpgEntry | null>(null);
  selectedShowChannel = signal<ChannelEpgTimelineDto | null>(null);
  /** What the AI panel sees: the selected show's own guide facts. */
  selectedShowAiContext = computed(() =>
    tvShowAiContext(this.selectedShow(), this.selectedShowChannel()?.channelName ?? null),
  );

  // Artwork signals
  artworkImages = signal<string[]>([]);
  artworkLoading = signal<boolean>(false);
  artworkError = signal<string | null>(null);
  /** SD sidecar headshots for the selected show's cast (personId → data URL). */
  sdCastHeadshots = signal<Map<string, string>>(new Map());
  /** Same, keyed by lowercased actor name (catalog cast rows carry no id). */
  sdCastHeadshotsByName = signal<Map<string, string>>(new Map());
  /** The selected show's SD program facts (genres, air dates, movie info). */
  sdProgramFacts = signal<{
    genres: string[];
    originalAirDate: string | null;
    isNew: boolean | null;
    isRepeat: boolean | null;
    movieYear: number | null;
    movieQuality: string | null;
    entityType: string | null;
  } | null>(null);
  /** Full celebrity records (bio + extra images) keyed by personId. */
  sdCelebrities = signal<Map<string, SdCelebrity>>(new Map());
  /** personId whose expanded bio card is open in the modal (one at a time). */
  expandedCelebrity = signal<string | null>(null);

  /**
   * Fetch artwork images for the selected show and update signals.
   *
   * Two sources (SD events first — the local capture's artwork is richer
   * than the public catalog's when both cover the show):
   *   1. SD capture events (sdProgramId set) → the artwork sidecar the
   *      maintenance script writes; bytes come inline from the shell
   *      command — no network, no CORS, works on any LAN device.
   *   2. Public EPG catalog rows → /api/epg/artwork/<id>/list (legacy path).
   */
  fetchArtworkImagesForSelectedShow(): void {
    const show = this.selectedShow();
    if (!show) {
      this.artworkImages.set([]);
      this.sdCastHeadshots.set(new Map());
      this.artworkError.set(null);
      this.sdProgramFacts.set(null);
      this.sdCelebrities.set(new Map());
      this.expandedCelebrity.set(null);
      return;
    }
    this.artworkLoading.set(true);
    this.artworkError.set(null);
    this.artworkImages.set([]);
    this.sdCastHeadshots.set(new Map());
    this.sdCastHeadshotsByName.set(new Map());
    this.sdProgramFacts.set(null);
    this.sdCelebrities.set(new Map());
    this.expandedCelebrity.set(null);

    const sdId = String((show as any).sdProgramId ?? '').trim();
    if (sdId && this.nativeMedia.available) {
      void this.nativeMedia.sdEpgProgramDetail(sdId).then((detail) => {
        this.artworkLoading.set(false);
        if (!detail) {
          this.artworkError.set('No artwork for this program.');
          return;
        }
        // Magic-validated data URLs — a corrupt sidecar payload (an SD
        // error envelope saved as .jpg by an old artwork-cron run) yields
        // '' and simply drops out of the list.
        this.artworkImages.set(
          detail.artwork.map((a) => imageDataUrl(a.mime, a.dataBase64)).filter((url) => url !== ''),
        );
        const heads = new Map<string, string>();
        const headsByName = new Map<string, string>();
        for (const m of detail.cast) {
          if (!m.personId) continue;
          const url = imageDataUrl('image/jpeg', m.imageBase64);
          if (!url) continue;
          heads.set(m.personId, url);
          if (m.name.trim()) {
            headsByName.set(m.name.trim().toLowerCase(), url);
          }
        }
        this.sdCastHeadshots.set(heads);
        this.sdCastHeadshotsByName.set(headsByName);
        // Program facts + celebrity bios land even when artwork/cast were
        // empty — facts-only rows (movie without stills) deserve them too.
        this.sdProgramFacts.set({
          genres: detail.genres,
          originalAirDate: detail.originalAirDate,
          isNew: detail.isNew,
          isRepeat: detail.isRepeat,
          movieYear: detail.movieYear,
          movieQuality: detail.movieQuality,
          entityType: detail.entityType,
        });
        this.sdCelebrities.set(new Map(detail.celebrities.map((c) => [c.personId, c])));
      });
      return;
    }

    // Try to fetch artwork by program_id or programId
    const programId = (show as any).program_id || (show as any).programId;
    // Locally collected IPTV rows carry their XMLTV icon — use it instead
    // of the central artwork catalog (the self-contained path must not
    // depend on it).
    const iconUrl = String((show as any).iconUrl ?? (show as any).icon_url ?? '').trim();
    if (iconUrl) {
      this.artworkLoading.set(false);
      this.artworkImages.set([iconUrl]);
      return;
    }
    if (String(programId ?? '').startsWith('iptv:')) {
      this.artworkLoading.set(false);
      this.artworkError.set('No artwork for this program.');
      return;
    }
    if (!programId) {
      this.artworkLoading.set(false);
      this.artworkError.set('No program ID for artwork.');
      return;
    }

    // The central artwork catalog is retired, and this program had neither
    // SD metadata nor an XMLTV icon — there is nothing left to fetch.
    this.artworkLoading.set(false);
    this.artworkError.set('No artwork for this program.');
  }

  // Handle show block click from WebGL grid
  onShowClicked(show: any): void {
    // Accept { show, channel } from EPG grid
    if (show && show.show && show.channel) {
      const picked = show.show as EpgEntry;
      this.selectedShow.set(picked);
      this.selectedShowChannel.set(show.channel);
      this.castCollapsed.set(true); // Reset to collapsed when opening modal
      this.showDetailsModal.set(true);
      void this.fillShowDetails(picked, show.channel);
      this.fetchArtworkImagesForSelectedShow(); // <-- Fetch artwork only when modal opens
      //this.loadSeriesRecordingStatus();
    }
  }

  /**
   * The guide ships a grid cell's fields only — a 421-station page was 1.27 MB
   * of plot summaries for airings nobody had opened. The drawer's summary and
   * episode title arrive here, for that one channel, when a cell is opened.
   */
  private async fillShowDetails(show: EpgEntry, channel: ChannelEpgTimelineDto): Promise<void> {
    if (!this.nativeMedia.available || show.description != null) return;
    const stationId = String(channel?.stationId ?? '').trim();
    if (!stationId) return;
    const rows = await this.nativeMedia.iptvEpgTimeline([stationId], 24, true);
    const start = String(show.startTime ?? show['start_time'] ?? '');
    const entry = (rows?.[0]?.epg ?? []).find((e) => String(e.startTime ?? '') === start);
    // Another cell opened while this was in flight: drop the late answer
    // instead of drawing it under the wrong show.
    if (!entry || this.selectedShow() !== show) return;
    this.selectedShow.set({ ...show, ...entry } as EpgEntry);
  }
  /**
   * Returns true if the current time falls within the slot's range (for highlighting current EPG cell)
   */
  isCurrentEpgSlot(slot: { startSlot: string, colspan: number, show: any, utc?: Date }): boolean {
    if (!slot || !slot.show) return false;
    // Reads the tick signal so the highlight re-evaluates when a programme
    // ends, without waiting for an unrelated interaction.
    const now = new Date(this.nowTick());
    // Find the slot's UTC start from epgHalfHours
    const slots = this.epgHalfHours();
    const slotObj = slots.find((s: { label: string; utc: Date }) => s.label === slot.startSlot);
    if (!slotObj) return false;
    const slotStart = slotObj.utc;
    const slotEnd = new Date(slotStart.getTime() + slot.colspan * 30 * 60 * 1000);
    // Compare now (in UTC) to slot boundaries
    const nowUtc = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
    return nowUtc >= slotStart && nowUtc < slotEnd;
  }
  closeShowDetailsModal(): void {
    this.showDetailsModal.set(false);
    this.selectedShow.set(null);
    this.selectedShowChannel.set(null);
  }

  recordLoading = signal(false);
  recordSuccess = signal(false);
  recordError = signal<string | null>(null);

  // --- A conflict, answered where it was created ---------------------------
  //
  // Scheduling an airing that cannot get a tuner is a decision about THAT
  // press: the panel opens over whatever the user is looking at, names every
  // airing in the over-subscribed window with this one marked, and lets them
  // pick the one to give up. Nothing is cancelled unless they choose, and the
  // bell notification still fires (the scheduler's own record of it).
  readonly recordConflict = signal<RecordConflictPanel | null>(null);
  /** Airings being cancelled from the panel, so a row cannot be pressed twice. */
  readonly conflictCancelling = signal<string | null>(null);
  private lastScheduledId: string | null = null;
  /**
   * What the press that opened the panel would have done had the airing fitted
   * — clear the "Scheduled" flash and close the details dialog. The panel holds
   * the flow open instead of dropping it, so leaving the panel finishes the
   * press rather than stranding an open dialog behind a cleared notice.
   */
  private finishRecordFlow: (() => void) | null = null;

  /** The panel for the airing just scheduled, or null when it fits. */
  private conflictPanelFor(scheduleId: string): RecordConflictPanel | null {
    return recordConflictPanel(this.recordingScheduler.conflictFor(scheduleId), scheduleId);
  }

  dismissRecordConflict(): void {
    this.recordConflict.set(null);
    this.conflictCancelling.set(null);
    this.runFinishRecordFlow();
  }

  private runFinishRecordFlow(): void {
    const done = this.finishRecordFlow;
    this.finishRecordFlow = null;
    done?.();
  }

  /**
   * Give up one of the overlapping airings, then re-read the window: the
   * airing just scheduled is what the user came for, and the choice is only
   * finished once it fits (or once another clash is left to answer).
   */
  async cancelConflicting(scheduleId: string): Promise<void> {
    if (this.conflictCancelling()) {
      return;
    }
    const row = this.recordConflict()?.rows.find((r) => r.id === scheduleId);
    const wasMine = scheduleId === this.lastScheduledId;
    this.conflictCancelling.set(scheduleId);
    try {
      await this.recordingScheduler.cancel(scheduleId);
      this.refreshScheduledRecordings();
      const panel = this.lastScheduledId ? this.conflictPanelFor(this.lastScheduledId) : null;
      this.recordConflict.set(panel);
      if (!panel) {
        const name = row?.title ?? 'That airing';
        this.recordNotice.set(
          wasMine
            ? `${name} is cancelled — nothing new is scheduled.`
            : `${name} is cancelled — this airing has the tuner now.`,
        );
        this.runFinishRecordFlow();
      }
    } finally {
      this.conflictCancelling.set(null);
    }
  }

  // ...existing code...

  /**
   * Check if series recording is enabled for current show
   */
  isSeriesRecordingEnabled(): boolean {
    const show = this.selectedShow();
    const channel = this.selectedShowChannel();
    if (!show || !channel) return false;
    const key = `${channel.stationId}-${show.title}`;
    return this.seriesRecordingEnabled().get(key) || false;
  }

  /**
   * Load series recording status when showing details modal
   */
  loadSeriesRecordingStatus(): void {
    const show = this.selectedShow();
    const channel = this.selectedShowChannel();
    if (!show || !channel) return;

    const stationIdStr = String(channel.stationId ?? '');
    const showTitleStr = String(show.title ?? '');
    const key = `${stationIdStr}-${showTitleStr}`;
    // Local check against IndexedDB series rules (native mirrors its SQLite
    // rules into the same signal) — no backend call.
    const enabled = this.recordingScheduler.isSeriesEnabled(stationIdStr, showTitleStr);
    const map = new Map(this.seriesRecordingEnabled());
    map.set(key, enabled);
    this.seriesRecordingEnabled.set(map);
  }

  recordSelectedShow(): void {
    const show = this.selectedShow();
    const channel = this.selectedShowChannel();
    console.log('[Record] recordSelectedShow called', { show, channel });
    if (!show || !channel) return;
    if (channel == null) return;

    this.recordLoading.set(true);
    this.recordError.set(null);
    this.recordNotice.set(null);

    this.scheduleEpgRecording(channel, show, () => this.closeShowDetailsModal());
  }

  // --- Recording ---
  isRecording = signal(false);
  private mediaRecorder?: MediaRecorder;
  private recordedChunks: Blob[] = [];
  private recordAbortController?: AbortController;
  private recordingWritable?: any; // FileSystemWritableFileStream
  private recordingDirHandle?: any; // FileSystemDirectoryHandle
  scheduleRecording(channel: any, show: any) {
    // TODO: Implement actual recording logic or API call
    alert(
      `Recording scheduled for: ${show.title}\n` +
      `Channel: ${channel.name}\n` +
      `Start: ${this.formatDate(show.start_time ?? show.startTime)}\n` +
      `End: ${this.formatDate(show.end_time ?? show.endTime)}`
    );
  }
  canRecord(): boolean {
    // Only allow if video is playing and browser supports MediaRecorder
    return !!(this.videoPlayer?.nativeElement &&
      this.currentChannel() &&
      'MediaRecorder' in window &&
      this.videoPlayer.nativeElement.srcObject == null // Only for direct video, not YouTube/iframe
    );
  }
  /**
   * Returns the upcoming EPG entries (after the first/current) for a channel id
   */
  getUpcomingShows(stationId: string): EpgEntry[] {
    const timeline = this.epgTimelineMap()[stationId];
    if (timeline && timeline.length > 1) {
      return timeline.slice(1);
    }
    return [];
  }
  // Map station id to EPG timeline: { [stationId]: EpgEntry[] }
  epgTimelineMap = signal<Record<string, EpgEntry[] | null>>({});

  // Fetch EPG timeline (current and next hour) for all visible channels
  // --- EPG Batch & Cache ---
  private epgCache: Record<string, { data: EpgEntry[]; ts: number }> = {};
  private lastEpgWindowKey = '';
  private epgCacheTtlMs = 10 * 60 * 1000; // 10 minutes
  private updateEpgTimelineForVisibleChannels(): void {
    const channels = this.displayChannels();
    if (!channels.length) {
      this.zone.run(() => this.epgTimelineMap.set({}));
      return;
    }
    // Calculate hours to fetch based on timelineOffset (each offset is 0.5hr)
    const offset = this.timelineOffset();
    const hours = Math.max(12, 4 + Math.floor(offset / 2));
    // Build a cache key for this window
    const stationIds = channels.map(ch => ch.stationId).sort();
    const windowKey = `${stationIds.join(',')}|${hours}`;
    const now = Date.now();
    if (
      windowKey === this.lastEpgWindowKey &&
      stationIds.filter((id): id is string => typeof id === 'string').every(id => this.epgCache[id] && (now - this.epgCache[id].ts < this.epgCacheTtlMs))
    ) {
      // All data cached and not expired, use it
      const map: Record<string, EpgEntry[]> = {};
      for (const id of stationIds.filter((id): id is string => typeof id === 'string')) map[id] = this.epgCache[id]?.data || [];
      this.zone.run(() => this.epgTimelineMap.set({ ...map }));
      return;
    }
    this.lastEpgWindowKey = windowKey;
  }

  // Update EPG timeline when visible channels or timeline offset change
  epgTimelineEffect = effect(() => {
    // Depend on timelineOffset so effect reruns when it changes
    const _offset = this.timelineOffset();
    this.updateEpgTimelineForVisibleChannels();
  });
  async toggleRecording(): Promise<void> {
    if (this.isRecording()) {
      await this.stopRecording();
    } else {
      await this.startRecording();
    }
  }

  private async startRecording(): Promise<void> {
    const video = this.videoPlayer?.nativeElement;
    if (!video) return;
    // Only works for direct video (not YouTube/iframe)
    try {
      // Try to capture the video element's stream
      // @ts-ignore
      const stream = video.captureStream ? video.captureStream() : (video as any).mozCaptureStream?.();
      if (!stream) {
        this.error.set('Recording is not supported for this video.');
        return;
      }
      this.recordedChunks = [];
      this.recordingWritable = undefined;
      this.recordingDirHandle = undefined;

      // Prompt for destination folder if File System Access API is available
      let writable: any = undefined;
      let dirHandle: any = undefined;
      let fileHandle: any = undefined;
      let filename = (this.currentChannel()?.channelName?.replace(/[^a-z0-9]+/gi, '_') || 'iptv_recording') + '_' + new Date().toISOString().replace(/[:.]/g, '-') + '.webm';
      if ((window as any).showDirectoryPicker && (window as any).FileSystemWritableFileStream) {
        try {
          dirHandle = await (window as any).showDirectoryPicker();
          fileHandle = await dirHandle.getFileHandle(filename, { create: true });
          writable = await fileHandle.createWritable();
          this.recordingWritable = writable;
          this.recordingDirHandle = dirHandle;
        } catch (e) {
          this.error.set('Recording cancelled or folder access denied.');
          return;
        }
      }

      this.mediaRecorder = new MediaRecorder(stream, { mimeType: 'video/webm; codecs=vp9,opus' });
      this.mediaRecorder.ondataavailable = async (e: BlobEvent) => {
        if (e.data.size > 0) {
          if (this.recordingWritable) {
            try {
              await this.recordingWritable.write(e.data);
            } catch (err) {
              const msg = (typeof err === 'object' && err && 'message' in err) ? (err as any).message : String(err);
              this.error.set('Failed to write recording data: ' + msg);
            }
          } else {
            this.recordedChunks.push(e.data);
          }
        }
      };
      this.mediaRecorder.onstop = async () => {
        await this.saveRecording();
      };
      this.mediaRecorder.onerror = (e) => {
        this.error.set('Recording error: ' + (e.error?.message || e.error || e));
      };
      this.isRecording.set(true);
      this.mediaRecorder.start(1000); // Request data every second
    } catch (err: any) {
      this.error.set('Failed to start recording: ' + (err?.message || err));
    }
  }

  private async stopRecording(): Promise<void> {
    if (this.mediaRecorder && this.isRecording()) {
      this.mediaRecorder.stop();
      this.isRecording.set(false);
    }
  }

  private async saveRecording(): Promise<void> {
    if (this.recordingWritable) {
      try {
        await this.recordingWritable.close();
        this.recordingWritable = undefined;
      } catch (e) {
        const msg = (typeof e === 'object' && e && 'message' in e) ? (e as any).message : String(e);
        this.error.set('Failed to finalize recording file: ' + msg);
      }
      return;
    }
    if (!this.recordedChunks.length) return;
    const blob = new Blob(this.recordedChunks, { type: 'video/webm' });
    const filename = (this.currentChannel()?.channelName?.replace(/[^a-z0-9]+/gi, '_') || 'iptv_recording') + '_' + new Date().toISOString().replace(/[:.]/g, '-') + '.webm';
    // Fallback: download via anchor
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  }
  displayChannels = computed(() => this.displayedChannels());

  /** One-click path from an empty lineup: switch source tab and close the
   *  filters panel so the channel grid (with its ★ buttons) is immediately
   *  usable. Starred channels appear back in My Lineup instantly. */
  openTabForStarring(mode: 'iptv' | 'broadcast'): void {
    this.onToggleChannelMode(mode);
    this.uiState.closeFiltersPanel();
  }


  loadEpgData(): void {
    // No-op: getEpg() does not exist on EpgService. Implement as needed or remove.
    // Example fallback: fetch EPG for all channels if needed.
    // This method is currently a placeholder.
    this.epgData.set([]);
  }
  epgData = signal<Record<string, any>>({});

  /**
   * Wall clock for anything that says "now" (the guide's current-cell
   * highlight). Nothing else re-renders at a programme boundary, so a guide
   * left open kept marking the PREVIOUS show as on air until the user touched
   * something — the app said Hacksaw Ridge while The Road was already playing.
   */
  readonly nowTick = signal(Date.now());
  private nowTimer: ReturnType<typeof setInterval> | null = null;
  /** When the guide on screen was read, and how many hours it covered. */
  private guideLoadedAt = 0;
  private guideLoadedHours = 12;
  /** Last time the window overran that coverage and a re-read was started. */
  private guideRefreshedAt = 0;

  /** Remember what the guide currently on screen covers. */
  private markGuideLoaded(hours: number): void {
    this.guideLoadedAt = Date.now();
    this.guideLoadedHours = Math.max(1, hours);
  }

  /**
   * A guide left open must stay in the CURRENT timeline. The slot row rolls on
   * its own (`epgHalfHours` reads `nowTick`); this re-reads the guide once the
   * visible window would run past the end of what was loaded, which is also
   * what asks the shell to collect a fresh one when its copy is stale.
   *
   * Bound twice on purpose: the refresh only fires when the window would
   * actually overrun (so a page idling for minutes does nothing), and at most
   * once every 10 minutes (so a failing read cannot retry on every tick).
   */
  private keepGuideCurrent(): void {
    if (this.channelMode() === 'iptv') {
      // The station browser carries no guide at all — the rolling slot row is
      // the whole fix there, and re-reading a 30k-station catalog would not
      // change a single cell.
      return;
    }
    const now = this.nowTick();
    if (!guideNeedsRefresh({
      loadedAt: this.guideLoadedAt,
      loadedHours: this.guideLoadedHours,
      windowHalfHours: this.guideWindowHalfHours(),
      now,
      lastRefreshAt: this.guideRefreshedAt,
    })) {
      return;
    }
    this.guideRefreshedAt = now;
    this.refreshGuideForCurrentWindow();
  }

  private refreshGuideForCurrentWindow(): void {
    const hours = guideRefreshHours(this.guideWindowHalfHours());
    if (this.channelMode() === 'lineup') {
      void this.loadLineupEpg(hours);
    }
    // Broadcast/SD rows are anchored to the moment they were read, so they
    // need the same treatment or the right edge of the grid goes blank.
    void this.ensureSdBroadcastChannels(true);
  }

  constructor() {
    this.nowTimer = setInterval(() => this.nowTick.set(Date.now()), 30_000);

    // Keep a left-open guide in the current timeline (see keepGuideCurrent).
    effect(() => {
      this.nowTick();
      this.keepGuideCurrent();
    });

    // Player chrome autohide: re-evaluate whenever playback state changes
    // (start/pause/buffer/record). Runs in the constructor so effect() has an
    // injection context.
    effect(() => {
      this.isPlaying();
      this.videoPaused();
      this.isBufferingSession();
      this.anyRecording();
      if (!this.isPlaying() || this.videoPaused() || this.isBufferingSession()
        || this.anyRecording()) {
        this.showPlayerChrome();
      } else {
        this.armPlayerIdleTimer();
      }
    });

    // A live view exists only while somebody is watching it: beat for the
    // session on screen and stop beating the one we left. The shell frees a
    // leased session nobody has heard from for a few minutes, which is what a
    // closed tab looks like from its side (without this, a transcode kept
    // running until the next restart).
    effect(() => {
      const sessionId = this.currentLiveDvrSession();
      if (sessionId === this.leasedLiveSessionId) { return; }
      this.liveLease.release(this.leasedLiveSessionId);
      this.leasedLiveSessionId = sessionId;
      if (sessionId) { this.liveLease.hold(sessionId); }
    });

    // The shell probes the lineup in the background; its notes badge a channel
    // before anyone opens it (a plain browser has none and shows nothing).
    void this.loadProbedCodecs();

    // Debug/diagnostics handle (also used by the E2E harness to schedule
    // deterministic test recordings).
    try { (window as any).__iptvScheduler = this.recordingScheduler; } catch { /* ignore */ }

    // Diagnostics for player-chrome autohide (probe + E2E debugging).
    try {
      (window as any).__iptvChromeDebug = () => ({
        visible: this.playerControlsVisible(),
        hidden: this.playerControlsHidden(),
        playing: this.isPlaying(),
        paused: this.videoPaused(),
        buffering: this.isBufferingSession(),
        recording: this.anyRecording(),
        fullscreen: this.isFullscreen(),
        // Audio-rendition state: hls.js's own index vs what the control shows,
        // which is the only way to tell a restore that never ran from one the
        // engine overwrote (bench 2026-11-02).
        audio: {
          tracks: (this.hlsInstance?.audioTracks ?? []).length,
          engineTrack: this.hlsInstance?.audioTrack ?? null,
          selected: this.selectedAudioRendition(),
          restored: this.renditionRestored,
          tries: this.renditionRestoreTries,
        },
      });
    } catch { /* ignore */ }

    effect(() => {
      const channel = this.currentChannel();
      const privacy = this.usePrivacyEmbed();
    });

    effect(() => {
      const playbackUrl = this.playbackUrl();
      const isPlaying = this.isPlaying();
      if (this.isDirectPlayback() || !isPlaying || !playbackUrl || !playbackUrl.includes('.m3u8')) {
        return;
      }

      setTimeout(() => {
        if (this.isPlaying() && this.playbackUrl() === playbackUrl) {
          this.attachHlsToVideo(playbackUrl);
        }
      }, 0);
    });

    effect(() => {
      // Live Scheduled Recordings modal: the store-first DVR engine flips
      // rows (scheduled → recording → completed) in the Tauri store from
      // outside this webview, and the scheduler's pollStore() pulls those
      // flips into the schedules signal — track it here so an open modal
      // re-renders on engine-caused transitions without reopening. Reading
      // tunerConflicts() also tracks the tuner count, so the conflict block
      // re-renders when the host's capacity is discovered or changes.
      this.recordingScheduler.tunerConflicts();
      untracked(() => this.refreshScheduledRecordings());
    });

    effect(() => {
      if (!this.scheduledRecordingsLoaded()) {
        this.refreshScheduledRecordings();
      }
    });

    // Effect: update castArr and image cache when selectedShow changes
    effect(() => {
      const show = this.selectedShow();
      const cast = show?.cast ?? show?.['cast'];
      if (show && cast) {
        this.castArr = this.parseCast(cast);
        this.setCastArr(this.castArr);
      } else {
        this.castArr = [];
      }
    });
  }

  //

  // loadChannels(reset: boolean = false): void {
  //   if (this.channelsLoading()) return;
  //   this.channelsLoading.set(true);
  //   this.error.set(null);

  //   let country = this.getDefaultCountry();
  //   if (!country || country.trim() === '') {
  //     country = 'USA';
  //   }
  //   const page = reset ? 0 : this.channelsPage();
  //   this.iptvService.getChannelsByCountry(country, page, this.channelsSize).subscribe({
  //     next: (resp) => {
  //       const newChannels = resp.channels || [];
  //       if (reset) {
  //         this.channels.set(newChannels);
  //       } else {
  //         this.channels.set([...this.channels(), ...newChannels]);
  //       }
  //       this.channelsPage.set(resp.currentPage + 1);
  //       this.channelsTotal.set(resp.totalItems);
  //       this.channelsHasNext.set(resp.hasNext);
  //       this.channelsLoading.set(false);
  //     },
  //     error: (err: any) => {
  //       if (reset) this.channels.set([]);
  //       this.error.set('Failed to load channels');
  //       this.channelsLoading.set(false);
  //       this.channelsHasNext.set(false);
  //       console.warn('Failed to load channels by country:', err);
  //     }
  //   });
  // }
  // Infinite scroll for channel list (vertical)
  onChannelListScroll(event: Event): void {
    const target = event.target as HTMLElement;
    if (!target) return;
    // Trigger when scroll position reaches 80% of total scroll height
    const scrollPosition = target.scrollTop + target.clientHeight;
    const scrollThreshold = target.scrollHeight * 0.8;
    if (scrollPosition >= scrollThreshold && this.channelsHasNext() && !this.channelsLoading()) {
      this.reloadChannels();
    }
  }
  // Call this to reset and reload channels (e.g. on filter change)
  reloadChannels(): void {
    this.channelsPage.set(0);
    this.channelsHasNext.set(true);
    // Logic for reloading channels goes here (implement if needed)
  }

  // loadFilters(): void {
  //   this.iptvService.getFilters().subscribe({
  //     next: (filters: any) => {
  //       this.filters.set(filters);
  //     },
  //     error: (err: any) => {
  //       console.error('Error loading filters:', err);
  //     }
  //   });
  // }


  /**
   * Try to play a channel URL, and call onError callback if playback fails
   */
  private tryPlayChannel(url: string, channel: ChannelEpgTimelineDto, onError?: (error: any) => void) {
    this.playbackUrl.set(null); // Force src to clear
    setTimeout(() => {
      if (!this.videoPlayer) return;
      const video = this.videoPlayer.nativeElement;
      // Full reset: pause, clear src, load, then set new src
      video.pause();
      video.removeAttribute('src');
      // Remove all <source> children to avoid multiple sources
      while (video.firstChild) {
        video.removeChild(video.firstChild);
      }
      video.load();
      // Mute before attempting autoplay to comply with browser policies
      video.muted = true;
      // Now set the new URL
      this.playbackUrl.set(url); // Direct playback — no server proxy

      // HLS (.m3u8)
      if ((url ?? '').includes('.m3u8')) {
        // Always destroy any previous Hls.js instance before creating a new one
        if (this.hlsInstance) {
          try { this.hlsInstance.destroy(); } catch { /* ignore */ }
          this.hlsInstance = null;
        }
        // MSE-first (see attachHlsToVideo): Chromium/Edge report "maybe" for
        // the HLS mime yet cannot demux HLS natively — hls.js must take
        // those. Native video.src only where MSE is missing (iOS Safari,
        // Tizen).
        if (Hls.isSupported()) {
          Promise.all([import('hls.js'), this.hlsLoaderConfig()])
            .then(([{ default: Hls }, loaderConfig]) => {
              try {
                if (this.hlsInstance) {
                  this.hlsInstance.destroy();
                }
                this.hlsInstance = new Hls({
                  ...this.buildLiveHlsConfig(url),
                  ...loaderConfig,
                  enableWorker: true,
                });
                // Tuner playlists are percent-encoded asset URLs (see
                // attachHlsToVideo) — anchor fragments onto their directory.
                if (isEncodedAssetPlaylist(url)) {
                  anchorHlsFragments(this.hlsInstance, url);
                }
                this.hlsInstance.loadSource(url);
                this.hlsInstance.attachMedia(video);
                this.hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
                  video.muted = true;
                  const p = video.play();
                  p?.then(() => this.isPlaying.set(true)).catch((err: any) => { if (onError) onError(err); });
                });
                this.hlsInstance.on(Hls.Events.ERROR, (_evt: any, data: any) => {
                  if (data?.fatal) {
                    if (onError) onError(data);
                    else this.error.set('HLS playback error: ' + (data?.details || 'fatal error'));
                  }
                });
              } catch (err) {
                if (onError) onError(err);
                else this.error.set('HLS playback error.');
              }
            })
            .catch((err: any) => {
              if (onError) onError(err);
              else this.error.set('Error loading Hls.js.');
            });
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = url ?? '';
          video.load();
          video.muted = true;
          const promise = video.play();
          promise?.then(() => this.isPlaying.set(true)).catch((err: any) => { if (onError) onError(err); });
        } else {
          this.error.set('HLS is not supported in this browser. Try a different browser.');
        }
        return;
      }

      // DASH (.mpd)
      if ((url ?? '').includes('.mpd')) {
        import('dashjs')
          .then((dashjs: any) => {
            try {
              // Use local dashInstance instead of this.dash
              const dashInstance = dashjs.MediaPlayer().create();
              dashInstance.initialize(video, url, true);
              this.isPlaying.set(true);
            } catch (err) {
              if (onError) onError(err);
              else this.error.set('DASH playback error.');
            }
          })
          .catch((err: any) => {
            if (onError) onError(err);
            else this.error.set('Error loading dash.js.');
          });
        return;
      }

      // Progressive formats (.mp4, .webm, .ts)
      const source = document.createElement('source');
      source.src = url ?? '';
      if ((url ?? '').includes('.mp4')) {
        source.type = 'video/mp4';
      } else if ((url ?? '').includes('.webm')) {
        source.type = 'video/webm';
      } else if ((url ?? '').includes('.ts')) {
        source.type = 'video/mp2t';
      } else {
        source.type = 'video/mp4';
      }
      video.appendChild(source);
      video.load();
      const playPromise = video.play();
      playPromise?.then(() => this.isPlaying.set(true)).catch((err: any) => { if (onError) onError(err); });
      // Also listen for error events
      video.onerror = (ev: Event | string) => { if (onError) onError(ev); };
      video.onabort = (ev: Event) => { if (onError) onError(ev); };
      video.onstalled = (ev: Event) => { if (onError) onError(ev); };
    }, 100);
  }

  /**
   * Handle playback errors with helpful messages
   */
  private handlePlaybackError(channel: ChannelEpgTimelineDto, error: any): void {
    const errorName = error?.name || 'Unknown Error';

    if (errorName.includes('NotSupported')) {
      this.error.set(
        `Your browser doesn't support this stream format. ` +
        `Try using Safari or a different browser, or enable HLS.js support.`
      );
    } else if (errorName.includes('NotAllowed')) {
      this.error.set('Playback was aborted. The stream may require authentication.');
    } else if (errorName.includes('Network')) {
      this.error.set('Network error. Check your internet connection or the stream URL.');
    } else {
      this.error.set(
        `Failed to play "${channel.channelName}". The stream may be unavailable. ` +
        `Try selecting a different channel or refresh the page.`
      );
    }
  }

  /**
   * Check if URL is a YouTube stream
   */
  private isYouTube(url: string): boolean {
    return /(^|\.)youtube\.com|youtu\.be/.test(url);
  }

  /**
   * Build a YouTube embed URL from a variety of URL shapes
   */
  private buildYouTubeEmbed(url: string, privacy: boolean): string | null {
    const origin = window.location.origin;
    const params = new URLSearchParams({
      autoplay: '1',
      modestbranding: '1',
      rel: '0',
      iv_load_policy: '3',
      disablekb: '1',
      playsinline: '1',
      enablejsapi: '1',
      origin
    });
    const domain = privacy ? 'https://www.youtube-nocookie.com' : 'https://www.youtube.com';

    // watch?v=VIDEO_ID
    const watchMatch = url.match(/[?&]v=([^&]+)/);
    if (watchMatch && watchMatch[1]) {
      return `${domain}/embed/${watchMatch[1]}?${params.toString()}`;
    }

    // youtu.be/VIDEO_ID
    const shortMatch = url.match(/youtu\.be\/([^?&]+)/);
    if (shortMatch && shortMatch[1]) {
      return `${domain}/embed/${shortMatch[1]}?${params.toString()}`;
    }

    // youtube.com/embed/VIDEO_ID
    const embedMatch = url.match(/\/embed\/([^?&]+)/);
    if (embedMatch && embedMatch[1]) {
      return `${domain}/embed/${embedMatch[1]}?${params.toString()}`;
    }

    // youtube.com/live/VIDEO_ID
    const livePath = url.match(/\/live\/([^?&]+)/);
    if (livePath && livePath[1]) {
      return `${domain}/embed/${livePath[1]}?${params.toString()}`;
    }

    // playlist -> videoseries
    const listMatch = url.match(/[?&]list=([^&]+)/);
    if (listMatch && listMatch[1]) {
      const qs = new URLSearchParams(params);
      qs.set('list', listMatch[1]);
      return `${domain}/embed/videoseries?${qs.toString()}`;
    }

    // live_stream by channel ID
    const channelMatch = url.match(/[?&]channel=([^&]+)/);
    if (channelMatch && channelMatch[1]) {
      return `${domain}/embed/live_stream?channel=${channelMatch[1]}&${params.toString()}`;
    }

    return null;
  }

  /**
   * Check if stream is available and provide helpful error messages
   */
  private checkStreamAvailability(url: string): void {
    fetch(url, { method: 'HEAD', mode: 'no-cors' })
      .then(() => {
        this.error.set('Stream found but playback failed. Your browser may not support this stream format.');
      })
      .catch(() => {
        this.error.set(`Stream is unavailable or unreachable. It may have been removed or is temporarily offline.`);
      });
  }

  // Duplicate stopPlayback() removed. Use the implementation earlier in the file.

  togglePlayPause(): void {
    if (this.videoPlayer) {
      const video = this.videoPlayer.nativeElement;
      if (video.paused) {
        video.play();
        this.isPlaying.set(true);
      } else {
        video.pause();
      }
    }
  }

  clearFilters(): void {
    this.selectedCategory.set('');
    this.selectedCountry.set('');
    // Language resets to the browser/OS default, not "all languages" —
    // matching the filter's initial state on a fresh profile.
    this.locale.setEpgLanguage(browserIso6393Language());
    this.searchQuery.set('');
  }

  onCategoryChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    this.selectedCategory.set(select.value);
  }

  /** Load the language facet options (ISO 639-3 codes) for the filter select. */
  loadLanguageFacets(): void {
    this.epgService.getIptvFilterOptions().subscribe({
      next: (opts) => this.availableLanguages.set(Array.isArray(opts?.languages) ? opts.languages : []),
      error: (err) => console.warn('[IPTV] Failed to load language facets:', err),
    });
  }

  /** Sorted language options with friendly labels for the filter select. */
  readonly languageOptions = computed<Array<{ code: string; label: string }>>(() => {
    const codes = [...this.availableLanguages()];
    codes.sort((a, b) =>
      languageLabel(a).localeCompare(languageLabel(b)) || a.localeCompare(b));
    return codes.map((code) => ({ code, label: languageLabel(code) }));
  });

  /** Current selection as a friendly label (shown when options are still loading). */
  selectedLanguageLabel(): string {
    return languageLabel(this.selectedLanguage());
  }

  /** Number of channels matching all active filters, for the guide header. */
  readonly displayedChannelCount = computed<number>(() => this.displayedChannels().length);

  /** Compact "N channels · Language" summary for the guide header chip. */
  readonly channelCountSummary = computed<string>(() => {
    const count = this.displayedChannelCount();
    const language = this.selectedLanguage();
    return language ? `${count} channel${count === 1 ? '' : 's'} · ${languageLabel(language)}`
      : `${count} channel${count === 1 ? '' : 's'}`;
  });

  /**
   * Top-level genre buckets present in the current channel source and time
   * window, with the number of channels airing each. Raw provider categories
   * are folded into buckets (topLevelGenre) so the chip row stays short and
   * every chip maps to a CATEGORY_COLORS entry — chip colors always match
   * tile colors.
   */
  readonly availableCategories = computed<Array<{ name: string; count: number }>>(() => {
    const counts = new Map<string, number>();
    for (const ch of this.activeChannels()) {
      const epg = (ch as any)?.epg as Array<Record<string, any>> | undefined;
      if (!epg || epg.length === 0) continue;
      const seen = new Set<string>();
      for (const airing of epg) {
        const bucket = tvAiringCategory(airing);
        if (bucket) { seen.add(bucket); }
      }
      for (const key of seen) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  });

  /** Chip click: select the category, or clear it when already selected. */
  toggleCategory(name: string): void {
    this.selectedCategory.set(this.selectedCategory() === name ? '' : name);
  }

  private channelAirsSelectedCategory(channel: unknown, selected: string): boolean {
    const epg = (channel as { epg?: unknown })?.epg;
    if (!Array.isArray(epg)) return false;
    // The selected chip is a top-level bucket; match when any airing's raw
    // category resolves into that bucket.
    return epg.some((a) => tvAiringCategory(a as Record<string, unknown>) === selected);
  }

  onCountryChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    this.selectedCountry.set(select.value);
  }

  /** Language filter select: '' = all languages. Persisted via LocaleService;
   *  the localeEffect reloads the grid when the choice changes. */
  onLanguageFilterChange(event: Event): void {
    const select = event.target as HTMLSelectElement;
    this.locale.setEpgLanguage(select.value);
  }

  onSearchChange(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.searchQuery.set(input.value);
  }

  // Signal to toggle YouTube privacy embed
  usePrivacyEmbed = signal(false);

  // Duplicate stopPlayback() removed. Use the implementation earlier in the file.


  toggleFavorite(channel: ChannelEpgTimelineDto, event: Event): void {
    event.stopPropagation();
    // Keyboard path (Enter on a focused star): no pointerdown fired, so arm
    // here too. (Pointer path already armed in armFavoriteScrollRestore before
    // the focus-induced scroll reset.)
    this.armFavoriteScrollRestore();
    const id = String(channel.stationId);
    const favs = new Set(this.favoriteIds());
    const adding = !favs.has(id);
    if (adding) {
      favs.add(id);
    } else {
      favs.delete(id);
    }
    this.favoriteIds.set(favs);
    this.saveFavorite(id, adding);
    if (adding) {
      // Collect this favorite's guide in the background; My Lineup repaints
      // when the store has rows.
      void this.collectGuideForFavorite(id);
    } else {
      // Favorites are the only channels whose guide is stored — drop it now.
      void this.nativeMedia.iptvEpgForget([id]);
      if (this.channelMode() === 'lineup') {
        void this.loadLineupEpg();
      }
    }
  }

  /**
   * WebKitGTK (Tauri) resets the EPG grid scroller when the sticky channel
   * cell re-renders: once when the clicked star receives the TV-mode focus
   * ring, and again ~2.5s later when the favorites-sync status chip leaves
   * the DOM. Snapshot the position on pointerdown (BEFORE focus can reset
   * anything) and hold it, correcting any programmatic reset, until the user
   * scrolls themselves or the lock window lapses.
   */
  armFavoriteScrollRestore(event?: Event): void {
    event?.stopPropagation();
    const container = this.epgGridContainer?.nativeElement;
    if (!container) { return; }
    if (this.favoriteScrollRestore > 0 && container.scrollTop === 0) {
      // Already armed and a focus-induced reset already fired — keep the
      // earlier (pre-reset) position instead of snapshotting the reset state.
      this.refreshFavoriteScrollLock();
      return;
    }
    this.favoriteScrollRestore = container.scrollTop;
    this.refreshFavoriteScrollLock();
  }

  /** User takes over: wheel or a press somewhere else disarms the lock. */
  disarmFavoriteScrollRestore(): void {
    this.favoriteScrollRestore = 0;
    if (this.favoriteScrollRestoreTimer) {
      clearTimeout(this.favoriteScrollRestoreTimer);
      this.favoriteScrollRestoreTimer = null;
    }
  }

  private refreshFavoriteScrollLock(): void {
    if (this.favoriteScrollRestoreTimer) {
      clearTimeout(this.favoriteScrollRestoreTimer);
    }
    // Long enough to outlast the sync chip's 2.5s lifecycle.
    this.favoriteScrollRestoreTimer = setTimeout(() => {
      this.favoriteScrollRestoreTimer = null;
      this.favoriteScrollRestore = 0;
    }, 5000);
  }

  /** While the favorite-toggle restore lock is armed, any reset of the grid
   *  scroller snaps back to where the user was instead of the top. */
  onEpgGridScroll(): void {
    const container = this.epgGridContainer?.nativeElement;
    if (!container || !this.favoriteScrollRestore) { return; }
    if (Math.abs(container.scrollTop - this.favoriteScrollRestore) > 1) {
      container.scrollTop = this.favoriteScrollRestore;
      // Each correction re-arms: a later reset (sync chip removal) is covered.
      this.refreshFavoriteScrollLock();
    }
  }

  private mapLocaleToCountryCode(locale: string): string | null {
    // Map common locale codes to ISO 3166-1 alpha-2 country codes
    const localeMap: Record<string, string> = {
      'en-US': 'US',
      'en-GB': 'GB',
      'en-CA': 'CA',
      'en-AU': 'AU',
      'fr-FR': 'FR',
      'fr-CA': 'CA',
      'de-DE': 'DE',
      'es-ES': 'ES',
      'es-MX': 'MX',
      'it-IT': 'IT',
      'pt-BR': 'BR',
      'pt-PT': 'PT',
      'nl-NL': 'NL',
      'pl-PL': 'PL',
      'ru-RU': 'RU',
      'ja-JP': 'JP',
      'ko-KR': 'KR',
      'zh-CN': 'CN',
      'zh-TW': 'TW',
      'ar-SA': 'SA',
      'tr-TR': 'TR',
      'sv-SE': 'SE',
      'da-DK': 'DK',
      'no-NO': 'NO',
      'fi-FI': 'FI'
    };
    return localeMap[locale] || null;
  }

  private mapLocaleToCountry(locale: string): string | null {
    // Map common locale codes to country names
    const localeMap: Record<string, string> = {
      'en-US': 'United States',
      'en-GB': 'United Kingdom',
      'en-CA': 'Canada',
      'en-AU': 'Australia',
      'fr-FR': 'France',
      'fr-CA': 'Canada',
      'de-DE': 'Germany',
      'es-ES': 'Spain',
      'es-MX': 'Mexico',
      'it-IT': 'Italy',
      'pt-BR': 'Brazil',
      'pt-PT': 'Portugal',
      'nl-NL': 'Netherlands',
      'pl-PL': 'Poland',
      'ru-RU': 'Russia',
      'ja-JP': 'Japan',
      'ko-KR': 'South Korea',
      'zh-CN': 'China',
      'zh-TW': 'Taiwan',
      'ar-SA': 'Saudi Arabia',
      'tr-TR': 'Turkey',
      'sv-SE': 'Sweden',
      'da-DK': 'Denmark',
      'no-NO': 'Norway',
      'fi-FI': 'Finland'
    };
    return localeMap[locale] || null;
  }

  public categoryColorMap(showOrCat?: string | string[] | Record<string, any> | null) {
    const bucket = tvAiringCategory(showOrCat);
    if (bucket && CATEGORY_COLORS[bucket]) {
      return CATEGORY_COLORS[bucket];
    }
    const genre = this.resolveGenreName(showOrCat);
    if (!genre) return '#e3eaf7';
    const direct = CATEGORY_COLORS[genre] ?? CATEGORY_COLORS[genre.toLowerCase()] ?? null;
    if (direct) return direct;

    const normalized = genre.toLowerCase();
    const match = Object.keys(CATEGORY_COLORS).find((key) => key.toLowerCase() === normalized);
    if (match) { return CATEGORY_COLORS[match]; }

    // Raw provider categories ("Comedy film", "American football") fall back
    // to their top-level bucket color so tiles stop rendering grey.
    return '#e3eaf7';
  }

  public categoryTextColor(showOrCat?: string | string[] | Record<string, any> | null): string {
    const bg = this.categoryColorMap(showOrCat);
    const hex = bg.replace('#', '');
    if (hex.length !== 6) return '#111827';
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.6 ? '#111827' : '#ffffff';
  }

  private resolveGenreName(input?: string | string[] | Record<string, any> | null): string | null {
    if (!input) return null;

    const values: any[] = [];
    if (typeof input === 'string') {
      values.push(input);
    } else if (Array.isArray(input)) {
      values.push(...input);
    } else {
      values.push((input as Record<string, any>)['category']);
      values.push((input as Record<string, any>)['genre']);
      values.push((input as Record<string, any>)['genres']);
      const metadata = (input as Record<string, any>)['metadata'];
      if (metadata) {
        values.push(metadata.categories, metadata['categories']);
      }
    }

    for (const value of values) {
      if (Array.isArray(value)) {
        for (const item of value) {
          const text = this.normalizeGenreText(item);
          if (text) return text;
        }
      } else {
        const text = this.normalizeGenreText(value);
        if (text) return text;
      }
    }

    return null;
  }

  private normalizeGenreText(value: any): string | null {
    if (value == null) return null;
    const text = String(value).trim();
    if (!text) return null;
    return text.replace(/\s+/g, ' ');
  }

  formatDate(dateStr: string | undefined): string {
    if (!dateStr) return '';
    const d = this.parseUtc(dateStr);
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  formatFileSize(bytes: number): string {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return (bytes / Math.pow(k, i)).toFixed(2) + ' ' + sizes[i];
  }

  /**
   * Parse recording filename to extract channel, show, and timestamp
   * Format: {channelName}_{showTitle}_{timestamp}.mp4
   */
  parseRecordingFilename(fileName: string): { channel: string, show: string, timestamp: string } | null {
    if (!fileName) return null;

    // Remove file extension
    const nameWithoutExt = fileName.replace(/\.(mp4|ts|webm)$/i, '');

    // Split by underscore - last part is timestamp, second-to-last is show, rest is channel
    const parts = nameWithoutExt.split('_');
    if (parts.length < 3) return null;

    // Last part is timestamp (format: 20260205T020000Z)
    const timestamp = parts[parts.length - 1];

    // Second to last part is the start of show title
    // But show title might contain underscores that were kept, so we need to find where it starts
    // Look for the timestamp pattern to determine split point
    const timestampPattern = /^\d{8}T\d{6}Z$/;

    // Find where timestamp starts (last segment matching pattern)
    let timestampIndex = parts.length - 1;
    if (!timestampPattern.test(parts[timestampIndex])) {
      // If last part isn't a timestamp, we can't parse reliably
      return null;
    }

    // Everything before the timestamp could be channel_show or just show
    // We need to find the split. Common pattern: look for capital letter after underscore
    // or assume channel is first part, show is everything between first and timestamp

    // Simple approach: channel is first part, show is everything from part[1] to timestamp
    const channel = parts[0];
    const show = parts.slice(1, timestampIndex).join(' ');

    return { channel, show, timestamp };
  }

  /**
   * Get display name for recording (parsed from filename if needed)
   */
  getRecordingShowTitle(rec: any): string {
    if (rec.showTitle) return rec.showTitle;

    if (rec.fileName) {
      const parsed = this.parseRecordingFilename(rec.fileName);
      if (parsed) return parsed.show;
    }

    return rec.fileName || 'Recording #' + (rec.id || '');
  }

  /**
   * Get channel name for recording (parsed from filename if needed)
   */
  getRecordingChannelName(rec: any): string {
    if (rec.channelName) return rec.channelName;

    if (rec.fileName) {
      const parsed = this.parseRecordingFilename(rec.fileName);
      if (parsed && parsed.channel) return parsed.channel;
    }

    return '';
  }

  /**
   * Get timestamp from recording filename and format it
   */
  getRecordingTimestamp(rec: any): string {
    if (!rec.fileName) return '';

    const parsed = this.parseRecordingFilename(rec.fileName);
    if (!parsed || !parsed.timestamp) return '';

    // Parse timestamp: 20260205T020000Z -> ISO format
    const timestamp = parsed.timestamp;
    const match = timestamp.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
    if (!match) return '';

    const [, year, month, day, hour, minute, second] = match;
    const isoString = `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
    const date = new Date(isoString);

    return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
}

class YoutubeService {
  resolveEmbedUrl(url: string, privacy: boolean, apiKey?: string) { return Promise.resolve(''); }
}
