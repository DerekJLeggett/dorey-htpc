import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import qrcode from 'qrcode-generator';

/**
 * A QR code for one URL, as a single SVG path.
 *
 * Exists so the kiosk can say "open this on your phone" without anyone typing
 * `http://192.0.2.107:8780/remote` into a phone. `qrcode-generator` is used
 * only for the MODULE MATRIX (error correction, masking and the format bits are
 * the parts that must not be re-invented); drawing is ours, so the result is
 * one `<path>` instead of a few hundred `<rect>` nodes — a Pi composites those
 * and a TV burns in whatever it is handed.
 *
 * Deterministic on purpose: the same URL always yields the same path (the
 * encoder picks the mask by penalty score), so it is safe to render on every
 * page visit and cheap to unit-test.
 */
@Component({
  selector: 'app-remote-qr',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg
      [attr.viewBox]="viewBox()"
      role="img"
      [attr.aria-label]="'QR code for ' + url()"
      shape-rendering="crispEdges"
      class="remote-qr"
    >
      <rect [attr.width]="size()" [attr.height]="size()" fill="#ffffff" />
      <path [attr.d]="path()" fill="#000000" />
    </svg>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .remote-qr {
        display: block;
        width: 100%;
        height: auto;
        max-width: 15rem;
        /* Scanners need the quiet zone to be part of the black-on-white area,
           and this one is 4 modules on every side (see the offsets below). */
        background: #ffffff;
        border-radius: 0.5rem;
      }
    `,
  ],
})
export class RemoteQrComponent {
  readonly url = input.required<string>();

  /** Quiet zone in modules: the spec requires 4, scanners notice less. */
  private readonly quiet = 4;

  /** One entry per dark module, in SVG units with the quiet zone added. */
  private readonly modulePath = computed(() => {
    const encoded = qrcode(0, 'M');
    encoded.addData(this.url());
    encoded.make();
    const count = encoded.getModuleCount();
    let path = '';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (!encoded.isDark(row, col)) {
          continue;
        }
        const x = col + this.quiet;
        const y = row + this.quiet;
        path += `M${x} ${y}h1v1h-1z`;
      }
    }
    return { count, path };
  });

  readonly size = computed(() => this.modulePath().count + this.quiet * 2);
  readonly viewBox = computed(() => `0 0 ${this.size()} ${this.size()}`);
  readonly path = computed(() => this.modulePath().path);
}
