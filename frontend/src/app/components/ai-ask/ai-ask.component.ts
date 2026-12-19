import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';

import { NativeBridgeService } from '../../services/native-bridge.service';

/**
 * The shared "Ask AI" panel for pages that have facts but no model yet (TV
 * guide show details, Coming up, Gaming, the signal survey).
 *
 * It sends only what the page already shows as CONTEXT plus the person's
 * question to the local Ollama model (`ollama_ask_context`), so the answer is
 * grounded on the visible facts and never calls an outside service. Hidden in
 * a plain browser with no shell, the same rule the radio bar uses.
 */
@Component({
  selector: 'app-ai-ask',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (available) {
      <section class="ai-ask" [attr.aria-label]="heading()">
        <div class="ai-ask__head">
          <h3 class="ai-ask__title">✨ {{ heading() }}</h3>
          <span class="ai-ask__badge">Local AI</span>
        </div>
        @if (!hasContext()) {
          <p class="ai-ask__hint">{{ emptyHint() }}</p>
        } @else {
          <form class="ai-ask__form" (submit)="ask($event)">
            <label class="ai-ask__field">
              <span class="ai-ask__label">Question</span>
              <input
                class="ai-ask__input"
                type="text"
                [value]="question()"
                [placeholder]="placeholder()"
                [disabled]="busy()"
                (input)="onInput($event)"
              />
            </label>
            <button
              type="submit"
              class="ai-ask__btn"
              [disabled]="busy() || !question().trim()"
            >
              {{ busy() ? 'Thinking…' : 'Ask AI' }}
            </button>
          </form>
          @if (error(); as err) {
            <p class="ai-ask__error" role="alert">{{ err }}</p>
          }
          @if (answer(); as text) {
            <div class="ai-ask__answer" role="status" aria-live="polite">{{ text }}</div>
          }
          <p class="ai-ask__note">
            Answered by your local Ollama model from this page's facts only.
          </p>
        }
      </section>
    }
  `,
  styles: [`
    .ai-ask {
      margin: 0.75rem 0;
      padding: 0.75rem 0.9rem;
      border: 1px solid var(--border-color, #333);
      border-radius: 0.5rem;
      background: var(--bg-secondary, rgba(255, 255, 255, 0.04));
      color: var(--text-primary, inherit);
    }
    .ai-ask__head {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      flex-wrap: wrap;
    }
    .ai-ask__title {
      margin: 0;
      font-size: 0.95rem;
      font-weight: 600;
    }
    .ai-ask__badge {
      border: 1px solid currentColor;
      border-radius: 999px;
      padding: 0 0.5rem;
      font-size: 0.72rem;
      opacity: 0.75;
    }
    .ai-ask__hint,
    .ai-ask__note {
      margin: 0.4rem 0 0;
      font-size: 0.78rem;
      color: var(--text-secondary, #aaa);
    }
    .ai-ask__form {
      display: flex;
      align-items: flex-end;
      gap: 0.5rem;
      flex-wrap: wrap;
      margin-top: 0.5rem;
    }
    .ai-ask__field {
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
      flex: 1 1 16rem;
      min-width: 0;
    }
    .ai-ask__label {
      font-size: 0.75rem;
      color: var(--text-secondary, #aaa);
    }
    .ai-ask__input {
      width: 100%;
      box-sizing: border-box;
      min-height: 2.5rem;
      padding: 0.35rem 0.6rem;
      border: 1px solid var(--border-color, #555);
      border-radius: 0.4rem;
      background: var(--bg-primary, #111);
      color: var(--text-primary, inherit);
      font: inherit;
      font-size: 0.9rem;
    }
    .ai-ask__btn {
      min-height: 2.5rem;
      padding: 0.35rem 0.9rem;
      border: 1px solid var(--border-color, #555);
      border-radius: 0.4rem;
      background: var(--bg-secondary, #222);
      color: var(--text-primary, inherit);
      font: inherit;
      font-size: 0.85rem;
      cursor: pointer;
    }
    .ai-ask__btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .ai-ask__btn:focus-visible,
    .ai-ask__input:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 2px;
    }
    .ai-ask__answer {
      margin-top: 0.6rem;
      padding: 0.5rem 0.65rem;
      border-left: 3px solid currentColor;
      font-size: 0.9rem;
      line-height: 1.45;
      white-space: pre-line;
    }
    .ai-ask__error {
      margin: 0.6rem 0 0;
      color: #ff8a80;
      font-size: 0.85rem;
    }
  `],
})
export class AiAskComponent {
  private readonly bridge = inject(NativeBridgeService);

  /** Panel title, e.g. "AI recording picks". */
  readonly heading = input('Ask AI');
  /** What this page shows, as plain text. Empty hides the form. */
  readonly context = input.required<string>();
  readonly placeholder = input('Ask a question about this page…');
  /** A suggested first question, used until the person types their own. */
  readonly defaultQuestion = input('');
  readonly emptyHint = input('There is nothing on this page to ask about yet.');

  /** The local model lives on the host; a plain browser has none. */
  readonly available = this.bridge.isDesktop;

  readonly question = signal('');
  readonly busy = signal(false);
  readonly answer = signal<string | null>(null);
  readonly error = signal<string | null>(null);

  readonly hasContext = computed(() => this.context().trim().length > 0);

  private readonly touched = signal(false);
  private lastContext: string | null = null;

  constructor() {
    effect(() => {
      const preset = this.defaultQuestion();
      if (preset && !this.touched()) {
        this.question.set(preset);
      }
    });
    // A new selection is a new question: an old answer must not sit beside it.
    effect(() => {
      const current = this.context();
      if (this.lastContext !== null && current !== this.lastContext) {
        this.answer.set(null);
        this.error.set(null);
      }
      this.lastContext = current;
    });
  }

  onInput(event: Event): void {
    this.touched.set(true);
    this.question.set((event.target as HTMLInputElement).value);
  }

  async ask(event?: Event): Promise<void> {
    event?.preventDefault();
    const question = this.question().trim();
    const context = this.context().trim();
    if (!question || !context || this.busy()) {
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.answer.set(null);
    try {
      const out = await this.bridge.ollamaAskContext(context, question);
      const text = (out ?? '').trim();
      this.answer.set(text || 'The model gave an empty answer.');
    } catch (error) {
      this.answer.set(null);
      this.error.set(this.errorText(error));
    } finally {
      this.busy.set(false);
    }
  }

  private errorText(error: unknown): string {
    if (typeof error === 'string' && error.trim()) {
      return error;
    }
    if (error instanceof Error && error.message.trim()) {
      return error.message;
    }
    if (error && typeof error === 'object' && 'message' in error) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) {
        return message;
      }
    }
    return 'The AI request failed. Check that Ollama is running in About.';
  }
}
