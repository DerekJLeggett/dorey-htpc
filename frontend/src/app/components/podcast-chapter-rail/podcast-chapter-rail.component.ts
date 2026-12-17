import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import type { PodcastAiChapter } from '../../models/podcast-ai.model';

/**
 * Topic markers for a podcast playback timeline.
 *
 * The shell's capture pipeline writes chapter markers (topic + the real
 * transcript time it starts at). This renders them two ways:
 * * a segmented track sized by time — click a segment to jump to that topic;
 * * labelled chips with the start time, so a topic is findable without
 *   hovering the track.
 *
 * Emits `seek` (seconds); the host decides whether that means the shared
 * player bar, a mini `<audio>`, or nothing.
 */
@Component({
  selector: 'app-podcast-chapter-rail',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (segments().length) {
      <div class="chapter-rail">
        <div class="chapter-rail__head">
          <span class="chapter-rail__title">Topics</span>
          @if (activeChapter(); as current) {
            <span class="chapter-rail__current">{{ current.title }}</span>
          }
        </div>

        <div class="chapter-rail__track" role="group" [attr.aria-label]="ariaLabel()">
          @for (segment of segments(); track segment.startSeconds; let i = $index) {
            <button
              type="button"
              class="chapter-rail__seg"
              [class.is-active]="i === activeIndex()"
              [style.left.%]="segment.left"
              [style.width.%]="segment.width"
              [attr.title]="fmt(segment.startSeconds) + ' · ' + segment.title"
              [attr.aria-label]="'Jump to ' + segment.title + ' at ' + fmt(segment.startSeconds)"
              (click)="jump(segment.startSeconds)"
            ></button>
          }
          @if (progressPercent() !== null) {
            <span
              class="chapter-rail__played"
              [style.width.%]="progressPercent()"
              aria-hidden="true"
            ></span>
          }
        </div>

        <div class="chapter-rail__chips">
          @for (chapter of chapters(); track chapter.startSeconds; let i = $index) {
            <button
              type="button"
              class="chapter-chip"
              [class.is-active]="i === activeIndex()"
              [attr.title]="chapter.title"
              (click)="jump(chapter.startSeconds)"
            >
              <span class="chapter-chip__time">{{ fmt(chapter.startSeconds) }}</span>
              {{ chapter.title }}
            </button>
          }
        </div>
      </div>
    }
  `,
  styles: [
    `
      .chapter-rail {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 0;
      }
      .chapter-rail__head {
        display: flex;
        align-items: baseline;
        gap: 8px;
        font-size: 0.7rem;
        text-transform: uppercase;
        letter-spacing: 0.06em;
        color: rgba(127, 127, 127, 0.95);
      }
      .chapter-rail__title {
        font-weight: 700;
      }
      .chapter-rail__current {
        text-transform: none;
        letter-spacing: 0;
        font-weight: 600;
        font-size: 0.78rem;
        color: #818cf8;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        min-width: 0;
      }
      .chapter-rail__track {
        position: relative;
        height: 12px;
        border-radius: 999px;
        background: rgba(127, 127, 127, 0.22);
        overflow: hidden;
      }
      .chapter-rail__seg {
        position: absolute;
        top: 0;
        bottom: 0;
        padding: 0;
        border: none;
        border-right: 1px solid rgba(15, 17, 23, 0.55);
        background: rgba(99, 102, 241, 0.35);
        cursor: pointer;
      }
      .chapter-rail__seg:hover {
        background: rgba(99, 102, 241, 0.7);
      }
      .chapter-rail__seg.is-active {
        background: #6366f1;
      }
      .chapter-rail__seg:focus-visible {
        outline: 2px solid #fff;
        outline-offset: -2px;
      }
      .chapter-rail__played {
        position: absolute;
        left: 0;
        top: 0;
        bottom: 0;
        background: rgba(255, 255, 255, 0.25);
        pointer-events: none;
      }
      .chapter-rail__chips {
        display: flex;
        gap: 6px;
        overflow-x: auto;
        padding-bottom: 2px;
        scrollbar-width: thin;
      }
      .chapter-chip {
        flex: 0 0 auto;
        max-width: 240px;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px solid rgba(127, 127, 127, 0.4);
        background: rgba(127, 127, 127, 0.12);
        color: inherit;
        font-size: 0.76rem;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
      }
      .chapter-chip:hover {
        background: rgba(99, 102, 241, 0.22);
        border-color: rgba(99, 102, 241, 0.7);
      }
      .chapter-chip.is-active {
        border-color: #6366f1;
        background: rgba(99, 102, 241, 0.3);
        font-weight: 600;
      }
      .chapter-chip__time {
        font-variant-numeric: tabular-nums;
        opacity: 0.75;
      }
    `,
  ],
})
export class PodcastChapterRailComponent {
  readonly chapters = input<PodcastAiChapter[]>([]);
  /** Media length in seconds; 0/unknown falls back to the last marker. */
  readonly duration = input(0);
  readonly currentTime = input(0);
  readonly ariaLabel = input('Episode topics');
  readonly seek = output<number>();

  /** Chapter spans as percentages of the timeline. */
  readonly segments = computed(() => {
    const chapters = this.chapters();
    if (!chapters.length) {
      return [];
    }
    const lastStart = chapters[chapters.length - 1].startSeconds;
    const total = this.duration() > 0 ? this.duration() : lastStart + 1;
    return chapters.map((chapter, index) => {
      const start = Math.min(Math.max(0, chapter.startSeconds), total);
      const next = Math.min(chapters[index + 1]?.startSeconds ?? total, total);
      const length = Math.max(next - start, Math.max(total * 0.004, 1));
      return {
        startSeconds: chapter.startSeconds,
        title: chapter.title,
        left: (start / total) * 100,
        width: (length / total) * 100,
      };
    });
  });

  readonly activeIndex = computed(() => {
    const chapters = this.chapters();
    const time = this.currentTime();
    let index = -1;
    chapters.forEach((chapter, i) => {
      if (time >= chapter.startSeconds) {
        index = i;
      }
    });
    return index;
  });

  readonly activeChapter = computed(() => this.chapters()[this.activeIndex()] ?? null);

  readonly progressPercent = computed(() => {
    const total = this.duration();
    if (!(total > 0)) {
      return null;
    }
    return Math.min(100, Math.max(0, (this.currentTime() / total) * 100));
  });

  jump(seconds: number): void {
    this.seek.emit(Math.max(0, Math.floor(seconds)));
  }

  fmt(seconds: number | null | undefined): string {
    const s = Math.max(0, Math.floor(seconds ?? 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
    return h > 0 ? `${h}:${mm}:${String(sec).padStart(2, '0')}` : `${mm}:${String(sec).padStart(2, '0')}`;
  }
}
