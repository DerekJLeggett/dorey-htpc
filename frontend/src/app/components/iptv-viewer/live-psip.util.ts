import { LivePsipChannel, LivePsipSnapshot } from '../../services/native-media.service';

/**
 * Standalone "major.minor" token match. Substring matching is wrong here:
 * "13.1" contains "3.1", which would hand a sibling channel's now/next to
 * the tuned station.
 */
function hasVchannelToken(haystack: string, vchannel: string): boolean {
  const escaped = vchannel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^0-9.])${escaped}([^0-9]|$)`).test(haystack);
}

/**
 * Callsign comparison key: PSIP spells it "KFPH-CD" while a Schedules Direct
 * station id is "KFPHCD.us@SD", so punctuation and case can never be part of
 * the comparison — a strict match sent the KFPH-CD viewer row to the mux's
 * first channel (KTVW-DT), labelling the player with a sister station.
 */
function callsignKey(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/**
 * Pick the PSIP row for the channel the viewer is watching. A live mux
 * carries 3-7 virtual channels, so the first row is often a SIBLING (e.g.
 * 33.2 when 33.1 was clicked). Match the broadcast callsign or the
 * "major.minor" label against the app's channel name; fall back to the first
 * row only when nothing matches (a manually renamed station).
 */
export function pickPsipChannel(
  snapshot: LivePsipSnapshot | null | undefined,
  ...labels: Array<string | null | undefined>
): LivePsipChannel | null {
  const channels = snapshot?.channels ?? [];
  if (channels.length === 0) {
    return null;
  }
  const haystack = labels
    .filter((label): label is string => typeof label === 'string' && label.trim().length > 0)
    .join(' ')
    .toUpperCase();
  if (haystack) {
    const haystackKey = callsignKey(haystack);
    const match = channels.find((channel) => {
      const shortName = (channel.shortName ?? '').trim().toUpperCase();
      const shortNameKey = callsignKey(shortName);
      const vchannel = (channel.vchannel ?? '').trim();
      return (
        (shortName.length > 1 && haystack.includes(shortName)) ||
        // Callsigns of 4+ characters only: three-letter brands (HSN, QVC)
        // would otherwise match anything that contains them.
        (shortNameKey.length >= 4 && haystackKey.includes(shortNameKey)) ||
        (vchannel.length > 0 && hasVchannelToken(haystack, vchannel))
      );
    });
    if (match) {
      return match;
    }
  }
  return channels[0] ?? null;
}

/**
 * Human label for an event's distance from now. PSIP only gives the station
 * clock, so the UI speaks in relative terms.
 */
export function formatPsipStarts(startsInSeconds: number): string {
  if (!Number.isFinite(startsInSeconds)) {
    return '';
  }
  if (startsInSeconds <= 0) {
    return 'now';
  }
  if (startsInSeconds < 60) {
    return 'in <1 min';
  }
  const minutes = Math.round(startsInSeconds / 60);
  if (minutes < 60) {
    return `in ${minutes} min`;
  }
  const hours = Math.round(minutes / 60);
  return `in ${hours} h`;
}
