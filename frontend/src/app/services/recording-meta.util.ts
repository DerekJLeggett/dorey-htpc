/** EPG enrichment captured at schedule time (the DVR store has no columns for it). */
export interface RecordingMeta {
  sdProgramId?: string | null;
  cast?: string[];
  iconUrl?: string | null;
}

const KEY = 'recording-meta:';

export function saveRecordingMeta(scheduleId: string, meta: RecordingMeta): void {
  try {
    localStorage.setItem(KEY + scheduleId, JSON.stringify(meta));
  } catch { /* storage full/unavailable */ }
}

export function loadRecordingMeta(scheduleId: string): RecordingMeta | null {
  try {
    const raw = localStorage.getItem(KEY + scheduleId);
    return raw ? (JSON.parse(raw) as RecordingMeta) : null;
  } catch {
    return null;
  }
}
