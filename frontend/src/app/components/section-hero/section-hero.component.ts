import { Component, input } from '@angular/core';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';

@Component({
  selector: 'app-section-hero',
  standalone: true,
  imports: [ProxiedArtworkDirective],
  template: `
    <header [attr.data-section]="title()">
      <div class="visual" aria-hidden="true">
        <div class="disc"></div>
        <svg viewBox="0 0 120 120" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round">
          @switch (title()) {
            @case ('YouTube') {
              <rect x="12" y="27" width="96" height="66" rx="19"/>
              <path d="M50 44 78 60 50 76Z" fill="currentColor" stroke="none"/>
            }
            @case ('Podcasts') {
              <rect x="45" y="16" width="30" height="56" rx="15"/>
              <path d="M31 55a29 29 0 0 0 58 0M60 84v17m-14 0h28M46 36h9m-9 11h9m10-11h9m-9 11h9"/>
            }
            @case ('Gaming') {
              <path d="M40 34h40q17 0 21 18l7 28q1 19-14 10L77 74H43L26 90Q11 99 12 80l7-28q4-18 21-18Z"/>
              <path d="M30 54h16m-8-8v16m38-4h1m9-9h1"/>
            }
            @case ('Music') {
              <circle cx="60" cy="60" r="44"/><circle cx="60" cy="60" r="11"/>
              <path d="M29 60a31 31 0 0 1 31-31M91 60a31 31 0 0 1-31 31"/>
            }
            @default {
              <path d="M12 54v12m12-28v44m12-34v24m12-52v80m12-62v44m12-52v60m12-42v24m12-34v44m12-28v12"/>
            }
          }
        </svg>
        @if (art()) {
          <img [proxiedArtwork]="art()" alt="" (error)="$any($event.target).hidden = true" (load)="$any($event.target).hidden = false"/>
        }
      </div>
      <div class="copy">
        <span>{{ label() }}</span>
        <h2>{{ title() }}</h2>
        <div class="caption"><ng-content /></div>
      </div>
    </header>
  `,
  styleUrl: './section-hero.component.css',
})
export class SectionHeroComponent {
  readonly title = input.required<'Gaming' | 'Radio' | 'Music' | 'YouTube' | 'Podcasts'>();
  readonly label = input.required<string>();
  readonly art = input<string | null | undefined>();
}
