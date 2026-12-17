import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  AfterViewInit,
  OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { convertFileSrc } from '@tauri-apps/api/core';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';

import {
  HdSubchannel,
  NativeMediaService,
  OtaRadioScanStatus,
  OtaRadioStation,
} from '../../services/native-media.service';
import Hls from 'hls.js';
import { bustPlaylistCache } from '../../services/hls-playlist-cache.util';
import { LiveSessionLeaseService } from '../../services/live-session-lease.service';
import { RadioService } from '../../services/radio.service';
import { callsignQuery, pickBestLogoMatch } from '../../services/ota-station-logo.util';
import { WikimediaService } from '../../services/wikimedia.service';
import { firstValueFrom } from 'rxjs';
import { anchorHlsFragments } from '../../services/hls-fragment-anchor.util';
import {
  CaptionCue,
  parseVttCues,
} from '../../services/radio-captions.util';
import { ProfileService } from '../../services/profile.service';
import { RadioPlayerService } from '../../services/radio-player.service';

/**
 * Wikimedia logo fallbacks attempted per station refresh. Commons throttles
 * anonymous clients hard (HTTP 429 with minutes-long Retry-After), so a
 * 20-station scan resolves a few per pass and the rest wait for the next
 * refresh instead of earning the whole client a cool-off.
 */
const WIKIMEDIA_LOGO_BUDGET = 2;

/**
 * One rendered OTA radio row: a scanned station (which IS HD1 when the
 * carrier is HD, with the player's analog fallback) or one of its HD
 * subchannels (HD2+, discovered by the scan's nrsc5 probe).
 */
export interface OtaRadioRow {
  station: OtaRadioStation;
  /** HD program of this row: null on the station row itself, else 1..3. */
  program: number | null;
  /** Identity used for favorites + the current-row checks: "94500"/
   *  "94500#2". Station keys stay bare so pre-subchannel favorites keep
   *  resolving to the station row. */
  key: string;
  /** Display label — the station name, or "NAME HD2 (Rock)". */
  label: string;
}

/**
 * Over-the-air FM radio via the shell's RTL-SDR dongle (Nooelec NESDR and
 * friends) — the radio twin of the broadcast-TV tuner workflow:
 *
 *   scan   — rtl_power sweeps the US FM band; each peak is probed with
 *            redsea for its RDS Program Service name, then saved to the
 *            shell's SQLite store (progress is polled, scans cancelable)
 *   listen — rtl_fm demodulates the carrier, the shell remuxes it to a
 *            live HLS playlist, this component plays it through hls.js
 *   record — the shell captures natively (continues if the window closes)
 *            into the recordings library, kind 'radio'
 *
 * Browser shells (no Tauri bridge) render nothing — OTA needs the dongle.
 */
