import { TestBed } from '@angular/core/testing';
import { describe, it, expect } from 'vitest';

import { PodcastChapterRailComponent } from './podcast-chapter-rail.component';
import type { PodcastAiChapter } from '../../models/podcast-ai.model';

function setup(chapters: PodcastAiChapter[], duration = 1800, currentTime = 0) {
  const fixture = TestBed.createComponent(PodcastChapterRailComponent);
  fixture.componentRef.setInput('chapters', chapters);
  fixture.componentRef.setInput('duration', duration);
  fixture.componentRef.setInput('currentTime', currentTime);
  fixture.detectChanges();
  return fixture;
}

const CHAPTERS: PodcastAiChapter[] = [
  { startSeconds: 0, title: 'Cold open' },
  { startSeconds: 600, title: 'Interview: Ada Lovelace' },
  { startSeconds: 1500, title: 'Listener questions' },
];

describe('PodcastChapterRailComponent', () => {
  it('renders nothing for an episode without markers', () => {
    const fixture = setup([]);
    expect(fixture.nativeElement.querySelector('.chapter-rail')).toBeNull();
  });

  it('sizes the marker track by time and labels each topic', () => {
    const fixture = setup(CHAPTERS);
    const segments = Array.from(
      fixture.nativeElement.querySelectorAll('.chapter-rail__seg') as NodeListOf<HTMLButtonElement>,
    );
    expect(segments.length).toBe(3);
    // 600/1800 = 33.33% start for the second topic, running to the third.
    expect(Number.parseFloat(segments[1].style.left)).toBeCloseTo(33.333, 2);
    expect(Number.parseFloat(segments[1].style.width)).toBeCloseTo(50, 2);
    // The last topic runs to the end of the media.
    expect(Number.parseFloat(segments[2].style.width)).toBeCloseTo(16.667, 2);
    expect(segments[1].getAttribute('title')).toBe('10:00 · Interview: Ada Lovelace');

    const chips = Array.from(
      fixture.nativeElement.querySelectorAll('.chapter-chip') as NodeListOf<HTMLButtonElement>,
    );
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual([
      '0:00 Cold open',
      '10:00 Interview: Ada Lovelace',
      '25:00 Listener questions',
    ]);
  });

  it('marks the topic currently being played', () => {
    const fixture = setup(CHAPTERS, 1800, 900);
    const chips = Array.from(
      fixture.nativeElement.querySelectorAll('.chapter-chip') as NodeListOf<HTMLButtonElement>,
    );
    expect(chips[1].classList.contains('is-active')).toBe(true);
    expect(chips[0].classList.contains('is-active')).toBe(false);
    expect(fixture.nativeElement.querySelector('.chapter-rail__current')?.textContent).toContain(
      'Interview: Ada Lovelace',
    );
  });

  it('emits a seek for the clicked topic (track or chip)', () => {
    const fixture = setup(CHAPTERS);
    const seen: number[] = [];
    fixture.componentInstance.seek.subscribe((seconds: number) => seen.push(seconds));

    const segments = fixture.nativeElement.querySelectorAll(
      '.chapter-rail__seg',
    ) as NodeListOf<HTMLButtonElement>;
    segments[2].click();
    const chips = fixture.nativeElement.querySelectorAll(
      '.chapter-chip',
    ) as NodeListOf<HTMLButtonElement>;
    chips[1].click();

    expect(seen).toEqual([1500, 600]);
  });

  it('still shows the chips when the media duration is not known yet', () => {
    const fixture = setup(CHAPTERS, 0);
    expect(fixture.nativeElement.querySelectorAll('.chapter-rail__seg').length).toBe(3);
    expect(fixture.nativeElement.querySelector('.chapter-rail__played')).toBeNull();
  });
});
