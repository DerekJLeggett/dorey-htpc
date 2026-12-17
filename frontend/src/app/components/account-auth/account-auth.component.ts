import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';
import { ProxiedArtworkDirective } from '../../directives/proxied-artwork.directive';
import { RemoteQrComponent } from '../remote-qr/remote-qr.component';
import { TwitchDeviceStart, TwitchStatus, twitchConnectionChip } from '../../models/twitch.model';
import { SteamAccount } from '../../models/steam.model';

/**
 * Every account and key this app holds, in ONE place.
 *
 * These rows used to live on the Gaming page as well, which meant a credential
 * could be pasted on a TV with a remote, and a kiosk had to remember which page
 * owned which half of an app. `/gaming` now points here instead; this component
 * is rendered inside About → Connection & Storage and keeps the two ids the
 * page's anchors have always used (`#twitch-credentials-row`,
 * `#steam-key-row`).
 *
 * Three rules it carries from the rest of the app:
 *
 *  * A credential goes to the shell and nowhere else. The page reads back
 *    `configured` and never the value, and a saved key draws no input.
 *  * A sign-in that binds a listener on THIS box (Steam's OpenID) cannot be
 *    finished from a phone, and the row says so instead of showing a QR that
 *    could only mislead.
 *  * Twitch's Public-app flow IS phone-shaped — a code and an address — so the
 *    address is a QR a phone can scan. Steam's is not.
 */
