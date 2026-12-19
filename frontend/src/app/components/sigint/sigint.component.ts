import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';

import { AiAskComponent } from '../ai-ask/ai-ask.component';
import type { SigintReport } from '../../models/sigint.model';
import { NativeBridgeService } from '../../services/native-bridge.service';
import {
  barsFor,
  changedGroups,
  changedSentence,
  chartSummary,
  signalRows,
  surveyHeadline,
  surveyMeta,
  ticksFor,
} from '../../services/sigint.util';

/**
 * What the box's own receiver heard, plotted.
 *
 * `scripts/sigint.py survey` writes one snapshot per pass and the
 * `thedorey-sigint-survey` timer runs it hourly; this page reads the newest
 * one and the one before it through `sigint_surveys` (read-only, so it is safe
 * over the LAN and can never collide with a sweep or a recording). It is a
 * SPECTRUM rather than a map because a sweep has no bearing or position: the
 * only honest place for a frequency is a frequency axis, and a pin on the
 * world map would be one signal pretending to be somewhere.
 *
 * One read on open and on Refresh; nothing polls. A shell that predates the
 * command says so instead of drawing an empty band.
 */
@Component({
  selector: 'app-sigint',
  imports: [AiAskComponent],
  templateUrl: './sigint.component.html',
  styleUrl: './sigint.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SigintComponent implements OnInit {
  private readonly bridge = inject(NativeBridgeService);

  readonly report = signal<SigintReport | null>(null);
  readonly loaded = signal(false);
  readonly reading = signal(false);
  readonly message = signal<string | null>(null);
  /** A plain browser has no shell to read the record from. */
  readonly shell = this.bridge.isNative;
  private readonly nowMs = signal(Date.now());

  readonly bars = computed(() => barsFor(this.report()));
  readonly ticks = computed(() => ticksFor(this.report()));
  readonly headline = computed(() => surveyHeadline(this.report()));
  readonly meta = computed(() => surveyMeta(this.report(), this.nowMs()));
  readonly changes = computed(() => changedGroups(this.report()));
  readonly changeLine = computed(() => changedSentence(this.report()));
  readonly rows = computed(() => signalRows(this.report()));
  readonly chartLabel = computed(() => chartSummary(this.report()));

  /** What the AI panel sees: the survey's own headline, changes and signals. */
  readonly aiContext = computed(() => {
    const report = this.report();
    if (!report || !report.count) {
      return '';
    }
    const lines = [this.headline(), this.meta(), this.changeLine()];
    for (const group of this.changes()) {
      for (const row of group.rows) {
        lines.push(`${group.label}: ${row}`);
      }
    }
    for (const row of this.rows().slice(0, 40)) {
      lines.push(`${row.frequency} | ${row.service} | ${row.bandwidth} | ${row.level}`);
    }
    return lines.filter((line) => !!line && !!line.trim()).join('\n');
  });

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    if (!this.bridge.isNative) {
      this.loaded.set(true);
      return;
    }
    this.reading.set(true);
    this.message.set(null);
    try {
      const answer = await this.bridge.sigintSurveys();
      if (answer) {
        this.report.set(answer);
        this.nowMs.set(Date.now());
      } else {
        this.message.set(
          'This build cannot read the survey record — update the shell to see what the receiver found.',
        );
      }
    } catch (error) {
      this.message.set(`Could not read the survey record: ${(error as Error).message}`);
    } finally {
      this.loaded.set(true);
      this.reading.set(false);
    }
  }
}
