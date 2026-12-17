import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';

import { NativeMediaService } from '../../services/native-media.service';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { SourceSynopsisComponent } from './source-synopsis.component';

const { eventHandlers } = vi.hoisted(() => ({
  eventHandlers: new Map<string, (payload: unknown) => void>(),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (payload: unknown) => void) => {
    eventHandlers.set(name, handler);
    return () => {
      eventHandlers.delete(name);
    };
  },
}));

const done = (over: Record<string, unknown> = {}) => ({
  sourceKind: 'article',
  sourceId: 'a1',
  state: 'done',
  synopsis: 'About chips.',
  conclusions: ['Supply will tighten'],
  intent: 'inform',
  tone: 'neutral',
  claims: [],
  model: 'llama3.2:3b',
  updatedMs: 1,
  ...over,
});

async function renderFixture(
  sourceAnalysis: ReturnType<typeof vi.fn>,
  kind: string | null = null,
  extra: Record<string, unknown> = {},
  shell = false,
) {
  TestBed.configureTestingModule({
    imports: [SourceSynopsisComponent],
    providers: [
      { provide: NativeMediaService, useValue: { sourceAnalysis, ...extra } },
      { provide: NativeBridgeService, useValue: { isNative: shell } },
    ],
  });
  const fixture = TestBed.createComponent(SourceSynopsisComponent);
  fixture.componentRef.setInput('sourceId', 'a1');
  fixture.componentRef.setInput('kind', kind);
  fixture.detectChanges();
  await fixture.whenStable();
  await new Promise((r) => setTimeout(r, 0));
  fixture.detectChanges();
  return { el: fixture.nativeElement as HTMLElement, fixture };
}

async function render(
  sourceAnalysis: ReturnType<typeof vi.fn>,
  kind: string | null = null,
  extra: Record<string, unknown> = {},
) {
  return (await renderFixture(sourceAnalysis, kind, extra)).el;
}

describe('SourceSynopsisComponent', () => {
  it('shows synopsis, labelled inference and chips', async () => {
    const el = await render(vi.fn().mockResolvedValue(done()), 'article');
    expect(el.textContent).toContain('About chips.');
    expect(el.textContent).toContain('Inferred conclusions');
    expect(el.textContent).toContain('inform');
  });

  it('renders nothing when the source is not analysed', async () => {
    const el = await render(vi.fn().mockResolvedValue(null), 'article');
    expect(el.querySelector('details')).toBeNull();
  });

  it('falls back to the episode kind when none is given', async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(done({ sourceKind: 'episode' }));
    const el = await render(fn);
    expect(fn).toHaveBeenCalledWith('episode', 'a1');
    expect(el.querySelector('details')).not.toBeNull();
  });

  it('shows stored claim checks with citations and the disclaimer', async () => {
    const checks = [
      {
        claim: 'Chip supply will tighten',
        verdict: 'corroborated',
        rationale: 'Another outlet agrees.',
        citations: [{ sourceKind: 'article', sourceId: 'b2', title: 'T', outlet: 'Wire', snippet: 'supply is tightening' }],
        model: 'm',
        generatedMs: 1,
      },
    ];
    const el = await render(vi.fn().mockResolvedValue(done()), 'article', {
      claimChecksGet: vi.fn().mockResolvedValue(checks),
    });
    expect(el.textContent).toContain('corroborated');
    expect(el.textContent).toContain('supply is tightening');
    expect(el.textContent).toContain('not a ruling');
  });

  it('runs the checks on demand', async () => {
    const run = vi.fn().mockResolvedValue([
      { claim: 'X', verdict: 'unverified', rationale: '', citations: [], model: null, generatedMs: 1 },
    ]);
    const el = await render(vi.fn().mockResolvedValue(done()), 'article', {
      claimChecksGet: vi.fn().mockResolvedValue([]),
      claimCheckRun: run,
    });
    (el.querySelector('.source-synopsis__check') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(run).toHaveBeenCalledWith('article', 'a1');
  });

  it('re-reads the stored checks when the fact-check worker files one', async () => {
    eventHandlers.clear();
    const checks = [
      {
        claim: 'Chip supply will tighten',
        verdict: 'corroborated',
        rationale: 'Another outlet agrees.',
        citations: [],
        model: 'm',
        generatedMs: 1,
      },
    ];
    const claimChecksGet = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(checks);
    const { el, fixture } = await renderFixture(
      vi.fn().mockResolvedValue(done()),
      'article',
      { claimChecksGet },
      true,
    );
    expect(el.textContent).not.toContain('corroborated');
    for (let i = 0; i < 50 && !eventHandlers.has('factcheck://updated'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(eventHandlers.has('factcheck://updated')).toBe(true);

    eventHandlers.get('factcheck://updated')?.({});
    await new Promise((r) => setTimeout(r, 0));
    fixture.detectChanges();
    expect(el.textContent).toContain('corroborated');
    expect(el.textContent).toContain('Chip supply will tighten');
  });
});
