import { TestBed } from '@angular/core/testing';
import { AccountAuthComponent } from './account-auth.component';
import { NativeBridgeService } from '../../services/native-bridge.service';
import { NativeMediaService } from '../../services/native-media.service';

const SIGNED_OUT = {
  signedIn: false,
  steamId: null,
  personaName: null,
  avatarUrl: null,
  profileUrl: null,
  presence: null,
  gameName: null,
  note: null,
};
const SIGNED_IN = {
  signedIn: true,
  steamId: '76561197960287930',
  personaName: 'Derek',
  avatarUrl: null,
  profileUrl: 'https://steamcommunity.com/profiles/76561197960287930',
  presence: 'in game: Dota 2',
  gameName: 'Dota 2',
  note: null,
};

function status(over: Record<string, unknown> = {}) {
  return {
    configured: true,
    canMint: true,
    needsAuthorization: false,
    connected: true,
    expiresAtMs: null,
    searchNote: '',
    note: null,
    ...over,
  };
}

/**
 * These rows used to live on the Gaming page; the assertions moved with them.
 *
 * What matters here is the same in both places: a saved credential draws no
 * field, a Public app is saveable with NO secret, and a sign-in says what it
 * can and cannot finish from this machine.
 */
describe('AccountAuthComponent', () => {
  let fixture: {
    componentInstance: AccountAuthComponent;
    nativeElement: HTMLElement;
    detectChanges(): void;
    whenStable(): Promise<unknown>;
  };
  let bridge: any;

  async function build(overrides: Record<string, unknown> = {}, shell = true): Promise<void> {
    bridge = {
      twitchStatus: vi.fn().mockResolvedValue(status()),
      twitchClientSet: vi.fn().mockResolvedValue(true),
      twitchDeviceBegin: vi.fn().mockResolvedValue(null),
      twitchDevicePoll: vi.fn().mockResolvedValue(null),
      twitchSignOut: vi.fn().mockResolvedValue(true),
      steamKeyGet: vi.fn().mockResolvedValue(false),
      steamKeySet: vi.fn().mockResolvedValue(true),
      steamAccount: vi.fn().mockResolvedValue(SIGNED_OUT),
      steamOpenidBegin: vi.fn().mockResolvedValue(null),
      steamSignOut: vi.fn().mockResolvedValue(true),
      openExternal: vi.fn().mockResolvedValue(true),
      onKioskScreen: vi.fn().mockReturnValue(false),
      lastTwitchError: null,
      lastSteamError: null,
      ...overrides,
    };
    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [AccountAuthComponent],
      providers: [
        { provide: NativeBridgeService, useValue: bridge },
        { provide: NativeMediaService, useValue: { available: shell } },
      ],
    }).compileComponents();
    const created = TestBed.createComponent(AccountAuthComponent);
    await created.whenStable();
    created.detectChanges();
    fixture = created as never;
  }

  const text = (): string => fixture.nativeElement.textContent ?? '';
  const query = (selector: string): Element | null => fixture.nativeElement.querySelector(selector);

  it('draws the shell’s state, and keeps the saved pair out of a field', async () => {
    await build();
    expect(query('#twitch-credentials-row input[type="password"]')).toBeNull();
    expect(text()).toContain('Connected');
    // The row's sentence is the shell's own summary, not the page's guess.
    expect(text()).toContain('Twitch');
  });

  it('asks for the pair when the box has none', async () => {
    await build({
      twitchStatus: vi
        .fn()
        .mockResolvedValue(status({ configured: false, connected: false, note: 'Twitch is not connected yet.' })),
    });
    expect(query('#twitch-credentials-row input[aria-label="Twitch client id"]')).not.toBeNull();
    expect(query('#twitch-credentials-row input[type="password"]')).not.toBeNull();
    expect(text()).toContain('not connected yet');
  });

  /// A Public app has ONLY a client id. The form used to refuse it without a
  /// secret, which is exactly the credential Twitch does not give it.
  it('saves a client id with no secret, because a Public app has none', async () => {
    await build({
      twitchStatus: vi.fn().mockResolvedValue(
        status({ configured: false, connected: false, canMint: false, needsAuthorization: false }),
      ),
    });
    const component = fixture.componentInstance;
    component.clientId.set('abc123');
    await component.saveCredentials();
    expect(bridge.twitchClientSet).toHaveBeenCalledWith('abc123', null);
    expect(component.credentialNote()).toContain('Public');
  });

  /// The device flow is the whole sign-in for a Public app — and it is the flow
  /// a PHONE can finish, which is why the address gets a QR beside the code.
  it('shows the code with a QR a phone can scan', async () => {
    await build({
      twitchStatus: vi.fn().mockResolvedValue(
        status({ connected: false, canMint: false, needsAuthorization: true }),
      ),
      twitchDeviceBegin: vi.fn().mockResolvedValue({
        userCode: 'ABCD1234',
        verificationUri: 'twitch.tv/activate',
        expiresIn: 1800,
        interval: 300,
      }),
      twitchDevicePoll: vi.fn().mockResolvedValue({
        state: 'pending',
        note: null,
        status: status({ connected: false, canMint: false, needsAuthorization: true }),
      }),
    });
    expect(query('#twitch-credentials-row .auth__device button')).not.toBeNull();
    await fixture.componentInstance.authorize();
    fixture.detectChanges();

    expect(text()).toContain('ABCD1234');
    const link = query('#twitch-credentials-row .auth__link') as HTMLAnchorElement | null;
    expect(link?.getAttribute('href')).toBe('https://twitch.tv/activate');
    // The QR is the phone's route to the same address, drawn only while there
    // is a code worth typing.
    expect(query('#twitch-credentials-row .auth__qr svg')).not.toBeNull();
    fixture.componentInstance.ngOnDestroy();
  });

  /// The key is the machine's, so the panel hands a pasted value straight to
  /// the shell and never holds it afterwards.
  it('saves a Steam key, and clears the field it came in', async () => {
    await build({ steamKeyGet: vi.fn().mockResolvedValue(false) });
    const input = query('#steam-key-row input[aria-label="Steam Web API key"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    input.value = '0123456789ABCDEF0123456789abcdef';
    await fixture.componentInstance.saveSteamKey(input);
    fixture.detectChanges();
    expect(bridge.steamKeySet).toHaveBeenCalledWith('0123456789ABCDEF0123456789abcdef');
    expect(input.value).toBe('');
    expect(text()).toContain('Saved');
    expect(query('#steam-key-row input[aria-label="Steam Web API key"]')).toBeNull();
  });

  /// OpenID gives an IDENTITY, and the profile under it is the machine's key
  /// reading it. The panel draws both and never handles a token.
  it('draws the Steam account, with the presence the shell read', async () => {
    await build({ steamAccount: vi.fn().mockResolvedValue(SIGNED_IN) });
    fixture.detectChanges();
    expect(query('#steam-key-row .auth__account')).not.toBeNull();
    expect(text()).toContain('Derek');
    expect(text()).toContain('in game: Dota 2');
    expect(text()).toContain('Steam profile');
  });

  /// Steam's callback lands on THIS box's loopback, so the row says a phone
  /// cannot finish it — the one thing a QR would have wrongly promised.
  it('starts a Steam sign-in in the browser, and says where its callback lands', async () => {
    await build({
      steamOpenidBegin: vi.fn().mockResolvedValue({
        url: 'https://steamcommunity.com/openid/login?openid.mode=checkid_setup',
        redirectUri: 'http://localhost:8785/steam/callback',
      }),
    });
    expect(text()).toContain('loopback');
    await fixture.componentInstance.signInWithSteam();
    expect(bridge.steamOpenidBegin).toHaveBeenCalled();
    expect(bridge.openExternal).toHaveBeenCalledWith(
      'https://steamcommunity.com/openid/login?openid.mode=checkid_setup',
    );
    fixture.componentInstance.ngOnDestroy();
  });

  it('says a plain browser has no shell to keep a credential', async () => {
    await build({}, false);
    expect(text()).toContain('browser tab');
  });
});
