import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';

import { NativeBridgeService } from '../../services/native-bridge.service';
import { RemoteAction, remoteKeyName } from '../../services/remote-key.service';
import { isLanClient } from '../../services/platform-info';
import { RemoteQrComponent } from '../remote-qr/remote-qr.component';
import type { DesktopApp } from '../../models/desktop-app.model';

/**
 * A phone in place of a TV remote.
 *
 * Built for media-box's tuner, whose IR receiver the `em28xx` driver refuses
 * ("Remote control support is not available for this card"), so no button on
 * the bundled remote can ever reach the app. Any device on the LAN can press
 * these instead: each button sends a `remote_key` command to the host, the
 * host emits `remote://key`, and its own screen turns that into the same
 * synthetic keydown a TV would have sent (see `remote-key.service.ts`).
 *
 * Opened ON the box (the shell, not a LAN tab) it shows a QR code instead of
 * being useful: that page exists so a phone can find it without anyone typing
 * an address into a phone.
 */
@Component({
  selector: 'app-remote',
  standalone: true,
  imports: [RemoteQrComponent],
  templateUrl: './remote.component.html',
  styleUrls: ['./remote.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RemoteComponent implements OnInit {
  private bridge = inject(NativeBridgeService);

  /** The last button pressed, and what the shell made of it. */
  readonly lastAction = signal<RemoteAction | null>(null);
  readonly lastKey = computed(() => {
    const action = this.lastAction();
    return action ? remoteKeyName(action) : null;
  });
  readonly error = signal<string | null>(null);
  /** Apps the host may start, and the shell's answer to the last press. */
  readonly apps = signal<DesktopApp[]>([]);
  readonly launching = signal<string | null>(null);
  /** The shell's answer to the last launch OR close press ("Closed X."). */
  readonly launched = signal<string | null>(null);
  readonly closing = signal<string | null>(null);
  readonly launchError = signal<string | null>(null);

  /** True only on the machine's own screen — never on the phone itself. */
  readonly onThisMachine = signal(false);
  readonly remoteUrl = signal<string | null>(null);

  ngOnInit(): void {
    // `isLanClient` is the difference between the box (where this page is a
    // signpost to the phone) and a browser that already IS the phone.
    const here = this.bridge.isDesktop && !isLanClient();
    this.onThisMachine.set(here);
    // The app row is for the PHONE as much as for the box: it asks the host
    // what it can start, and the press runs there. Loaded before the QR's own
    // early return, because a phone never draws that card.
    void this.loadApps();
    if (!here) {
      return;
    }
    void this.bridge.lanRemoteUrl().then((url) => this.remoteUrl.set(url));
  }

  /**
   * The apps the shell's allowlist can start on this machine (Steam, Steam
   * Link). A READ, so the phone can ask it: the host owns the list and the
   * press, and the page can never name a program.
   */
  private async loadApps(): Promise<void> {
    this.apps.set(await this.bridge.desktopApps());
  }

  /**
   * Start one allowlisted app on the BOX. The window appears on the host's own
   * screen — this page is the remote that asks for it, which is the whole point
   * on a kiosk whose IR receiver the kernel refuses.
   */
  async launch(app: DesktopApp): Promise<void> {
    this.launching.set(app.id);
    this.launchError.set(null);
    const answer = await this.bridge.desktopAppLaunch(app.id);
    this.launching.set(null);
    if (answer === null) {
      this.launchError.set(
        this.bridge.lastDesktopAppError ?? `${app.label} did not start`,
      );
      return;
    }
    this.launched.set(answer);
  }

  /**
   * Close one allowlisted app on the box. A kiosk's compositor (`cage`) shows
   * a single surface and cannot Alt-Tab, so a full-screen Steam Link has no way
   * out of its own — this press is that way, and it is idempotent: a second
   * press answers "was not running" instead of pretending it closed anything.
   */
  async close(app: DesktopApp): Promise<void> {
    this.closing.set(app.id);
    this.launchError.set(null);
    const answer = await this.bridge.desktopAppStop(app.id);
    this.closing.set(null);
    if (answer === null) {
      this.launchError.set(
        this.bridge.lastDesktopAppError ?? `${app.label} did not close`,
      );
      return;
    }
    this.launched.set(answer);
  }

  /**
   * Send one button press. Never awaited by the template on purpose: a D-pad
   * has to stay pressable while the previous press is still on the wire.
   */
  press(action: RemoteAction): Promise<void> {
    this.lastAction.set(action);
    this.error.set(null);
    return this.bridge
      .remoteKey(action)
      .then((result) => {
        if (!result.ok) {
          this.error.set(result.error);
        }
      })
      .catch((err: unknown) => {
        this.error.set(err instanceof Error ? err.message : String(err));
      });
  }
}
