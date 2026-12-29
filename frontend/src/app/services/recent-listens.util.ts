/** Lightweight, device-local audio history. Only store identifiers and
 * labels, never credentials, stream URLs or downloaded media. */
interface Listen {
  kind: 'music' | 'radio' | 'podcast';
  id: string;
  title: string;
  label: string;
  updated: number;
}

export function recentListens(profile: number): Listen[] {
  try {
    const rows = JSON.parse(localStorage.getItem('recent-listens:' + profile) || '[]');
    return Array.isArray(rows) ? rows.filter(r => r && ['music', 'radio', 'podcast'].includes(r.kind)
      && typeof r.id === 'string' && typeof r.title === 'string' && typeof r.label === 'string'
      && Number.isFinite(r.updated)).slice(0, 12) : [];
  } catch { return []; }
}

export function noteListen(kind: Listen['kind'], id: string, title: string, label: string): void {
  if (!title || !id) return;
  try {
    const profile = Number(localStorage.getItem('active_profile_id')) || 1;
    const next = recentListens(profile).filter(r => r.kind !== kind || r.id !== id);
    next.unshift({ kind, id, title, label, updated: Date.now() });
    localStorage.setItem('recent-listens:' + profile, JSON.stringify(next.slice(0, 12)));
  } catch { /* Private storage is optional. */ }
}
