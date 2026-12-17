import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { WikimediaService, type StationInfo } from '../../services/wikimedia.service';

/**
 * "About this channel" card for the TV surfaces (IPTV catalog, broadcast
 * guide, lineup): the Wikipedia lead extract, the station's own website and
 * the article link, resolved by WikimediaService.
 *
 * It is TV-medium by default — a call sign shared with a radio station must
 * resolve to the television article here, and to the radio article on the
 * Radio page (WikimediaService's medium-aware ranking).
 *
 * The component owns its lookup so every surface gets the same behaviour:
 * a debounce-free single fetch per name (the service caches per profile),
 * loading/empty/error states, and Escape/backdrop/✕ dismissal.
 */
@Component({
  selector: 'app-channel-info-card',
  standalone: true,
  imports: [CommonModule, ProxiedArtworkDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="cic-overlay"
      tabindex="-1"
      role="dialog"
      aria-modal="true"
      [attr.aria-label]="'About ' + name()"
      (keydown)="onKeydown($event)"
      (click)="closed.emit()"
    >
      <div class="cic-card" role="document" (click)="$event.stopPropagation()">
        <button type="button" class="cic-close" (click)="closed.emit()" aria-label="Close channel info">
          &times;
        </button>

        <div class="cic-head">
          @if (info()?.image; as art) {
            <img class="cic-art" [proxiedArtwork]="art" [alt]="name() + ' logo'" (error)="hideArt($event)" />
          }
          <div class="cic-titles">
            <h2 class="cic-title">{{ info()?.title || name() }}</h2>
            @if (info()?.description; as desc) {
              <div class="cic-desc">{{ desc }}</div>
            }
          </div>
        </div>

        @if (loading()) {
          <p class="cic-muted">Looking up the encyclopedia…</p>
        } @else if (info(); as st) {
          @if (st.extract) {
            <p class="cic-text">{{ st.extract }}</p>
          }
          <div class="cic-links">
            @if (st.officialSite) {
              <a class="cic-link" [href]="st.officialSite" target="_blank" rel="noopener noreferrer">
                Channel website ↗
              </a>
            }
            @if (st.url) {
              <a class="cic-link" [href]="st.url" target="_blank" rel="noopener noreferrer">
                Wikipedia ↗
              </a>
            }
          </div>
        } @else {
          <p class="cic-muted">No encyclopedia article found for this channel.</p>
        }
      </div>
    </div>
  `,
  styles: [
    `
      .cic-overlay {
        position: fixed;
        inset: 0;
        z-index: 10050;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 1.25rem;
        background: rgba(0, 0, 0, 0.78);
        backdrop-filter: blur(2px);
      }
      .cic-card {
        position: relative;
        width: 100%;
        max-width: 620px;
        max-height: 82vh;
        overflow-y: auto;
        background: #111827;
        color: #e5e7eb;
        border: 1px solid rgba(148, 163, 184, 0.35);
        border-radius: 12px;
        padding: 1.15rem 1.35rem 1.25rem;
        box-shadow: 0 18px 60px rgba(0, 0, 0, 0.6);
        line-height: 1.5;
      }
      .cic-close {
        position: absolute;
        top: 0.55rem;
        right: 0.75rem;
        background: none;
        border: none;
        color: #cbd5e1;
        font-size: 1.75rem;
        line-height: 1;
        cursor: pointer;
      }
      .cic-close:hover,
      .cic-close:focus-visible {
        color: #fff;
      }
      .cic-head {
        display: flex;
        gap: 0.9rem;
        align-items: center;
        padding-right: 1.5rem;
      }
      .cic-art {
        width: 76px;
        height: 76px;
        object-fit: contain;
        border-radius: 10px;
        background: #fff;
        flex: 0 0 auto;
      }
      .cic-titles {
        min-width: 0;
      }
      .cic-title {
        margin: 0;
        font-size: 1.15rem;
        font-weight: 700;
        color: #f8fafc;
      }
      .cic-desc {
        margin-top: 0.15rem;
        font-size: 0.85rem;
        color: #94a3b8;
      }
      .cic-text {
        margin: 0.85rem 0 0.6rem;
        font-size: 0.92rem;
        color: rgba(226, 232, 240, 0.92);
      }
      .cic-muted {
        margin: 0.85rem 0 0.2rem;
        font-size: 0.9rem;
        color: #94a3b8;
      }
      .cic-links {
        display: flex;
        flex-wrap: wrap;
        gap: 1rem;
        margin-top: 0.4rem;
      }
      .cic-link {
        font-size: 0.88rem;
        color: #7cc4ff;
        text-decoration: none;
      }
      .cic-link:hover,
      .cic-link:focus-visible {
        text-decoration: underline;
      }
    `,
  ],
})
export class ChannelInfoCardComponent {
  private readonly wikimedia = inject(WikimediaService);

  /** Channel name (callsign, brand name or IPTV catalog title). */
  readonly name = input.required<string>();
  /** Broadcast medium for the article match (TV surfaces use 'tv'). */
  readonly medium = input<'radio' | 'tv'>('tv');
  readonly closed = output<void>();

  readonly loading = signal(true);
  readonly info = signal<StationInfo | null>(null);
  private token = 0;

  /** True once the card has a name to show (never blank). */
  readonly title = computed(() => this.info()?.title || this.name());

  constructor() {
    effect(() => {
      const name = (this.name() ?? '').trim();
      const medium = this.medium();
      const token = ++this.token;
      if (!name) {
        this.info.set(null);
        this.loading.set(false);
        return;
      }
      this.loading.set(true);
      void this.wikimedia.lookupStation(name, medium).then((info) => {
        if (token !== this.token) {
          return; // the card was retargeted or dismissed
        }
        this.info.set(info);
        this.loading.set(false);
      });
    });
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.stopPropagation();
      this.closed.emit();
    }
  }

  /** A broken lead image should not leave a broken-image glyph. */
  hideArt(event: Event): void {
    (event.target as HTMLImageElement).style.display = 'none';
  }
}