@Component({
  selector: 'app-ota-radio',
  standalone: true,
  imports: [RouterLink, ProxiedArtworkDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (otaAvailable && (admin() || lineupMode() || browse())) {
    <section class="ota-radio" aria-label="Over-the-air FM radio">
      <div class="ota-radio__head">
        <div>
          <h2 class="ota-radio__title">@if (lineupMode() && !admin()) {Over-the-air favorites} @else {Over-the-air FM}</h2>
          <p class="ota-radio__sub">
            @if (lineupMode() && !admin()) {
              Your starred local broadcasts — tune and record without the internet.
              Scan for more in <a routerLink="/about" [queryParams]="{ tab: 'tuners' }">Tuner Admin</a>.
            } @else {
              Local broadcast stations received by the NESDR dongle — scan, tune,
              and record without the internet. Star stations with ☆ to pin them
              to the Radio page's ★ My Lineup.
            }
          </p>
        </div>
        <div class="ota-radio__actions">
          @if (showScan()) {
            @if (scanActive()) {
              <button type="button" class="rb-ctrl-btn" (click)="cancelScan()">Stop scan</button>
            } @else {
              <button type="button" class="rb-ctrl-btn" (click)="startScan()">Scan FM band</button>
            }
          }
        </div>
      </div>

      @if (scanActive()) {
        <div class="ota-radio__progress" role="status">
          <div class="ota-radio__progress-bar">
            <div class="ota-radio__progress-fill" [style.width.%]="progressPct()"></div>
          </div>
          <span class="ota-radio__progress-text">{{ progressText() }}</span>
        </div>
      } @else if (scanError()) {
        <p class="ota-radio__error">{{ scanError() }}</p>
      } @else if (scanNotice(); as note) {
        <p class="ota-radio__cleanup" role="status">{{ note }}</p>
      } @else if (cleanupNotice(); as notice) {
        <p class="ota-radio__cleanup" role="status">{{ notice }}</p>
      }
      @if (recoveryLog(); as log) {
        <p class="ota-radio__recovery" role="status">stream recovery: {{ log }}</p>
      }

      <!-- The now-playing dial (station name, album art, song/artist links,
           HD subchannel row) lives in the Radio page's SHARED player bar
           (radio-browser.component) — both sources render through it. -->

      @if (visibleRows().length > 0 && tiles()) {
        <div class="ota-tiles">
          @for (row of visibleRows(); track row.key) {
            <article class="ota-tile" [class.ota-tile--playing]="isRowCurrent(row, 'live')" [class.ota-tile--recording]="isRowCurrent(row, 'record')">
              <div class="ota-tile__art" [style.background]="rowTileGradient(row)" (click)="toggleLive(row)"
                role="button" tabindex="0" (keydown.enter)="toggleLive(row)"
                [attr.aria-label]="(isRowCurrent(row, 'live') ? 'Stop ' : 'Listen to ') + row.label">
                @if (rowLogoUrl(row); as logo) {
                  <img class="ota-tile__img" [proxiedArtwork]="logo" [alt]="row.label + ' logo'"
                    [attr.title]="rowLogoTip(row)" loading="lazy" />
                } @else {
                  <span class="ota-tile__initial">{{ rowTileInitial(row) }}</span>
                }
                @if (isOtaFavorite(row)) { <span class="ota-tile__fav">★</span> }
                @if (isRowCurrent(row, 'live')) { <span class="ota-tile__live">LIVE</span> }
              </div>
              <div class="ota-tile__body">
                <h3 class="ota-tile__name" [title]="row.label">{{ row.label }}</h3>
                <p class="ota-tile__sub">FM {{ rowFreqLabel(row) }} MHz</p>
                <div class="ota-tile__meta">
                  <span class="ota-tile__chip">OTA</span>
                  @if (row.station.hd) {
                    <span class="ota-tile__chip ota-tile__chip--hd" title="HD Radio digital signal">
                      {{ row.program === null ? 'HD' : 'HD' + (row.program + 1) }}
                    </span>
                  }
                  <span class="ota-radio__signal" [attr.title]="'Signal quality ' + row.station.signalScore">
                    <span class="ota-radio__signal-fill" [style.width.%]="row.station.signalScore"></span>
                  </span>
                </div>
                <div class="ota-tile__actions">
                  <button type="button" class="ota-tile__play" (click)="toggleLive(row)">
                    {{ isRowCurrent(row, 'live') ? '◼ Stop' : '▶ Play' }}
                  </button>
                  @if (isRowCurrent(row, 'record')) {
                    <button type="button" class="ota-tile__btn active" (click)="stopRecording()" title="Stop recording">⏺</button>
                  } @else {
                    <button type="button" class="ota-tile__btn" (click)="startRecording(row)"
                      [disabled]="isRowCurrent(row, 'live')"
                      [title]="isRowCurrent(row, 'live') ? 'Stop listening first' : 'Record this station'">⏺</button>
                  }
                  <button type="button" class="ota-tile__btn" [class.starred]="isOtaFavorite(row)"
                    (click)="toggleFavorite(row, $event)"
                    [attr.aria-label]="isOtaFavorite(row) ? 'Remove ' + row.label + ' from My Lineup' : 'Add ' + row.label + ' to My Lineup'"
                    [title]="isOtaFavorite(row) ? 'In My Lineup' : 'Add to My Lineup'">{{ isOtaFavorite(row) ? '★' : '☆' }}</button>
                </div>
              </div>
            </article>
          }
        </div>
      } @else if (visibleRows().length > 0) {
        <ul class="ota-radio__list">
          @for (row of visibleRows(); track row.key) {
            <li
              class="ota-radio__station"
              [class.ota-radio__station--sub]="row.program !== null"
              [class.playing]="isRowCurrent(row, 'live')"
              [class.recording]="isRowCurrent(row, 'record')"
            >
              <button
                type="button"
                class="ota-radio__tune"
                (click)="toggleLive(row)"
                [attr.aria-label]="
                  isRowCurrent(row, 'live')
                    ? 'Stop ' + row.label
                    : 'Listen to ' + row.label
                "
              >
                @if (rowLogoUrl(row); as logo) {
                  <img [proxiedArtwork]="logo" alt="" [attr.title]="rowLogoTip(row)" loading="lazy"
                    style="width:28px;height:28px;border-radius:8px;object-fit:contain;background:#fff;flex:0 0 auto;" />
                }
                <span class="ota-radio__freq">{{ rowFreqLabel(row) }}</span>
                <span class="ota-radio__name">{{ row.label }}</span>
                @if (row.station.hd) {
                  <span class="ota-radio__hd-badge" [title]="row.program === null
                    ? 'HD Radio digital signal — tunes HD1 with song metadata'
                    : 'HD Radio subchannel HD' + (row.program + 1)">
                    {{ row.program === null ? 'HD' : 'HD' + (row.program + 1) }}
                  </span>
                }
              </button>
              <span class="ota-radio__signal" [attr.title]="'Signal quality ' + row.station.signalScore">
                <span class="ota-radio__signal-fill" [style.width.%]="row.station.signalScore"></span>
              </span>
              @if (isRowCurrent(row, 'record')) {
                <button type="button" class="rb-ctrl-btn active" (click)="stopRecording()">
                  ⏺ Stop
                </button>
              } @else {
                <button
                  type="button"
                  class="rb-ctrl-btn"
                  (click)="startRecording(row)"
                  [disabled]="isRowCurrent(row, 'live')"
                  [title]="isRowCurrent(row, 'live') ? 'Stop listening first' : 'Record this station'"
                >
                  Record
                </button>
              }
              <button
                type="button"
                class="ota-radio__icon-btn"
                [class.starred]="isOtaFavorite(row)"
                (click)="toggleFavorite(row, $event)"
                [attr.aria-label]="isOtaFavorite(row) ? 'Remove ' + row.label + ' from My Lineup' : 'Add ' + row.label + ' to My Lineup'"
                [title]="isOtaFavorite(row) ? 'In My Lineup' : 'Add to My Lineup'"
              >{{ isOtaFavorite(row) ? '★' : '☆' }}</button>
              @if (row.program === null) {
                <button
                  type="button"
                  class="ota-radio__icon-btn"
                  (click)="beginRename(row.station)"
                  aria-label="Rename station"
                >✎</button>
                <button
                  type="button"
                  class="ota-radio__icon-btn"
                  (click)="remove(row.station)"
                  aria-label="Remove station"
                >✕</button>
              }
            </li>
            @if (renameFreqReadonly() === row.station.frequencyKhz) {
              <li class="ota-radio__rename-row">
                <input
                  #renameInput
                  class="ota-radio__rename-input"
                  [value]="row.station.name ?? ''"
                  (keydown.enter)="commitRename(renameInput.value)"
                  (keydown.escape)="cancelRename()"
                  placeholder="Station name"
                  aria-label="New station name"
                />
                <!-- Caption language for this station's speech-to-text:
                     whisper translates any language ENGLISHWARD, so a
                     bilingual band (Univision next to NPR) can per-station
                     pick what its captions read like. -->
                <select class="ota-radio__lang-select"
                  #langSelect
                  aria-label="Caption language"
                  [value]="row.station.lang ?? 'en'"
                  (change)="commitLang(row.station, $any($event.target).value)">
                  <option value="en">Captions: default (English)</option>
                  <option value="translate">Captions: translate → English</option>
                  <option value="auto">Captions: as spoken (auto)</option>
                  <option value="es">Captions: español (as spoken)</option>
                  <option value="fr">Captions: français (as spoken)</option>
                </select>
                <button type="button" class="rb-ctrl-btn" (click)="commitRename(renameInput.value)">
                  Save
                </button>
              </li>
            }
          }
        </ul>
      } @else if (!scanActive() && !scanError()) {
        <p class="ota-radio__empty">
          @if (lineupMode() && !admin()) {
            No favorites yet — star stations with ☆ in the Tuner Admin
            (About → Tuners) and they appear here.
          } @else {
            No stations saved yet — run a scan to find what's broadcasting nearby.
          }
        </p>
      }

      <audio #otaPlayer style="display:none"></audio>
    </section>
    }
  `,
  styles: [
    `
      .ota-radio { margin: 0 0 2rem; }
      .ota-radio__head {
        display: flex; align-items: flex-end; justify-content: space-between;
        gap: 1rem; flex-wrap: wrap; margin-bottom: 0.75rem;
      }
      .ota-radio__title { margin: 0; font-size: 1.15rem; }
      .ota-radio__sub { margin: 0.2rem 0 0; opacity: 0.7; font-size: 0.85rem; max-width: 46ch; }
      .ota-radio__actions { display: flex; gap: 0.5rem; }
      .ota-radio__progress { display: flex; align-items: center; gap: 0.75rem; margin: 0.4rem 0 0.9rem; }
      .ota-radio__progress-bar {
        flex: 1; max-width: 340px; height: 6px; border-radius: 3px;
        background: rgba(128, 128, 128, 0.25); overflow: hidden;
      }
      .ota-radio__progress-fill { height: 100%; background: #4caf50; transition: width 0.4s; }
      .ota-radio__progress-text { font-size: 0.8rem; opacity: 0.75; white-space: nowrap; }
      .ota-radio__error { color: #e53935; font-size: 0.85rem; }
      .ota-radio__cleanup { color: #4caf50; font-size: 0.85rem; opacity: 0.9; }
      .ota-radio__recovery { color: #ff9800; font-size: 0.8rem; opacity: 0.85; }
      .ota-radio__hd-badge {
        flex: none; font-size: 0.65rem; font-weight: 700; line-height: 1;
        border: 1px solid #4caf50; color: #4caf50; border-radius: 4px;
        padding: 0.1rem 0.25rem;
      }
      .ota-radio__list { list-style: none; margin: 0; padding: 0; }
      .ota-radio__station {
        display: flex; align-items: center; gap: 0.75rem;
        padding: 0.45rem 0.6rem; border-radius: 8px;
      }
      /* HD subchannels sit under their carrier: indented, dimmer frequency. */
      .ota-radio__station--sub { padding-left: 1.9rem; }
      .ota-radio__station--sub .ota-radio__freq { opacity: 0.6; }
      .ota-radio__station:nth-child(4n + 1) { background: rgba(128, 128, 128, 0.07); }
      .ota-radio__station.playing { outline: 1px solid #4caf50; }
      .ota-radio__station.recording { outline: 1px solid #e53935; }
      .ota-radio__tune {
        display: flex; align-items: baseline; gap: 0.6rem;
        background: none; border: none; cursor: pointer; padding: 0.2rem 0;
        color: inherit; text-align: left; flex: 1; min-width: 0;
      }
      .ota-radio__freq { font-variant-numeric: tabular-nums; font-weight: 700; min-width: 4.2rem; }
      .ota-radio__name { opacity: 0.85; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ota-radio__signal {
        width: 64px; height: 5px; border-radius: 3px;
        background: rgba(128, 128, 128, 0.25); overflow: hidden; flex: none;
      }
      .ota-radio__signal-fill { display: block; height: 100%; background: #4caf50; }
      .ota-radio__icon-btn {
        background: none; border: none; cursor: pointer; opacity: 0.55;
        color: inherit; font-size: 0.85rem; padding: 0.15rem 0.3rem;
      }
      .ota-radio__icon-btn:hover { opacity: 1; }
      .ota-radio__rename-row { display: flex; gap: 0.5rem; padding: 0.3rem 0.6rem 0.6rem; }
      .ota-radio__lang-select {
        font: inherit; font-size: 0.8rem; padding: 0.25rem 0.35rem;
        border-radius: 6px; border: 1px solid rgba(128,128,128,0.35);
        background: rgba(0,0,0,0.25); color: inherit; max-width: 220px;
      }
      .ota-radio__rename-input {
        flex: 1; max-width: 22rem; padding: 0.3rem 0.55rem; border-radius: 6px;
        border: 1px solid rgba(128, 128, 128, 0.4); background: transparent; color: inherit;
      }
      .ota-radio__empty { opacity: 0.65; font-size: 0.88rem; }
      .ota-radio__icon-btn.starred { color: #ffc107; }
      .ota-radio__sub a { color: #90caf9; }
      .ota-tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 1rem; }
      .ota-tile {
        background: var(--rb-surface, #1c1c24); border: 1px solid var(--rb-border, rgba(128,128,128,0.3));
        border-radius: var(--rb-radius, 14px); overflow: hidden; display: flex; flex-direction: column;
        transition: transform 0.2s, box-shadow 0.2s, border-color 0.2s;
      }
      .ota-tile:hover { transform: translateY(-3px); box-shadow: var(--rb-shadow, 0 8px 24px rgba(0,0,0,0.35)); }
      .ota-tile--playing { border-color: var(--rb-accent, #ff7a18); box-shadow: 0 0 0 2px rgba(255,122,24,0.22); }
      .ota-tile--recording { border-color: #e53935; }
      .ota-tile__art {
        position: relative; aspect-ratio: 1/1; display: flex; align-items: center;
        justify-content: center; cursor: pointer; overflow: hidden;
      }
      .ota-tile__img { width: 100%; height: 100%; object-fit: contain; padding: 1rem; transition: transform 0.3s; }
      .ota-tile__art:hover .ota-tile__img { transform: scale(1.06); }
      .ota-tile__initial { font-size: 3rem; font-weight: 800; color: rgba(255,255,255,0.9); text-shadow: 0 2px 8px rgba(0,0,0,0.3); user-select: none; }
      .ota-tile__fav { position: absolute; top: 0.55rem; right: 0.65rem; color: #eab308; font-size: 1.2rem; text-shadow: 0 1px 4px rgba(0,0,0,0.5); }
      .ota-tile__live {
        position: absolute; top: 0.65rem; left: 0.65rem; background: var(--rb-accent, #ff7a18); color: #fff;
        font-size: 0.68rem; font-weight: 700; padding: 0.15rem 0.5rem; border-radius: 4px; letter-spacing: 0.05em;
      }
      .ota-tile__body { padding: 0.95rem; display: flex; flex-direction: column; gap: 0.45rem; flex: 1; min-width: 0; }
      .ota-tile__name {
        margin: 0; font-size: 0.96rem; font-weight: 700; line-height: 1.35;
        display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
      }
      .ota-tile__sub { margin: 0; font-size: 0.78rem; font-weight: 500; opacity: 0.75; }
      .ota-tile__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; }
      .ota-tile__chip {
        font-size: 0.72rem; padding: 0.18rem 0.5rem; border-radius: 999px; font-weight: 600;
        border: 1px solid var(--rb-border, rgba(128,128,128,0.3)); opacity: 0.8;
      }
      .ota-tile__chip--hd { border-color: #6bbf73; color: #6bbf73; }
      .ota-tile__actions { display: flex; gap: 0.5rem; margin-top: auto; padding-top: 0.4rem; }
      .ota-tile__play {
        flex: 1; background: var(--rb-accent, #ff7a18); color: #fff; border: none; border-radius: 8px;
        padding: 0.45rem 0.75rem; font-size: 0.85rem; font-weight: 600; cursor: pointer;
      }
      .ota-tile__btn {
        background: var(--rb-surface2, rgba(128,128,128,0.12)); border: 1px solid var(--rb-border, rgba(128,128,128,0.3));
        border-radius: 8px; color: inherit; font-size: 1.05rem; width: 36px; height: 36px; cursor: pointer;
      }
      .ota-tile__btn:disabled { opacity: 0.4; cursor: not-allowed; }
      .ota-tile__btn.active { color: #e53935; border-color: #e53935; }
      .ota-tile__btn.starred { color: #eab308; border-color: #eab308; }
      .ota-radio__pager { display: flex; align-items: center; gap: 0.5rem; justify-content: center; padding: 0.4rem 0; }
      .ota-radio__pager-info { opacity: 0.65; font-size: 0.8rem; }
    `,
  ],
})
export class OtaRadioComponent implements AfterViewInit, OnDestroy {
  @ViewChild('otaPlayer') private playerRef?: ElementRef<HTMLAudioElement>;

  private readonly nativeMedia = inject(NativeMediaService);
  private readonly radioService = inject(RadioService);
  /** Last-resort station logos (licence-checked Wikipedia/Commons files). */
  private readonly wikimedia = inject(WikimediaService);
  /** Remaining Wikimedia logo lookups for the current refresh pass. */
  private wikimediaLogoBudget = WIKIMEDIA_LOGO_BUDGET;
  /** Favorites are scoped to the active user profile (server store). */
  private readonly profiles = inject(ProfileService);
  /** The Radio page's shared now-playing bar — this tuner is one of its sources. */
  readonly radioPlayer = inject(RadioPlayerService);
  /**
   * Keep-alive for the tuner session: it holds the SDR dongle, and a kiosk
   * whose page went away (a closed tab, a reload, a crash) runs no teardown,
   * so without a lease the dongle stayed claimed until the next restart — no
   * other listen and no scheduled capture could tune.
   */
  private readonly liveLease = inject(LiveSessionLeaseService);

  /**
   * Admin surface (About → Tuner Admin): scanning, the full station list
   * and playback. Default false → the Radio page shows the tuner only when
   * it has favorites (the lineup card); the About tab shows everything.
   */
  readonly admin = input(false, { transform: (v: unknown) => v === '' || v === true });
  /** Favorites-only card (Radio page My Lineup): hide scan + non-starred. */
  readonly lineupMode = input(false, { transform: (v: unknown) => v === '' || v === true });
  /** Radio page "OTA" tab: every scanned station, starrable into My Lineup. */
  readonly browse = input(false, { transform: (v: unknown) => v === '' || v === true });
  /** Render stations as artwork tiles (like internet radio) instead of rows. */
  readonly tiles = input(false, { transform: (v: unknown) => v === '' || v === true });

  private readonly stationsSignal = signal<OtaRadioStation[]>([]);
  /** HD subchannels (HD2+) by carrier frequency, from the scan's probe. */
  private readonly subchannelsSignal = signal<Map<number, HdSubchannel[]>>(new Map());
  private readonly scanStatus = signal<OtaRadioScanStatus | null>(null);
  private readonly scanErrorSignal = signal<string | null>(null);
  /** How many stray rtl processes the last scan reaped (null = none). */
  private readonly reapedSignal = signal<number | null>(null);
  private readonly renameFreq = signal<number | null>(null);
  // protected (not private): the inline template gates the ST strip on it.
  protected readonly liveSessionId = signal<string | null>(null);
  private readonly recordSessionId = signal<string | null>(null);
  private readonly liveFreqKhz = signal<number | null>(null);
  private readonly recordFreqKhz = signal<number | null>(null);
  /** HD mode of the live session (null = analog session). */
  private readonly hdSession = signal<boolean>(false);
  /** HD program of the live session (0 = HD1 … 3 = HD4). */
  private readonly hdProgSignal = signal(0);
  /** HD program the LIVE session decodes (null = analog session). */
  private readonly liveProgramSignal = signal<number | null>(null);
  /** HD program the RECORD session decodes (null = analog capture). */
  private readonly recordProgramSignal = signal<number | null>(null);
  /** Row label of the live session ("BIG 94.5 HD2"), for the shared bar. */
  private readonly liveLabelSignal = signal<string | null>(null);
  /** HD Radio metadata from radio://meta events (cleared per session). */
  private readonly hdSong = signal('');
  private readonly hdArtist = signal('');
  /** SIS station name + album-art path from radio://meta (cleared per session).
   *  Parity with tune-radio-serve.sh: live SIS name + the newest AAS LOT image. */
  private readonly hdSisName = signal('');
  private readonly hdArtPath = signal('');
  /** Whisper ST captions of the live session — rolling strip window. Radio
   *  carries no broadcast CC, so this is always machine-made speech-to-text. */
  private readonly sttCuesSignal = signal<CaptionCue[]>([]);
  private sttPollTimer: ReturnType<typeof setInterval> | null = null;
  private sttPollToken = 0;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private playlistPollTimer: ReturnType<typeof setInterval> | null = null;
  private hls: import('hls.js').default | null = null;
  /** Consecutive fatal hls.js errors since the last healthy fragment. */
  private recoverAttempts = 0;
  /** Recent recovery actions (edge seeks, reloads) for on-screen diagnosis. */
  private readonly recoveryEventsSignal = signal<string[]>([]);
  private recoveryEvents: string[] = [];
  private endedHandler: (() => void) | null = null;
  /** Playlist URL of the active live session (for player rebuilds). */
  private liveUrl: string | null = null;
  /** Watchdog: kicks the stream when the clock stops but no error fires. */
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogStallCount = 0;
  private watchdogLastT = 0;
  /** High-water mark of the buffered end across rebuilds. */
  private maxBufferedEnd = 0;
  /** Rebuilds that produced no new content (frozen playlist signature). */
  private rebuildsWithoutProgress = 0;
  /** Rate-limit: rebuilds no faster than one per 3 s (UI stays responsive). */
  private lastRebuildAt = 0;
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;

  readonly stations = this.stationsSignal.asReadonly();
  /** OTA needs the desktop shell's dongle bridge — renders nothing in browsers. */
  readonly otaAvailable = this.nativeMedia.available;
  /** Starred OTA rows by key (native store, kind "radio_ota"): "94500" for
   *  the station row, "94500#2" for its HD2 subchannel. */
  private readonly otaFavoriteFreqsSignal = signal<Set<string>>(new Set());
  readonly otaFavoriteFreqs = this.otaFavoriteFreqsSignal.asReadonly();

  /**
   * Every row: each station followed by its HD subchannels (HD2, HD3, …).
   * The station row IS HD1 — it tunes the digital HD1 when the carrier is
   * HD (with the player's analog fallback) and the analog demod otherwise.
   */
  readonly rows = computed<OtaRadioRow[]>(() => {
    const subs = this.subchannelsSignal();
    const out: OtaRadioRow[] = [];
    for (const station of this.stationsSignal()) {
      const stationRow: OtaRadioRow = {
        station,
        program: null,
        key: String(station.frequencyKhz),
        label: this.displayName(station),
      };
      out.push(stationRow);
      for (const sub of subs.get(station.frequencyKhz) ?? []) {
        out.push({
          station,
          program: sub.program,
          key: `${station.frequencyKhz}#${sub.program}`,
          // The mux only reports the subchannel's program type, so the label
          // is "BIG 94.5 HD2 (Rock)" — a real brand appears only if the
          // station renames it.
          label: `${stationRow.label} HD${sub.program + 1}${
            sub.format ? ` (${sub.format})` : ''
          }`,
        });
      }
    }
    return out;
  });

  /** List rows: full list in admin mode, starred rows only in lineup mode. */
  readonly visibleRows = computed(() => {
    if (this.admin() || !this.lineupMode()) {
      return this.rows();
    }
    const favs = this.otaFavoriteFreqsSignal();
    return this.rows().filter((r) => favs.has(r.key));
  });
  /** Scan controls belong to the admin surface (About → Tuner Admin). */
  readonly showScan = computed(() => this.admin() || !this.lineupMode());
  readonly scanActive = computed(
    () => this.scanStatus()?.phase === 'sweeping' || this.scanStatus()?.phase === 'naming',
  );
  readonly scanError = this.scanErrorSignal.asReadonly();

  /** The job's own explanation of a finished scan that needs one — a band
   *  with no carrier above the floor (with the best signal it saw) or a
   *  cancel. Without it a zero-station scan just went quiet. */
  readonly scanNotice = computed(() => this.scanStatus()?.notice ?? null);
  /** Last recovery actions, newest last — visible proof of self-healing. */
  readonly recoveryLog = computed(() => {
    const events = this.recoveryEventsSignal();
    return events.length ? events.slice(-3).join(' · ') : null;
  });
  /** Inline notice: the scan cleared N stale rtl process(es) off the dongle. */
  readonly cleanupNotice = computed(() => {
    const reaped = this.reapedSignal();
    if (reaped === null || reaped === 0) {
      return null;
    }
    return `Cleared ${reaped} stale tuner process${reaped === 1 ? '' : 'es'} that were holding the dongle.`;
  });
  readonly renameFreqReadonly = this.renameFreq.asReadonly();
  // (the now-playing dial moved into the SHARED bar — the fan-in effect
  //  below keeps RadioPlayerService fed straight from these signals)
  readonly hdMetaSong = this.hdSong.asReadonly();
  readonly hdMetaArtist = this.hdArtist.asReadonly();
  readonly hdMetaSisName = this.hdSisName.asReadonly();
  /** Fetchable URL for the session's album art (asset:// in the shell,
   *  /__lan/asset/… on the LAN gateway via the shim's convertFileSrc). */
  readonly hdMetaArtUrl = computed(() =>
    this.hdArtPath() ? convertFileSrc(this.hdArtPath()) : '');
  readonly progressPct = computed(() => {
    const s = this.scanStatus();
    if (!s || s.total === 0) { return 0; }
    return Math.min(100, Math.round((s.done / s.total) * 100));
  });
  readonly progressText = computed(() => {
    const s = this.scanStatus();
    if (!s) { return ''; }
    if (s.phase === 'sweeping') {
      // The sweep is ONE rtl_power pass over the whole band, so its rows each
      // cover every frequency: seconds of the run's budget is the only honest
      // progress bar, and the carriers parsed out of the CSV as it grows show
      // the sweep is hearing the band (the bar used to sit at 0 for the full
      // 90 s, which read as a dead scan).
      const heard = s.found === 1 ? '1 carrier' : `${s.found} carriers`;
      return `Sweeping the FM band — ${s.done}/${s.total} s · ${heard} so far`;
    }
    if (s.phase === 'naming') {
      return `Identifying stations — ${s.done}/${s.total} probed, ${s.found} found`;
    }
    return '';
  });

  constructor() {
    void this.refreshStations();
    void this.refreshOtaFavorites();
    void this.refreshManualLogos();
    // A capture can end on its own (a dead signal finishes the ffmpeg
    // pipeline): when the native finish event names the current recording,
    // clear the state and keep the bar showing the live claim — nothing
    // else changes for the listener.
    effect(() => {
      const fin = this.nativeMedia.lastSessionFinished();
      const id = this.recordSessionId();
      if (fin && id && fin.sessionId === id) {
        this.recordSessionId.set(null);
        this.recordFreqKhz.set(null);
      }
    });
    // Switching profiles re-reads the starred set (each profile has its own).
    effect(() => {
      this.profiles.activeProfileId();
      void this.refreshOtaFavorites();
    });
    // HD Radio metadata (SIS name, PSD title/artist, album art) rides in as
    // events.
    void this.nativeMedia.onRadioMeta((meta) => {
      if (meta.sessionId !== this.liveSessionId()) {
        return;
      }
      if (meta.field === 'song') {
        this.hdSong.set(meta.value);
      } else if (meta.field === 'artist') {
        this.hdArtist.set(meta.value);
      } else if (meta.field === 'name') {
        this.hdSisName.set(meta.value);
      } else if (meta.field === 'art') {
        this.hdArtPath.set(meta.value);
      }
    });
    // Fan the dial state into the shared player bar (the ONLY now-playing
    // surface — OTA has no dial of its own anymore). update() is source-
    // scoped, so a late event can't patch an internet holder; all service
    // reads are untracked, so this effect can write the snapshot it derives.
    effect(() => {
      const khz = this.liveFreqKhz();
      if (khz === null) {
        return;
      }
      const st = this.stationsSignal().find((s) => s.frequencyKhz === khz);
      const mhz = (khz / 1000).toFixed(1);
      const hdOn = this.hdSession();
      const sis = this.hdSisName().trim();
      const art = this.hdMetaArtUrl();
      this.radioPlayer.update('ota', {
        name: sis || (st ? this.displayName(st) : mhz),
        subtitle: `FM ${mhz} MHz${hdOn ? ` · HD${this.hdProgSignal() + 1}` : ''} · live${
          this.recordFreqKhz() !== null ? ' · recording' : ''
        }`,
        song: this.hdSong().trim() || undefined,
        artist: this.hdArtist().trim() || undefined,
        artUrl: art
          || (st ? this.stationLogoUrl(st) : this.otaLogoByFreq().get(khz))
          || undefined,
        recording: this.recordFreqKhz() !== null,
        hd: st?.hd ? { available: true, program: this.hdProgSignal() } : undefined,
      });
    });
    // Volume: the bar's slider is the single control — mirror it onto the
    // live element (a plain DOM write, never a signal write: no loop).
    // Mute rides the same mirror.
    effect(() => {
      const v = this.radioPlayer.volume();
      const muted = this.radioPlayer.muted();
      const el = this.playerRef?.nativeElement;
      if (el) {
        el.volume = v;
        el.muted = muted;
      }
    });
  }

  ngAfterViewInit(): void {
    // Publish the live <audio> element so the shared bar can mount its
    // equalizer on the OTA source (refreshed after every recovery swap).
    this.publishAudioElement();
  }

  /** Publish (or re-publish after an element swap) the live audio element. */
  private publishAudioElement(): void {
    this.radioPlayer.otaAudioElement.set(this.playerRef?.nativeElement ?? null);
  }

  ngOnDestroy(): void {
    this.stopPolling();
    this.stopPlaylistPolling();
    this.destroyHls();
    const audio = this.playerRef?.nativeElement;
    audio?.pause();
    // The native sessions keep running by design (recording continues with
    // the window closed); live listening is torn down with the page.
    const live = this.liveSessionId();
    this.liveLease.release(live);
    if (live) {
      void this.nativeMedia.stop(live);
    }
    this.radioPlayer.release('ota');
    this.radioPlayer.otaAudioElement.set(null);
  }

  async startScan(): Promise<void> {
    this.scanErrorSignal.set(null);
    this.reapedSignal.set(null);
    // Fail fast on missing tuner userland (Windows/macOS, or a Linux box
    // without the rtl-sdr tools) — before any dongle probing.
    if (!(await this.nativeMedia.tunerHardware())) {
      this.scanErrorSignal.set(
        'OTA tuner hardware is not available in this build — the rtl-sdr tools (rtl_test/rtl_fm/rtl_power) are not installed.',
      );
      return;
    }
    // Fail fast when the outcome is already decided: a busy dongle fails
    // the sweep 100% of the time, and "absent" just means a missing
    // dongle/perms — no point burning the 90 s sweep budget to learn that.
    // "unknown" (rtl_test missing or inconclusive) never blocks: the sweep
    // decides.
    const dongleBlocked = await this.dongleBlockReason();
    if (dongleBlocked) {
      this.scanErrorSignal.set(dongleBlocked);
      return;
    }
    const result = await this.nativeMedia.runRadioOtaScan();
    if (!result?.started) {
      this.scanErrorSignal.set(
        result?.busy ? 'A scan is already running.' : 'Could not start the scan (is the dongle attached?).',
      );
      return;
    }
    this.startPolling();
  }

  async cancelScan(): Promise<void> {
    await this.nativeMedia.cancelRadioOtaScan();
  }

  async toggleLive(row: OtaRadioRow): Promise<void> {
    const st = row.station;
    const audio = this.playerRef?.nativeElement;
    if (!audio) { return; }
    // Toggle OFF (this very row) tears down synchronously: stopping a
    // running session never needs the hardware gate below, and the
    // player-bar release stays same-tick.
    if (this.isRowCurrent(row, 'live')) {
      this.teardownLive();
      return;
    }
    // Same gate as the scan, but only for NEW sessions: no tuner userland,
    // no live session — say so instead of surfacing a raw spawn failure.
    if (!(await this.nativeMedia.tunerHardware())) {
      this.scanErrorSignal.set(
        'OTA tuner hardware is not available in this build — the rtl-sdr tools (rtl_test/rtl_fm/rtl_power) are not installed.',
      );
      return;
    }
    const dongleBlocked = await this.dongleBlockReason();
    if (dongleBlocked) {
      this.scanErrorSignal.set(dongleBlocked);
      return;
    }
    this.teardownLive();
    // HD-capable stations tune digitally (44.1 kHz stereo + metadata);
    // the session records which mode it is so the dial/subchannel row match.
    const useHd = st.hd && !this.hdAnalogOnly().has(st.frequencyKhz);
    const program = this.rowProgram(row);
    this.hdSession.set(useHd);
    this.hdProgSignal.set(program);
    let sessionId: string | null;
    try {
      sessionId = useHd
        ? await this.nativeMedia.startRadioOtaHdLive({
            frequencyKhz: st.frequencyKhz,
            program,
            name: row.label,
            lang: st.lang,
          })
        : await this.nativeMedia.startRadioOtaLive({
            frequencyKhz: st.frequencyKhz,
            name: st.name?.trim() || row.label,
            lang: st.lang,
          });
    } catch (err) {
      // Weak sidebands: an HD attempt that finds no digital signal falls
      // back to the proven analog demod once per station (user can pin
      // analog from the dial's HD row by toggling back). No infinite retry.
      if (useHd) {
        this.hdAnalogOnlySignal.update((s) => new Set(s).add(st.frequencyKhz));
        try {
          sessionId = await this.nativeMedia.startRadioOtaLive({
            frequencyKhz: st.frequencyKhz,
            name: st.name?.trim() || this.displayName(st),
            lang: st.lang,
          });
        } catch {
          this.scanErrorSignal.set(err instanceof Error ? err.message : String(err));
          return;
        }
      } else {
        this.scanErrorSignal.set(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    if (!sessionId) {
      // The service swallows invoke rejections into null but records the
      // reason — show it ("no audio from FM 94.5 — nothing broadcasting
      // there (or the dongle is busy)", invalid args, …) instead of a
      // generic guess.
      const detail = this.nativeMedia.lastInvokeError()?.trim();
      this.scanErrorSignal.set(
        detail ? `Could not start the tuner: ${detail}` : 'Could not start the tuner (is the dongle busy?).',
      );
      return;
    }
    this.liveSessionId.set(sessionId);
    this.liveLease.hold(sessionId);
    this.liveFreqKhz.set(st.frequencyKhz);
    // Win/failure of the HD attempt decides which row lights up: the analog
    // fallback above leaves the station row current regardless of program.
    this.liveProgramSignal.set(
      this.hdSession() && !this.hdAnalogOnly().has(st.frequencyKhz) ? program : null,
    );
    this.liveLabelSignal.set(this.liveProgramSignal() === null ? this.displayName(st) : row.label);
    this.startSttPoll(sessionId);
    this.hdSong.set('');
    this.hdArtist.set('');
    this.hdSisName.set('');
    this.hdArtPath.set('');
    // One player page-wide: claiming stops the internet source if it holds
    // the bar (the metadata effect keeps name/song/art in sync from here).
    this.claimPlayer();
    // The playlist exists only after the first audio segment; poll briefly.
    this.stopPlaylistPolling();
    let attempts = 0;
    this.playlistPollTimer = setInterval(async () => {
      attempts++;
      const url = await this.nativeMedia.radioOtaLivePlaylistUrl(sessionId);
      if (url) {
        this.stopPlaylistPolling();
        this.attachHls(audio, url);
        void audio.play().catch(() => { /* autoplay guard: user gesture exists */ });
      } else if (attempts > 40) {
        this.stopPlaylistPolling();
        this.scanErrorSignal.set('Tuner started but produced no audio — try again.');
        this.teardownLive();
      }
    }, 500);
  }

  async startRecording(row: OtaRadioRow, nameOverride?: string): Promise<void> {
    const st = row.station;
    if (this.recordSessionId() !== null) { return; }
    const dongleBlocked = await this.dongleBlockReason();
    if (dongleBlocked) {
      this.scanErrorSignal.set(dongleBlocked);
      return;
    }
    try {
      // HD stations capture digitally (44.1 kHz stereo + the clicked
      // subchannel); analog stations keep the rtl_fm capture.
      const useHd = st.hd && !this.hdAnalogOnly().has(st.frequencyKhz);
      const program = this.rowProgram(row);
      // Song-named captures (the bar's ⏺ Record) pass the now-playing
      // label; the row flow keeps the row's own name.
      const label = nameOverride?.trim() || row.label;
      const sessionId = useHd
        ? await this.nativeMedia.startRadioOtaHdRecording({
            frequencyKhz: st.frequencyKhz,
            program,
            name: label,
          })
        : await this.nativeMedia.startRadioOtaRecording({
            frequencyKhz: st.frequencyKhz,
            name: label,
          });
      if (sessionId) {
        this.recordSessionId.set(sessionId);
        this.recordFreqKhz.set(st.frequencyKhz);
        this.recordProgramSignal.set(useHd ? program : null);
      } else {
        const detail = this.nativeMedia.lastInvokeError()?.trim();
        this.scanErrorSignal.set(
          detail ? `Could not start the recording: ${detail}` : 'Could not start the recording (is the dongle busy?).',
        );
      }
    } catch (err) {
      this.scanErrorSignal.set(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Fast failure for a missing/busy dongle. Without this gate, Play on a
   * machine with no enumerated NESDR (Windows Code 43 / unplugged) spent the
   * whole start window probing and spawning before failing silently — no
   * row, no message, just "nothing happens". "unknown" never blocks (the
   * probe may be inconclusive; the real start decides).
   */
  private async dongleBlockReason(): Promise<string | null> {
    const dongle = await this.nativeMedia.radioOtaDongleState();
    if (dongle === 'busy') {
      return 'The NESDR is busy — another rtl_ tool still holds it. Stop other tuner sessions (or kill stale rtl_fm/rtl_power processes) and try again.';
    }
    if (dongle === 'absent') {
      return 'No RTL-SDR dongle found — plug in the NESDR and check the USB port/cable (Windows: Device Manager must list it without a Code 43 warning).';
    }
    return null;
  }

  /** Claim the shared player bar for this tuner (stops the other source). */
  private claimPlayer(): void {
    const khz = this.liveFreqKhz();
    if (khz === null) {
      return;
    }
    const st = this.stationsSignal().find((s) => s.frequencyKhz === khz);
    const mhz = (khz / 1000).toFixed(1);
    // The tuner's element ALWAYS rides the session's rolling on-disk HLS
    // (the pause/rewind buffer) — that's the player's timeshift mode.
    this.radioPlayer.tsActive.set(true);
    this.radioPlayer.timeShifted.set(false);
    this.radioPlayer.claim({
      source: 'ota',
      // The live row's own label — a subchannel session reads "BIG 94.5 HD2",
      // not just the carrier's name.
      name: this.liveLabelSignal() ?? (st ? this.displayName(st) : mhz),
      subtitle: `FM ${mhz} MHz · live`,
      hd: st?.hd ? { available: true, program: this.hdProgSignal() } : undefined,
      controls: {
        stop: () => this.teardownLive(),
        selectHd: (p) => void this.selectHdProgram(p),
        // Right-click the now-playing art → pin it as the station's logo.
        setLogo: () => void this.setLiveArtAsLogo(),
        // ⏺ Record in the bar: song-named capture — it rides the live
        // session (record + playback overlap; the dongle stays with the
        // listen) — see toggleBarRecord.
        record: () => void this.toggleBarRecord(),
      },
    });
  }

  /**
   * "Set as station logo" on the bar's right-click menu: persist the art
   * currently in the now-playing slot for the live frequency. The HD session
   * art carries the raw file path (copied by the shell before the session
   * dir disappears); with no session art the bar shows a directory favicon
   * and its URL is downloaded instead. The stored path lands in the
   * manual-logo map, which tiles/list rows pick up and the directory
   * matcher then skips.
   */
  private async setLiveArtAsLogo(): Promise<void> {
    const khz = this.liveFreqKhz();
    if (khz === null) {
      return;
    }
    const artPath = this.hdArtPath().trim();
    const artUrl = this.otaLogoByFreq().get(khz);
    if (!artPath && !artUrl) {
      return;
    }
    const stored = await this.nativeMedia.radioOtaStationLogoSet(khz, {
      artPath: artPath || undefined,
      artUrl,
    });
    if (stored) {
      this.otaManualLogos.update((m) => new Map(m).set(khz, stored));
    }
  }

  /** Pin the session to analog for this frequency (weak HD sidebands). */
  private readonly hdAnalogOnlySignal = signal<Set<number>>(new Set());
  private hdAnalogOnly = this.hdAnalogOnlySignal.asReadonly();

  /** Switch HD subchannel on the live session (respawn, ~8 s). */
  async selectHdProgram(p: number): Promise<void> {
    const khz = this.liveFreqKhz();
    const st = this.stationsSignal().find((s) => s.frequencyKhz === khz);
    if (!st || !st.hd || this.hdProgSignal() === p) {
      return;
    }
    this.teardownLive();
    this.hdProgSignal.set(p);      try {
        const sessionId = await this.nativeMedia.startRadioOtaHdLive({
          frequencyKhz: khz!,
          program: p,
          name: this.displayName(st),
          lang: st.lang,
        });
      if (!sessionId) {
        const detail = this.nativeMedia.lastInvokeError()?.trim();
        this.scanErrorSignal.set(
          detail ? `Could not start the tuner: ${detail}` : 'Could not start the tuner (is the dongle busy?).',
        );
        return;
      }
      this.liveSessionId.set(sessionId);
      this.liveLease.hold(sessionId);
      this.liveFreqKhz.set(khz);
      this.liveProgramSignal.set(p);
      this.liveLabelSignal.set(`${this.displayName(st)} HD${p + 1}`);
      this.startSttPoll(sessionId);
      this.hdSong.set('');
      this.hdArtist.set('');
      this.hdSisName.set('');
      this.hdArtPath.set('');
      this.claimPlayer();
      // Same playlist-wait as toggleLive.
      this.stopPlaylistPolling();
      let attempts = 0;
      this.playlistPollTimer = setInterval(async () => {
        attempts++;
        const url = await this.nativeMedia.radioOtaLivePlaylistUrl(sessionId);
        if (url) {
          this.stopPlaylistPolling();
          const audio = this.playerRef?.nativeElement;
          if (audio) {
            this.attachHls(audio, url);
            void audio.play().catch(() => { /* autoplay guard */ });
          }
        } else if (attempts > 40) {
          this.stopPlaylistPolling();
          this.scanErrorSignal.set('Tuner started but produced no audio — try again.');
          this.teardownLive();
        }
      }, 500);
    } catch (err) {
      this.scanErrorSignal.set(err instanceof Error ? err.message : String(err));
    }
  }

  async stopRecording(): Promise<void> {
    const id = this.recordSessionId();
    if (!id) { return; }
    await this.nativeMedia.stop(id);
    this.recordSessionId.set(null);
    this.recordFreqKhz.set(null);
    this.recordProgramSignal.set(null);
  }

  /**
   * Bar-level record toggle (⏺ Record in the now-playing bar). The file is
   * named for the current song — "Artist - Song" when HD Radio's PSD knows
   * both, else the song title alone, else the station label (analog).
   *
   * Recording DOES overlap playback: the capture rides the live session's
   * on-disk HLS (radio_ota_live_record_start; the Rust side calls it a
   * "ride" capture) while the listener keeps the dongle. Pressing the
   * button again — or the bar's Stop-on-others tile ⏺ — ends the capture
   * and the listen keeps playing.
   */
  async toggleBarRecord(): Promise<void> {
    if (this.recordSessionId() !== null) {
      // End the capture; the ride-capture keeps the listen playing, so the
      // claim is the LIVE claim (not a release) — the bar stays here.
      await this.stopRecording();
      return;
    }
    const khz = this.liveFreqKhz();
    const liveId = this.liveSessionId();
    if (khz === null || liveId === null) {
      return;
    }
    const st = this.stationsSignal().find((s) => s.frequencyKhz === khz);
    if (!st) {
      return;
    }
    const artist = this.hdArtist().trim();
    const song = this.hdSong().trim();
    const label = artist && song ? `${artist} - ${song}` : song || this.displayName(st);
    const recId = await this.nativeMedia.radioOtaLiveRecordStart(liveId, label);
    if (!recId) {
      const detail = this.nativeMedia.lastInvokeError()?.trim();
      this.scanErrorSignal.set(
        detail ? `Could not start the recording: ${detail}` : 'Could not start the recording.',
      );
      return;
    }
    this.recordSessionId.set(recId);
    this.recordFreqKhz.set(khz);
    // The fan-in effect re-runs on recordFreqKhz and flips the bar's
    // ⏹ button and subtitle suffix (`· recording`).
  }

  beginRename(st: OtaRadioStation): void {
    this.renameFreq.set(st.frequencyKhz);
  }

  cancelRename(): void {
    this.renameFreq.set(null);
  }

  /** Persist the station's caption language incl. the fell-back-to-default
   *  option (en → null: the store's null means "deployment default"). */
  async commitLang(st: OtaRadioStation, raw: string): Promise<void> {
    const lang = raw === 'en' ? null : raw;
    if (await this.nativeMedia.radioOtaStationLangSet(st.frequencyKhz, lang)) {
      await this.refreshStations();
    }
  }

  async commitRename(name: string): Promise<void> {
    const freq = this.renameFreq();
    this.renameFreq.set(null);
    if (freq === null) { return; }
    const trimmed = name.trim();
    if (!trimmed) { return; }
    if (await this.nativeMedia.renameRadioOtaStation(freq, trimmed)) {
      await this.refreshStations();
    }
  }

  async remove(st: OtaRadioStation): Promise<void> {
    if (this.liveFreqKhz() === st.frequencyKhz) { this.teardownLive(); }
    if (await this.nativeMedia.deleteRadioOtaStation(st.frequencyKhz)) {
      await this.refreshStations();
    }
  }

  displayName(st: OtaRadioStation): string {
    return st.name?.trim() || st.rdsPs?.trim() || this.freqLabel(st);
  }

  private static readonly TILE_GRADIENTS = [
    'linear-gradient(135deg,#667eea 0%,#764ba2 100%)',
    'linear-gradient(135deg,#f093fb 0%,#f5576c 100%)',
    'linear-gradient(135deg,#4facfe 0%,#00f2fe 100%)',
    'linear-gradient(135deg,#43e97b 0%,#38f9d7 100%)',
    'linear-gradient(135deg,#fa709a 0%,#fee140 100%)',
    'linear-gradient(135deg,#a18cd1 0%,#fbc2eb 100%)',
    'linear-gradient(135deg,#fd7043 0%,#ff8a65 100%)',
    'linear-gradient(135deg,#26c6da 0%,#00acc1 100%)',
  ];

  /** Logo-less tile backdrop, stable per frequency. */
  tileGradient(st: OtaRadioStation): string {
    const g = OtaRadioComponent.TILE_GRADIENTS;
    return this.otaLogoByFreq().get(st.frequencyKhz) ? '#fff' : g[Math.round(st.frequencyKhz / 100) % g.length];
  }

  tileInitial(st: OtaRadioStation): string {
    return this.displayName(st).charAt(0).toUpperCase();
  }

  freqLabel(st: OtaRadioStation): string {
    return (st.frequencyKhz / 1000).toFixed(1);
  }

  rowFreqLabel(row: OtaRadioRow): string {
    return this.freqLabel(row.station);
  }

  rowLogoUrl(row: OtaRadioRow): string | null {
    return this.stationLogoUrl(row.station);
  }

  /** Licence/credit tooltip for a Wikimedia-sourced logo (null otherwise). */
  rowLogoTip(row: OtaRadioRow): string | null {
    return this.otaLogoTipByFreq().get(row.station.frequencyKhz) ?? null;
  }

  rowTileGradient(row: OtaRadioRow): string {
    return this.tileGradient(row.station);
  }

  rowTileInitial(row: OtaRadioRow): string {
    return row.label.charAt(0).toUpperCase();
  }

  /**
   * Is this row the one playing/recording? Subchannel rows match their own
   * program; the station row matches the analog session or HD1 (a session on
   * HD2 belongs to that subchannel row, not to the station).
   */
  isRowCurrent(row: OtaRadioRow, kind: 'live' | 'record'): boolean {
    if (kind === 'live') {
      if (this.liveSessionId() === null || this.liveFreqKhz() !== row.station.frequencyKhz) {
        return false;
      }
      const program = this.liveProgramSignal();
      return row.program !== null ? program === row.program : program === null || program === 0;
    }
    if (this.recordSessionId() === null || this.recordFreqKhz() !== row.station.frequencyKhz) {
      return false;
    }
    const program = this.recordProgramSignal();
    return row.program !== null ? program === row.program : program === null || program === 0;
  }

  /**
   * The HD program a row tunes: subchannel rows are pinned to theirs; the
   * station row follows the bar's HD selector (HD1 by default), which is how
   * the HD1–HD4 buttons keep working for a station already playing.
   */
  private rowProgram(row: OtaRadioRow): number {
    return row.program ?? this.hdProgSignal();
  }

  private async refreshStations(): Promise<void> {
    const [list, subs] = await Promise.all([
      this.nativeMedia.listRadioOtaStations(),
      this.nativeMedia.radioOtaHdSubchannels(),
    ]);
    if (list) {
      this.stationsSignal.set(list);
    }
    if (subs) {
      const byFreq = new Map<number, HdSubchannel[]>();
      for (const sub of subs) {
        const bucket = byFreq.get(sub.frequencyKhz) ?? [];
        bucket.push(sub);
        byFreq.set(sub.frequencyKhz, bucket);
      }
      this.subchannelsSignal.set(byFreq);
    }
    void this.refreshStationLogos();
  }

  /**
   * Station-logo URLs resolved from the radio-browser.info directory
   * (direct search call), matched to the broadcast by the
   * callsign token (broadcast metadata itself carries no logo images —
   * only HD's AAS album art, which the live art slot already prefers).
   * Runtime-cached per frequency; a miss caches '' so one directory miss
   * never re-queries on every poll. A manual logo (below) overrides it.
   */
  private readonly otaLogoByFreq = signal<Map<number, string>>(new Map());
  private readonly otaLogoInflight = new Set<number>();

  /**
   * User-pinned logos per frequency ("Set as station logo" on the live
   * art). Absolute paths copied into app-data/station-logos by the shell —
   * converted to asset:// URLs here, since they outlive the session dirs
   * they were right-clicked from. Beats the directory match always.
   */
  private readonly otaManualLogos = signal<Map<number, string>>(new Map());

  /**
   * Attribution for a resolved Wikimedia logo ("CC BY-SA 4.0 · KJZZ"):
   * free licences that require credit need one visible somewhere, and the
   * tile's tooltip is the least intrusive place for a 40 px thumbnail.
   */
  private readonly otaLogoTipByFreq = signal<Map<number, string>>(new Map());

  private async refreshManualLogos(): Promise<void> {
    const pairs = await this.nativeMedia.radioOtaLogosAll();
    if (pairs) {
      this.otaManualLogos.set(new Map(pairs));
    }
  }

  /** Row logo src (null → render without a logo tile). */
  stationLogoUrl(st: OtaRadioStation): string | null {
    const manual = this.otaManualLogos().get(st.frequencyKhz);
    if (manual) {
      return manual.startsWith('http') ? manual : convertFileSrc(manual);
    }
    const cached = this.otaLogoByFreq().get(st.frequencyKhz);
    return cached || null;
  }

  private async refreshStationLogos(): Promise<void> {
    this.wikimediaLogoBudget = WIKIMEDIA_LOGO_BUDGET;
    const manual = this.otaManualLogos();
    const todo = this.stationsSignal().filter((st) =>
      !manual.has(st.frequencyKhz) &&
      !this.otaLogoByFreq().has(st.frequencyKhz) &&
      !this.otaLogoInflight.has(st.frequencyKhz));
    for (const st of todo) {
      const label = this.displayName(st) || (st.rdsPs ?? '');
      const callsign = callsignQuery(label);
      if (!callsign) {
        continue; // nothing callsign-shaped: bare frequency, skip forever
      }
      this.otaLogoInflight.add(st.frequencyKhz);
      try {
        const resp = await firstValueFrom(this.radioService.searchStations(callsign, 10));
        let logo = pickBestLogoMatch(callsign, resp?.stations);
        let settled = true;
        if (!logo && !this.wikimedia.blocked && this.wikimediaLogoBudget > 0) {
          // Radio-Browser has no artwork for plenty of local stations. Fall
          // back to the licence-checked encyclopedia resolver, which refuses
          // fair-use files (the app re-serves these images to LAN clients).
          this.wikimediaLogoBudget -= 1;
          const resolved = await this.wikimedia.resolveStationLogo(label || callsign);
          logo = resolved?.url ?? null;
          if (resolved) {
            const tip = resolved.credit
              ? `${resolved.license} · ${resolved.credit}`
              : resolved.license;
            this.otaLogoTipByFreq.update((m) => new Map(m).set(st.frequencyKhz, tip));
          }
        } else if (!logo) {
          // Budget spent or rate-limited: NOT cached, so the next refresh
          // retries instead of pinning a permanent blank.
          settled = false;
        }
        if (settled) {
          this.otaLogoByFreq.update((m) => new Map(m).set(st.frequencyKhz, logo ?? ''));
        }
      } catch {
        // Directory unreachable (offline / LAN without the public API):
        // leave the cache empty so a later refresh can retry. The Wikimedia
        // resolver never throws on its own, so this stays an outer guard.
      } finally {
        this.otaLogoInflight.delete(st.frequencyKhz);
      }
    }
  }

  /** Pull the active profile's radio_ota favorite set from the store. */
  private async refreshOtaFavorites(): Promise<void> {
    const favs = await this.nativeMedia.favoritesList('radio_ota', this.profiles.activeProfileId());
    if (favs) {
      // Favorite ids are row keys: "94500" (station) or "94500#2" (HD2).
      // Pre-subchannel favorites are all bare frequencies and keep matching
      // the station row.
      this.otaFavoriteFreqsSignal.set(new Set(favs.map((f) => String(f.station_id))));
    }
  }

  isOtaFavorite(row: OtaRadioRow): boolean {
    return this.otaFavoriteFreqsSignal().has(row.key);
  }

  /** Star/unstar in the native store, then reflect immediately. */
  async toggleFavorite(row: OtaRadioRow, event?: Event): Promise<void> {
    event?.stopPropagation();
    const starred = this.otaFavoriteFreqsSignal().has(row.key);
    const label = row.label;
    const ok = await this.nativeMedia.favoriteSet(
      'radio_ota', row.key, label, !starred, this.profiles.activeProfileId(),
    );
    if (!ok) {
      return;
    }
    this.otaFavoriteFreqsSignal.update((set) => {
      const next = new Set(set);
      if (starred) {
        next.delete(row.key);
      } else {
        next.add(row.key);
      }
      return next;
    });
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(async () => {
      const status = await this.nativeMedia.radioOtaScanStatus();
      if (!status) { return; }
      this.scanStatus.set(status);
      if ((status.reaped ?? 0) > 0) {
        this.reapedSignal.set(status.reaped ?? 0);
      }
      if (status.phase === 'done' || status.phase === 'error') {
        this.stopPolling();
        if (status.phase === 'error' && status.error) {
          this.scanErrorSignal.set(status.error);
        }
        await this.refreshStations();
      }
    }, 1000);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private stopPlaylistPolling(): void {
    if (this.playlistPollTimer !== null) {
      clearInterval(this.playlistPollTimer);
      this.playlistPollTimer = null;
    }
  }

  /**
   * Poll for the live session's whisper ST track while OTA radio plays.
   * The embedded stt daemon rewrites st.vtt every ~10–20 s (WebVTT only,
   * no <track> on purpose — the strip renders cues itself, so the window
   * is ours to cut), and WebKitGTK caches asset:// responses, so every
   * fetch carries a fresh cache buster. Polling stops with the session;
   * a track that never appears (no faster-whisper installed) costs one
   * cheap invoke per few seconds — same trade as the TV CC poll.
   */
  private startSttPoll(sessionId: string): void {
    this.stopSttPoll();
    // The session's whisper daemon is on: the shared bar may show the
    // transcript (its ST button only starts/stops the internet capture —
    // OTA's ST runs with the session by design).
    this.radioPlayer.sttActive.set(true);
    this.radioPlayer.sttOn.set(true);
    const token = ++this.sttPollToken;
    this.sttPollTimer = setInterval(() => {
      if (token !== this.sttPollToken || this.liveSessionId() !== sessionId) {
        this.stopSttPoll();
        return;
      }
      void (async () => {
        const url = await this.nativeMedia.radioCaptionUrl(sessionId, `cb=${Date.now()}`);
        if (!url) {
          return;
        }
        const res = await fetch(url);
        if (!res.ok) {
          return;
        }
        const cues = parseVttCues(await res.text());
        if (cues.length > 0) {
          this.sttCuesSignal.set(cues);
          // The shared now-playing bar renders this as the live voice-to-text
          // transcript (intern streams feed the same service seam).
          this.radioPlayer.sttCues.set(cues);
        }
      })().catch(() => undefined);
    }, 5_000);
  }

  private stopSttPoll(): void {
    this.sttPollToken++;
    if (this.sttPollTimer !== null) {
      clearInterval(this.sttPollTimer);
      this.sttPollTimer = null;
    }
    this.sttCuesSignal.set([]);
    // The bar's transcript follows the session's whisper daemon.
    this.radioPlayer.sttCues.set([]);
    this.radioPlayer.sttActive.set(false);
  }

  private attachHls(audio: HTMLAudioElement, url: string): void {
    this.destroyHls();
    this.recoverAttempts = 0;
    this.maxBufferedEnd = 0;
    this.rebuildsWithoutProgress = 0;
    this.liveUrl = url;
    // Native HLS exists only on Safari; Chromium needs hls.js (same as the
    // IPTV viewer). The playlist is audio-only AAC — the video track is
    // simply absent.
    if (Hls.isSupported()) {
      this.hls = this.createLiveHls(audio, url);
    } else {
      audio.src = url;
    }
  }

  /**
   * Build a fully-wired live player. Used for the initial tune AND for
   * recovery: after a stall, a brand-new instance joining the playlist
   * lands at the CURRENT live edge. Recovering inside the old instance
   * (startLoad at hls.liveSyncPosition) sought BEHIND the played position
   * — the stale sync point made playback loop over the same few seconds
   * (rig-verified) — so any stall gets a fresh join instead.
   */
  private createLiveHls(audio: HTMLAudioElement, url: string): Hls {
    // liveSyncDurationCount 4 (~8 s cushion) keeps slow appends from
    // draining into `ended`; the latency-max pair force-jumps forward if
    // the reader ever falls further behind. Count pair required — hls.js
    // throws on mixing count and duration variants (rig-verified).
    // Latency in DURATION form: a timeshifted listener (pause, ±10 s
    // rewind) may sit minutes behind the rolling window — the count form
    // (4/12) snapped such readers back to live after ~24 s, shredding the
    // pause/rewind feature. The jump-forward anti-drift still fires, just
    // only past ~25 min (past the whole default buffer).
    const hls = new Hls({
      lowLatencyMode: true,
      liveSyncDuration: 8,
      liveMaxLatencyDuration: 1500,
    });
    this.anchorHlsFragments(hls, url);
    this.bustPlaylistCache(hls);
    // Attempts reset on every healthy fragment — bounded self-healing.
    hls.on(Hls.Events.FRAG_BUFFERED, () => (this.recoverAttempts = 0));
    const giveUp = () => {
      this.scanErrorSignal.set('Live stream stalled — try tuning again.');
      this.teardownLive();
    };
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal || this.hls !== hls) {
        return;
      }
      if (this.recoverAttempts >= 5) {
        giveUp();
        return;
      }
      this.recoverAttempts++;
      this.noteRecovery(`rebuild(${data.details})`);
      this.rebuildLivePlayback(audio);
    });
    // Engines fire `ended` on live streams that hiccup (buffer drain,
    // background throttling); the first version tore the session down,
    // the second looped. A fresh join resumes at the live edge.
    this.endedHandler = () => {
      if (this.liveSessionId() === null || this.hls !== hls) {
        return;
      }
      if (this.recoverAttempts >= 5) {
        giveUp();
        return;
      }
      this.recoverAttempts++;
      this.noteRecovery('rebuild(ended)');
      this.rebuildLivePlayback(audio);
    };
    audio.addEventListener('ended', this.endedHandler);
    hls.loadSource(url);
    hls.attachMedia(audio);
    this.startPlaybackWatchdog(hls, audio);
    return hls;
  }

  /**
   * Stall recovery: rebuild the reader (destroy + fresh live join). A
   * fresh join lands at the CURRENT live edge — recovering inside the old
   * instance (startLoad at hls.liveSyncPosition) sought BEHIND the played
   * position, looping the same few seconds (rig-verified).
   *
   * Rebuilds are LIVENESS-GATED: if the native session already died (its
   * self-clean watcher drops it from the registry), its playlist is
   * frozen — every rebuild replays the same stale window forever, which
   * is exactly the reported "loops over the first few seconds". Dead
   * session → surface "retune". Live session → retry, bounded by
   * recoverAttempts (only real buffered progress resets it).
   */
  private rebuildLivePlayback(audio: HTMLAudioElement): void {
    const url = this.liveUrl;
    const id = this.liveSessionId();
    if (!url || !id) {
      return;
    }
    void this.nativeMedia.sessionAlive(id).then((alive) => {
      if (this.liveSessionId() !== id) {
        return; // torn down while checking
      }
      // Rate-limit: on a frozen playlist each rebuild cycles destroy →
      // buffer → `ended` in about a second; unthrottled, that starves
      // rendering and LOCKS THE APP UP. One rebuild per 3 s keeps the UI
      // alive while the storm guard below decides.
      const sinceLast = Date.now() - this.lastRebuildAt;
      if (sinceLast < 3000) {
        if (this.rebuildTimer !== null) {
          clearTimeout(this.rebuildTimer);
        }
        this.rebuildTimer = setTimeout(() => {
          this.rebuildTimer = null;
          this.rebuildLivePlayback(audio);
        }, 3000 - sinceLast);
        return;
      }
      this.lastRebuildAt = Date.now();
      if (alive !== true) {
        // Native side gone (crash, dongle yank, reaped) — frozen playlist;
        // no amount of rebuilding will produce new audio.
        this.scanErrorSignal.set(
          'The tuner session ended (dongle busy or unplugged?) — tune in again.',
        );
        this.teardownLive();
        return;
      }
      // Rebuild-storm guard: a frozen playlist (wedged-but-tracked
      // session) rebuilds forever, each round re-buffering the same stale
      // window and re-firing `ended`. Track the buffered end's high-water
      // mark — if several rebuilds never produce content beyond it, the
      // session is effectively dead: say so instead of looping.
      const bufEnd = audio.buffered.length ? audio.buffered.end(audio.buffered.length - 1) : 0;
      if (bufEnd > this.maxBufferedEnd + 0.5) {
        this.maxBufferedEnd = bufEnd;
        this.rebuildsWithoutProgress = 0;
      } else {
        this.rebuildsWithoutProgress++;
        if (this.rebuildsWithoutProgress >= 4) {
          this.noteRecovery('frozen-playlist: give up');
          this.scanErrorSignal.set(
            'The tuner stream froze — tune in again.',
          );
          this.teardownLive();
          return;
        }
      }
      this.noteRecovery(`rebuild#${this.rebuildsWithoutProgress}`);
      // Fresh element, not a reattach: attaching a new hls.js to the
      // element whose previous MediaSource is still detaching races the
      // release in WebKitGTK (the real webview) and wedges the audio
      // graph — the loop survived every in-instance recovery exactly
      // because of this. The template re-parents the new element next
      // cycle; the old one is discarded with its detached MediaSource.
      this.destroyHls();
      this.swapAudioElement();
      const freshAudio = this.playerRef?.nativeElement;
      if (!freshAudio) {
        return;
      }
      this.hls = this.createLiveHls(freshAudio, url);
      void freshAudio.play().catch(() => {});
    });
  }

  /**
   * Replace the template's audio element with a pristine clone. hls.js
   * binds one MediaSource per attachMedia; reusing an element whose old
   * MediaSource hasn't finished detaching is the reattach race that kept
   * the loop alive in the real webview (headless rigs don't reproduce it).
   */
  private swapAudioElement(): void {
    const old = this.playerRef?.nativeElement;
    const parent = old?.parentElement;
    if (!old || !parent) {
      return;
    }
    const fresh = old.cloneNode(false) as HTMLAudioElement;
    parent.replaceChild(fresh, old);
    // The shared bar holds a ref for its equalizer — a stale ref would wire
    // it to the detached node.
    this.publishAudioElement();
  }

  /**
   * Watchdog for the silent-death mode: on a long stall engines just sit
   * at `waiting` — no `ended`, no fatal hls.js error — and after the
   * stall clears the stream sometimes never resumes (rig-verified). If
   * the clock stops advancing for ~6 s on a live session, force the
   * live-edge recovery. Bounded by the same attempts counter; progress
   * (or any buffered fragment) resets it.
   */
  private startPlaybackWatchdog(hls: Hls, audio: HTMLAudioElement): void {
    this.stopPlaybackWatchdog();
    this.watchdogStallCount = 0;
    this.watchdogLastT = 0;
    this.watchdogTimer = setInterval(() => {
      if (this.liveSessionId() === null || this.hls !== hls || audio.paused) {
        return;
      }
      const t = audio.currentTime;
      if (Math.abs(t - this.watchdogLastT) > 0.1) {
        this.watchdogStallCount = 0;
        this.watchdogLastT = t;
        return;
      }
      this.watchdogStallCount++;
      if (this.watchdogStallCount < 3) {
        return;
      }
      this.watchdogStallCount = 0;
      if (this.recoverAttempts >= 5) {
        this.scanErrorSignal.set('Live stream stalled — try tuning again.');
        this.teardownLive();
        return;
      }
      this.recoverAttempts++;
      this.noteRecovery('rebuild(watchdog)');
      this.rebuildLivePlayback(audio);
    }, 2000);
  }

  private stopPlaybackWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /** Record a recovery action for the on-screen diagnostics line. */
  private noteRecovery(event: string): void {
    this.recoveryEvents = [...this.recoveryEvents, event].slice(-8);
    this.recoveryEventsSignal.set(this.recoveryEvents);
  }

  /**
   * Re-anchor fragment requests onto the playlist's own directory. Shared
   * implementation (hls-fragment-anchor.util.ts) — also wired into the
   * IPTV viewer's tuner branch; full history lives there.
   */
  private anchorHlsFragments(hls: Hls, playlistUrl: string): void {
    anchorHlsFragments(hls, playlistUrl);
  }

  /**
   * WebKitGTK serves asset:// playlists from its HTTP cache — a growing
   * live playlist freezes at its first snapshot and starves the buffer
   * (the ~66 s watchdog teardown bug; see hls-playlist-cache.util.ts for
   * the full history). Shared loader (bench-proven) busts every reload.
   */
  private bustPlaylistCache(hls: Hls): void {
    bustPlaylistCache(hls);
  }

  private destroyHls(): void {
    this.stopPlaybackWatchdog();
    if (this.endedHandler) {
      this.playerRef?.nativeElement.removeEventListener('ended', this.endedHandler);
      this.endedHandler = null;
    }
    this.hls?.destroy();
    this.hls = null;
  }

  private teardownLive(): void {
    this.stopPlaylistPolling();
    this.stopSttPoll();
    this.stopPlaybackWatchdog();
    if (this.rebuildTimer !== null) {
      clearTimeout(this.rebuildTimer);
      this.rebuildTimer = null;
    }
    this.destroyHls();
    this.liveUrl = null;
    this.recoveryEvents = [];
    this.recoveryEventsSignal.set([]);
    const id = this.liveSessionId();
    if (id) {
      void this.nativeMedia.stop(id);
    }
    this.liveLease.release(id);
    this.liveSessionId.set(null);
    this.liveFreqKhz.set(null);
    this.liveProgramSignal.set(null);
    this.liveLabelSignal.set(null);
    this.hdSong.set('');
    this.hdArtist.set('');
    this.hdSisName.set('');
    this.hdArtPath.set('');
    this.playerRef?.nativeElement.pause();
    // Hand the shared bar back (no-op unless this source holds it) — and
    // clear the timeshift state: it belonged to this tuner's decoder.
    this.radioPlayer.tsActive.set(false);
    this.radioPlayer.timeShifted.set(false);
    this.radioPlayer.release('ota');
  }
}
