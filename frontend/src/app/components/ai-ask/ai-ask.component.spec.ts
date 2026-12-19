import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';

import { AiAskComponent } from './ai-ask.component';
import { NativeBridgeService } from '../../services/native-bridge.service';

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('AiAskComponent', () => {
  let ask: ReturnType<typeof vi.fn>;

  function create(options: { desktop?: boolean; context?: string; preset?: string } = {}) {
    TestBed.configureTestingModule({
      imports: [AiAskComponent],
      providers: [
        {
          provide: NativeBridgeService,
          useValue: { isDesktop: options.desktop ?? true, ollamaAskContext: ask },
        },
      ],
    });
    const fixture = TestBed.createComponent(AiAskComponent);
    fixture.componentRef.setInput('heading', 'AI picks');
    fixture.componentRef.setInput('context', options.context ?? 'Show: Evening News');
    if (options.preset) {
      fixture.componentRef.setInput('defaultQuestion', options.preset);
    }
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    ask = vi.fn(async () => 'Record the documentary.');
  });

  it('sends the page context and the typed question, then shows the answer', async () => {
    const fixture = create({ preset: 'What should I record?' });
    const root = fixture.nativeElement as HTMLElement;
    const input = root.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('What should I record?');

    input.value = 'Which drama is best?';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();

    expect(ask).toHaveBeenCalledWith('Show: Evening News', 'Which drama is best?');
    expect(root.querySelector('.ai-ask__answer')?.textContent).toContain('Record the documentary.');
  });

  it('shows the shell error and no answer when the model cannot be reached', async () => {
    ask = vi.fn(async () => {
      throw 'ollama unreachable: connection refused';
    });
    const fixture = create({ preset: 'Is this on tonight?' });
    const root = fixture.nativeElement as HTMLElement;

    (root.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();

    expect(root.querySelector('.ai-ask__error')?.textContent).toContain('ollama unreachable');
    expect(root.querySelector('.ai-ask__answer')).toBeNull();
  });

  it('hides the panel in a plain browser and hides the form when there is no context', () => {
    const plain = create({ desktop: false });
    expect((plain.nativeElement as HTMLElement).querySelector('.ai-ask')).toBeNull();
    TestBed.resetTestingModule();

    const empty = create({ context: '   ' });
    const root = empty.nativeElement as HTMLElement;
    expect(root.querySelector('.ai-ask')).not.toBeNull();
    expect(root.querySelector('form')).toBeNull();
    expect(root.querySelector('.ai-ask__hint')).not.toBeNull();
  });
});
