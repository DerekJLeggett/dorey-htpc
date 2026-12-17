/**
 * SD-sidecar image payloads are base64 strings the Tauri shell inlines into
 * commands (sdEpgProgramDetail artwork/cast/celebrity records) that the
 * frontend turns into `data:` URLs. They must be genuine image bytes before
 * they become `<img>` sources: `scripts/sd-fetch-artwork.py` once saved
 * Schedules Direct API error envelopes (JSON, e.g. code 5002
 * MAX_IMAGE_DOWNLOADS answered with HTTP 200) as `*.jpg` in the sidecar, and
 * those corrupt bytes used to ride the command result out as broken images.
 * In the show-details modal the misplaced data-URL even got recomposed into
 * `/api/epg/artwork//jpeg;base64,…` the LAN shim proxies as `/__lan/proxy`
 * (thedorey.com 404 — 2026-10-12 episode-artwork report). Verify the magic
 * bytes here and refuse non-image payloads.
 */

export type ImageKind = 'jpeg' | 'png' | 'gif' | 'webp' | null;

/** sniffs the leading base64 bytes and returns the detected image kind */
export function imageKindOf(dataBase64: string | null | undefined): ImageKind {
  if (!dataBase64 || dataBase64.length < 8) {
    return null;
  }
  let prefix = '';
  try {
    prefix = atob(dataBase64.slice(0, 16));
  } catch {
    return null;
  }
  const b = new Uint8Array(prefix.length);
  for (let i = 0; i < prefix.length; i++) {
    b[i] = prefix.charCodeAt(i);
  }
  const starts = (...sig: number[]) => sig.every((v, i) => b[i] === v);
  if (starts(0xff, 0xd8, 0xff)) return 'jpeg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'gif'; // GIF87a / GIF89a
  if (b.length >= 12 && starts(0x52, 0x49, 0x46, 0x46)) {
    const webp = String.fromCharCode(b[8], b[9], b[10], b[11]) === 'WEBP';
    return webp ? 'webp' : null;
  }
  return null;
}

/**
 * data: URL only when the payload is genuine image bytes; '' otherwise.
 * The mime is derived from the magic (the sidecar only knows the file's
 * extension, which a corrupt save can lie about).
 */
export function imageDataUrl(
  _mime: string,
  dataBase64: string | null | undefined,
): string {
  const kind = imageKindOf(dataBase64);
  if (!kind) {
    return '';
  }
  return `data:image/${kind};base64,${dataBase64}`;
}
