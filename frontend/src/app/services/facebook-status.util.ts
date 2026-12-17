import { FacebookStatus } from '../models/car-shopper.model';

/**
 * What About says about the Facebook sign-in, in one sentence.
 *
 * The three states are three different facts and a settings page must not blur
 * them: the APP's own credentials are missing (nothing can start), the app is
 * configured and nobody has signed in, or a person is signed in — with the
 * fourth, an expired token, which still NAMES whose token it was because "who
 * was signed in" and "is this token good" are different questions. `null` is
 * the shell having no such command, which is never "nobody signed in".
 */
export function facebookSentence(status: FacebookStatus | null): string {
  if (!status) return 'This build cannot report a Facebook sign-in — the shell has no such command.';
  if (!status.configured) {
    return 'No Facebook app yet — the Car shopper page takes the app ID and secret (Meta → App settings → Basic).';
  }
  if (status.signedIn) {
    const name = status.account?.name || 'a Facebook account';
    const scopes = status.scopes.length > 0 ? ` (${status.scopes.join(', ')})` : '';
    // It names Facebook, not just the person: this sentence is the tooltip on a
    // dashboard chip and the whole line of a settings row, and "Signed in as
    // TheDorey contributors" on a page full of rows does not say signed in TO WHAT.
    return `Signed in as ${name}${scopes} on Facebook. The token is stored on this machine and never shown again.`;
  }
  if (status.expired) {
    const name = status.account?.name || 'A Facebook account';
    return `${name} was signed in, but that token has expired — sign in again on the Car shopper page.`;
  }
  return 'The Facebook app is configured, and nobody is signed in yet.';
}

/**
 * What a liveness check answered, in one sentence.
 *
 * Shared by the Cars page's Check now and About's, so one press cannot be
 * described two ways on two surfaces. `detail` is the shell's own failure line
 * for a build that has no such command or refused the call.
 *
 * A refused token reads as the DROP it caused: the shell prunes it the moment
 * Meta says no, so a row still saying "signed in" would be the lie.
 */
export function facebookVerifySentence(
  status: FacebookStatus | null,
  detail: string | null = null,
): string {
  if (!status) return detail?.trim() || 'This build cannot check the Facebook session.';
  const name = status.account?.name?.trim() || 'your Facebook account';
  if (status.signedIn) {
    return `Facebook still answers for ${name} — the session is good, and its expiry has been refreshed from Meta.`;
  }
  if (status.expired) {
    return `Facebook no longer accepts ${name}'s token, so it was dropped. Signing in again is one press.`;
  }
  return 'There is no Facebook session to check — sign in on the Car shopper page.';
}

/**
 * The same state in a chip, for a page that is not About.
 *
 * Empty on a shell that cannot answer, and empty when no app exists yet: a
 * dashboard that nags about a page nobody has opened is noise, while "not
 * signed in" on a configured app is the one line that saves a trip to /cars to
 * find out why a Marketplace hand-off opened a login wall. The full sentence
 * (`facebookSentence`) is the chip's tooltip, so there is one copy of the truth.
 *
 * No glyph: the chip draws the account's own PICTURE when the shell carries one
 * and the car mark when it does not, so a label that led with an emoji would
 * print both.
 */
export function facebookChipLabel(status: FacebookStatus | null): string {
  if (!status || !status.configured) return '';
  if (status.signedIn) {
    const name = (status.account?.name ?? '').trim();
    return name ? `Signed in as ${name}` : 'Facebook signed in';
  }
  if (status.expired) return 'Facebook sign-in expired';
  return 'Facebook not signed in';
}

/**
 * The redirect the Meta dashboard has to list, character for character.
 * `null` on a shell that cannot answer: an invented URI would send somebody to
 * fix a dashboard entry that was never the problem.
 */
export function facebookRedirectLine(status: FacebookStatus | null): string | null {
  if (!status || !status.redirectUri) return null;
  return `${status.redirectUri} — register this exact redirect under Facebook Login → Settings.`;
}

/**
 * When the token runs out, only while that is worth acting on. A date weeks
 * away is noise on a settings page; under a week it is a renewal somebody can
 * do before a Marketplace search fails.
 */
export function facebookExpiryLine(status: FacebookStatus | null, now = Date.now()): string | null {
  const expires = status?.expiresAtMs ?? null;
  if (!status?.signedIn || !expires) return null;
  const days = Math.floor((expires - now) / 86_400_000);
  if (days < 0) return null;
  if (days === 0) return 'The token expires today — signing in again renews it for 60 days.';
  if (days < 7) return `The token expires in ${days} day${days === 1 ? '' : 's'}.`;
  return null;
}
