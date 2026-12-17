/**
 * OTA radio ↔ radio-browser.info logo matching, as pure logic.
 *
 * The OTA component knows stations only from the broadcast (frequency +
 * RDS PS / SIS name, e.g. "KJZZ"), while the Radio-Browser directory
 * (queried directly, `/stations/search?name=…`) carries a
 * favicon per directory entry. This util extracts a callsign-shaped token
 * from the OTA label and picks the directory row whose OWN name matches
 * it as a real token — containment of "Jazz" inside "Smooth Jazz 93.1"
 * must not hand the 92.6 MHz station a stranger's logo (2026-10-13).
 */

export interface LogoCandidate {
  name?: string | null;
  favicon?: string | null;
  votes?: number | null;
}

/** Candidate directory stations considered; requires a real favicon. */
export function faviconCandidates(
  stations: LogoCandidate[] | null | undefined,
): LogoCandidate[] {
  return (stations ?? []).filter(
    (s) => typeof s.favicon === 'string' && s.favicon.trim().length > 0,
  );
}

/**
 * Callsign-shaped search token from an OTA station's display label.
 * Broadcast names are things like "KJZZ", "94.1 KJZZ", "KJZZ HD1",
 * "JAZZ 91.9", possibly a manual rename. The directory's own search is a
 * substring match, so the token must be specific: 3–5 uppercase letters.
 * Returns '' when nothing callsign-shaped exists.
 */
export function callsignQuery(
  label: string | null | undefined,
): string {
  if (!label) {
    return '';
  }
  const tokens = label
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  const callsign = tokens.find((t) => /^[A-Z]{3,5}$/.test(t));
  return callsign ?? '';
}

/**
 * Best directory row for an OTA callsign: exact token equal first,
 * then token containment, then directory votes; requires a favicon.
 * Digits in the candidate name (frequencies) don't extend the call,
 * so "Jazz 91.9" containing "JAZZ" is containment (weak), not exact.
 */
export function pickBestLogoMatch(
  callsign: string,
  stations: LogoCandidate[] | null | undefined,
): string | null {
  const q = callsign.toUpperCase().trim();
  if (!q) {
    return null;
  }
  const tokenEquals = (name: string) =>
    name
      .toUpperCase()
      .split(/[^A-Z0-9]+/)
      .includes(q);
  const cands = faviconCandidates(stations).map((s) => ({
    station: s,
    name: (s.name ?? '').trim(),
    score:
      (tokenEquals(s.name ?? '') ? 3 : 0) +
      ((s.name ?? '').toUpperCase().includes(q) ? 1 : 0),
  }));
  // An exact/full-token match always wins; otherwise prefer containment
  // over nothing, votes break ties, and alphabetical keeps runs stable.
  cands.sort((a, b) =>
    b.score - a.score ||
    (b.station.votes ?? 0) - (a.station.votes ?? 0) ||
    a.name.localeCompare(b.name),
  );
  return cands[0]?.score >= 1 ? (cands[0].station.favicon ?? null) : null;
}
