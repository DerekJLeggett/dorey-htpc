import { FacebookStatus } from '../models/car-shopper.model';
import {
  facebookChipLabel,
  facebookExpiryLine,
  facebookRedirectLine,
  facebookSentence,
  facebookVerifySentence,
} from './facebook-status.util';

function status(partial: Partial<FacebookStatus>): FacebookStatus {
  return {
    configured: true,
    signedIn: false,
    account: null,
    expiresAtMs: null,
    expired: false,
    scopes: [],
    redirectUri: 'http://127.0.0.1:8781/facebook/callback',
    marketplaceNote: 'Facebook does not let an app read Marketplace listings.',
    note: null,
    ...partial,
  };
}

describe('facebookSentence', () => {
  it('keeps "this build cannot say" apart from "nobody signed in"', () => {
    expect(facebookSentence(null)).toContain('has no such command');
    expect(facebookSentence(status({ configured: false }))).toContain('No Facebook app yet');
    expect(facebookSentence(status({}))).toContain('nobody is signed in yet');
  });

  it('names the account and what it was granted', () => {
    const sentence = facebookSentence(
      status({
        signedIn: true,
        account: { id: '42', name: 'TheDorey contributors', email: null, pictureUrl: null },
        scopes: ['public_profile', 'email'],
      }),
    );
    expect(sentence).toContain('Signed in as TheDorey contributors');
    expect(sentence).toContain('public_profile, email');
    expect(sentence).toContain('never shown again');
  });

  it('still names the account whose token expired, and says what to do', () => {
    const sentence = facebookSentence(
      status({
        expired: true,
        account: { id: '42', name: 'TheDorey contributors', email: null, pictureUrl: null },
      }),
    );
    expect(sentence).toContain('TheDorey contributors was signed in');
    expect(sentence).toContain('expired');
    expect(sentence).toContain('Car shopper page');
  });
});

describe('facebookVerifySentence', () => {
  const account = { id: '42', name: 'TheDorey contributors', email: null, pictureUrl: null };

  it('says the session is good and what Meta just refreshed', () => {
    const sentence = facebookVerifySentence(status({ signedIn: true, account }));
    expect(sentence).toContain('still answers for TheDorey contributors');
    expect(sentence).toContain('refreshed');
  });

  it('describes the DROP a refused token caused, and how little re-signing costs', () => {
    // The shell prunes the token the moment Meta refuses it, so this is the
    // state the row repaints into — not "signed in, still checking".
    const sentence = facebookVerifySentence(status({ expired: true, account }));
    expect(sentence).toContain("no longer accepts TheDorey contributors's token");
    expect(sentence).toContain('dropped');
    expect(sentence).toContain('one press');
  });

  it('keeps "no such command" apart from "nothing to check"', () => {
    expect(facebookVerifySentence(null)).toContain('cannot check');
    expect(facebookVerifySentence(null, 'the host refused it')).toBe('the host refused it');
    expect(facebookVerifySentence(status({}))).toContain('no Facebook session to check');
  });
});

describe('facebookChipLabel', () => {
  it('says nothing on a shell that cannot answer, nor before an app exists', () => {
    expect(facebookChipLabel(null)).toBe('');
    expect(facebookChipLabel(status({ configured: false }))).toBe('');
  });

  it('names the account when there is one, and the state when there is not', () => {
    expect(facebookChipLabel(status({}))).toBe('Facebook not signed in');
    expect(facebookChipLabel(status({ expired: true }))).toBe('Facebook sign-in expired');
    expect(
      facebookChipLabel(
        status({
          signedIn: true,
          account: { id: '42', name: 'TheDorey contributors', email: null, pictureUrl: null },
        }),
      ),
    ).toBe('Signed in as TheDorey contributors');
    // A session whose profile fetch answered no name is still a signed-in one.
    expect(facebookChipLabel(status({ signedIn: true, account: null }))).toBe(
      'Facebook signed in',
    );
    // No glyph in the label: the chip draws the account's PICTURE when the shell
    // carries one and the car mark when it does not, so an emoji here would
    // print both beside each other.
    expect(facebookChipLabel(status({ signedIn: true }))).not.toContain('🚗');
  });
});

describe('facebookRedirectLine', () => {
  it('quotes the exact redirect the dashboard must list', () => {
    expect(facebookRedirectLine(status({}))).toContain(
      'http://127.0.0.1:8781/facebook/callback',
    );
    expect(facebookRedirectLine(status({}))).toContain('Facebook Login');
  });

  it('says nothing on a shell that cannot answer, and nothing for a blank URI', () => {
    expect(facebookRedirectLine(null)).toBeNull();
    expect(facebookRedirectLine(status({ redirectUri: '' }))).toBeNull();
  });
});

describe('facebookExpiryLine', () => {
  const now = 1_800_000_000_000;

  it('only speaks up inside the week where a renewal is worth doing', () => {
    expect(facebookExpiryLine(status({ signedIn: true, expiresAtMs: now + 2 * 86_400_000 }), now)).toBe(
      'The token expires in 2 days.',
    );
    expect(facebookExpiryLine(status({ signedIn: true, expiresAtMs: now + 86_400_000 }), now)).toBe(
      'The token expires in 1 day.',
    );
    expect(
      facebookExpiryLine(status({ signedIn: true, expiresAtMs: now + 30 * 86_400_000 }), now),
    ).toBeNull();
  });

  it('warns today rather than "in 0 days", and says nothing for a session with no expiry', () => {
    expect(facebookExpiryLine(status({ signedIn: true, expiresAtMs: now + 60_000 }), now)).toContain(
      'expires today',
    );
    expect(facebookExpiryLine(status({ signedIn: true, expiresAtMs: null }), now)).toBeNull();
    expect(facebookExpiryLine(status({ signedIn: false, expiresAtMs: now }), now)).toBeNull();
    expect(facebookExpiryLine(null, now)).toBeNull();
  });
});
