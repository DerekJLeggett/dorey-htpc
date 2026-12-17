/**
 * Where a channel's guide came from — or why it has none.
 *
 * The IPTV guide has exactly one provider now: the local Schedules Direct
 * capture's streaming lineups. A favorite whose station none of those lineups
 * carries has NO rows, and a bare empty grid row reads like a broken app; the
 * shell annotates every row with `guideSource` / `guideGap` so the row can
 * name its own answer instead.
 */

/** The provenance fields the shell puts on a guide row. */
export interface GuideProvenance {
  guideSource?: string | null;
  guideGap?: string | null;
}

/**
 * One short label for the row's guide, or null when the row carries no
 * provenance at all (a browser/LAN row synthesized elsewhere).
 */
export function guideProvenanceLabel(row: GuideProvenance | null | undefined): string | null {
  const source = (row?.guideSource ?? '').trim();
  if (source) {
    return source;
  }
  const gap = (row?.guideGap ?? '').trim();
  return gap ? `No guide — ${gap}` : null;
}

/**
 * Tooltip for the row's source icon: the delivery path (tuner vs internet)
 * followed by the guide provenance. A blank guide is the question this
 * answers, so the reason travels with it.
 */
export function channelSourceTitle(
  ota: boolean,
  row: GuideProvenance | null | undefined,
): string {
  const path = ota
    ? 'OTA — over-the-air broadcast received via your tuner'
    : 'IPTV — internet-delivered channel';
  const source = (row?.guideSource ?? '').trim();
  if (source) {
    return `${path} · Guide: ${source}`;
  }
  const gap = (row?.guideGap ?? '').trim();
  return gap ? `${path} · No guide: ${gap}` : path;
}

/**
 * The gap cell's reason, or null when the row has no rows but also no reason
 * (a row the shell never collected an answer for).
 */
export function guideGapReason(row: GuideProvenance | null | undefined): string | null {
  const gap = (row?.guideGap ?? '').trim();
  return gap ? gap : null;
}
