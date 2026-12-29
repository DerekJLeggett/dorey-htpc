/** Match repeated show names in capture filenames to a single library tile. */
export function normalizeShowTitle(raw: string): string {
  const collapsed = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const tokens = collapsed ? collapsed.split(' ') : [];
  if (tokens.length >= 2 && tokens.length % 2 === 0) {
    const half = tokens.length / 2;
    const left = tokens.slice(0, half).join(' ');
    const right = tokens.slice(half).join(' ');
    if (left.toLowerCase() === right.toLowerCase()) { return left; }
  }
  return collapsed;
}

/** A double underscore can be punctuation inside a title. Strip only a
 * trailing segment that matches this capture's actual channel. */
export function captureTitle(raw: string, channel?: string | null): string {
  const split = raw.lastIndexOf('__');
  const clean = (value: string) => value.replace(/[_\s]+/g, ' ').trim();
  const suffix = split > 0 && channel &&
    clean(raw.slice(split + 2)).toLowerCase() === clean(channel).toLowerCase();
  return normalizeShowTitle(clean(suffix ? raw.slice(0, split) : raw));
}

export function showKey(title: string): string {
  return title.toLowerCase().replace(/[,\s]+/g, ' ').trim();
}