@Component({
  selector: 'app-account-auth',
  standalone: true,
  imports: [ProxiedArtworkDirective, RemoteQrComponent],
  templateUrl: './account-auth.component.html',
  styleUrls: ['./account-auth.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AccountAuthComponent implements OnInit, OnDestroy {
  private readonly bridge = inject(NativeBridgeService);
  private readonly nativeMedia = inject(NativeMediaService);

  /** A plain browser has no shell to keep a token or a key; that is one
   *  sentence, not three failed buttons. */
  readonly shellless = computed(() => !this.nativeMedia.available);

  // ---- Twitch ------------------------------------------------------------
  readonly status = signal<TwitchStatus | null>(null);
  readonly configured = computed(() => this.status()?.configured === true);
  readonly twitchState = computed(() => twitchConnectionChip(this.status()));
  readonly needsAuthorization = computed(
    () => this.status()?.needsAuthorization === true,
  );

  readonly clientId = signal('');
  readonly secret = signal('');
  readonly showCredentials = signal(false);
  readonly saving = signal(false);
  readonly credentialNote = signal<string | null>(null);

  /** The code Twitch handed out, while somebody types it. */
  readonly device = signal<TwitchDeviceStart | null>(null);
  readonly authorizing = signal(false);
  readonly authorizeNote = signal<string | null>(null);
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  // ---- Steam -------------------------------------------------------------
  readonly steamKey = signal<boolean | null>(null);
  readonly steamKeyBusy = signal(false);
  readonly steamKeyNote = signal<string | null>(null);
  readonly steamAccount = signal<SteamAccount | null>(null);
  readonly steamSigningIn = signal(false);
  readonly steamAccountNote = signal<string | null>(null);
  private steamPoll: ReturnType<typeof setInterval> | null = null;

  ngOnInit(): void {
    void this.loadStatus();
    void this.loadSteamKey();
    void this.loadSteamAccount();
  }

  ngOnDestroy(): void {
    this.stopPolling();
    this.stopSteamPoll();
  }

  // ---- Twitch writes -----------------------------------------------------

  private async loadStatus(): Promise<void> {
    // Optional calls, like About's other credential rows: a shell that predates
    // a command (or a test double) must not take the whole storage panel down.
    const status = await (this.bridge.twitchStatus?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.status.set(status);
    if (status && !status.configured) this.showCredentials.set(true);
  }

  /**
   * Save (or clear) the app's credentials. An id ALONE is a complete Public
   * app: Twitch limits a Public client to the device code flow, so requiring a
   * secret it cannot have made a correct app unsaveable.
   */
  async saveCredentials(): Promise<void> {
    if (this.saving()) return;
    const id = this.clientId().trim();
    const secret = this.secret().trim();
    if (!id) {
      this.credentialNote.set(
        'The client id is needed — a Public app has only that, and Twitch gives it a code to type.',
      );
      return;
    }
    this.saving.set(true);
    const saved = await this.bridge.twitchClientSet(id, secret || null);
    this.saving.set(false);
    if (saved === null) {
      this.credentialNote.set(
        this.bridge.lastTwitchError ?? 'this build cannot save Twitch credentials',
      );
      return;
    }
    this.secret.set('');
    this.clientId.set('');
    this.showCredentials.set(!saved);
    this.credentialNote.set(
      saved
        ? secret
          ? 'Saved — this is a Confidential app, so the first search mints the app token with no sign-in.'
          : 'Saved — a Public app: press Authorize below and type the code on twitch.tv/activate once.'
        : 'Cleared.',
    );
    await this.loadStatus();
  }

  async clearCredentials(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    const cleared = await this.bridge.twitchClientSet(null, null);
    this.saving.set(false);
    if (cleared === null) {
      this.credentialNote.set(
        this.bridge.lastTwitchError ?? 'this build cannot clear Twitch credentials',
      );
      return;
    }
    this.stopPolling();
    this.device.set(null);
    this.showCredentials.set(true);
    this.credentialNote.set('Forgotten — nothing is read until a client id is saved again.');
    await this.loadStatus();
  }

  /**
   * Ask Twitch for a code, then poll for it.
   *
   * This is the whole sign-in for a Public app: no secret, no redirect, no
   * listener on this box. The code and its address stay on screen — the code IS
   * what a person needs — and the address is a QR a phone can scan.
   */
  async authorize(): Promise<void> {
    if (this.authorizing() || this.shellless()) return;
    this.authorizing.set(true);
    this.authorizeNote.set(null);
    const start = await this.bridge.twitchDeviceBegin();
    this.authorizing.set(false);
    if (start === null) {
      this.authorizeNote.set(
        this.bridge.lastTwitchError ?? 'this build cannot start a Twitch authorization',
      );
      return;
    }
    this.device.set(start);
    this.startPolling(start.interval);
  }

  private startPolling(seconds: number): void {
    this.stopPolling();
    const every = Math.max(2, Math.min(30, Math.floor(seconds || 5))) * 1000;
    this.pollTimer = setInterval(() => void this.pollDevice(), every);
    // One immediate check: somebody already on twitch.tv/activate can approve
    // faster than the first interval.
    void this.pollDevice();
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** The token is kept by the SHELL the moment Twitch answers with one, so an
   *  `authorized` here means searching works already. */
  async pollDevice(): Promise<void> {
    if (!this.device()) return;
    const answer = await this.bridge.twitchDevicePoll();
    if (answer === null) {
      this.stopPolling();
      this.authorizeNote.set(
        this.bridge.lastTwitchError ?? 'this build cannot check the Twitch authorization',
      );
      return;
    }
    this.status.set(answer.status);
    if (answer.state === 'authorized') {
      this.stopPolling();
      this.device.set(null);
      this.authorizeNote.set(answer.note);
      this.showCredentials.set(false);
      return;
    }
    if (answer.state === 'expired' || answer.state === 'denied') {
      this.stopPolling();
      this.device.set(null);
      this.authorizeNote.set(answer.note);
      return;
    }
    if (answer.note) this.authorizeNote.set(answer.note);
  }

  /** Forget the token, keeping the client id — one press, no re-typing. */
  async signOut(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    const done = await this.bridge.twitchSignOut();
    this.saving.set(false);
    if (done === null) {
      this.credentialNote.set(
        this.bridge.lastTwitchError ?? 'this build cannot sign out of Twitch',
      );
      return;
    }
    this.credentialNote.set('Signed out — the client id is kept, so authorizing again is one press.');
    await this.loadStatus();
  }

  /** Twitch hands out a bare host; an anchor needs a scheme. */
  activateUrl(uri: string | null | undefined): string {
    const raw = (uri ?? '').trim().replace(/^https?:\/\//i, '');
    return raw ? `https://${raw}` : 'https://www.twitch.tv/activate';
  }

  // ---- Steam writes ------------------------------------------------------

  private async loadSteamKey(): Promise<void> {
    const saved = await (this.bridge.steamKeyGet?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    // A shell that cannot answer leaves this null: the row says so instead of
    // claiming no key is saved.
    this.steamKey.set(typeof saved === 'boolean' ? saved : null);
  }

  async saveSteamKey(input: HTMLInputElement): Promise<void> {
    if (this.steamKeyBusy()) return;
    const value = input.value.trim();
    if (!value) {
      this.steamKeyNote.set('Paste the key from steamcommunity.com/dev/apikey.');
      return;
    }
    this.steamKeyBusy.set(true);
    const saved = await this.bridge.steamKeySet(value);
    this.steamKeyBusy.set(false);
    if (saved === null) {
      this.steamKeyNote.set(this.bridge.lastSteamError ?? 'this build cannot store the Steam key');
      return;
    }
    input.value = '';
    this.steamKey.set(saved);
    this.steamKeyNote.set(
      saved
        ? 'Saved — live player counts are read from Steam when a game is open.'
        : 'Cleared.',
    );
  }

  async clearSteamKey(): Promise<void> {
    if (this.steamKeyBusy()) return;
    this.steamKeyBusy.set(true);
    const cleared = await this.bridge.steamKeySet(null);
    this.steamKeyBusy.set(false);
    if (cleared === null) {
      this.steamKeyNote.set(this.bridge.lastSteamError ?? 'this build cannot clear the Steam key');
      return;
    }
    this.steamKey.set(false);
    this.steamKeyNote.set('Cleared — the store card still works; the player count does not.');
  }

  private async loadSteamAccount(): Promise<void> {
    if (this.shellless()) return;
    const account = await (this.bridge.steamAccount?.() ?? Promise.resolve(null)).catch(
      () => null,
    );
    this.steamAccount.set(account);
    if (account?.signedIn) {
      this.steamSigningIn.set(false);
      this.stopSteamPoll();
    }
  }

  /**
   * Start Steam's OpenID sign-in.
   *
   * Steam's own page gets the consent, then redirects to a loopback listener
   * the SHELL bound — which is why this is not a phone flow: the callback can
   * only land on this machine. A browser kiosk has no second window, so there
   * the sign-in takes the whole window and its callback page returns to About.
   */
  async signInWithSteam(): Promise<void> {
    if (this.steamSigningIn() || this.shellless()) return;
    this.steamSigningIn.set(true);
    this.steamAccountNote.set(null);
    const back = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(window.location.origin)
      ? `${window.location.origin}/about`
      : null;
    const begin = await this.bridge.steamOpenidBegin(back);
    if (!begin) {
      this.steamSigningIn.set(false);
      this.steamAccountNote.set(
        this.bridge.lastSteamError ?? 'this build cannot start a Steam sign-in',
      );
      return;
    }
    if (this.bridge.onKioskScreen()) {
      window.location.assign(begin.url);
      return;
    }
    const opened = await this.bridge.openExternal(begin.url);
    if (!opened) window.location.assign(begin.url);
    this.startSteamPoll();
  }

  private startSteamPoll(): void {
    this.stopSteamPoll();
    let tries = 0;
    this.steamPoll = setInterval(() => {
      tries += 1;
      if (tries > 100) {
        this.stopSteamPoll();
        this.steamSigningIn.set(false);
        this.steamAccountNote.set('Steam did not answer — press Sign in again.');
        return;
      }
      void this.loadSteamAccount();
    }, 3000);
  }

  private stopSteamPoll(): void {
    if (this.steamPoll !== null) {
      clearInterval(this.steamPoll);
      this.steamPoll = null;
    }
  }

  async signOutSteam(): Promise<void> {
    if (this.steamSigningIn()) return;
    this.steamSigningIn.set(true);
    const done = await this.bridge.steamSignOut();
    this.steamSigningIn.set(false);
    if (done === null) {
      this.steamAccountNote.set(
        this.bridge.lastSteamError ?? 'this build cannot sign out of Steam',
      );
      return;
    }
    await this.loadSteamAccount();
    this.steamAccountNote.set('Signed out of Steam on this box. The store card still works.');
  }

  hideThumb(event: Event): void {
    const image = event.target as HTMLImageElement | null;
    if (image) image.style.display = 'none';
  }
}
